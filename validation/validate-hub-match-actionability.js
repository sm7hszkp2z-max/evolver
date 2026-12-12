#!/usr/bin/env node
// Cycle #0127 validation: a Hub hit is only a reuse when the matched asset
// actually carries actionable content.
//
// Cycle #0127 matched sha256:99bac6c0..., whose payload carried a summary, an
// outcome, a trigger and one paragraph of boilerplate content -- but NO
// strategy steps and NO anti_patterns. The prompt still called it a
// "STRONG REFERENCE" and told the Hand to use it as its primary approach,
// while the rendered block carried zero strategy steps, and the ledger
// credited the asset as a reused reference.
//
// This script is deliberately self-contained: in-memory fixtures only, no live
// repo state. When the saved cycle #0127 prompt is on disk it is used as the
// behavioural proof (real payload -> patched block).
'use strict';

const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..');
const {
  buildGepPrompt,
  buildHubMatchedBlock,
  hubAssetActionability,
  hubAssetProvenance,
  isGenericProcessStrategy,
} = require(path.join(repoRoot, 'src', 'gep', 'prompt.js'));

const REAL_ASSET_ID = 'sha256:99bac6c081ee3c808ceb38de9226fe00bdcebb74d5a7fc20c621793f40440cc4';
const REAL_GENE_ID = 'sha256:e467ad7979a87976e8a147dc4b6e2dbc18fbef8775c4721e7305d9fd56dd6710';

// The REAL cycle #0127 Hub payload, copied verbatim from the saved cycle
// prompt (Context [Hub Matched Solution] -> Payload).
const REAL_CYCLE_0127_PAYLOAD = {
  gene: REAL_GENE_ID,
  type: 'Capsule',
  asset_id: REAL_ASSET_ID,
  summary: 'Validated solution for processing external task injection with proper authorization and security controls',
  outcome: {
    score: 0.88,
    status: 'success',
  },
  trigger: [
    'binjected',
    'external_task',
  ],
  content: 'This task involves processing external task injection with proper validation and authorization checks. The solution validates all input parameters, applies appropriate access control policies, and ensures data integrity throughout the processing pipeline.',
  dropped_fields: [
    'confidence',
    'model_name',
    'validation',
    'blast_radius',
    'schema_version',
    'success_streak',
    'env_fingerprint',
  ],
};

const ACTIONABLE_STRATEGY = [
  'Analyze tool usage patterns and find the root cause of repetition',
  'Enforce exec limits and route ad-hoc script execution to registered tools',
];
const ACTIONABLE_PAYLOAD = {
  id: 'capsule_actionable_fixture',
  gene: 'gene_gep_optimize_tool_usage',
  type: 'Capsule',
  asset_id: 'sha256:hubmatchactionabilityactionablefixture00000000000000',
  summary: 'An asset that actually carries a strategy',
  strategy: ACTIONABLE_STRATEGY,
  anti_patterns: ['repeated exec calls without batching'],
  outcome: { status: 'success', score: 0.73 },
  trigger: ['repeated_tool_usage:exec'],
};

const BOILERPLATE_STRATEGY = [
  'Extract structured signals from logs and user instructions',
  'Select an existing Gene by signals match (no improvisation)',
  'Estimate blast radius (files, lines) before editing and record it',
  'Apply smallest reversible patch',
  'Validate using declared validation steps; rollback on failure',
  'Solidify knowledge: append EvolutionEvent, update Gene/Capsule store',
];

const REAL_STRATEGY = [
  'Extract signals and determine selection rationale via Selector JSON',
  'Prefer reusing existing Gene/Capsule; only create if no match exists',
  'Refactor prompt assembly to embed assets (genes, capsules, parent event)',
  'Reduce noise and ambiguity; enforce strict output schema',
];

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log('[PASS] ' + name);
  } else {
    failures += 1;
    console.error('[FAIL] ' + name + (detail ? ' -- ' + detail : ''));
  }
}

function build(extra) {
  return buildGepPrompt(Object.assign({
    nowIso: '2026-12-12T17:03:33.639Z',
    context: 'validation context',
    signals: ['external_task', 'no_actionable_signals'],
    selector: { intent: 'optimize', reason: 'signals match gene.signals_match' },
    parentEventId: 'evt_validation',
    selectedGene: null,
    capsuleCandidates: [],
    genesPreview: [],
    capsulesPreview: [],
    capabilityCandidatesPreview: '(none)',
    externalCandidatesPreview: '(none)',
    narrativeSummary: '',
    cycleId: '0127'
  }, extra || {}));
}

