// ---------------------------------------------------------------------------
// stagnationGuard -- turn the plateau / redundancy signals into a verdict.
//
// Adapted from the Hub asset matched in cycle #0092:
//   sha256:e8b9eca2159a6bb09354917e6484f8999bad4e52179560bb7d8dd97d8e6734d5
//   ("hashRef": AbortController hard timeout + zod validation middleware +
//    exponential backoff retry + a stable_success_plateau detector that
//    freezes stalled evolution loops + task metrics).
//
// Deliberately NOT copied from that asset:
//   * its zod validation middleware -- this repo hosts no inbound HTTP server
//     and zod is not a dependency (no new npm dependency is allowed here).
//   * its own AbortController + exponential backoff layer -- src/gep/retry.js
//     already owns the per-attempt timeout and the backoff for every Hub
//     call; a second retry layer would be a duplicate, not an improvement.
//
// What IS landed here (the two parts the asset has and this repo does not):
//   1. detectPlateau(history)      -> stable_success_plateau detection over the
//      real per-cycle evolution history (assets/gep/events.jsonl).
//   2. detectRedundantAsset(assetId) -> "the matched Hub asset is already in
//      the tree": rewriting a byte-identical file is an empty cycle (the
//      operator hit exactly this on cycle #0091).
//   3. guard(history, assetId)    -> the combined verdict the runner records.
//
// Every function in this module is pure and dependency-free: no network, no
// writes, no state. Reading files is allowed and required by the redundant
// asset scan.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

// Cycle #0144: the GEP ledger is a SECOND source of landing records. The
// ledger (assets/gep/events.jsonl) is the only file in this repository above
// the scan's size cap, so the tree walk skips it -- and it is exactly where
// this repository records "reused_asset_id" for every Hub asset it landed.
const landedLedger = require('./landedAssetLedger');

const DEFAULT_WINDOW = 20;
const DEFAULT_MIN_CYCLES = 5;
const DEFAULT_VARIANCE_THRESHOLD = 0.01;
const DEFAULT_MAX_SCAN_FILES = 4000;

// --- scale-free dispersion (cycle #0116) ------------------------------------
//
// BAND MATH: a successful cycle's outcome.score is clamped into [0.78, 0.95]
// by computeOutcomeScore() in src/gep/solidify.js (OUTCOME_SCORE_SUCCESS_MIN /
// OUTCOME_SCORE_SUCCESS_MAX). The largest variance any set of values inside
// that band can have is (0.95 - 0.78)^2 / 4 = 0.007225 -- BELOW the 0.01
// variance threshold. So the branch "variance >= threshold ->
// variance_above_threshold" was UNREACHABLE in production: every history
// with enough consecutive successes was reported as stalled /
// stable_success_plateau, no matter how much the scores actually differed.
// The verdict was a constant, carried no information, and the selector's
// stagnation directive force-selected an INNOVATE gene on every cycle.
//
// The fix is a scale-free measure of the same tail:
//   relativeSpread = (max - min) / mean
// It is dimensionless, so it compares like with like no matter where the
// scores sit inside the band: identical scores -> 0, a visibly moving tail ->
// a clearly positive value.
const DEFAULT_PLATEAU_RELATIVE_SPREAD = 0.01;
// The recorded score is quantised: ONE 0.01 step on a ~0.91 base is a relative
// spread of ~0.011, which is recording noise rather than real dispersion. The
// comparison therefore carries a small dead band, so a single quantisation
// step stays inside the plateau band while a genuine spread (0.02 on a 0.92
// base -> ~0.022) falls outside it.
const PLATEAU_SPREAD_DEADBAND = 0.002;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'coverage', '.cache', '.pytest_cache', 'logs', 'cache']);
const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.tar', '.tgz', '.bz2', '.xz', '.mp3', '.mp4', '.mov', '.avi', '.woff', '.woff2', '.ttf', '.eot', '.so', '.dll', '.exe', '.bin', '.pyc', '.sqlite', '.db']);

