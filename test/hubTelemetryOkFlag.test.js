'use strict';
// ---------------------------------------------------------------------------
// Hub telemetry ok flag + bounded metrics read (EvoMap GEP cycle #0143).
//
// DEFECT 1: fetchWithRetry() reported ok:true for EVERY response that did
// not throw. Only 429 and 5xx are turned into an httpError (and retried), so
// a 404/422 answer fell through the success branch and was reported as a
// SUCCESS. The live production metrics file carried 18 error rows
// (11x404 hub_complete, 7x422 hub_review) and every one of them was flagged
// ok:true, so the [HubTelemetry] line printed failed=0 and hid them all.
// The ok flag now follows the HTTP status, exactly like
// a2aProtocol.httpTransportSend (cycle #0101).
//
// DEFECT 2: metrics.readRowsFrom(file, max) accepted a max argument and
// never used it: it read the WHOLE file and parsed EVERY row, and
// readTaskMetrics() sliced the last N rows afterwards. The metrics file is
// append-only and never rotated, so the cost grew with the file forever.
// The read is now bounded to a byte window at the END of the file.
//
// No network is touched.
// ---------------------------------------------------------------------------

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.env.NODE_TEST_CONTEXT) process.env.NODE_TEST_CONTEXT = 'child-v8';

const retry = require('../src/gep/retry');
const metrics = require('../src/gep/metrics');

// A fake response with the shape the retry layer uses.
function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    statusText: 'FAKE ' + status,
    headers: { get: function () { return null; } },
    text: function () { return Promise.resolve(body || ''); },
    json: function () { return Promise.resolve(body ? JSON.parse(body) : null); },
  };
}

// Call fetchWithRetry against a fake transport, collecting the telemetry.
async function callWithFake(url, status, body, opts) {
  const extra = opts || {};
  const seen = [];
  let calls = 0;
  let thrown = null;
  let response = null;
  const options = {
    fetchImpl: function () { calls += 1; return Promise.resolve(fakeResponse(status, body)); },
    onComplete: function (info) { seen.push(info); },
    onRetry: function () {},
    sleep: function () { return Promise.resolve(); },
    random: function () { return 0; },
    attempts: 3,
  };
  Object.keys(extra).forEach(function (k) { options[k] = extra[k]; });
  try {
    response = await retry.fetchWithRetry(url, {}, options);
  } catch (err) {
    thrown = err;
  }
  return { seen: seen, calls: calls, thrown: thrown, response: response };
}

function withTempEvolutionDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-hub-telemetry-ok-'));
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

function fixtureRows(count, origin) {
  const rows = [];
  const base = Date.UTC(2026, 0, 1);
  for (let i = 0; i < count; i++) {
    rows.push({
      at: new Date(base + i * 1000).toISOString(),
      label: 'hub_review',
      duration_ms: i,
      status: 200,
      retry_count: 0,
      ok: true,
      error: null,
      origin: origin || 'production',
      n: i,
    });
  }
  return rows;
}

function writeRowsFile(file, rows, trailing) {
  const lines = rows.map(function (r) { return JSON.stringify(r); });
  let text = lines.join('\n') + '\n';
  if (trailing) text += trailing;
  fs.writeFileSync(file, text);
}

// ---------------------------------------------------------------------------
// Defect 1: the telemetry ok flag
// ---------------------------------------------------------------------------

test('a 404 response is reported to the onComplete hook as ok:false', async function () {
  const r = await callWithFake('https://hub-404.example/x', 404, '{"error":"not found"}');
  assert.strictEqual(r.seen.length, 1, 'the telemetry hook must fire exactly once');
  assert.strictEqual(r.seen[0].ok, false, 'a 404 must NOT be reported as ok');
  assert.strictEqual(r.seen[0].status, 404, 'the status must be reported unchanged');
  assert.strictEqual(r.response.status, 404, 'the response itself is returned unchanged');
});

test('a 422 response is reported to the onComplete hook as ok:false', async function () {
  const r = await callWithFake('https://hub-422.example/x', 422, '{"error":"invalid"}');
  assert.strictEqual(r.seen.length, 1);
  assert.strictEqual(r.seen[0].ok, false, 'a 422 must NOT be reported as ok');
  assert.strictEqual(r.seen[0].status, 422, 'the status must be reported unchanged');
});

