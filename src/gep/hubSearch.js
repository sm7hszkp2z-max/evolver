// Hub Search-First Evolution: query evomap-hub for reusable solutions before local solve.
//
// Flow: extractSignals() -> hubSearch(signals) -> if hit: reuse; if miss: normal evolve
// Two modes: direct (skip local reasoning) | reference (inject into prompt as strong hint)
//
// Two-phase search-then-fetch to minimize credit cost:
//   Phase 1: POST /a2a/fetch with signals + search_only=true (free, metadata only)
//   Phase 2: POST /a2a/fetch with asset_ids=[selected] (pays for 1 asset only)

const { getNodeId, buildFetch, getHubNodeSecret } = require('./a2aProtocol');
const { fetchWithRetry } = require('./retry');
const { taskMetricRecorder } = require('./metrics');
const { logAssetCall } = require('./assetCallLog');
const resultCache = require('./resultCache');
// Cycle #0121: the single source of truth for "is this Hub asset already
// present in this repository?" is the stagnation guard's asset scan. The Hub
// reuse path calls it instead of growing a second, overlapping scanner.
const { detectRedundantAsset, detectLandedAssets } = require('./stagnationGuard');

const DEFAULT_MIN_REUSE_SCORE = 0.72;
const DEFAULT_REUSE_MODE = 'reference'; // 'direct' | 'reference'
const MAX_STREAK_CAP = 5;
const TIMEOUT_REASON = 'hub_search_timeout';

function getHubUrl() {
  return (process.env.A2A_HUB_URL || '').replace(/\/+$/, '');
}

function getReuseMode() {
  const m = String(process.env.EVOLVER_REUSE_MODE || DEFAULT_REUSE_MODE).toLowerCase();
  return m === 'direct' ? 'direct' : 'reference';
}

function getMinReuseScore() {
  const n = Number(process.env.EVOLVER_MIN_REUSE_SCORE);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MIN_REUSE_SCORE;
}

/**
 * Score a hub asset for local reuse quality.
 * rank = confidence * min(max(success_streak, 1), MAX_STREAK_CAP) * (reputation / 100)
 * Streak is capped to prevent unbounded score inflation.
 */
function scoreHubResult(asset) {
  const confidence = Number(asset.confidence) || 0;
  const streak = Math.min(Math.max(Number(asset.success_streak) || 0, 1), MAX_STREAK_CAP);
  const repRaw = Number(asset.reputation_score);
  const reputation = Number.isFinite(repRaw) ? repRaw : 50;
  return confidence * streak * (reputation / 100);
}

/**
 * Is this Hub asset already present in this repository?
 *
 * Cycle #0121. The search-first path used to re-select an asset this repo had
 * already landed: one generic Hub asset was matched and re-landed on 16
 * consecutive cycles, so every cycle was an empty cycle and the stagnation
 * plateau metric never moved.
 *
 * The answer comes from stagnationGuard.detectRedundantAsset() -- the existing
 * scanner that already walks the tree for an asset id and already degrades to
 * "not redundant" when the tree cannot be read.
 *
 * FAIL OPEN, ALWAYS: a missing directory, an unreadable file or a thrown
 * error must never make the Hub search fatal. The asset is then treated as
 * "not landed" and the cycle behaves exactly as it did before.
 *
 * @param {string} assetId
 * @param {object} [opts] forwarded to detectRedundantAsset (root, ignore, ...)
 * @returns {boolean}
 */
function isAssetLanded(assetId, opts) {
  const id = assetId === undefined || assetId === null ? '' : String(assetId).trim();
  if (!id) return false;
  try {
    const verdict = detectRedundantAsset(id, opts || {});
    return !!(verdict && verdict.redundant);
  } catch (_) {
    return false; // fail open
  }
}

/**
 * Score the candidates and (optionally) drop the ones this repository has
 * already landed.
 *
 * The scoring formula is unchanged: the same candidates, the same scores, the
 * same "highest scorer wins" rule. The only addition is the optional
 * exclusion of already-landed assets.
 *
 * @param {Array} results  hub candidates
 * @param {number} threshold  minimum score to qualify
 * @param {object} [opts]  { excludeLanded: boolean, root, ignore, maxFiles, maxFileBytes }
 * @returns {{pick: object|null, eligible: number, skippedLanded: number,
 *            skippedLandedIds: string[], bestScore: number}}
 */
