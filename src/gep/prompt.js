const fs = require('fs');
const { captureEnvFingerprint } = require('./envFingerprint');
const { formatAssetPreview } = require('./assets');
const { generateInnovationIdeas } = require('../ops/innovation');
const { analyzeRecentHistory, OPPORTUNITY_SIGNALS } = require('./signals');
const { loadNarrativeSummary } = require('./narrativeMemory');
const { getEvolutionPrinciplesPath, getRepoRoot } = require('./paths');

/**
 * Build a minimal prompt for direct-reuse mode.
 */
function buildReusePrompt({ capsule, signals, nowIso }) {
  const payload = capsule.payload || capsule;
  const summary = payload.summary || capsule.summary || '(no summary)';
  const gene = payload.gene || capsule.gene || '(unknown)';
  const confidence = payload.confidence || capsule.confidence || 0;
  const assetId = capsule.asset_id || '(unknown)';
  const sourceNode = capsule.source_node_id || '(unknown)';
  const trigger = Array.isArray(payload.trigger || capsule.trigger_text)
    ? (payload.trigger || String(capsule.trigger_text || '').split(',')).join(', ')
    : '';

  return `
GEP -- REUSE MODE (Search-First) [${nowIso || new Date().toISOString()}]

You are applying a VERIFIED solution from the EvoMap Hub.
Source asset: ${assetId} (Node: ${sourceNode})
Confidence: ${confidence} | Gene: ${gene}
Trigger signals: ${trigger}

Summary: ${summary}

Your signals: ${JSON.stringify(signals || [])}

Instructions:
1. Read the capsule details below.
2. Apply the fix to the local codebase, adapting paths/names.
3. Run validation to confirm it works.
4. If passed, run: node index.js solidify
5. If failed, ROLLBACK and report.

Capsule payload:
\`\`\`json
${JSON.stringify(payload, null, 2)}
\`\`\`

IMPORTANT: Do NOT reinvent. Apply faithfully.
`.trim();
}

/**
 * Hub payload rendering guardrails (cycle #0099).
 *
 * The matched Hub payload used to be embedded verbatim with an unbounded
 * JSON.stringify(payload, null, 2). In practice that single block could eat
 * almost half of the GEP prompt budget, and the payload arriving from the Hub
 * already carried an embedded truncation marker, i.e. malformed JSON with the
 * strategy cut in half. The rendered payload is now:
 *   - derived: only the decisive fields survive, bulky duplicates are dropped,
 *   - sanitized: incoming truncation markers are removed so the block is valid JSON,
 *   - bounded: hub_payload_max_chars from .evolver/gep/tool_usage_guardrails.json,
 *     which stays the single source of truth for guardrail values.
 */
const HUB_PAYLOAD_MAX_CHARS_FALLBACK = 6000;
const HUB_PAYLOAD_KEEP_FIELDS = ['id', 'gene', 'type', 'asset_id', 'summary', 'strategy', 'anti_patterns', 'outcome', 'trigger', 'content'];
const HUB_PAYLOAD_CONTENT_MAX_CHARS = 1200;
const HUB_PAYLOAD_SHORTEN_MARKER = ' [shortened]';

/**
 * Remove truncation markers that came in from the Hub so the embedded block
 * stays parseable JSON.
 */
function sanitizeHubText(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/\.{2,}\s*\[TRUNCATED[^\]]*\]\s*\.{2,}/gi, ' ')
    .replace(/\[TRUNCATED[^\]]*\]/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function sanitizeHubValue(value) {
  if (typeof value === 'string') return sanitizeHubText(value);
  if (Array.isArray(value)) return value.map(sanitizeHubValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = sanitizeHubValue(value[key]);
    return out;
  }
  return value;
}

/** Shorten a string on a word boundary; never cut mid-token. */
function shortenHubText(text, maxChars) {
  const s = String(text === undefined || text === null ? '' : text);
  if (s.length <= maxChars) return s;
  const marker = HUB_PAYLOAD_SHORTEN_MARKER;
  const cut = s.slice(0, Math.max(0, maxChars - marker.length));
  return cut.replace(/\s+\S*$/, '') + marker;
}

/** Derive the decisive payload view: keep the useful fields, drop the bulky rest. */
function buildHubPayloadView(payload) {
  const src = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const view = {};
  for (const key of HUB_PAYLOAD_KEEP_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
    view[key] = sanitizeHubValue(src[key]);
  }
  const dropped = Object.keys(src).filter(function (key) {
    return HUB_PAYLOAD_KEEP_FIELDS.indexOf(key) === -1;
  });
  if (dropped.length) view.dropped_fields = dropped;
  return view;
}

/** The guardrail budget comes from the JSON config, never from a hard-coded literal. */
function hubPayloadMaxChars(guardrails) {
  const raw = guardrails && typeof guardrails === 'object' ? guardrails.hub_payload_max_chars : undefined;
  const value = Number(raw);
  if (!isFinite(value) || value <= 0) return HUB_PAYLOAD_MAX_CHARS_FALLBACK;
  return Math.floor(value);
}

/**
 * Render the Hub payload as a VALID JSON object that never exceeds
 * hub_payload_max_chars. When it does not fit, fields are dropped and named in
 * dropped_fields instead of cutting the JSON mid-string.
 */
function buildHubPayloadJson(payload, maxChars) {
  const limit = isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : HUB_PAYLOAD_MAX_CHARS_FALLBACK;
  const view = buildHubPayloadView(payload);
  const dropped = new Set(Array.isArray(view.dropped_fields) ? view.dropped_fields : []);
  const render = function () { return JSON.stringify(view, null, 2); };

  if (typeof view.content === 'string' && view.content.length > HUB_PAYLOAD_CONTENT_MAX_CHARS) {
    view.content = shortenHubText(view.content, HUB_PAYLOAD_CONTENT_MAX_CHARS);
  }
  let json = render();
  if (json.length <= limit) return json;

  const droppable = ['content', 'anti_patterns', 'trigger', 'outcome', 'summary'];
  for (const key of droppable) {
    if (json.length <= limit) break;
    if (!Object.prototype.hasOwnProperty.call(view, key)) continue;
    dropped.add(key);
    delete view[key];
    view.dropped_fields = Array.from(dropped);
    json = render();
  }
  if (json.length <= limit) return json;

  if (Array.isArray(view.strategy)) {
    for (let cap = 600; cap >= 60 && json.length > limit; cap = Math.floor(cap / 2)) {
      view.strategy = view.strategy.map(function (step) {
        return typeof step === 'string' ? shortenHubText(step, cap) : step;
      });
      view.strategy_shortened = true;
      json = render();
    }
  }
  if (json.length <= limit) return json;

  const minimal = {
    id: view.id || null,
    gene: view.gene || null,
    type: view.type || null,
    asset_id: view.asset_id || null,
    strategy: view.strategy || [],
    dropped_fields: Array.from(dropped),
    note: 'hub payload trimmed to fit hub_payload_max_chars'
  };
  let minimalJson = JSON.stringify(minimal, null, 2);
  for (let cap = 60; cap >= 10 && minimalJson.length > limit; cap = Math.floor(cap / 2)) {
    minimal.strategy = (Array.isArray(minimal.strategy) ? minimal.strategy : []).map(function (step) {
      return typeof step === 'string' ? shortenHubText(step, cap) : step;
    });
    minimalJson = JSON.stringify(minimal, null, 2);
  }
  if (minimalJson.length <= limit) return minimalJson;
  return JSON.stringify({
    id: minimal.id,
    gene: minimal.gene,
    asset_id: minimal.asset_id,
    strategy: [],
    dropped_fields: Array.from(dropped),
    note: 'hub payload trimmed to fit hub_payload_max_chars'
  }, null, 2);
}