// --- success metric --------------------------------------------------------
//
// The plateau rule needs one number per cycle. The metric chosen here is the
// per-cycle outcome.score that every EvolutionEvent already carries
// (assets/gep/events.jsonl -> outcome.score, 0..1).
//
// Why outcome.score and not something else:
//   * blast_radius.lines measures how big the change was, not how good it was
//     -- a plateau of 5 huge-but-identical cycles would look "varied".
//   * a normalized line-count metric would measure the same thing.
//   * outcome.score is written by solidify on every cycle, success or fail,
//     so it is the only metric that exists for the full history window and
//     it is directly comparable across cycles (same 0..1 scale).
// The variance threshold (< 0.01) therefore means: the cycles are not just
// succeeding, they are succeeding by the exact same amount.

function isEvolutionEvent(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'EvolutionEvent') return true;
  return !!entry.outcome && typeof entry.outcome === 'object';
}

function readOutcome(entry) {
  const outcome = entry && entry.outcome && typeof entry.outcome === 'object' ? entry.outcome : null;
  const status = outcome && typeof outcome.status === 'string' ? outcome.status.toLowerCase() : null;
  const raw = outcome ? Number(outcome.score) : NaN;
  const score = Number.isFinite(raw) ? raw : null;
  return {
    status: status,
    score: score,
    success: status === 'success'
  };
}

function varianceOf(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const mean = values.reduce(function (acc, v) { return acc + v; }, 0) / values.length;
  return values.reduce(function (acc, v) { return acc + (v - mean) * (v - mean); }, 0) / values.length;
}

/**
 * Scale-free dispersion of a sample: (max - min) / mean.
 *
 * Used instead of the absolute variance to decide the plateau verdict: the
 * variance of a production success tail can never reach 0.01 (see the band
 * math above), the relative spread can.
 *
 * @param {number[]} values
 * @returns {number|null} null when the sample is empty or the mean is not > 0
 *                        (the ratio is undefined there).
 */
function relativeSpreadOf(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) continue;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(sum) || !Number.isFinite(min) || !Number.isFinite(max)) return null;
  const mean = sum / values.length;
  if (!(mean > 0)) return null;
  return (max - min) / mean;
}

/**
 * Detect a stable-success plateau in the evolution history.
 *
 * Rule (cycle #0110): the verdict is judged on the SUCCESSFUL TAIL of the
 * window, not on the whole window. Over the last N cycles (default 20):
 *
 *   - fewer than minCycles (default 5) cycles at all -> 'not_enough_cycles'
 *   - fewer than minCycles successful cycles in a row at the tail ->
 *     'recent_failure' (the failure sits inside the last minCycles cycles)
 *   - otherwise the TAIL (the last `consecutive` successful cycles) is
 *     measured. The verdict is 'variance_above_threshold' when the tail
 *     variance reaches the threshold (default 0.01) OR when the scale-free
 *     relative spread (max - min) / mean of the tail exceeds
 *     PLATEAU_RELATIVE_SPREAD (default 0.01, plus a small dead band for the
 *     score quantisation); below both -> 'stable_success_plateau'.
 *
 * Why the relative spread (cycle #0116): a successful cycle's score lives in
 * [0.78, 0.95], so the largest variance any production history can have is
 * (0.95 - 0.78)^2 / 4 = 0.007225 -- below the 0.01 threshold. The variance
 * branch was therefore unreachable and every long success run was reported as
 * a plateau. The relative spread is dimensionless, so it can actually tell
 * "identical scores" apart from "scores that moved".
 *
 * Judging the whole window (the old behaviour) meant that ONE failed cycle
 * anywhere in the last 20 cycles vetoed the verdict forever, so the guard
 * could essentially never report a plateau.
 *
 * @param {Array} history  EvolutionEvent objects (oldest first).
 * @param {object} [opts]  { window, minCycles, varianceThreshold }
 * @returns {{stalled: boolean, reason: string, consecutiveStalled: number,
 *            variance: number|null, varianceComputed: boolean,
 *            relativeSpread: number|null, relativeSpreadComputed: boolean,
 *            window: number, tail: number, failed: number}}
 */