test('a 200 response is still reported as ok:true', async function () {
  const r = await callWithFake('https://hub-200.example/x', 200, '{"ok":true}');
  assert.strictEqual(r.seen.length, 1);
  assert.strictEqual(r.seen[0].ok, true, 'a 200 must still be reported as ok');
  assert.strictEqual(r.seen[0].status, 200);
  assert.strictEqual(r.seen[0].retryCount, 0);
});

test('a response without a status is still reported as ok:true', async function () {
  const seen = [];
  await retry.fetchWithRetry('https://hub-nostatus.example/x', {}, {
    fetchImpl: function () { return Promise.resolve({ text: function () { return Promise.resolve(''); } }); },
    onComplete: function (info) { seen.push(info); },
    sleep: function () { return Promise.resolve(); },
    random: function () { return 0; },
  });
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].ok, true, 'a response without a status stays ok');
  assert.strictEqual(seen[0].status, null);
});

test('a permanent 4xx is NOT retried and does NOT trip the circuit breaker', async function () {
  const url = 'https://hub-4xx.example/x';
  retry.resetCircuitBreaker();
  let totalCalls = 0;
  for (let i = 0; i < 3; i++) {
    const r = await callWithFake(url, 404, '{"error":"nope"}', { circuitThreshold: 1 });
    assert.strictEqual(r.calls, 1, 'a 4xx must not be retried (attempt stays 1)');
    assert.strictEqual(r.seen[0].ok, false);
    totalCalls += r.calls;
  }
  const state = retry.getCircuitState('hub-4xx.example');
  assert.ok(state, 'the breaker state must exist');
  assert.strictEqual(state.state, 'closed', 'a 4xx must not open the breaker');
  assert.strictEqual(state.failures, 0, 'a 4xx must not count as a breaker failure');
  assert.strictEqual(totalCalls, 3, 'every 4xx call must reach the transport');
  retry.resetCircuitBreaker();
});

test('a 5xx is still retried and still throws httpError (the retry policy is unchanged)', async function () {
  const url = 'https://hub-5xx.example/x';
  retry.resetCircuitBreaker();
  const r = await callWithFake(url, 500, '{"error":"boom"}');
  assert.strictEqual(r.calls, 3, 'a 5xx must still be retried up to the attempt limit');
  assert.ok(r.thrown, 'a 5xx must still throw');
  assert.strictEqual(r.thrown.status, 500, 'the thrown error must carry the status');
  assert.strictEqual(r.seen.length, 1, 'the telemetry hook fires once');
  assert.strictEqual(r.seen[0].ok, false, 'a 5xx must be reported as a failure');
  assert.strictEqual(r.seen[0].status, 500);
  assert.strictEqual(r.seen[0].retryCount, 2);
  retry.resetCircuitBreaker();
});

test('a 429 is still retried (the retry policy is unchanged)', async function () {
  const url = 'https://hub-429.example/x';
  retry.resetCircuitBreaker();
  const r = await callWithFake(url, 429, '{"error":"slow down"}');
  assert.strictEqual(r.calls, 3, 'a 429 must still be retried');
  assert.strictEqual(r.thrown.status, 429);
  assert.strictEqual(r.seen[0].ok, false);
  assert.strictEqual(r.seen[0].status, 429);
  retry.resetCircuitBreaker();
});

// ---------------------------------------------------------------------------
// Defect 2: the metrics read honours its limit
// ---------------------------------------------------------------------------

test('readTaskMetrics honours the limit: 1000 rows, limit 200 -> the last 200 rows oldest-first', function () {
  withTempEvolutionDir(function () {
    const file = metrics.metricsPathFor('production');
    writeRowsFile(file, fixtureRows(1000, 'production'));
    const rows = metrics.readTaskMetrics(200, { origin: 'production' });
    assert.strictEqual(rows.length, 200, 'exactly the last 200 rows must be returned');
    assert.strictEqual(rows[0].n, 800, 'the first row must be row #800 (the 800th of the last 200)');
    assert.strictEqual(rows[199].n, 999, 'the last row must be row #999');
    for (let i = 1; i < rows.length; i++) {
      assert.ok(rows[i].at > rows[i - 1].at, 'the rows must be oldest-first');
    }
  });
});

test('readRowsFrom honours the limit too', function () {
  withTempEvolutionDir(function () {
    const file = metrics.metricsPathFor('production');
    writeRowsFile(file, fixtureRows(1000, 'production'));
    const rows = metrics.readRowsFrom(file, 200);
    assert.strictEqual(rows.length, 200);
    assert.strictEqual(rows[0].n, 800);
    assert.strictEqual(rows[199].n, 999);
  });
});

