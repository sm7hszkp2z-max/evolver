// ---------------------------------------------------------------------------
// metrics -- append-only task metrics for external_task runs.
//
// Adapted from the Hub asset matched in cycle #0092 ("add task execution
// metrics, record duration_ms, status and retry_count for every
// external_task"). The asset id is deliberately NOT written here: this file
// must not look like a landing of that asset, or the StagnationGuard would
// report the asset as "already present" instead of "landed by this cycle".
//
// Before this module the retry layer only printed one "[Retry] ..." line per
// retry and kept no aggregate record, so a cycle could not tell how long its
// Hub calls took or how many of them had to be retried.
//
// ORIGIN AWARE (cycle #0139)
// --------------------------
// One JSON object per line, append-only: a crashed writer can lose at most
// the last line, never the file.
//
// The file used to be a single <evolution dir>/task_metrics.jsonl that mixed
// production traffic with the unit-test fixtures: the test suite spins up
// local fake Hub servers that deliberately fail, and every one of those rows
// landed in the same production file. The Hub therefore looked ~35% broken
// (count=200 ok=130 failed=70) while EVERY real Hub call was ok/status=200.
//
// Rows are now stamped with an origin:
//   production -> <evolution dir>/task_metrics.jsonl
//   test       -> <evolution dir>/task_metrics.test.jsonl
// The origin is detected from the environment (NODE_TEST_CONTEXT is set by
// the node test runner) and can be forced with EVOLVER_TELEMETRY_ORIGIN.
//
// summarizeTaskMetrics() counts PRODUCTION rows only (so the [HubTelemetry]
// line reflects real traffic) and reports the test rows separately as
// test_rows, so nothing is hidden.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

const DEFAULT_LIMIT = 200;
const PRODUCTION_FILE = 'task_metrics.jsonl';
const TEST_FILE = 'task_metrics.test.jsonl';

function metricsDir() {
  try {
    const { getEvolutionDir } = require('./paths');
    return getEvolutionDir();
  } catch (_) {
    return path.join(__dirname, '..', '..', 'logs');
  }
}

function normalizeOrigin(origin) {
  const o = String(origin === undefined || origin === null ? '' : origin).trim().toLowerCase();
  if (o === 'test') return 'test';
  if (o === 'all') return 'all';
  return 'production';
}

/**
 * Path of the metrics file for one origin.
 *
 * @param {'production'|'test'} origin
 * @returns {string}
 */
function metricsPathFor(origin) {
  return path.join(metricsDir(), normalizeOrigin(origin) === 'test' ? TEST_FILE : PRODUCTION_FILE);
}

// Kept for backwards compatibility: the production metrics file.
function metricsPath() {
  return metricsPathFor('production');
}

/**
 * Detect where the current process runs: 'test' or 'production'.
 *
 * - EVOLVER_TELEMETRY_ORIGIN=test|production forces the origin explicitly
 * - NODE_TEST_CONTEXT is set by the node test runner (child-v8) -> test
 * - otherwise -> production
 *
 * @returns {'production'|'test'}
 */
function detectOrigin() {
  const forced = String(process.env.EVOLVER_TELEMETRY_ORIGIN || '').trim().toLowerCase();
  if (forced === 'test' || forced === 'production') return forced;
  if (process.env.NODE_TEST_CONTEXT) return 'test';
  return 'production';
}

/**
 * Append one metric record. Never throws: a metrics write must not break an
 * evolution cycle.
 *
 * @param {{label: string, duration_ms: number, status: string|number|null,
 *          retry_count: number, ok?: boolean, error?: string,
 *          task_id?: string|null}} record
 * @param {{origin?: 'production'|'test'}} [opts]
 * @returns {boolean} true when the record was written
 */
