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
//   * stalled === true
//   * reason === 'stable_success_plateau'
//   * the reported variance is > 0  -> the old "variance=0.000000" was an
//     UNMEASURED placeholder, not a measurement
//   * the reported variance is < 0.01 -> still below the plateau threshold
//   * the verdict line reports the tail length and the failed-cycle count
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
  formatVerdict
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

check('stalled === true', verdict.stalled === true, 'stalled=' + verdict.stalled);
check("reason === 'stable_success_plateau'", verdict.reason === 'stable_success_plateau', 'reason=' + verdict.reason);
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

if (failures.length > 0) {
  console.error('[FAIL] validate-stagnation-guard-tail: ' + failures.length + ' check(s) failed');
  process.exit(1);
}

console.log('[PASS] validate-stagnation-guard-tail: the guard judges the successful tail (0 failures)');
process.exit(0);