function selectBest(results, threshold, opts) {
  const o = opts || {};
  const excludeLanded = o.excludeLanded === true;
  const out = {
    pick: null,
    eligible: 0,
    skippedLanded: 0,
    skippedLandedIds: [],
    bestScore: 0
  };
  if (!Array.isArray(results) || results.length === 0) return out;

  // Cycle #0134: ONE tree walk answers "already landed?" for EVERY candidate.
  // Before this change each candidate ran its own full-tree scan (20 Hub
  // candidates -> 20 walks -> 666 ms of the 1723 ms hubSearch latency).
  let landedMap = null;
  if (excludeLanded) {
    const ids = [];
    for (const asset of results) {
      const raw = asset && asset.asset_id;
      const id = raw === undefined || raw === null ? '' : String(raw).trim();
      if (!id) continue;
      if (ids.indexOf(id) === -1) ids.push(id);
    }
    if (ids.length > 0) {
      try {
        const batch = detectLandedAssets(ids, o);
        if (batch && batch.landed) landedMap = batch.landed;
      } catch (_) {
        landedMap = null; // fail open: nothing counts as landed
      }
    }
  }

  function isLanded(assetId) {
    const raw = assetId === undefined || assetId === null ? '' : String(assetId).trim();
    if (!raw || !landedMap) return false;
    if (!Object.prototype.hasOwnProperty.call(landedMap, raw)) return false;
    const verdict = landedMap[raw];
    return !!(verdict && verdict.redundant);
  }

  let best = null;
  let bestScore = 0;

  for (const asset of results) {
    if (asset.status && asset.status !== 'promoted') continue;
    // Already landed -> landing it again would be an empty cycle.
    if (excludeLanded && isLanded(asset && asset.asset_id)) {
      out.skippedLanded += 1;
      if (asset && asset.asset_id) out.skippedLandedIds.push(asset.asset_id);
      continue;
    }
    out.eligible += 1;
    const s = scoreHubResult(asset);
    if (s > bestScore) {
      bestScore = s;
      best = asset;
    }
  }

  out.bestScore = bestScore;
  if (!best || bestScore < threshold) return out;

  out.pick = {
    match: best,
    score: Math.round(bestScore * 1000) / 1000,
    mode: getReuseMode(),
  };
  return out;
}

/**
 * Pick the best matching asset above the threshold.
 * Returns { match, score, mode } or null if nothing qualifies.
 *
 * opts (optional, cycle #0121): { excludeLanded: true, root, ignore }.
 * When excludeLanded is true, a candidate whose asset_id is already present
 * in this repository is skipped. The default (no opts) keeps the pre-#0121
 * behaviour exactly.
 */
function pickBestMatch(results, threshold, opts) {
  return selectBest(results, threshold, opts).pick;
}

/**
 * Search the hub for reusable assets matching the given signals.
 *
 * Two-phase flow to minimize credit cost:
 *   Phase 1: search_only=true -> get candidate metadata (free, no credit cost)
 *   Phase 2: asset_ids=[best_match] -> fetch full payload for the selected asset only
 *
 * Falls back to single-call fetch (old behavior) if search_only is not supported.
 * Returns { hit: true, match, score, mode } or { hit: false }.
 */
// TTL result cache around the Hub lookup: a repeated search for the same
// signals inside the window is served from the cache, so a rate-limited or
// timing-out Hub is not hammered again on every cycle
// (signals: repeated_tool_usage:exec, log_error).
async function hubSearch(signals, opts) {
  const hubUrl = getHubUrl();
  if (!hubUrl) return { hit: false, reason: 'no_hub_url' };

  const signalList = Array.isArray(signals)
    ? signals.map(s => typeof s === 'string' ? s.trim() : '').filter(Boolean)
    : [];
  if (signalList.length === 0) return { hit: false, reason: 'no_signals' };

  const cacheKey = 'hub_search:' + signalList.slice().sort().join('|');
  const cachedResult = resultCache.cached(cacheKey, resultCache.ttlFor('completion'));
  if (cachedResult !== undefined) {
    return Object.assign({}, cachedResult, { cached: true });
  }

  const result = await hubSearchUncached(signalList, opts, hubUrl);
  resultCache.store(cacheKey, result, resultCache.ttlFor('completion'));
  return result;
}

