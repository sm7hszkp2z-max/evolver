// Cycle #0137 (Hub asset sha256:edc9c47fcaa0bb442b16c93c0c789e276b28d351cd1aba09388b1fde57821c0a,
// strategy step 3: "instrument latency + alerts"):
//   - the Hub review submission had no taskMetricRecorder hook -> invisible
//   - an open circuit failed fast with no distinct status and no log line
//   - the recorded counters were never printed anywhere
//
// NOTE: the node test runner in this environment runs every file in ONE
// process, so this file must never mutate shared module state (no patching of
// the retry module): it only uses the public seams (fetchImpl / retryOptions).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-hub-telemetry-'));
const TMP_EVOLUTION_DIR = path.join(TMP_ROOT, 'evolution');
const previousEvolutionDir = process.env.EVOLUTION_DIR;
const previousHubUrl = process.env.A2A_HUB_URL;

// Point the modules that resolve their paths at load time at the temp dir,
// then restore the env immediately so the rest of the suite is unaffected.
process.env.EVOLUTION_DIR = TMP_EVOLUTION_DIR;
process.env.A2A_HUB_URL = 'https://hub-telemetry.example.test';
const { submitHubReview } = require('../src/gep/hubReview');
const { readTaskMetrics } = require('../src/gep/metrics');
const { fetchWithRetry, resetCircuitBreaker, getCircuitState } = require('../src/gep/retry');
if (previousEvolutionDir === undefined) delete process.env.EVOLUTION_DIR;
else process.env.EVOLUTION_DIR = previousEvolutionDir;
if (previousHubUrl === undefined) delete process.env.A2A_HUB_URL;
else process.env.A2A_HUB_URL = previousHubUrl;

function joinArgs(args) {
  return Array.prototype.slice.call(args).join(' ');
}

// The review history is a real file: remove the test entry again so the next
// run (and the rest of the suite) never sees a stale "already reviewed".
function forgetReview(assetId) {
  const candidates = [
    path.join(TMP_EVOLUTION_DIR, 'hub_review_history.json'),
    path.join(require('../src/gep/paths').getEvolutionDir(), 'hub_review_history.json'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const history = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (history && history[assetId]) {
        delete history[assetId];
        fs.writeFileSync(file, JSON.stringify(history, null, 2) + '\n', 'utf8');
      }
    } catch (_) {}
  }
}