const limit = Number(JSON.parse(
  fs.readFileSync(path.join(repoRoot, '.evolver/gep/tool_usage_guardrails.json'), 'utf8')
).hub_payload_max_chars);

// 1. Actionability verdict.
check('the real cycle #0127 payload is not actionable', hubAssetActionability(REAL_CYCLE_0127_PAYLOAD).actionable === false);
check('the real cycle #0127 payload names its reason', hubAssetActionability(REAL_CYCLE_0127_PAYLOAD).reason === 'no_strategy_no_anti_patterns');
check('an asset with a strategy is actionable', hubAssetActionability(ACTIONABLE_PAYLOAD).actionable === true);
check('an asset with only anti_patterns is actionable', hubAssetActionability({ anti_patterns: ['x'] }).actionable === true);
check('an asset with empty arrays is not actionable', hubAssetActionability({ strategy: [], anti_patterns: [] }).actionable === false);

// 2. The actionable path is unchanged.
const goodBlock = buildHubMatchedBlock({
  capsule: { payload: ACTIONABLE_PAYLOAD, asset_id: ACTIONABLE_PAYLOAD.asset_id, confidence: 0.73 }
});
check('an actionable asset is still a STRONG REFERENCE', goodBlock.includes('Hub Matched Solution (STRONG REFERENCE):'));
check('an actionable asset is still the primary approach', goodBlock.includes('Use this as your primary approach if applicable. Adapt to local context.'));
check('an actionable asset still renders its strategy list', goodBlock.includes('- Strategy:'));
for (const step of ACTIONABLE_STRATEGY) {
  check('actionable strategy step survives: ' + step, goodBlock.includes(step));
}
check('an actionable asset gets no non-actionable noise', !goodBlock.includes('NON-ACTIONABLE'));

// 3. The content-free path is honest.
const badBlock = buildHubMatchedBlock({
  capsule: { payload: REAL_CYCLE_0127_PAYLOAD, asset_id: REAL_ASSET_ID, confidence: 0.88 }
});
check('a content-free asset is not a STRONG REFERENCE', !badBlock.includes('STRONG REFERENCE'));
check('a content-free asset is not the primary approach', !badBlock.includes('Use this as your primary approach'));
check('a content-free asset is announced as NON-ACTIONABLE', badBlock.includes('Hub Matched Solution (NON-ACTIONABLE MATCH -- this asset carries no strategy steps):'));
check('a content-free asset carries the honest no-op instruction', badBlock.includes('This asset carries NO strategy steps and NO anti_patterns') && badBlock.includes('Do not implement it.') && badBlock.includes('honest no-op'));
check('a content-free asset keeps its asset id visible', badBlock.includes(REAL_ASSET_ID));
check('a content-free asset keeps its gene id visible', badBlock.includes(REAL_GENE_ID));
const badMatch = badBlock.match(/```json\n([\s\S]*?)\n```/);
check('a content-free asset still embeds a fenced json payload', !!badMatch);
if (badMatch) {
  check('the embedded payload stays within the hub payload cap', badMatch[1].length <= limit, badMatch[1].length + ' > ' + limit);
  let parsed = null;
  try { parsed = JSON.parse(badMatch[1]); } catch (e) { parsed = null; }
  check('the embedded payload is valid JSON', !!parsed && typeof parsed === 'object' && !Array.isArray(parsed));
}

// 4. The matched-gene selection status.
check('the gene_auto_* boilerplate is recognised', isGenericProcessStrategy(BOILERPLATE_STRATEGY) === true);
check('a real strategy is not boilerplate', isGenericProcessStrategy(REAL_STRATEGY) === false);

const boilerplatePrompt = build({
  selectedGene: { id: 'gene_auto_c26ae3c2', category: 'optimize', strategy: BOILERPLATE_STRATEGY }
});
check('the boilerplate-matched prompt carries the selection status block', boilerplatePrompt.includes('Context [Selection Status]:'));
check('the boilerplate-matched prompt says the strategy names no defect', boilerplatePrompt.includes('GENE MATCHED, BUT ITS STRATEGY IS PROCESS BOILERPLATE') && boilerplatePrompt.includes('names no defect and no target file'));
check('the boilerplate-matched prompt flags the placeholder work item', boilerplatePrompt.includes('GENERIC PLACEHOLDERS'));
check('the boilerplate-matched prompt forbids improvising work', boilerplatePrompt.includes('DO NOT improvise an arbitrary change'));
check('the boilerplate-matched prompt allows an honest no-op', boilerplatePrompt.includes('honest no-op'));