function recordTaskMetric(record, opts) {
  try {
    if (!record || typeof record !== 'object') return false;
    const dir = metricsDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const origin = (opts && opts.origin) ? normalizeOrigin(opts.origin) : detectOrigin();
    const row = Object.assign({
      at: new Date().toISOString()
    }, record, { origin: origin });
    const line = JSON.stringify(row) + '\n';
    fs.appendFileSync(metricsPathFor(origin), line, 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

function taskMetricRecorder(label, taskId) { return function (i) { i = i || {}; var status = i.status; if (status === undefined || status === null || status === '') status = i.ok ? 'ok' : 'error'; recordTaskMetric({ label: label, task_id: taskId || null, duration_ms: Number.isFinite(Number(i.durationMs)) ? Number(i.durationMs) : 0, status: status, retry_count: Number.isFinite(Number(i.retryCount)) ? Number(i.retryCount) : 0, ok: !!i.ok, error: i.error ? String(i.error).slice(0, 200) : null }); }; }

function readRowsFrom(file, max) {
  const out = [];
  try {
    if (!fs.existsSync(file)) return out;
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.split('\n').filter(function (l) { return l.trim() !== ''; });
    for (let i = 0; i < lines.length; i++) {
      try {
        out.push(JSON.parse(lines[i]));
      } catch (_) {
        // A half-written line from a crashed writer is skipped, not fatal.
      }
    }
  } catch (_) {
    return out;
  }
  return out;
}

/**
 * Read the last N metric records (oldest first).
 *
 * @param {number} [limit]
 * @param {{origin?: 'production'|'test'|'all'}} [opts] default: 'all'
 * @returns {object[]}
 */
function readTaskMetrics(limit, opts) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT;
  const origin = normalizeOrigin((opts && opts.origin) ? opts.origin : 'all');
  const rows = [];
  if (origin === 'production' || origin === 'all') {
    rows.push.apply(rows, readRowsFrom(metricsPathFor('production'), max));
  }
  if (origin === 'test' || origin === 'all') {
    rows.push.apply(rows, readRowsFrom(metricsPathFor('test'), max));
  }
  rows.sort(function (a, b) {
    const at = String((a && a.at) || '');
    const bt = String((b && b.at) || '');
    if (at === bt) return 0;
    return at < bt ? -1 : 1;
  });
  return rows.slice(-max);
}

/**
 * Summarize the last N PRODUCTION records (test fixtures are reported
 * separately as test_rows so nothing is hidden).
 *
 * @returns {{count: number, ok: number, failed: number, total_retries: number,
 *            avg_duration_ms: number, max_duration_ms: number,
 *            avg_retries: number, by_status: object, test_rows: number}}
 */
function summarizeTaskMetrics(limit) {
  const records = readTaskMetrics(limit, { origin: 'production' });
  const testRecords = readTaskMetrics(limit, { origin: 'test' });
  const byStatus = {};
  let ok = 0;
  let failed = 0;
  let totalRetries = 0;
  let totalDuration = 0;
  let maxDuration = 0;

  for (let i = 0; i < records.length; i++) {
    const r = records[i] || {};
    const status = r.status === undefined || r.status === null ? 'unknown' : String(r.status);
    byStatus[status] = (byStatus[status] || 0) + 1;
    const retries = Number.isFinite(Number(r.retry_count)) ? Number(r.retry_count) : 0;
    totalRetries += retries;
    const dur = Number.isFinite(Number(r.duration_ms)) ? Number(r.duration_ms) : 0;
    totalDuration += dur;
    if (dur > maxDuration) maxDuration = dur;
    if (r.ok === true) ok += 1;
    else if (r.ok === false) failed += 1;
  }

  const count = records.length;
  return {
    count: count,
    ok: ok,
    failed: failed,
    total_retries: totalRetries,
    avg_duration_ms: count > 0 ? Math.round(totalDuration / count) : 0,
    max_duration_ms: maxDuration,
    avg_retries: count > 0 ? Math.round((totalRetries / count) * 100) / 100 : 0,
    by_status: byStatus,
    test_rows: testRecords.length
  };
}

module.exports = {
  recordTaskMetric,
  taskMetricRecorder,
  readTaskMetrics,
  summarizeTaskMetrics,
  metricsPath,
  metricsPathFor,
  detectOrigin,
  PRODUCTION_FILE,
  TEST_FILE,
  DEFAULT_LIMIT
};
