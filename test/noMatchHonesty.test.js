const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildGepPrompt } = require('../src/gep/prompt');
const { buildMutation } = require('../src/gep/mutation');

// Cycle #0126: a cycle whose selector matched NO gene used to render the
// unresolved placeholder "gene_<name>" plus the generic strategy boilerplate,
// so the Hand received no real work item and was free to improvise an
// arbitrary patch. The prompt must be honest about the missing selection, and
// the mutation builder must not invent a work item out of the absence of
// evidence.

const MATCHED_GENE_ID = 'gene_gep_optimize_prompt_and_assets';
const MATCHED_STRATEGY = ['Refactor prompt assembly to embed assets', 'Reduce noise and ambiguity'];

function build(overrides = {}) {
  return buildGepPrompt({
    nowIso: '2026-12-11T17:03:40.719Z',
    context: 'test context',
    signals: ['no_actionable_signals'],
    selector: { intent: 'optimize', reason: 'no matching gene found' },
    parentEventId: 'evt_test',
    selectedGene: null,
    capsuleCandidates: [],
    genesPreview: [],
    capsulesPreview: [],
    capabilityCandidatesPreview: '(none)',
    externalCandidatesPreview: '(none)',
    cycleId: '0126',
    narrativeSummary: '', // Keep live cycle history out of the fixture.
    ...overrides,
  });
}

describe('buildGepPrompt -- no gene matched', () => {
  const prompt = build();

  it('never renders the unresolved gene_<name> placeholder', () => {
    assert.ok(!prompt.includes('Selected Gene "gene_<name>"'), 'prompt must not claim a placeholder gene');
    assert.ok(!prompt.includes('gene_<name>".'), 'prompt must not claim a placeholder gene');
  });

  it('states that no gene matched', () => {
    assert.ok(prompt.includes('NO GENE MATCHED'), 'prompt must report the missing selection');
    assert.ok(prompt.includes('2. Selection: NO GENE MATCHED.'), 'selection line must report the missing selection');
  });

  it('renders the selection status context block', () => {
    assert.ok(prompt.includes('Context [Selection Status]:'), 'prompt must carry the selection status block');
  });

  it('names the observed signals', () => {
    assert.ok(prompt.includes('no_actionable_signals'), 'selection status must name the observed signals');
  });

  it('marks the planned mutation as a generic placeholder', () => {
    assert.ok(prompt.includes('GENERIC PLACEHOLDERS'), 'selection status must flag the placeholder work item');
  });

  it('forbids improvising work', () => {
    assert.ok(prompt.includes('DO NOT improvise an arbitrary change'), 'selection status must forbid improvisation');
    assert.ok(prompt.includes('honest no-op'), 'selection status must allow an honest no-op');
  });

  it('does not render the generic strategy boilerplate', () => {
    assert.ok(!prompt.includes('ACTIVE STRATEGY (Generic)'), 'no gene means no strategy to adhere to');
  });
});

describe('buildGepPrompt -- matched gene stays byte-identical in substance', () => {
  const prompt = build({
    selectedGene: { id: MATCHED_GENE_ID, category: 'optimize', strategy: MATCHED_STRATEGY },
  });

  it('still names the selected gene', () => {
    assert.ok(prompt.includes('Selected Gene "' + MATCHED_GENE_ID + '"'), 'matched path must name the gene');
  });

  it('still renders the gene strategy', () => {
    assert.ok(prompt.includes('ACTIVE STRATEGY (' + MATCHED_GENE_ID + ')'), 'matched path must render the gene strategy');
  });

  it('adds no selection-status noise', () => {
    assert.ok(!prompt.includes('NO GENE MATCHED'), 'matched path must not mention NO GENE MATCHED');
    assert.ok(!prompt.includes('Context [Selection Status]'), 'matched path must not render the selection status block');
    assert.ok(!prompt.includes('GENERIC PLACEHOLDERS'), 'matched path must not carry placeholder warnings');
  });
});

describe('buildMutation -- nothing observed', () => {
  const m = buildMutation({ signals: ['no_actionable_signals'] });

  it('is not planned as an innovation', () => {
    assert.notEqual(m.category, 'innovate');
  });

  it('does not claim to escape a local optimum', () => {
    assert.ok(!String(m.expected_effect).includes('escape local optimum'), 'effect must not invent a stagnation story');
  });

  it('does not use the content-free protocol target', () => {
    assert.notEqual(m.target, 'behavior:protocol');
  });

  it('still records what was observed', () => {
    assert.ok(Array.isArray(m.trigger_signals));
    assert.ok(m.trigger_signals.includes('no_actionable_signals'));
  });
});

describe('buildMutation -- unchanged paths', () => {
  it('keeps repair for error signals', () => {
    assert.equal(buildMutation({ signals: ['log_error'] }).category, 'repair');
  });

  it('keeps innovate for a user feature request', () => {
    assert.equal(buildMutation({ signals: ['user_feature_request'] }).category, 'innovate');
  });

  it('keeps innovate for a drift-enabled plateau', () => {
    assert.equal(buildMutation({ signals: ['stable_success_plateau'], driftEnabled: true }).category, 'innovate');
  });
});
