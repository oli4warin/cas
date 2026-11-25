// Talks to the Giac/Xcas WASM engine running in public/giac-worker.js (see that file for
// why it's a worker: some malformed input can send Giac's parser into a very long
// synchronous computation, and isolating it means the page never freezes for it - a
// timeout here just terminates and respawns the worker to recover).

import { giacToLatex } from './giacToLatex.js';
import { getDisplayDigits, setDisplayDigits, parseDecimal, sciLatex, roundForDisplay } from './numberDisplay.js';
import { XCAS_COMMAND_ALIASES, expandInverseTrigAliases, expandNthRootSyntax } from './xcasCommands.js';
import { fitSinusoid } from './sinRegression.js';
import { fitPolynomial, fitPower, fitExponential, fitLogarithmic, fitLogistic } from './regression.js';
import { expandListIndexAliases } from './listIndexAlias.js';
import {
  parseDistributionCdfCall,
  resolveDistributionCdfPlan,
  distributionSymbolLatex,
  distributionSymbolText,
  DISTRIBUTION_FAMILIES,
} from './distributionParams.js';
import { t } from './i18n.js';

const EVAL_TIMEOUT_MS = 15000;

// Resolved relative to this module's own file, so it works regardless of what path the
// app is served from (no bundler-injected BASE_URL here, unlike the React version).
const WORKER_URL = new URL('../../public/giac-worker.js', import.meta.url);
// "?giaclog" on the page's own URL is handed on to the worker, which only then prints Giac's
// running commentary to the console (see public/giac-worker.js).
if (new URLSearchParams(window.location.search).has('giaclog')) WORKER_URL.searchParams.set('giaclog', '1');

let worker = null;
let readyPromise = null;
let readyResolve = null;
let readyReject = null;
let preludeSent = false;
let nextId = 1;
// Requests currently in flight, keyed by id. The worker only ever runs one `caseval` at a
// time and replies strictly in the order requests were posted, so several callers can
// have a request pending at once (e.g. two plot rows resampling together, or a table
// pushing more than one column) - a map keyed by id resolves each caller's own promise,
// unlike a single "current" slot which would silently orphan every request but the last.
const pending = new Map(); // id -> { resolve, timer }

function spawnWorker() {
  const w = new Worker(WORKER_URL);
  worker = w;
  preludeSent = false;
  readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  w.onmessage = (e) => {
    const data = e.data;
    if (data.type === 'ready') {
      readyResolve();
    } else if (data.type === 'load-error') {
      readyReject(new Error(data.message));
    } else if (data.type === 'result') {
      const entry = pending.get(data.id);
      if (entry && w === worker) {
        clearTimeout(entry.timer);
        pending.delete(data.id);
        entry.resolve(data.out);
      }
    }
  };
  w.onerror = (e) => {
    if (readyReject) readyReject(new Error(e.message || t('Failed to load the Xcas engine.')));
  };
}

// Constants Giac doesn't already provide natively - `tau` (2*pi) and `pau` (3/2*pi) so far -
// defined once per worker instance right after the engine finishes loading, and before any
// real request can reach it (see ensureGiacLoaded below): both callers attach their `.then`
// to the same readyPromise, in this attachment order, and the worker runs messages strictly
// in the order it receives them, so this is always the first `caseval` the engine sees.
// restart() spawns a fresh engine with no memory of it, hence resetting preludeSent there.
const PRELUDE_EXPR = 'tau:=2*pi; pau:=(3/2)*pi;';

export function ensureGiacLoaded() {
  if (!worker) spawnWorker();
  if (!preludeSent) {
    preludeSent = true;
    readyPromise.then(() => postEval(PRELUDE_EXPR));
  }
  return readyPromise;
}

function restart() {
  if (worker) worker.terminate();
  spawnWorker();
}

// A single blocking `caseval` call hangs the worker for every request queued behind it,
// not just its own - the only way to recover is to terminate the worker, which drops all
// of them, so every pending request (not just the one that timed out) needs to settle.
function cancelAll(message) {
  if (pending.size === 0) return;
  const entries = Array.from(pending.values());
  pending.clear();
  restart();
  for (const { resolve, timer } of entries) {
    clearTimeout(timer);
    resolve('GIAC_ERROR ' + message);
  }
}

// Aborts whatever is currently being evaluated (if anything) and recovers the engine.
export function cancelCurrentEval() {
  cancelAll(t('Cancelled.'));
}

function postEval(expr) {
  return new Promise((resolve) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        cancelAll(t('This expression took too long to evaluate and was cancelled.'));
      }
    }, EVAL_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
    worker.postMessage({ type: 'eval', id, expr });
  });
}

function rawEvalAsync(expr) {
  return ensureGiacLoaded().then(() => postEval(expr));
}

const TRAILING_OPERATOR_RE = /[+\-*/^,.=<>]$/;

// A fast, local pre-check to avoid even sending obviously-unfinished input (dangling
// operator, unmatched parenthesis) to the engine - most such cases are the accidental
// early Enter that would otherwise cost a full timeout round-trip.
export function looksIncomplete(expr) {
  const s = expr.trim();
  if (!s) return false;
  if (TRAILING_OPERATOR_RE.test(s)) return true;
  let depth = 0;
  for (const ch of s) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth < 0) return true;
  }
  return depth > 0;
}

// Giac's default display auto-appends "=<decimal>" to any non-integer exact result, both
// rational (e.g. "1/2=0.5") and irrational (e.g. "sqrt(2)=1.4142135623731") - nice to read,
// but not something you want copied verbatim into a new expression. Strip that tail
// whenever it's present (see EXACT_DECIMAL_TAIL_RE below for why a genuine equation result
// like "x=5" from solve is left untouched: its right side never has a decimal point).
export function reinsertableValue(raw) {
  const m = raw.match(EXACT_DECIMAL_TAIL_RE);
  return m ? m[1] : raw;
}

function findMatchingParen(s, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/y;
const UINT_RE = /\d+/y;

// Giac's own parser reads "cos^2(x)" (no explicit multiplication) as building a
// composed/powered *function object*, not as squaring the value cos(x). That happens to
// collapse back to a plain expression when it's the whole input (Out[5] above renders
// fine), but combine two of them - "cos^2(x)+sin^2(x)" - and Giac adds the two function
// objects into a new program instead of two numbers, and a variable-substitution bug in
// that path corrupts both the exponent and the bound variable's name in the result (and
// its latex()). Rewriting "f^n(args)" to "f(args)^n" before it ever reaches Giac sidesteps
// that path entirely and matches what every user typing "cos^2(x)" actually means.
// Exponent -1 is deliberately left alone (the regex only matches a bare digit run right
// after "^", never a leading "-") since "f^-1(x)" is standard inverse-function notation
// (e.g. sin^-1(x) = arcsin(x)) - genuine composition, not squaring.
//
// Also the one preprocessing step every engine-bound path shares (evaluate, the plot samplers),
// so it first rewrites "sqrt[n](x)" to root(n,x) - see expandNthRootSyntax in xcasCommands.js.
export function normalizePowerCalls(rawExpr) {
  const expr = expandNthRootSyntax(rawExpr);
  let out = '';
  let i = 0;
  const n = expr.length;
  while (i < n) {
    if (/[A-Za-z_]/.test(expr[i])) {
      IDENT_RE.lastIndex = i;
      const ident = IDENT_RE.exec(expr)[0];
      let j = i + ident.length;
      if (expr[j] === '^') {
        UINT_RE.lastIndex = j + 1;
        const intMatch = UINT_RE.exec(expr);
        if (intMatch) {
          const exponent = intMatch[0];
          let k = j + 1 + exponent.length;
          while (k < n && /\s/.test(expr[k])) k++;
          if (expr[k] === '(') {
            const close = findMatchingParen(expr, k);
            if (close !== -1) {
              const inner = normalizePowerCalls(expr.slice(k + 1, close));
              out += `${ident}(${inner})^${exponent}`;
              i = close + 1;
              continue;
            }
          }
        }
      }
      out += ident;
      i = j;
      continue;
    }
    out += expr[i];
    i++;
  }
  return out;
}

// Giac itself has no "ncr" identifier (only "nCr", "comb" and "binomial" are real function
// names there) - typing the all-lowercase calculator-familiar spelling would otherwise reach
// the engine as an unknown identifier and fail to evaluate, even though the live preview (see
// giacToLatex.js, which recognizes the same spelling) happily renders it as \binom{n}{k}.
// Rewriting it to "comb" here, case-insensitively, before the expression ever reaches the
// engine keeps both spellings ("ncr" and the already-working "nCr") calculating identically.
const NCR_ALIAS_RE = /\bncr(?=\s*\()/gi;

export function normalizeNcrAlias(expr) {
  return expr.replace(NCR_ALIAS_RE, 'comb');
}

// Rewrites any calculator-familiar alias from XCAS_COMMAND_ALIASES (see xcasCommands.js for
// why those are kept out of XCAS_COMMANDS/tab completion) to its canonical Giac name,
// case-insensitively, before the expression reaches the engine - same treatment as
// NCR_ALIAS_RE above, generalized to a table since there's now more than one such alias.
const ALIAS_NAMES_PATTERN = Object.keys(XCAS_COMMAND_ALIASES).join('|');
const COMMAND_ALIAS_RE = new RegExp(`\\b(${ALIAS_NAMES_PATTERN})(?=\\s*\\()`, 'gi');

export function normalizeAliasCommands(expr) {
  return expr.replace(COMMAND_ALIAS_RE, (m) => XCAS_COMMAND_ALIASES[m.toLowerCase()]);
}

// Calculator-style inverse-trig notation - "sin-1(x)", "sin^-1(x)", "sin^(-1)(x)" all meaning
// asin(x), same idea for cos/tan/sinh/cosh/tanh (see expandInverseTrigAliases/
// INVERSE_TRIG_ALIASES in xcasCommands.js for the actual table and regex, shared with
// giacToLatex.js's live preview so both agree on what counts as one of these aliases). Run
// ahead of normalizePowerCalls below, whose own "^n(...)" rewrite deliberately leaves a "-1"
// exponent alone (see its comment) since that's genuine functional-inverse composition in
// Giac for an arbitrary function - by the time it runs, these six have already been rewritten
// to their plain asin/acos/... form and have no "^" left for it to see.
export function normalizeInverseTrigAliases(expr) {
  return expandInverseTrigAliases(expr);
}

// Giac's bare "infinity" token is *unsigned* (complex) infinity, not +infinity - a distinct
// value from the signed "-infinity"/"+infinity" a calculator user actually means when they type
// it as a bound (confirmed against the actual engine, which itself warns "infinity is unsigned,
// perhaps you meant +infinity" whenever it sees one). A single infinite bound still resolves
// correctly despite the warning (e.g. integrate(1/(1+x^2),x,0,infinity) still gives pi/2), but
// once *both* bounds are infinite - integrate(exp(-x^2),x,-infinity,infinity), the classic
// Gaussian integral - Giac can no longer tell the bare upper "infinity" is meant to be the
// positive side of the same real line as the signed "-infinity" lower bound, and silently
// returns undef instead of sqrt(pi). Rewriting every bare, unsigned "infinity" to "+infinity" -
// exactly what the engine's own warning suggests - fixes this at the source; every other
// "infinity" spelling this app already special-cases (see isPositiveInfinityToken) already
// treats a bare "infinity" as meaning +infinity, so this just makes the engine agree before it
// ever evaluates the expression. Only a standalone token is rewritten - one already signed
// ("-infinity", "+infinity") or immediately preceded by an identifier character (part of some
// other name) is left alone.
const BARE_INFINITY_RE = /(?<![+\-.\w])infinity\b/gi;

export function normalizeBareInfinity(expr) {
  return expr.replace(BARE_INFINITY_RE, '+infinity');
}

// A friendlier, calculator-style alias for `purge`: Giac has no bare "del <name>" command of
// its own - typed as-is it just parses as the *product* of two undefined identifiers ("del"
// and "a"), silently leaving "a" untouched instead of undefining it. Recognized only when it's
// the *entire* submitted line (so an unrelated expression that happens to contain "del"
// elsewhere is never touched) and rewritten to the equivalent purge(...) call before the
// expression reaches the engine - see submit() in app.js, which applies this to `expr` before
// both evaluating it and folding it into `definitions` (definitions.js has no matching parser
// of its own for the bare "del" form, only for "purge(...)", so both sides have to agree on
// the same rewritten text).
const DEL_COMMAND_RE = new RegExp(`^del\\s+(${IDENT_RE.source}(?:\\s*,\\s*${IDENT_RE.source})*)\\s*;?\\s*$`, 'i');

export function normalizeDelCommand(expr) {
  const m = expr.trim().match(DEL_COMMAND_RE);
  if (!m) return expr;
  const names = m[1].split(',').map((n) => n.trim());
  return `purge(${names.join(',')})`;
}

// A convenience command for the common "solve a quadratic" case: solveq(a,b,c) expands to
// solve(a*x^2+b*x+c=0,x) before the expression reaches the engine - Giac has no such command
// of its own. Each argument is substituted in parenthesized (matching substituteParams'
// approach above, for expanded user-defined functions) so e.g. solveq(1,2+k,-3) works the same
// as typing out the quadratic formula by hand. Scans for "solveq(" anywhere in the expression
// (same skeleton as expandKnownFunctionCalls/normalizePowerCalls above), not just as the whole
// line, so it also works nested inside a larger expression. A call given something other than
// exactly 3 arguments is left untouched, so it surfaces Giac's own "unknown identifier" error
// rather than a confusing partial expansion.
export function normalizeSolveqCalls(expr) {
  let out = '';
  let i = 0;
  const n = expr.length;
  while (i < n) {
    if (/[A-Za-z_]/.test(expr[i])) {
      IDENT_RE.lastIndex = i;
      const name = IDENT_RE.exec(expr)[0];
      let j = i + name.length;
      if (name === 'solveq' && expr[j] === '(') {
        const close = findMatchingParen(expr, j);
        if (close !== -1) {
          const args = splitTopLevel(expr.slice(j + 1, close), ',').map((a) => normalizeSolveqCalls(a.trim()));
          if (args.length === 3) {
            const [a, b, c] = args;
            out += `solve((${a})*x^2+(${b})*x+(${c})=0,x)`;
            i = close + 1;
            continue;
          }
        }
      }
      out += name;
      i = j;
      continue;
    }
    out += expr[i];
    i++;
  }
  return out;
}

// Giac's domain(f) with no variable argument always assumes "x" - domain(sqrt(t)) comes back as
// just "x" (no restriction found, since no x appears) rather than t>=0. So a one-argument call
// whose expression mentions exactly one free variable (see collectFreeVariables, declared
// below) gets that variable appended, making domain(sqrt(t)) behave like domain(sqrt(t),t).
// Zero or several free variables is ambiguous and left untouched for Giac's own "x" default,
// as is a call that already names its variable. Same scanning skeleton as normalizeSolveqCalls
// above, so it also works nested inside a larger expression. The app's own asymptote() command
// (see parseAsymptoteCall) gets the same treatment, so asymptote(t^2/(t+1)) works like
// asymptote(t^2/(t+1),t).
export function normalizeDomainCalls(expr, definitions = new Map()) {
  let out = '';
  let i = 0;
  const n = expr.length;
  while (i < n) {
    if (/[A-Za-z_]/.test(expr[i])) {
      IDENT_RE.lastIndex = i;
      const name = IDENT_RE.exec(expr)[0];
      let j = i + name.length;
      if ((name === 'domain' || name === 'asymptote') && expr[j] === '(') {
        const close = findMatchingParen(expr, j);
        if (close !== -1) {
          const args = splitTopLevel(expr.slice(j + 1, close), ',').map((a) => normalizeDomainCalls(a.trim(), definitions));
          if (args.length === 1) {
            const freeVars = collectFreeVariables(expandKnownFunctionCalls(args[0], definitions), definitions);
            if (freeVars.length === 1) args.push(freeVars[0]);
          }
          out += `${name}(${args.join(',')})`;
          i = close + 1;
          continue;
        }
      }
      out += name;
      i = j;
      continue;
    }
    out += expr[i];
    i++;
  }
  return out;
}

function findMatchingBracket(s, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '[') depth++;
    else if (s[i] === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Splits `s` on `sep` only where it isn't nested inside ()/[]/{}, e.g. splitting
// "f(1,2),3;4" on ";" gives ["f(1,2),3", "4"] rather than cutting inside the call.
function splitTopLevel(s, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === sep && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

// Wraps `s` in "(...)" if - and only if - it's a bare, top-level comma sequence (Giac's own
// "seq" type never comes back bracketed from caseval(), regardless of how it was typed:
// "(1,2,3)" submitted evaluates right back to the bare "1,2,3", confirmed against the actual
// engine, same as typing "1,2,3" without parens at all). Used by evaluate()/evaluateApprox()'s
// generic fallback so e.g. "(x,f(x))|x=..." - a point paired with a substituted value - reads
// as the tuple it is rather than a bare, unbracketed pair of numbers. Returns null for anything
// that isn't shaped like one (no top-level comma at all), so callers keep their own
// single-value rendering untouched.
function wrapBareSequence(s) {
  const parts = splitTopLevel(s, ',');
  return parts.length > 1 ? `(${parts.join(',')})` : null;
}

// Splits `s` on its own top-level '+'/'-' operators, keeping each term's own leading sign
// attached (e.g. "a-b+c" -> ["a", "-b", "+c"]). A '+'/'-' only counts as a split point when
// it's acting as a binary operator - i.e. the previous character can end a term (a digit,
// letter, '.', ')', ']' or '}') - so a unary sign at the very start, or right after another
// operator/opening delimiter ('*','/','^','+','-','(','[','{',','), stays attached to what
// follows instead (e.g. "x^-2+1" splits as ["x^-2", "+1"], not ["x^", "-2", "+1"]). A '-'/'+'
// that's part of scientific notation ("1.5e-3") is likewise left attached to its mantissa.
function splitTopLevelTerms(s) {
  const terms = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && (c === '+' || c === '-')) {
      const prev = s[i - 1];
      const isSciExponent = (prev === 'e' || prev === 'E') && /[0-9.]/.test(s[i - 2] ?? '');
      if (prev !== undefined && !isSciExponent && /[A-Za-z0-9_.)\]}]/.test(prev)) {
        terms.push(s.slice(start, i));
        start = i;
      }
    }
  }
  terms.push(s.slice(start));
  return terms;
}

// True for a term that's a bare numeric constant (an integer, decimal, or simple fraction,
// with an optional leading sign) and nothing else - "-3", "1/2", "0.25", but not "2*x" or
// "sqrt(5)".
function isNumericConstantTerm(term) {
  return /^[+-]?\d+(\.\d+)?(\/\d+)?$/.test(term);
}

// True for a term that's a single radical - "sqrt(5)", "-sqrt(2)", "2*sqrt(5)" - and nothing
// beyond it (not "sqrt(2)*sqrt(3)" or "sqrt(5)+1", which have more going on than one plain
// surd). Scoped this narrowly - rather than "any non-numeric term" - so an ordinary sum with
// a variable is never touched by reorderConstantRadicalSum below: "x+1" must stay "x+1", not
// become "1+x".
function isPureRadicalTerm(term) {
  const s = term[0] === '+' || term[0] === '-' ? term.slice(1) : term;
  const m = /^(?:\d+(?:\.\d+)?\*)?sqrt\(/.exec(s);
  if (!m) return false;
  const openIdx = s.indexOf('(');
  return findMatchingParen(s, openIdx) === s.length - 1;
}

// Rewrites a giac-syntax sum so a bare numeric constant sits before a lone radical term -
// "sqrt(5)+1" becomes "1+sqrt(5)", "-sqrt(5)+1" becomes "1-sqrt(5)" - matching how these are
// conventionally written by hand (e.g. the golden ratio as "(1+sqrt(5))/2", not
// "(sqrt(5)+1)/2", which is what Giac itself returns). Recurses into every
// parenthesized/bracketed subexpression first, so the same reordering reaches nested sums too
// - inside a product like "2*(1+sqrt(5))", or a solve() result buried in a list. Only the
// specific two-term "one constant + one lone radical" shape is reordered; anything else (no
// constant term, more than one of either, a third term, a variable) is left exactly as Giac
// gave it.
function reorderConstantRadicalSum(s) {
  let rebuilt = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '(' || c === '[') {
      const close = c === '(' ? findMatchingParen(s, i) : findMatchingBracket(s, i);
      if (close === -1) {
        rebuilt += s.slice(i);
        break;
      }
      rebuilt += c + reorderConstantRadicalSum(s.slice(i + 1, close)) + s[close];
      i = close + 1;
    } else {
      rebuilt += c;
      i++;
    }
  }
  s = rebuilt;

  const terms = splitTopLevelTerms(s);
  if (terms.length !== 2) return s;
  const [a, b] = terms;
  const [constant, radical] = isNumericConstantTerm(a) && isPureRadicalTerm(b) ? [a, b] : isNumericConstantTerm(b) && isPureRadicalTerm(a) ? [b, a] : [];
  if (!constant) return s;

  return constant.replace(/^\+/, '') + (/^[+-]/.test(radical) ? radical : `+${radical}`);
}

// Giac's own matrix literal syntax is nested brackets, "[[1,2],[3,4]]" - it doesn't
// understand the TI-Nspire shorthand "[1,2;3,4]" (semicolons as row separators) at all, so
// this expands that shorthand into Giac's own form before anything reaches the engine.
// Only semicolons that sit directly inside a "[...]" (not inside a further-nested call's
// parens, e.g. "[f(1,2),3;4,5]") count as row separators, and a bracket with no semicolon
// in it (an ordinary list/vector, or Giac's own "[[...],[...]]" form) is left untouched. A
// stray trailing ";" right before "]" (a row nspire itself tolerates) is dropped rather
// than turned into a bogus empty last row.
export function normalizeNspireMatrices(expr) {
  let out = '';
  let i = 0;
  const n = expr.length;
  while (i < n) {
    if (expr[i] === '[') {
      const close = findMatchingBracket(expr, i);
      if (close !== -1) {
        const inner = normalizeNspireMatrices(expr.slice(i + 1, close));
        const rows = splitTopLevel(inner, ';').filter((row, idx, arr) => row.trim() !== '' || idx !== arr.length - 1);
        out += rows.length > 1 ? `[${rows.map((row) => `[${row}]`).join(',')}]` : `[${inner}]`;
        i = close + 1;
        continue;
      }
    }
    out += expr[i];
    i++;
  }
  return out;
}