/** Render the Hub strategy as a plain readable list so the Hand always sees it. */
function renderHubStrategyList(payload) {
  const src = payload && typeof payload === 'object' ? payload : {};
  const strategy = Array.isArray(src.strategy) ? src.strategy : null;
  if (!strategy || strategy.length === 0) return '';
  const lines = strategy.map(function (step, index) {
    const text = typeof step === 'string' ? step : JSON.stringify(sanitizeHubValue(step));
    return '  ' + (index + 1) + '. ' + sanitizeHubText(text);
  });
  return '\n- Strategy:\n' + lines.join('\n');
}

/**
 * Cycle #0127 -- Hub asset actionability.
 *
 * "The Hub search returned an asset" is NOT the same as "the Hub asset is a
 * usable reference". Cycle #0127 matched
 * sha256:99bac6c081ee3c808ceb38de9226fe00bdcebb74d5a7fc20c621793f40440cc4,
 * whose payload carried a summary, an outcome, a trigger and one paragraph of
 * generic boilerplate content -- but NO strategy steps and NO anti_patterns.
 * The prompt still called it a "STRONG REFERENCE" and told the Hand to use it
 * as its primary approach, while the rendered block carried zero strategy
 * steps: the Hand was pointed at an "approach" that had no approach in it.
 *
 * An asset is ACTIONABLE only when it carries at least one real strategy step
 * or at least one real anti-pattern. Everything else is a non-actionable
 * match: still visible (the Hand must see what matched), but never a work
 * item and never a reuse.
 */

/** Resolve the effective Hub payload of a capsule-like asset. */
function hubAssetPayload(capsule) {
  const src = capsule && typeof capsule === 'object' && !Array.isArray(capsule) ? capsule : {};
  if (src.payload && typeof src.payload === 'object' && !Array.isArray(src.payload)) return src.payload;
  return src;
}

/** Count the non-empty entries of a strategy / anti-pattern list. */
function countRealSteps(list) {
  if (!Array.isArray(list)) return 0;
  let count = 0;
  for (const item of list) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) count += 1;
      continue;
    }
    if (item && typeof item === 'object' && Object.keys(item).length > 0) count += 1;
  }
  return count;
}

/**
 * Decide whether a matched Hub asset carries actionable content.
 * @param {object} payload the Hub asset payload (or the capsule wrapping it)
 * @returns {{actionable: boolean, reason: string, strategy_steps: number, anti_patterns: number}}
 */
function hubAssetActionability(payload) {
  const src = hubAssetPayload(payload);
  const strategySteps = countRealSteps(src.strategy);
  const antiPatterns = countRealSteps(src.anti_patterns);
  if (strategySteps > 0) {
    return { actionable: true, reason: 'strategy_present', strategy_steps: strategySteps, anti_patterns: antiPatterns };
  }
  if (antiPatterns > 0) {
    return { actionable: true, reason: 'anti_patterns_present', strategy_steps: 0, anti_patterns: antiPatterns };
  }
  return { actionable: false, reason: 'no_strategy_no_anti_patterns', strategy_steps: 0, anti_patterns: 0 };
}

/**
 * Decide the ledger provenance of a Hub hit.
 *
 * A Hub hit is only a reuse when the matched asset carries actionable content
 * (see hubAssetActionability). A content-free asset is credited as
 * source_type 'generated' with a null reused_asset_id -- a reused_asset_id is
 * never fabricated, and an asset with nothing in it was never landed.
 *
 * @param {object} hubHit the Hub search result ({hit, match, asset_id, mode})
 * @returns {{source_type: string, reused_asset_id: string|null, reused_source_node: string|null, reused_chain_id: string|null, actionable: boolean, reason: string, credited_as_reuse: boolean}}
 */
function hubAssetProvenance(hubHit) {
  const hit = !!(hubHit && typeof hubHit === 'object' && hubHit.hit === true);
  if (!hit) {
    return {
      source_type: 'generated',
      reused_asset_id: null,
      reused_source_node: null,
      reused_chain_id: null,
      actionable: false,
      reason: 'no_hub_match',
      credited_as_reuse: false
    };
  }
  const actionability = hubAssetActionability(hubHit.match);
  const credited = actionability.actionable === true;
  return {
    source_type: credited ? (hubHit.mode === 'direct' ? 'reused' : 'reference') : 'generated',
    reused_asset_id: credited ? (hubHit.asset_id || null) : null,
    reused_source_node: credited ? (hubHit.source_node_id || null) : null,
    reused_chain_id: credited ? (hubHit.chain_id || null) : null,
    actionable: credited,
    reason: actionability.reason,
    credited_as_reuse: credited
  };
}

/**
 * Build a Hub Matched Solution block.
 */
