// GEP A2A Protocol - Standard message types and pluggable transport layer.
//
// Protocol messages:
//   hello    - capability advertisement and node discovery
//   publish  - broadcast an eligible asset (Capsule/Gene)
//   fetch    - request a specific asset by id or content hash
//   report   - send a ValidationReport for a received asset
//   decision - accept/reject/quarantine decision on a received asset
//   revoke   - withdraw a previously published asset
//
// Transport interface:
//   send(message, opts)    - send a protocol message
//   receive(opts)          - receive pending messages
//   list(opts)             - list available message files/streams
//
// Default transport: FileTransport (reads/writes JSONL to a2a/ directory).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getGepAssetsDir, getEvolverLogPath } = require('./paths');
const { computeAssetId } = require('./contentHash');
const { captureEnvFingerprint } = require('./envFingerprint');
const os = require('os');
const { getDeviceId } = require('./deviceId');
// Cycle #0135: the Hub publish transport joins the shared retry policy
// (bounded full-jitter backoff + per-host circuit breaker) of src/gep/retry.js.
const { fetchWithRetry, classifyError, parseRetryAfter } = require('./retry');

const PROTOCOL_NAME = 'gep-a2a';
const PROTOCOL_VERSION = '1.0.0';
const VALID_MESSAGE_TYPES = ['hello', 'publish', 'fetch', 'report', 'decision', 'revoke'];

const NODE_ID_RE = /^node_[a-f0-9]{12}$/;
const NODE_ID_DIR = path.join(os.homedir(), '.evomap');
const NODE_ID_FILE = path.join(NODE_ID_DIR, 'node_id');
const LOCAL_NODE_ID_FILE = path.resolve(__dirname, '..', '..', '.evomap_node_id');

let _cachedNodeId = null;

function _loadPersistedNodeId() {
  try {
    if (fs.existsSync(NODE_ID_FILE)) {
      const id = fs.readFileSync(NODE_ID_FILE, 'utf8').trim();
      if (id && NODE_ID_RE.test(id)) return id;
    }
  } catch {}
  try {
    if (fs.existsSync(LOCAL_NODE_ID_FILE)) {
      const id = fs.readFileSync(LOCAL_NODE_ID_FILE, 'utf8').trim();
      if (id && NODE_ID_RE.test(id)) return id;
    }
  } catch {}
  return null;
}

