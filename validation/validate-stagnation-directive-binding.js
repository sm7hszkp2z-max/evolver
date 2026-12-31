// ---------------------------------------------------------------------------
// validate-stagnation-directive-binding.js (cycle #0113)
//
// The stagnation guard reported verdict=stalled (stable_success_plateau, 11
// consecutive cycles) and the GEP prompt said
//   "*** CRITICAL STAGNATION DIRECTIVE *** You MUST choose INTENT: INNOVATE."
//
// That directive was prompt-only: the verdict was computed in src/evolve.js and
// never handed to the selector, so an optimize gene with a strong memory-graph
// prior kept winning, and buildMutation then downgraded the mutation category
// to the gene category. Every cycle claimed to innovate and recorded an
// optimize cycle.
//
// This script proves the directive now binds IN CODE and that the run state is
// aligned with it:
//
//   * the INNOVATE gene exists in the pool with the plateau signals
//   * the selector returns the INNOVATE gene when the verdict says stalled,
//     even against a stronger memory-graph prior, and records the override
//   * buildMutation keeps the INNOVATE intent and records the deviation
//   * src/evolve.js really passes the verdict to the selector and the builder
//   * the solidify run state records the aligned INNOVATE selection
//
// Cycle #0147: the last bullet used to be asserted UNCONDITIONALLY. Every
// "node index.js run" OVERWRITES last_run, so the section demanded an
// INNOVATE alignment even on a cycle whose guard verdict was verdict=ok --
// i.e. the assertion was invalidated by the very pipeline it validates. The
// section is now CONDITIONAL on the guard verdict recorded in the run state:
// when the directive is active the alignment MUST be there, when it is not the
// state must NOT claim a stagnation override and must stay internally
// consistent.
//
// Usage: node validation/validate-stagnation-directive-binding.js
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const os = require('os');

const repoRoot = path.resolve(__dirname, '..');
const { selectGeneAndCapsule } = require(path.join(repoRoot, 'src', 'gep', 'selector'));
const { buildMutation, NO_ACTIONABLE_TARGET } = require(path.join(repoRoot, 'src', 'gep', 'mutation'));
const { isGenericProcessStrategy } = require(path.join(repoRoot, 'src', 'gep', 'genericStrategy'));

const GENE_ID = 'gene_gep_innovate_stagnation_directive_binding';

const failures = [];

function check(label, ok, detail) {
  if (ok) {
    console.log('  [PASS] ' + label);
    return;
  }
  console.log('  [FAIL] ' + label + (detail ? ' -> ' + detail : ''));
  failures.push(label);
}

// --- 1. the gene -------------------------------------------------------------
console.log('[validate-stagnation-directive-binding] gene pool');
const genesPath = path.join(repoRoot, 'assets', 'gep', 'genes.json');
const genesRaw = JSON.parse(fs.readFileSync(genesPath, 'utf8'));
check('genes.json stays an object (not a bare array)', genesRaw && !Array.isArray(genesRaw));
const gene = (Array.isArray(genesRaw.genes) ? genesRaw.genes : []).find(function (g) {
  return g && g.id === GENE_ID;
});
check('the INNOVATE gene exists in the pool', !!gene);
check('the gene category is innovate', gene && gene.category === 'innovate', gene && gene.category);
check(
  'the gene matches the plateau signals',
  gene && ['evolution_stagnation_detected', 'stable_success_plateau'].every(function (s) {
    return gene.signals_match.indexOf(s) !== -1;
  })
);
check(
  'the gene does not match external_task/bounty_task',
  gene && gene.signals_match.indexOf('external_task') === -1 && gene.signals_match.indexOf('bounty_task') === -1
);

// --- 2. the selector binds the verdict --------------------------------------
console.log('[validate-stagnation-directive-binding] selector binding');
const OPTIMIZE_GENE = {
  type: 'Gene',
  id: 'gene_auto_c26ae3c2',
  category: 'optimize',
  signals_match: ['external_task', 'repeated_tool_usage:exec'],
};
const INNOVATE_GENE = {
  type: 'Gene',
  id: GENE_ID,
  category: 'innovate',
  signals_match: ['evolution_stagnation_detected', 'stable_success_plateau'],
};
const SIGNALS = [
  'bounty_task',
  'external_task',
  'perf_bottleneck',
  'repeated_tool_usage:exec',
  'stable_success_plateau',
];
const VERDICT = { verdict: 'stalled', stalled: true, redundant: false, reason: 'stable_success_plateau' };