describe('Hub call telemetry + circuit alerting (cycle #0137)', function () {
  before(function () {
    process.env.EVOLUTION_DIR = TMP_EVOLUTION_DIR;
    process.env.A2A_HUB_URL = 'https://hub-telemetry.example.test';
  });

  after(function () {
    if (previousEvolutionDir === undefined) delete process.env.EVOLUTION_DIR;
    else process.env.EVOLUTION_DIR = previousEvolutionDir;
    if (previousHubUrl === undefined) delete process.env.A2A_HUB_URL;
    else process.env.A2A_HUB_URL = previousHubUrl;
    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  });

  it('gives the Hub review call an onComplete hook that writes a metric row', async function () {
    const assetId = 'test-hub-telemetry-review-' + Date.now();
    const seen = [];

    const result = await submitHubReview({
      reusedAssetId: assetId,
      sourceType: 'reference',
      outcome: { status: 'success', score: 0.9 },
      fetchImpl: async function () {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: { get: function () { return null; } },
          json: async function () { return { ok: true }; },
        };
      },
      retryOptions: {
        attempts: 1,
        sleep: async function () {},
        random: function () { return 0; },
        onComplete: function (info) { seen.push(info); },
      },
    });

    assert.equal(result.submitted, true, 'the review must be submitted');
    assert.equal(seen.length, 1, 'fetchWithRetry must report the completion through the onComplete hook');
    assert.equal(seen[0].label, 'hub_review');
    assert.equal(seen[0].ok, true);
    assert.equal(seen[0].status, 200);

    // The hook is the telemetry writer: a hub_review row must land in the file.
    const rows = readTaskMetrics();
    const row = rows.find(function (r) { return r.label === 'hub_review'; });
    assert.ok(row, 'a hub_review metric row must be recorded');
    assert.equal(row.ok, true);
    assert.equal(row.status, 200);
    assert.equal(row.retry_count, 0);
    assert.ok(Number.isFinite(row.duration_ms), 'the row must carry a duration');

    forgetReview(assetId);
  });

  it('reports a distinct circuit_open status and alerts once per open window', async function () {
    resetCircuitBreaker();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = function () { warnings.push(joinArgs(arguments)); };

    const host = 'hub-telemetry-circuit.example.test';
    const url = 'https://' + host + '/a2a/tasks';
    const infos = [];
    const baseOpts = {
      attempts: 1,
      sleep: async function () {},
      random: function () { return 0; },
      circuitThreshold: 3,
      onComplete: function (info) { infos.push(info); },
    };
    const netFail = async function () {
      const err = new Error('socket failure');
      err.code = 'ECONNRESET';
      throw err;
    };
    const mustNotBeCalled = async function () {
      throw new Error('the underlying fetch must not be called');
    };

    try {
      // Trip the breaker with three transient failures.
      for (let i = 0; i < 3; i++) {
        await assert.rejects(
          fetchWithRetry(url, { method: 'GET' }, Object.assign({}, baseOpts, { fetchImpl: netFail })),
          /socket failure/
        );
      }
      assert.equal(getCircuitState(host).state, 'open', 'the breaker must be open');

      // The next call must fail fast: distinct status + exactly one alert line.
      await assert.rejects(
        fetchWithRetry(url, { method: 'GET' }, Object.assign({}, baseOpts, { fetchImpl: mustNotBeCalled })),
        function (err) {
          assert.equal(err.code, 'circuit_open', 'the error code must stay circuit_open');
          assert.ok(/^circuit_open: /.test(err.message), 'the message shape must stay: ' + err.message);
          return true;
        }
      );

      const last = infos[infos.length - 1];
      assert.equal(last.status, 'circuit_open', 'the telemetry must carry the distinct status');
      assert.equal(last.ok, false);

      const alerts = warnings.filter(function (w) { return /\[Circuit\] fast-fail for /.test(w); });
      assert.equal(alerts.length, 1, 'exactly one alert line per open window');
      assert.ok(alerts[0].indexOf(host) !== -1, 'the alert must name the host: ' + alerts[0]);
      assert.ok(/cooldown/.test(alerts[0]), 'the alert must name the reason: ' + alerts[0]);

      // A second fast fail inside the same open window must not alert again.
      await assert.rejects(
        fetchWithRetry(url, { method: 'GET' }, Object.assign({}, baseOpts, { fetchImpl: mustNotBeCalled })),
        /circuit_open/
      );
      const alerts2 = warnings.filter(function (w) { return /\[Circuit\] fast-fail for /.test(w); });
      assert.equal(alerts2.length, 1, 'the alert must not spam: ' + alerts2.length + ' line(s)');
    } finally {
      console.warn = originalWarn;
      resetCircuitBreaker();
    }
  });

  it('prints the aggregated Hub telemetry counters and stays silent when empty', function () {
    const { printHubTelemetrySummary } = require('../src/evolve');

    const lines = [];
    const originalLog = console.log;
    console.log = function () { lines.push(joinArgs(arguments)); };
    let printed;
    try {
      printed = printHubTelemetrySummary();
    } finally {
      console.log = originalLog;
    }

    assert.equal(printed, true, 'the summary must be printed when records exist');
    const line = lines.find(function (l) { return /\[HubTelemetry\]/.test(l); });
    assert.ok(line, 'a [HubTelemetry] line must be printed: ' + JSON.stringify(lines));
    assert.match(line, /count=\d+/);
    assert.match(line, /ok=\d+/);
    assert.match(line, /failed=\d+/);
    assert.match(line, /total_retries=\d+/);
    assert.match(line, /avg_duration_ms=\d+/);
    assert.match(line, /max_duration_ms=\d+/);

    // Silent while nothing has been recorded yet.
    const emptyDir = path.join(TMP_ROOT, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const savedDir = process.env.EVOLUTION_DIR;
    const quiet = [];
    const originalLog2 = console.log;
    process.env.EVOLUTION_DIR = emptyDir;
    console.log = function () { quiet.push(joinArgs(arguments)); };
    let printed2;
    try {
      printed2 = printHubTelemetrySummary();
    } finally {
      console.log = originalLog2;
      process.env.EVOLUTION_DIR = savedDir;
    }
    assert.equal(printed2, false, 'nothing must be printed without records');
    assert.equal(quiet.length, 0, 'the summary must stay silent: ' + JSON.stringify(quiet));
  });
});