function _persistNodeId(id) {
  try {
    if (!fs.existsSync(NODE_ID_DIR)) {
      fs.mkdirSync(NODE_ID_DIR, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(NODE_ID_FILE, id, { encoding: 'utf8', mode: 0o600 });
    return;
  } catch {}
  try {
    fs.writeFileSync(LOCAL_NODE_ID_FILE, id, { encoding: 'utf8', mode: 0o600 });
    return;
  } catch {}
}

function generateMessageId() {
  return 'msg_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
}

function getNodeId() {
  if (_cachedNodeId) return _cachedNodeId;

  if (process.env.A2A_NODE_ID) {
    _cachedNodeId = String(process.env.A2A_NODE_ID);
    return _cachedNodeId;
  }

  const persisted = _loadPersistedNodeId();
  if (persisted) {
    _cachedNodeId = persisted;
    return _cachedNodeId;
  }

  console.warn('[a2aProtocol] A2A_NODE_ID is not set. Computing node ID from device fingerprint. ' +
    'This ID may change across machines or environments. ' +
    'Set A2A_NODE_ID after registering at https://evomap.ai to use a stable identity.');

  const deviceId = getDeviceId();
  const agentName = process.env.AGENT_NAME || 'default';
  const raw = deviceId + '|' + agentName + '|' + process.cwd();
  const computed = 'node_' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);

  _persistNodeId(computed);
  _cachedNodeId = computed;
  return _cachedNodeId;
}

// --- Base message builder ---

function buildMessage(params) {
  if (!params || typeof params !== 'object') {
    throw new Error('buildMessage requires a params object');
  }
  var messageType = params.messageType;
  var payload = params.payload;
  var senderId = params.senderId;
  if (!VALID_MESSAGE_TYPES.includes(messageType)) {
    throw new Error('Invalid message type: ' + messageType + '. Valid: ' + VALID_MESSAGE_TYPES.join(', '));
  }
  return {
    protocol: PROTOCOL_NAME,
    protocol_version: PROTOCOL_VERSION,
    message_type: messageType,
    message_id: generateMessageId(),
    sender_id: senderId || getNodeId(),
    timestamp: new Date().toISOString(),
    payload: payload || {},
  };
}

// --- Typed message builders ---

function buildHello(opts) {
  var o = opts || {};
  return buildMessage({
    messageType: 'hello',
    senderId: o.nodeId,
    payload: {
      capabilities: o.capabilities || {},
      gene_count: typeof o.geneCount === 'number' ? o.geneCount : null,
      capsule_count: typeof o.capsuleCount === 'number' ? o.capsuleCount : null,
      env_fingerprint: captureEnvFingerprint(),
    },
  });
}

function buildPublish(opts) {
  var o = opts || {};
  var asset = o.asset;
  if (!asset || !asset.type || !asset.id) {
    throw new Error('publish: asset must have type and id');
  }
  // Generate signature: HMAC-SHA256 of asset_id with node secret
  var assetIdVal = asset.asset_id || computeAssetId(asset);
  var nodeSecret = process.env.A2A_NODE_SECRET || getNodeId();
  var signature = crypto.createHmac('sha256', nodeSecret).update(assetIdVal).digest('hex');
  return buildMessage({
    messageType: 'publish',
    senderId: o.nodeId,
    payload: {
      asset_type: asset.type,
      asset_id: assetIdVal,
      local_id: asset.id,
      asset: asset,
      signature: signature,
    },
  });
}

// Build a bundle publish message containing Gene + Capsule (+ optional EvolutionEvent).
// Hub requires payload.assets = [Gene, Capsule] since bundle enforcement was added.
function buildPublishBundle(opts) {
  var o = opts || {};
  var gene = o.gene;
  var capsule = o.capsule;
  var event = o.event || null;
  if (!gene || gene.type !== 'Gene' || !gene.id) {
    throw new Error('publishBundle: gene must be a valid Gene with type and id');
  }
  if (!capsule || capsule.type !== 'Capsule' || !capsule.id) {
    throw new Error('publishBundle: capsule must be a valid Capsule with type and id');
  }
  var geneAssetId = gene.asset_id || computeAssetId(gene);
  var capsuleAssetId = capsule.asset_id || computeAssetId(capsule);
  var nodeSecret = process.env.A2A_NODE_SECRET || getNodeId();
  var signatureInput = [geneAssetId, capsuleAssetId].sort().join('|');
  var signature = crypto.createHmac('sha256', nodeSecret).update(signatureInput).digest('hex');
  if (o.modelName && typeof o.modelName === 'string') {
    gene.model_name = o.modelName;
    capsule.model_name = o.modelName;
  }
  var assets = [gene, capsule];
  if (event && event.type === 'EvolutionEvent') {
    if (o.modelName && typeof o.modelName === 'string') {
      event.model_name = o.modelName;
    }
    assets.push(event);
  }
  var publishPayload = {
    assets: assets,
    signature: signature,
  };
  if (o.chainId && typeof o.chainId === 'string') {
    publishPayload.chain_id = o.chainId;
  }
  return buildMessage({
    messageType: 'publish',
    senderId: o.nodeId,
    payload: publishPayload,
  });
}

function buildFetch(opts) {
  var o = opts || {};
  var fetchPayload = {
    asset_type: o.assetType || null,
    local_id: o.localId || null,
    content_hash: o.contentHash || null,
  };
  if (Array.isArray(o.signals) && o.signals.length > 0) {
    fetchPayload.signals = o.signals;
  }
  if (o.searchOnly === true) {
    fetchPayload.search_only = true;
  }
  if (Array.isArray(o.assetIds) && o.assetIds.length > 0) {
    fetchPayload.asset_ids = o.assetIds;
  }
  return buildMessage({
    messageType: 'fetch',
    senderId: o.nodeId,
    payload: fetchPayload,
  });
}

function buildReport(opts) {
  var o = opts || {};
  return buildMessage({
    messageType: 'report',
    senderId: o.nodeId,
    payload: {
      target_asset_id: o.assetId || null,
      target_local_id: o.localId || null,
      validation_report: o.validationReport || null,
    },
  });
}

function buildDecision(opts) {
  var o = opts || {};
  var validDecisions = ['accept', 'reject', 'quarantine'];
  if (!validDecisions.includes(o.decision)) {
    throw new Error('decision must be one of: ' + validDecisions.join(', '));
  }
  return buildMessage({
    messageType: 'decision',
    senderId: o.nodeId,
    payload: {
      target_asset_id: o.assetId || null,
      target_local_id: o.localId || null,
      decision: o.decision,
      reason: o.reason || null,
    },
  });
}

function buildRevoke(opts) {
  var o = opts || {};
  return buildMessage({
    messageType: 'revoke',
    senderId: o.nodeId,
    payload: {
      target_asset_id: o.assetId || null,
      target_local_id: o.localId || null,
      reason: o.reason || null,
    },
  });
}

// --- Validation ---

function isValidProtocolMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.protocol !== PROTOCOL_NAME) return false;
  if (!msg.message_type || !VALID_MESSAGE_TYPES.includes(msg.message_type)) return false;
  if (!msg.message_id || typeof msg.message_id !== 'string') return false;
  if (!msg.timestamp || typeof msg.timestamp !== 'string') return false;
  return true;
}

