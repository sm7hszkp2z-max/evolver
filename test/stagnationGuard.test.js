const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  detectPlateau,
  detectRedundantAsset,
  guard,
  formatVerdict
} = require('../src/gep/stagnationGuard');

// The asset matched in cycle #0092. It is used here as a fixture id only.
const CYCLE_0092_ASSET = 'sha256:e8b9eca2159a6bb09354917e6484f8999bad4e52179560bb7d8dd97d8e6734d5';

function event(status, score) {
  return {
    type: 'EvolutionEvent',
    id: 'evt_' + status + '_' + score,
    intent: 'optimize',
    signals: ['external_task'],
    genes_used: ['gene_x'],
    outcome: { status: status, score: score }
  };
}

function tmpTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-stagnation-'));
  Object.keys(files).forEach(function (rel) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, files[rel], 'utf8');
  });
  return dir;
}

describe('detectPlateau -- stable success plateau', () => {
  it('flags a history of identical successful cycles as a plateau', () => {
    const history = [];
    for (let i = 0; i < 8; i++) history.push(event('success', 0.85));
    const r = detectPlateau(history);
    assert.equal(r.stalled, true);
    assert.equal(r.reason, 'stable_success_plateau');
    assert.equal(r.window, 8);
    assert.equal(r.consecutiveStalled, 8);
    assert.ok(r.variance < 0.01, 'variance should be ~0, got ' + r.variance);
  });

  it('does not flag a history that contains a failed cycle', () => {
    const history = [
      event('success', 0.85),
      event('success', 0.85),
      event('success', 0.85),
      event('failed', 0.2),
      event('success', 0.85),
      event('success', 0.85)
    ];
    const r = detectPlateau(history);
    assert.equal(r.stalled, false);
    assert.equal(r.reason, 'recent_failure');
  });

  it('does not flag a history whose scores vary too much', () => {
    const history = [
      event('success', 0.2),
      event('success', 0.9),
      event('success', 0.5),
      event('success', 0.7),
      event('success', 0.3),
      event('success', 0.95)
    ];
    const r = detectPlateau(history);
    assert.equal(r.stalled, false);
    assert.equal(r.reason, 'variance_above_threshold');
    assert.ok(r.variance >= 0.01, 'variance should be >= 0.01, got ' + r.variance);
  });

  it('needs at least 5 cycles before it can call a plateau', () => {
    const history = [event('success', 0.85), event('success', 0.85), event('success', 0.85)];
    const r = detectPlateau(history);
    assert.equal(r.stalled, false);
    assert.equal(r.reason, 'not_enough_cycles');
  });

  it('survives an empty history', () => {
    const r = detectPlateau([]);
    assert.equal(r.stalled, false);
    assert.equal(r.reason, 'no_history');
  });
});

