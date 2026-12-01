// Decides whether a history entry's *input* or *output* can be offered to the plot panel -
// shared by the entry's own two "plot" buttons (see components/historyEntry.js) and the "p"
// keyboard shortcut (see app.js), so both agree on exactly the same entries. Kept as two
// separate checks (rather than one that falls input back to output) because they can each be
// true independently and mean different things to plot: an entry for "y'=x-y" has a plottable
// *input* (the differential equation itself - see plottableInputForEntry) and, once solved, a
// plottable *output* (the solution curve - see plottableOutputForEntry) - pressing "p" on
// whichever half is selected should plot exactly that one, never the other.

import { parseDefinition } from './definitions.js';
import { isPlottableInX, reinsertableValue, parseRegressionCall, parseDefiniteIntegralCall } from './giac.js';
import { parseDiffEq } from './plotDiffEq.js';
import { parseDistributionCdfCall } from './distributionParams.js';
import { parseSystemLines, parseComplexSystemLines } from './plotSystem.js';

// Seven shapes count as plottable from an entry's *input*: a function this session just
// defined with exactly one parameter (f(x):=..., or even f(t):=... - calling it back as
// "f(x)" always comes out as an expression in x regardless of what the definition itself calls
// its own parameter, since Giac substitutes whatever's actually passed), a differential
// equation in y (checked with the exact same parser the plot panel's own diffeq row uses - see
// lib/plotDiffEq.js - so both agree on exactly which equations are offerable), a distribution
// `_cdf` call (normald_cdf, binomial_cdf, ... and their calculator-familiar aliases like
// normcdf/binomcdf - see lib/distributionParams.js's parseDistributionCdfCall) - offered as
// that distribution's own density/pmf with [lower,upper] shaded, directly visualizing the
// probability the command just computed - or a `<type>_regression(xExpr,yExpr)` call (see
// lib/giac.js's parseRegressionCall/REGRESSION_NAMES), offered as *two* rows at once: the
// (xExpr,yExpr) data itself as a scatter plot, plus the already-fitted curve this same entry's
// output computed (entry.raw - the plain formula, since evaluateRegression in giac.js never
// wraps it as "y=...") as an ordinary function - so one click/keypress shows the fit next to
// the data it was fit to - or a *definite* integral, integrate(expr,x,a,b)/int(expr,x,a,b) (see
// lib/giac.js's parseDefiniteIntegralCall - the 4-argument form only; an indefinite integral has
// no bounds to shade and no antiderivative curve worth plotting either), offered as that
// integrand's own curve with the area between a and b shaded (see the plot panel's 'integral'
// row mode), the same "show what the command actually computed" idea as a `_cdf` call's own
// distribution-with-region-shaded just below - or a system of one or more equations/inequalities
// in x and y (see
// lib/plotSystem.js's parseSystemLines - the same "one per line, x/y only" shape the plot
// panel's own 'system' row takes), offered as that whole system verbatim, line breaks and all
// (the 'system' row's sampling re-parses it the exact same way, and traces/shades/solves it -
// see lib/plotSample.js's sampleSystem) - or the same idea once more but in z alone (see
// parseComplexSystemLines, the 'complexSystem' row's own shape, e.g. "abs(z)<2"), offered as
// that whole system verbatim the same way. Checked one line at a time so a multi-line
// initial-value problem (the ODE on one line, "y(0)=3" on the next - see wrapBareEquation in
// giac.js) still finds the ODE line; a line that isn't shaped like any of these (no derivative,
// or a 3rd-order+ one) just falls through to the next. The two system checks run last, over the
// *whole* input at once (not per line) since each needs every line to qualify together, not
// just one - they're only reached once every line has already failed both the distribution and
// diffeq checks, so a real differential equation or `_cdf` call is never mistaken for one more
// "equation in x/y (or z)" line; the real-system check runs first since a line naming x/y can
// never also satisfy the complex check's own z-only restriction, so the order between them
// never actually matters in practice. Returns `{mode, patch}` (or an array of those, for
// regression) ready to spread onto the plot panel's row shape, or null if nothing in this input
// is offerable this way. `definitions` (the session's own assigned names) is only used for the
// two system checks - see parseSystemLine's own reasoning for why an already-assigned name
// doesn't disqualify a line the way a genuinely free one does.
export function plottableInputForEntry(entry, definitions = new Map()) {
  if (!entry || entry.isError) return null;

  const def = parseDefinition(entry.input);
  if (def && def.kind === 'function' && def.params.length === 1) {
    // A complex-valued function (e.g. "zr(t):=exp(i*t)") has no real y=f(x) graph - it's
    // offered as the plot panel's 'complex' row instead, tracing z(t) over the complex plane.
    if (isComplexValued(def, definitions)) {
      return { mode: 'complex', patch: { exprZ: `${def.name}(t)` } };
    }
    return { mode: 'function', patch: { expr: `${def.name}(x)` } };
  }

  const regression = parseRegressionCall(entry.input);
  if (regression) {
    return [
      { mode: 'scatter', patch: { exprX: regression.xExpr, exprY: regression.yExpr } },
      { mode: 'function', patch: { expr: reinsertableValue(entry.raw ?? '') } },
    ];
  }

  // Only offered when the integration variable is "x" - the plot panel's own function-shaped
  // rows (this 'integral' row included) are always graphed against the x-axis, so an integral
  // over some other variable (e.g. "integrate(t^2,t,0,1)") has no curve to show here.
  const definiteIntegral = parseDefiniteIntegralCall(entry.input);
  if (definiteIntegral && definiteIntegral.variable === 'x') {
    return { mode: 'integral', patch: { expr: definiteIntegral.expr, lower: definiteIntegral.lower, upper: definiteIntegral.upper } };
  }

  for (const rawLine of entry.input.split('\n')) {
    const line = rawLine.trim().replace(/;\s*$/, '').trim();
    if (!line) continue;
    const dist = parseDistributionCdfCall(line);
    if (dist) {
      return { mode: 'distribution', patch: { family: dist.family, params: dist.params, lower: dist.lower, upper: dist.upper } };
    }
    try {
      parseDiffEq(line);
      return { mode: 'diffeq', patch: { exprDE: line } };
    } catch {
      // Not itself a 1st-/2nd-order equation in y (e.g. an initial condition like "y(0)=3"
      // sitting on its own line alongside the actual ODE) - keep looking.
    }
  }

  try {
    if (parseSystemLines(entry.input, definitions).length > 0) {
      return { mode: 'system', patch: { exprSystem: entry.input } };
    }
  } catch {
    // Not a system of equations/inequalities in x and y either (some other command entirely,
    // or one naming a variable besides x/y) - keep looking, it might be one in z instead.
  }

  try {
    if (parseComplexSystemLines(entry.input, definitions).length > 0) {
      return { mode: 'complexSystem', patch: { exprComplexSystem: entry.input } };
    }
  } catch {
    // Not a system of equations/inequalities in z either - nothing left to offer.
  }
  return null;
}

