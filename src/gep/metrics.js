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

// ---------------------------------------------------------------------------
// Loopback detection (cycle #0148)
// ---------------------------------------------------------------------------
// The validation scripts publish to a LOCAL FAKE Hub on 127.0.0.1. That
// traffic is a SIMULATION, never real Hub traffic, so its metric row must
// land in the TEST file. Otherwise every validation run appends a fake
// failure to the production telemetry file and the [HubTelemetry] summary
// reports a broken Hub while every real Hub call answered 200.
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '::1', '0:0:0:0:0:0:0:1'];

/**
 * Is this url a LOOPBACK (local fake server) address?
 *
 * @param {string} url
 * @returns {boolean}
 */
function isLoopbackUrl(url) {
  if (!url) return false;
  var raw = String(url).trim();
  if (!raw) return false;
  if (raw.indexOf('://') === -1) raw = 'http://' + raw;
  var host = '';
  try {
    host = new URL(raw).hostname;
  } catch (_) {
    return false;
  }
  host = String(host || '').toLowerCase();
  // An IPv6 hostname is returned with the brackets: [::1] -> ::1
  if (host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') host = host.slice(1, host.length - 1);
  if (!host) return false;
  if (LOOPBACK_HOSTS.indexOf(host) !== -1) return true;
  // the whole 127.0.0.0/8 block is loopback
  if (host.indexOf('127.') === 0) {
    var parts = host.split('.');
    if (parts.length === 4) {
      var allNumeric = true;
      for (var i = 0; i < 4; i++) {
        var octet = Number(parts[i]);
        if (!Number.isFinite(octet) || octet < 0 || octet > 255 || parts[i] === '') {
          allNumeric = false;
          break;
        }
      }
      if (allNumeric) return true;
    }
  }
  return false;
}

/**
 * The origin a metric row for a call to this url must use.
 *
 * A loopback url is ALWAYS a simulation, so it always resolves to the test
 * origin - even when the environment forces the production origin. Every
 * other url keeps the environment semantics (detectOrigin()).
 *
 * @param {string} url
 * @param {'production'|'test'} [fallback]
 * @returns {'production'|'test'}
 */
function originForUrl(url, fallback) {
  if (isLoopbackUrl(url)) return 'test';
  var f = fallback ? normalizeOrigin(fallback) : null;
  return f || detectOrigin();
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

/**
 * Build a recorder that appends one metric row per completed call.
 *
 * @param {string} label
 * @param {string|null} [taskId]
 * @param {{origin?: 'production'|'test'}} [opts] an EXPLICIT origin. When it
 *        is given it wins over the environment detection (detectOrigin()).
 *        The transports that know their traffic is a simulation (a loopback
 *        hub url, cycle #0148) use it.
 */
function taskMetricRecorder(label, taskId, opts) {
  var forcedOrigin = (opts && opts.origin) ? normalizeOrigin(opts.origin) : null;
  return function (i) {
    i = i || {};
    var status = i.status;
    if (status === undefined || status === null || status === '') status = i.ok ? 'ok' : 'error';
    recordTaskMetric({
      label: label,
      task_id: taskId || null,
      duration_ms: Number.isFinite(Number(i.durationMs)) ? Number(i.durationMs) : 0,
      status: status,
      retry_count: Number.isFinite(Number(i.retryCount)) ? Number(i.retryCount) : 0,
      ok: !!i.ok,
      error: i.error ? String(i.error).slice(0, 200) : null,
    }, forcedOrigin ? { origin: forcedOrigin } : undefined);
  };
}

// ---------------------------------------------------------------------------
// Bounded tail read (cycle #0143)
// ---------------------------------------------------------------------------
// The metrics file is append-only and is NEVER rotated, so readFileSync +
// "parse every line" made every summary cost grow with the file size: the
// production file already held 796 rows / 113 KB and it grows forever, while
// the summary only ever needs the last ~200 rows.
//
// The tail read below therefore reads a BOUNDED byte window from the END of
// the file and parses only the lines inside it. The rows are appended with
// at = new Date().toISOString(), so the file order IS the time order and
// the last N rows of a file always contain that file's contribution to the
// global last N rows (see readTaskMetricsWithStats).

// First chunk size and the growth factor: the window grows logarithmically,
// so the overshoot stays bounded and the number of read() calls stays small.
const TAIL_CHUNK_BYTES = 16 * 1024;
const TAIL_CHUNK_MAX_BYTES = 512 * 1024;
// Safety margin on top of the requested row count. The rows are written in
// time order, so the margin only absorbs small clock adjustments.
const TAIL_WINDOW_FACTOR = 1.25;

function byteAt(fd, pos) {
  const buf = Buffer.allocUnsafe(1);
  const n = fs.readSync(fd, buf, 0, 1, pos);
  if (n <= 0) return -1;
  return buf[0];
}

// Parse the lines of a window. A malformed line (a half-written line from a
// crashed writer) is skipped, never fatal.
function parseWindowLines(lines) {
  const rows = [];
  let parsed = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line));
      parsed += 1;
    } catch (_) {
      // A half-written line from a crashed writer is skipped, not fatal.
    }
  }
  return { rows: rows, parsed: parsed };
}

// Split a window into candidate lines.
//   headPartial -> the window starts in the middle of a line: the first
//                  fragment is incomplete and must be dropped.
// The trailing fragment is KEPT: a complete last line without a trailing
// newline was parsed by the old whole-file reader, and a half-written one
// simply fails to parse and is skipped.
function windowLines(text, headPartial) {
  const parts = text.split('\n');
  return headPartial ? parts.slice(1) : parts;
}

