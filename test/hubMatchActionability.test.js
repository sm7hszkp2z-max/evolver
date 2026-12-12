const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildGepPrompt,
  buildHubMatchedBlock,
  hubAssetActionability,
  hubAssetProvenance,
  isGenericProcessStrategy,
} = require('../src/gep/prompt');

// Cycle #0127: the Hub search returned an asset, and the evolver treated that
// as "the Hub asset is a usable reference". It was not: the matched payload
// carried a summary, an outcome, a trigger and one paragraph of boilerplate
// content -- but NO strategy steps and NO anti_patterns. The prompt still
// called it a "STRONG REFERENCE" and told the Hand to use it as its primary
// approach, while the rendered block carried zero strategy steps. The ledger
// then credited the asset as reused, so the cycle claimed it had landed
// something that carried nothing.

const REAL_ASSET_ID = 'sha256:99bac6c081ee3c808ceb38de9226fe00bdcebb74d5a7fc20c621793f40440cc4';
const REAL_GENE_ID = 'sha256:e467ad7979a87976e8a147dc4b6e2dbc18fbef8775c4721e7305d9fd56dd6710';

// The REAL payload of the cycle #0127 Hub match, copied verbatim from the
// saved cycle prompt (Context [Hub Matched Solution] -> Payload).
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

// The canonical gene_auto_* process boilerplate (no defect, no target file).
const BOILERPLATE_STRATEGY = [
  'Extract structured signals from logs and user instructions',
  'Select an existing Gene by signals match (no improvisation)',
  'Estimate blast radius (files, lines) before editing and record it',
  'Apply smallest reversible patch',
  'Validate using declared validation steps; rollback on failure',
  'Solidify knowledge: append EvolutionEvent, update Gene/Capsule store',
];

// A real strategy (gene_gep_optimize_prompt_and_assets, as in cycle #0126).
const REAL_STRATEGY = [
  'Extract signals and determine selection rationale via Selector JSON',
  'Prefer reusing existing Gene/Capsule; only create if no match exists',
  'Refactor prompt assembly to embed assets (genes, capsules, parent event)',
  'Reduce noise and ambiguity; enforce strict output schema',
];

