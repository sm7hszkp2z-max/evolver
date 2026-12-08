const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  fetchWithRetry,
  retryWithBackoff,
  classifyError,
  isTransientError,
  parseRetryAfter,
  computeDelay,
  resetCircuitBreaker,
  getCircuitState,
  DEFAULT_ATTEMPTS,
} = require('../src/gep/retry');

const HOST = 'hub.example.test';
const HUB_URL = 'https://' + HOST + '/a2a/fetch';

function netError(code) {
  const err = new Error('socket failure ' + code);
  err.code = code;
  return err;
}

function httpError(status) {
  const err = new Error('HTTP ' + status);
  err.status = status;
  return err;
}

function okResponse(status) {
  return { ok: true, status: status || 200, json: async () => ({ ok: true }) };
}

const noSleep = async () => {};

describe('computeDelay (full jitter)', function () {
  it('keeps the delay inside [0, exp) and never above maxDelayMs', function () {
    const base = 100;
    const max = 2000;
    for (let attempt = 1; attempt <= 8; attempt++) {
      const exp = Math.min(max, base * Math.pow(2, attempt - 1));
      for (let i = 0; i < 40; i++) {
        const delay = computeDelay(attempt, base, max, null);
        assert.ok(delay >= 0, 'delay must be >= 0, got ' + delay);
        assert.ok(delay < exp, 'delay ' + delay + ' must be < exp ' + exp);
        assert.ok(delay <= max, 'delay must be <= maxDelayMs');
      }
    }
  });

  it('is deterministic with an injected random source', function () {
    assert.equal(computeDelay(1, 100, 2000, null, () => 0.5), 50);
    assert.equal(computeDelay(2, 100, 2000, null, () => 0.5), 100);
    assert.equal(computeDelay(3, 100, 2000, null, () => 0.5), 200);
    assert.equal(computeDelay(3, 100, 2000, null, () => 0), 0);
    assert.equal(computeDelay(3, 100, 2000, null, () => 0.999), 399);
  });

  it('keeps the Retry-After precedence and the maxDelayMs cap', function () {
    assert.equal(computeDelay(1, 100, 2000, 500), 500);
    assert.equal(computeDelay(1, 100, 2000, 99999), 2000);
    assert.equal(computeDelay(1, 100, 2000, 0), 0);
  });

  it('routes the jitter through retryWithBackoff', async function () {
    const delays = [];
    const err = netError('ECONNRESET');
    await assert.rejects(
      retryWithBackoff(
        async () => { throw err; },
        {
          attempts: 3,
          sleep: noSleep,
          random: () => 0.5,
          onRetry: (info) => delays.push(info.delayMs),
        }
      )
    );
    assert.deepEqual(delays, [50, 100]);
  });
});