const bound = selectGeneAndCapsule({
  genes: [OPTIMIZE_GENE, INNOVATE_GENE],
  capsules: [],
  signals: SIGNALS.slice(),
  memoryAdvice: {
    preferredGeneId: OPTIMIZE_GENE.id,
    bannedGeneIds: new Set(),
    explanation: ['memory_prefer:gene_auto_c26ae3c2', 'gene_prior:0.800'],
  },
  driftEnabled: false,
  failedCapsules: [],
  history: [],
  stagnationVerdict: VERDICT,
});
check(
  'the selector returns the INNOVATE gene when the verdict says stalled',
  bound.selectedGene && bound.selectedGene.id === INNOVATE_GENE.id,
  bound.selectedGene && bound.selectedGene.id
);
const overrideLines = (bound.selector && bound.selector.reason ? bound.selector.reason : []).filter(function (r) {
  return String(r).indexOf('stagnation directive override') !== -1;
});
check('the selector records the override in its decision', overrideLines.length === 1, String(overrideLines.length));

const unbound = selectGeneAndCapsule({
  genes: [OPTIMIZE_GENE, INNOVATE_GENE],
  capsules: [],
  signals: SIGNALS.slice(),
  memoryAdvice: {
    preferredGeneId: OPTIMIZE_GENE.id,
    bannedGeneIds: new Set(),
    explanation: ['memory_prefer:gene_auto_c26ae3c2', 'gene_prior:0.800'],
  },
  driftEnabled: false,
  failedCapsules: [],
  history: [],
});
check(
  'without the verdict the normal selection is unchanged',
  unbound.selectedGene && unbound.selectedGene.id === OPTIMIZE_GENE.id,
  unbound.selectedGene && unbound.selectedGene.id
);

// --- 3. the mutation keeps the directive intent -----------------------------
console.log('[validate-stagnation-directive-binding] mutation binding');
const mutation = buildMutation({
  signals: SIGNALS.slice(),
  selectedGene: OPTIMIZE_GENE,
  driftEnabled: false,
  personalityState: { rigor: 0.7, creativity: 0.35, verbosity: 0.25, risk_tolerance: 0.4, obedience: 0.9 },
  stagnationVerdict: VERDICT,
});
check('the mutation stays innovate under the directive', mutation.category === 'innovate', mutation.category);
check(
  'the mutation records the deviation instead of dropping it',
  mutation.category_override && mutation.category_override.reason === 'stagnation_directive_intent',
  JSON.stringify(mutation.category_override)
);
check(
  'the mutation is not relabelled as a plain gene-category alignment',
  mutation.trigger_signals.indexOf('align:mutation_category_gene_category_alignment') === -1
);