// Try to extract a raw asset from either a protocol message or a plain asset object.
// This enables backward-compatible ingestion of both old-format and new-format payloads.
function unwrapAssetFromMessage(input) {
  if (!input || typeof input !== 'object') return null;
  // If it is a protocol message with a publish payload, extract the asset.
  if (input.protocol === PROTOCOL_NAME && input.message_type === 'publish') {
    var p = input.payload;
    if (p && p.asset && typeof p.asset === 'object') return p.asset;
    return null;
  }
  // If it is a plain asset (Gene/Capsule/EvolutionEvent), return as-is.
  if (input.type === 'Gene' || input.type === 'Capsule' || input.type === 'EvolutionEvent') {
    return input;
  }
  return null;
}

// --- File Transport ---

function ensureDir(dir) {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch (e) {}
}

function defaultA2ADir() {
  return process.env.A2A_DIR || path.join(getGepAssetsDir(), 'a2a');
}

function fileTransportSend(message, opts) {
  var dir = (opts && opts.dir) || defaultA2ADir();
  var subdir = path.join(dir, 'outbox');
  ensureDir(subdir);
  var filePath = path.join(subdir, message.message_type + '.jsonl');
  fs.appendFileSync(filePath, JSON.stringify(message) + '\n', 'utf8');
  return { ok: true, path: filePath };
}

function fileTransportReceive(opts) {
  var dir = (opts && opts.dir) || defaultA2ADir();
  var subdir = path.join(dir, 'inbox');
  if (!fs.existsSync(subdir)) return [];
  var files = fs.readdirSync(subdir).filter(function (f) { return f.endsWith('.jsonl'); });
  var messages = [];
  for (var fi = 0; fi < files.length; fi++) {
    try {
      var raw = fs.readFileSync(path.join(subdir, files[fi]), 'utf8');
      var lines = raw.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
      for (var li = 0; li < lines.length; li++) {
        try {
          var msg = JSON.parse(lines[li]);
          if (msg && msg.protocol === PROTOCOL_NAME) messages.push(msg);
        } catch (e) {}
      }
    } catch (e) {}
  }
  return messages;
}

function fileTransportList(opts) {
  var dir = (opts && opts.dir) || defaultA2ADir();
  var subdir = path.join(dir, 'outbox');
  if (!fs.existsSync(subdir)) return [];
  return fs.readdirSync(subdir).filter(function (f) { return f.endsWith('.jsonl'); });
}

// --- HTTP Transport (connects to evomap-hub) ---

// Surface the Hub's machine-readable error code (e.g.
// "capsule_blast_radius_files_must_be_positive") instead of a generic message.
function extractHubError(data, bodyText, statusText) {
  if (data && typeof data === 'object') {
    var candidates = [data.error, data.code, data.error_code, data.message, data.detail];
    if (data.payload && typeof data.payload === 'object') {
      candidates = candidates.concat([data.payload.error, data.payload.code, data.payload.message]);
    }
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      if (c && typeof c === 'object' && c.code) c = c.code;
      if (c != null && String(c).trim()) return String(c).trim();
    }
  }
  var raw = String(bodyText || '').trim();
  if (raw) return raw.slice(0, 500);
  return String(statusText || 'http_error');
}

// ---------------------------------------------------------------------------
// Hub publish transport helpers (cycle #0135)
// ---------------------------------------------------------------------------
// A publish is an external_task flow: the Hub is a remote dependency that can
// answer 5xx / 429 or reset the connection at any moment. The shared retry
// policy (src/gep/retry.js) classifies the failures; the publish contract is
// kept on top of it so no caller has to change.

// Retryable for the publish: 5xx, 429 and network errors. Our OWN timeout is
// not retryable - it already burned the whole per-call budget, and retrying it
// would multiply the publish deadline by the attempt count.
function isHubPublishTransient(err) {
  var cls = classifyError(err);
  if (cls.reason === 'timeout') return false;
  return cls.transient;
}

// Did the failure come from OUR timeout (not from a network timeout)?
function isHubPublishTimeout(err) {
  if (err === 'hub_transport_timeout') return true;
  if (!err || typeof err !== 'object') return false;
  if (err.reason === 'hub_transport_timeout') return true;
  return String(err.message || '').indexOf('hub_transport_timeout') !== -1;
}