describe('circuit breaker', function () {
  beforeEach(function () { resetCircuitBreaker(); });
  afterEach(function () { resetCircuitBreaker(); });

  it('opens after N consecutive transient failures and fails fast afterwards', async function () {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw netError('ECONNRESET');
    };
    const opts = { fetchImpl, attempts: 1, sleep: noSleep, random: () => 0 };

    for (let i = 0; i < 3; i++) {
      await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    }
    assert.equal(calls, 3, 'three transient failures must reach the fetch');
    assert.equal(getCircuitState(HOST).state, 'open');

    const started = process.hrtime.bigint();
    await assert.rejects(fetchWithRetry(HUB_URL, {}, opts), function (err) {
      assert.equal(err.code, 'circuit_open');
      assert.equal(err.transient, true);
      assert.equal(err.reason, 'circuit_open');
      return true;
    });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(calls, 3, 'the underlying fetch must NOT be called a 4th time');
    assert.ok(elapsedMs < 5, 'fast fail must be well under a millisecond, took ' + elapsedMs + 'ms');
  });

  it('reports the fast fail through the onComplete hook', async function () {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw netError('ECONNRESET');
    };
    const reports = [];
    const opts = {
      fetchImpl,
      attempts: 1,
      sleep: noSleep,
      random: () => 0,
      onComplete: (info) => reports.push(info),
    };
    for (let i = 0; i < 3; i++) {
      await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    }
    await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    assert.equal(calls, 3);
    const last = reports[reports.length - 1];
    assert.equal(last.ok, false);
    assert.match(last.error, /circuit_open/);
  });

  it('half-opens after the cooldown and closes again on a successful probe', async function () {
    let calls = 0;
    let healthy = false;
    const fetchImpl = async () => {
      calls += 1;
      if (!healthy) throw netError('ETIMEDOUT');
      return okResponse(200);
    };
    const opts = {
      fetchImpl,
      attempts: 1,
      sleep: noSleep,
      random: () => 0,
      circuitThreshold: 3,
      circuitCooldownMs: 20,
    };

    for (let i = 0; i < 3; i++) {
      await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    }
    assert.equal(calls, 3);
    await assert.rejects(fetchWithRetry(HUB_URL, {}, opts), (err) => err.code === 'circuit_open');
    assert.equal(calls, 3, 'still inside the cooldown -> no fetch');

    await new Promise((resolve) => setTimeout(resolve, 30));
    healthy = true;
    const res = await fetchWithRetry(HUB_URL, {}, opts);
    assert.equal(res.status, 200);
    assert.equal(calls, 4, 'exactly one probe call');
    const state = getCircuitState(HOST);
    assert.equal(state.state, 'closed');
    assert.equal(state.failures, 0);
  });

  it('re-opens when the half-open probe fails', async function () {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw netError('ECONNRESET');
    };
    const opts = {
      fetchImpl,
      attempts: 1,
      sleep: noSleep,
      random: () => 0,
      circuitThreshold: 3,
      circuitCooldownMs: 20,
    };
    for (let i = 0; i < 3; i++) {
      await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    assert.equal(calls, 4, 'the probe must reach the fetch');
    assert.equal(getCircuitState(HOST).state, 'open');
  });

  it('does NOT open the breaker for permanent errors', async function () {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw httpError(404);
    };
    const opts = { fetchImpl, attempts: 1, sleep: noSleep, random: () => 0 };
    for (let i = 0; i < 5; i++) {
      await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    }
    assert.equal(calls, 5);
    const state = getCircuitState(HOST);
    assert.equal(state.state, 'closed');
    assert.equal(state.failures, 0);
  });

  it('resets the consecutive failure counter after a success', async function () {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 3) return okResponse(200);
      throw netError('ECONNRESET');
    };
    const opts = { fetchImpl, attempts: 1, sleep: noSleep, random: () => 0 };
    await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    await fetchWithRetry(HUB_URL, {}, opts); // success -> counter reset
    assert.equal(getCircuitState(HOST).failures, 0);
    await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    await assert.rejects(fetchWithRetry(HUB_URL, {}, opts));
    assert.equal(getCircuitState(HOST).state, 'closed', 'two failures after the reset must not trip it');
  });

  it('keys the breaker by host, not by the full URL', async function () {
    const fetchImpl = async () => { throw netError('ECONNRESET'); };
    const opts = { fetchImpl, attempts: 1, sleep: noSleep, random: () => 0 };
    for (let i = 0; i < 3; i++) {
      await assert.rejects(fetchWithRetry(HUB_URL + '?x=1', {}, opts));
    }
    assert.equal(getCircuitState(HOST).state, 'open');
    await assert.rejects(
      fetchWithRetry(HUB_URL + '?x=2', {}, opts),
      (err) => err.code === 'circuit_open'
    );
    assert.equal(getCircuitState(HOST).state, 'open');
  });
});

describe('public API', function () {
  it('keeps the pre-existing exports', function () {
    assert.equal(typeof fetchWithRetry, 'function');
    assert.equal(typeof retryWithBackoff, 'function');
    assert.equal(typeof classifyError, 'function');
    assert.equal(typeof isTransientError, 'function');
    assert.equal(typeof parseRetryAfter, 'function');
    assert.equal(DEFAULT_ATTEMPTS, 3);
  });

  it('classifies errors exactly as before', function () {
    assert.equal(isTransientError(netError('ECONNRESET')), true);
    assert.equal(isTransientError(netError('ETIMEDOUT')), true);
    assert.equal(isTransientError(httpError(503)), true);
    assert.equal(isTransientError(httpError(429)), true);
    assert.equal(isTransientError(httpError(404)), false);
    assert.equal(classifyError(httpError(500)).transient, true);
    assert.equal(classifyError(httpError(404)).reason, 'http_404');
  });

  it('parses Retry-After as before', function () {
    assert.equal(parseRetryAfter('2'), 2000);
    assert.equal(parseRetryAfter(120), 120);
    assert.equal(parseRetryAfter(null), null);
    assert.equal(parseRetryAfter('not-a-date'), null);
  });
});