function detectPlateau(history, opts) {
  const o = opts || {};
  const windowSize = Number.isFinite(o.window) && o.window > 0 ? Math.floor(o.window) : DEFAULT_WINDOW;
  const minCycles = Number.isFinite(o.minCycles) && o.minCycles > 0 ? Math.floor(o.minCycles) : DEFAULT_MIN_CYCLES;
  const threshold = Number.isFinite(o.varianceThreshold) ? o.varianceThreshold : DEFAULT_VARIANCE_THRESHOLD;

  const events = (Array.isArray(history) ? history : []).filter(isEvolutionEvent);
  const win = events.slice(-windowSize);

  const result = {
    stalled: false,
    reason: 'no_history',
    consecutiveStalled: 0,
    // A variance is only ever reported when it was MEASURED. Before cycle
    // #0110 this field was initialised to 0 and printed as "variance=0.000000"
    // even when nothing had been computed -- a placeholder that is
    // indistinguishable from a real zero variance.
    variance: null,
    varianceComputed: false,
    // The scale-free dispersion of the same tail. Reported next to the raw
    // variance: the variance alone cannot decide the verdict inside the
    // success band (see the band math at the top of this file).
    relativeSpread: null,
    relativeSpreadComputed: false,
    window: win.length,
    tail: 0,
    failed: 0
  };
  if (win.length === 0) return result;

  // How many successful cycles sit at the tail of the window.
  let consecutive = 0;
  for (let i = win.length - 1; i >= 0; i--) {
    if (!readOutcome(win[i]).success) break;
    consecutive += 1;
  }
  result.consecutiveStalled = consecutive;

  // How many cycles inside the window did NOT succeed. Reported so a human
  // can tell "the window is not all-success" and "the tail is a stable
  // plateau" apart at a glance.
  let failed = 0;
  for (let i = 0; i < win.length; i++) {
    if (!readOutcome(win[i]).success) failed += 1;
  }
  result.failed = failed;

  if (win.length < minCycles) {
    result.reason = 'not_enough_cycles';
    return result;
  }
  if (consecutive < minCycles) {
    // The last minCycles cycles are not all successes -> the failure is
    // genuinely recent, so this is not (yet) a stable-success plateau.
    result.reason = 'recent_failure';
    return result;
  }

  // The TAIL is the successful run at the end of the window: the last
  // `consecutive` events. ONLY the tail is measured.
  //
  // Why (cycle #0110): judging the whole window meant that ONE failed cycle
  // anywhere in the last 20 cycles vetoed the verdict forever, so the guard
  // could never report a plateau in practice. The real ledger had 19
  // successes + 1 failure 9 cycles before the end -> verdict "ok /
  // recent_failure" while the loop was in a stable plateau. An older failure
  // says nothing about how the loop behaves RIGHT NOW.
  const tail = win.slice(-consecutive);
  result.tail = tail.length;

  const scores = [];
  for (let i = 0; i < tail.length; i++) {
    const score = readOutcome(tail[i]).score;
    if (score !== null) scores.push(score);
  }
  if (scores.length < minCycles) {
    result.reason = 'no_score_metric';
    return result;
  }

  result.variance = varianceOf(scores);
  result.varianceComputed = true;

  // The scale-free dispersion of the very same tail.
  result.relativeSpread = relativeSpreadOf(scores);
  result.relativeSpreadComputed = result.relativeSpread !== null;

  // The verdict (cycle #0116). The raw variance is still reported verbatim
  // (it is what the verdict line prints), but it can no longer decide the
  // verdict on its own: inside the success band it is always < 0.01. The
  // relative spread is what makes the 'variance_above_threshold' branch
  // reachable with real production scores.
  const spreadLimit = DEFAULT_PLATEAU_RELATIVE_SPREAD + PLATEAU_SPREAD_DEADBAND;
  const spreadTooWide = result.relativeSpreadComputed && result.relativeSpread > spreadLimit;
  if (result.variance >= threshold || spreadTooWide) {
    result.reason = 'variance_above_threshold';
    return result;
  }

  result.stalled = true;
  result.reason = 'stable_success_plateau';
  return result;
}

