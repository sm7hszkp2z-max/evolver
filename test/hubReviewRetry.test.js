// Cycle #0133 (Hub asset sha256:2c87c69543187898d698b93953787bccb68856d04faf0ab22666cad8e40299dd):
// the Hub review submission must take part in the shared retry + circuit
// breaker policy instead of using a raw fetch() with a single timeout.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { resetCircuitBreaker, getCircuitState } = require('../src/gep/retry');
const { submitHubReview } = require('../src/gep/hubReview');
const { getEvolutionDir } = require('../src/gep/paths');

const HOST = 'hub-review.example.test';
const HUB_URL = 'https://' + HOST;
const REVIEW_HISTORY_FILE = path.join(getEvolutionDir(), 'hub_review_history.json');

const CIRCUIT_THRESHOLD = Math.max(1, Number(process.env.HUB_CIRCUIT_THRESHOLD) || 3);
const noSleep = async () => {};

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: function () { return null; } },
    json: async function () { return payload || {}; },
  };
}

function netError(code) {
  const err = new Error('socket failure ' + code);
  err.code = code;
  return err;
}

// The review history is a real file in the evolution dir: remove the entry so
// the test never depends on a previous run having reviewed the same id.
function forgetReview(assetId) {
  try {
    if (!fs.existsSync(REVIEW_HISTORY_FILE)) return;
    const history = JSON.parse(fs.readFileSync(REVIEW_HISTORY_FILE, 'utf8'));
    if (history && history[assetId]) {
      delete history[assetId];
      fs.writeFileSync(REVIEW_HISTORY_FILE, JSON.stringify(history, null, 2) + '\n', 'utf8');
    }
  } catch (_) {}
}

describe('submitHubReview with the shared retry policy (cycle #0133)', function () {
  let previousHubUrl;

  beforeEach(function () {
    previousHubUrl = process.env.A2A_HUB_URL;
    process.env.A2A_HUB_URL = HUB_URL;
    resetCircuitBreaker();
  });

  afterEach(function () {
    if (previousHubUrl === undefined) delete process.env.A2A_HUB_URL;
    else process.env.A2A_HUB_URL = previousHubUrl;
    resetCircuitBreaker();
  });

  it('retries a 503 and submits the review on the next attempt', async function () {
    const assetId = 'test-hub-review-retry-' + Date.now();
    forgetReview(assetId);

    let calls = 0;
    const fetchImpl = async function () {
      calls += 1;
      if (calls === 1) return jsonResponse(503, { error: 'service_unavailable' });
      return jsonResponse(200, { ok: true });
    };

    const result = await submitHubReview({
      reusedAssetId: assetId,
      sourceType: 'reference',
      outcome: { status: 'success', score: 0.9 },
      fetchImpl: fetchImpl,
      retryOptions: { attempts: 3, sleep: noSleep, random: () => 0 },
    });

    assert.equal(result.submitted, true, 'the review must be submitted after the retry');
    assert.equal(result.asset_id, assetId);
    assert.equal(calls, 2, 'the 503 must be retried exactly once');
  });

  it('fails fast with circuit_open once the host breaker is open', async function () {
    const assetId = 'test-hub-review-circuit-' + Date.now();
    forgetReview(assetId);

    let calls = 0;
    const fetchImpl = async function () {
      calls += 1;
      throw netError('ECONNRESET');
    };

    const opts = {
      reusedAssetId: assetId,
      sourceType: 'reference',
      outcome: { status: 'success', score: 0.9 },
      fetchImpl: fetchImpl,
      retryOptions: {
        attempts: 1,
        sleep: noSleep,
        random: () => 0,
        circuitThreshold: CIRCUIT_THRESHOLD,
      },
    };

    for (let i = 0; i < CIRCUIT_THRESHOLD; i++) {
      const failed = await submitHubReview(opts);
      assert.equal(failed.submitted, false);
      assert.equal(failed.reason, 'fetch_error');
    }
    assert.equal(calls, CIRCUIT_THRESHOLD, 'every failure before the trip must reach the fetch');
    assert.equal(getCircuitState(HOST).state, 'open');

    const started = process.hrtime.bigint();
    const fastFail = await submitHubReview(opts);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

    assert.equal(fastFail.submitted, false);
    assert.equal(fastFail.reason, 'circuit_open');
    assert.equal(calls, CIRCUIT_THRESHOLD, 'the underlying fetch must NOT be called again');
    assert.ok(elapsedMs < 50, 'the fast fail must not wait for a timeout, took ' + elapsedMs + 'ms');
  });

  it('keeps the 4xx rejection behaviour and never throws', async function () {
    const assetId = 'test-hub-review-4xx-' + Date.now();
    forgetReview(assetId);

    const fetchImpl = async function () {
      return jsonResponse(422, { error: 'invalid_rating' });
    };

    const result = await submitHubReview({
      reusedAssetId: assetId,
      sourceType: 'reference',
      outcome: { status: 'success', score: 0.9 },
      fetchImpl: fetchImpl,
      retryOptions: { attempts: 1, sleep: noSleep, random: () => 0 },
    });

    assert.equal(result.submitted, false);
    assert.equal(result.reason, 'invalid_rating');
    assert.equal(result.error, undefined, 'a rejection is not an error');
  });

  it('reports the exhausted 5xx as a non-fatal failure instead of throwing', async function () {
    const assetId = 'test-hub-review-5xx-' + Date.now();
    forgetReview(assetId);

    let calls = 0;
    const fetchImpl = async function () {
      calls += 1;
      return jsonResponse(503, {});
    };

    const result = await submitHubReview({
      reusedAssetId: assetId,
      sourceType: 'reference',
      outcome: { status: 'success', score: 0.9 },
      fetchImpl: fetchImpl,
      retryOptions: { attempts: 2, sleep: noSleep, random: () => 0 },
    });

    assert.equal(result.submitted, false);
    assert.equal(result.reason, 'http_503');
    assert.equal(calls, 2, 'the 5xx must be retried before it is given up');
  });
});