// Whether a function definition's body names the imaginary unit "i" - either directly, or
// through another function this session defined that does (e.g. "g(t):=2*zr(t)"). A purely
// syntactic check, so something like "f(x):=sqrt(x)" (real for x>=0) still counts as a real
// function. Doesn't count "i" when it's the function's own parameter or a session variable,
// since then it isn't the imaginary unit at all. `seen` guards against recursive definitions.
const IMAGINARY_UNIT_RE = /(?<![A-Za-z0-9_.])i(?![A-Za-z0-9_(])/;
const CALL_RE = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
function isComplexValued(def, definitions, seen = new Set()) {
  if (seen.has(def.name)) return false;
  seen.add(def.name);
  if (!def.params.includes('i') && !definitions.has('i') && IMAGINARY_UNIT_RE.test(def.body)) return true;
  for (const [, name] of def.body.matchAll(CALL_RE)) {
    const callee = definitions.get(name);
    if (callee && callee.kind === 'function' && isComplexValued(callee, definitions, seen)) return true;
  }
  return false;
}

// A plain result that's free in "x" (e.g. expand((x+1)^2) => "x^2+2*x+1", or "a*x+b" - "a"
// and "b" just pick up sliders in the plot panel, see lib/plotParams.js) - checked against an
// entry's *output* regardless of what shape its input was, so e.g. "y'=x-y"'s solution
// (desolve() strips its "y=" label before this ever sees it - see reinsertableValue/
// formatDesolveResult in giac.js) is offered as the plain function it is, not the equation
// that produced it. Doesn't exclude anything also free in "y" (e.g. "sin(x*y)") even though
// lib/plottable3d.js's plottable3dOutputForEntry also offers that same result as a surface -
// both options are meant to be available at once here (the "p"/"3" keys and the entry's own
// "plot"/"3d" buttons each pick whichever one they mean), not one taking priority over the
// other. An actual equation in x and y (e.g. "y=x") still fails isPlottableInX itself
// (hasTopLevelRelation) and is handled, from the *input* side, by plottableInputForEntry's
// system check above. Returns `{mode, patch}`, or null if this entry's output isn't offerable
// at all (an error, an equation, or a result that doesn't actually mention x).
export function plottableOutputForEntry(entry) {
  if (!entry || entry.isError) return null;
  const raw = reinsertableValue(entry.raw ?? '');
  return isPlottableInX(raw) ? { mode: 'function', patch: { expr: raw } } : null;
}