describe('detectRedundantAsset -- the matched asset is already in the tree', () => {
  it('flags an asset id that is present in the tree', () => {
    const dir = tmpTree({
      'src/thing.js': 'const x = 1; // ' + CYCLE_0092_ASSET + '\n',
      'README.md': '# hello\n'
    });
    const r = detectRedundantAsset(CYCLE_0092_ASSET, { root: dir });
    assert.equal(r.redundant, true);
    assert.equal(r.reason, 'asset_already_present');
    assert.ok(r.paths.length >= 1);
    assert.ok(r.paths.some(function (p) { return p.indexOf('thing.js') !== -1; }), JSON.stringify(r.paths));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not flag an asset id that is missing from the tree', () => {
    const dir = tmpTree({
      'src/thing.js': 'const x = 1;\n',
      'README.md': '# hello\n'
    });
    const r = detectRedundantAsset(CYCLE_0092_ASSET, { root: dir });
    assert.equal(r.redundant, false);
    assert.equal(r.reason, 'asset_not_found');
    assert.deepEqual(r.paths, []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports no_asset_id for an empty id', () => {
    const r = detectRedundantAsset('', { root: os.tmpdir() });
    assert.equal(r.redundant, false);
    assert.equal(r.reason, 'no_asset_id');
  });
});

describe('guard -- combined verdict', () => {
  it('returns ok for a healthy history and an unknown asset', () => {
    const dir = tmpTree({ 'a.js': 'var a = 1;\n' });
    const history = [];
    for (let i = 0; i < 6; i++) history.push(event('success', 0.3 + i * 0.1));
    const v = guard(history, 'sha256:does_not_exist_anywhere', { root: dir });
    assert.equal(v.verdict, 'ok');
    assert.equal(v.stalled, false);
    assert.equal(v.redundant, false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns redundant-asset when the matched asset is already in the tree', () => {
    const dir = tmpTree({ 'a.js': '// ' + CYCLE_0092_ASSET + '\n' });
    const history = [];
    for (let i = 0; i < 6; i++) history.push(event('success', 0.3 + i * 0.1));
    const v = guard(history, CYCLE_0092_ASSET, { root: dir });
    assert.equal(v.verdict, 'redundant-asset');
    assert.equal(v.redundant, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns stalled when the history sits in a stable success plateau', () => {
    const dir = tmpTree({ 'a.js': 'var a = 1;\n' });
    const history = [];
    for (let i = 0; i < 6; i++) history.push(event('success', 0.85));
    const v = guard(history, 'sha256:does_not_exist_anywhere', { root: dir });
    assert.equal(v.verdict, 'stalled');
    assert.equal(v.stalled, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('formats one clear line that starts with [StagnationGuard]', () => {
    const line = formatVerdict({ verdict: 'ok', reason: 'not_enough_cycles', asset_id: null, plateau: { window: 2, consecutiveStalled: 2, variance: 0 } });
    assert.ok(line.startsWith('[StagnationGuard]'), line);
    assert.ok(line.indexOf('verdict=ok') !== -1, line);
  });
});

// --- cycle #0110: the verdict is judged on the SUCCESSFUL TAIL ---------------
//
// Before the fix, detectPlateau() required EVERY cycle in the window to have
// succeeded, so ONE old failure vetoed the verdict forever. The real ledger
// (19 successes + 1 failure 9 cycles before the end) was reported as
// "ok / recent_failure" while the loop sat in a stable success plateau -- the
// recorded verdict then contradicted the "CRITICAL STAGNATION DIRECTIVE" the
// GEP prompt gave the Hand.
describe('detectPlateau -- the successful tail (cycle #0110)', () => {
  it('flags a plateau when an OLD failure sits outside the successful tail', () => {
    const history = [
      event('success', 0.91),
      event('success', 0.91),
      event('success', 0.91),
      event('failed', 0.16),
      event('success', 0.91),
      event('success', 0.92),
      event('success', 0.91),
      event('success', 0.91),
      event('success', 0.91),
      event('success', 0.91)
    ];
    const r = detectPlateau(history);
    assert.equal(r.stalled, true);
    assert.equal(r.reason, 'stable_success_plateau');
    assert.equal(r.consecutiveStalled, 6);
    assert.equal(r.tail, 6);
    assert.equal(r.failed, 1);
    assert.equal(r.varianceComputed, true);
    assert.ok(r.variance < 0.01, 'variance should be ~0, got ' + r.variance);
  });

  it('still reports recent_failure when a failure sits inside the last minCycles cycles', () => {
    const history = [];
    for (let i = 0; i < 6; i++) history.push(event('success', 0.91));
    history.push(event('failed', 0.2));
    history.push(event('success', 0.91));
    history.push(event('success', 0.91));
    const r = detectPlateau(history);
    assert.equal(r.stalled, false);
    assert.equal(r.reason, 'recent_failure');
    assert.equal(r.consecutiveStalled, 2);
  });

  it('measures the variance over the TAIL only (an old outlier must not count)', () => {
    const { varianceOf } = require('../src/gep/stagnationGuard');
    const history = [
      event('success', 0.2),  // old outlier, outside the tail
      event('failed', 0.15),  // old failure, outside the tail
      event('success', 0.91),
      event('success', 0.91),
      event('success', 0.91),
      event('success', 0.91),
      event('success', 0.91)
    ];
    const r = detectPlateau(history);
    assert.equal(r.stalled, true);
    assert.equal(r.reason, 'stable_success_plateau');
    assert.equal(r.tail, 5);
    assert.equal(r.failed, 1);
    assert.equal(r.varianceComputed, true);
    assert.ok(r.variance < 0.01, 'the old outlier must not inflate the tail variance, got ' + r.variance);
    // The whole-window variance WOULD be above the threshold -- measuring the
    // tail is exactly what makes the difference.
    const wholeWindow = varianceOf(history.map(function (e) { return e.outcome.score; }));
    assert.ok(wholeWindow >= 0.01, 'the whole-window variance should be inflated by the old outlier, got ' + wholeWindow);
  });

  it('never presents an uncomputed variance as 0.000000', () => {
    const history = [
      event('success', 0.9),
      event('success', 0.9),
      event('success', 0.9),
      event('failed', 0.2),
      event('success', 0.9)
    ];
    const r = detectPlateau(history);
    assert.equal(r.reason, 'recent_failure');
    assert.equal(r.varianceComputed, false);
    const line = formatVerdict({ verdict: 'ok', reason: r.reason, asset_id: null, plateau: r });
    assert.ok(line.startsWith('[StagnationGuard]'), line);
    assert.ok(line.indexOf('verdict=') !== -1, line);
    assert.ok(line.indexOf('variance=0.000000') === -1, line);
    assert.ok(line.indexOf('variance=n/a') !== -1, line);
  });

  it('reports the tail length and the failed-cycle count in the verdict line', () => {
    const line = formatVerdict({
      verdict: 'stalled',
      reason: 'stable_success_plateau',
      asset_id: null,
      plateau: { window: 20, consecutiveStalled: 9, tail: 9, failed: 1, variance: 0.000049, varianceComputed: true }
    });
    assert.ok(line.startsWith('[StagnationGuard]'), line);
    assert.ok(line.indexOf('verdict=stalled') !== -1, line);
    assert.ok(line.indexOf('tail=9') !== -1, line);
    assert.ok(line.indexOf('failed=1') !== -1, line);
    assert.ok(line.indexOf('variance=0.000049') !== -1, line);
  });
});

// --- cycle #0116: the plateau verdict must be REACHABLE ----------------------
//
// A successful cycle's outcome.score is clamped into [0.78, 0.95] by
// computeOutcomeScore() (src/gep/solidify.js). The largest variance any
// production history can have is (0.95 - 0.78)^2 / 4 = 0.007225 -- BELOW the
// 0.01 variance threshold. The "variance_above_threshold" branch could
// therefore never fire, and every history with enough consecutive successes
// was reported as stalled / stable_success_plateau. The verdict is now
// decided by the scale-free relative spread (max - min) / mean of the tail.
//
// NOTE: the scores below are the ONLY values a real cycle can produce
// (>= 0.78 for a success, <= 0.2 for a failure). The older test case in this
// file used 0.2 / 0.3 / 0.5, which no successful cycle can ever produce, so it
// passed without ever touching the production range.
describe('detectPlateau -- the verdict is reachable with production scores (cycle #0116)', () => {
  it('does not flag a production-reachable tail whose scores really differ', () => {
    const varied = [0.91, 0.91, 0.91, 0.91, 0.93, 0.93, 0.93, 0.93, 0.9167, 0.9167, 0.9167, 0.9167];
    const history = varied.map(function (s) { return event('success', s); });
    const r = detectPlateau(history);
    assert.equal(r.stalled, false);
    assert.equal(r.reason, 'variance_above_threshold');
    assert.equal(r.relativeSpreadComputed, true);
    assert.ok(r.relativeSpread > 0.01, 'relative spread should exceed 1%, got ' + r.relativeSpread);
    // The raw variance is still reported -- it just cannot decide the verdict.
    assert.equal(r.varianceComputed, true);
    assert.ok(r.variance < 0.01, 'the production variance stays below 0.01, got ' + r.variance);
    assert.ok(r.variance < 0.007225, 'the band caps the variance at 0.007225, got ' + r.variance);
  });

  it('flags a production-reachable identical tail as a plateau', () => {
    const history = [];
    for (let i = 0; i < 8; i++) history.push(event('success', 0.93));
    const r = detectPlateau(history);
    assert.equal(r.stalled, true);
    assert.equal(r.reason, 'stable_success_plateau');
    assert.equal(r.relativeSpread, 0);
    assert.equal(r.relativeSpreadComputed, true);
  });

  it('still flags a near-identical tail (spread far below 1 percent)', () => {
    const near = [0.9300, 0.9301, 0.9300, 0.9301, 0.9300, 0.9301];
    const history = near.map(function (s) { return event('success', s); });
    const r = detectPlateau(history);
    assert.equal(r.stalled, true);
    assert.equal(r.reason, 'stable_success_plateau');
    assert.ok(r.relativeSpread < 0.01, 'relative spread should be far below 1%, got ' + r.relativeSpread);
  });

  it('prints the relative spread next to the unchanged variance in the verdict line', () => {
    const history = [];
    for (let i = 0; i < 8; i++) history.push(event('success', 0.93));
    const r = detectPlateau(history);
    const line = formatVerdict({ verdict: 'stalled', reason: r.reason, asset_id: null, plateau: r });
    assert.ok(line.startsWith('[StagnationGuard]'), line);
    assert.ok(line.indexOf('variance=0.000000') !== -1, line);
    assert.ok(line.indexOf('spread=0.000000') !== -1, line);
  });

  it('prints spread=n/a when no spread was computed', () => {
    const line = formatVerdict({
      verdict: 'ok',
      reason: 'recent_failure',
      asset_id: null,
      plateau: { window: 5, consecutiveStalled: 2, tail: 2, failed: 1, variance: null, varianceComputed: false }
    });
    assert.ok(line.indexOf('variance=n/a') !== -1, line);
    assert.ok(line.indexOf('spread=n/a') !== -1, line);
  });
});