// True iff `s` has a top-level "bare" relation outside any (), [], {} nesting - either a
// plain `=` meaning "equation" (not `:=` assignment, `==`/`!=` comparison, or an `=` already
// sitting inside a call's arguments, e.g. `plot(x=1,...)`, or an equation already handed to
// `solve(...)` by the user themselves), an ordering relation (`<`, `<=`, `>`, `>=`) meaning
// "inequality", or a top-level `and`/`or` joining several such relations (Giac's own way of
// writing a system of inequalities on one variable, e.g. solve()'s own raw answer to
// "x>2 and x<5" comes back as "(x>2) and (x<5)" - each individual `<`/`>` there sits inside
// its own parens, at depth > 0, so only the `and`/`or` between them is visible at depth 0;
// see parseSolveSolutions below, which relies on this to recognize the whole thing as already
// a condition rather than a plain value). Any of these shapes is something wrapBareEquation
// below treats as "solve this".
export function hasTopLevelRelation(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && (c === '<' || c === '>')) {
      return true;
    } else if (c === '=' && depth === 0) {
      const prev = s[i - 1];
      const next = s[i + 1];
      if (prev !== '=' && prev !== '!' && prev !== '<' && prev !== '>' && prev !== ':' && next !== '=') {
        return true;
      }
    }
  }
  return splitTopLevelKeyword(s, 'and').length > 1 || splitTopLevelKeyword(s, 'or').length > 1;
}

// Index of the first top-level "|" in `s` (outside any (), [], {} nesting), or -1 if there
// isn't one. A "|" nested inside a call the user already wrote themselves (e.g.
// `solve(x^2=1|x>0,x)`) sits at depth > 0 and is invisible to this.
function findTopLevelPipeIndex(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === '|' && depth === 0) return i;
  }
  return -1;
}

// Splits `s` into fragments on any top-level ",", "and", or "or" - the three ways Giac/Xcas
// syntax lets several `name=value` pins be listed together after a restriction "|" (e.g.
// "x=1,y=2" or "a=1 and b=2" - see parsePipeAssignments below). Mirrors splitTopLevelKeyword's
// word-boundary handling for "and"/"or", with the comma case folded in too, since a caller
// needs all three treated as equivalent list separators to test the whole rhs as one list.
function splitPipeFragments(s) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') {
      depth++;
    } else if (c === ')' || c === ']' || c === '}') {
      depth--;
    } else if (depth === 0 && c === ',') {
      parts.push(s.slice(start, i));
      i++;
      start = i;
      continue;
    } else if (depth === 0 && (s.startsWith('and', i) || s.startsWith('or', i))) {
      const word = s.startsWith('and', i) ? 'and' : 'or';
      const before = i === 0 ? '' : s[i - 1];
      const after = s[i + word.length] ?? '';
      if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
        parts.push(s.slice(start, i));
        i += word.length;
        start = i;
        continue;
      }
    }
    i++;
  }
  parts.push(s.slice(start));
  return parts;
}

// Parses `pipeRhs` (the text after a top-level "|") as a list of `name=value` pins - e.g. "x=7"
// or "x=1,y=2" or "a=1 and b=2" - and returns each as {name, value}, or null if any fragment
// isn't shaped that way (a bare identifier, a bare "=" not "=="/"!="/"<="/">=", and a value with
// no "<"/">" of its own - i.e. not itself a condition that still needs solving). Used by
// resolvePipeRestriction below to substitute pinned parameters directly into an equation rather
// than folding them in as extra equations for solve() to work out (see its own comment for why).
function parsePipeAssignments(pipeRhs) {
  const fragments = splitPipeFragments(pipeRhs);
  const assignments = [];
  for (const fragment of fragments) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)(.+)$/.exec(fragment);
    if (!m || /[<>]/.test(m[2])) return null;
    assignments.push({ name: m[1], value: m[2].trim() });
  }
  return assignments.length > 0 ? assignments : null;
}

// Resolves a single top-level "|" restriction in `text` - the whole bare input, or just the
// first argument of a hand-typed solve()/csolve()/fsolve()/zeros()/czeros() call (see
// wrapBareEquation and rewriteExplicitSolveCallPipe below) - or leaves it unchanged if there's
// no top-level "|" to begin with (`changed: false`).
//
// A restriction whose right-hand side is a plain list of parameter pins (see
// parsePipeAssignments) is substituted directly into the equation text - "a*x+b=1|a=1 and b=2"
// becomes "(1)*x+(2)=1" - rather than folded in as extra equations for solve() to work out.
// Folding would ask solve() to hand back a=1 and b=2 right alongside the answer actually asked
// for (x), which is exactly the redundant echo pinning a value is meant to avoid - and for a
// command given only "x" as its own variable (`solve(a*x=1,x)`, `zeros(...)`), extra equations
// naming other unknowns don't reliably work anyway, since Giac isn't told those are meant to be
// solved for too. Substituting first means a pinned name never needs declaring as an unknown
// anywhere downstream. This also covers what Giac's own "|" substitution operator already does
// natively for a comma-separated pin list ("2*x+1|x=7" evaluates directly to 15, no equation
// involved) - redone here in JS rather than left to Giac itself, since Giac's own operator
// silently drops anything joined with "and"/"or" instead of commas ("a*x+b=1|a=1 and b=2" left
// alone evaluates back to the untouched "a*x+b=1"), and even where it does work, handing an
// equation like "a*x=1|a=1" to it directly evaluates to the bare equation "x=1" - a shape this
// app's own EXACT_DECIMAL_TAIL_RE (see evaluate() below) mistakes for an exact-value/decimal-
// preview pair and renders as "x≈1" instead of "x=1". Substituting here and always continuing
// into the ordinary equation-detection path below means a pin like this ends up going through
// solve() (`solve((1)*x=1,x)`) like any other equation, sidestepping both problems at once.
//
// Anything else after "|" (an inequality, or an equality that doesn't look like a plain pin,
// e.g. "a=b") is a genuine filter condition instead, and is folded in as one more "and"-joined
// equation for solve() to satisfy alongside the rest - see wrapBareEquation's own comment for
// why that (rather than passing the restriction through unmodified) is what actually works.
// `addedVars` reports any free variables that condition mentions but the equation part doesn't
// already contain, in first-appearance order - wrapBareEquation doesn't need this (it always
// rebuilds its variable list from scratch off the combined text), but
// rewriteExplicitSolveCallPipe does, to extend a hand-typed call's own variable argument.
// `kind` distinguishes the two branches above for rewriteExplicitSolveCallPipe below, which
// needs to treat them differently for fsolve specifically (see its own comment): 'pin' for a
// parameter substitution, 'condition' for a folded-in filter equation, 'none' when there was no
// top-level "|" at all.
function resolvePipeRestriction(text, definitions = new Map()) {
  const pipeIdx = findTopLevelPipeIndex(text);
  if (pipeIdx === -1) return { text, changed: false, addedVars: [], kind: 'none' };
  const eqPart = text.slice(0, pipeIdx);
  const pipeRhs = text.slice(pipeIdx + 1);
  const assignments = parsePipeAssignments(pipeRhs);
  if (assignments) {
    // A pin can name a parameter that's only free *inside* a defined function's own body
    // ("f(x)|a=1 and b=3" for f(x):=a*x+b) - "a"/"b" never appear literally in the call site
    // "f(x)" itself, so substituteParams below would find nothing to replace and silently
    // drop the pin. Expanding known calls first (see expandKnownFunctionCalls) surfaces the
    // body's own free variables ("f(x)" becomes "(a*(x)+b)") so the pin has something to bite
    // on; a pin whose name already appears literally (e.g. "x" in "f(x)|x=3", or any plain
    // expression with no function call at all) is unaffected by this, since expanding a call
    // whose params are pinned by name elsewhere doesn't change which literal names remain.
    const expandedEqPart = expandKnownFunctionCalls(eqPart, definitions);
    const substituted = substituteParams(
      expandedEqPart,
      assignments.map((a) => a.name),
      assignments.map((a) => a.value),
    );
    return { text: substituted, changed: true, addedVars: [], kind: 'pin' };
  }
  const existingVars = new Set(collectFreeVariables(eqPart, new Map()));
  const addedVars = collectFreeVariables(pipeRhs, new Map()).filter((v) => !existingVars.has(v));
  return { text: `${eqPart} and ${pipeRhs}`, changed: true, addedVars, kind: 'condition' };
}


// Splits `s` on a keyword (e.g. "and") only where the match is a whole word (not part of a
// longer identifier) sitting outside any ()/[]/{} nesting - mirrors splitTopLevel above, but
// for a word separator like Xcas's `eq1 and eq2` (rather than a single punctuation char).
function splitTopLevelKeyword(s, word) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && s.startsWith(word, i)) {
      const before = i === 0 ? '' : s[i - 1];
      const after = s[i + word.length] ?? '';
      if (!/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after)) {
        parts.push(s.slice(start, i));
        i += word.length;
        start = i;
        continue;
      }
    }
    i++;
  }
  parts.push(s.slice(start));
  return parts;
}

// Xcas syntax words and constants that can appear bare in an equation but are never
// themselves "the unknown" - `and`-joining equations for solve(), or names like `pi`/`i`
// that already have a fixed meaning to Giac.
const EQUATION_KEYWORDS = new Set(['and', 'or', 'not', 'xor', 'true', 'false']);
const BUILTIN_CONSTANT_NAMES = new Set(['pi', 'e', 'i', 'inf', 'infinity', 'euler_gamma', 'tau', 'pau']);
const FREE_VAR_IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/g;

// Collects the identifiers in `s` that stand for an unknown to solve for, in first-appearance
// order: skips Xcas keywords, skips names followed by "(" (those are function calls, e.g.
// `sin` in `sin(x)`, not variables), and skips anything in `definitions` - names the user
// has already assigned this session (see state.definitions in app.js), since a variable
// that's been given a value is a constant as far as the equation is concerned.
export function collectFreeVariables(s, definitions) {
  const seen = new Set();
  const result = [];
  let m;
  FREE_VAR_IDENT_RE.lastIndex = 0;
  while ((m = FREE_VAR_IDENT_RE.exec(s))) {
    const name = m[0];
    if (seen.has(name)) continue;
    seen.add(name);
    if (EQUATION_KEYWORDS.has(name) || BUILTIN_CONSTANT_NAMES.has(name) || definitions.has(name)) continue;
    let j = m.index + name.length;
    while (j < s.length && /\s/.test(s[j])) j++;
    if (s[j] === '(') continue; // function name, not a variable
    result.push(name);
  }
  return result;
}

// Substitutes each of `params` for its matching entry in `args` throughout `body`,
// wrapping every substituted argument in parens so it can't be torn apart by the
// surrounding precedence (e.g. param "x" and arg "1+2" in body "x^2" must become
// "(1+2)^2", not "1+2^2"). Word-bounded so a param named "a" doesn't also match inside
// a longer identifier like "abc".
function substituteParams(body, params, args) {
  let result = body;
  params.forEach((param, i) => {
    result = result.replace(new RegExp(`\\b${param}\\b`, 'g'), `(${args[i]})`);
  });
  return result;
}

const MAX_EXPANSION_DEPTH = 8;

// Rewrites every call to a function the user has defined this session (f(x):=..., see
// definitions.js) into its own body with the actual arguments substituted in -
// "f(1)" becomes "(a*(1)^2+b*(1)+c)" for f(x):=a*x^2+b*x+c - so that collectFreeVariables
// above, run on the result, finds the *definition's* free parameters (a, b, c) instead of
// just "f" (which it would otherwise skip as a function name, never seeing what's actually
// unknown). Only used to build solve()'s variable list (see wrapBareEquation below) - the
// original, unexpanded equation is still what's actually sent to solve(), since Giac
// already understands calls to its own user-defined functions directly.
//
// A derivative call ("f'(3)", Xcas's shorthand - see collectPrimedFunctionNames) is
// substituted exactly the same way, the derivative itself is never actually computed. That
// over-approximates which of the body's free variables the derivative could depend on (the
// real derivative of a*x^2+b*x+c drops the constant "c" entirely, but this substitution
// still contains it) - deliberately the safe direction to be wrong in for a variable list:
// an extra variable that turns out not to appear in the real equation is still solvable for
// (the system stays exactly as determined by whichever other equations mention it), where a
// missed variable would silently drop it from solve()'s list and produce a wrong answer.
//
// A call to anything *not* in `definitions` (an unknown identifier, or a known one called
// with the wrong number of arguments) is left exactly as written, but its own argument list
// is still recursed into - so a known function nested inside an unknown call's arguments
// (e.g. "g(f(1))" with only f defined) still gets f expanded.
export function expandKnownFunctionCalls(s, definitions, depth = 0) {
  if (depth > MAX_EXPANSION_DEPTH) return s;
  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (/[A-Za-z_]/.test(s[i])) {
      IDENT_RE.lastIndex = i;
      const name = IDENT_RE.exec(s)[0];
      let j = i + name.length;
      while (s[j] === "'") j++; // Xcas's derivative shorthand - see collectPrimedFunctionNames
      if (s[j] === '(') {
        const close = findMatchingParen(s, j);
        if (close !== -1) {
          const args = splitTopLevel(s.slice(j + 1, close), ',').map((a) => expandKnownFunctionCalls(a.trim(), definitions, depth + 1));
          const def = definitions.get(name);
          if (def && def.kind === 'function' && def.params.length === args.length) {
            const substituted = substituteParams(def.body, def.params, args);
            out += `(${expandKnownFunctionCalls(substituted, definitions, depth + 1)})`;
          } else {
            out += s.slice(i, j) + `(${args.join(',')})`;
          }
          i = close + 1;
          continue;
        }
      }
      out += name;
      i = j;
      continue;
    }
    out += s[i];
    i++;
  }
  return out;
}

// Xcas's derivative shorthand - "y'", "f''", etc, meaning "y differentiated once w.r.t. its
// (implicit) independent variable". Collects the distinct base names that appear this way in
// `s`, in first-appearance order - these are exactly the unknown functions a desolve() call
// needs telling about (see wrapBareEquation below). Unlike collectFreeVariables, this doesn't
// care whether the name is also followed by "(" (an ODE is often typed either as "y'=y" or
// "y'(x)=y(x)" - both mean the same unknown function y).
const PRIMED_IDENT_RE = /([A-Za-z_][A-Za-z0-9_]*)'+/g;

