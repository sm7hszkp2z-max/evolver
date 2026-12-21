'use strict';
// Publish retry tests (EvoMap GEP cycle #0135).
//
// The Hub publish transport was the last Hub A2A POST that still used a single
// raw fetch(): one transient 5xx / 429 / connection reset lost the publish
// outright, the per-host circuit breaker could not fail fast while the Hub was
// degraded (every publish burned the full timeout) and the hub_publish metric
// hardcoded retry_count: 0.
//
// These tests pin the NEW behaviour down (the publish contract itself is
// unchanged):
//   1. a transient 503 is retried and the publish succeeds on the next attempt
//   2. a 4xx answer is never retried and the Hub error code stays exposed
//   3. a permanently failing Hub keeps the attempt count bounded
//   4. our own timeout stays a resolved hub_transport_timeout (never a
//      rejection) and the metric row carries label / duration_ms / retry_count
//   5. the metric reports the REAL retry count instead of a hardcoded 0

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { httpTransportSend } = require('../src/gep/a2aProtocol');
// Cycle #0139: the metrics file is origin-aware. The publish fixture rows
// are written by the test runner, so they live in the TEST metrics file now.
const { metricsPathFor } = require('../src/gep/metrics');

function maxAttempts() {
  var n = Number(process.env.HUB_RETRY_ATTEMPTS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 3;
}

function startServer(handler) {
  var server = http.createServer(handler);
  return new Promise(function (resolve) {
    server.listen(0, '127.0.0.1', function () {
      resolve({ server: server, hubUrl: 'http://127.0.0.1:' + server.address().port });
    });
  });
}

function stopServer(server) {
  try { server.closeAllConnections(); } catch (e) {}
  return new Promise(function (resolve) { server.close(function () { resolve(); }); });
}

async function withMetricsDir(fn) {
  var oldDir = process.env.EVOLUTION_DIR;
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-publish-retry-'));
  process.env.EVOLUTION_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (oldDir === undefined) delete process.env.EVOLUTION_DIR;
    else process.env.EVOLUTION_DIR = oldDir;
  }
}

function lastPublishMetric(dir) {
  var file = metricsPathFor('test');
  if (file.indexOf(dir) !== 0) file = path.join(dir, 'task_metrics.test.jsonl');
  if (!fs.existsSync(file)) return null;
  var rows = fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(function (line) { return line.trim() !== ''; })
    .map(function (line) { return JSON.parse(line); });
  var publishRows = rows.filter(function (row) { return row.label === 'hub_publish'; });
  return publishRows.length ? publishRows[publishRows.length - 1] : null;
}

test('a transient 503 is retried and the publish succeeds on the next attempt', async () => {
  var requests = 0;
  var started = await startServer(function (req, res) {
    requests += 1;
    if (requests === 1) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'hub_temporarily_unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, payload: { accepted: true } }));
  });
  try {
    var result = await httpTransportSend({ message_type: 'publish', payload: {} }, { hubUrl: started.hubUrl });
    assert.strictEqual(result.ok, true, 'the retried publish must succeed: ' + JSON.stringify(result));
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.response.payload.accepted, true);
    assert.strictEqual(requests, 2, 'the 503 must be retried exactly once, requests=' + requests);
  } finally {
    await stopServer(started.server);
  }
});

test('a 4xx Hub answer is never retried and the Hub error code stays exposed', async () => {
  var requests = 0;
  var started = await startServer(function (req, res) {
    requests += 1;
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'capsule_blast_radius_files_must_be_positive' }));
  });
  try {
    var result = await httpTransportSend({ message_type: 'publish', payload: {} }, { hubUrl: started.hubUrl });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.status, 400);
    assert.ok(
      String(result.error).indexOf('capsule_blast_radius_files_must_be_positive') !== -1,
      'error must expose the Hub error code, got: ' + String(result.error),
    );
    assert.strictEqual(result.response.error, 'capsule_blast_radius_files_must_be_positive');
    assert.strictEqual(requests, 1, 'a 4xx must never be retried, requests=' + requests);
  } finally {
    await stopServer(started.server);
  }
});

test('a permanently failing Hub resolves ok:false and keeps the attempt count bounded', async () => {
  var requests = 0;
  var started = await startServer(function (req, res) {
    requests += 1;
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'hub_unavailable' }));
  });
  try {
    var result = await httpTransportSend({ message_type: 'publish', payload: {} }, { hubUrl: started.hubUrl });
    assert.ok(result && typeof result === 'object', 'the publish must resolve, never reject');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.status, 503);
    assert.ok(
      String(result.error).indexOf('hub_unavailable') !== -1,
      'the exhausted publish must still expose the Hub error code, got: ' + String(result.error),
    );
    assert.ok(requests >= 2, 'a transient 5xx must be retried at least once, requests=' + requests);
    assert.ok(requests <= maxAttempts(), 'the attempts must stay bounded, requests=' + requests);
  } finally {
    await stopServer(started.server);
  }
});

test('a publish timeout stays a resolved hub_transport_timeout and the metric row is complete', async () => {
  var started = await startServer(function () { /* never answers */ });
  try {
    await withMetricsDir(async function (dir) {
      var t0 = Date.now();
      var result = await httpTransportSend({ message_type: 'publish', payload: {} }, { hubUrl: started.hubUrl, timeoutMs: 80 });
      var elapsed = Date.now() - t0;
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, 'hub_transport_timeout');
      assert.ok(elapsed < 300, 'publish elapsed=' + elapsed);
      var metric = lastPublishMetric(dir);
      assert.ok(metric, 'a hub_publish metric row must be recorded');
      assert.strictEqual(metric.label, 'hub_publish');
      assert.ok(metric.duration_ms > 0, 'duration_ms must be positive, got: ' + metric.duration_ms);
      assert.ok(Object.prototype.hasOwnProperty.call(metric, 'retry_count'), 'retry_count must be present');
    });
  } finally {
    await stopServer(started.server);
  }
});

test('the hub_publish metric reports the real retry count instead of a hardcoded 0', async () => {
  var requests = 0;
  var started = await startServer(function (req, res) {
    requests += 1;
    if (requests === 1) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'hub_temporarily_unavailable' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    await withMetricsDir(async function (dir) {
      var result = await httpTransportSend({ message_type: 'publish', payload: {} }, { hubUrl: started.hubUrl });
      assert.strictEqual(result.ok, true);
      var metric = lastPublishMetric(dir);
      assert.ok(metric, 'a hub_publish metric row must be recorded');
      assert.ok(
        Number(metric.retry_count) >= 1,
        'the retried publish must report retry_count >= 1, got: ' + metric.retry_count,
      );
    });
  } finally {
    await stopServer(started.server);
  }
});