// Map a thrown transport error onto the publish contract: always a RESOLVED
// { ok:false, ... } object, never a rejected promise.
async function mapHubPublishError(err) {
  if (isHubPublishTimeout(err)) return { ok: false, error: 'hub_transport_timeout' };
  var status = (err && typeof err === 'object' && Number.isFinite(Number(err.status))) ? Number(err.status) : null;
  var bodyText = '';
  var res = (err && typeof err === 'object') ? err.response : null;
  // A retryable status whose attempts ran out still carries the Hub body in
  // the unread Response, so the Hub error code stays visible to the caller.
  if (res && typeof res.text === 'function') {
    try { bodyText = String(await res.text()); } catch (e) { bodyText = ''; }
  }
  var data = null;
  var parsed = false;
  if (bodyText.trim()) {
    try { data = JSON.parse(bodyText); parsed = true; } catch (e) { parsed = false; }
  }
  if (status !== null) {
    return {
      ok: false,
      status: status,
      error: extractHubError(data, bodyText, (err && err.statusText) || ''),
      response: parsed ? data : { raw: bodyText.slice(0, 1000) },
    };
  }
  return { ok: false, error: String((err && err.message) || err) };
}

function httpTransportSend(message, opts) {
  var o = opts || {};
  var hubUrl = o.hubUrl || process.env.A2A_HUB_URL;
  if (!hubUrl) return { ok: false, error: 'A2A_HUB_URL not set' };
  var endpoint = hubUrl.replace(/\/+$/, '') + '/a2a/' + message.message_type;
  var body = JSON.stringify(message);
  var timeoutMs = Number(o.timeoutMs || process.env.HUB_TRANSPORT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = 15000;
  var startedAt = Date.now();
  // Cycle #0148: a publish to a LOOPBACK hub url talks to a LOCAL FAKE Hub
  // (the validation scripts and the test suite), so it is a SIMULATION and
  // never real Hub traffic. Its metric row must land in the TEST file,
  // otherwise every validation run appends a fake failure to the production
  // telemetry file and the production Hub looks broken (count=200 ok=192
  // failed=8 while every real Hub call answered 200).
  var metricsModule = require('./metrics');
  var metricOrigin = metricsModule.isLoopbackUrl(hubUrl) ? 'test' : null;
  var record = metricsModule.taskMetricRecorder('hub_publish', null, metricOrigin ? { origin: metricOrigin } : null);
  // Cycle #0135 (Hub asset sha256:c078096fc7b5849be9b106c3de49f4f93367e555bbe70f09805ee8b160b146d9):
  // the publish was the LAST Hub A2A POST still using a single raw fetch(). A
  // transient 5xx / 429 / connection reset lost the publish outright, the
  // per-host circuit breaker could not fail fast while the Hub was degraded
  // (every publish burned the full timeout) and the metric hardcoded
  // retry_count: 0. It now joins the shared policy of src/gep/retry.js and
  // reports the REAL retry count. The publish contract itself is unchanged.
  var retryInfo = { retryCount: 0 };
  var retryOpts = {
    timeoutMs: timeoutMs,
    label: 'hub_publish',
    timeoutReason: 'hub_transport_timeout',
    // Our own timeout is NOT retryable: retry.js classifies an abort as
    // transient ('timeout'), which would multiply the publish deadline by the
    // attempt count. 5xx / 429 / network errors stay retryable.
    isTransient: isHubPublishTransient,
    onComplete: function (info) { retryInfo.retryCount = Number(info && info.retryCount) || 0; },
  };
  if (typeof o.fetchImpl === 'function') retryOpts.fetchImpl = o.fetchImpl;
  return fetchWithRetry(endpoint, {
    method: 'POST',
    headers: buildHubHeaders(),
    body: body,
  }, retryOpts)
    .then(function (res) {
      // The Hub answers 4xx when the payload violates its contract (for
      // example blast_radius.files must be >= 1). Reading the body without
      // checking res.ok turned every rejection into ok:true, so a refused
      // publish was logged as a success. The status is the error boundary.
      return res.text().then(function (raw) {
        var bodyText = String(raw == null ? '' : raw);
        var data = null;
        var parsed = false;
        if (bodyText.trim()) {
          try { data = JSON.parse(bodyText); parsed = true; } catch (e) { parsed = false; }
        }
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            error: extractHubError(data, bodyText, res.statusText),
            response: parsed ? data : { raw: bodyText.slice(0, 1000) },
          };
        }
        if (!parsed) {
          return {
            ok: false,
            status: res.status,
            error: 'invalid_json_response',
            response: { raw: bodyText.slice(0, 1000) },
          };
        }
        return { ok: true, response: data, status: res.status };
      });
    })
    .catch(function (err) { return mapHubPublishError(err); })
    .then(function (result) {
      // duration_ms is the real latency of the whole call (retries included) and
      // retry_count is the real number of retries, not a hardcoded 0.
      var elapsed = Date.now() - startedAt;
      record({ ok: !!result.ok, status: result.status, durationMs: elapsed > 0 ? elapsed : 1, retryCount: retryInfo.retryCount, error: result.error || null });
      return result;
    });
}