function collectPrimedFunctionNames(s) {
  const seen = new Set();
  const result = [];
  let m;
  PRIMED_IDENT_RE.lastIndex = 0;
  while ((m = PRIMED_IDENT_RE.exec(s))) {
    const name = m[1];
    if (seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

// desolve()'s independent variable has to be named explicitly (see wrapBareEquation below) -
// 'x' is the obvious default (matches diff/derive's own default elsewhere in this file), but
// falls back to the first of these candidates that isn't itself one of the unknown functions
// (e.g. an equation naming its unknown function "x" instead of the usual "y").
const INDEPENDENT_VAR_CANDIDATES = ['x', 't', 's'];

function pickIndependentVar(funcNames) {
  return INDEPENDENT_VAR_CANDIDATES.find((v) => !funcNames.includes(v)) || 'x';
}

const CALL_HEAD_RE = /^([A-Za-z_][A-Za-z0-9_]*)\(/;

// Rewrites a "|" restriction attached to a hand-typed solve()/csolve()/fsolve()/zeros()/
// czeros() call - either sitting inside the call's own first argument (`solve(x^2=2|x>0,x)`)
// or tacked on after the whole call (`solve(x^2=2,x)|x>0`, which a user reaching for a
// restriction on an already-complete call would just as naturally write) - into
// `solve(x^2=2 and x>0,x)`, the same way wrapBareEquation does for a bare equation (see
// resolvePipeRestriction above). Both spellings mean the same restriction on the same
// equation/variable, so both are folded into the call's first argument exactly the same way;
// none of these commands actually filter on a "|" restriction left where the user put it
// (`solve(x^2=2|x>0,x)` comes back empty - the "|" errors internally and solve() just swallows
// that into no solutions - and `solve(x^2=2,x)|x>0` would otherwise fall through to
// wrapBareEquation's own bare-equation handling below, which has no idea "solve(x^2=2,x)" is
// itself a value to restrict and would wrongly try to solve `solve(x^2=2,x) and x>0` as one
// more equation in x). Returns the rewritten call text, or null if `body` isn't shaped like
// either of these - wrapBareEquation's caller falls through to its usual bare-equation handling
// in that case (which leaves an already-wrapped call with no restriction at all untouched,
// since its own "=" sits at depth > 0).
//
// A restriction that introduces variables the call's own variable argument doesn't already name
// (resolvePipeRestriction's `addedVars` - only possible for a genuine filter condition, since a
// parameter pin is substituted away entirely, never added as an unknown) is appended to that
// argument, bracketed as a list if it wasn't already. Only for solve/csolve, though (see
// SYSTEM_CAPABLE_COMMANDS below): fsolve/zeros/czeros error on a bracketed variable list, so a
// condition naming a variable outside their single declared one is left for Giac to reject on
// its own, same as if the user had typed the same variable list without any restriction at all.
//
// fsolve is excluded from the *condition* branch specifically (a parameter pin still applies
// fine - substituting it away leaves a perfectly ordinary equation for fsolve's own numeric
// search): fsolve's bisection search doesn't tolerate a folded-in "and" condition the way the
// other four commands' exact/symbolic solvers do - `fsolve(cos(x)=x and x>0,x)` comes back
// empty even though cos(x)=x does have a solution there, rather than filtering correctly the
// way `zeros(x^3-x and x>0,x)` does. Rather than fold it in anyway (wrong) or fall through to
// the caller's own bare-equation handling (which would, for the "outside the call" spelling,
// wrongly try to treat the already-complete fsolve(...) call as one more equation to solve -
// see the caller), this returns the sentinel `false`: leave `body` completely untouched.
// fsolve's own handling of a literal "|" left in its argument has at least been observed to
// ignore it and still return the unrestricted root, a less actively-wrong fallback than a
// confidently empty or nonsensical result.
function rewriteExplicitSolveCallPipe(body, definitions = new Map()) {
  const head = CALL_HEAD_RE.exec(body);
  if (!head || !SOLVE_LIKE_COMMANDS.has(head[1])) return null;
  const openIdx = head[0].length - 1;
  const close = findMatchingParen(body, openIdx);
  if (close === -1) return null;
  const funcName = head[1];
  const args = splitTopLevel(body.slice(openIdx + 1, close), ',');
  if (args.length === 0) return null;

  let restriction;
  if (close === body.length - 1) {
    if (findTopLevelPipeIndex(args[0]) === -1) return null;
    restriction = resolvePipeRestriction(args[0], definitions);
  } else {
    const rest = body.slice(close + 1).trim();
    if (!rest.startsWith('|')) return null;
    restriction = resolvePipeRestriction(`${args[0]}|${rest.slice(1).trim()}`, definitions);
  }
  if (funcName === 'fsolve' && restriction.kind === 'condition') return false;

  const newArgs = [restriction.text, ...args.slice(1)];
  if (restriction.addedVars.length > 0 && SYSTEM_CAPABLE_COMMANDS.has(funcName) && args.length >= 2) {
    const existingArg = args[1].trim();
    const existingVars =
      existingArg.startsWith('[') && existingArg.endsWith(']')
        ? splitTopLevel(existingArg.slice(1, -1), ',').map((v) => v.trim())
        : [existingArg];
    const merged = [...existingVars, ...restriction.addedVars.filter((v) => !existingVars.includes(v))];
    newArgs[1] = merged.length > 1 ? `[${merged.join(',')}]` : merged[0];
  }
  return `${funcName}(${newArgs.join(',')})`;
}

// fMax/fMin's own second argument doubles as its domain - "fMax(expr,x)" searches all reals,
// "fMax(expr,x=a..b)" restricts the search to [a,b] - and Giac's own "|" substitution operator
// already rewrites a restriction trailing a *complete* fMax(...)/fMin(...) call into exactly
// that form natively: "fMax(x-x^3,x)|x>0" evaluates straight to "seq[1/3*sqrt(3)]", condition
// and all (compound conditions like "x>0 and x<0.9" work too). That's unlike solve() and
// friends (see rewriteExplicitSolveCallPipe above), which swallow the same trailing "|" into no
// solutions at all. So this restriction is left completely alone here, before
// resolvePipeRestriction below gets a chance at it - resolvePipeRestriction has no notion that
// "fMax(x-x^3,x)" is already a complete call rather than a bare expression, and would instead
// fold the condition in as "fMax(x-x^3,x) and x>0" for solve() to work out, which comes back
// empty (fMax's result and'ed with a condition isn't something solve() can filter with, and it
// swallows the resulting error into "no solutions" the same way it does for its own botched "|"
// handling elsewhere). Restricted to the "call)|condition" spelling - unlike a trailing
// restriction, one embedded in fMax/fMin's own first argument ("fMax(x-x^3|x>0,x)") is *not*
// handled natively by Giac (it applies the condition to the expression, not the search domain,
// and silently gives the unrestricted answer back), so that shape is left for
// resolvePipeRestriction's usual best-effort handling below same as any other command.
const FMAX_FMIN_COMMANDS = new Set(['fMax', 'fMin']);

// True when `text` is headed by a bare "fMax(" or "fMin(" call - used by lib/plotSystem.js's
// parseSystemLine to keep a line like "fMax(x-x^3,x) | x>0" from being mistaken for a
// plottable inequality in x: its trailing "| x>0" restriction (see
// isCompleteFMaxFMinCallWithTrailingPipe just below) sits at depth 0, outside the call's own
// parens, so findTopLevelRelation there would otherwise find that ">" and read the whole line
// as "fMax(x-x^3,x) | x > 0", an inequality whose lhs/rhs both happen to be free only in x.
// fMax/fMin are commands that compute a value, never something with a curve/region of their
// own to plot - checked head-only (not the full isCompleteFMaxFMinCallWithTrailingPipe shape)
// so a bare "fMax(x-x^3,x)" with no restriction at all is excluded the same way, even though
// that shape already has no top-level relation to misparse in the first place.
export function isFMaxFMinCall(text) {
  const s = (text ?? '').trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  const nameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*)\(/);
  return !!nameMatch && FMAX_FMIN_COMMANDS.has(nameMatch[1]);
}

function isCompleteFMaxFMinCallWithTrailingPipe(body) {
  const head = CALL_HEAD_RE.exec(body);
  if (!head || !FMAX_FMIN_COMMANDS.has(head[1])) return false;
  const openIdx = head[0].length - 1;
  const close = findMatchingParen(body, openIdx);
  if (close === -1 || close === body.length - 1) return false;
  return body.slice(close + 1).trimStart()[0] === '|';
}

// A line that's just one or more equations and no command at all - "x^2-3=0", or a system
// as "x+y=5 and y-x=3" or "[x+y=5,y-x=3]" - almost always means "solve this", so wrap it the
// way a user reaching for the `solve` button (see EXPRESSION_BUTTONS in app.js) would. The
// same detection, but for equations involving a derivative of a *single* unknown function
// ("y'=y", "f''+f=0", or an initial-value problem spread over two lines like "y'=y" and
// "y(0)=8") means "solve this ODE" instead - wrapped in
// desolve(equations,independent_var,function) rather than solve(equations,vars); Giac accepts
// a list of equations there the same way it does for solve(), so any number of extra
// conditions on the same function are fine. What's still disallowed is a derivative *system*
// naming more than one distinct unknown function (e.g. "y'=z and z'=-y") - that's deliberately
// left going through solve() below for now, since desolve()'s own multi-function shape
// ([eq1,eq2],x,[f1,f2]) doesn't work yet and producing that call would just fail. Anything
// already wrapped in a call (including
// `solve(...)`/`desolve(...)` themselves) has its "=" at depth > 0 and is left untouched.
// `definitions` (variables and functions already assigned this session, see
// state.definitions in app.js) are excluded from solve()'s appended variable list - it's
// asked for only the genuinely free unknowns - and a call to one of its own defined
// functions is expanded (see expandKnownFunctionCalls) before that list is built, so e.g.
// "f(1)=2" for f(x):=a*x^2+b*x+c is recognized as a constraint on a, b, c, not on some
// variable named "f" (which it isn't - "f" is skipped as a function call either way, but
// without expansion nothing would take its place as the actual unknown). That variable is
// always given explicitly (see parseSolveVarList/parseSolveSolutions below, so the result
// can always be relabeled with which variable each value belongs to) - as a bracketed list
// for a system of more than one variable, but deliberately *not* bracketed for a single
// variable, even though Giac accepts "solve(eq,[x])" too and normally treats it the same as
// "solve(eq,x)": for a bare inequality specifically, the bracketed form has been observed to
// make Giac fall back to a numeric "Certificate of existence" result instead of solving it
// symbolically (e.g. "x>2" wrapped as "solve(x>2,[x])" comes back wrong; "solve(x>2,x)" is
// correct) - so the one-variable case always uses the plain, unbracketed form to avoid that.
export function wrapBareEquation(expr, definitions = new Map()) {
  const s = expr.trim();
  if (!s) return expr;
  const hasSemi = s.endsWith(';');
  let body = hasSemi ? s.slice(0, -1) : s;
  if (!body) return expr;

  // A restriction already wrapped in an explicit solve()/csolve()/fsolve()/zeros()/czeros()
  // call the user typed by hand - `body`'s own "|" then sits at depth > 0 (inside that call's
  // parens), invisible to findTopLevelPipeIndex just below, so it's handled separately here
  // first. See rewriteExplicitSolveCallPipe above.
  const explicitCallRewrite = rewriteExplicitSolveCallPipe(body, definitions);
  if (explicitCallRewrite === false) return expr;
  if (explicitCallRewrite != null) return hasSemi ? `${explicitCallRewrite};` : explicitCallRewrite;

  // fMax/fMin already handle a trailing "|" restriction natively - see
  // isCompleteFMaxFMinCallWithTrailingPipe above - so it's left untouched rather than run
  // through resolvePipeRestriction's usual (and here, wrong) "and"-folding below.
  if (isCompleteFMaxFMinCallWithTrailingPipe(body)) return expr;

  // A top-level "|" is a restriction on the bare equation/system before it - either a plain
  // parameter pin ("a*x+b=1|a=1 and b=2") substituted directly in, or a genuine filter
  // condition ("x^2=2|x>0") folded in as one more "and"-joined equation - see
  // resolvePipeRestriction above for why each is handled the way it is. Either way, this always
  // continues into the ordinary equation-detection below on the resolved text, rather than
  // handing anything back to Giac unresolved.
  const pipeRestriction = resolvePipeRestriction(body, definitions);
  body = pipeRestriction.text;

  let equationsText = null;
  let equationParts = null;

  if (body[0] === '[' && findMatchingBracket(body, 0) === body.length - 1) {
    const parts = splitTopLevel(body.slice(1, -1), ',');
    if (parts.length > 0 && parts.every((p) => hasTopLevelRelation(p.trim()))) {
      equationsText = body;
      equationParts = parts.map((p) => p.trim());
    }
  }

  if (equationsText == null) {
    const andParts = splitTopLevelKeyword(body, 'and');
    if (andParts.length > 1 && andParts.every((p) => hasTopLevelRelation(p.trim()))) {
      equationsText = body;
      equationParts = andParts.map((p) => p.trim());
    }
  }

  if (equationsText == null && hasTopLevelRelation(body)) {
    equationsText = body;
    equationParts = [body.trim()];
  }

  // No equation/system left to solve - either there never was a "|" restriction and `body`
  // is just a plain expression, or there was one and it resolved to a plain expression too
  // (e.g. "2*x+1|x=7" substitutes to "2*(7)+1", nothing to solve, just evaluate). The latter
  // still needs the resolved text returned (`body`, with pins substituted in), not the
  // original `expr` with its "|" still in it - Giac has no notion of that restriction syntax
  // on its own.
  if (equationsText == null) return pipeRestriction.changed ? (hasSemi ? `${body};` : body) : expr;

  // Multi-function systems disabled for now - desolve() doesn't handle the
  // [eq1,eq2],x,[f1,f2] shape correctly yet, so anything naming more than one distinct
  // primed function (e.g. "y'=z and z'=-y") falls through to solve() below same as before,
  // rather than producing a desolve() call that doesn't actually work. Multiple *equations*
  // for the *same* function (e.g. "y'=y" and "y(0)=8", an initial condition) are fine, though
  // - desolve() takes a list of those exactly like solve() does for a system. A primed name
  // that's already a defined algebraic function this session (f(x):=...) is filtered out
  // here rather than counted as an ODE unknown - "f'(3)=1" alongside "f(1)=2" means "add f's
  // own derivative as one more constraint on f's own parameters", not "solve an ODE for f",
  // and falls through to the solve() path below (via expandKnownFunctionCalls) same as any
  // other equation about f.
  const primedNames = collectPrimedFunctionNames(equationsText);
  const odeFuncNames = primedNames.filter((name) => definitions.get(name)?.kind !== 'function');
  if (odeFuncNames.length === 1) {
    const indepVar = pickIndependentVar(odeFuncNames);
    const eqsArg = equationParts.length > 1 ? `[${equationParts.join(',')}]` : equationParts[0];
    const wrapped = `desolve(${eqsArg},${indepVar},${odeFuncNames[0]})`;
    return hasSemi ? `${wrapped};` : wrapped;
  }

  const freeVars = collectFreeVariables(expandKnownFunctionCalls(equationsText, definitions), definitions);
  const varsArg = freeVars.length > 1 ? `,[${freeVars.join(',')}]` : freeVars.length === 1 ? `,${freeVars[0]}` : '';
  const wrapped = `solve(${equationsText}${varsArg})`;
  return hasSemi ? `${wrapped};` : wrapped;
}

// True when `raw` is a well-formed Giac expression that's free in `varName` (default "x") -
// not an equation/inequality (the kind of thing solve() itself returns), and not a lone
// number or a result with no variable left in it at all. Other free identifiers besides
// `varName` are fine (e.g. "a*x+b"): the plot panel offers a slider for each of those (see
// lib/plotParams.js), so a result doesn't need to be single-variable to be plottable, just to
// actually mention `varName`. Used by the history entry's "plot" button (see
// lib/plottable.js) to decide whether an output like "x^2+2*x+1" (from expand((x+1)^2), say)
// or "a*x+b" can be offered as y = <output> in the plot panel; `definitions` is deliberately
// not consulted here - the *evaluated* output already has every session variable/constant
// resolved to its value by Giac itself, so any name still present is genuinely free in this
// expression regardless of what the session knows elsewhere.
export function isPlottableInX(raw, varName = 'x') {
  const s = (raw ?? '').trim();
  if (!s || hasTopLevelRelation(s)) return false;
  const vars = collectFreeVariables(s, new Map());
  return vars.includes(varName);
}

// The input field is a multiline textarea so a system of equations can be typed one
// equation per line (Shift+Enter for a new line, plain Enter submits - see app.js). This
// trims each line and drops blank ones (so a trailing blank line from just pressing
// Shift+Enter isn't itself a missing equation), but otherwise leaves the line breaks alone -
// used for the history entry itself (see app.js's submit()), which keeps a system displayed
// the way it was typed, one equation per line. A single-line input passes through unchanged.
export function normalizeMultilineInput(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

// Lets a system of equations be typed across several lines (Shift+Enter) *as an argument to
// an explicit call* - solve, csolve, fsolve, zeros, czeros, or anything else - while still
// continuing that call's own syntax right after the equations, on the same line, e.g.
//   solve("x=y
//   y=3", [x,y])
// A newline inside the quotes is joined with " and " exactly like one outside them (see
// joinInputLines below), and the quotes themselves are then dropped - Giac has no notion of
// a quoted equation, so "x=y" and "y=3" need to reach it as bare syntax, not a string
// literal, same as if they'd been typed with no wrapper at all. The quotes exist only to
// mark where that joining should stop and the rest of the call (here ", [x,y])") resumes; a
// quoted span with no newline in it is left alone, since unwrapping it would silently turn
// an actual string argument (e.g. a scatter plot row's column name) into bare syntax for no
// reason.
function unwrapMultilineQuotes(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '"') {
      const close = text.indexOf('"', i + 1);
      if (close !== -1) {
        const inner = text.slice(i + 1, close);
        if (inner.includes('\n')) {
          out += inner.replace(/\n/g, ' and ');
          i = close + 1;
          continue;
        }
      }
    }
    out += text[i];
    i++;
  }
  return out;
}

// The string actually handed to the engine: same cleanup as normalizeMultilineInput, but
// each line joined with " and " instead of a newline - Xcas's own syntax for handing solve()
// several equations at once (see wrapBareEquation above), which is also exactly what
// giacToLatex already knows how to render. Quoted multi-line spans (see
// unwrapMultilineQuotes above) are unwrapped first so a system typed inside an explicit call
// joins the same way a bare one does.
export function joinInputLines(text) {
  return unwrapMultilineQuotes(normalizeMultilineInput(text)).replace(/\n/g, ' and ');
}

// All five take their variable as the last argument, either bare ("solve(x^2=2,x)",
// "fsolve(cos(x)=x,x)" - how they're most naturally typed by hand) or as a bracketed list
// ("solve(x^2=2,[x])" - what wrapBareEquation always produces for a bare equation). Only
// solve/csolve can take a *multi*-variable bracketed list ("[x,y]") for a system - Giac
// errors if fsolve/zeros/czeros are given one, so that shape is rejected for them here too
// (falling back to plain, unlabeled rendering) rather than mislabeling a result that doesn't
// actually correspond to a solved system.
const SOLVE_LIKE_COMMANDS = new Set(['solve', 'csolve', 'fsolve', 'zeros', 'czeros']);
const SYSTEM_CAPABLE_COMMANDS = new Set(['solve', 'csolve']);

// Recognizes a solve-like call in any of the shapes above and returns the variable name(s) in
// argument order, or null if `sentExpr` (the exact string just sent to the engine) isn't
// shaped like one (any other command, or a plain default-guess numeral in fsolve's place,
// etc). Used to relabel the solution(s) handed back (see parseSolveSolutions below) with the
// variable each slot belongs to, since a bare tuple/list on its own doesn't say which value is
// which variable. Also handles a call typed with no variable at all - e.g. "solve(x^2=2)" -
// the same way Giac itself does: inferred from whichever single free variable the equation
// actually mentions (see collectFreeVariables); left unlabeled (null) when that's ambiguous
// (zero or several free variables), same as it always was for a bare non-solve expression.
function parseSolveVarList(sentExpr, definitions = new Map()) {
  const s = sentExpr.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  const nameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*)\(/);
  if (!nameMatch || !body.endsWith(')')) return null;
  const name = nameMatch[1];
  if (!SOLVE_LIKE_COMMANDS.has(name)) return null;
  const openIdx = nameMatch[0].length - 1;
  if (findMatchingParen(body, openIdx) !== body.length - 1) return null;
  const args = splitTopLevel(body.slice(openIdx + 1, -1), ',');
  if (args.length === 1) {
    const freeVars = collectFreeVariables(args[0], definitions);
    return freeVars.length === 1 ? freeVars : null;
  }
  if (args.length < 2) return null;
  const last = args[args.length - 1].trim();

  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(last)) return [last];

  const bracketed = last.match(/^\[\s*([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)\s*\]$/);
  if (!bracketed) return null;
  const vars = bracketed[1].split(',').map((v) => v.trim());
  return vars.length === 1 || SYSTEM_CAPABLE_COMMANDS.has(name) ? vars : null;
}

// True when `sentExpr` (the exact string just sent to the engine) is a bare top-level call to
// integrate()/int() with no integration bounds - integrate(f), integrate(f,x) - i.e. an
// indefinite integral, whose result is an antiderivative that's only unique up to an additive
// constant, unlike integrate(f,x,a,b)'s definite (4-argument) form. Used to append "+C" to the
// *rendered* LaTeX only (see evaluate()/evaluateApprox()) - Giac's own output never includes an
// arbitrary constant, and `raw`/`text` are left untouched since those are what gets
// copied/reinserted (see reinsertableValue in historyEntry.js).
const INTEGRATE_NAME_RE = /^(integrate|int)$/i;

function isIndefiniteIntegral(sentExpr) {
  const s = sentExpr.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  const nameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*)\(/);
  if (!nameMatch || !body.endsWith(')') || !INTEGRATE_NAME_RE.test(nameMatch[1])) return false;
  const openIdx = nameMatch[0].length - 1;
  if (findMatchingParen(body, openIdx) !== body.length - 1) return false;
  const args = splitTopLevel(body.slice(openIdx + 1, -1), ',');
  return args.length === 1 || args.length === 2;
}

// Recognizes a *definite* integral - integrate(expr,var,lower,upper), or its "int" alias, the
// 4-argument form isIndefiniteIntegral above explicitly excludes - and returns
// {expr, variable, lower, upper}, or null if `rawInput` isn't shaped like one. Used by
// lib/plottable.js to offer a "plot" button on an entry like "int(x*sin(x),x,0,1)" that shows
// the integrand's own curve with the area between lower/upper shaded (see the plot panel's
// 'integral' row mode), the same way a `_cdf` call's own input is offered as its distribution
// with a region shaded (see parseDistributionCdfCall). Runs on the entry's own hand-typed input
// text, not a Giac-normalized sentExpr - so unlike isIndefiniteIntegral above (which only ever
// sees sentExpr after wrapBareEquation/normalizeAliasCommands have already run) this has to
// recognize "int" itself rather than assume it's already been rewritten to "integrate", but
// otherwise needs no other normalization since it never evaluates or rewrites the arguments,
// only splits the call apart into them verbatim.
export function parseDefiniteIntegralCall(rawInput) {
  const s = rawInput.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  const nameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*)\(/);
  if (!nameMatch || !body.endsWith(')') || !INTEGRATE_NAME_RE.test(nameMatch[1])) return null;
  const openIdx = nameMatch[0].length - 1;
  if (findMatchingParen(body, openIdx) !== body.length - 1) return null;
  const args = splitTopLevel(body.slice(openIdx + 1, -1), ',');
  if (args.length !== 4) return null;
  const variable = args[1].trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) return null;
  return { expr: args[0].trim(), variable, lower: args[2].trim(), upper: args[3].trim() };
}

// Appends "+C" to a rendered LaTeX antiderivative - "\\int ... dx" style spacing isn't in play
// here (this runs on the *result*, not the integral notation itself), so a plain textual
// append is enough; skipped when there's no LaTeX to append to (e.g. fetchLatex failed).
function appendArbitraryConstant(latex) {
  return latex == null ? latex : `${latex}+C`;
}

// Strips as many layers of a fully-enclosing, matched outer "(...)" pair as `s` has - used
// below (see normalizeSolutionValue) because Giac sometimes wraps a whole conjunction of
// relations in its own redundant outer parens (e.g. "((x>5) and (x<10))" for
// "solve(x>5 and x<10,x)"), on top of the parens each individual relation already carries.
function stripRedundantOuterParens(s) {
  while (s.length >= 2 && s[0] === '(' && s[s.length - 1] === ')' && findMatchingParen(s, 0) === s.length - 1) {
    s = s.slice(1, -1);
  }
  return s;
}

// A solve() value that's really a relation (see hasTopLevelRelation) - a single inequality
// or a conjunction/disjunction of several - can come wrapped in its own redundant outer
// parens. Unwrapping first, only when doing so actually reveals a relation (never for a
// plain value that legitimately starts and ends with its own parens), means both the
// relation check and the value ultimately shown (see parseSolveSolutions below) drop that
// outer wrapping - "(x>5) and (x<10)" rather than "x=((x>5) and (x<10))". Each individual
// relation keeps its own parens; only the single redundant pair around the whole thing goes.
function normalizeSolutionValue(value) {
  const stripped = stripRedundantOuterParens(value);
  return reorderConstantRadicalSum(stripped !== value && hasTopLevelRelation(stripped) ? stripped : value);
}

// Turns a solve-like call's raw result - solve/csolve's own "list[[v1,v2],[v1,v2],...]" (each
// inner list one solution, in the same order as `varNames`), or fsolve/zeros/czeros's flatter
// "[v1,v2,...]" (always single-variable, so each element directly *is* one solution's value,
// not wrapped in its own one-element tuple) - into one labeled clause per solution, e.g.
// "x=1 and y=4". With more than one solution each variable also gets a subscript naming which
// solution it belongs to ("x_1=1 and y_1=4", "x_2=3 and y_2=-2", ...) - the caller
// (evaluate()/evaluateApprox()) puts one clause per line rather than running them together, so
// the subscript is what actually distinguishes them. Returns null for any shape that doesn't
// match - no solutions ("[]"), or a result that isn't actually a plain list of
// `varNames`-length tuples (or, for one variable, of bare values) - so the caller falls back
// to showing Giac's own output untouched.
//
// Also returns `reinsertRaw`: a copy-friendly form of the solution(s), left undefined (meaning:
// caller keeps Giac's own raw list) whenever there's nothing worth simplifying - a system
// (more than one variable) with more than one solution, where the double nesting is the only
// thing that says which value belongs to which variable in which solution. Otherwise:
// - exactly one solution: unwrapped all the way down to its bare value for one equation
//   ("list[[6]]" -> "6"), or down to just its own value list for a system ("list[[6,5]]" ->
//   "[6,5]", since that inner list is still needed to tell the variables apart).
// - one equation, several solutions: flattened out of their needless one-per-solution
//   wrapping into a single flat list ("list[[-sqrt(2)],[sqrt(2)]]" -> "list[-sqrt(2),sqrt(2)]").
// Parses solve/csolve's own "list[[v1,v2],[v1,v2],...]" (each inner list one solution, in the
// same order as `varNames`), or fsolve/zeros/czeros's flatter "[v1,v2,...]" (always
// single-variable, so each element directly *is* one solution's value, not wrapped in its own
// one-element tuple), into an array of tuples - one array of `varNames.length` values per
// solution. Returns null for anything that isn't actually shaped like one of those (not
// bracket-wrapped at all, no solutions ("[]"), or a tuple whose length doesn't match
// `varNames`) - shared by parseSolveSolutions (the exact/"=" path) and
// formatSolveResultApprox (evaluateApprox()'s "≈" path) below.
function parseSolveTuples(raw, varNames) {
  let inner;
  if (raw.startsWith('list[') && raw.endsWith(']')) inner = raw.slice(5, -1);
  else if (raw.startsWith('[') && raw.endsWith(']')) inner = raw.slice(1, -1);
  else return null;
  if (!inner.trim()) return null;

  const tuples = [];
  for (const sol of splitTopLevel(inner, ',')) {
    const t = sol.trim();
    if (t.startsWith('[') && t.endsWith(']') && findMatchingBracket(t, 0) === t.length - 1) {
      const values = splitTopLevel(t.slice(1, -1), ',').map((v) => normalizeSolutionValue(v.trim()));
      if (values.length !== varNames.length) return null;
      tuples.push(values);
    } else if (varNames.length === 1) {
      tuples.push([normalizeSolutionValue(t)]);
    } else {
      return null;
    }
  }
  return tuples;
}

// solve() hands back an inequality solution (e.g. "x>6") as just another list element,
// exactly like it would a plain value - labeling it the same way a plain value gets labeled
// would double up on the variable ("x=x>6"). A value that's already its own top-level
// relation is shown as-is instead, dropping the "name[_idx]=" prefix entirely (not just the
// "name=" part) since the value already says which variable it constrains. piToTau only
// touches this *display* copy of each value, never the plain `values` themselves -
// reinsertRaw/tuples (raw/saveExpr's source, see formatSolveResult/buildSaveAssignment) stay
// in terms of pi, which is always valid Giac syntax; "tau" isn't bound to anything in the
// engine, so it'd be a broken reference if reinserted or saved.
//
// True when `value` (one solve()-style exact-mode value, before piToTau/roundEmbeddedDecimals)
// contains a raw decimal-point literal anywhere in it - see roundEmbeddedDecimals above for why
// that's always a sign it's really one of Giac's own numeric fallbacks (exact() never
// introduces a decimal into a genuinely symbolic result, e.g. exact(0.5) is 1/2, not 0.5),
// however this string ends up labeled - used by labelSolveTuples below to show such a value
// with "≈" rather than "=", even though it came from the sheet's own "exact" evaluation path.
const EMBEDDED_DECIMAL_TEST_RE = /\d+\.\d+/;

