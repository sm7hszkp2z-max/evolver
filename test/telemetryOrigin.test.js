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
const http = require('node:http');
const a2aProtocol = require('../src/gep/a2aProtocol');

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

// --- cycle #0148: a LOOPBACK publish is a simulation, never production ------
//
// The validation scripts publish to a LOCAL FAKE Hub on 127.0.0.1. Those rows
// used to land in the PRODUCTION telemetry file, so every validation run made
// the real Hub look broken ([HubTelemetry] count=200 ok=192 failed=8 while
// every real Hub call answered 200).
//
// The tests below force the production origin on purpose: only the LOOPBACK
// rule may keep the simulation row out of the production file.

function withTempEvolutionDirAsync(fn) {
  return new Promise(function (resolve, reject) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-telemetry-origin-'));
    const savedDir = process.env.EVOLUTION_DIR;
    const savedOrigin = process.env.EVOLVER_TELEMETRY_ORIGIN;
    process.env.EVOLUTION_DIR = dir;
    delete process.env.EVOLVER_TELEMETRY_ORIGIN;
    function restore() {
      if (savedDir === undefined) delete process.env.EVOLUTION_DIR;
      else process.env.EVOLUTION_DIR = savedDir;
      if (savedOrigin === undefined) delete process.env.EVOLVER_TELEMETRY_ORIGIN;
      else process.env.EVOLVER_TELEMETRY_ORIGIN = savedOrigin;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
    Promise.resolve()
      .then(function () { return fn(dir); })
      .then(function (v) { restore(); resolve(v); },
            function (e) { restore(); reject(e); });
  });
}

function startFakeHub(status, body) {
  return new Promise(function (resolve) {
    const server = http.createServer(function (req, res) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1', function () {
      resolve({ server: server, port: server.address().port });
    });
  });
}

function closeServer(server) {
  return new Promise(function (resolve) { server.close(function () { resolve(); }); });
}

test('isLoopbackUrl recognises the local fake Hub addresses only', function () {
  assert.strictEqual(metrics.isLoopbackUrl('http://127.0.0.1:8080'), true);
  assert.strictEqual(metrics.isLoopbackUrl('http://localhost:8080/a2a/publish'), true);
  assert.strictEqual(metrics.isLoopbackUrl('http://[::1]:8080'), true);
  assert.strictEqual(metrics.isLoopbackUrl('http://0.0.0.0:8080'), true);
  assert.strictEqual(metrics.isLoopbackUrl('http://127.1.2.3:8080'), true);
  assert.strictEqual(metrics.isLoopbackUrl('https://hub.evomap.dev'), false);
  assert.strictEqual(metrics.isLoopbackUrl(''), false);
  assert.strictEqual(metrics.isLoopbackUrl(null), false);
});

test('a publish to a loopback hub url never lands in the production file', async function () {
  await withTempEvolutionDirAsync(async function () {
    // Force the production origin on purpose: the LOOPBACK url alone must
    // keep the simulation row out of the production file.
    process.env.EVOLVER_TELEMETRY_ORIGIN = 'production';
    const fake = await startFakeHub(400, { error: 'capsule_blast_radius_files_must_be_positive' });
    try {
      await a2aProtocol.httpTransportSend(
        { message_type: 'publish', payload: { capsule: {} } },
        { hubUrl: 'http://127.0.0.1:' + fake.port }
      );
    } finally {
      await closeServer(fake.server);
    }

    const productionRows = readRows(metrics.metricsPathFor('production'));
    assert.strictEqual(
      productionRows.filter(function (r) { return r.label === 'hub_publish'; }).length,
      0,
      'a loopback publish must NOT append a row to the production file'
    );

    const testRows = readRows(metrics.metricsPathFor('test'))
      .filter(function (r) { return r.label === 'hub_publish'; });
    assert.strictEqual(testRows.length, 1, 'the simulation row must land in the test file');
    assert.strictEqual(testRows[0].origin, 'test', 'the simulation row must be stamped origin=test');
  });
});

test('a publish to a real hub url still lands in the production file', async function () {
  await withTempEvolutionDirAsync(async function () {
    process.env.EVOLVER_TELEMETRY_ORIGIN = 'production';
    const fakeResponse = {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: function () { return Promise.resolve(JSON.stringify({ ok: true, payload: { accepted: true } })); },
    };
    await a2aProtocol.httpTransportSend(
      { message_type: 'publish', payload: { capsule: {} } },
      {
        hubUrl: 'http://hub.example.invalid',
        fetchImpl: function () { return Promise.resolve(fakeResponse); },
      }
    );

    const productionRows = readRows(metrics.metricsPathFor('production'))
      .filter(function (r) { return r.label === 'hub_publish'; });
    assert.strictEqual(productionRows.length, 1, 'a real publish must still land in the production file');
    assert.strictEqual(productionRows[0].origin, 'production', 'a real publish stays a production row');
  });
});