async function hubSearchUncached(signalList, opts, hubUrl) {
  const threshold = (opts && Number.isFinite(opts.threshold)) ? opts.threshold : getMinReuseScore();
  const timeout = (opts && Number.isFinite(opts.timeoutMs)) ? opts.timeoutMs : 8000;

  try {
    // Phase 1: search_only to get candidate metadata (free)
    const searchMsg = buildFetch({ signals: signalList, searchOnly: true });
    const endpoint = hubUrl + '/a2a/fetch';

    const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
    const secret = getHubNodeSecret();
    if (secret) {
      headers['Authorization'] = 'Bearer ' + secret;
    } else {
      const token = process.env.A2A_HUB_TOKEN;
      if (token) headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(searchMsg),
    }, { timeoutMs: timeout, timeoutReason: TIMEOUT_REASON, label: 'hub_search', onComplete: taskMetricRecorder('hub_search', null) });

    if (!res.ok) {
      logAssetCall({
        run_id: (opts && opts.run_id) || null,
        action: 'hub_search_miss',
        signals: signalList,
        reason: `hub_http_${res.status}`,
        via: 'search_then_fetch',
      });
      return { hit: false, reason: `hub_http_${res.status}` };
    }

    const data = await res.json();
    const results = (data && data.payload && Array.isArray(data.payload.results))
      ? data.payload.results
      : [];

    if (results.length === 0) {
      logAssetCall({
        run_id: (opts && opts.run_id) || null,
        action: 'hub_search_miss',
        signals: signalList,
        reason: 'no_results',
        via: 'search_then_fetch',
      });
      return { hit: false, reason: 'no_results' };
    }

    // Cycle #0121: a candidate this repository has already landed is not a
    // reuse candidate -- landing it again is an empty cycle. The exclusion is
    // driven by the stagnation guard's own asset scan, so "already landed"
    // has exactly one source of truth in this repo.
    const selection = selectBest(results, threshold, {
      excludeLanded: true,
      root: (opts && opts.root) || undefined,
      ignore: (opts && opts.ignore) || undefined
    });
    const pick = selection.pick;
    if (!pick) {
      // Every reusable candidate was already landed -> report a MISS so the
      // cycle falls back to local innovation instead of recording another
      // duplicate reference capsule. A reused_asset_id is never fabricated.
      const allLanded = selection.skippedLanded > 0 && selection.eligible === 0;
      const reason = allLanded ? 'all_candidates_already_landed' : 'below_threshold';
      logAssetCall({
        run_id: (opts && opts.run_id) || null,
        action: 'hub_search_miss',
        signals: signalList,
        reason: reason,
        extra: { candidates: results.length, threshold, skipped_landed: selection.skippedLanded },
        via: 'search_then_fetch',
      });
      return {
        hit: false,
        reason: reason,
        candidates: results.length,
        skipped_landed: selection.skippedLanded
      };
    }

    // Phase 2: fetch full payload for the selected asset only (pays for 1 asset)
    const selectedAssetId = pick.match.asset_id;
    if (selectedAssetId) {
      try {
        const fetchMsg = buildFetch({ assetIds: [selectedAssetId] });
        const res2 = await fetchWithRetry(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(fetchMsg),
        }, { timeoutMs: timeout, timeoutReason: TIMEOUT_REASON, label: 'hub_asset_fetch', onComplete: taskMetricRecorder('hub_asset_fetch', null) });

        if (res2.ok) {
          const data2 = await res2.json();
          const fullResults = (data2 && data2.payload && Array.isArray(data2.payload.results))
            ? data2.payload.results
            : [];
          if (fullResults.length > 0) {
            pick.match = { ...pick.match, ...fullResults[0] };
          }
        }
      } catch (fetchErr) {
        console.log(`[HubSearch] Phase 2 fetch failed (non-fatal): ${fetchErr.message}`);
      }
    }

    console.log(`[HubSearch] Hit via search+fetch: ${pick.match.asset_id || 'unknown'} (score=${pick.score}, mode=${pick.mode})`);

    logAssetCall({
      run_id: (opts && opts.run_id) || null,
      action: 'hub_search_hit',
      asset_id: pick.match.asset_id || null,
      asset_type: pick.match.asset_type || pick.match.type || null,
      source_node_id: pick.match.source_node_id || null,
      chain_id: pick.match.chain_id || null,
      score: pick.score,
      mode: pick.mode,
      signals: signalList,
      via: 'search_then_fetch',
    });

    return {
      hit: true,
      match: pick.match,
      score: pick.score,
      mode: pick.mode,
      asset_id: pick.match.asset_id || null,
      source_node_id: pick.match.source_node_id || null,
      chain_id: pick.match.chain_id || null,
    };
  } catch (err) {
    const isTimeout = typeof err === 'string' ? /timeout/i.test(err)
      : (err.name === 'AbortError' || err.name === 'TimeoutError' || (err.cause && err.cause === TIMEOUT_REASON));
    const reason = (err && err.status) ? `hub_http_${err.status}` : (isTimeout ? 'timeout' : 'fetch_error');
    console.log(`[HubSearch] Failed (non-fatal, ${reason}): ${(err && err.message) || err}`);
    logAssetCall({
      run_id: (opts && opts.run_id) || null,
      action: 'hub_search_miss',
      signals: signalList,
      reason,
      extra: { error: err.message },
      via: 'search_then_fetch',
    });
    return { hit: false, reason, error: err.message };
  }
}

module.exports = {
  hubSearch,
  scoreHubResult,
  pickBestMatch,
  selectBest,
  isAssetLanded,
  getReuseMode,
  getMinReuseScore,
  getHubUrl,
};
