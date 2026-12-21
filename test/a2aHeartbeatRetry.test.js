'use strict';
// Heartbeat retry tests (EvoMap GEP cycle #0136).
//
// The Hub heartbeat is the highest-frequency outbound Hub call in the process
// (default interval: 6 minutes) and it still used a single raw fetch(): one
// attempt, one timeout, no retry, no circuit breaker and no latency metric.
// A single transient network error / HTTP 5xx / 429 therefore dropped that
// heartbeat silently and the node looked dead to the Hub.
//
// These tests pin the NEW behaviour down (the heartbeat contract itself is
// unchanged):
//   1. a transient 503 is retried and the heartbeat succeeds on the next try
//   2. a network error is retried and the heartbeat succeeds on the next try
//   3. a 4xx answer is never retried and resolves ok:false
//   4. our own timeout is never retried and stays a resolved
//      hub_transport_timeout
//   5. the rate_limited body keeps the backoff and pushes the next heartbeat
//      further into the future
//   6. an unknown_node answer re-registers the node through sendHelloToHub()
//   7. the heartbeat latency (duration_ms / status / retry_count) is recorded
//
// Every case injects a fake fetch: no network is touched.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  sendHeartbeat,
  startHeartbeat,
  stopHeartbeat,
  getHeartbeatSchedule,
} = require('../src/gep/a2aProtocol');
const { resetCircuitBreaker } = require('../src/gep/retry');
// Cycle #0139: the metrics file is origin-aware. The heartbeat fixture rows
// are written by the test runner, so they live in the TEST metrics file now.
const { metricsPathFor } = require('../src/gep/metrics');

const ENV_KEYS = [
  'EVOLUTION_DIR',
  'EVOLVER_LOGS_DIR',
  'A2A_HUB_URL',
  'EVOMAP_HUB_URL',
  'HUB_RETRY_ATTEMPTS',
  'HUB_RETRY_BASE_MS',
  'HUB_RETRY_MAX_MS',
];

// Isolate the metrics file, the log touch and the retry/circuit policy so the
// test never writes into the real workspace and never inherits a tripped
// circuit breaker from a previous case.
function sandbox() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-heartbeat-retry-'));
  var saved = {};
  ENV_KEYS.forEach(function (key) { saved[key] = process.env[key]; });
  process.env.EVOLUTION_DIR = path.join(dir, 'evolution');
  process.env.EVOLVER_LOGS_DIR = path.join(dir, 'logs');
  process.env.A2A_HUB_URL = 'http://hub.test';
  delete process.env.EVOMAP_HUB_URL;
  process.env.HUB_RETRY_ATTEMPTS = '3';
  process.env.HUB_RETRY_BASE_MS = '1';
  process.env.HUB_RETRY_MAX_MS = '5';
  resetCircuitBreaker();
  return {
    dir: dir,
    metricsFile: metricsPathFor('test'),
    restore: function () {
      ENV_KEYS.forEach(function (key) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      });
      resetCircuitBreaker();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    },
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    headers: {
      get: function () { return null; },
    },
    json: async function () { return body; },
    text: async function () { return JSON.stringify(body); },
  };
}

// A fake fetch: the responder returns a response object or throws.
function fakeFetch(responder) {
  var calls = [];
  var impl = async function (url, init) {
    calls.push({ url: String(url), init: init });
    return await responder(calls.length, String(url), init);
  };
  impl.calls = calls;
  return impl;
}

// A fetch that never answers: it rejects with the abort reason of the signal,
// exactly like a real fetch() that hits its timeout.
function neverAnswers() {
  return function (_n, _url, init) {
    return new Promise(function (_resolve, reject) {
      var signal = init && init.signal;
      if (!signal) return;
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', function () { reject(signal.reason); });
    });
  };
}

function lastHeartbeatMetric(box) {
  if (!fs.existsSync(box.metricsFile)) return null;
  var rows = fs.readFileSync(box.metricsFile, 'utf8')
    .split('\n')
    .filter(function (line) { return line.trim() !== ''; })
    .map(function (line) { return JSON.parse(line); });
  var beats = rows.filter(function (row) { return row.label === 'hub_heartbeat'; });
  return beats.length ? beats[beats.length - 1] : null;
}

test('a transient 503 is retried and the heartbeat succeeds on the next attempt', async () => {
  var box = sandbox();
  try {
    var fetchImpl = fakeFetch(function (n) {
      return n === 1
        ? jsonResponse(503, { error: 'hub_temporarily_unavailable' })
        : jsonResponse(200, { status: 'ok' });
    });
    var result = await sendHeartbeat({ fetchImpl: fetchImpl });
    assert.strictEqual(result.ok, true, 'the retried heartbeat must succeed: ' + JSON.stringify(result));
    assert.strictEqual(fetchImpl.calls.length, 2, 'the 503 must be retried exactly once, calls=' + fetchImpl.calls.length);
    var metric = lastHeartbeatMetric(box);
    assert.ok(metric, 'a hub_heartbeat metric row must be recorded');
    assert.ok(Number(metric.retry_count) >= 1, 'the retry must be recorded, got: ' + metric.retry_count);
  } finally {
    box.restore();
  }
});