function defaultRoot() {
  return path.resolve(__dirname, '..', '..');
}

/**
 * Scan the repo tree for a Hub asset id.
 *
 * True when the matched asset id already appears in the tree: landing it
 * again would rewrite a byte-identical file, i.e. an empty cycle.
 *
 * @param {string} assetId  e.g. "sha256:e8b9eca2..."
 * @param {object} [opts]   { root, maxFiles, maxFileBytes, ignore }
 * @returns {{redundant: boolean, reason: string, paths: string[]}}
 */
// ---------------------------------------------------------------------------
// Landed-asset index (cycle #0134) -- ONE tree walk for MANY asset ids.
// ---------------------------------------------------------------------------
//
// The Hub search path asks the same question for EVERY candidate: "is this
// asset id already present in this repository?". Until cycle #0134 each
// question walked the WHOLE repository tree on its own (readdirSync +
// statSync + read + substring search). Measured on this host on 2026-12-17:
// the Hub returned 20 candidates, selectBest() triggered 20 full-tree scans
// and those scans cost 666 ms out of 1723 ms of hubSearch latency (~39%).
//
// The fix is the "batch" half of the profiled strategy: walk the tree ONCE,
// collect the hits for every id inside that single walk and answer all the
// candidates from that one result. The verdict per candidate does not change
// -- same needles, same skip lists, same size caps, same reasons.
//
// There is still exactly ONE implementation of the scan (scanLandedAssets),
// so detectRedundantAsset() and the batched detectLandedAssets() cannot drift.

/**
 * The files that never count as a landing.
 *
 * The guard's own source and its test/validation fixtures carry asset ids as
 * documentation or as fixtures. A mention is not a landing.
 */
function defaultIgnorePaths() {
  return [
    __filename,
    path.resolve(__dirname, '..', '..', 'test', 'stagnationGuard.test.js'),
    // Cycle #0121: the Hub landed-asset regression test carries the
    // re-landed asset id as a fixture. A mention is not a landing.
    path.resolve(__dirname, '..', '..', 'test', 'hubSearchLandedAssets.test.js'),
    // Cycle #0134: the landed-asset batching regression test and its
    // validation script carry asset ids as fixtures. A mention is not a
    // landing.
    path.resolve(__dirname, '..', '..', 'test', 'landedAssetBatch.test.js'),
    path.resolve(__dirname, '..', '..', 'validation', 'validate-landed-asset-batch.js'),
    // Cycle #0144: the landed-asset ledger regression test and its
    // validation script carry asset ids as fixtures. A mention is not a
    // landing.
    path.resolve(__dirname, '..', '..', 'test', 'landedAssetLedger.test.js'),
    path.resolve(__dirname, '..', '..', 'validation', 'validate-landed-asset-ledger.js')
  ];
}

function normalizeAssetIds(assetIds) {
  const list = Array.isArray(assetIds) ? assetIds : [assetIds];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    const id = raw === undefined || raw === null ? '' : String(raw).trim();
    if (!id) continue;
    if (out.indexOf(id) === -1) out.push(id);
  }
  return out;
}

/**
 * The substrings that mark an id as landed: the full "sha256:<hex>" form AND
 * the bare hex form, so a file that only carries the digest still counts.
 */
function needlesForId(id) {
  // The bare hex form is a SUBSTRING of the "sha256:<hex>" form, so a file
  // that carries the full form always carries the bare one as well. Searching
  // the bare form alone therefore matches EXACTLY the same files as
  // searching both forms -- and it halves the substring work per file,
  // which is what the batched scan pays once per file.
  const bare = id.replace(/^sha256:/i, '');
  if (bare && bare !== id) return [bare];
  return [id];
}

