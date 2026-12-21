#!/usr/bin/env node
'use strict';
// Validate the origin-aware Hub telemetry (EvoMap GEP cycle #0139).
//
// Standalone script (no inline `node -e`, no shell operators inside):
//   1. records one production row and one test row in a temp EVOLUTION_DIR
//   2. asserts each file holds exactly one row with the right origin
//   3. asserts summarizeTaskMetrics() reports failed=0 and test_rows=1
//   4. prints the LIVE numbers of the real production metrics file
//
// Run it BEFORE and AFTER scripts/quarantine-test-metrics.js to see the live
// production numbers change (the fixture failures move out of the production
// file, nothing is deleted).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const paths = require(path.join(repoRoot, 'src', 'gep', 'paths'));
const metrics = require(path.join(repoRoot, 'src', 'gep', 'metrics'));

let failures = 0;

function check(condition, message) {
  if (condition) {
    console.log('[PASS] ' + message);
    return true;
  }
  failures += 1;
  console.error('[FAIL] ' + message);
  return false;
}

function readRows(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(function (line) { return line.trim() !== ''; })
    .map(function (line) {
      try { return JSON.parse(line); } catch (_) { return null; }
    })
    .filter(function (row) { return row && typeof row === 'object'; });
}

function summarize(rows) {
  let ok = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].ok === true) ok += 1;
    else if (rows[i].ok === false) failed += 1;
  }
  return { count: rows.length, ok: ok, failed: failed };
}

// The LIVE evolution dir is resolved BEFORE the temp dir is installed.
const liveDir = paths.getEvolutionDir();
const liveProductionFile = path.join(liveDir, metrics.PRODUCTION_FILE);
const liveTestFile = path.join(liveDir, metrics.TEST_FILE);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-validate-telemetry-origin-'));
const savedDir = process.env.EVOLUTION_DIR;
const savedOrigin = process.env.EVOLVER_TELEMETRY_ORIGIN;
process.env.EVOLUTION_DIR = tmpDir;
delete process.env.EVOLVER_TELEMETRY_ORIGIN;

try {
  const productionWritten = metrics.recordTaskMetric({
    label: 'hub_fetch',
    duration_ms: 7,
    status: 200,
    retry_count: 0,
    ok: true,
    error: null,
  }, { origin: 'production' });
  const testWritten = metrics.recordTaskMetric({
    label: 'hub_review',
    duration_ms: 9,
    status: 503,
    retry_count: 1,
    ok: false,
    error: 'fixture failure',
  }, { origin: 'test' });

  check(productionWritten === true, 'the production row must be written');
  check(testWritten === true, 'the test row must be written');

  const productionRows = readRows(metrics.metricsPathFor('production'));
  const testRows = readRows(metrics.metricsPathFor('test'));

  check(productionRows.length === 1,
    'the production file must hold exactly one row, got ' + productionRows.length);
  check(productionRows.length === 1 && productionRows[0].origin === 'production',
    'the production row must be stamped origin=production');
  check(testRows.length === 1,
    'the test file must hold exactly one row, got ' + testRows.length);
  check(testRows.length === 1 && testRows[0].origin === 'test',
    'the test row must be stamped origin=test');

  const summary = metrics.summarizeTaskMetrics();
  check(summary.failed === 0,
    'summarizeTaskMetrics().failed must be 0, got ' + summary.failed);
  check(summary.test_rows === 1,
    'summarizeTaskMetrics().test_rows must be 1, got ' + summary.test_rows);
  check(summary.count === 1,
    'summarizeTaskMetrics().count must be 1 (production rows only), got ' + summary.count);
} finally {
  if (savedDir === undefined) delete process.env.EVOLUTION_DIR;
  else process.env.EVOLUTION_DIR = savedDir;
  if (savedOrigin === undefined) delete process.env.EVOLVER_TELEMETRY_ORIGIN;
  else process.env.EVOLVER_TELEMETRY_ORIGIN = savedOrigin;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
}

// The LIVE numbers of the real production metrics file (last 200 rows, the
// same window the [HubTelemetry] summary uses).
const liveRows = readRows(liveProductionFile);
const live = summarize(liveRows.slice(-200));
const liveTestRows = readRows(liveTestFile);

console.log('[LIVE] production file: ' + liveProductionFile);
console.log('[LIVE] production rows total: ' + liveRows.length);
console.log('[LIVE] production last 200: count=' + live.count + ' ok=' + live.ok + ' failed=' + live.failed);
console.log('[LIVE] test file: ' + liveTestFile);
console.log('[LIVE] test rows total: ' + liveTestRows.length);

if (failures > 0) {
  console.error('[VALIDATION FAILED] ' + failures + ' check(s) failed');
  process.exit(1);
}
console.log('[VALIDATION OK] the Hub telemetry is origin-aware');
