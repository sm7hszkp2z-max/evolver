const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { selectGeneAndCapsule, isStagnationDirectiveActive } = require('../src/gep/selector');
const { buildMutation } = require('../src/gep/mutation');

// ---------------------------------------------------------------------------
// Cycle #0113: the stagnation guard reported verdict=stalled
// (stable_success_plateau, 11 consecutive cycles) and the GEP prompt said
// "*** CRITICAL STAGNATION DIRECTIVE *** You MUST choose INTENT: INNOVATE.".
//
// The verdict was computed in src/evolve.js and never handed to the selector,
// so an optimize gene (gene_auto_c26ae3c2, memory-graph prior 0.800) kept
// winning. buildMutation then aligned the mutation category DOWN to the gene
// category, so the plateau ran 11 cycles while every cycle recorded
// intent=optimize. These tests pin the fix: the directive must bind in code.
// ---------------------------------------------------------------------------

const OPTIMIZE_GENE = {
  type: 'Gene',
  id: 'gene_auto_c26ae3c2',
  category: 'optimize',
  signals_match: ['external_task', 'repeated_tool_usage:exec'],
};

const INNOVATE_GENE = {
  type: 'Gene',
  id: 'gene_gep_innovate_stagnation_directive_binding',
  category: 'innovate',
  signals_match: ['evolution_stagnation_detected', 'stable_success_plateau'],
};

const CYCLE_SIGNALS = [
  'bounty_task',
  'external_task',
  'perf_bottleneck',
  'repeated_tool_usage:exec',
  'stable_success_plateau',
];

const STALLED_VERDICT = {
  verdict: 'stalled',
  stalled: true,
  redundant: false,
  reason: 'stable_success_plateau',
};

function select(overrides) {
  return selectGeneAndCapsule(Object.assign({
    genes: [OPTIMIZE_GENE, INNOVATE_GENE],
    capsules: [],
    signals: CYCLE_SIGNALS.slice(),
    memoryAdvice: null,
    driftEnabled: false,
    failedCapsules: [],
    history: [],
  }, overrides || {}));
}

