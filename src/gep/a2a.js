const fs = require('fs');
const { readAllEvents } = require('./assetStore');
const { computeAssetId, SCHEMA_VERSION } = require('./contentHash');
const { unwrapAssetFromMessage } = require('./a2aProtocol');

function nowIso() { return new Date().toISOString(); }

function isAllowedA2AAsset(obj) {
  if (!obj || typeof obj !== 'object') return false;
  var t = obj.type;
  return t === 'Gene' || t === 'Capsule' || t === 'EvolutionEvent';
}

function safeNumber(x, fallback) {
  if (fallback === undefined) fallback = null;
  var n = Number(x);
  return Number.isFinite(n) ? n : fallback;
}

function getBlastRadiusLimits() {
  var maxFiles = safeNumber(process.env.A2A_MAX_FILES, 5);
  var maxLines = safeNumber(process.env.A2A_MAX_LINES, 200);
  return {
    maxFiles: Number.isFinite(maxFiles) ? maxFiles : 5,
    maxLines: Number.isFinite(maxLines) ? maxLines : 200,
  };
}

// The UPPER bound of the COMMITTED DIFF (how many files / lines the cycle that
// the capsule documents changed).
//
// Cycle #0146: this is NOT a broadcast bound and it no longer gates the
// broadcast. The gate used to compare blast_radius.lines (the size of the
// COMMITTED code change) against A2A_MAX_LINES=200, while a production cycle
// legitimately changes 200..900 lines (a source file + a test file + a
// validation script). The lines<=200 branch was therefore unreachable for the
// ENTIRE production distribution: since 2026-11-20 every capsule was skipped
// with reason "not_broadcast_eligible" (32 consecutive asset_publish_skip rows,
// 0 publishes) and the Hub publish path was dead.
//
// It stays exported as a diagnostic helper (the diff size is still worth
// reporting) and keeps its upper-bound-only semantics, but the decision to
// broadcast is made by getCapsuleBroadcastBlocker() below.
function isBlastRadiusSafe(blastRadius) {
  var lim = getBlastRadiusLimits();
  var files = blastRadius && Number.isFinite(Number(blastRadius.files)) ? Math.max(0, Number(blastRadius.files)) : 0;
  var lines = blastRadius && Number.isFinite(Number(blastRadius.lines)) ? Math.max(0, Number(blastRadius.lines)) : 0;
  return files <= lim.maxFiles && lines <= lim.maxLines;
}

