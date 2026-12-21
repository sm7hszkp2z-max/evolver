'use strict';
// Origin-aware Hub telemetry (EvoMap GEP cycle #0139).
//
// The Hub telemetry file used to mix production traffic with the unit-test
// fixtures: the test suite starts LOCAL FAKE Hub servers that deliberately
// fail, and every one of those rows landed in the same production file
// (task_metrics.jsonl). The Hub therefore looked ~35% broken
// (count=200 ok=130 failed=70) while every real Hub call was ok/status=200.
//
// These tests pin the NEW behaviour down:
//   1. a row recorded inside the test runner NEVER lands in the production
//      file, it lands in task_metrics.test.jsonl
//   2. summarizeTaskMetrics() counts the production rows only
//   3. summarizeTaskMetrics().test_rows reports the test rows (nothing hidden)
//   4. a row whose origin is forced to 'production' lands in the production
//      file and IS counted
//
// No network is touched.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The node test runner sets NODE_TEST_CONTEXT in the test process. The
// fallback keeps this file runnable on its own too.
if (!process.env.NODE_TEST_CONTEXT) process.env.NODE_TEST_CONTEXT = 'child-v8';

const metrics = require('../src/gep/metrics');

function readRows(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(function (line) { return line.trim() !== ''; })
    .map(function (line) { return JSON.parse(line); });
}

function withTempEvolutionDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-telemetry-origin-'));
  const savedDir = process.env.EVOLUTION_DIR;
  const savedOrigin = process.env.EVOLVER_TELEMETRY_ORIGIN;
  process.env.EVOLUTION_DIR = dir;
  delete process.env.EVOLVER_TELEMETRY_ORIGIN;
  try {
    fn(dir);
  } finally {
    if (savedDir === undefined) delete process.env.EVOLUTION_DIR;
    else process.env.EVOLUTION_DIR = savedDir;
    if (savedOrigin === undefined) delete process.env.EVOLVER_TELEMETRY_ORIGIN;
    else process.env.EVOLVER_TELEMETRY_ORIGIN = savedOrigin;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

test('the telemetry origin is detected from the environment', function () {
  const savedOrigin = process.env.EVOLVER_TELEMETRY_ORIGIN;
  try {
    delete process.env.EVOLVER_TELEMETRY_ORIGIN;
    assert.strictEqual(metrics.detectOrigin(), 'test',
      'NODE_TEST_CONTEXT must select the test origin');
    process.env.EVOLVER_TELEMETRY_ORIGIN = 'production';
    assert.strictEqual(metrics.detectOrigin(), 'production',
      'the origin must be forceable');
    process.env.EVOLVER_TELEMETRY_ORIGIN = 'test';
    assert.strictEqual(metrics.detectOrigin(), 'test');
  } finally {
    if (savedOrigin === undefined) delete process.env.EVOLVER_TELEMETRY_ORIGIN;
    else process.env.EVOLVER_TELEMETRY_ORIGIN = savedOrigin;
  }
});

test('a row recorded in the test runner never lands in the production file', function () {
  withTempEvolutionDir(function () {
    const written = metrics.recordTaskMetric({
      label: 'hub_review',
      duration_ms: 12,
      status: 200,
      retry_count: 0,
      ok: true,
      error: null,
    });
    assert.strictEqual(written, true, 'the row must be written');

    const productionFile = metrics.metricsPathFor('production');
    const testFile = metrics.metricsPathFor('test');
    assert.ok(fs.existsSync(testFile), 'the test metrics file must exist: ' + testFile);

    const testRows = readRows(testFile);
    assert.strictEqual(testRows.length, 1, 'the row must land in the test file');
    assert.strictEqual(testRows[0].label, 'hub_review');
    assert.strictEqual(testRows[0].origin, 'test', 'the row must be stamped as a test row');

    const productionRows = readRows(productionFile);
    assert.ok(!productionRows.some(function (r) { return r.label === 'hub_review'; }),
      'the row must NOT be in the production file');
  });
});

test('summarizeTaskMetrics counts the production rows only and reports the test rows', function () {
  withTempEvolutionDir(function () {
    metrics.recordTaskMetric({ label: 'hub_review', duration_ms: 12, status: 200, retry_count: 0, ok: true, error: null });
    metrics.recordTaskMetric({ label: 'hub_publish', duration_ms: 30, status: 503, retry_count: 2, ok: false, error: 'fixture failure' });
    metrics.recordTaskMetric({ label: 'hub_fetch', duration_ms: 5, status: 200, retry_count: 0, ok: true, error: null }, { origin: 'production' });

    const summary = metrics.summarizeTaskMetrics();
    assert.strictEqual(summary.count, 1, 'only the production row must be counted');
    assert.strictEqual(summary.ok, 1, 'the production row must be counted as ok');
    assert.strictEqual(summary.failed, 0, 'the fixture failure must not count as a production failure');
    assert.strictEqual(summary.test_rows, 2, 'the two fixture rows must be reported as test rows');
  });
});

test('a row forced to the production origin lands in the production file and is counted', function () {
  withTempEvolutionDir(function () {
    metrics.recordTaskMetric({ label: 'hub_claim', duration_ms: 7, status: 200, retry_count: 0, ok: true, error: null }, { origin: 'production' });

    const productionRows = readRows(metrics.metricsPathFor('production'));
    assert.strictEqual(productionRows.length, 1, 'the row must land in the production file');
    assert.strictEqual(productionRows[0].origin, 'production', 'the row must be stamped as production');
    assert.strictEqual(productionRows[0].label, 'hub_claim');

    const summary = metrics.summarizeTaskMetrics();
    assert.strictEqual(summary.count, 1, 'the production row must be counted');
    assert.strictEqual(summary.ok, 1);
    assert.strictEqual(summary.failed, 0);
  });
});
