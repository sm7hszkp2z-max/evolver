// ---------------------------------------------------------------------------
// validate-stagnation-guard-tail.js (cycle #0110)
//
// The StagnationGuard verdict must be judged on the SUCCESSFUL TAIL of the
// window, not on the whole window.
//
// Before the fix, detectPlateau() demanded that EVERY cycle in the 20-cycle
// window had succeeded, so a single old failure vetoed the verdict forever:
// the guard could essentially never report a plateau. The real ledger had 19
// successes + 1 failure (9 cycles before the end) and was reported as
// "verdict=ok reason=recent_failure variance=0.000000" while the loop sat in a
// stable success plateau -- the recorded verdict then contradicted the
// "CRITICAL STAGNATION DIRECTIVE" the GEP prompt gave the Hand.
//
// This script reads the REAL ledger (assets/gep/events.jsonl), keeps the
// EvolutionEvents, takes the last 20 and asserts that the guard now sees the
// plateau it should have seen all along:
//
//   * the verdict FOLLOWS THE GUARD'S OWN RULE (cycle #0147) -- the expected
//     verdict is recomputed from the guard's own exported constants, so the
//     assertion cannot be invalidated by the next cycle landing
//   * the verdict reason is the one that rule implies
//   * the reported variance is > 0  -> the old "variance=0.000000" was an
//     UNMEASURED placeholder, not a measurement
//   * the reported variance is < 0.01 -> still below the plateau threshold
//   * the verdict line reports the tail length and the failed-cycle count
//
// Cycle #0147: the live assertions used to FREEZE cycle #0110's verdict
// (stalled === true, reason === 'stable_success_plateau') against the GROWING
// ledger. A frozen expectation on moving data self-invalidates: the script
// went red on cycle #0147 even though the guard was correct. Cycle #0116
// (commit 6cc8156e, "make the stagnation plateau verdict reachable") changed
// the rule in src/gep/stagnationGuard.js to
//     stalled = (variance < threshold) AND NOT (relativeSpread > spread limit)
// so the verdict follows the MEASURED dispersion of the tail. The
// implementation is right; the ASSERTION was stale.
//
// The ORIGINAL intent -- "the guard judges the successful tail" -- is proved
// below by DETERMINISTIC, LEDGER-INDEPENDENT fixtures, so that proof no
// longer depends on which cycles happened to land last.
//
// The repo root is resolved relative to this file, so the script works from
// any cwd. Exits non-zero on failure.
//
// Usage: node validation/validate-stagnation-guard-tail.js
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const eventsPath = path.join(repoRoot, 'assets', 'gep', 'events.jsonl');

const {
  detectPlateau,
  formatVerdict,
  DEFAULT_MIN_CYCLES,
  DEFAULT_VARIANCE_THRESHOLD,
  DEFAULT_PLATEAU_RELATIVE_SPREAD,
  PLATEAU_SPREAD_DEADBAND
} = require(path.join(repoRoot, 'src', 'gep', 'stagnationGuard.js'));

const WINDOW = 20;

function readEvents(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const out = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === '') continue;
    let parsed = null;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (parsed.type === 'EvolutionEvent') out.push(parsed);
  }
  return out;
}

const failures = [];

function check(label, ok, detail) {
  if (ok) {
    console.log('  [PASS] ' + label);
    return;
  }
  console.log('  [FAIL] ' + label + (detail ? ' -> ' + detail : ''));
  failures.push(label);
}

/**
 * Recompute the verdict the guard's OWN rule implies.
 *
 * This mirrors src/gep/stagnationGuard.js#detectPlateau and uses the
 * constants the guard itself exports (DEFAULT_VARIANCE_THRESHOLD,
 * DEFAULT_PLATEAU_RELATIVE_SPREAD, PLATEAU_SPREAD_DEADBAND), so the live
 * assertion below is a CONTRACT ("the guard does what its rule says")
 * instead of a frozen snapshot of one particular cycle.
 *
 * @param {object} v  a verdict as returned by detectPlateau()
 * @returns {{stalled: boolean, reason: string}}
 */
function expectedVerdict(v) {
  if (!v || typeof v !== 'object') return { stalled: false, reason: 'no_history' };
  if (v.window < DEFAULT_MIN_CYCLES) return { stalled: false, reason: 'not_enough_cycles' };
  if (v.consecutiveStalled < DEFAULT_MIN_CYCLES) return { stalled: false, reason: 'recent_failure' };
  if (v.varianceComputed !== true) return { stalled: false, reason: 'no_score_metric' };
  const spreadLimit = DEFAULT_PLATEAU_RELATIVE_SPREAD + PLATEAU_SPREAD_DEADBAND;
  const spreadTooWide = v.relativeSpreadComputed === true
    && typeof v.relativeSpread === 'number'
    && isFinite(v.relativeSpread)
    && v.relativeSpread > spreadLimit;
  if (v.variance >= DEFAULT_VARIANCE_THRESHOLD || spreadTooWide) {
    return { stalled: false, reason: 'variance_above_threshold' };
  }
  return { stalled: true, reason: 'stable_success_plateau' };
}

if (!fs.existsSync(eventsPath)) {
  console.error('[FAIL] validate-stagnation-guard-tail: ledger not found at ' + eventsPath);
  process.exit(1);
}

const events = readEvents(eventsPath);
const window20 = events.slice(-WINDOW);

console.log('[validate-stagnation-guard-tail] ledger: ' + eventsPath);
console.log('[validate-stagnation-guard-tail] evolution events=' + events.length + ' window=' + window20.length);