/**
 * ONE tree walk that answers "is this id landed?" for every id in assetIds.
 *
 * FAIL OPEN, ALWAYS: a missing root, an unreadable directory or a thrown
 * error must never make a caller fatal. The result is then simply "nothing
 * landed".
 *
 * @param {string[]} assetIds
 * @param {object} [opts] { root, ignore, maxFiles, maxFileBytes, onScan }
 * @returns {{ids: string[], landed: object, landedIds: string[], scanned: number,
 *            truncated: boolean, rootFound: boolean, ok: boolean}}
 */
function scanLandedAssets(assetIds, opts) {
  const o = opts || {};
  const ids = normalizeAssetIds(assetIds);
  const res = {
    ids: ids,
    landed: {},
    landedIds: [],
    scanned: 0,
    truncated: false,
    rootFound: true,
    ok: true
  };
  if (ids.length === 0) return res;

  const root = o.root ? path.resolve(String(o.root)) : defaultRoot();
  if (!fs.existsSync(root)) {
    // FAIL OPEN: a missing root means "nothing landed", never an error.
    res.rootFound = false;
    res.ok = false;
    for (let i = 0; i < ids.length; i++) {
      res.landed[ids[i]] = { redundant: false, reason: 'root_not_found', paths: [] };
    }
    return res;
  }

  const maxFiles = Number.isFinite(o.maxFiles) && o.maxFiles > 0 ? Math.floor(o.maxFiles) : DEFAULT_MAX_SCAN_FILES;
  const maxFileBytes = Number.isFinite(o.maxFileBytes) && o.maxFileBytes > 0 ? Math.floor(o.maxFileBytes) : DEFAULT_MAX_FILE_BYTES;
  const ignore = defaultIgnorePaths().concat(
    Array.isArray(o.ignore) ? o.ignore.map(function (p) { return path.resolve(String(p)); }) : []
  );

  const needlesById = {};
  const hitsById = {};
  for (let i = 0; i < ids.length; i++) {
    needlesById[ids[i]] = needlesForId(ids[i]);
    hitsById[ids[i]] = [];
  }

  let scanned = 0;
  let truncated = false;

  function walk(dir) {
    if (scanned >= maxFiles || truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      if (scanned >= maxFiles) { truncated = true; return; }
      const entry = entries[i];
      const full = path.join(dir, entry.name);
      if (ignore.indexOf(full) !== -1) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try {
        stat = fs.statSync(full);
      } catch (_) {
        continue;
      }
      if (stat.size === 0) continue;
      if (stat.size > maxFileBytes) continue;
      if (SKIP_EXT.has(path.extname(full).toLowerCase())) continue;
      let content;
      try {
        content = fs.readFileSync(full, 'utf8');
      } catch (_) {
        continue;
      }
      // A NUL byte means the file is binary -> do not substring match it.
      if (content.indexOf('\u0000') !== -1) continue;
      scanned += 1;
      for (let n = 0; n < ids.length; n++) {
        const id = ids[n];
        const needles = needlesById[id];
        for (let k = 0; k < needles.length; k++) {
          if (content.indexOf(needles[k]) !== -1) {
            hitsById[id].push(full);
            break;
          }
        }
      }
    }
  }

  walk(root);

  // Cycle #0144: the repository's own GEP ledger is a SECOND source of
  // landing records. The tree walk skips assets/gep/events.jsonl (it is the
  // only file in this repository above the 512 KB cap), yet that ledger is
  // exactly where this repository records "reused_asset_id" for every Hub
  // asset it landed. Before this patch an asset that this repository landed
  // AND credited was reported as NOT landed, so the StagnationGuard printed
  // verdict=ok and the cycle was free to re-land it.
  //
  // The ledger is read ONCE and cached by (path, size, mtimeMs): this scan
  // is the hot path of every Hub search (cycle #0134 measured 666 ms of
  // 1723 ms of hubSearch latency inside these tree walks), and re-reading a
  // 1.27 MB file per candidate search would undo that batching win.
  //
  // This is a SEPARATE source: it does NOT change the scanned counter and
  // it does NOT change the truncated flag. The reason codes are unchanged
  // too: a ledger hit is an "asset_already_present" hit, and an id that is
  // in neither the tree nor the ledger is still an "asset_not_found".
  //
  // FAIL OPEN: a missing or unreadable ledger simply contributes no ids.
  const ledgerPath = o.ledgerPath
    ? path.resolve(String(o.ledgerPath))
    : landedLedger.defaultLedgerPath(root);
  let ledgerInfo = null;
  if (ignore.indexOf(ledgerPath) === -1) {
    const ledger = landedLedger.readLedgerAssetIds(ledgerPath, { chunkBytes: o.ledgerChunkBytes });
    if (ledger && ledger.ok && ledger.ids && ledger.ids.size > 0) {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const bare = id.replace(/^sha256:/i, '');
        if (ledger.ids.has(id) || ledger.ids.has(bare)) {
          if (hitsById[id].indexOf(ledger.path) === -1) hitsById[id].push(ledger.path);
        }
      }
    }
    ledgerInfo = {
      path: ledger.path,
      ok: !!(ledger && ledger.ok),
      cached: !!(ledger && ledger.cached),
      ids: ledger && ledger.ids ? ledger.ids.size : 0
    };
  }

  res.scanned = scanned;
  res.truncated = truncated;

  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const hits = hitsById[id];
    res.landed[id] = hits.length > 0
      ? { redundant: true, reason: 'asset_already_present', paths: hits.slice() }
      : {
          redundant: false,
          reason: truncated ? 'asset_not_found_scan_truncated' : 'asset_not_found',
          paths: []
        };
    if (hits.length > 0) res.landedIds.push(id);
  }

  // The scan hook (cycle #0134): a deterministic way to COUNT tree walks
  // without timing them. The regression test uses it to prove that a
  // 20-candidate Hub search walks the repository tree exactly ONCE.
  if (typeof o.onScan === 'function') {
    try {
      o.onScan({
        ids: ids.length,
        scanned: scanned,
        truncated: truncated,
        root: root,
        ledger: ledgerInfo
      });
    } catch (_) { /* a broken hook must never break the scan */ }
  }
  return res;
}