// --- 4. the runner really passes the verdict --------------------------------
console.log('[validate-stagnation-directive-binding] runner wiring');
const evolveSrc = fs.readFileSync(path.join(repoRoot, 'src', 'evolve.js'), 'utf8');
check(
  'src/evolve.js passes the verdict into selectGeneAndCapsule',
  /selectGeneAndCapsule\(\s*\{[\s\S]{0,1200}?stagnationVerdict/.test(evolveSrc)
);
check(
  'src/evolve.js passes the verdict into buildMutation',
  /buildMutation\(\s*\{[\s\S]{0,1200}?stagnationVerdict/.test(evolveSrc)
);

// --- 5. the run state is aligned with the directive --------------------------
console.log('[validate-stagnation-directive-binding] run state');
const statePath = process.env.EVOLUTION_STATE
  ? process.env.EVOLUTION_STATE
  : path.join(os.homedir(), '.openclaw', 'workspace', 'memory', 'evolution', 'evolution_solidify_state.json');
if (!fs.existsSync(statePath)) {
  check('the solidify run state exists', false, statePath);
} else {
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const lr = state.last_run || {};
  const guard = lr.stagnation_guard || null;
  const stateOverride = ((lr.selector && lr.selector.reason) || []).filter(function (r) {
    return String(r).indexOf('stagnation directive override') !== -1;
  });

  // The stagnation directive is only ACTIVE when the guard reported a
  // stalled plateau. Cycle #0147: the section below used to assert the
  // INNOVATE alignment unconditionally, but every "node index.js run"
  // OVERWRITES last_run. On a cycle whose guard verdict is verdict=ok the
  // directive is NOT active, no INNOVATE alignment is required, and the old
  // assertion failed on correct data.
  const directiveActive = !!guard && guard.verdict === 'stalled' && guard.reason === 'stable_success_plateau';

  if (directiveActive) {
    console.log('[validate-stagnation-directive-binding] the guard verdict is stalled -> the directive is active');
    check('the run state selects the INNOVATE gene', lr.selected_gene_id === GENE_ID, String(lr.selected_gene_id));
    check('the mutation category is innovate', lr.mutation && lr.mutation.category === 'innovate', lr.mutation && lr.mutation.category);
    check('the mutation targets the INNOVATE gene', lr.mutation && lr.mutation.target === 'gene:' + GENE_ID, lr.mutation && lr.mutation.target);
    check(
      'the stale gene-category alignment signal is gone',
      lr.mutation && (lr.mutation.trigger_signals || []).indexOf('align:mutation_category_gene_category_alignment') === -1
    );
    check('the stale category_override is gone', !(lr.mutation && lr.mutation.category_override));
    check('the selector records the INNOVATE gene', lr.selector && lr.selector.selected === GENE_ID, lr.selector && lr.selector.selected);
    check('the selector decision records the stagnation override', stateOverride.length === 1, String(stateOverride.length));
    check(
      'the guard verdict is still recorded',
      lr.stagnation_guard && lr.stagnation_guard.verdict === 'stalled' && lr.stagnation_guard.reason === 'stable_success_plateau'
    );
  } else {
    console.log('[validate-stagnation-directive-binding] the guard verdict is not stalled -> the directive is inactive, the complementary invariant applies');
    check(
      'the guard verdict is recorded',
      !!guard && typeof guard.verdict === 'string' && guard.verdict !== '' && typeof guard.reason === 'string' && guard.reason !== '',
      JSON.stringify(guard)
    );
    check(
      'the selector decision does not claim a stagnation directive override',
      stateOverride.length === 0,
      String(stateOverride.length)
    );
    check(
      'the mutation carries no stagnation-directive category override',
      !(lr.mutation && lr.mutation.category_override && lr.mutation.category_override.reason === 'stagnation_directive_intent'),
      JSON.stringify(lr.mutation && lr.mutation.category_override)
    );
    const alignSignal = !!(lr.mutation && (lr.mutation.trigger_signals || []).indexOf('align:mutation_category_gene_category_alignment') !== -1);
    const co = lr.mutation && lr.mutation.category_override;
    // The gene-category alignment signal is only STALE when it contradicts
    // the category that was actually applied. Without an active directive the
    // alignment is the correct behaviour (the mutation category follows the
    // gene category), so the signal is legitimate there.
    check(
      'the gene-category alignment signal is not stale',
      !alignSignal || !!(co && co.reason === 'gene_category_alignment' && co.applied_category === co.gene_category && co.applied_category === lr.mutation.category),
      JSON.stringify({ align_signal: alignSignal, category_override: co || null, category: lr.mutation && lr.mutation.category })
    );
    const selectedGene = (Array.isArray(genesRaw.genes) ? genesRaw.genes : []).find(function (g) {
      return g && g.id === lr.selected_gene_id;
    });
    check(
      'without an active directive the mutation category follows the selected gene category',
      !selectedGene || !!(lr.mutation && lr.mutation.category === selectedGene.category),
      selectedGene ? String(lr.mutation && lr.mutation.category) + ' vs ' + selectedGene.category : 'the selected gene is not in the pool'
    );
    check(
      'the selector and the run agree on the selected gene',
      !!lr.selector && lr.selector.selected === lr.selected_gene_id,
      String(lr.selector && lr.selector.selected) + ' vs ' + String(lr.selected_gene_id)
    );
    // [Cycle #0150] The target check is CONDITIONAL on what the selected gene
    // actually names. A gene that carries the generic process boilerplate
    // strategy names no work item, so the honest no-op target is the
    // complementary invariant (cycle #0149). Every other gene keeps the
    // original check VERBATIM.
    const selectedIsBoilerplate = !!(
      selectedGene &&
      selectedGene.id === lr.selected_gene_id &&
      isGenericProcessStrategy(selectedGene.strategy)
    );
    if (selectedIsBoilerplate) {
      check(
        'the mutation targets the honest no-op, not the boilerplate gene',
        !!lr.mutation && lr.mutation.target === NO_ACTIONABLE_TARGET,
        String(lr.mutation && lr.mutation.target)
      );
    } else {
      check(
        'the mutation targets the selected gene',
        !!lr.mutation && lr.mutation.target === 'gene:' + lr.selected_gene_id,
        String(lr.mutation && lr.mutation.target)
      );
    }
  }
}

if (failures.length > 0) {
  console.error('[FAIL] validate-stagnation-directive-binding: ' + failures.length + ' check(s) failed');
  process.exit(1);
}

console.log('[PASS] validate-stagnation-directive-binding: the stagnation directive binds in code (0 failures)');
process.exit(0);