if (window20.length < WINDOW) {
  console.error('[FAIL] validate-stagnation-guard-tail: the ledger holds only ' + window20.length + ' EvolutionEvents (need ' + WINDOW + ')');
  process.exit(1);
}

const verdict = detectPlateau(window20);
const line = formatVerdict({
  verdict: verdict.stalled ? 'stalled' : 'ok',
  reason: verdict.reason,
  asset_id: null,
  plateau: verdict
});
console.log('[validate-stagnation-guard-tail] ' + line);

// Cycle #0147: the expected verdict is recomputed from the guard's OWN rule
// (expectedVerdict above), so this is a CONTRACT assertion -- "the guard does
// what its rule says" -- and not "the guard still says what it said in
// cycle #0110". A frozen verdict on a growing ledger invalidated this script
// on every later cycle, even when the guard was correct.
const expected = expectedVerdict(verdict);
check(
  'the verdict follows the guard rule (stalled === expected)',
  verdict.stalled === expected.stalled,
  'stalled=' + verdict.stalled + ' expected=' + expected.stalled
);
check(
  'the verdict reason is the one the guard rule implies',
  verdict.reason === expected.reason,
  'reason=' + verdict.reason + ' expected=' + expected.reason
);
const measurable = expected.reason === 'stable_success_plateau' || expected.reason === 'variance_above_threshold';
check(
  "the rule maps the measurement to the reason (stalled -> 'stable_success_plateau', not stalled -> 'variance_above_threshold')",
  !measurable || verdict.stalled === (expected.reason === 'stable_success_plateau'),
  'expected reason=' + expected.reason + ' stalled=' + verdict.stalled
);
check('the variance was actually measured', verdict.varianceComputed === true, 'varianceComputed=' + verdict.varianceComputed);
check(
  'variance > 0 (the old variance=0.000000 was a placeholder, not a measurement)',
  typeof verdict.variance === 'number' && isFinite(verdict.variance) && verdict.variance > 0,
  'variance=' + verdict.variance
);
check(
  'variance < 0.01 (still below the plateau threshold)',
  typeof verdict.variance === 'number' && isFinite(verdict.variance) && verdict.variance < 0.01,
  'variance=' + verdict.variance
);
check('the verdict line reports the tail length', /tail=\d+/.test(line), line);
check('the verdict line reports the failed-cycle count', /failed=\d+/.test(line), line);
check('the verdict line does not fake an uncomputed variance', line.indexOf('variance=0.000000') === -1, line);

// --- deterministic, ledger-independent fixtures ----------------------------
//
// The original intent of this script (cycle #0110) is that the guard judges
// the SUCCESSFUL TAIL. These fixtures prove it without depending on which
// cycles happen to be the last 20 in the live ledger.
console.log('[validate-stagnation-guard-tail] deterministic fixtures (ledger independent)');

function fixtureEvent(id, status, score) {
  return {
    type: 'EvolutionEvent',
    schema_version: '1.5.0',
    id: id,
    intent: 'optimize',
    signals: ['external_task'],
    genes_used: ['gene_fixture'],
    outcome: { status: status, score: score }
  };
}

// (a) a near-identical successful tail -> a plateau
const flatHistory = [];
for (let i = 0; i < WINDOW; i++) {
  flatHistory.push(fixtureEvent('evt_fixture_flat_' + i, 'success', i % 2 === 0 ? 0.91 : 0.92));
}
const flat = detectPlateau(flatHistory);
check('fixture: a near-identical successful tail is a plateau', flat.stalled === true, 'stalled=' + flat.stalled);
check("fixture: a near-identical successful tail reports 'stable_success_plateau'", flat.reason === 'stable_success_plateau', 'reason=' + flat.reason);

// (b) a widely spread successful tail -> not a plateau. The raw variance of
// these scores stays below 0.01, so this fixture also proves the scale-free
// spread branch (cycle #0116) is reachable.
const spreadHistory = [];
for (let i = 0; i < WINDOW; i++) {
  spreadHistory.push(fixtureEvent('evt_fixture_spread_' + i, 'success', 0.78 + (0.95 - 0.78) * (i / (WINDOW - 1))));
}
const spread = detectPlateau(spreadHistory);
check('fixture: a widely spread successful tail is not a plateau', spread.stalled === false, 'stalled=' + spread.stalled);
check("fixture: a widely spread successful tail reports 'variance_above_threshold'", spread.reason === 'variance_above_threshold', 'reason=' + spread.reason);

// (c) the ORIGINAL #0110 intent: an old failure inside the window must not
// veto the verdict -- the guard judges the successful TAIL.
const oldFailureHistory = [];
for (let i = 0; i < WINDOW; i++) {
  oldFailureHistory.push(fixtureEvent('evt_fixture_oldfail_' + i, i === 0 ? 'failed' : 'success', 0.91));
}
const oldFailure = detectPlateau(oldFailureHistory);
check('fixture: an old failure inside the window does not veto the verdict', oldFailure.stalled === true, 'stalled=' + oldFailure.stalled);
check("fixture: an old failure inside the window still reports 'stable_success_plateau'", oldFailure.reason === 'stable_success_plateau', 'reason=' + oldFailure.reason);
check('fixture: the old failure is still counted in the window', oldFailure.failed === 1, 'failed=' + oldFailure.failed);

if (failures.length > 0) {
  console.error('[FAIL] validate-stagnation-guard-tail: ' + failures.length + ' check(s) failed');
  process.exit(1);
}

console.log('[PASS] validate-stagnation-guard-tail: the guard judges the successful tail (0 failures)');
process.exit(0);