/**
 * Scan the repo tree for a Hub asset id.
 *
 * True when the matched asset id already appears in the tree: landing it
 * again would rewrite a byte-identical file, i.e. an empty cycle.
 *
 * Cycle #0134: an ARRAY of ids is answered by ONE tree walk (batch mode).
 * The single-id behaviour is unchanged.
 *
 * @param {string|string[]} assetId  e.g. "sha256:e8b9eca2..."
 * @param {object} [opts]   { root, maxFiles, maxFileBytes, ignore, onScan }
 * @returns {{redundant: boolean, reason: string, paths: string[]}}
 */
function detectRedundantAsset(assetId, opts) {
  const o = opts || {};

  // Batch mode (cycle #0134): ONE tree walk answers every id at once.
  if (Array.isArray(assetId)) {
    return scanLandedAssets(assetId, o);
  }

  const id = assetId === undefined || assetId === null ? '' : String(assetId).trim();
  const out = { redundant: false, reason: 'no_asset_id', paths: [] };
  if (!id) return out;

  const res = scanLandedAssets([id], o);
  const verdict = res.landed[id];
  if (!verdict) {
    out.reason = res.rootFound ? 'asset_not_found' : 'root_not_found';
    return out;
  }
  return verdict;
}

/**
 * Batched "is this asset landed?" -- ONE tree walk for MANY ids.
 *
 * Cycle #0134. The Hub search path asks this question for every candidate;
 * asking it once per candidate meant one full repository walk per candidate.
 * The batched index answers all of them from a single walk.
 *
 * FAIL OPEN, ALWAYS: a missing root or a thrown error means "nothing landed".
 *
 * @param {string[]} assetIds
 * @param {object} [opts] { root, ignore, maxFiles, maxFileBytes, onScan }
 * @returns {{ids: string[], landed: object, landedIds: string[], scanned: number,
 *            truncated: boolean, rootFound: boolean, ok: boolean}}
 */