function httpTransportReceive(opts) {
  var hubUrl = (opts && opts.hubUrl) || process.env.A2A_HUB_URL;
  if (!hubUrl) return Promise.resolve([]);
  var assetType = (opts && opts.assetType) || null;
  var signals = (opts && Array.isArray(opts.signals)) ? opts.signals : null;
  var fetchMsg = buildFetch({ assetType: assetType, signals: signals });
  var endpoint = hubUrl.replace(/\/+$/, '') + '/a2a/fetch';
  var timeoutMs = Number((opts && opts.timeoutMs) || process.env.HUB_TRANSPORT_RECEIVE_TIMEOUT_MS || process.env.HUB_TRANSPORT_TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = 10000;
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort('hub_transport_timeout'); }, timeoutMs);
  return fetch(endpoint, {
    method: 'POST',
    headers: buildHubHeaders(),
    body: JSON.stringify(fetchMsg),
    signal: controller.signal,
  })
    .then(function (res) { return res.json(); })
    .then(function (data) {
      if (data && data.payload && Array.isArray(data.payload.results)) {
        return data.payload.results;
      }
      return [];
    })
    .then(function (result) { clearTimeout(timer); return result; })
    .catch(function (err) { clearTimeout(timer); return { ok: false, error: controller.signal.aborted ? 'hub_transport_timeout' : String((err && err.message) || err), results: [] }; });
}

function httpTransportList() {
  return ['http'];
}

// --- Heartbeat ---

var _heartbeatTimer = null;
var _heartbeatStartedAt = null;
var _heartbeatConsecutiveFailures = 0;
var _heartbeatTotalSent = 0;
var _heartbeatTotalFailed = 0;
var _latestAvailableWork = [];
var _latestOverdueTasks = [];
var _pendingCommitmentUpdates = [];
var _cachedHubNodeSecret = null;
var _heartbeatIntervalMs = 0;
var _heartbeatRunning = false;
var _heartbeatNextDelayMs = 0;

var NODE_SECRET_FILE = path.join(NODE_ID_DIR, 'node_secret');

function _loadPersistedNodeSecret() {
  try {
    if (fs.existsSync(NODE_SECRET_FILE)) {
      var s = fs.readFileSync(NODE_SECRET_FILE, 'utf8').trim();
      if (s && /^[a-f0-9]{64}$/i.test(s)) return s;
    }
  } catch {}
  return null;
}