// Builds one {text, latex} fragment per solution - each entry is `tuples.length` values long
// (one per variable in `varNames`), joined with " and "/AND_LATEX_JOINER the same way
// formatSolveResultApprox's own formatSolveValueFragment-based fragments are. `values`
// (untouched, unrounded) is what reinsertRaw/saveExpr are built from elsewhere (see
// parseSolveSolutions/buildSaveAssignment) - roundEmbeddedDecimals/the "≈" labeling here only
// ever reshape the *displayed* text/latex, so copying/saving a solution still gets Giac's full,
// unrounded numeric fallback value. Shared by parseSolveSolutions below and
// parseCertificateOfExistence's single-witness-point case.
function labelSolveTuples(tuples, varNames) {
  return tuples.map((values, idx) => {
    const suffix = tuples.length > 1 ? `_${idx + 1}` : '';
    const fragments = varNames.map((name, i) => {
      const value = values[i];
      const display = roundEmbeddedDecimals(piToTau(value));
      // A relation (e.g. "x>6") is shown using its own value as-is, no "name=" label at all -
      // the value already says which variable it constrains (see formatSolveResult's own
      // comment on this same shape for formatSolveValueFragment's approx counterpart).
      if (hasTopLevelRelation(value)) return { text: display, latex: giacToLatex(display) };
      const label = `${name}${suffix}`;
      if (!EMBEDDED_DECIMAL_TEST_RE.test(value)) {
        return { text: `${label}=${display}`, latex: giacToLatex(`${label}=${display}`) };
      }
      // Built from separately-latexed pieces (rather than latexing a single "label ≈ display"
      // string whole) since "≈" isn't valid Giac syntax for giacToLatex to parse - mirrors
      // formatSolveValueFragment's own approx branch.
      const labelLatex = giacToLatex(label);
      const valueLatex = giacToLatex(display);
      return {
        text: `${label} ≈ ${display}`,
        latex: labelLatex != null && valueLatex != null ? `${labelLatex} \\approx ${valueLatex}` : null,
      };
    });
    return {
      text: fragments.map((f) => f.text).join(' and '),
      latex: fragments.every((f) => f.latex != null) ? fragments.map((f) => f.latex).join(AND_LATEX_JOINER) : null,
    };
  });
}

function parseSolveSolutions(raw, varNames) {
  const tuples = parseSolveTuples(raw, varNames);
  if (!tuples) return null;

  const clauses = labelSolveTuples(tuples, varNames);

  let reinsertRaw;
  if (tuples.length === 1) {
    reinsertRaw = tuples[0].length === 1 ? tuples[0][0] : `[${tuples[0].join(',')}]`;
  } else if (varNames.length === 1) {
    reinsertRaw = `list[${tuples.map((values) => values[0]).join(',')}]`;
  }

  return { clauses, reinsertRaw, tuples };
}

// Builds a Giac assignment statement that pins every one of `varNames` to its own solved
// value(s), for the entry's own "save" button/"s" shortcut (see lib/saveable.js) - "x=1" saves
// as "x:=1"; several solutions for one variable ("x_1=sqrt(2)", "x_2=2" - see
// parseSolveSolutions's subscripting) collect into one list, "x:=list[sqrt(2),2]"; several
// variables (a system) save simultaneously via Xcas's own comma-separated assignment form,
// "a,b:=1,2" (see parseMultiDefinition in definitions.js, which already understands this
// shape). `tuples` is one array per solution, each `varNames.length` values long - exactly
// what parseSolveSolutions/formatSolveResultApprox already build for `clauses`, so both share
// this rather than re-parsing rendered text. Returns null when there's nothing sensible to
// assign: no solutions, or any value that's itself a relation rather than a plain value (an
// inequality solution, e.g. "x>6" - there's no single value there to pin the name to).
function buildSaveAssignment(tuples, varNames) {
  if (!tuples || tuples.length === 0 || !varNames || varNames.length === 0) return null;
  if (tuples.some((values) => values.some((v) => hasTopLevelRelation(v)))) return null;
  const rhs = varNames.map((_, i) => {
    const values = tuples.map((t) => t[i]);
    return values.length > 1 ? `list[${values.join(',')}]` : values[0];
  });
  return varNames.length > 1 ? `${varNames.join(',')}:=${rhs.join(',')}` : `${varNames[0]}:=${rhs[0]}`;
}

// Stacks each already-labeled solution clause's own latex (see labelSolveTuples) on its own row
// via MathJax's `gathered` environment - the same technique historyEntry.js uses for a
// multi-line input. Returns null, same as giacToLatex itself, if any clause's latex is missing.
function renderGatheredLatex(clauses) {
  return clauses.every((c) => c.latex != null) ? `\\begin{gathered}${clauses.map((c) => c.latex).join('\\\\')}\\end{gathered}` : null;
}

// Builds the {text, latex} pair for a solve() result once it's known which variables solve()
// solve()'s own numeric fallback for a system/inequality it couldn't resolve symbolically:
// instead of the usual list of solution tuples, it hands back one witness point paired with a
// fixed English sentence, e.g. `[[-1,0],"Certificate of existence, more solutions may exist"]`
// for a 2-variable system - triggered by the bracketed solve() var list wrapBareEquation always
// uses for more than one unknown (see its own comment on that quirk). parseSolveTuples can't
// parse this as ordinary solution tuples - the sentence isn't a value, and its own internal
// comma throws off splitTopLevel, which has no notion of string quoting - so without this it
// falls all the way through formatSolveResult to the generic fetchLatex path and renders as
// Giac's raw bracket/quote syntax verbatim. The sentence itself is a fixed string Giac's engine
// emits for this exact fallback (not something to pattern-match loosely), so it's matched
// literally rather than parsed generically. Returns null if `raw` isn't shaped like this at all.
const CERTIFICATE_OF_EXISTENCE_SENTENCE = 'Certificate of existence, more solutions may exist';
const CERTIFICATE_OF_EXISTENCE_SUFFIX = `,"${CERTIFICATE_OF_EXISTENCE_SENTENCE}"]`;
function parseCertificateOfExistence(raw, varNames) {
  if (!raw.startsWith('[') || !raw.endsWith(CERTIFICATE_OF_EXISTENCE_SUFFIX)) return null;
  const pointText = raw.slice(1, raw.length - CERTIFICATE_OF_EXISTENCE_SUFFIX.length);
  // Reuses parseSolveTuples by wrapping the single witness point back into the one-tuple list
  // shape it expects (`[x,y]` -> `[[x,y]]`), rather than duplicating its tuple-parsing logic.
  const tuples = parseSolveTuples(`[${pointText}]`, varNames);
  return tuples && tuples.length === 1 ? tuples : null;
}

// solve() (and fsolve/zeros/czeros) represent "no solutions" as a bare empty list - "[]", or
// "list[]" from solve()/csolve() - which is exactly the shape parseSolveTuples's own "empty
// inner" check (see its comment above) already rejects, so without this it falls all the way
// through formatSolveResult to the generic fallback and renders as Giac's raw, near-invisible
// empty brackets. Matched literally against the two shapes Giac actually emits, rather than
// reusing parseSolveTuples's own emptiness check directly, since that check also rejects other
// shapes (e.g. malformed input) it isn't safe to relabel this way.
function isEmptySolveList(raw) {
  const trimmed = raw.trim();
  return trimmed === '[]' || trimmed === 'list[]';
}

// Builds the {text, latex} pair for a solve() result once it's known which variables solve()
// was given (see parseSolveVarList) - shared by evaluate() and both spots in evaluateApprox()
// that need it. Returns null (meaning: fall back to Giac's own rendering) whenever `varNames`
// is null or `raw` isn't actually shaped like a solve() result (see parseSolveSolutions), its
// "certificate of existence" numeric fallback (see parseCertificateOfExistence), or an empty
// solution list (see isEmptySolveList). `saveExpr`
// (see buildSaveAssignment) is the entry's own "save" button's assignment statement, or null
// when this result isn't a plain enough value to save - always null for the certificate case,
// since a witness point isn't the full solution set and shouldn't be offered as one to save.
function formatSolveResult(raw, varNames) {
  const parsed = varNames && parseSolveSolutions(raw, varNames);
  if (parsed) {
    const { clauses, reinsertRaw, tuples } = parsed;
    return {
      text: clauses.map((c) => c.text).join('\n'),
      latex: clauses.length === 1 ? clauses[0].latex : renderGatheredLatex(clauses),
      raw: reinsertRaw !== undefined ? reinsertRaw : raw,
      saveExpr: buildSaveAssignment(tuples, varNames),
    };
  }

  const certificateTuples = varNames && parseCertificateOfExistence(raw, varNames);
  if (certificateTuples) {
    const clause = labelSolveTuples(certificateTuples, varNames)[0];
    const note = t('found numerically — more solutions may exist');
    return {
      text: `${clause.text} (${note})`,
      latex: clause.latex != null ? `${clause.latex}\\quad(\\text{${note}})` : null,
      raw,
      saveExpr: null,
    };
  }

  if (varNames && isEmptySolveList(raw)) {
    return { text: 'no solutions', latex: '\\text{no solutions}', raw, saveExpr: null };
  }

  return null;
}

// Recognizes a fMax(...)/fMin(...) call and returns the variable it searched over, or null if
// `sentExpr` isn't shaped like one that can be labeled - mirrors parseSolveVarList above, but
// fMax/fMin only ever take one variable, either bare ("fMax(x-x^3,x)") or as its own domain
// restriction ("fMax(x-x^3,x=0..inf)" - see wrapBareEquation's own comment on that shape, and
// isCompleteFMaxFMinCallWithTrailingPipe for why a trailing "|condition" left after the call's
// closing paren doesn't change which variable this is - it's stripped here the same way, purely
// to still find the call underneath it).
function parseFMaxFMinVarName(sentExpr) {
  const s = sentExpr.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  const nameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*)\(/);
  if (!nameMatch || !FMAX_FMIN_COMMANDS.has(nameMatch[1])) return null;
  const openIdx = nameMatch[0].length - 1;
  const close = findMatchingParen(body, openIdx);
  if (close === -1) return null;
  const trailing = body.slice(close + 1).trim();
  if (trailing !== '' && trailing[0] !== '|') return null;
  const args = splitTopLevel(body.slice(openIdx + 1, close), ',');
  if (args.length !== 2) return null;
  const varArg = args[1].trim();
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(varArg)) return varArg;
  const rangeMatch = varArg.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/);
  return rangeMatch ? rangeMatch[1] : null;
}

// fMax/fMin hand back their result(s) as a "seq" rather than solve()'s own list[[...]] shape -
// a single result comes wrapped as "seq[<value>]", but Giac quirkily prints more than one
// completely unwrapped, as a bare top-level comma list ("<v1>,<v2>,...", no brackets at all).
// Reshaped here into the same one-tuple-per-solution shape parseSolveTuples already produces
// (each tuple a single-value array, since fMax/fMin are always single-variable), so the rest of
// the solve() labeling/rendering machinery (labelSolveTuples, buildSaveAssignment,
// renderGatheredLatex, formatSolveValueFragment) can be reused as-is. Returns null for an
// empty/unparseable result, or one where the search found no actual point (unbounded, "undef")
// - Giac represents "no maximum/minimum exists" as a bare "+infinity"/"-infinity"/"undef"
// value, which isn't a point to label "x=" - so this is left unlabeled, falling through to the
// generic rendering below, same as it was before this labeling existed.
function parseFMaxFMinTuples(raw) {
  const inner = raw.startsWith('seq[') && raw.endsWith(']') && findMatchingBracket(raw, 3) === raw.length - 1 ? raw.slice(4, -1) : raw;
  if (!inner.trim()) return null;
  const values = splitTopLevel(inner, ',').map((v) => normalizeSolutionValue(v.trim()));
  if (values.some((v) => /^[+-]?(infinity|undef)$/i.test(v))) return null;
  return values.map((v) => [v]);
}

// Builds the {text, latex, raw, saveExpr} quadruple for a fMax()/fMin() result once it's known
// which variable it searched over (see parseFMaxFMinVarName) - mirrors formatSolveResult, e.g.
// "x=1/3*sqrt(3)" rather than the bare "seq[1/3*sqrt(3)]" Giac itself returns, with each of
// several solutions subscripted the same way solve()'s are (see labelSolveTuples). `raw` is
// left as just the bare value(s) - never the "x=" label - so copying the result (see
// historyEntry.js) reinserts just the value, same as solve()'s own single-solution case.
function formatFMaxFMinResult(raw, varName) {
  if (!varName) return null;
  const tuples = parseFMaxFMinTuples(raw);
  if (!tuples) return null;
  const varNames = [varName];
  const clauses = labelSolveTuples(tuples, varNames);
  const reinsertRaw = tuples.length === 1 ? tuples[0][0] : `list[${tuples.map((t) => t[0]).join(',')}]`;
  return {
    text: clauses.map((c) => c.text).join('\n'),
    latex: clauses.length === 1 ? clauses[0].latex : renderGatheredLatex(clauses),
    raw: reinsertRaw,
    saveExpr: buildSaveAssignment(tuples, varNames),
  };
}

// evaluateApprox()'s counterpart to formatFMaxFMinResult - mirrors formatSolveResultApprox,
// pairing fMax/fMin's un-evalf'd and evalf'd results value-for-value (see
// formatSolveValueFragment) so each solution is labeled "=" or "≈" on its own. Returns null
// (meaning: caller falls back to formatFMaxFMinResult(approxRaw, varName), the plain "="
// labeling) whenever `varName` is null or the two raw strings don't pair up value-for-value.
function formatFMaxFMinResultApprox(exactRaw, approxRaw, varName) {
  if (!varName) return null;
  const exactTuples = parseFMaxFMinTuples(exactRaw);
  const approxTuples = parseFMaxFMinTuples(approxRaw);
  if (!exactTuples || !approxTuples || exactTuples.length !== approxTuples.length) return null;

  const textClauses = [];
  const latexClauses = [];
  const reinsertTuples = [];
  for (let i = 0; i < exactTuples.length; i++) {
    const suffix = exactTuples.length > 1 ? `_${i + 1}` : '';
    const fragment = formatSolveValueFragment(`${varName}${suffix}`, exactTuples[i][0], approxTuples[i][0]);
    textClauses.push(fragment.text);
    latexClauses.push(fragment.latex);
    reinsertTuples.push([fragment.value]);
  }

  const reinsertRaw = reinsertTuples.length === 1 ? reinsertTuples[0][0] : `list[${reinsertTuples.map((t) => t[0]).join(',')}]`;
  return {
    text: textClauses.join('\n'),
    latex: latexClauses.length === 1 ? latexClauses[0] : latexClauses.every(Boolean) ? `\\begin{gathered}${latexClauses.join('\\\\')}\\end{gathered}` : null,
    raw: reinsertRaw,
    saveExpr: buildSaveAssignment(reinsertTuples, [varName]),
  };
}

// Recognizes a desolve(...) call and returns the name of the unknown function it solves for,
// or null if `sentExpr` isn't shaped like one desolve() can be labeled for. Mirrors
// parseSolveVarList above, but desolve's own return value is already just the solution
// expression itself (not a tuple/list needing unwrapping - see parseSolveSolutions), so all
// that's needed here is the function's name to prefix it with (see formatDesolveResult).
// Only a single, bare function name is handled - a bracketed list (a system, e.g.
// "desolve([...],x,[y,z])") is left unlabeled since wrapBareEquation itself never produces
// one right now (systems don't work with desolve yet - see its own comment) and a
// hand-typed one wouldn't say which list slot is which solution anyway.
function parseDesolveFuncName(sentExpr) {
  const s = sentExpr.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  if (!/^desolve\(/i.test(body) || !body.endsWith(')')) return null;
  const openIdx = body.indexOf('(');
  if (findMatchingParen(body, openIdx) !== body.length - 1) return null;
  const args = splitTopLevel(body.slice(openIdx + 1, -1), ',');
  if (args.length === 0) return null;
  const last = args[args.length - 1].trim();
  if (args.length >= 2 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(last)) return last;
  // No explicit function argument (e.g. a hand-typed "desolve(y'=y)") - fall back to whatever
  // single function the equation itself names as a derivative.
  const funcNames = collectPrimedFunctionNames(args[0]);
  return funcNames.length === 1 ? funcNames[0] : null;
}

// Builds the {text, latex, raw} triple for a desolve() result once it's known which function
// desolve() was solving for (see parseDesolveFuncName) - labels the display as "y=<solution>"
// (matching how formatSolveResult labels solve()'s own results), e.g. "y=e^x" rather than the
// bare "e^x" Giac itself returns, while `raw` stays the bare, unlabeled solution so copying it
// back out (see historyEntry.js) reinserts just the expression, not "y=" along with it.
function formatDesolveResult(raw, funcName) {
  if (!funcName) return null;
  raw = reorderConstantRadicalSum(raw);
  // `raw` itself stays pi-based and unrounded (see piToTau's other call sites for why); only
  // the displayed clause/text/latex use the tau-converted, digit-rounded form.
  const clause = `${funcName}=${roundEmbeddedDecimals(piToTau(raw))}`;
  return { text: clause, latex: giacToLatex(clause) || null, raw };
}

// Low-level access to the engine for callers (plotting) that need to run their own
// caseval expression and parse the raw string themselves, skipping the scalar-result
// shaping (quote stripping, latex round-trip) that evaluate() does.
export function evaluateRaw(expr) {
  return rawEvalAsync(expr);
}

// Giac has no sinusoidal regression of its own (see cascmd_en658-663 for the
// linear/exponential/logarithmic/power/polynomial/logistic regressions it does have), and
// even where it does, its native argument order/return shape isn't worth depending on here -
// so every <type>_regression(xcoords,ycoords) name below is recognized and handled entirely
// on the JS side (see regression.js for everything but sinusoidal, sinRegression.js for
// that) rather than ever being sent to the engine as-is. Must match the call names
// REGRESSION_TYPES (regressionParams.js) builds for the RegressionMenu UI.
const REGRESSION_NAMES = new Set([
  'linear_regression',
  'quadratic_regression',
  'cubic_regression',
  'power_regression',
  'exponential_regression',
  'logarithmic_regression',
  'logistic_regression',
  'sinusoidal_regression',
]);

// Recognizes a top-level call to one of REGRESSION_NAMES and returns its canonical name plus
// its two argument expressions verbatim, unevaluated - or null if `expr` isn't shaped like
// one (some other command, or the wrong argument count). Mirrors parseDesolveFuncName/
// parseSolveVarList above. Exported for plottableInputForEntry (lib/plottable.js), which
// reuses it to offer a regression command's own (x,y) data as a scatter plot alongside its
// fitted curve.
export function parseRegressionCall(expr) {
  const s = expr.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  const nameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_]*)\(/);
  if (!nameMatch || !body.endsWith(')')) return null;
  const name = nameMatch[1].toLowerCase();
  if (!REGRESSION_NAMES.has(name)) return null;
  const openIdx = nameMatch[0].length - 1;
  if (findMatchingParen(body, openIdx) !== body.length - 1) return null;
  const args = splitTopLevel(body.slice(openIdx + 1, -1), ',');
  return args.length === 2 ? { name, xExpr: args[0].trim(), yExpr: args[1].trim() } : null;
}

// Parses a Giac list-of-numbers string ("[1,2.5,-3e-1]") into JS numbers, NaN for anything
// that isn't a plain real (mirrors parseSampleList in plotSample.js, kept separate here to
// avoid a circular import between the two modules).
const NUMBER_LIST_TOKEN_RE = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
function parseNumberList(raw) {
  const s = raw.trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = s.slice(1, -1);
  if (!inner.trim()) return [];
  return splitTopLevel(inner, ',').map((tok) => {
    const t = tok.trim();
    return NUMBER_LIST_TOKEN_RE.test(t) ? parseFloat(t) : NaN;
  });
}

// Rounds a fitted coefficient to 10 significant digits before it's spliced into the result
// formula - the raw float straight out of fitSinusoid's grid/golden-section search carries
// meaningless noise past that (e.g. 1.9999999999999991 for a true amplitude of 2), and unlike
// every other number in this app, this one never passes through Giac's own display rounding.
function formatFitNumber(n) {
  return Number.isFinite(n) ? Number(n.toPrecision(10)).toString() : '0';
}

// Appends `value` (rounded via formatFitNumber) to `expr` as an explicitly signed term -
// "x-0.7" rather than "x+-0.7" (which Giac itself would happily accept and simplify, but
// only after a round trip through the engine - not worth risking here, since a bare "x"
// handed to the engine for cleanup would evaluate away to a number if the user's session has
// already assigned x a value, e.g. "x:=5", breaking the whole point of this being a function
// of x). Drops the term entirely when it rounds to exactly zero, matching what Giac's own
// arithmetic simplification would do with it anyway.
function appendSignedTerm(expr, value) {
  const s = formatFitNumber(value);
  if (s === '0') return expr;
  return s.startsWith('-') ? `${expr}-${s.slice(1)}` : `${expr}+${s}`;
}

// Builds "c[d]*x^d + ... + c[1]*x + c[0]" (descending degree, as Giac-ready text) from a
// fitPolynomial coefficient array - degree-1 terms use "*x" not "*x^1", and the constant
// term has no "*x^0". Zero coefficients are dropped entirely (matching what Giac's own
// arithmetic simplification would do with them anyway), except a lone "0" survives if every
// coefficient rounds to zero.
function buildPolynomialFormula(coeffs) {
  const degree = coeffs.length - 1;
  const powerSuffix = (k) => (k === 0 ? '' : k === 1 ? 'x' : `x^${k}`);
  let formula = null;
  for (let k = degree; k >= 0; k--) {
    const mag = formatFitNumber(Math.abs(coeffs[k]));
    if (mag === '0') continue;
    const term = powerSuffix(k) ? `${mag}*${powerSuffix(k)}` : mag;
    const signedTerm = coeffs[k] < 0 ? `-${term}` : formula === null ? term : `+${term}`;
    formula = formula === null ? signedTerm : formula + signedTerm;
  }
  return formula ?? '0';
}