// Lower bound of the Hub blast-radius contract.
//
// The Hub rejects every capsule whose blast_radius.files is not >= 1 with
// "capsule_blast_radius_files_must_be_positive". isBlastRadiusSafe() only
// enforces the UPPER bound, so a 0-file radius used to pass locally and the
// publish path shipped a payload the Hub always refuses.
//
// This function is the SINGLE home of the lower bound: every publish-eligibility
// path must use it, so the rule cannot drift between independent copies.
function hasPositiveBlastRadius(blastRadius) {
  if (!blastRadius || typeof blastRadius !== 'object') return false;
  var files = Number(blastRadius.files);
  if (!Number.isFinite(files) || files < 1) return false;
  var lines = Number(blastRadius.lines);
  if (Number.isFinite(lines) && lines < 0) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Cycle #0146: the broadcast gate bounds the PAYLOAD that is broadcast.
//
// The cap that is enforced now describes the payload that is actually sent to
// the Hub (the serialized Gene+Capsule JSON bundle), measured in bytes. It is
// NOT the size of the committed code change the capsule documents: that
// comparison was a category error (a 2 KB bundle was refused because the
// commit it describes touched 894 lines) and it rejected 100% of the
// production capsules.
//
// The Hub's documented contract for a publish is the LOWER bound only
// (blast_radius.files >= 1). That rule stays enforced on every publish path
// and keeps a single home: hasPositiveBlastRadius() above.
// ---------------------------------------------------------------------------

function getBroadcastPayloadLimits() {
  var maxBytes = safeNumber(process.env.A2A_MAX_PAYLOAD_BYTES, 65536);
  return { maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 65536 };
}

function measureBroadcastPayloadBytes(payload) {
  if (payload === undefined || payload === null) return 0;
  var json;
  try { json = JSON.stringify(payload); } catch (e) { return Infinity; }
  if (typeof json !== 'string') return Infinity;
  return Buffer.byteLength(json, 'utf8');
}

function isBroadcastPayloadWithinLimits(payload, opts) {
  var lim = getBroadcastPayloadLimits();
  return measureBroadcastPayloadBytes(payload) <= lim.maxBytes;
}

// The distinct blockers of the broadcast gate. Each one is recorded verbatim
// as the asset_publish_skip reason, so an operator can see WHY a publish was
// skipped instead of a single generic "not_broadcast_eligible".
var BROADCAST_BLOCKERS = {
  NOT_ELIGIBLE: 'not_broadcast_eligible',
  BLAST_RADIUS_NOT_POSITIVE: 'capsule_blast_radius_files_must_be_positive',
  SCORE_BELOW_THRESHOLD: 'capsule_score_below_threshold',
  STREAK_BELOW_THRESHOLD: 'capsule_success_streak_below_threshold',
  PAYLOAD_TOO_LARGE: 'capsule_broadcast_payload_too_large',
};

// Returns the blocker that prevents the capsule from being broadcast, or null
// when it may be broadcast. The order matters: the Hub contract (the
// blast-radius lower bound) is reported first, so a capsule the Hub would
// refuse is always recorded with the exact Hub error code.
function getCapsuleBroadcastBlocker(capsule, opts) {
  if (!opts) opts = {};
  if (!capsule || capsule.type !== 'Capsule') return BROADCAST_BLOCKERS.NOT_ELIGIBLE;
  var blast = capsule.blast_radius || (capsule.outcome && capsule.outcome.blast_radius) || null;
  // Hub contract lower bound: blast_radius.files >= 1 (single home for the rule).
  if (!hasPositiveBlastRadius(blast)) return BROADCAST_BLOCKERS.BLAST_RADIUS_NOT_POSITIVE;
  var score = capsule.outcome && capsule.outcome.score != null ? safeNumber(capsule.outcome.score, null) : null;
  if (score == null || score < 0.7) return BROADCAST_BLOCKERS.SCORE_BELOW_THRESHOLD;
  var events = Array.isArray(opts.events) ? opts.events : readEvolutionEvents();
  var streak = (opts.streak != null && Number.isFinite(Number(opts.streak)))
    ? Number(opts.streak)
    : computeCapsuleSuccessStreak({ capsuleId: capsule.id, events: events });
  if (streak < 2) return BROADCAST_BLOCKERS.STREAK_BELOW_THRESHOLD;
  // The bound that describes the broadcast: the serialized size of the payload
  // that is actually sent. opts.payload is the built bundle when the caller
  // already has it; otherwise the capsule itself is the measured payload.
  var payload = opts.payload != null ? opts.payload : capsule;
  if (!isBroadcastPayloadWithinLimits(payload)) return BROADCAST_BLOCKERS.PAYLOAD_TOO_LARGE;
  return null;
}

function clamp01(n) {
  var x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

function lowerConfidence(asset, opts) {
  if (!opts) opts = {};
  var factor = Number.isFinite(Number(opts.factor)) ? Number(opts.factor) : 0.6;
  var receivedFrom = opts.source || 'external';
  var receivedAt = opts.received_at || nowIso();
  var cloned = JSON.parse(JSON.stringify(asset || {}));
  if (!isAllowedA2AAsset(cloned)) return null;
  if (cloned.type === 'Capsule') {
    if (typeof cloned.confidence === 'number') cloned.confidence = clamp01(cloned.confidence * factor);
    else if (cloned.confidence != null) cloned.confidence = clamp01(Number(cloned.confidence) * factor);
  }
  if (!cloned.a2a || typeof cloned.a2a !== 'object') cloned.a2a = {};
  cloned.a2a.status = 'external_candidate';
  cloned.a2a.source = receivedFrom;
  cloned.a2a.received_at = receivedAt;
  cloned.a2a.confidence_factor = factor;
  if (!cloned.schema_version) cloned.schema_version = SCHEMA_VERSION;
  if (!cloned.asset_id) { try { cloned.asset_id = computeAssetId(cloned); } catch (e) {} }
  return cloned;
}

function readEvolutionEvents() {
  var events = readAllEvents();
  return Array.isArray(events) ? events.filter(function (e) { return e && e.type === 'EvolutionEvent'; }) : [];
}

function normalizeEventsList(events) {
  return Array.isArray(events) ? events : [];
}

function computeCapsuleSuccessStreak(params) {
  var capsuleId = params.capsuleId;
  var events = params.events;
  var id = capsuleId ? String(capsuleId) : '';
  if (!id) return 0;
  var list = normalizeEventsList(events || readEvolutionEvents());
  var streak = 0;
  for (var i = list.length - 1; i >= 0; i--) {
    var ev = list[i];
    if (!ev || ev.type !== 'EvolutionEvent') continue;
    if (!ev.capsule_id || String(ev.capsule_id) !== id) continue;
    var st = ev.outcome && ev.outcome.status ? String(ev.outcome.status) : 'unknown';
    if (st === 'success') streak += 1; else break;
  }
  return streak;
}

// The broadcast gate. It is implemented by getCapsuleBroadcastBlocker() so
// the DECISION and the REASON can never drift apart: the publish path records
// the blocker verbatim as the asset_publish_skip reason.
function isCapsuleBroadcastEligible(capsule, opts) {
  return getCapsuleBroadcastBlocker(capsule, opts) === null;
}

function exportEligibleCapsules(params) {
  if (!params) params = {};
  var list = Array.isArray(params.capsules) ? params.capsules : [];
  var evs = Array.isArray(params.events) ? params.events : readEvolutionEvents();
  var eligible = list.filter(function (c) { return isCapsuleBroadcastEligible(c, { events: evs }); });
  for (var i = 0; i < eligible.length; i++) {
    var c = eligible[i];
    if (!c.schema_version) c.schema_version = SCHEMA_VERSION;
    if (!c.asset_id) { try { c.asset_id = computeAssetId(c); } catch (e) {} }
  }
  return eligible;
}

function isGeneBroadcastEligible(gene) {
  if (!gene || gene.type !== 'Gene') return false;
  if (!gene.id || typeof gene.id !== 'string') return false;
  if (!Array.isArray(gene.strategy) || gene.strategy.length === 0) return false;
  if (!Array.isArray(gene.validation) || gene.validation.length === 0) return false;
  return true;
}

function exportEligibleGenes(params) {
  if (!params) params = {};
  var list = Array.isArray(params.genes) ? params.genes : [];
  var eligible = list.filter(function (g) { return isGeneBroadcastEligible(g); });
  for (var i = 0; i < eligible.length; i++) {
    var g = eligible[i];
    if (!g.schema_version) g.schema_version = SCHEMA_VERSION;
    if (!g.asset_id) { try { g.asset_id = computeAssetId(g); } catch (e) {} }
  }
  return eligible;
}

function parseA2AInput(text) {
  var raw = String(text || '').trim();
  if (!raw) return [];
  try {
    var maybe = JSON.parse(raw);
    if (Array.isArray(maybe)) {
      return maybe.map(function (item) { return unwrapAssetFromMessage(item) || item; }).filter(Boolean);
    }
    if (maybe && typeof maybe === 'object') {
      var unwrapped = unwrapAssetFromMessage(maybe);
      return unwrapped ? [unwrapped] : [maybe];
    }
  } catch (e) {}
  var lines = raw.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
  var items = [];
  for (var i = 0; i < lines.length; i++) {
    try {
      var obj = JSON.parse(lines[i]);
      var uw = unwrapAssetFromMessage(obj);
      items.push(uw || obj);
    } catch (e) { continue; }
  }
  return items;
}

function readTextIfExists(filePath) {
  try {
    if (!filePath) return '';
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf8');
  } catch { return ''; }
}

module.exports = {
  isAllowedA2AAsset, lowerConfidence, isBlastRadiusSafe, hasPositiveBlastRadius,
  computeCapsuleSuccessStreak, isCapsuleBroadcastEligible,
  getCapsuleBroadcastBlocker, BROADCAST_BLOCKERS,
  getBroadcastPayloadLimits, measureBroadcastPayloadBytes, isBroadcastPayloadWithinLimits,
  exportEligibleCapsules, isGeneBroadcastEligible,
  exportEligibleGenes, parseA2AInput, readTextIfExists,
};