test('a network error is retried and the heartbeat succeeds on the next attempt', async () => {
  var box = sandbox();
  try {
    var fetchImpl = fakeFetch(function (n) {
      if (n === 1) throw new TypeError('fetch failed');
      return jsonResponse(200, { status: 'ok' });
    });
    var result = await sendHeartbeat({ fetchImpl: fetchImpl });
    assert.strictEqual(result.ok, true, 'the retried heartbeat must succeed: ' + JSON.stringify(result));
    assert.strictEqual(fetchImpl.calls.length, 2, 'the network error must be retried once, calls=' + fetchImpl.calls.length);
    var metric = lastHeartbeatMetric(box);
    assert.ok(metric, 'a hub_heartbeat metric row must be recorded');
    assert.ok(Number(metric.retry_count) >= 1, 'the retry must be recorded, got: ' + metric.retry_count);
  } finally {
    box.restore();
  }
});

test('a 4xx Hub answer is never retried and resolves ok:false', async () => {
  var box = sandbox();
  try {
    var fetchImpl = fakeFetch(function () {
      return jsonResponse(400, { error: 'bad_heartbeat_payload' });
    });
    var result = await sendHeartbeat({ fetchImpl: fetchImpl });
    assert.ok(result && typeof result === 'object', 'the heartbeat must resolve, never reject');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'bad_heartbeat_payload');
    assert.strictEqual(fetchImpl.calls.length, 1, 'a 4xx must never be retried, calls=' + fetchImpl.calls.length);
  } finally {
    box.restore();
  }
});

test('our own timeout is never retried and stays a resolved hub_transport_timeout', async () => {
  var box = sandbox();
  try {
    var fetchImpl = fakeFetch(neverAnswers());
    var t0 = Date.now();
    var result = await sendHeartbeat({ fetchImpl: fetchImpl, timeoutMs: 60 });
    var elapsed = Date.now() - t0;
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'hub_transport_timeout');
    assert.strictEqual(fetchImpl.calls.length, 1, 'our own timeout must not be retried, calls=' + fetchImpl.calls.length);
    assert.ok(elapsed < 500, 'the heartbeat must not burn the retry chain, elapsed=' + elapsed);
    var metric = lastHeartbeatMetric(box);
    assert.ok(metric, 'a hub_heartbeat metric row must be recorded');
    assert.strictEqual(Number(metric.retry_count), 0, 'a timeout must not report a retry');
  } finally {
    box.restore();
  }
});

test('the rate_limited body resolves ok:false and schedules the next heartbeat later', async () => {
  var box = sandbox();
  var originalFetch = global.fetch;
  global.fetch = async function () { return jsonResponse(200, { status: 'ok' }); };
  try {
    startHeartbeat(60000);
    await new Promise(function (resolve) { setTimeout(resolve, 60); });
    var before = getHeartbeatSchedule();
    assert.strictEqual(before.running, true, 'the heartbeat must be running');
    var fetchImpl = fakeFetch(function () {
      return jsonResponse(200, {
        status: 'rate_limited',
        retry_after_ms: 120000,
        policy: { window_ms: 60000 },
      });
    });
    var result = await sendHeartbeat({ fetchImpl: fetchImpl });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error, 'rate_limited');
    assert.ok(Number(result.retryMs) > 60000, 'the backoff must exceed the interval, got: ' + result.retryMs);
    var after = getHeartbeatSchedule();
    assert.ok(
      after.nextDelayMs > before.nextDelayMs,
      'the next heartbeat must be scheduled later: ' + before.nextDelayMs + ' -> ' + after.nextDelayMs,
    );
  } finally {
    stopHeartbeat();
    global.fetch = originalFetch;
    box.restore();
  }
});

test('an unknown_node answer re-registers the node through sendHelloToHub', async () => {
  var box = sandbox();
  var originalFetch = global.fetch;
  var helloCalls = [];
  global.fetch = async function (url) {
    helloCalls.push(String(url));
    return jsonResponse(200, { ok: true, payload: {} });
  };
  try {
    var fetchImpl = fakeFetch(function () {
      return jsonResponse(200, { status: 'unknown_node' });
    });
    var result = await sendHeartbeat({ fetchImpl: fetchImpl });
    assert.ok(
      helloCalls.some(function (url) { return /\/a2a\/hello$/.test(url); }),
      'the node must re-register through the hello endpoint, calls: ' + JSON.stringify(helloCalls),
    );
    assert.strictEqual(result.reregistered, true, 'the re-registration must be reported');
  } finally {
    global.fetch = originalFetch;
    box.restore();
  }
});

test('the heartbeat latency is recorded as duration_ms / status / retry_count', async () => {
  var box = sandbox();
  try {
    var fetchImpl = fakeFetch(function (n) {
      return n === 1
        ? jsonResponse(503, { error: 'hub_temporarily_unavailable' })
        : jsonResponse(200, { status: 'ok' });
    });
    var result = await sendHeartbeat({ fetchImpl: fetchImpl });
    assert.strictEqual(result.ok, true);
    var metric = lastHeartbeatMetric(box);
    assert.ok(metric, 'a hub_heartbeat metric row must be recorded');
    assert.strictEqual(metric.label, 'hub_heartbeat');
    assert.ok(metric.duration_ms > 0, 'duration_ms must be positive, got: ' + metric.duration_ms);
    assert.ok(Object.prototype.hasOwnProperty.call(metric, 'retry_count'), 'retry_count must be present');
    assert.ok(Object.prototype.hasOwnProperty.call(metric, 'status'), 'status must be present');
    assert.ok(Number(metric.retry_count) >= 1, 'the retry must be recorded, got: ' + metric.retry_count);
  } finally {
    box.restore();
  }
});