// One entry per name in REGRESSION_NAMES above: takes the cleaned (xs,ys) number arrays and
// returns the fitted curve's right-hand side as Giac-ready text (see regression.js/
// sinRegression.js for the actual least-squares math, and formatFitNumber/appendSignedTerm
// above for why every coefficient is rounded and explicitly signed before being spliced in).
const REGRESSION_FORMULAS = {
  linear_regression: (xs, ys) => buildPolynomialFormula(fitPolynomial(xs, ys, 1)),
  quadratic_regression: (xs, ys) => buildPolynomialFormula(fitPolynomial(xs, ys, 2)),
  cubic_regression: (xs, ys) => buildPolynomialFormula(fitPolynomial(xs, ys, 3)),
  power_regression: (xs, ys) => {
    const { a, b } = fitPower(xs, ys);
    return `${formatFitNumber(a)}*x^${formatFitNumber(b)}`;
  },
  exponential_regression: (xs, ys) => {
    const { a, b } = fitExponential(xs, ys);
    return `${formatFitNumber(a)}*exp(${formatFitNumber(b)}*x)`;
  },
  logarithmic_regression: (xs, ys) => {
    const { a, b } = fitLogarithmic(xs, ys);
    return appendSignedTerm(`${formatFitNumber(a)}*ln(x)`, b);
  },
  logistic_regression: (xs, ys) => {
    const { a, b, c } = fitLogistic(xs, ys);
    return `${formatFitNumber(c)}/(1+${formatFitNumber(a)}*exp(${formatFitNumber(-b)}*x))`;
  },
  sinusoidal_regression: (xs, ys) => {
    const fit = fitSinusoid(xs, ys);
    const innerArg = appendSignedTerm(`${formatFitNumber(fit.b)}*x`, fit.c);
    const amplitudeTerm = `${formatFitNumber(fit.a)}*sin(${innerArg})`;
    return appendSignedTerm(amplitudeTerm, fit.d);
  },
};

// Handles a recognized <type>_regression(xExpr,yExpr) call: evaluates both argument
// expressions numerically (each must resolve to a same-length list of reals - a literal
// list, or a variable holding one, e.g. a Table column) and fits the named curve type to the
// resulting points via REGRESSION_FORMULAS. Builds its own {raw,text,latex} result directly,
// the same way formatDesolveResult does, rather than routing "y=<formula>" through
// evaluate()/evaluateApprox() - wrapBareEquation would otherwise treat that bare "=" as an
// equation to *solve* for x and y instead of a formula to display.
async function evaluateRegression(name, xExpr, yExpr) {
  const outX = await rawEvalAsync(`evalf(${normalizePowerCalls(xExpr)})`);
  if (outX.startsWith('GIAC_ERROR')) return { raw: outX, isError: true, text: outX.slice(11).trim(), latex: null, isGraphics: false };
  const outY = await rawEvalAsync(`evalf(${normalizePowerCalls(yExpr)})`);
  if (outY.startsWith('GIAC_ERROR')) return { raw: outY, isError: true, text: outY.slice(11).trim(), latex: null, isGraphics: false };

  const xs = parseNumberList(outX);
  const ys = parseNumberList(outY);
  const errorResult = (text) => ({ raw: 'GIAC_ERROR ' + text, isError: true, text, latex: null, isGraphics: false });
  if (!xs || !ys) {
    return errorResult(t('{name} expects two lists of numbers, e.g. {name}([1,2,3],[0,1,0]).', { name }));
  }

  let formula;
  try {
    const n = Math.min(xs.length, ys.length);
    formula = REGRESSION_FORMULAS[name](xs.slice(0, n), ys.slice(0, n));
  } catch (err) {
    return errorResult(err.message);
  }

  const clause = `y=${formula}`;
  return { raw: formula, isError: false, text: clause, latex: giacToLatex(clause) || null, isGraphics: false };
}

// Giac's own autosimplify() flag (0=none, 1=regroup, 2=simplify) only governs what a real
// Xcas session auto-applies to a line's result inside its own command loop - it does
// nothing for a bare caseval() call like this app makes, so evaluate() below has to
// replicate it itself by re-running the result through regroup()/simplify() when the level
// is above 0 (see applyAutosimplify). This module-level level is what that re-run reads;
// the engine-side flag is still set too, for any print statement inside multi-line input.
let autosimplifyLevel = 1;

export function setAutosimplifyLevel(level) {
  autosimplifyLevel = level;
  return rawEvalAsync(`autosimplify(${level})`);
}

// Re-simplifies a final result per the current autosimplify level. Only ever applied to
// the generic fallback branch of evaluate() (see there) - not to solve()/desolve()'s own
// specially-formatted output, which this would otherwise reshape (e.g. solve()'s "[-2,2]"
// list becomes the set "{-2,2}" under regroup/simplify, breaking the "x1=-2, x2=2" tuple
// labeling). Level 2 is a real trade-off, not a bug: simplify() also undoes an explicit
// factor() call's result back into expanded form, exactly as autosimplify(2) does in a real
// Xcas session - level 1 (regroup) still collects like terms (x+x -> 2*x) without that.
async function applyAutosimplify(out) {
  if (autosimplifyLevel === 0) return out;
  const wrapped = autosimplifyLevel === 2 ? `simplify(${out})` : `regroup(${out})`;
  const result = stripTrailingSemicolon(await rawEvalAsync(wrapped));
  return result.startsWith('GIAC_ERROR') ? out : result;
}

// Whether results should be expressed in terms of tau (= 2*pi) instead of pi - the
// "tau/pi" setting (see app.js's settings menu). Giac itself has no native notion of this
// (it doesn't know "tau" at all, let alone how to prefer it over pi - see piToTau below),
// so unlike autosimplifyLevel above this is never told to the engine; it's purely this
// module's own final-value rewrite, applied wherever an exact value is about to become part
// of a result (see its call sites in evaluate()/evaluateApprox()/parseSolveSolutions/
// formatSolveResultApprox/formatDesolveResult below).
let tauMode = false;

export function setTauMode(on) {
  tauMode = on;
}

// The "paumode" easter egg (see the literal "paumode" command handled in app.js's submit())
// - once typed and entered, every pi-multiple result is expressed in multiples of pau
// (= 3/2*pi) instead, taking priority over tauMode above (a result can't be shown in both
// tau and pau at once, so pau wins whenever both are on).
let pauMode = false;

export function setPauMode(on) {
  pauMode = on;
}

// How many significant digits an approximate numeric result is ever *displayed* with (see the
// "Digits" setting in app.js's settings menu) - the actual setting lives in numberDisplay.js
// (shared with giacToLatex.js's own live input-preview renderer, which can't import this module
// itself - see there for why). Purely a display-time rounding, same as tauMode above - it never
// touches `raw` (what a result's own copy/reinsertion/save uses, see reinsertableValue/
// saveable.js), only the text/latex shown for it, so copying a result always gets Giac's full,
// unrounded computation regardless of this setting.
export function setDigits(n) {
  setDisplayDigits(n);
}

// Rewrites every "coefficient*pi" term in `s` (a piece of Giac syntax, e.g. a solve()
// solution or a plain evaluated value) into the equivalent "coefficient'*tau" term, since
// pi = tau/2 - "pi/2" becomes "tau/4", "2*pi/3" becomes "tau/3", "-1/2*pi" becomes "-tau/4".
// Matches the handful of shapes Giac's own simplifier actually produces for a
// pi coefficient: bare "pi", "N*pi", "pi/N", "N*pi/M", and solve()'s own "A/B*pi" (its
// preferred spelling for a fractional coefficient, e.g. "-1/2*pi" for cos(x)=0's solutions) -
// each optionally negated. A leading "-" is always folded into the match whether it's really
// pi's own sign or a separate binary subtraction just before it ("3-pi" and "3-tau/2" mean
// the same thing either way, so treating "-pi" as one unit is always safe here). Anything
// that isn't one of these plain-rational-coefficient shapes (sin(pi/7) - a poor
// simplification Giac left unevaluated, etc.) is left untouched: this only ever converts the
// linear terms that overwhelmingly make up real angle/trig results, not arbitrary pi-valued
// expressions in general. "pi" raised to a power (e.g. "pi^2/6") is a plain-rational
// coefficient shape too, just not a *linear* one - see PI_POWER_TERM_RE/piPowerToTauPau below,
// which handles that case separately and runs before this one.
// Each lookahead guards against "pi" being *raised to* a power ("pi^2/6") - there the
// "coefficient" isn't a plain multiplicative factor at all, substituting it in as if it were
// would silently change the value (e.g. naively turning "pi^2/6" into "tau/2^2/6" - Giac's
// "/" and "*" precedence would then read that as "tau/4/6" = tau/24, not the intended
// "(tau/2)^2/6" = tau^2/24). The other direction - "pi" itself used *as* an exponent, "2^pi"
// or "2^-pi" - can't be caught with a lookbehind here without a regex engine retrying the
// whole search one character later the moment the signed form fails to match (silently
// matching the bare "pi" instead and reintroducing the same bug) - it's checked in the
// callback below instead, against the true start of the whole match (sign included). Either
// way, left untouched, same as any other non-linear pi expression this doesn't attempt to
// handle.
const PI_TERM_RE = /(-)?(?:(\d+)\/(\d+)\*pi(?!\^)|(\d+)\*pi\/(\d+)|pi\/(\d+)|(\d+)\*pi(?!\^)|pi(?!\^))\b/g;

// Same idea as PI_TERM_RE just above, but for "pi" raised to an integer power - Giac commonly
// produces these for closed forms like zeta(2) = pi^2/6 or zeta(4) = pi^4/90. Mirrors
// PI_TERM_RE's four coefficient shapes (plus the bare case), just with "pi" replaced by
// "pi^N" throughout. Run before PI_TERM_RE (see piToTau) so its own "pi(?!\^)" lookaheads
// still see the untouched "pi^N" text and correctly leave it alone.
// pi^N = (tau/2)^N = tau^N/2^N in tau mode, or pi^N = ((2/3)*pau)^N = 2^N*pau^N/3^N in pau
// mode - so the coefficient in front is rescaled by 2^N (tau) or 2^N/3^N (pau) while the
// exponent N itself just carries straight over onto the new symbol.
const PI_POWER_TERM_RE =
  /(-)?(?:(\d+)\/(\d+)\*pi\^(\d+)|(\d+)\*pi\^(\d+)\/(\d+)|pi\^(\d+)\/(\d+)|(\d+)\*pi\^(\d+)|pi\^(\d+))\b/g;

function piPowerToTauPau(s) {
  if (!tauMode && !pauMode) return s;
  if (typeof s !== 'string' || !/\bpi\^/.test(s)) return s;
  const name = pauMode ? 'pau' : 'tau';
  return s.replace(
    PI_POWER_TERM_RE,
    (match, sign, abNum, abDen, abPow, nmNum, nmPow, nmDen, pnPow, pnDen, nMulNum, nMulPow, barePow) => {
      let num;
      let den;
      let pow;
      if (abNum !== undefined) {
        num = BigInt(abNum);
        den = BigInt(abDen);
        pow = BigInt(abPow);
      } else if (nmNum !== undefined) {
        num = BigInt(nmNum);
        den = BigInt(nmDen);
        pow = BigInt(nmPow);
      } else if (pnPow !== undefined) {
        num = 1n;
        den = BigInt(pnDen);
        pow = BigInt(pnPow);
      } else if (nMulNum !== undefined) {
        num = BigInt(nMulNum);
        den = 1n;
        pow = BigInt(nMulPow);
      } else {
        num = 1n;
        den = 1n;
        pow = BigInt(barePow);
      }
      if (sign) num = -num;
      if (pauMode) {
        num *= 2n ** pow;
        den *= 3n ** pow;
      } else {
        den *= 2n ** pow;
      }
      const g = bigGcd(num, den) || 1n;
      num /= g;
      den /= g;
      const term = `${name}^${pow}`;
      if (den === 1n) return num === 1n ? term : num === -1n ? `-${term}` : `${num}*${term}`;
      if (num === 1n) return `${term}/${den}`;
      if (num === -1n) return `-${term}/${den}`;
      // "num*term/den" (no parens) and "num/den*term" both parse as *just* "term" divided by
      // "den" with "num" multiplied in outside the fraction - Giac's own latex() (see
      // fetchLatex in this file) then renders it split, "num\cdot\frac{term}{den}" or
      // "\frac{num}{den}\cdot term", instead of the conventional single fraction with the
      // whole numerator under the bar. Explicitly parenthesizing "num*term" as one group forces
      // Giac to treat that product as the numerator, which is what makes latex() combine it
      // into "\frac{num\cdot term}{den}".
      return `(${num}*${term})/${den}`;
    },
  );
}

function piToTau(s) {
  if (!tauMode && !pauMode) return s;
  if (typeof s !== 'string' || !/\bpi\b/.test(s)) return s;
  // pauMode wins whenever both are on (see its declaration above) - pi = (2/3)*pau, vs.
  // tau's pi = tau/2, so (num/den)*pi becomes (num*2/(den*3))*pau instead of (num/(den*2))*tau.
  const name = pauMode ? 'pau' : 'tau';
  return piPowerToTauPau(s).replace(PI_TERM_RE, (match, sign, abNum, abDen, nmNum, nmDen, pnDen, nMul, offset, str) => {
    if (str[offset - 1] === '^') return match; // "2^pi"/"2^-pi" - pi used as an exponent
    let num;
    let den;
    if (abNum !== undefined) {
      num = BigInt(abNum);
      den = BigInt(abDen);
    } else if (nmNum !== undefined) {
      num = BigInt(nmNum);
      den = BigInt(nmDen);
    } else if (pnDen !== undefined) {
      num = 1n;
      den = BigInt(pnDen);
    } else if (nMul !== undefined) {
      num = BigInt(nMul);
      den = 1n;
    } else {
      num = 1n;
      den = 1n;
    }
    if (sign) num = -num;
    if (pauMode) {
      num *= 2n;
      den *= 3n;
    } else {
      den *= 2n;
    }
    const g = bigGcd(num, den) || 1n;
    num /= g;
    den /= g;
    if (den === 1n) return num === 1n ? name : num === -1n ? `-${name}` : `${num}*${name}`;
    if (num === 1n) return `${name}/${den}`;
    if (num === -1n) return `-${name}/${den}`;
    // "(num*name)/den" - see the matching comment in piPowerToTauPau above for why the
    // explicit parens matter to Giac's own latex().
    return `(${num}*${name})/${den}`;
  });
}

function stripQuotes(s) {
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    return s.slice(1, -1);
  }
  return s;
}

function stripTrailingSemicolon(s) {
  return s.length > 1 && s[s.length - 1] === ';' ? s.slice(0, -1) : s;
}

// Giac's own latex() leaves a scientific-notation number (its display form for anything
// past its precision threshold, e.g. "1.2e-06" or "1e+20") completely untouched instead of
// converting it - MathJax then reads the bare "e" as Euler's constant and the sign/digits
// after it as a separate factor, e.g. "1.2e-06" renders as "1.2 e -06". Rewrite every such
// token to "1.2 \cdot 10^{-6}" instead. Matches only a bare digit-e-digit run (no "^{" or
// space before the "e"), which is exactly Giac's own scientific-notation shape and never how
// it renders an actual "<number> times e" product (that comes out as e.g. "2 e^{1}").
const SCI_NOTATION_RE = /(-?\d+(?:\.\d+)?)e([+-]?\d+)/g;
function fixScientificNotation(latex) {
  return latex.replace(SCI_NOTATION_RE, (_, mantissa, exponent) => sciLatex(mantissa, parseInt(exponent, 10)));
}

// Giac's own latex() always renders Euler's number as a bare, italic "e" - typically as the
// base of a power, even for a bare "e" on its own (which Giac evaluates to "exp(1)", latex'd
// as "e^{1}") - indistinguishable from an italic variable named "e" (which Giac doesn't
// otherwise produce - see above, it always resolves a bare "e" to exp(1) first). Standard
// math typography sets the constant upright instead, so rewrite every such token to
// "\mathrm{e}". Scoped to "e" immediately followed by "^" (matches every shape Giac's own
// latex() actually emits - see the fixScientificNotation comment above) and bounded by a word
// boundary so it never touches an "e" that's part of a longer identifier (e.g. "\mathrm{Ei}"'s
// capital "E", or "erf").
const EULER_CONSTANT_RE = /\be(?=\^)/g;
function fixEulerConstant(latex) {
  return latex.replace(EULER_CONSTANT_RE, '\\mathrm{e}');
}

// Same typographic fix as fixEulerConstant, for the imaginary unit: Giac's own latex()
// always renders it as a bare, italic "i" (e.g. "3+4\cdot i", "\sqrt{i}", "i+1"), which reads
// as an ordinary variable rather than the constant. Word-bounded so it only ever catches a
// standalone "i" token - never the "i" inside a longer command/identifier Giac's latex()
// emits, e.g. "\sin", "\xi", "\mathrm{hi}" (confirmed against the actual engine: in every
// such case "i" sits next to another word character on at least one side, so \b doesn't
// match there) - and case-sensitive, since Giac treats uppercase "I" as a distinct, ordinary
// free variable rather than the imaginary unit (also confirmed against the engine).
const IMAGINARY_UNIT_RE = /\bi\b/g;
function fixImaginaryUnit(latex) {
  return latex.replace(IMAGINARY_UNIT_RE, '\\mathrm{i}');
}

// Giac's own latex() has no notion of "pau" (unlike "tau" - see the piToTau comment above,
// Giac happens to already recognize the standard Greek letter names, but "pau" is a made-up
// portmanteau, not one of them) - it comes back as a plain, italic multi-letter identifier.
// Rewrite it to the same pi-tau-overlap glyph giacToLatex.js's own GREEK table uses for the
// live preview, so a "paumode" result (see setPauMode/piToTau above) matches what was typed.
// Braced so a following "^"/"_" groups only the symbol, not whatever comes after it.
const PAU_SYMBOL = '\\tau\\hspace{-0.31em}\\pi';
const PAU_RE = /\bpau\b/g;
function fixPauSymbol(latex) {
  return latex.replace(PAU_RE, `{${PAU_SYMBOL}}`);
}

// Giac's own latex() for an integral it couldn't resolve to a closed form (e.g.
// "integrate(exp(sin(x)),x)") echoes the integral notation itself, "\int e^{\sin(x)}\, dx" -
// the trailing differential's "d" is bare/italic, same typographic issue as Euler's constant
// above. Scoped to a "d" right after Giac's own "\, " separator (the only place its latex()
// emits one) and followed by the integration variable (a plain letter, or a Greek letter's own
// backslash command, e.g. "d\alpha") - never a stray "d" used as an ordinary identifier
// elsewhere in the expression.
const DIFFERENTIAL_D_RE = /(\\,\s*)d(?=[A-Za-z\\])/g;
function fixDifferentialD(latex) {
  return latex.replace(DIFFERENTIAL_D_RE, (_, pre) => `${pre}\\mathrm{d}`);
}