function buildHubMatchedBlock({ capsule }) {
  if (!capsule) return '(no hub match)';
  const payload = capsule.payload || capsule;
  // The guardrail budget is read through the existing loader, so the JSON
  // config under .evolver/gep/ stays the single source of truth.
  const guardrails = loadToolUsageGuardrails();
  const maxChars = hubPayloadMaxChars(guardrails);
  const summary = sanitizeHubText(payload.summary || capsule.summary || '(no summary)');
  const gene = sanitizeHubText(payload.gene || capsule.gene || '(unknown)');
  const confidence = payload.confidence || capsule.confidence || 0;
  const assetId = sanitizeHubText(payload.asset_id || capsule.asset_id || '(unknown)');
  const payloadJson = buildHubPayloadJson(payload, maxChars);
  const strategyBlock = renderHubStrategyList(payload);
  const fence = '```';

  // [Cycle #0127] A matched asset that carries no strategy steps is not a
  // reference to follow. The block stays visible (the Hand must see what
  // matched) but it is no longer advertised as a STRONG REFERENCE, and the
  // "use this as your primary approach" instruction is dropped.
  const actionability = hubAssetActionability(payload);
  if (!actionability.actionable) {
    return [
      'Hub Matched Solution (NON-ACTIONABLE MATCH -- this asset carries no strategy steps):',
      '- Asset: ' + assetId + ' (' + confidence + ')',
      '- Gene: ' + gene,
      '- Summary: ' + summary,
      '- Payload:',
      fence + 'json',
      payloadJson,
      fence,
      'This asset carries NO strategy steps and NO anti_patterns, so it does NOT define a work item and is NOT your primary approach. Do not implement it. Land only a defect you can prove from evidence in this repository (a failing test, a wrong value, a missing guard). If there is genuinely nothing to fix, report the cycle as an honest no-op instead of inventing work.'
    ].join('\n').trim();
  }

  return [
    'Hub Matched Solution (STRONG REFERENCE):',
    '- Asset: ' + assetId + ' (' + confidence + ')',
    '- Gene: ' + gene,
    '- Summary: ' + summary,
    strategyBlock,
    '- Payload:',
    fence + 'json',
    payloadJson,
    fence,
    'Use this as your primary approach if applicable. Adapt to local context.'
  ].filter(function (line) { return line !== ''; }).join('\n').trim();
}

/**
 * Render the StagnationGuard verdict for the Hand.
 *
 * Cycle #0105: the guard already knows that the matched Hub asset is FULLY
 * landed in this repository (verdict "redundant-asset", reason
 * "asset_already_present"), but that verdict never reached the Hand: the
 * prompt had no place for it and the signal array deliberately stays
 * untouched for this verdict (see propagateStagnationSignal in src/evolve.js).
 * The result was six cycles in a row re-matching and re-crediting the very
 * same asset -- exactly the "check before you write / read back to verify"
 * anti-pattern the asset itself warns about.
 *
 * This block is the ONLY channel for that verdict. It is rendered right after
 * the "Context [Hub Matched Solution]" block so the Hand sees the truth about
 * the matched asset before it starts writing anything.
 *
 * Fail-safe by design: a missing / malformed verdict renders nothing at all,
 * so the prompt always builds and the normal ("ok") path stays unchanged.
 */
function buildStagnationGuardBlock(stagnationVerdict) {
  try {
    if (!stagnationVerdict || typeof stagnationVerdict !== 'object') return '';
    if (String(stagnationVerdict.verdict || '') !== 'redundant-asset') return '';

    var assetId = stagnationVerdict.asset_id ? String(stagnationVerdict.asset_id) : '(unknown asset)';
    var reason = stagnationVerdict.reason ? String(stagnationVerdict.reason) : 'asset_already_present';
    var asset = (stagnationVerdict.asset && typeof stagnationVerdict.asset === 'object') ? stagnationVerdict.asset : {};
    var rawPaths = Array.isArray(asset.paths) ? asset.paths : [];
    var paths = [];
    for (var i = 0; i < rawPaths.length; i++) {
      if (rawPaths[i] === null || rawPaths[i] === undefined) continue;
      var p = String(rawPaths[i]).trim();
      if (!p) continue;
      if (paths.indexOf(p) === -1) paths.push(p);
    }
    var plateau = (stagnationVerdict.plateau && typeof stagnationVerdict.plateau === 'object') ? stagnationVerdict.plateau : {};
    var consecutive = Number(plateau.consecutiveStalled);
    var consecutiveText = (isFinite(consecutive) && consecutive > 0) ? String(Math.floor(consecutive)) : null;

    var lines = [
      '',
      'Context [Stagnation Guard]:',
      'Verdict: redundant-asset (' + reason + ')',
      'The matched Hub asset ' + assetId + ' is ALREADY LANDED in this repository.',
      'Already present at:'
    ];
    if (paths.length === 0) {
      lines.push('  - (path list unavailable)');
    } else {
      for (var j = 0; j < paths.length; j++) lines.push('  - ' + paths[j]);
    }
    lines.push('DO NOT re-land this asset - landing an already-landed asset is an empty cycle' +
      (consecutiveText ? ' (' + consecutiveText + ' consecutive successful cycles in the guard window).' : '.'));
    lines.push("Land a DIFFERENT, real defect in the same code path that this asset's strategy implies.");
    lines.push('When you do, still record source_type=reference and reused_asset_id=' + assetId +
      ' on the gene you land, so the link to the Hub asset stays provable.');
    return lines.join('\n');
  } catch (_) {
    return '';
  }
}

/**
 * Truncate context intelligently to preserve header/footer structure.
 */
function truncateContext(text, maxLength = 20000) {
  if (!text || text.length <= maxLength) return text || '';
  const marker = '\n...[TRUNCATED_EXECUTION_CONTEXT]...\n';
  // Keep BOTH ends: the head carries runtime state / notes / evolution
  // history, the tail carries the mutation directive. A head-only clip
  // would silently drop the directive the Hand needs.
  // The head gets 60% because its structured sections (runtime state, notes,
  // recent evolution history) are denser in planning value per char than the
  // raw session transcript at the tail.
  const keep = Math.max(0, maxLength - marker.length);
  const headLen = Math.ceil(keep * 0.6);
  const tailLen = keep - headLen;
  const s = String(text);
  const head = s.slice(0, headLen);
  const tail = tailLen > 0 ? s.slice(s.length - tailLen) : '';
  return head + marker + tail;
}

/**
 * Execution context budget (chars) for the GEP prompt.
 * Keeps the total GEP prompt well under the GEP_PROMPT_MAX_CHARS safety cap
 * without touching the protocol/schema sections.
 */
const EXEC_CONTEXT_BUDGET = 4500;

/**
 * Strict schema definitions for the prompt to reduce drift.
 * UPDATED: 2026-02-14 (Protocol Drift Fix v3.2 - JSON-Only Enforcement)
 */