describe('stagnation directive binding', () => {
  it('recognises a stalled verdict as an active directive', () => {
    assert.equal(isStagnationDirectiveActive(STALLED_VERDICT), true);
    assert.equal(isStagnationDirectiveActive({ verdict: 'ok', reason: 'variance_above_threshold' }), false);
    assert.equal(isStagnationDirectiveActive(null), false);
    assert.equal(isStagnationDirectiveActive(undefined), false);
  });

  it('selects an INNOVATE gene when the guard says stalled', () => {
    const result = select({ stagnationVerdict: STALLED_VERDICT });
    assert.ok(result.selectedGene, 'a gene must still be selected');
    assert.equal(result.selectedGene.id, INNOVATE_GENE.id);
    assert.equal(result.selectedGene.category, 'innovate');
  });

  it('overrides the memory-graph prior that kept the plateau alive', () => {
    const result = select({
      stagnationVerdict: STALLED_VERDICT,
      memoryAdvice: {
        preferredGeneId: OPTIMIZE_GENE.id,
        bannedGeneIds: new Set(),
        explanation: ['memory_prefer:gene_auto_c26ae3c2', 'gene_prior:0.800'],
      },
    });
    assert.equal(result.selectedGene.id, INNOVATE_GENE.id);
    assert.notEqual(result.selectedGene.id, OPTIMIZE_GENE.id);
  });

  it('records the override in the selector decision', () => {
    const result = select({ stagnationVerdict: STALLED_VERDICT });
    const line = result.selector.reason.filter(function (r) {
      return String(r).indexOf('stagnation directive override') !== -1;
    });
    assert.equal(line.length, 1, 'exactly one stagnation override reason line');
    assert.ok(/verdict=stalled/.test(line[0]), line[0]);
    assert.ok(/INNOVATE/.test(line[0]), line[0]);
    assert.ok(line[0].indexOf(INNOVATE_GENE.id) !== -1, line[0]);
  });

  it('keeps the normal selection when the verdict is not stalled', () => {
    const result = select({
      stagnationVerdict: { verdict: 'ok', stalled: false, reason: 'variance_above_threshold' },
      memoryAdvice: {
        preferredGeneId: OPTIMIZE_GENE.id,
        bannedGeneIds: new Set(),
        explanation: ['memory_prefer:gene_auto_c26ae3c2'],
      },
    });
    assert.equal(result.selectedGene.id, OPTIMIZE_GENE.id);
    const lines = result.selector.reason.filter(function (r) {
      return String(r).indexOf('stagnation directive override') !== -1;
    });
    assert.equal(lines.length, 0);
  });

  it('keeps the normal selection when no verdict is passed at all', () => {
    const result = select({
      memoryAdvice: {
        preferredGeneId: OPTIMIZE_GENE.id,
        bannedGeneIds: new Set(),
        explanation: ['memory_prefer:gene_auto_c26ae3c2'],
      },
    });
    assert.equal(result.selectedGene.id, OPTIMIZE_GENE.id);
  });

  it('never empties the cycle when no INNOVATE candidate exists', () => {
    const result = select({
      genes: [OPTIMIZE_GENE],
      stagnationVerdict: STALLED_VERDICT,
    });
    assert.ok(result.selectedGene, 'the directive must not empty a cycle');
    assert.equal(result.selectedGene.id, OPTIMIZE_GENE.id);
  });

  it('keeps the mutation at INNOVATE instead of downgrading it to the gene category', () => {
    const mutation = buildMutation({
      signals: CYCLE_SIGNALS.slice(),
      selectedGene: OPTIMIZE_GENE,
      driftEnabled: false,
      personalityState: { rigor: 0.7, creativity: 0.35, verbosity: 0.25, risk_tolerance: 0.4, obedience: 0.9 },
      stagnationVerdict: STALLED_VERDICT,
    });
    assert.equal(mutation.category, 'innovate');
    assert.ok(mutation.category_override, 'the deviation must be recorded');
    assert.equal(mutation.category_override.reason, 'stagnation_directive_intent');
    assert.equal(mutation.category_override.applied_category, 'innovate');
    assert.equal(
      mutation.trigger_signals.indexOf('align:mutation_category_gene_category_alignment'),
      -1,
      'the directive case must not be relabelled as a plain gene-category alignment'
    );
  });

  it('keeps the old gene-category alignment when there is no directive', () => {
    const mutation = buildMutation({
      signals: CYCLE_SIGNALS.slice(),
      selectedGene: OPTIMIZE_GENE,
      driftEnabled: false,
      personalityState: { rigor: 0.7, creativity: 0.35, verbosity: 0.25, risk_tolerance: 0.4, obedience: 0.9 },
    });
    assert.equal(mutation.category, 'optimize');
    assert.equal(mutation.category_override.reason, 'gene_category_alignment');
    assert.ok(mutation.trigger_signals.indexOf('align:mutation_category_gene_category_alignment') !== -1);
  });

  it('keeps the directive and the gene aligned when the gene is already innovate', () => {
    const mutation = buildMutation({
      signals: CYCLE_SIGNALS.slice(),
      selectedGene: INNOVATE_GENE,
      driftEnabled: false,
      personalityState: { rigor: 0.7, creativity: 0.35, verbosity: 0.25, risk_tolerance: 0.4, obedience: 0.9 },
      stagnationVerdict: STALLED_VERDICT,
    });
    assert.equal(mutation.category, 'innovate');
    assert.equal(mutation.category_override, undefined);
  });

  it('ships the INNOVATE gene that the directive selects', () => {
    const file = path.join(__dirname, '..', 'assets', 'gep', 'genes.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(raw && !Array.isArray(raw), 'genes.json must stay an object');
    const gene = raw.genes.find(function (g) {
      return g && g.id === 'gene_gep_innovate_stagnation_directive_binding';
    });
    assert.ok(gene, 'the innovate gene must exist in the pool');
    assert.equal(gene.category, 'innovate');
    assert.ok(gene.signals_match.indexOf('stable_success_plateau') !== -1);
    assert.ok(gene.signals_match.indexOf('external_task') === -1);
    assert.ok(gene.signals_match.indexOf('bounty_task') === -1);
  });
});