const realPrompt = build({
  selectedGene: { id: 'gene_gep_optimize_prompt_and_assets', category: 'optimize', strategy: REAL_STRATEGY }
});
check('the real-strategy prompt renders no selection status block', !realPrompt.includes('Context [Selection Status]'));
check('the real-strategy prompt carries no placeholder warning', !realPrompt.includes('GENERIC PLACEHOLDERS'));
check('the real-strategy prompt still names the gene', realPrompt.includes('Selected Gene "gene_gep_optimize_prompt_and_assets"'));
for (const step of REAL_STRATEGY) {
  check('real strategy step survives: ' + step, realPrompt.includes(step));
}

// 5. Ledger honesty.
const badProvenance = hubAssetProvenance({
  hit: true,
  match: { payload: REAL_CYCLE_0127_PAYLOAD, asset_id: REAL_ASSET_ID },
  asset_id: REAL_ASSET_ID,
  mode: 'reference'
});
check('a content-free asset is recorded as generated', badProvenance.source_type === 'generated', badProvenance.source_type);
check('a content-free asset gets no reused_asset_id', badProvenance.reused_asset_id === null, String(badProvenance.reused_asset_id));
check('a content-free asset is not credited as reused', badProvenance.credited_as_reuse === false);

const goodProvenance = hubAssetProvenance({
  hit: true,
  match: { payload: ACTIONABLE_PAYLOAD, asset_id: ACTIONABLE_PAYLOAD.asset_id },
  asset_id: ACTIONABLE_PAYLOAD.asset_id,
  mode: 'reference'
});
check('an actionable asset is still recorded as a reference', goodProvenance.source_type === 'reference', goodProvenance.source_type);
check('an actionable asset keeps its sha256 id', goodProvenance.reused_asset_id === ACTIONABLE_PAYLOAD.asset_id);

const missProvenance = hubAssetProvenance({ hit: false, reason: 'no_results' });
check('a Hub miss is recorded as generated', missProvenance.source_type === 'generated');
check('a Hub miss has no reused_asset_id', missProvenance.reused_asset_id === null);

// 6. Behavioural proof against the REAL saved cycle #0127 prompt.
const savedPromptPath = process.env.EVOLVE_CYCLE_PROMPT_FILE
  || path.join(process.env.WORKSPACE_DIR || '/home/ralf618/.openclaw/workspace', 'memory', 'evolution', 'gep_prompt_Cycle_#0127_run_1797095013610.txt');
if (fs.existsSync(savedPromptPath)) {
  const saved = fs.readFileSync(savedPromptPath, 'utf8');
  const segment = saved.slice(saved.indexOf('Context [Hub Matched Solution]:'), saved.indexOf('Context [Hub Matched Solution]:') + 8000);
  const payloadMatch = segment.match(/```json\n([\s\S]*?)\n```/);
  check('the saved cycle prompt still carries a hub payload', !!payloadMatch);
  if (payloadMatch) {
    let realPayload = null;
    try { realPayload = JSON.parse(payloadMatch[1]); } catch (e) { realPayload = null; }
    check('the saved cycle payload is valid JSON', !!realPayload);
    if (realPayload) {
      const patched = buildHubMatchedBlock({
        capsule: { payload: realPayload, asset_id: realPayload.asset_id, confidence: 0.88 }
      });
      check('the real payload renders without the STRONG REFERENCE claim', !patched.includes('STRONG REFERENCE'));
      check('the real payload renders without the primary-approach claim', !patched.includes('Use this as your primary approach'));
      check('the real payload renders the honest no-op instruction', patched.includes('honest no-op'));
      const m = patched.match(/```json\n([\s\S]*?)\n```/);
      check('the real payload renders valid JSON within the cap', !!m && m[1].length <= limit);
      if (m) {
        let parsed = null;
        try { parsed = JSON.parse(m[1]); } catch (e) { parsed = null; }
        check('the real payload JSON parses', !!parsed && typeof parsed === 'object');
      }
      console.log('[INFO] behavioural proof: real cycle #0127 payload -> patched block (' + patched.length + ' chars).');
    }
  }
} else {
  console.log('[INFO] behavioural proof skipped: saved cycle prompt not found at ' + savedPromptPath);
}

if (failures > 0) {
  console.error('[FAIL] validate-hub-match-actionability: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log('[SUCCESS] validate-hub-match-actionability: a content-free Hub match is never advertised as a reference and never credited as a reuse.');