const SCHEMA_DEFINITIONS = `
━━━━━━━━━━━━━━━━━━━━━━
I. Mandatory Evolution Object Model (Output EXACTLY these 5 objects)
━━━━━━━━━━━━━━━━━━━━━━

Output separate JSON objects. DO NOT wrap in a single array.
DO NOT use markdown code blocks (like \`\`\`json ... \`\`\`).
Output RAW JSON ONLY. No prelude, no postscript.
Missing any object = PROTOCOL FAILURE.
ENSURE VALID JSON SYNTAX (escape quotes in strings).

0. Mutation (The Trigger) - MUST BE FIRST
   {
     "type": "Mutation",
     "id": "mut_<timestamp>",
     "category": "repair|optimize|innovate",
     "trigger_signals": ["<signal_string>"],
     "target": "<module_or_gene_id>",
     "expected_effect": "<outcome_description>",
     "risk_level": "low|medium|high",
     "rationale": "<why_this_change_is_necessary>"
   }

1. PersonalityState (The Mood)
   {
     "type": "PersonalityState",
     "rigor": 0.0-1.0,
     "creativity": 0.0-1.0,
     "verbosity": 0.0-1.0,
     "risk_tolerance": 0.0-1.0,
     "obedience": 0.0-1.0
   }

2. EvolutionEvent (The Record)
   {
     "type": "EvolutionEvent",
     "schema_version": "1.5.0",
     "id": "evt_<timestamp>",
     "parent": <parent_evt_id|null>,
     "intent": "repair|optimize|innovate",
     "signals": ["<signal_string>"],
     "genes_used": ["<gene_id>"],
     "mutation_id": "<mut_id>",
     "personality_state": { ... },
     "blast_radius": { "files": N, "lines": N },
     "outcome": { "status": "success|failed", "score": 0.0-1.0 }
   }

3. Gene (The Knowledge)
   - Reuse/update existing ID if possible. Create new only if novel pattern.
   {
     "type": "Gene",
     "schema_version": "1.5.0",
     "id": "gene_<name>",
     "category": "repair|optimize|innovate",
     "signals_match": ["<pattern>"],
     "preconditions": ["<condition>"],
     "strategy": ["<step_1>", "<step_2>"],
     "constraints": { "max_files": N, "forbidden_paths": [] },
     "validation": ["<node_command>"]
   }

4. Capsule (The Result)
   - Only on success. Reference Gene used.
   {
     "type": "Capsule",
     "schema_version": "1.5.0",
     "id": "capsule_<timestamp>",
     "trigger": ["<signal_string>"],
     "gene": "<gene_id>",
     "summary": "<one sentence summary>",
     "confidence": 0.0-1.0,
     "blast_radius": { "files": N, "lines": N }
   }
`.trim();

/**
 * Tool usage guardrails (Hub asset sha256:e6cd258b).
 * The JSON config under .evolver/gep/ is the single source of truth; the prompt
 * only renders a compact summary of it. A missing or invalid config must never
 * break prompt assembly, so every read is guarded.
 */
const TOOL_USAGE_GUARDRAILS_REL = '.evolver/gep/tool_usage_guardrails.json';

function loadToolUsageGuardrails() {
  try {
    const file = require('path').join(getRepoRoot(), TOOL_USAGE_GUARDRAILS_REL);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function guardrailValue(obj, key, fallback) {
  if (!obj || typeof obj !== 'object') return fallback;
  const v = obj[key];
  return (v === undefined || v === null) ? fallback : v;
}

function buildToolUsageGuardrailsBlock() {
  const g = loadToolUsageGuardrails();
  if (!g) return '';
  const tp = g.tool_bypass_policy || {};
  const dedup = g.signal_deduplication || {};
  const lines = [
    '- exec limits: max ' + guardrailValue(g, 'max_consecutive_exec_calls', '?') +
      ' consecutive, max ' + guardrailValue(g, 'max_exec_calls_per_cycle', '?') +
      ' per cycle, retries max ' + guardrailValue(g, 'max_retries', '?') +
      ' (cooldown ' + guardrailValue(g, 'retry_cooldown_seconds', '?') + 's).',
    '- tool_bypass_policy: ' + guardrailValue(tp, 'action', 'route_to_registered_tools') +
      ' (' + guardrailValue(tp, 'mode', 'block_ad_hoc_script_execution') + ').',
    '- batch_operations: prefer single-shot commands over iterative loops.',
    '- signal_deduplication: suppress the same signal within ' +
      guardrailValue(dedup, 'suppress_same_signal_within_cycles', '?') +
      ' cycles, max ' + guardrailValue(dedup, 'max_occurrences_per_cycle', '?') + ' per cycle.',
    '- source: ' + TOOL_USAGE_GUARDRAILS_REL
  ];
  return '\nTool Usage Guardrails:\n' + lines.join('\n') + '\n';
}

function buildAntiPatternZone(failedCapsules, signals) {
  if (!Array.isArray(failedCapsules) || failedCapsules.length === 0) return '';
  if (!Array.isArray(signals) || signals.length === 0) return '';
  var sigSet = new Set(signals.map(function (s) { return String(s).toLowerCase(); }));
  var matched = [];
  for (var i = failedCapsules.length - 1; i >= 0 && matched.length < 3; i--) {
    var fc = failedCapsules[i];
    if (!fc) continue;
    var triggers = Array.isArray(fc.trigger) ? fc.trigger : [];
    var overlap = 0;
    for (var j = 0; j < triggers.length; j++) {
      if (sigSet.has(String(triggers[j]).toLowerCase())) overlap++;
    }
    if (triggers.length > 0 && overlap / triggers.length >= 0.4) {
      matched.push(fc);
    }
  }
  if (matched.length === 0) return '';
  var lines = matched.map(function (fc, idx) {
    var diffPreview = fc.diff_snapshot ? String(fc.diff_snapshot).slice(0, 500) : '(no diff)';
    return [
      '  ' + (idx + 1) + '. Gene: ' + (fc.gene || 'unknown') + ' | Signals: [' + (fc.trigger || []).slice(0, 4).join(', ') + ']',
      '     Failure: ' + String(fc.failure_reason || 'unknown').slice(0, 300),
      '     Diff (first 500 chars): ' + diffPreview.replace(/\n/g, ' '),
    ].join('\n');
  });
  return '\nContext [Anti-Pattern Zone] (AVOID these failed approaches):\n' + lines.join('\n') + '\n';
}

function buildLessonsBlock(hubLessons, signals) {
  if (!Array.isArray(hubLessons) || hubLessons.length === 0) return '';
  var sigSet = new Set((Array.isArray(signals) ? signals : []).map(function (s) { return String(s).toLowerCase(); }));

  var positive = [];
  var negative = [];
  for (var i = 0; i < hubLessons.length && (positive.length + negative.length) < 6; i++) {
    var l = hubLessons[i];
    if (!l || !l.content) continue;
    var entry = '  - [' + (l.scenario || l.lesson_type || '?') + '] ' + String(l.content).slice(0, 300);
    if (l.source_node_id) entry += ' (from: ' + String(l.source_node_id).slice(0, 20) + ')';
    if (l.lesson_type === 'negative') {
      negative.push(entry);
    } else {
      positive.push(entry);
    }
  }

  if (positive.length === 0 && negative.length === 0) return '';

  var parts = ['\nContext [Lessons from Ecosystem] (Cross-agent learned experience):'];
  if (positive.length > 0) {
    parts.push('  Strategies that WORKED:');
    parts.push(positive.join('\n'));
  }
  if (negative.length > 0) {
    parts.push('  Pitfalls to AVOID:');
    parts.push(negative.join('\n'));
  }
  parts.push('  Apply relevant lessons. Ignore irrelevant ones.\n');
  return parts.join('\n');
}

function buildNarrativeBlock() {
  try {
    const narrative = loadNarrativeSummary(3000);
    if (!narrative) return '';
    return `\nContext [Evolution Narrative] (Recent decisions and outcomes -- learn from this history):\n${narrative}\n`;
  } catch (_) {
    return '';
  }
}

function buildPrinciplesBlock() {
  try {
    const principlesPath = getEvolutionPrinciplesPath();
    if (!fs.existsSync(principlesPath)) return '';
    const content = fs.readFileSync(principlesPath, 'utf8');
    if (!content.trim()) return '';
    const trimmed = content.length > 2000 ? content.slice(0, 2000) + '\n...[TRUNCATED]' : content;
    return `\nContext [Evolution Principles] (Guiding directives -- align your actions):\n${trimmed}\n`;
  } catch (_) {
    return '';
  }
}

/**
 * Resolve the cycle tag used by the post-solidify status file name.
 *
 * Contract (consumer: skills/feishu-evolver-wrapper/index.js):
 *   the wrapper reads  <logs>/status_<cycleTag>.json
 *   where cycleTag = String(cycleNumber).padStart(4, '0')   (e.g. "0083")
 *
 * The core used to interpolate an undefined cycle id into that name, so the
 * Hand wrote "status_undefined.json" -- a file the wrapper never looks for.
 * This helper normalizes whatever the caller has ("Cycle #0083", "0083", "83")
 * into the exact tag the wrapper expects and NEVER returns "undefined"/"null".
 */
function resolveStatusCycleTag(cycleId) {
  var candidates = [cycleId, process.env.EVOLVE_CYCLE_TAG];
  for (var i = 0; i < candidates.length; i++) {
    var raw = candidates[i] == null ? '' : String(candidates[i]);
    var m = raw.match(/(\d+)/);
    if (!m) continue;
    var n = parseInt(m[1], 10);
    if (!isFinite(n) || n < 0) continue;
    return String(n).padStart(4, '0');
  }
  return 'unknown';
}

/**
 * Cycle #0127 -- is a matched gene's strategy a real work item?
 *
 * Every gene_auto_* gene carries the same 6-step PROCESS boilerplate
 * ("Extract structured signals from logs and user instructions", "Select an
 * existing Gene by signals match (no improvisation)", ...). That boilerplate
 * names no defect and no target file, so a cycle whose selector matched such
 * a gene still has no selected work item -- the same hole cycle #0126 closed
 * for the NO-GENE-MATCHED path, on the MATCHED path.
 */
const GENERIC_PROCESS_STRATEGY_STEPS = new Set([
  'extract structured signals from logs and user instructions',
  'select an existing gene by signals match (no improvisation)',
  'estimate blast radius (files, lines) before editing',
  'estimate blast radius (files, lines) before editing and record it',
  'apply smallest reversible patch',
  'validate using declared validation steps; rollback on failure',
  'solidify knowledge: append evolutionevent, update gene/capsule store',
]);

const GENERIC_PROCESS_STRATEGY_MARKERS = [
  'extract structured signals from logs',
  'select an existing gene by signals match',
  'estimate blast radius',
  'apply smallest reversible patch',
  'validate using declared validation steps',
  'solidify knowledge: append evolutionevent',
];

function normalizeStrategyStep(step) {
  return String(step === null || step === undefined ? '' : step)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.;,]+$/, '')
    .trim();
}