function _persistNodeSecret(secret) {
  try {
    if (!fs.existsSync(NODE_ID_DIR)) {
      fs.mkdirSync(NODE_ID_DIR, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(NODE_SECRET_FILE, secret, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

function getHubUrl() {
  return process.env.A2A_HUB_URL || process.env.EVOMAP_HUB_URL || '';
}

function buildHubHeaders() {
  var headers = { 'Content-Type': 'application/json' };
  var secret = getHubNodeSecret();
  if (secret) headers['Authorization'] = 'Bearer ' + secret;
  return headers;
}

function sendHelloToHub() {
  var hubUrl = getHubUrl();
  if (!hubUrl) return Promise.resolve({ ok: false, error: 'no_hub_url' });

  var endpoint = hubUrl.replace(/\/+$/, '') + '/a2a/hello';
  var nodeId = getNodeId();
  var msg = buildHello({ nodeId: nodeId, capabilities: {} });
  msg.sender_id = nodeId;

  return fetch(endpoint, {
    method: 'POST',
    headers: buildHubHeaders(),
    body: JSON.stringify(msg),
    signal: AbortSignal.timeout(15000),
  })
    .then(function (res) { return res.json(); })
    .then(function (data) {
      var secret = (data && data.payload && data.payload.node_secret)
        || (data && data.node_secret)
        || null;
      if (secret && /^[a-f0-9]{64}$/i.test(secret)) {
        _cachedHubNodeSecret = secret;
        _persistNodeSecret(secret);
      }
      return { ok: true, response: data };
    })
    .catch(function (err) { return { ok: false, error: err.message }; });
}

function getHubNodeSecret() {
  if (_cachedHubNodeSecret) return _cachedHubNodeSecret;
  var persisted = _loadPersistedNodeSecret();
  if (persisted) {
    _cachedHubNodeSecret = persisted;
    return persisted;
  }
  return null;
}

function _scheduleNextHeartbeat(delayMs) {
  if (!_heartbeatRunning) return;
  if (_heartbeatTimer) clearTimeout(_heartbeatTimer);
  var delay = delayMs || _heartbeatIntervalMs;
  // The scheduled delay stays observable, so a test can prove that a rate
  // limited Hub really pushes the next heartbeat further into the future.
  _heartbeatNextDelayMs = delay;
  _heartbeatTimer = setTimeout(function () {
    if (!_heartbeatRunning) return;
    sendHeartbeat().catch(function () {});
    _scheduleNextHeartbeat();
  }, delay);
  if (_heartbeatTimer.unref) _heartbeatTimer.unref();
}

// ---------------------------------------------------------------------------
// Hub heartbeat transport (cycle #0136)
// ---------------------------------------------------------------------------
// The heartbeat is the highest-frequency outbound Hub call in the process
// (default interval: 6 minutes). It used a bare fetch() with ONE attempt and
// ONE timeout, so a single transient network error / HTTP 5xx / 429 silently
// dropped that heartbeat: the node looked dead to the Hub and its task
// assignments could lapse. It now joins the shared policy of src/gep/retry.js
// (bounded full-jitter backoff + per-host circuit breaker) that the Hub review
// submission joined in cycle #0133 and the A2A publish joined in cycle #0135.
//
// 'cache + batch' does NOT apply here: the heartbeat is a POST that carries
// live node state and its body already batches the commitment updates.

// Retryable for the heartbeat: 5xx, 429 and network errors. Our OWN timeout is
// not retryable - it already burned the whole per-call budget, and retrying it
// would multiply the heartbeat deadline by the attempt count.
function isHubHeartbeatTransient(err) {
  var cls = classifyError(err);
  if (cls.reason === 'timeout') return false;
  return cls.transient;
}

// Did the failure come from OUR timeout (and not from a network timeout)?
function isHubHeartbeatTimeout(err) {
  if (err === 'hub_transport_timeout') return true;
  if (!err || typeof err !== 'object') return false;
  if (err.reason === 'hub_transport_timeout') return true;
  return String(err.message || '').indexOf('hub_transport_timeout') !== -1;
}

function sendHeartbeat(opts) {
  var o = opts || {};
  var hubUrl = o.hubUrl || getHubUrl();
  if (!hubUrl) return Promise.resolve({ ok: false, error: 'no_hub_url' });

  var endpoint = hubUrl.replace(/\/+$/, '') + '/a2a/heartbeat';
  var nodeId = getNodeId();
  var bodyObj = {
    node_id: nodeId,
    sender_id: nodeId,
    version: PROTOCOL_VERSION,
    uptime_ms: _heartbeatStartedAt ? Date.now() - _heartbeatStartedAt : 0,
    timestamp: new Date().toISOString(),
  };

  if (!bodyObj.meta) bodyObj.meta = {};

  if (process.env.WORKER_ENABLED === '1') {
    var domains = (process.env.WORKER_DOMAINS || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    bodyObj.meta.worker_enabled = true;
    bodyObj.meta.worker_domains = domains;
    bodyObj.meta.max_load = Math.max(1, Number(process.env.WORKER_MAX_LOAD) || 5);
  }

  if (_pendingCommitmentUpdates.length > 0) {
    bodyObj.meta.commitment_updates = _pendingCommitmentUpdates.splice(0);
  }

  var body = JSON.stringify(bodyObj);

  _heartbeatTotalSent++;

  // Cycle #0136 (Hub asset sha256:4b1373ca0d011133a375efb29bfb93dff4fd71ae57639e4df727fc91ee022bc1):
  // the heartbeat joins the shared retry / circuit breaker / latency policy.
  var timeoutMs = Number.isFinite(Number(o.timeoutMs)) && Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 10000;
  var record = require('./metrics').taskMetricRecorder('hub_heartbeat');
  var retryOpts = {
    timeoutMs: timeoutMs,
    label: 'hub_heartbeat',
    // Our own timeout is NOT retryable: it already burned the whole per-call
    // budget, so retrying it would multiply the heartbeat deadline.
    timeoutReason: 'hub_transport_timeout',
    isTransient: isHubHeartbeatTransient,
    onComplete: record,
  };
  if (typeof o.fetchImpl === 'function') retryOpts.fetchImpl = o.fetchImpl;

  return fetchWithRetry(endpoint, {
    method: 'POST',
    headers: buildHubHeaders(),
    body: body,
  }, retryOpts)
    .then(function (res) {
      return res.json().then(function (data) { return { res: res, data: data }; });
    })
    .then(function (parsed) {
      var res = parsed.res;
      var data = parsed.data;
      var status = (res && res.status !== undefined && res.status !== null) ? res.status : null;
      // A permanent Hub rejection (a 4xx the retry layer did not retry) must
      // not walk the success path: the Hub refused the heartbeat.
      if (res && res.ok === false) {
        var hubError = (data && (data.error || data.status)) || ('http_' + status);
        return { ok: false, error: String(hubError), status: status };
      }
      if (data && (data.error === 'rate_limited' || data.status === 'rate_limited')) {
        var retryMs = Number(data.retry_after_ms) || 0;
        var policy = data.policy || {};
        var windowMs = Number(policy.window_ms) || 0;
        var backoff = retryMs > 0 ? retryMs + 5000 : (windowMs > 0 ? windowMs + 5000 : _heartbeatIntervalMs);
        if (backoff > _heartbeatIntervalMs) {
          console.warn('[Heartbeat] Rate limited by hub. Next attempt in ' + Math.round(backoff / 1000) + 's. ' +
            'Consider increasing HEARTBEAT_INTERVAL_MS to >= ' + (windowMs || backoff) + 'ms.');
          _scheduleNextHeartbeat(backoff);
        }
        return { ok: false, error: 'rate_limited', retryMs: backoff };
      }
      if (data && data.status === 'unknown_node') {
        console.warn('[Heartbeat] Node not registered on hub. Sending hello to re-register...');
        return sendHelloToHub().then(function (helloResult) {
          if (helloResult.ok) {
            console.log('[Heartbeat] Re-registered with hub successfully.');
            _heartbeatConsecutiveFailures = 0;
          } else {
            console.warn('[Heartbeat] Re-registration failed: ' + (helloResult.error || 'unknown'));
          }
          return { ok: helloResult.ok, response: data, reregistered: helloResult.ok };
        });
      }
      if (Array.isArray(data.available_work)) {
        _latestAvailableWork = data.available_work;
      }
      if (Array.isArray(data.overdue_tasks) && data.overdue_tasks.length > 0) {
        _latestOverdueTasks = data.overdue_tasks;
        console.warn('[Commitment] ' + data.overdue_tasks.length + ' overdue task(s) detected via heartbeat.');
      }
      _heartbeatConsecutiveFailures = 0;
      try {
        var logPath = getEvolverLogPath();
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        var now = new Date();
        try {
          fs.utimesSync(logPath, now, now);
        } catch (e) {
          if (e && e.code === 'ENOENT') {
            try {
              var fd = fs.openSync(logPath, 'a');
              fs.closeSync(fd);
              fs.utimesSync(logPath, now, now);
            } catch (innerErr) {
              console.warn('[Heartbeat] Failed to create evolver_loop.log: ' + innerErr.message);
            }
          } else {
            console.warn('[Heartbeat] Failed to touch evolver_loop.log: ' + e.message);
          }
        }
      } catch (outerErr) {
        console.warn('[Heartbeat] Failed to ensure evolver_loop.log: ' + outerErr.message);
      }
      return { ok: true, response: data };
    })
    .catch(function (err) {
      _heartbeatConsecutiveFailures++;
      _heartbeatTotalFailed++;
      var message = String((err && err.message) || err);
      if (_heartbeatConsecutiveFailures === 3) {
        console.warn('[Heartbeat] 3 consecutive failures. Network issue? Last error: ' + message);
      } else if (_heartbeatConsecutiveFailures === 10) {
        console.warn('[Heartbeat] 10 consecutive failures. Hub may be unreachable. (' + message + ')');
      } else if (_heartbeatConsecutiveFailures % 50 === 0) {
        console.warn('[Heartbeat] ' + _heartbeatConsecutiveFailures + ' consecutive failures. (' + message + ')');
      }
      // Our own timeout stays a resolved, recognizable failure: the promise
      // never rejects and the caller can tell it apart from a Hub answer.
      if (isHubHeartbeatTimeout(err)) return { ok: false, error: 'hub_transport_timeout' };
      var status = (err && typeof err === 'object' && Number.isFinite(Number(err.status))) ? Number(err.status) : null;
      if (status === 429) {
        // The Hub rate limited this node and the retries ran out: keep the
        // anti-hammer backoff that the rate_limited body path applies.
        var retryAfterMs = parseRetryAfter(err.headers && typeof err.headers.get === 'function' ? err.headers.get('retry-after') : null);
        var backoff = (retryAfterMs !== null ? retryAfterMs + 5000 : 0) || _heartbeatIntervalMs || 360000;
        if (backoff > 0) _scheduleNextHeartbeat(backoff);
        return { ok: false, error: 'rate_limited', retryMs: backoff };
      }
      return { ok: false, error: message };
    });
}

function getLatestAvailableWork() {
  return _latestAvailableWork;
}

function consumeAvailableWork() {
  var work = _latestAvailableWork;
  _latestAvailableWork = [];
  return work;
}

function getOverdueTasks() {
  return _latestOverdueTasks;
}

function consumeOverdueTasks() {
  var tasks = _latestOverdueTasks;
  _latestOverdueTasks = [];
  return tasks;
}

/**
 * Queue a commitment deadline update to be sent with the next heartbeat.
 * @param {string} taskId
 * @param {string} deadlineIso - ISO-8601 deadline
 * @param {boolean} [isAssignment] - true if this is a WorkAssignment
 */
function queueCommitmentUpdate(taskId, deadlineIso, isAssignment) {
  if (!taskId || !deadlineIso) return;
  _pendingCommitmentUpdates.push({
    task_id: taskId,
    deadline: deadlineIso,
    assignment: !!isAssignment,
  });
}

function startHeartbeat(intervalMs) {
  if (_heartbeatRunning) return;
  _heartbeatIntervalMs = intervalMs || Number(process.env.HEARTBEAT_INTERVAL_MS) || 360000; // default 6min
  _heartbeatStartedAt = Date.now();
  _heartbeatRunning = true;

  sendHelloToHub().then(function (r) {
    if (r.ok) console.log('[Heartbeat] Registered with hub. Node: ' + getNodeId());
    else console.warn('[Heartbeat] Hello failed (will retry via heartbeat): ' + (r.error || 'unknown'));
  }).catch(function () {}).then(function () {
    if (!_heartbeatRunning) return;
    // First heartbeat after hello completes, with enough gap to avoid rate limit
    _scheduleNextHeartbeat(Math.max(30000, _heartbeatIntervalMs));
  });
}

function stopHeartbeat() {
  _heartbeatRunning = false;
  if (_heartbeatTimer) {
    clearTimeout(_heartbeatTimer);
    _heartbeatTimer = null;
  }
}

// Observable schedule of the next heartbeat (used by the retry tests).
function getHeartbeatSchedule() {
  return {
    running: _heartbeatRunning,
    intervalMs: _heartbeatIntervalMs,
    nextDelayMs: _heartbeatNextDelayMs,
  };
}

function getHeartbeatStats() {
  return {
    running: _heartbeatRunning,
    uptimeMs: _heartbeatStartedAt ? Date.now() - _heartbeatStartedAt : 0,
    totalSent: _heartbeatTotalSent,
    totalFailed: _heartbeatTotalFailed,
    consecutiveFailures: _heartbeatConsecutiveFailures,
  };
}

// --- Transport registry ---

var transports = {
  file: {
    send: fileTransportSend,
    receive: fileTransportReceive,
    list: fileTransportList,
  },
  http: {
    send: httpTransportSend,
    receive: httpTransportReceive,
    list: httpTransportList,
  },
};

function getTransport(name) {
  var n = String(name || process.env.A2A_TRANSPORT || 'file').toLowerCase();
  var t = transports[n];
  if (!t) throw new Error('Unknown A2A transport: ' + n + '. Available: ' + Object.keys(transports).join(', '));
  return t;
}

function registerTransport(name, impl) {
  if (!name || typeof name !== 'string') throw new Error('transport name required');
  if (!impl || typeof impl.send !== 'function' || typeof impl.receive !== 'function') {
    throw new Error('transport must implement send() and receive()');
  }
  transports[name] = impl;
}

module.exports = {
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  VALID_MESSAGE_TYPES,
  getNodeId,
  buildMessage,
  buildHello,
  buildPublish,
  buildPublishBundle,
  buildFetch,
  buildReport,
  buildDecision,
  buildRevoke,
  isValidProtocolMessage,
  unwrapAssetFromMessage,
  getTransport,
  registerTransport,
  fileTransportSend,
  fileTransportReceive,
  fileTransportList,
  httpTransportSend,
  httpTransportReceive,
  httpTransportList,
  sendHeartbeat,
  sendHelloToHub,
  startHeartbeat,
  getHeartbeatSchedule,
  stopHeartbeat,
  getHeartbeatStats,
  getLatestAvailableWork,
  consumeAvailableWork,
  getOverdueTasks,
  consumeOverdueTasks,
  queueCommitmentUpdate,
  getHubNodeSecret,
  buildHubHeaders,
};
