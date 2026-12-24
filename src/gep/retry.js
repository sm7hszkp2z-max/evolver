// ---------------------------------------------------------------------------
// retry -- shared retry/backoff for outbound Hub HTTP calls.
// Every Hub A2A call used one AbortController timeout and never retried, so a
// transient network error / 5xx / 429 silently lost the Hub task claim, the
// Hub asset search and the heartbeat.
// Policy (adapted from the EvoMap "retryWithBackoff" reference asset):
//   transient -> network errors, our own AbortController timeout, HTTP 5xx and
//                HTTP 429 -> retried with exponential backoff
//   permanent -> other 4xx (400/401/403/404) -> short-circuit, never retried
//   Retry-After wins over the computed delay; every delay is capped; one
//   short "[Retry] ..." line per retry keeps the behaviour observable
//
// Cycle #0122 (Hub asset sha256:63dc9c5b7ecb68eaadd4069fc3d7260733421fd77823ed646018de6b858ec474):
//   full jitter     -> the computed backoff is a random point inside [0, exp)
//                      so clients that failed in the same instant do not retry
//                      in the same instant (retry storms against a degraded Hub)
//   circuit breaker -> per-host closed/open/half_open breaker; when the Hub
//                      host degrades the call fails fast (<1ms) instead of
//                      burning the whole retry chain (3 attempts x 8s timeout)
//   keep-alive      -> deliberately NOT implemented: Node's global fetch
//                      (undici) already pools connections per origin, so an
//                      explicit https.Agent / undici Agent would only add a
//                      dependency risk without any latency win.
// ---------------------------------------------------------------------------

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 100;
const DEFAULT_MAX_DELAY_MS = 2000;

const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED',
  'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
]);

const DEFAULT_CIRCUIT_THRESHOLD = 3;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30000;

// Per-host circuit breaker state: host -> { state, failures, openedAt, probeInFlight }.
const CIRCUIT_STATES = new Map();

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function getConfig() {
  return {
    attempts: Math.max(1, envInt('HUB_RETRY_ATTEMPTS', DEFAULT_ATTEMPTS)),
    baseDelayMs: envInt('HUB_RETRY_BASE_MS', DEFAULT_BASE_DELAY_MS),
    maxDelayMs: envInt('HUB_RETRY_MAX_MS', DEFAULT_MAX_DELAY_MS),
  };
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers).find(k => k.toLowerCase() === lower);
  return key ? headers[key] : null;
}

// "120" -> 120000ms, HTTP-date -> ms until that date, number -> ms.
function parseRetryAfter(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const ts = Date.parse(raw);
  if (Number.isNaN(ts)) return null;
  return Math.max(0, ts - Date.now());
}

function collectCodes(err) {
  const codes = [];
  let cur = err;
  for (let d = 0; d < 4 && cur && typeof cur === 'object'; d++) {
    for (const v of [cur.code, cur.errno]) if (v) codes.push(String(v).toUpperCase());
    if (cur.name && /abort|timeout/i.test(cur.name)) codes.push(String(cur.name).toUpperCase());
    cur = cur.cause;
  }
  return codes;
}

// Classify a failure -> { transient, reason, retryAfterMs }.
function classifyError(err) {
  // AbortController.abort(reason) makes fetch reject with the raw reason.
  if (typeof err === 'string') {
    return { transient: true, reason: /timeout/i.test(err) ? 'timeout' : 'abort', retryAfterMs: null };
  }
  if (!err || typeof err !== 'object') {
    return { transient: false, reason: 'unknown', retryAfterMs: null };
  }
  // Explicit marker (used by the circuit breaker fast-fail error).
  if (err.transient === true) {
    return { transient: true, reason: err.reason || 'transient', retryAfterMs: null };
  }
  const status = Number(err.status || (err.response && err.response.status));
  if (Number.isFinite(status) && status > 0) {
    const headers = err.headers || (err.response && err.response.headers) || null;
    return {
      transient: status === 429 || status >= 500,
      reason: 'http_' + status,
      retryAfterMs: parseRetryAfter(headerValue(headers, 'retry-after')),
    };
  }
  const codes = collectCodes(err);
  if (codes.includes('ABORTERROR') || codes.includes('TIMEOUTERROR')) {
    return { transient: true, reason: 'timeout', retryAfterMs: null };
  }
  const netCode = codes.find(c => TRANSIENT_CODES.has(c));
  if (netCode) return { transient: true, reason: 'net_' + netCode.toLowerCase(), retryAfterMs: null };
  if (/fetch failed|socket hang up|timed? ?out/i.test(String(err.message || ''))) {
    return { transient: true, reason: 'network', retryAfterMs: null };
  }
  return { transient: false, reason: 'permanent', retryAfterMs: null };
}