function hubPayloadLimit() {
  const cfgPath = path.resolve(__dirname, '..', '.evolver/gep/tool_usage_guardrails.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  return Number(cfg.hub_payload_max_chars);
}

function buildPrompt(overrides = {}) {
  return buildGepPrompt({
    nowIso: '2026-12-12T17:03:33.639Z',
    context: 'test context',
    signals: ['external_task', 'no_actionable_signals'],
    selector: { intent: 'optimize', reason: 'signals match gene.signals_match' },
    parentEventId: 'evt_test',
    selectedGene: null,
    capsuleCandidates: [],
    genesPreview: [],
    capsulesPreview: [],
    capabilityCandidatesPreview: '(none)',
    externalCandidatesPreview: '(none)',
    cycleId: '0127',
    narrativeSummary: '',
    ...overrides,
  });
}

describe('hubAssetActionability -- what counts as actionable', () => {
  it('calls the real cycle #0127 payload NON-actionable', () => {
    const verdict = hubAssetActionability(REAL_CYCLE_0127_PAYLOAD);
    assert.equal(verdict.actionable, false);
    assert.equal(verdict.reason, 'no_strategy_no_anti_patterns');
  });

  it('calls an asset with a strategy actionable', () => {
    const verdict = hubAssetActionability(ACTIONABLE_PAYLOAD);
    assert.equal(verdict.actionable, true);
    assert.equal(verdict.reason, 'strategy_present');
  });

  it('calls an asset with only anti_patterns actionable', () => {
    const verdict = hubAssetActionability({ anti_patterns: ['repeated exec calls without batching'] });
    assert.equal(verdict.actionable, true);
    assert.equal(verdict.reason, 'anti_patterns_present');
  });

  it('calls an asset with empty arrays non-actionable', () => {
    const verdict = hubAssetActionability({ strategy: [], anti_patterns: [] });
    assert.equal(verdict.actionable, false);
  });

  it('reads the payload of a capsule-shaped asset', () => {
    const verdict = hubAssetActionability({ payload: REAL_CYCLE_0127_PAYLOAD });
    assert.equal(verdict.actionable, false);
  });
});

describe('buildHubMatchedBlock -- actionable asset is unchanged', () => {
  const block = buildHubMatchedBlock({
    capsule: { payload: ACTIONABLE_PAYLOAD, asset_id: ACTIONABLE_PAYLOAD.asset_id, confidence: 0.73 },
  });

  it('still calls the asset a STRONG REFERENCE', () => {
    assert.ok(block.includes('Hub Matched Solution (STRONG REFERENCE):'), 'actionable asset keeps the strong reference header');
  });

  it('still tells the Hand to use it as the primary approach', () => {
    assert.ok(block.includes('Use this as your primary approach if applicable. Adapt to local context.'));
  });

  it('still renders the strategy steps', () => {
    assert.ok(block.includes('- Strategy:'), 'the strategy list must still be rendered');
    for (const step of ACTIONABLE_STRATEGY) {
      assert.ok(block.includes(step), 'strategy step must survive: ' + step);
    }
  });

  it('does not add the non-actionable noise', () => {
    assert.ok(!block.includes('NON-ACTIONABLE'), 'an actionable asset gets no non-actionable warning');
    assert.ok(!block.includes('NO strategy steps'), 'an actionable asset gets no empty-strategy warning');
  });
});

describe('buildHubMatchedBlock -- content-free asset (the real cycle #0127 payload)', () => {
  const block = buildHubMatchedBlock({
    capsule: { payload: REAL_CYCLE_0127_PAYLOAD, asset_id: REAL_CYCLE_0127_PAYLOAD.asset_id, confidence: 0.88 },
  });

  it('does not call the asset a STRONG REFERENCE', () => {
    assert.ok(!block.includes('STRONG REFERENCE'), 'a content-free asset must not be a strong reference');
  });

  it('does not tell the Hand to use it as the primary approach', () => {
    assert.ok(!block.includes('Use this as your primary approach'), 'a content-free asset must not be the primary approach');
  });

  it('says the match is non-actionable', () => {
    assert.ok(block.includes('Hub Matched Solution (NON-ACTIONABLE MATCH -- this asset carries no strategy steps):'));
  });

  it('carries the honest no-op instruction', () => {
    assert.ok(block.includes('This asset carries NO strategy steps and NO anti_patterns'));
    assert.ok(block.includes('Do not implement it.'));
    assert.ok(block.includes('honest no-op'));
  });

  it('keeps the matched asset visible', () => {
    assert.ok(block.includes(REAL_ASSET_ID), 'the asset id must stay visible');
    assert.ok(block.includes(REAL_GENE_ID), 'the gene id must stay visible');
    assert.ok(block.includes(REAL_CYCLE_0127_PAYLOAD.summary), 'the summary must stay visible');
  });

  it('keeps the payload valid JSON within the hub payload cap', () => {
    const match = block.match(/```json\n([\s\S]*?)\n```/);
    assert.ok(match, 'the block must embed a fenced json payload');
    const json = match[1];
    assert.ok(json.length <= hubPayloadLimit(), 'rendered payload must stay within the hub payload cap');
    const parsed = JSON.parse(json);
    assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  });
});

describe('buildGepPrompt -- matched gene with boilerplate strategy', () => {
  const prompt = buildPrompt({
    selectedGene: { id: 'gene_auto_c26ae3c2', category: 'optimize', strategy: BOILERPLATE_STRATEGY },
  });

  it('renders the selection status block', () => {
    assert.ok(prompt.includes('Context [Selection Status]:'), 'the matched-but-boilerplate path must carry the selection status block');
  });

  it('says the strategy names no defect and no target', () => {
    assert.ok(prompt.includes('GENE MATCHED, BUT ITS STRATEGY IS PROCESS BOILERPLATE'));
    assert.ok(prompt.includes('names no defect and no target file'));
  });

  it('flags the placeholder work item', () => {
    assert.ok(prompt.includes('GENERIC PLACEHOLDERS'));
  });

  it('forbids improvising work and allows an honest no-op', () => {
    assert.ok(prompt.includes('DO NOT improvise an arbitrary change'));
    assert.ok(prompt.includes('honest no-op'));
  });
});

describe('buildGepPrompt -- matched gene with a real strategy is unchanged', () => {
  const prompt = buildPrompt({
    selectedGene: { id: 'gene_gep_optimize_prompt_and_assets', category: 'optimize', strategy: REAL_STRATEGY },
  });

  it('renders no selection status block', () => {
    assert.ok(!prompt.includes('Context [Selection Status]'), 'a real strategy must not trigger the placeholder warning');
    assert.ok(!prompt.includes('GENERIC PLACEHOLDERS'));
    assert.ok(!prompt.includes('DO NOT improvise an arbitrary change'));
  });

  it('still names the gene and renders its strategy', () => {
    assert.ok(prompt.includes('Selected Gene "gene_gep_optimize_prompt_and_assets"'));
    assert.ok(prompt.includes('ACTIVE STRATEGY (gene_gep_optimize_prompt_and_assets)'));
    for (const step of REAL_STRATEGY) {
      assert.ok(prompt.includes(step), 'strategy step must survive: ' + step);
    }
  });
});

describe('isGenericProcessStrategy', () => {
  it('flags the gene_auto_* boilerplate', () => {
    assert.equal(isGenericProcessStrategy(BOILERPLATE_STRATEGY), true);
  });

  it('flags an empty or missing strategy', () => {
    assert.equal(isGenericProcessStrategy([]), true);
    assert.equal(isGenericProcessStrategy(undefined), true);
  });

  it('does not flag a real strategy', () => {
    assert.equal(isGenericProcessStrategy(REAL_STRATEGY), false);
  });
});

describe('ledger provenance -- a content-free asset is not a reuse', () => {
  it('records source_type generated and no reused_asset_id for the real payload', () => {
    const provenance = hubAssetProvenance({
      hit: true,
      match: { payload: REAL_CYCLE_0127_PAYLOAD, asset_id: REAL_ASSET_ID },
      asset_id: REAL_ASSET_ID,
      mode: 'reference',
    });
    assert.equal(provenance.source_type, 'generated');
    assert.equal(provenance.reused_asset_id, null);
    assert.equal(provenance.credited_as_reuse, false);
    assert.equal(provenance.reason, 'no_strategy_no_anti_patterns');
  });

  it('still credits an actionable asset as a reference', () => {
    const provenance = hubAssetProvenance({
      hit: true,
      match: { payload: ACTIONABLE_PAYLOAD, asset_id: ACTIONABLE_PAYLOAD.asset_id },
      asset_id: ACTIONABLE_PAYLOAD.asset_id,
      mode: 'reference',
    });
    assert.equal(provenance.source_type, 'reference');
    assert.equal(provenance.reused_asset_id, ACTIONABLE_PAYLOAD.asset_id);
    assert.equal(provenance.credited_as_reuse, true);
  });

  it('records generated for a miss', () => {
    const provenance = hubAssetProvenance({ hit: false, reason: 'no_results' });
    assert.equal(provenance.source_type, 'generated');
    assert.equal(provenance.reused_asset_id, null);
  });
});
