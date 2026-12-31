const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildMutation,
  NO_ACTIONABLE_TARGET,
  NO_ACTIONABLE_EFFECT,
} = require('../src/gep/mutation');

// ---------------------------------------------------------------------------
// Cycle #0150: an honest no-op carries NO gene alignment.
//
// The mutation builder resolved the planned mutation category against the
// SELECTED GENE and attached the alignment artefacts to it -- the
// category_override and the synthetic "align:mutation_category_*" trigger --
// even when the planned mutation was an honest NO-OP that targets no gene at
// all. A mutation that plans no work item cannot be aligned against a gene it
// does not touch: the override was a phantom innovate->optimize pairing and
// the align: trigger a synthetic marker, not an observed signal.
//
// The fix must NOT weaken the auditing of a REAL work item: a real gene that
// legitimately deviates from the context category keeps both artefacts.
// ---------------------------------------------------------------------------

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
];

function alignTriggers(mutation) {
  return (Array.isArray(mutation.trigger_signals) ? mutation.trigger_signals : []).filter(function (s) {
    return String(s).indexOf('align:mutation_category_') === 0;
  });
}

describe('an honest no-op mutation carries no gene alignment', () => {
  it('plans the honest no-op for a matched boilerplate-strategy gene', () => {
    const m = buildMutation({
      signals: ['external_task', 'no_actionable_signals'],
      selectedGene: { id: 'gene_auto_c26ae3c2', category: 'optimize', strategy: BOILERPLATE_STRATEGY },
      driftEnabled: true,
    });
    assert.equal(m.target, NO_ACTIONABLE_TARGET);
    assert.equal(m.expected_effect, NO_ACTIONABLE_EFFECT);
    assert.equal(m.target.indexOf('gene:'), -1);
  });

  it('attaches no category_override to a matched boilerplate-strategy gene', () => {
    const m = buildMutation({
      signals: ['external_task', 'no_actionable_signals'],
      selectedGene: { id: 'gene_auto_c26ae3c2', category: 'optimize', strategy: BOILERPLATE_STRATEGY },
      driftEnabled: true,
    });
    assert.equal(m.category_override, undefined);
  });

  it('attaches no category-alignment trigger to a matched boilerplate-strategy gene', () => {
    const m = buildMutation({
      signals: ['external_task', 'no_actionable_signals'],
      selectedGene: { id: 'gene_auto_c26ae3c2', category: 'optimize', strategy: BOILERPLATE_STRATEGY },
      driftEnabled: true,
    });
    assert.deepEqual(alignTriggers(m), []);
  });

  it('plans the honest no-op for a no-gene cycle with no actionable signal', () => {
    const m = buildMutation({
      signals: ['no_actionable_signals'],
      selectedGene: null,
    });
    assert.equal(m.target, NO_ACTIONABLE_TARGET);
    assert.equal(m.expected_effect, NO_ACTIONABLE_EFFECT);
    assert.equal(m.category_override, undefined);
    assert.deepEqual(alignTriggers(m), []);
  });

  it('still audits a real work item whose category deviates from the gene category', () => {
    const m = buildMutation({
      signals: ['perf_bottleneck'],
      selectedGene: { id: 'gene_gep_optimize_prompt_and_assets', category: 'optimize', strategy: REAL_STRATEGY },
      driftEnabled: true,
    });
    assert.equal(m.target, 'gene:gene_gep_optimize_prompt_and_assets');
    assert.ok(m.category_override, 'a real work item keeps its category_override');
    assert.equal(m.category_override.reason, 'gene_category_alignment');
    assert.ok(alignTriggers(m).length > 0, 'a real work item keeps the align trigger');
    assert.ok(
      alignTriggers(m).indexOf('align:mutation_category_gene_category_alignment') !== -1
    );
  });

  it('records no override for a real work item without a category deviation', () => {
    const m = buildMutation({
      signals: ['perf_bottleneck'],
      selectedGene: { id: 'gene_gep_innovate_prompt_and_assets', category: 'innovate', strategy: REAL_STRATEGY },
      driftEnabled: true,
    });
    assert.equal(m.target, 'gene:gene_gep_innovate_prompt_and_assets');
    assert.equal(m.category_override, undefined);
    assert.deepEqual(alignTriggers(m), []);
  });
});