function isTransientError(err) {
  return classifyError(err).transient;
}

// Bounded exponential backoff with FULL JITTER.
//   Retry-After (server hint) still wins and is still capped by maxDelayMs.
//   Otherwise exp = min(maxDelayMs, baseDelayMs * 2^(attempt-1)) and the delay
//   is a random point inside [0, exp): never above exp, never above maxDelayMs.
// `random` is injectable so the behaviour is deterministic under test.
function computeDelay(attempt, baseDelayMs, maxDelayMs, retryAfterMs, random) {
  if (retryAfterMs !== null && retryAfterMs !== undefined) {
    return Math.min(Math.max(0, retryAfterMs), maxDelayMs);
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
  const rnd = typeof random === 'function' ? random : Math.random;
  let value = Number(rnd());
  if (!Number.isFinite(value)) value = 0;
  // clamp into [0, 1) so the result is always strictly below exp
  value = Math.min(Math.max(0, value), 1 - Number.EPSILON);
  return Math.floor(value * exp);
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function defaultOnRetry(info) {
  console.log('[Retry] attempt=' + info.nextAttempt + '/' + info.attempts +
    ' delay=' + info.delayMs + 'ms reason=' + info.reason);
}

// Run fn with exponential backoff (100ms -> 200ms -> 400ms by default).
// Permanent failures are rethrown untouched; the last error is rethrown once
// the attempts are exhausted. Resolves to { value, attempts }.
async function retryWithBackoff(fn, opts) {
  const o = opts || {};
  const cfg = getConfig();
  let attempts = cfg.attempts;
  if (Number.isFinite(o.attempts)) attempts = Math.max(1, Math.floor(o.attempts));
  else if (Number.isFinite(o.retries)) attempts = Math.max(1, Math.floor(o.retries) + 1);
  const baseDelayMs = Number.isFinite(o.baseDelayMs) ? Math.max(0, o.baseDelayMs) : cfg.baseDelayMs;
  const maxDelayMs = Number.isFinite(o.maxDelayMs) ? Math.max(0, o.maxDelayMs) : cfg.maxDelayMs;
  const isTransient = typeof o.isTransient === 'function' ? o.isTransient : isTransientError;
  const sleep = typeof o.sleep === 'function' ? o.sleep : defaultSleep;
  const onRetry = typeof o.onRetry === 'function' ? o.onRetry : defaultOnRetry;
  const random = typeof o.random === 'function' ? o.random : Math.random;

  let attempt = 0;
  while (attempt < attempts) {
    attempt += 1;
    try {
      return { value: await fn(attempt), attempts: attempt };
    } catch (err) {
      if (!isTransient(err) || attempt >= attempts) throw err;
      const cls = classifyError(err);
      const delayMs = computeDelay(attempt, baseDelayMs, maxDelayMs, cls.retryAfterMs, random);
      onRetry({ label: o.label || 'op', attempt, nextAttempt: attempt + 1, attempts,
        delayMs, reason: cls.reason, error: err });
      await sleep(delayMs);
    }
  }
  throw new Error('retryWithBackoff: attempts exhausted');
}

// ---------------------------------------------------------------------------
// Per-host circuit breaker (cycle #0122)
// ---------------------------------------------------------------------------
// States: closed -> open -> half_open -> closed
//   closed    : every call goes through; N consecutive TRANSIENT failures trip
//               the breaker (default 3, env HUB_CIRCUIT_THRESHOLD)
//   open      : calls fail fast (<1ms) without invoking the underlying fetch
//   half_open : after the cooldown (default 30000ms, env HUB_CIRCUIT_COOLDOWN_MS)
//               exactly one probe call is allowed through
//   closed    : a successful call (or a successful probe) resets the counter
// Permanent errors (HTTP 404 & friends) never trip the breaker.

function circuitHostKey(url) {
  try {
    return new URL(String(url)).host || String(url);
  } catch (_) {
    return String(url || 'unknown');
  }
}

function circuitConfig(opts) {
  const o = opts || {};
  const threshold = Number.isFinite(o.circuitThreshold)
    ? Math.max(1, Math.floor(o.circuitThreshold))
    : Math.max(1, envInt('HUB_CIRCUIT_THRESHOLD', DEFAULT_CIRCUIT_THRESHOLD));
  const cooldownMs = Number.isFinite(o.circuitCooldownMs)
    ? Math.max(0, o.circuitCooldownMs)
    : envInt('HUB_CIRCUIT_COOLDOWN_MS', DEFAULT_CIRCUIT_COOLDOWN_MS);
  return { threshold, cooldownMs };
}

function circuitEntry(host) {
  let entry = CIRCUIT_STATES.get(host);
  if (!entry) {
    entry = { state: 'closed', failures: 0, openedAt: 0, probeInFlight: false, alerted: false };
    CIRCUIT_STATES.set(host, entry);
  }
  return entry;
}

function circuitOpenError(host, detail) {
  const err = new Error('circuit_open: ' + host + ' is failing fast (' + (detail || 'open') + ')');
  err.code = 'circuit_open';
  err.transient = true;
  err.reason = 'circuit_open';
  err.host = host;
  return err;
}

// Cycle #0137: a degraded Hub must be visible. One alert line per host per
// open window: while the breaker is open EVERY call short-circuits, so an
// unguarded warn would spam the log once per call.
function emitCircuitAlert(entry, host, reason) {
  if (!entry || entry.alerted) return;
  entry.alerted = true;
  console.warn('[Circuit] fast-fail for ' + host + ': ' + reason);
}

// Decide whether the call may proceed -> { allowed, error, probe }.
function circuitGate(host, cfg) {
  const entry = circuitEntry(host);
  if (entry.state === 'open') {
    const elapsed = Date.now() - entry.openedAt;
    if (elapsed >= cfg.cooldownMs) {
      entry.state = 'half_open';
      entry.probeInFlight = false;
      entry.alerted = false;
    } else {
      emitCircuitAlert(entry, host, 'cooldown');
      return { allowed: false, error: circuitOpenError(host, 'cooldown') };
    }
  }
  if (entry.state === 'half_open') {
    if (entry.probeInFlight) {
      emitCircuitAlert(entry, host, 'probe_in_flight');
      return { allowed: false, error: circuitOpenError(host, 'probe_in_flight') };
    }
    entry.probeInFlight = true;
    return { allowed: true, probe: true };
  }
  return { allowed: true, probe: false };
}

function circuitRecordSuccess(host) {
  const entry = circuitEntry(host);
  entry.state = 'closed';
  entry.failures = 0;
  entry.openedAt = 0;
  entry.probeInFlight = false;
  // A new open window may start later: allow one fresh alert line then.
  entry.alerted = false;
}

function circuitRecordFailure(host, cfg, err) {
  const entry = circuitEntry(host);
  if (!classifyError(err).transient) {
    // Permanent failures (404 & friends) never trip the breaker. If we were
    // probing, the host clearly answered -> close it again.
    if (entry.state === 'half_open') circuitRecordSuccess(host);
    return;
  }
  if (entry.state === 'half_open') {
    // The probe failed -> open again and restart the cooldown.
    entry.state = 'open';
    entry.openedAt = Date.now();
    entry.probeInFlight = false;
    entry.failures = cfg.threshold;
    return;
  }
  entry.failures += 1;
  if (entry.failures >= cfg.threshold) {
    entry.state = 'open';
    entry.openedAt = Date.now();
  }
}

// Test/ops helper: clear one host (or every host when host is omitted).
function resetCircuitBreaker(host) {
  if (host === undefined || host === null || host === '') {
    CIRCUIT_STATES.clear();
    return;
  }
  CIRCUIT_STATES.delete(circuitHostKey(host));
}

// Test/ops helper: snapshot of the breaker state.
function getCircuitState(host) {
  if (host === undefined || host === null || host === '') {
    const all = {};
    for (const [key, entry] of CIRCUIT_STATES.entries()) all[key] = Object.assign({}, entry);
    return all;
  }
  const entry = CIRCUIT_STATES.get(circuitHostKey(host));
  return entry ? Object.assign({}, entry) : null;
}

// Error carrying the HTTP status + headers so the retry layer can classify
// 5xx/429 as transient and read Retry-After.
function httpError(res) {
  const err = new Error('HTTP ' + (res && res.status) +
    (res && res.statusText ? ' ' + res.statusText : ''));
  err.status = res && res.status;
  err.headers = res && res.headers;
  err.response = res;
  err.isHttpError = true;
  return err;
}

// Cycle #0143: the telemetry "ok" flag must follow the HTTP RESPONSE, not
// the fact that the call did not throw.
//
// The success branch used to hardcode ok:true. Only 429 and 5xx are turned
// into an httpError (and retried), so a 404/422/400 answer fell straight
// through the success branch and was reported as a SUCCESS: the live
// production metrics file carried 18 error rows (11x404, 7x422) and every
// single one of them was flagged ok:true, so the [HubTelemetry] line
// printed failed=0 and hid them all.
//
// A response is ok when its status is 2xx. A response without a status at
// all (an injected fake, a transport that reports no status) stays ok,
// exactly like before. Every other status is a FAILED call and lands in
// the failed counter.
//
// This mirrors a2aProtocol.httpTransportSend, which already checks res.ok
// and returns ok:false for a refusal (cycle #0101).
function responseOk(res) {
  if (!res || typeof res !== 'object') return true;
  const status = Number(res.status);
  if (!Number.isFinite(status) || status <= 0) return true; // no status -> ok
  return status >= 200 && status < 300;
}

// fetch() with a per-attempt AbortController timeout plus retry/backoff: each
// attempt gets its own timeout, the overall call gets the retries.
// Non-ok responses are returned as-is, except 5xx/429 which are retried.
async function fetchWithRetry(url, init, opts) {
  const o = opts || {};
  const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : 8000;
  const startedAt = Date.now();
  let attemptCount = 0;
  const doFetch = typeof o.fetchImpl === 'function' ? o.fetchImpl : (...args) => fetch(...args);
  // Circuit breaker is keyed by host, so every current caller (taskReceiver,
  // hubSearch) inherits it without any call-site change.
  const breakerOn = o.circuit !== false;
  const host = circuitHostKey(url);
  const circuitCfg = breakerOn ? circuitConfig(o) : null;
  let gate = null;
  try {
    if (breakerOn) {
      gate = circuitGate(host, circuitCfg);
      if (!gate.allowed) throw gate.error; // fail fast, the fetch is never called
    }
    const result = await retryWithBackoff(async () => {
      attemptCount += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(o.timeoutReason || 'request_timeout'), timeoutMs);
      try {
        const res = await doFetch(url, Object.assign({}, init, { signal: controller.signal }));
        if (res && !res.ok && (res.status === 429 || res.status >= 500)) throw httpError(res);
        return res;
      } finally {
        clearTimeout(timer);
      }
    }, Object.assign({}, o, { label: o.label || 'fetch' }));
    if (breakerOn) circuitRecordSuccess(host);
    reportCompletion(o, {
      // Cycle #0143: derive the ok flag from the HTTP response, not from
      // the absence of an exception. A 4xx answer is a failed call.
      ok: responseOk(result.value),
      status: result.value && result.value.status ? result.value.status : null,
      durationMs: Date.now() - startedAt,
      retryCount: Math.max(0, attemptCount - 1)
    });
    return result.value;
  } catch (err) {
    if (breakerOn && gate && gate.allowed) circuitRecordFailure(host, circuitCfg, err);
    reportCompletion(o, {
      ok: false,
      // Cycle #0137: an open circuit is not a generic error. It gets its own
      // status so the telemetry shows "circuit_open" instead of a null status.
      status: err && err.code === 'circuit_open' ? 'circuit_open' : (err && err.status ? err.status : null),
      durationMs: Date.now() - startedAt,
      retryCount: Math.max(0, attemptCount - 1),
      error: err && err.message ? String(err.message) : String(err)
    });
    throw err;
  }
}

// Task metrics hook (Hub asset sha256:e8b9eca2...): every outbound Hub call can
// report duration_ms / status / retry_count. The hook is best-effort: a broken
// or throwing callback must never change the outcome of the call it observes.
function reportCompletion(opts, info) {
  if (!opts || typeof opts.onComplete !== 'function') return;
  try {
    opts.onComplete(Object.assign({ label: opts.label || 'fetch' }, info));
  } catch (_) {}
}

module.exports = {
  retryWithBackoff,
  classifyError,
  isTransientError,
  fetchWithRetry,
  responseOk,
  parseRetryAfter,
  computeDelay,
  resetCircuitBreaker,
  getCircuitState,
  DEFAULT_ATTEMPTS,
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  DEFAULT_CIRCUIT_THRESHOLD,
  DEFAULT_CIRCUIT_COOLDOWN_MS,
};
