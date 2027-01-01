#!/usr/bin/env node
'use strict';

// Cycle #0151 validation: the "nothing actionable" verdict must be judged by
// the PRESENCE of the no-actionable marker, not by an every()-scan.
//
// The production pipeline never produces a signal array whose ONLY element is
// the marker: extractSignals() (src/gep/signals.js) pushes
// 'no_actionable_signals' when the log scan observed nothing, and the Hub
// task-claim path (src/evolve.js) then unshifts 'external_task' onto the very
// same array. The real cycle shape is therefore
//
//     ['external_task','no_actionable_signals']
//
// and the old every()-based test called that shape ACTIONABLE, so the honest
//-category guard in mutation.js never fired in production and the cycle was
// planned as an invented 'innovate' work item.
//
// This gate is self-contained: in-process fixtures only, NO live repo
// snapshot (the frozen-snapshot trap that broke cycle #0147).

const path = require('path');

const repoRoot = path.join(__dirname, '..');
const {
  buildMutation,
  hasNoActionableSignal,
  NO_ACTIONABLE_TARGET,
  NO_ACTIONABLE_EFFECT,
} = require(path.join(repoRoot, 'src', 'gep', 'mutation.js'));

const REAL_STRATEGY = [
  'Extract signals and determine selection rationale via Selector JSON',
  'Prefer reusing existing Gene/Capsule; only create if no match exists',
];

const REAL_GENE = {
  id: 'gene_gep_optimize_prompt_and_assets',
  category: 'optimize',
  strategy: REAL_STRATEGY,
};

// The REAL production shape of a cycle that observed nothing actionable.
const PRODUCTION_SHAPE = ['external_task', 'no_actionable_signals'];

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log('[PASS] ' + name);
  } else {
    failures += 1;
    console.error('[FAIL] ' + name + (detail ? ' -- ' + detail : ''));
  }
}

function alignTriggers(mutation) {
  return (Array.isArray(mutation.trigger_signals) ? mutation.trigger_signals : []).filter(function (s) {
    return String(s).indexOf('align:mutation_category_') === 0;
  });
}

// --- A..F: the verdict itself ----------------------------------------------
check(
  'A. the bare no-actionable marker is still "nothing actionable"',
  hasNoActionableSignal(['no_actionable_signals']) === true,
  String(hasNoActionableSignal(['no_actionable_signals']))
);
check(
  'B. the REAL production shape is "nothing actionable"',
  hasNoActionableSignal(PRODUCTION_SHAPE) === true,
  String(hasNoActionableSignal(PRODUCTION_SHAPE))
);
check(
  'C. a real defect still wins over the marker',
  hasNoActionableSignal(['log_error', 'no_actionable_signals']) === false,
  String(hasNoActionableSignal(['log_error', 'no_actionable_signals']))
);
check(
  'D. a real opportunity still wins over the marker',
  hasNoActionableSignal(['user_feature_request', 'no_actionable_signals']) === false,
  String(hasNoActionableSignal(['user_feature_request', 'no_actionable_signals']))
);
check(
  'E. a perf bottleneck still wins over the marker',
  hasNoActionableSignal(['perf_bottleneck', 'no_actionable_signals']) === false,
  String(hasNoActionableSignal(['perf_bottleneck', 'no_actionable_signals']))
);
check(
  'F. an empty signal set is not "nothing actionable"',
  hasNoActionableSignal([]) === false,
  String(hasNoActionableSignal([]))
);
check(
  'K. a signal set WITHOUT the marker is not "nothing actionable"',
  hasNoActionableSignal(['stable_success_plateau']) === false,
  String(hasNoActionableSignal(['stable_success_plateau']))
);

// --- G: the honest no-op for the production shape --------------------------
const honest = buildMutation({ signals: PRODUCTION_SHAPE.slice(), selectedGene: null });
check('G. the production shape is planned as the honest no-op target', honest.target === NO_ACTIONABLE_TARGET, honest.target);
check('G. the production shape is planned with the honest no-op effect', honest.expected_effect === NO_ACTIONABLE_EFFECT, honest.expected_effect);
check('G. the production shape category is optimize', honest.category === 'optimize', honest.category);
check('G. the honest no-op carries no category_override', !honest.category_override, JSON.stringify(honest.category_override));
check('G. the honest no-op carries no category-alignment trigger', alignTriggers(honest).length === 0, alignTriggers(honest).join(','));

// --- H: a real-strategy gene keeps its work item ----------------------------
const realGene = buildMutation({ signals: PRODUCTION_SHAPE.slice(), selectedGene: REAL_GENE });
check(
  'H. a real-strategy gene keeps its work item',
  realGene.target === 'gene:gene_gep_optimize_prompt_and_assets',
  realGene.target
);

// --- I: the real deviation audit is NOT weakened ---------------------------
const deviation = buildMutation({ signals: ['perf_bottleneck'], selectedGene: REAL_GENE });
check(
  'I. a real work item still records the category_override',
  !!(deviation.category_override && deviation.category_override.reason === 'gene_category_alignment'),
  JSON.stringify(deviation.category_override)
);
check(
  'I. a real work item still records the category-alignment trigger',
  alignTriggers(deviation).length > 0,
  alignTriggers(deviation).join(',')
);

// --- J: the plain categories ------------------------------------------------
check('J. an error signal plans a repair', buildMutation({ signals: ['log_error'] }).category === 'repair', buildMutation({ signals: ['log_error'] }).category);
check('J. an opportunity signal plans an innovate', buildMutation({ signals: ['user_feature_request'] }).category === 'innovate', buildMutation({ signals: ['user_feature_request'] }).category);

if (failures > 0) {
  console.error('[FAIL] validate-no-actionable-signal-scope: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log('[SUCCESS] validate-no-actionable-signal-scope: the no-actionable verdict follows the marker, not an every()-scan.');