function detectLandedAssets(assetIds, opts) {
  const ids = normalizeAssetIds(assetIds);
  if (ids.length === 0) {
    return { ids: [], landed: {}, landedIds: [], scanned: 0, truncated: false, rootFound: true, ok: true };
  }
  // Routed through the EXPORTED detector on purpose: there is exactly ONE
  // implementation entry point for "is this asset in the tree?", so a caller
  // that instruments the exported detector (the cycle #0134 probe) observes
  // the single scan instead of missing it.
  return module.exports.detectRedundantAsset(ids, opts);
}

/**
 * Combined verdict used by the runner.
 *
 * @returns {{verdict: string, stalled: boolean, redundant: boolean, reason: string,
 *            asset_id: string|null, plateau: object, asset: object}}
 */
function guard(history, assetId, opts) {
  const o = opts || {};
  const plateau = detectPlateau(history, o);
  const asset = detectRedundantAsset(assetId, o);
  let verdict = 'ok';
  let reason = plateau.reason;
  if (asset.redundant) {
    verdict = 'redundant-asset';
    reason = asset.reason;
  } else if (plateau.stalled) {
    verdict = 'stalled';
    reason = plateau.reason;
  }
  return {
    verdict: verdict,
    stalled: plateau.stalled,
    redundant: asset.redundant,
    reason: reason,
    asset_id: assetId ? String(assetId) : null,
    plateau: plateau,
    asset: asset
  };
}

// One clear, greppable line. The runner prints exactly this.
function formatVerdict(v) {
  if (!v) return '[StagnationGuard] verdict=ok reason=unknown';
  const parts = ['[StagnationGuard] verdict=' + v.verdict, 'reason=' + v.reason];
  if (v.asset_id) parts.push('asset=' + v.asset_id);
  if (v.plateau) {
    const plateau = v.plateau;
    const consecutive = Number(plateau.consecutiveStalled);
    const tail = Number.isFinite(Number(plateau.tail))
      ? Number(plateau.tail)
      : (Number.isFinite(consecutive) ? consecutive : 0);
    const failed = Number.isFinite(Number(plateau.failed)) ? Number(plateau.failed) : 0;
    parts.push('window=' + plateau.window);
    parts.push('consecutive=' + (Number.isFinite(consecutive) ? consecutive : 0));
    parts.push('tail=' + tail);
    parts.push('failed=' + failed);
    // Only a MEASURED variance is printed as a number. An uncomputed variance
    // used to be printed as "variance=0.000000", which looks exactly like a
    // real zero variance (cycle #0110). It now reads "variance=n/a".
    const rawVariance = plateau.variance;
    const measured = plateau.varianceComputed === false
      ? false
      : (rawVariance !== null && rawVariance !== undefined && Number.isFinite(Number(rawVariance)));
    parts.push('variance=' + (measured ? Number(rawVariance).toFixed(6) : 'n/a'));
    // The scale-free dispersion of the tail (cycle #0116). The variance line
    // above stays byte-compatible; the spread is added next to it.
    const rawSpread = plateau.relativeSpread;
    const spreadMeasured = plateau.relativeSpreadComputed === false
      ? false
      : (rawSpread !== null && rawSpread !== undefined && Number.isFinite(Number(rawSpread)));
    parts.push('spread=' + (spreadMeasured ? Number(rawSpread).toFixed(6) : 'n/a'));
  }
  if (v.asset && v.asset.paths && v.asset.paths.length) {
    parts.push('paths=' + v.asset.paths.join(','));
  }
  return parts.join(' ');
}

module.exports = {
  detectPlateau,
  detectRedundantAsset,
  detectLandedAssets,
  scanLandedAssets,
  defaultIgnorePaths,
  guard,
  formatVerdict,
  varianceOf,
  relativeSpreadOf,
  DEFAULT_WINDOW,
  DEFAULT_MIN_CYCLES,
  DEFAULT_VARIANCE_THRESHOLD,
  DEFAULT_PLATEAU_RELATIVE_SPREAD,
  PLATEAU_SPREAD_DEADBAND
};