/**
 * Read the last max rows of an append-only metrics file, reading only a
 * bounded byte window from the END of the file.
 *
 * @param {string} file
 * @param {number} max
 * @returns {{rows: object[], bytesRead: number, rowsParsed: number,
 *            truncated: boolean, size: number}}
 */
function readRowsFromWithStats(file, max) {
  const stats = { rows: [], bytesRead: 0, rowsParsed: 0, truncated: false, size: 0 };
  try {
    if (!file || !fs.existsSync(file)) return stats;
    const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : null;
    if (limit === null) {
      // No limit -> the whole file (the legacy behaviour).
      const raw = fs.readFileSync(file, 'utf8');
      stats.bytesRead = Buffer.byteLength(raw, 'utf8');
      stats.size = stats.bytesRead;
      const parsed = parseWindowLines(raw.split('\n'));
      stats.rows = parsed.rows;
      stats.rowsParsed = parsed.parsed;
      return stats;
    }
    const size = fs.statSync(file).size;
    stats.size = size;
    if (size <= 0) return stats;
    const fd = fs.openSync(file, 'r');
    const chunks = [];
    let end = size;
    let chunkBytes = TAIL_CHUNK_BYTES;
    try {
      while (end > 0) {
        const len = Math.min(chunkBytes, end);
        const start = end - len;
        const buf = Buffer.allocUnsafe(len);
        const read = fs.readSync(fd, buf, 0, len, start);
        if (read <= 0) break;
        chunks.unshift(buf.subarray(0, read));
        stats.bytesRead += read;
        end = start;
        // The window starts mid-line unless the byte before it is a newline.
        const headPartial = start > 0 && byteAt(fd, start - 1) !== 0x0a;
        const counted = parseWindowLines(windowLines(Buffer.concat(chunks).toString('utf8'), headPartial));
        if (counted.parsed >= limit) break;
        chunkBytes = Math.min(chunkBytes * 2, TAIL_CHUNK_MAX_BYTES);
      }
      const headPartial = end > 0 && byteAt(fd, end - 1) !== 0x0a;
      const parsed = parseWindowLines(windowLines(Buffer.concat(chunks).toString('utf8'), headPartial));
      // Honour max: only the last limit rows are returned.
      stats.rows = parsed.rows.length > limit ? parsed.rows.slice(-limit) : parsed.rows;
      stats.rowsParsed = parsed.parsed;
    } finally {
      fs.closeSync(fd);
    }
    stats.truncated = stats.bytesRead < size;
  } catch (_) {
    return stats;
  }
  return stats;
}

/**
 * Read the last N rows of a metrics file (oldest first).
 *
 * @param {string} file
 * @param {number} max
 * @returns {object[]}
 */
function readRowsFrom(file, max) {
  return readRowsFromWithStats(file, max).rows;
}

/**
 * Read the last N metric records (oldest first).
 *
 * @param {number} [limit]
 * @param {{origin?: 'production'|'test'|'all'}} [opts] default: 'all'
 * @returns {object[]}
 */
function readTaskMetrics(limit, opts) {
  return readTaskMetricsWithStats(limit, opts).rows;
}

/**
 * Same as readTaskMetrics, but it also reports how much of the file was
 * actually read.
 *
 * The metrics file is append-only and is never rotated, so the read is
 * bounded to a byte window at the END of the file. The rows are written in
 * time order (at is the write timestamp), so the last N rows of a file
 * always contain that file's contribution to the global last N rows: the
 * merge below still sorts every candidate by at and slices the last N,
 * exactly as before.
 *
 * @param {number} [limit]
 * @param {{origin?: 'production'|'test'|'all'}} [opts] default: 'all'
 * @returns {{rows: object[], bytesRead: number, rowsParsed: number, files: number}}
 */
function readTaskMetricsWithStats(limit, opts) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_LIMIT;
  const origin = normalizeOrigin((opts && opts.origin) ? opts.origin : 'all');
  // Generous window per file (see TAIL_WINDOW_FACTOR): the merge below is
  // still a global sort + slice, so the cross-file semantics do not change.
  const window = Math.max(max, Math.ceil(max * TAIL_WINDOW_FACTOR));
  const stats = { rows: [], bytesRead: 0, rowsParsed: 0, files: 0 };
  const rows = [];
  if (origin === 'production' || origin === 'all') {
    const part = readRowsFromWithStats(metricsPathFor('production'), window);
    rows.push.apply(rows, part.rows);
    stats.bytesRead += part.bytesRead;
    stats.rowsParsed += part.rowsParsed;
    stats.files += 1;
  }
  if (origin === 'test' || origin === 'all') {
    const part = readRowsFromWithStats(metricsPathFor('test'), window);
    rows.push.apply(rows, part.rows);
    stats.bytesRead += part.bytesRead;
    stats.rowsParsed += part.rowsParsed;
    stats.files += 1;
  }
  rows.sort(function (a, b) {
    const at = String((a && a.at) || '');
    const bt = String((b && b.at) || '');
    if (at === bt) return 0;
    return at < bt ? -1 : 1;
  });
  stats.rows = rows.slice(-max);
  return stats;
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
  isLoopbackUrl,
  originForUrl,
  readRowsFrom,
  readRowsFromWithStats,
  readTaskMetrics,
  readTaskMetricsWithStats,
  summarizeTaskMetrics,
  metricsPath,
  metricsPathFor,
  detectOrigin,
  PRODUCTION_FILE,
  TEST_FILE,
  DEFAULT_LIMIT
};