test('the bytes read depend on the limit, NOT on the file size', function () {
  withTempEvolutionDir(function () {
    const file = metrics.metricsPathFor('production');
    writeRowsFile(file, fixtureRows(1000, 'production'));
    const smallFile = metrics.readRowsFromWithStats(file, 200);
    const sizeSmall = fs.statSync(file).size;
    assert.strictEqual(smallFile.rows.length, 200);
    assert.ok(smallFile.bytesRead < sizeSmall,
      'the read must not cover the whole file: ' + smallFile.bytesRead + ' < ' + sizeSmall);
    assert.ok(smallFile.rowsParsed < 1000,
      'the whole file must not be parsed: ' + smallFile.rowsParsed + ' rows');
  });
  withTempEvolutionDir(function () {
    const file = metrics.metricsPathFor('production');
    writeRowsFile(file, fixtureRows(5000, 'production'));
    const bigFile = metrics.readRowsFromWithStats(file, 200);
    const sizeBig = fs.statSync(file).size;
    assert.strictEqual(bigFile.rows.length, 200);
    assert.ok(bigFile.bytesRead < sizeBig,
      'the read must not cover the whole file: ' + bigFile.bytesRead + ' < ' + sizeBig);
    assert.ok(bigFile.rowsParsed < 5000,
      'the whole file must not be parsed: ' + bigFile.rowsParsed + ' rows');
  });
});

test('the same limit reads the same number of bytes on a small and on a huge file', function () {
  let smallBytes = 0;
  let bigBytes = 0;
  withTempEvolutionDir(function () {
    const file = metrics.metricsPathFor('production');
    writeRowsFile(file, fixtureRows(1000, 'production'));
    smallBytes = metrics.readRowsFromWithStats(file, 200).bytesRead;
  });
  withTempEvolutionDir(function () {
    const file = metrics.metricsPathFor('production');
    writeRowsFile(file, fixtureRows(5000, 'production'));
    bigBytes = metrics.readRowsFromWithStats(file, 200).bytesRead;
  });
  assert.strictEqual(bigBytes, smallBytes,
    'the work must be proportional to the limit, not to the file size: '
      + smallBytes + ' vs ' + bigBytes);
});

test('a half-written last line is skipped and never fatal', function () {
  withTempEvolutionDir(function () {
    const file = metrics.metricsPathFor('production');
    writeRowsFile(file, fixtureRows(300, 'production'), '{"at":"2026-01-01T00:00:00.000Z","n":30');
    const rows = metrics.readTaskMetrics(200, { origin: 'production' });
    assert.strictEqual(rows.length, 200, 'the malformed line must be skipped, not fatal');
    assert.strictEqual(rows[199].n, 299);
  });
});

test('origin all still merges both files and returns the global last N rows', function () {
  withTempEvolutionDir(function () {
    const base = Date.UTC(2026, 0, 1);
    const production = [];
    const testRows = [];
    for (let i = 0; i < 300; i++) {
      production.push({
        at: new Date(base + i * 2000).toISOString(),
        label: 'hub_review', duration_ms: i, status: 200, retry_count: 0,
        ok: true, error: null, origin: 'production', n: i,
      });
      testRows.push({
        at: new Date(base + i * 2000 + 1000).toISOString(),
        label: 'hub_review', duration_ms: i, status: 200, retry_count: 0,
        ok: true, error: null, origin: 'test', n: i,
      });
    }
    writeRowsFile(metrics.metricsPathFor('production'), production);
    writeRowsFile(metrics.metricsPathFor('test'), testRows);

    const rows = metrics.readTaskMetrics(200);
    assert.strictEqual(rows.length, 200, 'the merged result must still be exactly the last 200 rows');
    const all = production.concat(testRows).sort(function (a, b) {
      return a.at < b.at ? -1 : (a.at > b.at ? 1 : 0);
    });
    const expected = all.slice(-200);
    for (let i = 0; i < expected.length; i++) {
      assert.strictEqual(rows[i].at, expected[i].at, 'row ' + i + ' must match the global order');
    }
    const origins = {};
    rows.forEach(function (r) { origins[r.origin] = true; });
    assert.ok(origins.production && origins.test, 'the merge must contain both files');
  });
});