// Giac's own latex() renders any embedded natural-language string exactly the way it renders a
// single multi-letter identifier - wrapped in "\mathrm{...}", spaces and all (e.g. solve()'s own
// "Certificate of existence, more solutions may exist" fallback text for an inequality it
// couldn't solve symbolically for a bracketed multi-variable list - see wrapBareEquation's own
// comment on that quirk). "\mathrm" only switches the *font* (upright instead of italic) - it's
// still math-mode content, not real running text, so its interior spacing isn't guaranteed to
// render the way a sentence would; "\text{...}" (real text mode) is the correct construct for
// that. Scoped to a "\mathrm{}" whose content contains an actual space - a real identifier or
// operator name Giac's own latex() wraps in "\mathrm{}" never has one (an identifier can't
// contain a space), so that's a safe, narrow signal this is prose rather than a name, and this
// never touches the single-letter "\mathrm{e}"/"\mathrm{i}"/"\mathrm{d}" fixEulerConstant/
// fixImaginaryUnit/fixDifferentialD above produce for a completely different reason. Scans by
// hand (rather than a regex) so a string containing its own literal braces still matches up
// correctly, same as fixNegatedSqrtParens above.
function fixMathrmProseText(latex) {
  const NEEDLE = '\\mathrm{';
  let out = '';
  let i = 0;
  while (i < latex.length) {
    const idx = latex.indexOf(NEEDLE, i);
    if (idx === -1) {
      out += latex.slice(i);
      break;
    }
    out += latex.slice(i, idx);
    const braceStart = idx + NEEDLE.length - 1;
    let depth = 0;
    let j = braceStart;
    for (; j < latex.length; j++) {
      if (latex[j] === '{') depth++;
      else if (latex[j] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth === 0) {
      const inner = latex.slice(braceStart + 1, j);
      out += inner.includes(' ') ? `\\text{${inner}}` : `${NEEDLE}${inner}}`;
      i = j + 1;
    } else {
      // Unbalanced braces - shouldn't happen for well-formed latex() output, but leave it
      // untouched rather than risk corrupting it.
      out += latex[idx];
      i = idx + 1;
    }
  }
  return out;
}

// Rounds every embedded decimal-point number literal in a Giac-syntax string to the Digits
// setting's significant digits (see roundForDisplay in numberDisplay.js) - unlike
// roundForDisplay itself, `s` doesn't have to
// *be* a single bare number, just contain one or more somewhere in otherwise-arbitrary Giac
// syntax (a solve() clause like "x=-0.380848513295377192923057620676605285938427..."). Only
// decimal-point literals are touched - a plain integer is always exact syntax as typed/computed
// and never needs it. This is what keeps solve()/fMax()/fMin()'s own numeric fallback (used
// when they can't find a symbolic answer, e.g. a quartic with no nice roots) from dumping
// dozens of digits into an otherwise-exact result: Giac's exact() never itself introduces a
// decimal literal into a genuinely symbolic expression (exact(0.5) is 1/2, not 0.5), so any
// decimal literal found this way is already an approximation, however this string ends up
// labeled. Each match's rounded form (see roundForDisplay) is valid Giac syntax right back in
// place - a plain decimal, or "1.23e+6"-style scientific, which giacToLatex's own
// fixScientificNotation already knows how to render - so the result can be fed to giacToLatex
// exactly like the original.
const EMBEDDED_DECIMAL_RE = /-?\d+\.\d+(?:e[+-]?\d+)?/gi;
function roundEmbeddedDecimals(s) {
  return s.replace(EMBEDDED_DECIMAL_RE, (m) => roundForDisplay(m)?.text ?? m);
}

// True when `a` and `b` are literally the same number - compares their normalized
// significant digits/exponent (see parseDecimal) rather than raw text, since Giac's own tail
// can be in a different shape (scientific) than the value it's previewing.
export function sameNumericValue(a, b) {
  const pa = parseDecimal(a);
  const pb = parseDecimal(b);
  return !!pa && !!pb && pa.sign === pb.sign && pa.sig === pb.sig && pa.exponent === pb.exponent;
}

const EMBEDDED_FRACTION_RE = /-?\d+\/\d+/g;

// evaluate()'s generic fallback (below) treats any decimal-point literal surviving into its
// result as proof Giac had to fall back to floating point somewhere (see
// EMBEDDED_DECIMAL_TEST_RE's own comment: exact() never introduces a decimal into a
// genuinely symbolic result). That reasoning breaks down whenever the *input* itself already
// carried a decimal literal - e.g. "(x,f(x))|x=-0.3808", substituting a typed decimal point
// into an otherwise ordinary expression - since Giac's ambient (non-exact) mode then computes
// everything in floating point from the start, even though nothing about the arithmetic
// itself (+, -, *, /, substitution) is actually lossy there. This re-runs `sentExpr` through
// exact() (forcing genuine rational arithmetic - the same trick evaluateApprox uses in
// reverse) and checks, position for position, whether every decimal in the float result is
// exactly the terminating decimal expansion of the correspondingly-placed fraction exact()
// came back with (see terminatingDecimalString/sameNumericValue) - if every one of them is,
// nothing was actually lost, so the result should read as exact after all. Any structural
// mismatch (a different fraction/decimal count than `floatOut` - term order can shift once
// autosimplify/reorderConstantRadicalSum are re-applied to exact()'s own output, so both
// sides are run through the same pipeline first to keep them aligned - a fraction that
// doesn't terminate, or exact() itself erroring, e.g. on a plot/graphics command) falls back
// to `false`, the original, safe "≈" labeling - a genuinely irrational value like sqrt(2)
// lands here too, since its reconstructed "exact" fraction never terminates.
async function isExactDespiteDecimals(sentExpr, floatOut) {
  const decimals = floatOut.match(EMBEDDED_DECIMAL_RE) || [];
  if (decimals.length === 0) return true;
  let exactOut = stripTrailingSemicolon(await rawEvalAsync(`exact(${sentExpr})`));
  if (exactOut.startsWith('GIAC_ERROR')) return false;
  exactOut = reorderConstantRadicalSum(await applyAutosimplify(exactOut));
  const fractions = exactOut.match(EMBEDDED_FRACTION_RE) || [];
  if (fractions.length !== decimals.length) return false;
  for (let i = 0; i < decimals.length; i++) {
    const m = fractions[i].match(/^(-?\d+)\/(\d+)$/);
    const exactDecimal = terminatingDecimalString(BigInt(m[1]), BigInt(m[2]));
    if (!exactDecimal || !sameNumericValue(exactDecimal, decimals[i])) return false;
  }
  return true;
}

// Builds an evaluateApprox() result for a value that's known exact (a plain integer, or a
// fraction whose decimal expansion terminates) - "≈" only appears when roundForDisplay had to
// round it down to the Digits setting's significant digits to show it (e.g. a huge power or
// factorial, or just more decimal places than that setting allows), same as it would for a
// genuinely rounded value like 17/3; otherwise the full value is shown, with no marker, since
// nothing was lost.
function exactNumberResult(str) {
  const disp = roundForDisplay(str);
  if (!disp) return { raw: str, isError: false, text: str, latex: str, isGraphics: false };
  if (disp.rounded) {
    return { raw: str, isError: false, text: `≈ ${disp.text}`, latex: `\\approx ${disp.latex}`, isGraphics: false };
  }
  return { raw: str, isError: false, text: disp.text, latex: disp.latex, isGraphics: false };
}

// Giac's own latex() wraps a sqrt() in a redundant "\left(...\right)" pair whenever it's
// being subtracted (e.g. "1-sqrt(5)" -> "1-\left(\sqrt{5}\right)"), though the very same
// sqrt() latexes as plain "\sqrt{5}" when it isn't preceded by a minus sign (e.g.
// "sqrt(5)-1" -> "\sqrt{5}-1"). Giac's own term order never actually triggers this itself -
// it always puts a subtracted sqrt() first (negated), never after a leading term - but
// reorderConstantRadicalSum above does exactly that by design, so this strips the redundant
// wrapping back off wherever it shows up. Scans by hand (rather than a regex) so a radicand
// with its own braces (e.g. "\sqrt{\frac{1}{2}}") is still matched up correctly.
function fixNegatedSqrtParens(latex) {
  const NEEDLE = '-\\left(\\sqrt{';
  const CLOSE = '\\right)';
  let out = '';
  let i = 0;
  while (i < latex.length) {
    const idx = latex.indexOf(NEEDLE, i);
    if (idx === -1) {
      out += latex.slice(i);
      break;
    }
    out += latex.slice(i, idx);
    const braceStart = idx + NEEDLE.length - 1; // the sqrt argument's own opening '{'
    let depth = 0;
    let j = braceStart;
    for (; j < latex.length; j++) {
      if (latex[j] === '{') depth++;
      else if (latex[j] === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth === 0 && latex.startsWith(CLOSE, j + 1)) {
      out += '-\\sqrt' + latex.slice(braceStart, j + 1);
      i = j + 1 + CLOSE.length;
    } else {
      // Not actually the shape expected (unbalanced braces, or no matching "\right)"
      // immediately after) - leave it untouched rather than risk corrupting it.
      out += latex[idx];
      i = idx + 1;
    }
  }
  return out;
}

// Fetches LaTeX for an already-evaluated Giac output string. Returns null if Giac can't
// latex() it (e.g. it's not a re-parseable value).
async function fetchLatex(out) {
  let latexOut = await rawEvalAsync(`latex(quote(${out}))`);
  if (latexOut.startsWith('GIAC_ERROR')) return null;
  // Giac never doubles up backslashes in its raw output - a run of two is always a
  // genuine LaTeX "\\" row-break (e.g. inside a matrix's \begin{array}{cc}...\end{array}),
  // so it must survive untouched; collapsing it to one (an earlier version of this code did)
  // corrupted every matrix/piecewise ("\begin{cases}") result into a single garbled row.
  return fixMathrmProseText(
    fixNegatedSqrtParens(
      fixDifferentialD(
        fixPauSymbol(
          fixImaginaryUnit(
            fixEulerConstant(
              fixScientificNotation(
                stripQuotes(latexOut)
                  .replace(/\\"/g, '"')
                  // Giac's own latex() has a bug for squared trig functions: it emits e.g.
                  // "\cos\^{2}\left(...\right)" where the stray backslash before "^" makes
                  // MathJax read it as the circumflex-accent command instead of a superscript.
                  // Drop that backslash so "\^{" renders as the intended "^{".
                  .replace(/\\\^\{/g, '^{'),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

// Recognizes a top-level normald_cdf(...) call (the canonical name normcdf/normalcdf/
// normal_cdf are all rewritten to by normalizeAliasCommands before sentExpr is built) and
// returns its {mean, stddev, lower, upper} argument text, or null if `sentExpr` isn't shaped
// like one. Giac accepts either normald_cdf(mean,stddev,x) - a plain "<= x" cdf - or
// normald_cdf(mean,stddev,x1,x2) - a two-sided "x1 <= ... <= x2" probability; the 3-arg form
// is treated as the 4-arg form with "-infinity" as its lower bound (see
// formatNormalCdfResult), since both express the same "up to x" probability.
function parseNormalCdfCall(sentExpr) {
  const s = sentExpr.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  if (!/^normald_cdf\(/i.test(body) || !body.endsWith(')')) return null;
  const openIdx = body.indexOf('(');
  if (findMatchingParen(body, openIdx) !== body.length - 1) return null;
  const args = splitTopLevel(body.slice(openIdx + 1, -1), ',').map((a) => a.trim());
  if (args.length === 3) return { mean: args[0], stddev: args[1], lower: '-infinity', upper: args[2] };
  if (args.length === 4) return { mean: args[0], stddev: args[1], lower: args[2], upper: args[3] };
  return null;
}

// True when `s` is Giac's own (positive) infinity token, in either spelling - used below to
// recognize an unbounded normald_cdf() side and drop that side's relation instead of trying
// to render "\le \infty" literally. `isNegativeInfinityToken` mirrors it for the lower bound.
function isPositiveInfinityToken(s) {
  return /^\+?(infinity|inf)$/i.test(s.trim());
}
function isNegativeInfinityToken(s) {
  return /^-(infinity|inf)$/i.test(s.trim());
}

// Builds the {text, latex} P(...) label for a normald_cdf(...) call (see parseNormalCdfCall) -
// formatNormalCdfResult/evaluateEmbeddedCdfExpr append its value (see appendProbabilityValue,
// whose "=" vs "≈" comes from evaluateProbabilityValue below). Labels the call as
// "P(a <= N(mean,stddev) <= b)", dropping whichever side is unbounded (see
// isPositiveInfinityToken/isNegativeInfinityToken) down to "P(N(mean,stddev) <= b)" or
// "P(N(mean,stddev) >= a)". Returns null (falling back to the plain decimal) when both bounds
// are unbounded (nothing meaningful left to label) or any argument fails to latex().
function normalCdfLabel(parsed) {
  const { mean, stddev, lower, upper } = parsed;
  const lowerInf = isNegativeInfinityToken(lower);
  const upperInf = isPositiveInfinityToken(upper);
  if (lowerInf && upperInf) return null;

  const meanLatex = giacToLatex(mean);
  const stddevLatex = giacToLatex(stddev);
  if (meanLatex == null || stddevLatex == null) return null;
  const distLatex = `\\mathcal{N}(${meanLatex},\\,${stddevLatex})`;
  const distText = `N(${mean},${stddev})`;

  let bodyLatex;
  let bodyText;
  if (lowerInf) {
    const upperLatex = giacToLatex(upper);
    if (upperLatex == null) return null;
    bodyLatex = `${distLatex} \\le ${upperLatex}`;
    bodyText = `${distText}≤${upper}`;
  } else if (upperInf) {
    const lowerLatex = giacToLatex(lower);
    if (lowerLatex == null) return null;
    bodyLatex = `${distLatex} \\ge ${lowerLatex}`;
    bodyText = `${distText}≥${lower}`;
  } else {
    const lowerLatex = giacToLatex(lower);
    const upperLatex = giacToLatex(upper);
    if (lowerLatex == null || upperLatex == null) return null;
    bodyLatex = `${lowerLatex} \\le ${distLatex} \\le ${upperLatex}`;
    bodyText = `${lower}≤${distText}≤${upper}`;
  }
  return { text: `P(${bodyText})`, latex: `\\mathrm{P}(${bodyLatex})` };
}

// Appends the "=<value>"/"≈<value>" tail to an already-built {text, latex} left side (a bare
// P(...) label, or a whole expression built around one - see evaluateEmbeddedCdfExpr). "=" only
// when the value is genuinely exact and survives roundForDisplay unrounded.
function appendProbabilityValue(left, displayValue, isExact) {
  const disp = roundForDisplay(displayValue);
  const exact = isExact && !disp?.rounded;
  return {
    text: `${left.text}${exact ? '=' : '≈'}${disp ? disp.text : displayValue}`,
    latex: `${left.latex}${exact ? '=' : '\\approx'}${disp ? disp.latex : displayValue}`,
  };
}

function formatNormalCdfResult(displayValue, isExact, parsed) {
  const label = normalCdfLabel(parsed);
  return label ? appendProbabilityValue(label, displayValue, isExact) : null;
}

// Shared by evaluate() and evaluateApprox(): evaluates a normald_cdf(...) call (see
// parseNormalCdfCall) as a plain decimal probability, regardless of the sheet's own exact/
// approx mode (both would otherwise reach for normald_cdf's erf()-based exact form - see
// formatNormalCdfResult for why that's avoided entirely, never just hidden after the fact).
// The exact form is still computed once, quietly, purely to check whether it happens to
// collapse to a plain rational (0.5 by symmetry, 0 at a single point, ...) worth an "="
// instead of "≈" - it's discarded unread whenever it doesn't (e.g. it's erf()-based).
// Returns the evaluate()-shaped result object, or null (meaning: `sentExpr` isn't a
// normald_cdf() call, or the label couldn't be built) so the caller falls back to its own
// generic path.
//
// Giac's own normald_cdf(mean,stddev,x,+infinity) - the 4-arg form with an infinite *upper*
// bound - has an engine bug: it comes back "undef" instead of the correct one-sided tail
// probability (confirmed against the actual engine, e.g. normald_cdf(0,1,0,infinity) should
// be 0.5 but returns undef). The mirror-image case (a -infinity *lower* bound, or the native
// 3-arg normald_cdf(mean,stddev,x) it's rewritten from - see parseNormalCdfCall) isn't
// affected. Rewritten below as the complementary lower-tail probability
// "1-normald_cdf(mean,stddev,x)", which only ever exercises the working path.
function normalCdfEvalExpr({ mean, stddev, lower, upper }) {
  if (isPositiveInfinityToken(upper) && !isNegativeInfinityToken(lower)) return `1-normald_cdf(${mean},${stddev},${lower})`;
  return `normald_cdf(${mean},${stddev},${lower},${upper})`;
}

// Evaluates `giacExpr` (a probability built only from bug-free single-bound _cdf calls - see
// normalCdfEvalExpr/resolveDistributionCdfPlan) as a plain decimal, regardless of the sheet's
// own exact/approx mode. The exact form is still computed once, quietly, purely to check
// whether it happens to collapse to a plain rational (0.5 by symmetry, 0 at a single point,
// ...) worth an "=" instead of "≈" - it's discarded unread whenever it doesn't (e.g. it's
// erf()-based). Returns {displayValue, isExact}, or {error} (an evaluate()-shaped error result).
async function evaluateProbabilityValue(giacExpr) {
  const cdfOut = stripTrailingSemicolon(await rawEvalAsync(`evalf(${giacExpr})`));
  if (cdfOut.startsWith('GIAC_ERROR')) {
    return { error: { raw: cdfOut, isError: true, text: cdfOut.slice(11).trim(), latex: null, isGraphics: false } };
  }

  let displayValue = cdfOut;
  let isExact = false;
  const exactOut = stripTrailingSemicolon(await rawEvalAsync(`exact(${giacExpr})`));
  if (!exactOut.startsWith('GIAC_ERROR')) {
    // Giac auto-appends its own "=<preview>" tail here exactly as it does everywhere else
    // (see EXACT_DECIMAL_TAIL_RE/reinsertableValue above) - e.g. "1/2=0.5" - so that has to be
    // stripped back off before parseExactRational ever sees it, or a genuinely exact 1/2
    // result would wrongly fall through to the "≈" branch below.
    const exactPart = reinsertableValue(exactOut);
    const rational = parseExactRational(exactPart);
    if (rational?.den === 1n) {
      displayValue = exactPart;
      isExact = true;
    } else if (rational) {
      const exactDecimal = terminatingDecimalString(rational.num, rational.den);
      if (exactDecimal && sameNumericValue(exactDecimal, cdfOut)) {
        displayValue = exactDecimal;
        isExact = true;
      }
    }
  }
  return { displayValue, isExact };
}

async function evaluateNormalCdf(normalCdfCall) {
  if (!normalCdfCall) return null;
  const value = await evaluateProbabilityValue(normalCdfEvalExpr(normalCdfCall));
  if (value.error) return value.error;
  const { displayValue, isExact } = value;

  const formatted = formatNormalCdfResult(displayValue, isExact, normalCdfCall);
  if (!formatted) return null;
  // `raw` matches whichever value is actually shown (see formatNormalCdfResult), so copying
  // the result (see historyEntry.js/the "s" save-key hint) reinserts just that number.
  return { raw: displayValue, isError: false, text: formatted.text, latex: formatted.latex, isGraphics: false };
}

// Resolves any *other* distribution's parsed _cdf(...) call (see parseDistributionCdfCall)
// into its P(...) label plus the expression that actually computes it - drop a bound that's at
// the family's own natural support extreme down to a single relation (e.g.
// "binomial_cdf(10,0.5,0,6)" -> "P(Bin(10,0.5)<=6)", 0 being Binomial's own natural minimum),
// in each family's own standard notation (see distributionSymbolLatex/distributionSymbolText in
// distributionParams.js). The actual "what to compute" decision - carefully avoiding Giac's own
// two-bound _cdf(...) form, confirmed wrong for several families even with ordinary finite
// bounds - is shared with the plot panel's own inline probability readout (see
// resolveDistributionCdfPlan's own comment in distributionParams.js for the full story).
// Returns {label: {text, latex}, giacExpr}, or null.
async function otherDistributionCdfPlan(parsed) {
  if (!parsed || parsed.family === 'normald') return null;
  const { family, params, lower, upper } = parsed;
  const famCfg = DISTRIBUTION_FAMILIES[family];
  if (!famCfg) return null;

  const plan = await resolveDistributionCdfPlan(rawEvalAsync, family, params, lower, upper);
  // Both bounds at the family's own natural extreme - the whole distribution, probability 1 -
  // is rare/degenerate enough as a hand-typed _cdf call that it's left to fall back to Giac's
  // own (unlabeled) evaluation instead of a "P(Bin(10,0.5))=1" label with no relation left to
  // show at all.
  if (!plan || (plan.lowerDropped && plan.upperDropped)) return null;
  const { giacExpr, lowerDropped, upperDropped } = plan;

  const paramLatex = famCfg.params.map((p) => giacToLatex(params[p.key] ?? p.default));
  if (paramLatex.some((l) => l == null)) return null;
  const symbolLatex = distributionSymbolLatex(family, paramLatex);
  const symbolText = distributionSymbolText(
    family,
    famCfg.params.map((p) => params[p.key] ?? p.default),
  );
  if (!symbolLatex || !symbolText) return null;

  let bodyLatex, bodyText;
  if (lowerDropped) {
    const upperLatex = giacToLatex(upper);
    if (upperLatex == null) return null;
    bodyLatex = `${symbolLatex} \\le ${upperLatex}`;
    bodyText = `${symbolText}≤${upper}`;
  } else if (upperDropped) {
    const lowerLatex = giacToLatex(lower);
    if (lowerLatex == null) return null;
    bodyLatex = `${symbolLatex} \\ge ${lowerLatex}`;
    bodyText = `${symbolText}≥${lower}`;
  } else {
    const lowerLatex = giacToLatex(lower);
    const upperLatex = giacToLatex(upper);
    if (lowerLatex == null || upperLatex == null) return null;
    bodyLatex = `${lowerLatex} \\le ${symbolLatex} \\le ${upperLatex}`;
    bodyText = `${lower}≤${symbolText}≤${upper}`;
  }
  return { label: { text: `P(${bodyText})`, latex: `\\mathrm{P}(${bodyLatex})` }, giacExpr };
}

// Builds the {raw, text, latex} result for any *other* distribution's _cdf(...) call -
// normald_cdf has its own dedicated handling above (evaluateNormalCdf/parseNormalCdfCall),
// kept separate rather than folded into this so this addition can't destabilize its own
// already-verified infinity-bound workaround. See otherDistributionCdfPlan.
async function evaluateOtherDistributionCdf(sentExpr) {
  const plan = await otherDistributionCdfPlan(parseDistributionCdfCall(sentExpr));
  if (!plan) return null;
  const value = await evaluateProbabilityValue(plan.giacExpr);
  if (value.error) return value.error;
  const formatted = appendProbabilityValue(plan.label, value.displayValue, value.isExact);
  return { raw: value.displayValue, isError: false, text: formatted.text, latex: formatted.latex, isGraphics: false };
}

const CDF_CALL_START_RE = /\b([A-Za-z_][A-Za-z0-9_]*_cdf)\s*\(/gi;
const CDF_PLACEHOLDER_PREFIX = 'cdfplaceholder';

// A _cdf(...) call used *inside* a larger numeric expression (e.g. "1-normcdf(2027,67,2025)",
// "binomcdf(10,0.5,3)^2") never reaches evaluateNormalCdf/evaluateOtherDistributionCdf above,
// which only recognize a whole-input call - so it would otherwise fall through to the generic
// eval and show normald_cdf's erf()-based exact form. Here each such call is labeled the same
// P(...) way instead, and the whole expression is shown as e.g. "1-P(N(2027,67)≤2025)≈0.5119":
// every call is swapped for a placeholder identifier, Giac latex()es that (unevaluated, via
// fetchLatex's quote()) as the surrounding structure, and each placeholder is then replaced by
// its own P(...) label. The value itself is computed from the same bug-free single-bound
// expressions (see normalCdfEvalExpr/otherDistributionCdfPlan) substituted in. Returns null -
// falling back to the generic path - when there's no such call, any call can't be labeled, or
// the whole expression doesn't evaluate to a plain real number (e.g. a symbolic bound, or a
// solve(...) around the call).
async function evaluateEmbeddedCdfExpr(sentExpr) {
  const body = stripTrailingSemicolon(sentExpr.trim());
  if (!/_cdf\s*\(/i.test(body)) return null;

  let skeleton = '';
  let evalExpr = '';
  let textOut = '';
  const labels = [];
  let pos = 0;
  CDF_CALL_START_RE.lastIndex = 0;
  let m;
  while ((m = CDF_CALL_START_RE.exec(body))) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingParen(body, openIdx);
    if (closeIdx < 0) return null;
    const call = body.slice(m.index, closeIdx + 1);

    let plan;
    const normalCall = parseNormalCdfCall(call);
    if (normalCall) {
      const label = normalCdfLabel(normalCall);
      plan = label && { label, giacExpr: normalCdfEvalExpr(normalCall) };
    } else {
      plan = await otherDistributionCdfPlan(parseDistributionCdfCall(call));
    }
    if (!plan) return null;

    const before = body.slice(pos, m.index);
    const placeholder = `${CDF_PLACEHOLDER_PREFIX}${labels.length}`;
    skeleton += `${before}${placeholder}`;
    evalExpr += `${before}(${plan.giacExpr})`;
    textOut += `${before}${plan.label.text}`;
    labels.push(plan.label);
    pos = closeIdx + 1;
    CDF_CALL_START_RE.lastIndex = pos;
  }
  if (!labels.length) return null;
  const rest = body.slice(pos);
  skeleton += rest;
  evalExpr += rest;
  textOut += rest;

  const value = await evaluateProbabilityValue(evalExpr);
  if (value.error || parseDecimal(value.displayValue) == null) return null;

  const skeletonLatex = await fetchLatex(skeleton);
  if (skeletonLatex == null) return null;
  // Giac renders a multi-letter identifier as "\mathrm{cdfplaceholder0}" (bare as a fallback).
  const latexOut = skeletonLatex.replace(
    new RegExp(`\\\\mathrm\\{${CDF_PLACEHOLDER_PREFIX}(\\d+)\\}|${CDF_PLACEHOLDER_PREFIX}(\\d+)`, 'g'),
    (_, i, j) => labels[Number(i ?? j)].latex,
  );
  const formatted = appendProbabilityValue({ text: textOut, latex: latexOut }, value.displayValue, value.isExact);
  return { raw: value.displayValue, isError: false, text: formatted.text, latex: formatted.latex, isGraphics: false };
}

// Recognizes a top-level domain(expr,var) call and returns its variable name, or null if
// `sentExpr` isn't shaped like one. Mirrors parseNormalCdfCall above.
function parseDomainCall(sentExpr) {
  const s = sentExpr.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  if (!/^domain\(/i.test(body) || !body.endsWith(')')) return null;
  const openIdx = body.indexOf('(');
  if (findMatchingParen(body, openIdx) !== body.length - 1) return null;
  const args = splitTopLevel(body.slice(openIdx + 1, -1), ',').map((a) => a.trim());
  if (args.length !== 2 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(args[1])) return null;
  return { varName: args[1] };
}

// Returns the content of `s` if it's fully wrapped in one `open`/`close` pair spanning its
// entire length (the opening bracket's own match is the very last character), or null
// otherwise - used to peel Giac's outer "[...]" (union-of-pieces list) or redundant "(...)"
// off a domain() result before it's split into clauses.
function stripFullWrap(s, open, close) {
  if (s[0] !== open || s[s.length - 1] !== close) return null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return i === s.length - 1 ? s.slice(1, -1) : null;
    }
  }
  return null;
}

function stripOuterParens(s) {
  let inner = stripFullWrap(s, '(', ')');
  while (inner != null) {
    s = inner;
    inner = stripFullWrap(s, '(', ')');
  }
  return s;
}

const DOMAIN_RELATION_RE = /^([A-Za-z_][A-Za-z0-9_]*)\s*(<>|>=|<=|>|<)\s*(.+)$/;

// Parses one atomic relation out of a domain() clause (e.g. "x<=-1" or "(x<>1)") - returns
// its operator and bound value (with any redundant wrapping parens of its own stripped), or
// null if `clause` isn't a relation on `varName`.
function parseDomainClause(clause, varName) {
  const m = DOMAIN_RELATION_RE.exec(stripOuterParens(clause.trim()));
  if (!m || m[1] !== varName) return null;
  return { op: m[2], value: stripOuterParens(m[3].trim()) };
}

// Parses one comma/or-separated alternative of a domain() result - either the bare variable
// itself (Giac's way of saying "no restriction at all", e.g. domain(x^2,x) => "x") or an
// "and"-chain of relations describing one connected region, e.g. "(x>=-1) and (x<=1)".
// Returns {kind:'all'} or {kind:'interval', lower, upper, excluded}, or null if some clause
// isn't a relation this parser recognizes.
function formatDomainPiece(piece, varName) {
  const stripped = stripOuterParens(piece.trim());
  if (stripped === varName) return { kind: 'all' };

  let lower = null;
  let upper = null;
  const excluded = [];
  for (const clause of splitTopLevelKeyword(stripped, 'and')) {
    const parsed = parseDomainClause(clause, varName);
    if (!parsed) return null;
    const { op, value } = parsed;
    if (op === '<>') excluded.push(value);
    else if (op === '>' || op === '>=') lower = { value, inclusive: op === '>=' };
    else if (op === '<' || op === '<=') upper = { value, inclusive: op === '<=' };
  }
  // Giac sometimes lists a boundary both as included and excluded at once (e.g.
  // "x<=-1 and x<>-1", from domain(1/sqrt(x^2-1),x)) - that's just the strict bound "x<-1",
  // so fold the exclusion into the bound's inclusivity instead of showing a redundant
  // "\ {-1}" right next to a bracket that already excludes it.
  const remaining = excluded.filter((v) => {
    if (lower && lower.value === v) {
      lower = { ...lower, inclusive: false };
      return false;
    }
    if (upper && upper.value === v) {
      upper = { ...upper, inclusive: false };
      return false;
    }
    return true;
  });
  return { kind: 'interval', lower, upper, excluded: remaining };
}

// Builds the {latex, text} pair for one connected piece of a domain (see formatDomainPiece) -
// an interval (possibly unbounded on either side) with zero or more interior points removed.
// Returns null if any bound/excluded value fails to latex().
function domainPieceToStrings(piece) {
  const { lower, upper, excluded } = piece;
  const lowerLatex = lower ? giacToLatex(lower.value) : null;
  const upperLatex = upper ? giacToLatex(upper.value) : null;
  if ((lower && lowerLatex == null) || (upper && upperLatex == null)) return null;

  const openL = lower ? (lower.inclusive ? '[' : '(') : '(';
  const openR = upper ? (upper.inclusive ? ']' : ')') : ')';
  let latex = lower || upper
    ? `${openL}${lower ? lowerLatex : '-\\infty'},\\,${upper ? upperLatex : '\\infty'}${openR}`
    : '\\mathbb{R}';
  let text = lower || upper ? `${openL}${lower ? lower.value : '-∞'}, ${upper ? upper.value : '∞'}${openR}` : 'ℝ';

  if (excluded.length > 0) {
    const excludedLatex = excluded.map((v) => giacToLatex(v));
    if (excludedLatex.some((l) => l == null)) return null;
    latex += ` \\setminus \\{${excludedLatex.join(',\\,')}\\}`;
    text += ` ∖ {${excluded.join(', ')}}`;
  }
  return { latex, text };
}

// Formats Giac's raw domain(expr,var) answer as "D = ..." / "\mathbb{D} = ..." set notation -
// a single interval, a union of them ("A ∪ B"), Real numbers minus finitely many points
// ("ℝ \ {...}"), or plain ℝ when there's no restriction at all - or null if `raw` isn't
// shaped like anything this parser recognizes (caller falls back to showing it as-is).
function formatDomainResult(raw, varName) {
  const trimmed = raw.trim();
  const listInner = stripFullWrap(trimmed, '[', ']');
  const body = listInner != null ? listInner : trimmed;
  let pieces = splitTopLevel(body, ',').map((p) => p.trim());
  if (pieces.length === 1) {
    const orSplit = splitTopLevelKeyword(body, 'or').map((p) => p.trim());
    if (orSplit.length > 1) pieces = orSplit;
  }

  const formatted = [];
  for (const piece of pieces) {
    const parsedPiece = formatDomainPiece(piece, varName);
    if (!parsedPiece) return null;
    if (parsedPiece.kind === 'all') return { latex: '\\mathbb{D} = \\mathbb{R}', text: 'D = ℝ' };
    const strs = domainPieceToStrings(parsedPiece);
    if (!strs) return null;
    formatted.push(strs);
  }
  return {
    latex: `\\mathbb{D} = ${formatted.map((p) => p.latex).join(' \\cup ')}`,
    text: `D = ${formatted.map((p) => p.text).join(' ∪ ')}`,
  };
}

// Giac's own domain() answer is a boolean relation (e.g. "x<>0") - and the generic eval
// path's autosimplify pass (see applyAutosimplify) runs every result through
// simplify()/regroup() before display, which collapses a bare relation like that straight to
// "true" (confirmed against the actual engine: simplify(x<>0) => true), destroying the very
// answer domain() was asked for. So this is short-circuited ahead of the generic path below,
// the same way the _cdf() calls above are, skipping autosimplify entirely and rendering the
// raw relation as "D = ..." set notation (see formatDomainResult) instead.
async function evaluateDomain(domainCall, sentExpr) {
  if (!domainCall) return null;
  const out = stripTrailingSemicolon(await rawEvalAsync(sentExpr));
  if (out.startsWith('GIAC_ERROR')) {
    return { raw: out, isError: true, text: out.slice(11).trim(), latex: null, isGraphics: false };
  }
  const formatted = formatDomainResult(out, domainCall.varName);
  if (formatted) {
    return { raw: out, isError: false, text: formatted.text, latex: formatted.latex, isGraphics: false };
  }
  // Some shape formatDomainResult doesn't recognize yet (e.g. a multivariable expression) -
  // still skip autosimplify (see above) and show Giac's own relation as-is rather than "true".
  return { raw: out, isError: false, text: out, latex: null, isGraphics: false };
}

// Recognizes a top-level asymptote(expr,var) call - a command this app adds itself (Giac has
// no native "asymptote" - typing it at the engine just echoes the call back unevaluated,
// confirmed against the real engine) - and returns its expression/variable text, or null if
// `sentExpr` isn't shaped like one. Mirrors parseDomainCall above. A one-argument call that
// normalizeDomainCalls couldn't pick a variable for (zero or several free variables) falls
// back to "x", same as Giac's own domain() default.
function parseAsymptoteCall(sentExpr) {
  const s = sentExpr.trim();
  const body = s.endsWith(';') ? s.slice(0, -1) : s;
  if (!/^asymptote\(/i.test(body) || !body.endsWith(')')) return null;
  const openIdx = body.indexOf('(');
  if (findMatchingParen(body, openIdx) !== body.length - 1) return null;
  const args = splitTopLevel(body.slice(openIdx + 1, -1), ',').map((a) => a.trim());
  if (args.length === 1 && args[0]) args.push('x');
  if (args.length !== 2 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(args[1])) return null;
  return { expr: args[0], varName: args[1] };
}

// True when a limit() result isn't a plain finite value - it diverged ("+infinity"/
// "-infinity"), doesn't exist ("undef"), oscillates ("bounded_function(...)", Giac's own way
// of saying a limit like limit(sin(x),x,+infinity) has no single value), or the call itself
// errored - any of which means there's no slant asymptote on that side.
function isNonFiniteLimit(s) {
  const t = s.trim();
  return t.startsWith('GIAC_ERROR') || /infinity|undef|bounded_function/i.test(t);
}

// Computes the slant ("schiefe") asymptote y=mx+b of `expr` as `varName` -> `dir`
// ("+infinity"/"-infinity"), via the standard definition m = lim(f/x), b = lim(f-mx) - both
// taken as `varName` -> `dir`. Returns {m,b} (raw Giac expression text, not yet simplified/
// combined), {horizontal:true} if m comes out exactly 0 (f flattens to a constant - a
// horizontal asymptote, not an oblique one - see evaluateAsymptote), or null if either limit
// isn't a plain finite value (see isNonFiniteLimit) - meaning `expr` has no asymptote at all
// on this side (e.g. a polynomial of degree >= 2, or an oscillating function like sin(x)).
async function computeAsymptoteSide(exprText, varName, dir) {
  const mOut = stripTrailingSemicolon(await rawEvalAsync(`limit((${exprText})/${varName},${varName},${dir})`));
  if (isNonFiniteLimit(mOut)) return null;
  const m = reinsertableValue(mOut);
  if (m.trim() === '0') return { horizontal: true };
  const bOut = stripTrailingSemicolon(await rawEvalAsync(`limit((${exprText})-(${m})*${varName},${varName},${dir})`));
  if (isNonFiniteLimit(bOut)) return null;
  return { m, b: reinsertableValue(bOut) };
}

// Evaluates an asymptote(expr,var) call (see parseAsymptoteCall) into its slant asymptote,
// on both sides (+infinity/-infinity) at once, since a function can have a different one on
// each side (e.g. sqrt(x^2+1) is asymptotic to y=x as x->+infinity but y=-x as x->-infinity -
// confirmed against the engine). Returns the evaluate()-shaped result object - two "y=..."
// lines (each labeled with its side) when the two sides differ, one unlabeled line when they
// agree (the common case for a rational function), or a "keine schiefe Asymptote" message
// when neither side has one - or null if `sentExpr` isn't an asymptote() call at all, so the
// caller falls back to its own generic path.
async function evaluateAsymptote(asymptoteCall) {
  if (!asymptoteCall) return null;
  const { expr: exprText, varName } = asymptoteCall;
  const plusRaw = await computeAsymptoteSide(exprText, varName, '+infinity');
  const minusRaw = await computeAsymptoteSide(exprText, varName, '-infinity');
  const plus = plusRaw && !plusRaw.horizontal ? plusRaw : null;
  const minus = minusRaw && !minusRaw.horizontal ? minusRaw : null;

  if (!plus && !minus) {
    return {
      raw: null,
      isError: false,
      text: t('No oblique asymptote'),
      latex: `\\text{${t('No oblique asymptote')}}`,
      isGraphics: false,
    };
  }

  const agree = plus && minus && plus.m === minus.m && plus.b === minus.b;
  const sides = agree ? [{ ...plus, dir: null }] : [plus && { ...plus, dir: '+' }, minus && { ...minus, dir: '-' }].filter(Boolean);

  const clauses = [];
  for (const { m, b, dir } of sides) {
    const combinedOut = stripTrailingSemicolon(await rawEvalAsync(`simplify((${m})*${varName}+(${b}))`));
    if (combinedOut.startsWith('GIAC_ERROR')) return null;
    const combined = reinsertableValue(combinedOut);
    const rhsLatex = giacToLatex(combined);
    if (rhsLatex == null) return null;
    const dirLatex = dir ? `\\ \\ (${varName} \\to ${dir}\\infty)` : '';
    const dirText = dir ? ` (${varName}→${dir}∞)` : '';
    clauses.push({ raw: combined, text: `y=${combined}${dirText}`, latex: `y = ${rhsLatex}${dirLatex}` });
  }

  return {
    raw: clauses.length === 1 ? clauses[0].raw : clauses.map((c) => c.raw).join(' and '),
    isError: false,
    text: clauses.map((c) => c.text).join('\n'),
    latex: clauses.length === 1 ? clauses[0].latex : renderGatheredLatex(clauses),
    isGraphics: false,
  };
}

// Evaluate one line of Xcas input. Returns a promise for:
//   { raw, isError, text, latex, isGraphics }
// - raw: the string Giac returned, untouched - except a single-solution solve() result,
//   which is unwrapped out of Giac's outer solution-list (see parseSolveSolutions)
// - text: a plain-text form suitable as a fallback / for re-insertion into the input
// - latex: LaTeX source for MathJax, or null if not available (error / plain string / graphics)
export async function evaluate(expr, definitions) {
  const regressionCall = parseRegressionCall(expr);
  if (regressionCall) return evaluateRegression(regressionCall.name, regressionCall.xExpr, regressionCall.yExpr);

  const sentExpr = normalizeBareInfinity(
    normalizePowerCalls(
      normalizeNspireMatrices(normalizeAliasCommands(normalizeInverseTrigAliases(normalizeNcrAlias(wrapBareEquation(normalizeDomainCalls(normalizeSolveqCalls(expandListIndexAliases(expandNthRootSyntax(expr), definitions)), definitions), definitions))))),
    ),
  );

  // normald_cdf's *exact* answer is an erf()-based expression - correct, but far more
  // confusing to students than the decimal probability they're actually after (see
  // evaluateNormalCdf) - so this is short-circuited ahead of the generic eval below,
  // regardless of the sheet's own exact/approx mode.
  const normalCdfResult = await evaluateNormalCdf(parseNormalCdfCall(sentExpr));
  if (normalCdfResult) return normalCdfResult;

  // Same idea, generalized to every other distribution's _cdf() (see
  // evaluateOtherDistributionCdf's own comment for why it never uses Giac's own two-bound
  // form) - checked after normald_cdf's own dedicated path above so a normald_cdf call is
  // never handled twice.
  const otherCdfResult = await evaluateOtherDistributionCdf(sentExpr);
  if (otherCdfResult) return otherCdfResult;

  // Same P(...) labeling for _cdf calls embedded in a larger expression, e.g.
  // "1-normcdf(...)" - see evaluateEmbeddedCdfExpr.
  const embeddedCdfResult = await evaluateEmbeddedCdfExpr(sentExpr);
  if (embeddedCdfResult) return embeddedCdfResult;

  // domain()'s own boolean answer must never reach the generic autosimplify pass below (see
  // evaluateDomain's own comment for why), so it's short-circuited here too.
  const domainResult = await evaluateDomain(parseDomainCall(sentExpr), sentExpr);
  if (domainResult) return domainResult;

  // asymptote() isn't a Giac command at all (see parseAsymptoteCall) - it's computed here
  // from scratch via limit(), so it has to be short-circuited ahead of the generic
  // rawEvalAsync(sentExpr) call below rather than ever being sent to the engine as-is.
  const asymptoteResult = await evaluateAsymptote(parseAsymptoteCall(sentExpr));
  if (asymptoteResult) return asymptoteResult;

  let out = stripTrailingSemicolon(await rawEvalAsync(sentExpr));

  if (out.startsWith('GIAC_ERROR')) {
    return { raw: out, isError: true, text: out.slice(11).trim(), latex: null, isGraphics: false };
  }

  const unquoted = stripQuotes(out);

  if (unquoted !== out) {
    if (unquoted.startsWith('<svg') || unquoted.startsWith('gr2d(') || unquoted.startsWith('gl3d')) {
      return {
        raw: out,
        isError: false,
        text: t('Graphics output (plot/draw) is not rendered in this interface yet.'),
        latex: null,
        isGraphics: true,
      };
    }
    return { raw: out, isError: false, text: unquoted, latex: null, isGraphics: false };
  }

  // Giac auto-appends "=<preview>" to a non-integer exact result, or to a plain integer once
  // it's too big to preview normally (see EXACT_DECIMAL_TAIL_RE above). That preview is only
  // exact when the left side is a rational number whose decimal expansion terminates (e.g.
  // "1/2=0.5") - and even then, only when it's short enough that Giac didn't need to round it
  // for display, so it's re-derived here rather than trusted outright. A plain integer's own
  // preview is always a rounded stand-in (an integer has no "decimal expansion" of its own to
  // compare against) and an overflowed preview ("infinity"/"undef") isn't a real number at
  // all - both are shown as "≈"/dropped rather than "=".
  const tailMatch = out.match(EXACT_DECIMAL_TAIL_RE);
  if (tailMatch) {
    const [, exactPartRaw, decimalPart] = tailMatch;
    const exactPart = reorderConstantRadicalSum(exactPartRaw);
    // `raw` always stays exactly what Giac gave back (pi, never tau - tau isn't bound to
    // anything in the engine, so it'd be a broken reference if reinserted/copied/saved -
    // see saveable.js) even when tau mode is on; only the *displayed* text/latex below use
    // the tau-converted form (see piToTau).
    const exactPartDisplay = piToTau(exactPart);
    if (parseDecimal(decimalPart) == null) {
      // Giac's own preview overflowed to "infinity"/"undef" - it carries no information, so
      // drop it and just show the exact value.
      return { raw: exactPart, isError: false, text: exactPartDisplay, latex: await fetchLatex(exactPartDisplay), isGraphics: false };
    }
    const rational = parseExactRational(exactPart);
    if (rational && rational.den === 1n && sameNumericValue(exactPart, decimalPart)) {
      // A plain integer short enough that Giac didn't need to round its own preview - it's
      // then just a redundant echo of the integer itself, so drop it entirely.
      return { raw: exactPart, isError: false, text: exactPartDisplay, latex: await fetchLatex(exactPartDisplay), isGraphics: false };
    }
    const exactDecimal = rational && rational.den !== 1n ? terminatingDecimalString(rational.num, rational.den) : null;
    const leftLatex = await fetchLatex(exactPartDisplay);
    if (exactDecimal) {
      // Our own recomputed decimal is verified exact, but displaying it can still mean
      // rounding it down to the Digits setting's significant digits once it has more of them
      // than that shows (see roundForDisplay) - "=" is only honest when that didn't happen;
      // otherwise it's "≈" the same as the non-terminating case just below.
      const disp = roundForDisplay(exactDecimal);
      const approxDisplay = disp?.rounded;
      return {
        raw: out,
        isError: false,
        text: `${exactPartDisplay} ${approxDisplay ? '≈' : '='} ${disp ? disp.text : exactDecimal}`,
        latex: leftLatex != null ? `${leftLatex} ${approxDisplay ? '\\approx' : '='} ${disp ? disp.latex : exactDecimal}` : null,
        isGraphics: false,
      };
    }
    const decimalDisp = roundForDisplay(decimalPart);
    return {
      raw: out,
      isError: false,
      text: `${exactPartDisplay} ≈ ${decimalDisp ? decimalDisp.text : decimalPart}`,
      latex: leftLatex != null ? `${leftLatex} \\approx ${decimalDisp ? decimalDisp.latex : decimalPart}` : null,
      isGraphics: false,
    };
  }

  // solve()'s own "(1 4)"-style tuple doesn't say which value is which variable - relabel it
  // to "x=1 and y=4" (see parseSolveSolutions), one solution per line, whenever `sentExpr`
  // was a solve() call with an explicit variable list (wrapBareEquation's path above, or the
  // same thing typed by hand). With more than one solution `raw` is left untouched, so
  // copying the result (see historyEntry.js) still copies exactly what Giac returned; with
  // exactly one solution `raw` is replaced by that solution's own value(s), unwrapped out of
  // Giac's outer solution-list (see parseSolveSolutions's `reinsertRaw`).
  const solved = formatSolveResult(out, parseSolveVarList(sentExpr, definitions));
  if (solved) {
    return { raw: solved.raw, isError: false, text: solved.text, latex: solved.latex, isGraphics: false, saveExpr: solved.saveExpr };
  }

  // desolve()'s own bare solution expression doesn't say which function it's the solution
  // for - relabel it to "y=e^x" (see formatDesolveResult) whenever `sentExpr` was a desolve()
  // call with a recognizable function argument (wrapBareEquation's path above, or the same
  // thing typed by hand). `raw` is left as Giac's own bare expression, so copying the result
  // (see historyEntry.js) reinserts just the solution, not the "y=" label.
  const desolved = formatDesolveResult(out, parseDesolveFuncName(sentExpr));
  if (desolved) {
    return { raw: desolved.raw, isError: false, text: desolved.text, latex: desolved.latex, isGraphics: false };
  }

  // fMax()/fMin()'s own "seq[...]"/bare comma list doesn't say which value is which variable
  // either - relabel it to "x=1/3*sqrt(3)" the same way solve()'s own results are (see
  // formatFMaxFMinResult), whenever `sentExpr` was a fMax()/fMin() call with a recognizable
  // variable argument. `raw` is left as just the bare value(s), so copying the result reinserts
  // just the value, not the "x=" label.
  const fMaxFMinResult = formatFMaxFMinResult(out, parseFMaxFMinVarName(sentExpr));
  if (fMaxFMinResult) {
    return {
      raw: fMaxFMinResult.raw,
      isError: false,
      text: fMaxFMinResult.text,
      latex: fMaxFMinResult.latex,
      isGraphics: false,
      saveExpr: fMaxFMinResult.saveExpr,
    };
  }

  const simplifiedOut = reorderConstantRadicalSum(await applyAutosimplify(out));
  // `raw` stays pi-based and unrounded (see the tailMatch branch above for why) - copying the
  // result (see historyEntry.js) always gets Giac's own full-precision syntax back, same as
  // every other result's raw. Only text/latex show the tau-converted, digit-rounded form -
  // this is what covers a list/matrix/tuple of decimals (a lone scalar never reaches this
  // generic fallback, see EXACT_DECIMAL_TAIL_RE above), the same roundEmbeddedDecimals
  // solve()'s own numeric fallback uses (see labelSolveTuples). A bare top-level comma
  // sequence (e.g. "(x,f(x))|x=..." substituting a point's coordinates) is wrapped in "(...)"
  // for display (see wrapBareSequence) so it reads as the tuple/point it is, since Giac's own
  // caseval() never brackets one itself. "≈" only appears when `taued` already has a
  // decimal-point literal in it somewhere - exactly labelSolveTuples's own EMBEDDED_DECIMAL_
  // TEST_RE reasoning (Giac's exact() never introduces one into a genuinely symbolic result,
  // so any that's there already means this is one of Giac's own numeric fallbacks) - AND
  // isExactDespiteDecimals can't instead show every one of those decimals is exactly right
  // (e.g. `sentExpr` substituted a typed decimal literal straight through, like
  // "(x,f(x))|x=-0.3808", rather than Giac ever actually approximating anything).
  const taued = piToTau(simplifiedOut);
  const isApprox = EMBEDDED_DECIMAL_TEST_RE.test(taued) && !(await isExactDespiteDecimals(sentExpr, taued));
  const rounded = roundEmbeddedDecimals(taued);
  const wrapped = wrapBareSequence(rounded);
  const simplifiedOutDisplay = wrapped ?? rounded;
  // Latexes the *unwrapped* sequence - Giac's own latex() drops a bare sequence's parens too,
  // the same as caseval() does for its own output (confirmed against the engine: even
  // "latex(quote((1,2)))" comes back as the bare "1,2"), so passing the "(...)"-wrapped form
  // through wouldn't get them into the result either. Added back by hand below instead, to
  // match simplifiedOutDisplay's own text rendering above.
  let latexOut = await fetchLatex(rounded);
  if (wrapped != null && latexOut != null) latexOut = `\\left(${latexOut}\\right)`;
  // Skip "+C" when Giac couldn't find a closed form and just echoed the integral back
  // unevaluated (e.g. "integrate(exp(sin(x)),x)") - that's not a Stammfunktion, and the
  // integral notation itself already stands for the whole family up to a constant.
  if (isIndefiniteIntegral(sentExpr) && !isIndefiniteIntegral(simplifiedOut)) latexOut = appendArbitraryConstant(latexOut);
  return {
    raw: simplifiedOut,
    isError: false,
    text: `${isApprox ? '≈ ' : ''}${simplifiedOutDisplay}`,
    latex: latexOut != null ? `${isApprox ? '\\approx ' : ''}${latexOut}` : null,
    isGraphics: false,
  };
}

function bigGcd(a, b) {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) {
    [a, b] = [b, a % b];
  }
  return a;
}

// Parses a Giac numeric output that's a plain integer, decimal, or exact fraction into an
// exact { num, den } BigInt pair (den > 0), or null if it's anything else (irrational,
// symbolic, an equation, a list, ...).
export function parseExactRational(s) {
  let m = s.match(/^(-?\d+)\/(\d+)$/);
  if (m) return { num: BigInt(m[1]), den: BigInt(m[2]) };

  m = s.match(/^(-?\d+)$/);
  if (m) return { num: BigInt(m[1]), den: 1n };

  m = s.match(/^(-?)(\d+)\.(\d+)$/);
  if (m) {
    const sign = m[1] === '-' ? -1n : 1n;
    const den = 10n ** BigInt(m[3].length);
    const num = sign * (BigInt(m[2]) * den + BigInt(m[3]));
    return { num, den };
  }

  return null;
}

// A reduced fraction's decimal expansion terminates iff its denominator's only prime
// factors are 2 and 5 (any other prime factor forces an infinitely repeating decimal).
// Returns the exact terminating decimal string, or null if it doesn't terminate.
export function terminatingDecimalString(num, den) {
  const g = bigGcd(num, den) || 1n;
  num /= g;
  den /= g;
  const sign = num < 0n ? '-' : '';
  num = num < 0n ? -num : num;

  let rest = den;
  let pow2 = 0;
  let pow5 = 0;
  while (rest % 2n === 0n) {
    rest /= 2n;
    pow2++;
  }
  while (rest % 5n === 0n) {
    rest /= 5n;
    pow5++;
  }
  if (rest !== 1n) return null;

  const digits = Math.max(pow2, pow5);
  if (digits === 0) return `${sign}${num}`;

  const scaled = num * 2n ** BigInt(digits - pow2) * 5n ** BigInt(digits - pow5);
  const scaledStr = scaled.toString().padStart(digits + 1, '0');
  const intPart = scaledStr.slice(0, scaledStr.length - digits);
  const fracPart = scaledStr.slice(scaledStr.length - digits);
  return `${sign}${intPart}.${fracPart}`;
}

// The literal separator giacToLatex's own parser inserts between two "and"-joined
// sub-expressions (see its LOGICAL_WORDS handling) - reused here so a solution clause built
// by hand out of separately-rendered fragments (see formatSolveResultApprox below, which
// can't just hand a mixed "=""≈" string to giacToLatex the way formatSolveResult does, since
// "≈" isn't valid Giac syntax) still joins the same way a clause giacToLatex parsed as one
// piece would.
const AND_LATEX_JOINER = '\\ \\text{and}\\ ';

// Builds one solve() value's display fragment for evaluateApprox() - mirrors the same
// exact-vs-approximate distinction evaluate()/evaluateApprox() already make for a single bare
// value (see EXACT_DECIMAL_TAIL_RE/exactNumberResult above): "=" only when the decimal shown
// is exactly right (an integer, or a fraction whose decimal expansion terminates and matches
// what evalf() gave), "≈" otherwise (a non-terminating fraction, an irrational value like
// sqrt(2), or anything else Giac only evaluated numerically). `exactValue` and `approxValue`
// are the same solution slot read out of solve()'s exact and evalf()'d results respectively
// (see formatSolveResultApprox). A relation (see hasTopLevelRelation) is shown using its own
// evalf()'d form as-is, same as formatSolveResult's exact path does for its un-evalf'd one -
// no "=" or "≈" marker, since the value already says which variable it constrains.
function formatSolveValueFragment(name, exactValue, approxValue) {
  // roundEmbeddedDecimals below only ever reshapes the *displayed* text/latex - the returned
  // `value` (what reinsertTuples/saveExpr are built from, see formatSolveResultApprox) always
  // stays whichever of exactValue/approxValue Giac actually gave, unrounded.
  if (hasTopLevelRelation(exactValue)) {
    const display = roundEmbeddedDecimals(approxValue);
    return { value: approxValue, text: display, latex: giacToLatex(display) };
  }

  const rational = parseExactRational(exactValue);
  const exactDecimal = rational && rational.den !== 1n ? terminatingDecimalString(rational.num, rational.den) : null;
  if (rational && (rational.den === 1n || (exactDecimal && sameNumericValue(exactDecimal, approxValue)))) {
    const value = rational.den === 1n ? exactValue : exactDecimal;
    const display = roundEmbeddedDecimals(value);
    return { value, text: `${name}=${display}`, latex: giacToLatex(`${name}=${display}`) };
  }

  const display = roundEmbeddedDecimals(approxValue);
  const nameLatex = giacToLatex(name);
  const valueLatex = giacToLatex(display);
  return {
    value: approxValue,
    text: `${name} ≈ ${display}`,
    latex: nameLatex != null && valueLatex != null ? `${nameLatex} \\approx ${valueLatex}` : null,
  };
}

// evaluateApprox()'s counterpart to formatSolveResult: `exactRaw` (solve()'s un-evalf'd
// result, e.g. "list[32/3]") and `approxRaw` (the same result after evalf(), e.g.
// "list[10.6666666667]") are parsed in lockstep (see parseSolveTuples) so each solution value
// can be labeled "=" or "≈" on its own (see formatSolveValueFragment) rather than always "="
// the way the exact path labels every value. Returns null - meaning: caller falls back to
// formatSolveResult(approxRaw, varNames), the plain "=" labeling - whenever `varNames` is
// null or the two raw strings aren't shaped alike enough to pair up value-for-value.
function formatSolveResultApprox(exactRaw, approxRaw, varNames) {
  if (!varNames) return null;
  const exactTuples = parseSolveTuples(exactRaw, varNames);
  const approxTuples = parseSolveTuples(approxRaw, varNames);
  if (!exactTuples || !approxTuples || exactTuples.length !== approxTuples.length) return null;

  const textClauses = [];
  const latexClauses = [];
  const reinsertTuples = [];
  for (let i = 0; i < exactTuples.length; i++) {
    const suffix = exactTuples.length > 1 ? `_${i + 1}` : '';
    const fragments = varNames.map((name, j) => formatSolveValueFragment(`${name}${suffix}`, exactTuples[i][j], approxTuples[i][j]));
    textClauses.push(fragments.map((f) => f.text).join(' and '));
    latexClauses.push(fragments.every((f) => f.latex != null) ? fragments.map((f) => f.latex).join(AND_LATEX_JOINER) : null);
    reinsertTuples.push(fragments.map((f) => f.value));
  }

  let reinsertRaw;
  if (reinsertTuples.length === 1) {
    reinsertRaw = reinsertTuples[0].length === 1 ? reinsertTuples[0][0] : `[${reinsertTuples[0].join(',')}]`;
  } else if (varNames.length === 1) {
    reinsertRaw = `list[${reinsertTuples.map((values) => values[0]).join(',')}]`;
  }

  return {
    text: textClauses.join('\n'),
    latex: latexClauses.length === 1 ? latexClauses[0] : latexClauses.every(Boolean) ? `\\begin{gathered}${latexClauses.join('\\\\')}\\end{gathered}` : null,
    raw: reinsertRaw !== undefined ? reinsertRaw : approxRaw,
    saveExpr: buildSaveAssignment(reinsertTuples, varNames),
  };
}

// Giac's own caseval() auto-appends "=<preview>" to a non-integer exact numeric result
// (rational or irrational alike) - e.g. "1/3" evaluates to "1/3=0.333333333333" and "sqrt(2)"
// to "sqrt(2)=1.41421356237" - AND, it turns out, to a plain integer once it's too big to
// preview normally: a huge power like 2026^6 gets its own rounded "=6.91570797214e+19", and
// a huge factorial whose float preview overflows gets the useless "=infinity" instead.
// reinsertableValue() above strips this for reinsertion; evaluateApprox() below reuses it as
// a free decimal approximation instead of a second engine round trip; evaluate() decides
// there whether "=" is still literally true or must be shown as "≈" instead (or, for an
// overflowed non-numeric preview like "infinity"/"undef", dropped entirely - see both
// functions' tailMatch handling). The left side is left unconstrained (a plain integer or
// fraction for a rational value, or arbitrary symbolic Giac output like "sqrt(2)" for an
// irrational one) - only the right side is pinned to caseval's own tail shapes (a decimal,
// optionally in scientific notation, or one of its overflow tokens), which a genuine
// equation result (e.g. "x=5" from solve) essentially never matches, keeping false
// positives rare.
const EXACT_DECIMAL_TAIL_RE = /^(.+)=(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|[+-]?infinity|undef)$/i;

// Evaluate one line of Xcas input as a numeric approximation (bound to Ctrl+Enter, see
// app.js). Returns the same shape as evaluate(), except:
// - the result is always a decimal, never an exact fraction/symbolic form
// - `latex`/`text` are prefixed with "\approx "/"≈ " whenever displaying the result as a
//   decimal actually loses information - i.e. the exact value's decimal expansion doesn't
//   terminate (1/3 -> 0.3333...) or isn't rational to begin with (sqrt(2), pi, ...).
//   1/2 -> 0.5 is exact, so it gets no marker.
export async function evaluateApprox(expr, definitions) {
  const regressionCall = parseRegressionCall(expr);
  if (regressionCall) return evaluateRegression(regressionCall.name, regressionCall.xExpr, regressionCall.yExpr);

  const normalized = normalizeBareInfinity(
    normalizePowerCalls(
      normalizeNspireMatrices(normalizeAliasCommands(normalizeInverseTrigAliases(normalizeNcrAlias(wrapBareEquation(normalizeDomainCalls(normalizeSolveqCalls(expandListIndexAliases(expandNthRootSyntax(expr), definitions)), definitions), definitions))))),
    ),
  );

  // Same erf()-avoiding short-circuit as evaluate() above - see evaluateNormalCdf.
  const normalCdfResult = await evaluateNormalCdf(parseNormalCdfCall(normalized));
  if (normalCdfResult) return normalCdfResult;

  // Same idea, generalized to every other distribution's _cdf() - see evaluateOtherDistributionCdf.
  const otherCdfResult = await evaluateOtherDistributionCdf(normalized);
  if (otherCdfResult) return otherCdfResult;

  // Same idea for _cdf calls embedded in a larger expression - see evaluateEmbeddedCdfExpr.
  const embeddedCdfResult = await evaluateEmbeddedCdfExpr(normalized);
  if (embeddedCdfResult) return embeddedCdfResult;

  // Same short-circuit as evaluate() above - domain()'s boolean relation gets corrupted to
  // "true" just as badly by this function's own evalf() step further below (confirmed
  // against the engine: evalf(x<>0) => true too), so it never gets a chance to reach it.
  const domainResult = await evaluateDomain(parseDomainCall(normalized), normalized);
  if (domainResult) return domainResult;

  // Same idea, generalized to asymptote() - see evaluateAsymptote's own comment.
  const asymptoteResult = await evaluateAsymptote(parseAsymptoteCall(normalized));
  if (asymptoteResult) return asymptoteResult;

  // Force exact evaluation regardless of the engine's ambient approx_mode setting (see
  // app.js's settings toggle) - otherwise a global approx mode would have already thrown
  // away the exact form before we ever see it.
  let out = stripTrailingSemicolon(await rawEvalAsync(`exact(${normalized})`));
  if (out.startsWith('GIAC_ERROR')) {
    // exact() couldn't wrap this input (e.g. a graphics/plot command) - fall back to a
    // plain evaluation rather than failing the whole submission.
    return evaluate(expr, definitions);
  }

  const unquoted = stripQuotes(out);
  if (unquoted !== out) {
    // String/graphics result - nothing to approximate.
    if (unquoted.startsWith('<svg') || unquoted.startsWith('gr2d(') || unquoted.startsWith('gl3d')) {
      return {
        raw: out,
        isError: false,
        text: t('Graphics output (plot/draw) is not rendered in this interface yet.'),
        latex: null,
        isGraphics: true,
      };
    }
    return { raw: out, isError: false, text: unquoted, latex: null, isGraphics: false };
  }

  const tailMatch = out.match(EXACT_DECIMAL_TAIL_RE);
  if (tailMatch) {
    const [, exactPart, decimalPart] = tailMatch;
    const rational = parseExactRational(exactPart);
    if (parseDecimal(decimalPart) == null || (rational && rational.den === 1n)) {
      // Either Giac's own preview carries no real information (it overflowed to
      // "infinity"/"undef" for a huge exact value), or it's a plain integer - the
      // plain-integer branch below already gives an equivalent, full-precision rounded
      // preview (via roundForDisplay) once one is actually needed, so Giac's own rounded
      // stand-in would just be redundant. Either way, drop the tail and format `exactPart`
      // itself below instead.
      out = exactPart;
    } else {
      const exactDecimal = rational && terminatingDecimalString(rational.num, rational.den);
      if (exactDecimal) {
        return exactNumberResult(exactDecimal);
      }
      // Doesn't terminate (or isn't a plain rational at all, e.g. sqrt(2)) - Giac's own
      // rounded decimal is the best we can show, so mark it as approximate.
      const decimalDisp = roundForDisplay(decimalPart);
      return { raw: decimalPart, isError: false, text: `≈ ${decimalDisp ? decimalDisp.text : decimalPart}`, latex: `\\approx ${decimalDisp ? decimalDisp.latex : decimalPart}`, isGraphics: false };
    }
  }

  if (/^-?\d+$/.test(out)) {
    // Plain integer - already exact, nothing to round.
    return exactNumberResult(out);
  }

  // solve()'s own tuple form doesn't say which value is which variable - see the matching
  // comment in evaluate() above (same single-solution `raw` unwrapping applies below).
  const varNames = parseSolveVarList(normalized, definitions);
  // desolve()'s own bare solution expression doesn't say which function it's the solution
  // for - see the matching comment in evaluate() above (same "<func>=<solution>" labeling,
  // bare `raw`, applies below).
  const desolveFuncName = parseDesolveFuncName(normalized);
  // fMax()/fMin()'s own result doesn't say which variable it searched over either - see the
  // matching comment in evaluate() above (same "x=<value>" labeling, bare `raw`, applies below).
  const fMaxFMinVarName = parseFMaxFMinVarName(normalized);

  // Anything else (an equation, list, matrix, complex number, ...) doesn't get Giac's
  // automatic "=decimal" tail, so approximate it explicitly.
  let approxOut = stripTrailingSemicolon(await rawEvalAsync(`evalf(${out})`));
  if (approxOut.startsWith('GIAC_ERROR')) {
    // evalf() failed for some reason - show the exact form rather than an error.
    const solvedExact = formatSolveResult(out, varNames);
    if (solvedExact) {
      return { raw: solvedExact.raw, isError: false, text: solvedExact.text, latex: solvedExact.latex, isGraphics: false, saveExpr: solvedExact.saveExpr };
    }
    const desolvedExact = formatDesolveResult(out, desolveFuncName);
    if (desolvedExact) {
      return { raw: desolvedExact.raw, isError: false, text: desolvedExact.text, latex: desolvedExact.latex, isGraphics: false };
    }
    const fMaxFMinExact = formatFMaxFMinResult(out, fMaxFMinVarName);
    if (fMaxFMinExact) {
      return {
        raw: fMaxFMinExact.raw,
        isError: false,
        text: fMaxFMinExact.text,
        latex: fMaxFMinExact.latex,
        isGraphics: false,
        saveExpr: fMaxFMinExact.saveExpr,
      };
    }
    const outDisplay = piToTau(out);
    const latexOut = await fetchLatex(outDisplay);
    return { raw: out, isError: false, text: outDisplay, latex: latexOut, isGraphics: false };
  }

  const approxUnquoted = stripQuotes(approxOut);
  if (approxUnquoted !== approxOut) {
    return { raw: approxOut, isError: false, text: approxUnquoted, latex: null, isGraphics: false };
  }

  const solvedApprox = formatSolveResultApprox(out, approxOut, varNames) || formatSolveResult(approxOut, varNames);
  if (solvedApprox) {
    return { raw: solvedApprox.raw, isError: false, text: solvedApprox.text, latex: solvedApprox.latex, isGraphics: false, saveExpr: solvedApprox.saveExpr };
  }

  const desolvedApprox = formatDesolveResult(approxOut, desolveFuncName);
  if (desolvedApprox) {
    return { raw: desolvedApprox.raw, isError: false, text: desolvedApprox.text, latex: desolvedApprox.latex, isGraphics: false };
  }

  const fMaxFMinApprox = formatFMaxFMinResultApprox(out, approxOut, fMaxFMinVarName) || formatFMaxFMinResult(approxOut, fMaxFMinVarName);
  if (fMaxFMinApprox) {
    return {
      raw: fMaxFMinApprox.raw,
      isError: false,
      text: fMaxFMinApprox.text,
      latex: fMaxFMinApprox.latex,
      isGraphics: false,
      saveExpr: fMaxFMinApprox.saveExpr,
    };
  }

  // A bare number is handled without a Giac round-trip - roundForDisplay already has enough
  // to decide and render it. Anything else (complex number, list, matrix, tuple, ...) still
  // needs Giac's own latex(), but with every embedded decimal literal rounded first (see
  // roundEmbeddedDecimals) so a list/matrix of decimals is digit-limited the same way a lone
  // scalar is, and a bare top-level comma sequence wrapped in "(...)" (see wrapBareSequence -
  // same reasoning as evaluate()'s own generic fallback) so it reads as the tuple/point it is.
  // approxOut came from evalf(), so it's already inherently a rounded approximation regardless
  // of roundForDisplay's/roundEmbeddedDecimals's own rounding - the "≈" prefix below always
  // applies.
  const approxDisp = roundForDisplay(approxOut);
  let approxRounded = null;
  let approxWrapped = null;
  let roundedOut = null;
  if (!approxDisp) {
    roundedOut = roundEmbeddedDecimals(approxOut);
    approxWrapped = wrapBareSequence(roundedOut);
    approxRounded = approxWrapped ?? roundedOut;
  }
  // Latexes the *unwrapped* sequence and adds the parens back by hand once there were any -
  // see the matching comment in evaluate() above for why (Giac's own latex() drops a bare
  // sequence's parens too).
  let latexOut = approxDisp ? approxDisp.latex : await fetchLatex(roundedOut);
  if (approxWrapped != null && latexOut != null) latexOut = `\\left(${latexOut}\\right)`;
  // Skip "+C" when Giac couldn't find a closed form and just echoed the integral back
  // unevaluated - see the matching comment in evaluate() above.
  if (isIndefiniteIntegral(normalized) && !isIndefiniteIntegral(out)) latexOut = appendArbitraryConstant(latexOut);
  return {
    raw: approxOut,
    isError: false,
    text: `≈ ${approxDisp ? approxDisp.text : approxRounded}`,
    latex: latexOut != null ? `\\approx ${latexOut}` : null,
    isGraphics: false,
  };
}