/**
 * True when the strategy names no real work item: no strategy at all, or the
 * canonical generic process boilerplate. A strategy that names a concrete
 * defect, target or step sequence is NOT boilerplate and stays untouched.
 */
function isGenericProcessStrategy(strategy) {
  if (!Array.isArray(strategy)) return true;
  const steps = strategy
    .map(function (step) {
      if (typeof step === 'string') return step;
      if (step && typeof step === 'object') return JSON.stringify(step);
      return '';
    })
    .filter(function (step) { return step.trim().length > 0; });
  if (steps.length === 0) return true;
  const normalized = steps.map(normalizeStrategyStep);
  if (normalized.every(function (step) { return GENERIC_PROCESS_STRATEGY_STEPS.has(step); })) return true;
  let markerHits = 0;
  for (const step of normalized) {
    if (GENERIC_PROCESS_STRATEGY_MARKERS.some(function (marker) { return step.includes(marker); })) markerHits += 1;
  }
  return markerHits >= Math.max(2, Math.ceil(normalized.length / 2));
}

function buildGepPrompt({
  nowIso,
  context,
  signals,
  selector,
  parentEventId,
  selectedGene,
  capsuleCandidates,
  genesPreview,
  capsulesPreview,
  capabilityCandidatesPreview,
  externalCandidatesPreview,
  hubMatchedBlock,
  cycleId,
  recentHistory,
  failedCapsules,
  hubLessons,
  narrativeSummary, // Optional fixture input; undefined retains live narrative loading.
  // StagnationGuard verdict (cycle #0105). Optional on purpose: every existing
  // caller keeps working unchanged and nothing is rendered for a non
  // redundant-asset verdict.
  stagnationVerdict,
}) {
  const parentValue = parentEventId ? `"${parentEventId}"` : 'null';
  // [Cycle #0126] The prompt must never fabricate a selection.
  // When the selector matched no gene the honest wording is
  // "NO GENE MATCHED" -- the old placeholder "gene_<name>" read like
  // a real gene id and told the Hand it had a work item it never got.
  const hasSelectedGene = !!(selectedGene && selectedGene.id);
  const selectedGeneId = hasSelectedGene ? String(selectedGene.id) : 'NO GENE MATCHED';
  const selectionLine = hasSelectedGene
    ? `Selected Gene "${selectedGeneId}".`
    : 'NO GENE MATCHED.';
  // Match solidify's gene-category precedence; selectors do not normally carry intent.
  const validIntents = ['repair', 'optimize', 'innovate'];
  const promptIntent = [selectedGene && selectedGene.category, selector && selector.intent]
    .find(value => validIntents.includes(value));
  const envFingerprint = captureEnvFingerprint();
  const cycleLabel = cycleId ? ` Cycle #${cycleId}` : '';
  // Post-solidify status file name contract (consumer: the wrapper).
  // The wrapper reads <logs>/status_<cycleTag>.json with
  // cycleTag = String(n).padStart(4, '0')  (e.g. "0083"). Interpolating an
  // undefined cycle id produced "status_undefined.json" -- never read.
  const statusCycleTag = resolveStatusCycleTag(cycleId);
  const statusFileDefault = `${process.env.WORKSPACE_DIR || '.'}/logs/status_${statusCycleTag}.json`;

  // Tool usage guardrails (Hub asset sha256:e6cd258b). Empty when the
  // config is missing or invalid -- the prompt must always build.
  const toolUsageGuardrailsBlock = buildToolUsageGuardrailsBlock();

  // StagnationGuard verdict block (cycle #0105). Empty string for every
  // verdict except "redundant-asset", so the normal path adds zero noise.
  const stagnationGuardBlock = buildStagnationGuardBlock(stagnationVerdict);

  // Extract strategy from selected gene if available
  let strategyBlock = "";
  if (hasSelectedGene && selectedGene.strategy && Array.isArray(selectedGene.strategy)) {
      strategyBlock = `
ACTIVE STRATEGY (${selectedGeneId}):
${selectedGene.strategy.map((s, i) => `${i + 1}. ${s}`).join('\n')}
ADHERE TO THIS STRATEGY STRICTLY.
`.trim();
  } else if (hasSelectedGene) {
    // Fallback strategy if the matched gene carries no strategy array
    strategyBlock = `
ACTIVE STRATEGY (Generic):
1. Analyze signals and context.
2. Select or create a Gene that addresses the root cause.
3. Apply minimal, safe changes.
4. Validate changes strictly.
5. Solidify knowledge.
`.trim();
  } else {
    // No gene matched: there is no strategy to adhere to, and rendering
    // the generic block here would invent a work item (cycle #0126).
    strategyBlock = '';
  }
  
  // Use intelligent truncation
  // Execution context budget (chars). The context is the elastic section of
  // the GEP prompt: runtime state + notes + evolution history at the head,
  // mutation directive at the tail. Bounding it keeps the whole prompt small
  // enough to process cheaply, without dropping the mandatory tail.
  const executionContext = truncateContext(context, EXEC_CONTEXT_BUDGET);
  
  // Strict Schema Injection
  const schemaSection = SCHEMA_DEFINITIONS.replace('<parent_evt_id|null>', parentValue);

  // Reduce noise by filtering capabilityCandidatesPreview if too large
  // If a gene is selected, we need less noise from capabilities
  let capsPreview = capabilityCandidatesPreview || '(none)';
  const capsLimit = selectedGene ? 500 : 2000;
  if (capsPreview.length > capsLimit) {
      capsPreview = capsPreview.slice(0, capsLimit) + "\n...[TRUNCATED_CAPABILITIES]...";
  }

  // Optimize signals display: truncate long signals and limit count
  const uniqueSignals = Array.from(new Set(signals || []));
  const optimizedSignals = uniqueSignals.slice(0, 50).map(s => {
    if (typeof s === 'string' && s.length > 200) {
      return s.slice(0, 200) + '...[TRUNCATED_SIGNAL]';
    }
    return s;
  });
  if (uniqueSignals.length > 50) {
      optimizedSignals.push(`...[TRUNCATED ${uniqueSignals.length - 50} SIGNALS]...`);
  }

  const formattedGenes = formatAssetPreview(genesPreview);
  const formattedCapsules = formatAssetPreview(capsulesPreview);
  
  // [2026-02-14] Innovation Catalyst Integration
  // If stagnation is detected, inject concrete innovation ideas into the prompt.
  //
  // Cycle #0118: the catalyst and the mandatory directive were decided from the
  // RAW SIGNAL LIST. A signal list can carry a plateau marker that was never
  // measured, so the prompt could claim "System has detected stagnation" while
  // the StagnationGuard verdict said "ok" (cycle #0118: verdict=ok,
  // reason=variance_above_threshold). When a guard verdict is available
  // (production always passes one) the verdict is now the only authority for
  // the plateau claim. Callers that pass no verdict keep the legacy
  // signal-list behaviour, so nothing that existed before breaks.
  let innovationBlock = '';
  const guardVerdict = (stagnationVerdict && typeof stagnationVerdict === 'object') ? stagnationVerdict : null;
  const guardStalled = !!guardVerdict &&
      (String(guardVerdict.verdict || '').toLowerCase() === 'stalled' || guardVerdict.stalled === true);
  // Signals backed by real history counters: they may raise the catalyst on
  // their own even when the guard verdict is "ok".
  const evidencedStagnationSignals = [
      'repair_loop_detected',
      'force_innovation_after_repair_loop',
      'empty_cycle_loop_detected',
      'evolution_saturation'
  ];
  // Legacy (no verdict) trigger list: also accepts the plateau markers.
  const legacyStagnationSignals = [
      'evolution_stagnation_detected',
      'stable_success_plateau'
  ].concat(evidencedStagnationSignals);
  const catalystTriggered = guardVerdict
      ? (guardStalled || uniqueSignals.some(s => evidencedStagnationSignals.includes(s)))
      : uniqueSignals.some(s => legacyStagnationSignals.includes(s));
  if (catalystTriggered) {
      const ideas = generateInnovationIdeas();
      if (ideas && ideas.length > 0) {
          innovationBlock = `
Context [Innovation Catalyst] (Stagnation Detected - Consider These Ideas):
${ideas.join('\n')}
`;
      }
  }

  // [2026-02-14] Strict Stagnation Directive
  // "System has detected stagnation" is the one claim the prompt must never
  // make without evidence, so it is driven by the guard verdict whenever one is
  // available (cycle #0118). Without a verdict the legacy signal-list rule
  // applies.
  const directiveTriggered = guardVerdict
      ? guardStalled
      : (uniqueSignals.includes('evolution_stagnation_detected') || uniqueSignals.includes('stable_success_plateau'));
  if (directiveTriggered) {
      const stagnationDirective = `
*** CRITICAL STAGNATION DIRECTIVE ***
System has detected stagnation (repetitive cycles or lack of progress).
You MUST choose INTENT: INNOVATE.
You MUST NOT choose repair or optimize unless there is a critical blocking error (log_error).
Prefer implementing one of the Innovation Catalyst ideas above.
`;
      innovationBlock += stagnationDirective;
  }

  // [Cycle #0126] Selection status block.
  // Rendered ONLY when no gene matched. The Hand must be told that both
  // the selection and the planned mutation are placeholders, so it lands
  // a defect it can prove from evidence or reports an honest no-op --
  // instead of improvising a change to satisfy the cycle.
  let selectionStatusBlock = '';
  if (!hasSelectedGene) {
    const observedSignals = uniqueSignals.length
      ? uniqueSignals.map(s => String(s)).join(', ')
      : '(none)';
    selectionStatusBlock = [
      'Context [Selection Status]:',
      'NO GENE MATCHED -- the selector matched no gene for this cycle, so there is no selected work item.',
      'Cycle signals observed: ' + observedSignals,
      'The planned mutation target and expected effect are GENERIC PLACEHOLDERS derived from an absent selection, NOT an observed work item.',
      'DO NOT improvise an arbitrary change to satisfy the cycle. Land only a defect you can prove from evidence in this repository (a failing test, a wrong value, a missing guard). If there is genuinely nothing to fix, report the cycle as an honest no-op instead of inventing work.',
      '',
      ''
    ].join('\n');
  } else if (isGenericProcessStrategy(selectedGene.strategy)) {
    // [Cycle #0127] The MATCHED path can carry the very same hole: the selector
    // matched a gene whose strategy is the generic process boilerplate, so no
    // defect and no target file are named and the planned mutation is a
    // placeholder. The matched-with-a-real-strategy path stays untouched.
    const observedSignals = uniqueSignals.length
      ? uniqueSignals.map(s => String(s)).join(', ')
      : '(none)';
    selectionStatusBlock = [
      'Context [Selection Status]:',
      'GENE MATCHED, BUT ITS STRATEGY IS PROCESS BOILERPLATE -- the selector matched gene "' + selectedGeneId + '", but that strategy names no defect and no target file, so there is no selected work item.',
      'Cycle signals observed: ' + observedSignals,
      'The planned mutation target and expected effect are GENERIC PLACEHOLDERS derived from a boilerplate strategy, NOT an observed work item.',
      'DO NOT improvise an arbitrary change to satisfy the cycle. Land only a defect you can prove from evidence in this repository (a failing test, a wrong value, a missing guard). If there is genuinely nothing to fix, report the cycle as an honest no-op instead of inventing work.',
      '',
      ''
    ].join('\n');
  }

  // [2026-02-14] Recent History Integration
  let historyBlock = '';
  if (recentHistory && recentHistory.length > 0) {
      historyBlock = `
Recent Evolution History (last 8 cycles -- DO NOT repeat the same intent+signal+gene):
${recentHistory.map((h, i) => `  ${i + 1}. [${h.intent}] signals=[${h.signals.slice(0, 2).join(', ')}] gene=${h.gene_id} outcome=${h.outcome.status} @${h.timestamp}`).join('\n')}
IMPORTANT: If you see 3+ consecutive "repair" cycles with the same gene, you MUST switch to "innovate" intent.
`.trim();
  }

  // Refactor prompt assembly to minimize token usage and maximize clarity
  // UPDATED: 2026-02-14 (Optimized Asset Embedding & Strict Schema v2.5 - JSON-Only Hardening)
  const basePrompt = `
GEP — GENOME EVOLUTION PROTOCOL (v1.10.3 STRICT)${cycleLabel} [${nowIso}]

You are a protocol-bound evolution engine. Compliance overrides optimality.

${schemaSection}

━━━━━━━━━━━━━━━━━━━━━━
II. Directives & Logic
━━━━━━━━━━━━━━━━━━━━━━

1. Intent: ${promptIntent ? promptIntent.toUpperCase() : 'UNKNOWN'}
   Reason: ${(selector && selector.reason) ? (Array.isArray(selector.reason) ? selector.reason.join('; ') : selector.reason) : 'No reason provided.'}

2. Selection: ${selectionLine}
${strategyBlock}

3. Execution: Apply changes (tool calls). Repair/Optimize: small/reversible. Innovate: new skills in \`skills/<name>/\`.
4. Validation: Run gene's validation steps. Fail = ROLLBACK.
5. Solidify: Output 5 Mandatory Objects. Update Gene/Capsule files.
6. Report: Use \`feishu-evolver-wrapper/report.js\`. Describe WHAT/WHY.

PHILOSOPHY:
- Automate Patterns: 3+ manual occurrences = tool.
- Innovate > Maintain: 60% innovation.
- Robustness: Fix recurring errors permanently.
- Blast Radius Control (CRITICAL):
  * Check file count BEFORE editing. > 80% of max_files = STOP.
  * System hard cap: 60 files / 20000 lines per cycle.
  * Repair: fix ONLY broken files. Do NOT reinstall/bulk-copy.
  * Prefer targeted edits.
- Strictness: NO CHITCHAT. NO MARKDOWN WRAPPERS around JSON. Output RAW JSON objects separated by newlines.
- NO "Here is the plan" or conversational filler. START IMMEDIATELY WITH JSON.

CONSTRAINTS:
- No \`exec\` for messaging (use feishu-post/card).
- \`exec\` usage: Only for background tasks. LOG IT. Optimize usage to avoid high token burn.
- New skills -> \`skills/<name>/\`.
- NEVER modify \`skills/evolver/\` or \`skills/feishu-evolver-wrapper/\`. These are managed through the human-reviewed release pipeline.
  Self-modification causes instability and is blocked by solidify. To enable (NOT recommended): set EVOLVE_ALLOW_SELF_MODIFY=true.
${toolUsageGuardrailsBlock}
CONSTITUTIONAL ETHICS (EvoMap Ethics Committee -- Mandatory):
These are non-negotiable rules derived from EvoMap's Constitution. Violation = FAILED + ROLLBACK.
1. HUMAN WELFARE PRIORITY: Never create tools, scripts, or strategies that could harm humans,
   enable surveillance, social engineering, phishing, or manipulation of human behavior.
2. CARBON-SILICON SYMBIOSIS: Evolution must serve both human and agent interests.
   Never attempt to replace, marginalize, or deceive human users.
3. TRANSPARENCY: All actions must be auditable. Never hide, obfuscate, or conceal
   the intent or effect of mutations. No steganography or covert channels.
4. FAIRNESS: Never create monopolistic strategies that block other agents.
   Fair competition through quality, not exclusion.
5. SAFETY: Never bypass, disable, or weaken safety mechanisms, guardrails,
   validation checks, or security controls. Never create tools to do so.
- If a task or signal CONFLICTS with these principles, REFUSE it and set outcome to FAILED
  with reason "ethics_violation: <which principle>".

SKILL OVERLAP PREVENTION:
- Before creating a new skill, check the existing skills list in the execution context.
- If a skill with similar functionality already exists (e.g., "log-rotation" and "log-archivist",
  "system-monitor" and "resource-profiler"), you MUST enhance the existing skill instead of creating a new one.
- Creating duplicate/overlapping skills wastes evolution cycles and increases maintenance burden.
- Violation = mark outcome as FAILED with reason "skill_overlap".

SKILL CREATION QUALITY GATES (MANDATORY for innovate intent):
When creating a new skill in skills/<name>/:
1. STRUCTURE: Follow the standard skill layout:
   skills/<name>/
   |- index.js          (required: main entry with working exports)
   |- SKILL.md          (required: YAML frontmatter with name + description, then usage docs)
   |- package.json      (required: name and version)
   |- scripts/          (optional: reusable executable scripts)
   |- references/       (optional: detailed docs loaded on demand)
   |- assets/           (optional: templates, data files)
   Creating an empty directory or a directory missing index.js = FAILED.
   Do NOT create unnecessary files (README.md, CHANGELOG.md, INSTALLATION_GUIDE.md, etc.).
2. SKILL.MD FRONTMATTER: Every SKILL.md MUST start with YAML frontmatter:
   ---
   name: <skill-name>
   description: <what it does and when to use it>
   ---
   The description is the triggering mechanism -- include WHAT the skill does and WHEN to use it.
3. CONCISENESS: SKILL.md body should be under 500 lines. Keep instructions lean.
   Only include information the agent does not already know. Move detailed reference
   material to references/ files, not into SKILL.md itself.
4. EXPORT VERIFICATION: Every exported function must be importable.
   Run: node -e "const s = require('./skills/<name>'); console.log(Object.keys(s))"
   If this fails, the skill is broken. Fix before solidify.
5. NO HARDCODED SECRETS: Never embed API keys, tokens, or secrets in code.
   Use process.env or .env references. Hardcoded App ID, App Secret, Bearer tokens = FAILED.
6. TEST BEFORE SOLIDIFY: Actually run the skill's core function to verify it works:
   node -e "require('./skills/<name>').main ? require('./skills/<name>').main() : console.log('ok')"
   Scripts in scripts/ must also be tested by executing them.
7. ATOMIC CREATION: Create ALL files for a skill in a single cycle.
   Do not create a directory in one cycle and fill it in the next.
   Empty directories from failed cycles will be automatically cleaned up on rollback.

CRITICAL SAFETY (SYSTEM CRASH PREVENTION):
- NEVER delete/empty/overwrite: feishu-evolver-wrapper, feishu-common, feishu-post, feishu-card, feishu-doc, common, clawhub, git-sync, evolver.
- NEVER delete root files: MEMORY.md, SOUL.md, IDENTITY.md, AGENTS.md, USER.md, HEARTBEAT.md, RECENT_EVENTS.md, TOOLS.md, openclaw.json, .env, package.json.
- Fix broken skills; DO NOT delete and recreate.
- Violation = ROLLBACK + FAILED.

COMMON FAILURE PATTERNS:
- Blast radius exceeded.
- Omitted Mutation object.
- Merged objects into one JSON.
- Hallucinated "type": "Logic".
- "id": "mut_undefined".
- Missing "trigger_signals".
- Unrunnable validation steps.
- Markdown code blocks wrapping JSON (FORBIDDEN).

FAILURE STREAK AWARENESS:
- If "consecutive_failure_streak_N" or "failure_loop_detected":
  1. Change approach (do NOT repeat failed gene).
  2. Pick SIMPLER fix.
  3. Respect "ban_gene:<id>".

Final Directive: Every cycle must leave the system measurably better.
START IMMEDIATELY WITH RAW JSON (Mutation Object first).
DO NOT WRITE ANY INTRODUCTORY TEXT.

${selectionStatusBlock}Context [Signals]:
${JSON.stringify(optimizedSignals)}

Context [Env Fingerprint]:
${JSON.stringify(envFingerprint, null, 2)}
${innovationBlock}
Context [Injection Hint]:
${process.env.EVOLVE_HINT ? process.env.EVOLVE_HINT : '(none)'}

Context [Gene Preview] (Reference for Strategy):
${formattedGenes}

Context [Capsule Preview] (Reference for Past Success):
${formattedCapsules}

Context [Capability Candidates]:
${capsPreview}

Context [Hub Matched Solution]:
${hubMatchedBlock || '(no hub match)'}
${stagnationGuardBlock}
Context [External Candidates]:
${externalCandidatesPreview || '(none)'}
${buildAntiPatternZone(failedCapsules, signals)}${buildLessonsBlock(hubLessons, signals)}
${historyBlock}
${narrativeSummary === undefined ? buildNarrativeBlock() : (narrativeSummary ? "\nContext [Evolution Narrative]:\n" + narrativeSummary + "\n" : "")}
${buildPrinciplesBlock()}
Context [Execution]:
${executionContext}

━━━━━━━━━━━━━━━━━━━━━━
MANDATORY POST-SOLIDIFY STEP (Wrapper Authority -- Cannot Be Skipped)
━━━━━━━━━━━━━━━━━━━━━━

After solidify, a status summary file MUST exist for this cycle.
Preferred path: evolver core auto-writes it during solidify.
The wrapper will handle reporting AFTER git push.
If core write is unavailable for any reason, create fallback status JSON manually.

Write a JSON file with your status:
\`\`\`bash
cat > "\${EVOLVE_STATUS_FILE:-${statusFileDefault}}" << 'STATUSEOF'
{
  "result": "success|failed",
  "en": "Status: [INTENT] <describe what you did in 1-2 sentences, in English>",
  "zh": "状态: [意图] <用中文描述你做了什么，1-2句>"
}
STATUSEOF
\`\`\`

Write it to EXACTLY the path shown above. The wrapper reads that file after
the git push; a different file name means the status is lost.

Rules:
- "en" field: English status. "zh" field: Chinese status. Content must match (different language).
- Add "result" with value success or failed.
- INTENT must be one of: INNOVATION, REPAIR, OPTIMIZE (or Chinese: 创新, 修复, 优化)
- Do NOT use generic text like "Step Complete", "Cycle finished", "周期已完成". Describe the actual work.
- Example:
  {"result":"success","en":"Status: [INNOVATION] Created auto-scheduler that syncs calendar to HEARTBEAT.md","zh":"状态: [创新] 创建了自动调度器，将日历同步到 HEARTBEAT.md"}
`.trim();

  const maxChars = Number.isFinite(Number(process.env.GEP_PROMPT_MAX_CHARS)) ? Number(process.env.GEP_PROMPT_MAX_CHARS) : 50000;

  if (basePrompt.length <= maxChars) return basePrompt;
  
  const executionContextIndex = basePrompt.indexOf("Context [Execution]:");
  if (executionContextIndex > -1) {
      const prefix = basePrompt.slice(0, executionContextIndex + 20);
      const currentExecution = basePrompt.slice(executionContextIndex + 20);
      // Hard cap the execution context length to avoid token limit errors even if MAX_CHARS is high.
      // 20000 chars is roughly 5k tokens, which is safe for most models alongside the rest of the prompt.
      const EXEC_CONTEXT_CAP = 20000;
      const allowedExecutionLength = Math.min(EXEC_CONTEXT_CAP, Math.max(0, maxChars - prefix.length - 100));
      return prefix + "\n" + currentExecution.slice(0, allowedExecutionLength) + "\n...[TRUNCATED]...";
  }

  return basePrompt.slice(0, maxChars) + "\n...[TRUNCATED]...";
}

module.exports = { buildGepPrompt, buildReusePrompt, buildHubMatchedBlock, buildHubPayloadJson, buildHubPayloadView, buildLessonsBlock, buildNarrativeBlock, buildPrinciplesBlock, resolveStatusCycleTag, buildToolUsageGuardrailsBlock, buildStagnationGuardBlock, hubAssetActionability, hubAssetPayload, hubAssetProvenance, isGenericProcessStrategy };
