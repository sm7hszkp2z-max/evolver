#!/usr/bin/env node
// Cycle #0126 validation: a no-match cycle must stay honest.
//
// The selector matched no gene for this cycle, but the prompt still printed
// the unresolved placeholder "gene_<name>" plus the generic strategy
// boilerplate, and the mutation builder still planned an INNOVATE mutation
// with the canned "escape local optimum" effect and the content-free
// "behavior:protocol" target. Both fabricated a work item that was never
// observed, which is exactly how the Hand ends up improvising an arbitrary
// patch to satisfy a cycle.
//
// This script is deliberately self-contained: in-memory fixtures only, no
// live repo state.
'use strict';

const path = require('path');

const { buildGepPrompt } = require(path.join(__dirname, '..', 'src', 'gep', 'prompt.js'));
const { buildMutation } = require(path.join(__dirname, '..', 'src', 'gep', 'mutation.js'));

const MATCHED_GENE_ID = 'gene_gep_optimize_prompt_and_assets';
const MATCHED_STRATEGY = ['Refactor prompt assembly to embed assets', 'Reduce noise and ambiguity'];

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
    nowIso: '2026-12-11T17:03:40.719Z',
    context: 'validation context',
    signals: ['no_actionable_signals'],
    selector: { intent: 'optimize', reason: 'no matching gene found' },
    parentEventId: 'evt_validation',
    selectedGene: null,
    capsuleCandidates: [],
    genesPreview: [],
    capsulesPreview: [],
    capabilityCandidatesPreview: '(none)',
    externalCandidatesPreview: '(none)',
    narrativeSummary: '',
    cycleId: '0126'
  }, extra || {}));
}

// 1. The no-match path is honest.
const noMatch = build();
check('no-match prompt does not render the gene_<name> placeholder', !noMatch.includes('Selected Gene "gene_<name>"'));
check('no-match prompt states NO GENE MATCHED', noMatch.includes('NO GENE MATCHED'));
check('no-match prompt renders the selection status block', noMatch.includes('Context [Selection Status]:'));
check('no-match prompt names the observed signals', noMatch.includes('no_actionable_signals'));
check('no-match prompt flags the placeholder work item', noMatch.includes('GENERIC PLACEHOLDERS'));
check('no-match prompt forbids improvising work', noMatch.includes('DO NOT improvise an arbitrary change'));
check('no-match prompt allows an honest no-op', noMatch.includes('honest no-op'));
check('no-match prompt drops the generic strategy boilerplate', !noMatch.includes('ACTIVE STRATEGY (Generic)'));

// 2. The matched path keeps working and stays free of noise.
const matched = build({ selectedGene: { id: MATCHED_GENE_ID, category: 'optimize', strategy: MATCHED_STRATEGY } });
check('matched prompt names the selected gene', matched.includes('Selected Gene "' + MATCHED_GENE_ID + '"'));
check('matched prompt renders the gene strategy', matched.includes('ACTIVE STRATEGY (' + MATCHED_GENE_ID + ')'));
check('matched prompt does not mention NO GENE MATCHED', !matched.includes('NO GENE MATCHED'));
check('matched prompt does not render the selection status block', !matched.includes('Context [Selection Status]'));
for (const step of MATCHED_STRATEGY) {
  check('matched strategy step survives: ' + step, matched.includes(step));
}

// 3. The mutation builder reports the observation instead of inventing work.
const m = buildMutation({ signals: ['no_actionable_signals'] });
check('mutation is not planned as an innovation', m.category !== 'innovate', 'category=' + m.category);
check('mutation effect does not invent a stagnation story', String(m.expected_effect).indexOf('escape local optimum') === -1);
check('mutation target is not the content-free protocol target', m.target !== 'behavior:protocol', 'target=' + m.target);
check('mutation records the observed signal', Array.isArray(m.trigger_signals) && m.trigger_signals.indexOf('no_actionable_signals') !== -1);

// 4. The other paths are unchanged.
check('log_error still means repair', buildMutation({ signals: ['log_error'] }).category === 'repair');
check('user_feature_request still means innovate', buildMutation({ signals: ['user_feature_request'] }).category === 'innovate');
check(
  'drift-enabled plateau still means innovate',
  buildMutation({ signals: ['stable_success_plateau'], driftEnabled: true }).category === 'innovate'
);

if (failures > 0) {
  console.error('[FAIL] validate-no-match-honesty: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log('[SUCCESS] validate-no-match-honesty: the no-match cycle stays honest in both the prompt and the planned mutation.');
