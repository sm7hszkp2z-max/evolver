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
 * Pick the best matching asset above the threshold.
 * Returns { match, score, mode } or null if nothing qualifies.
 */
function pickBestMatch(results, threshold) {
  if (!Array.isArray(results) || results.length === 0) return null;

  let best = null;
  let bestScore = 0;

  for (const asset of results) {
    if (asset.status && asset.status !== 'promoted') continue;
    const s = scoreHubResult(asset);
    if (s > bestScore) {
      bestScore = s;
      best = asset;
    }
  }

  if (!best || bestScore < threshold) return null;

  return {
    match: best,
    score: Math.round(bestScore * 1000) / 1000,
    mode: getReuseMode(),
  };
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

    const pick = pickBestMatch(results, threshold);
    if (!pick) {
      logAssetCall({
        run_id: (opts && opts.run_id) || null,
        action: 'hub_search_miss',
        signals: signalList,
        reason: 'below_threshold',
        extra: { candidates: results.length, threshold },
        via: 'search_then_fetch',
      });
      return { hit: false, reason: 'below_threshold', candidates: results.length };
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
  getReuseMode,
  getMinReuseScore,
  getHubUrl,
};
