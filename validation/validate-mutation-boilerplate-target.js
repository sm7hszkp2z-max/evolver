#!/usr/bin/env node
'use strict';

// Cycle #0149 validation: a cycle whose selector MATCHED a gene whose
// strategy is the generic process boilerplate must not be planned as a
// placeholder work item.
//
// Cycle #0126 closed this hole for the NO-GENE-MATCHED path and cycle #0127
// closed it for the PROMPT on the MATCHED path -- but the MUTATION BUILDER
// was never taught about it. So the ledger of 24 recorded cycles carries
// target=gene:gene_auto_c26ae3c2 plus the generic placeholder effect
// "improve success rate and reduce repeated operational cost", which names
// no defect, no target file and no observable work item.
//
// This gate proves that the mutation builder now shares the very same
// boilerplate verdict the prompt uses, and that the recorded run state no
// longer points at a boilerplate gene.

const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..');
const {
  buildMutation,
  NO_ACTIONABLE_TARGET,
  NO_ACTIONABLE_EFFECT,
} = require(path.join(repoRoot, 'src', 'gep', 'mutation.js'));
const {
  isGenericProcessStrategy,
} = require(path.join(repoRoot, 'src', 'gep', 'genericStrategy.js'));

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

const GENERIC_PLACEHOLDER_EFFECT = 'improve success rate and reduce repeated operational cost';

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log('[PASS] ' + name);
  } else {
    failures += 1;
    console.error('[FAIL] ' + name + (detail ? ' -- ' + detail : ''));
  }
}

// 1. The detector itself still behaves.
check('the gene_auto_* boilerplate is recognised', isGenericProcessStrategy(BOILERPLATE_STRATEGY) === true);
check('a real strategy is not boilerplate', isGenericProcessStrategy(REAL_STRATEGY) === false);

// 2. A boilerplate-matched gene gets the honest no-op target and effect.
const boilerplate = buildMutation({
  signals: ['external_task', 'no_actionable_signals'],
  selectedGene: { id: 'gene_auto_c26ae3c2', category: 'optimize', strategy: BOILERPLATE_STRATEGY },
});
check('a boilerplate-matched gene gets the honest no-op target', boilerplate.target === NO_ACTIONABLE_TARGET, boilerplate.target);
check('a boilerplate-matched gene gets the honest no-op effect', boilerplate.expected_effect === NO_ACTIONABLE_EFFECT, boilerplate.expected_effect);
check('a boilerplate-matched gene is not recorded as a work item', boilerplate.target !== 'gene:gene_auto_c26ae3c2', boilerplate.target);
check('a boilerplate-matched gene carries no generic placeholder effect', boilerplate.expected_effect !== GENERIC_PLACEHOLDER_EFFECT);

// 3. A gene with a real strategy keeps gene:<id>.
const real = buildMutation({
  signals: ['external_task', 'no_actionable_signals'],
  selectedGene: { id: 'gene_gep_optimize_prompt_and_assets', category: 'optimize', strategy: REAL_STRATEGY },
});
check('a real-strategy gene keeps gene:<id>', real.target === 'gene:gene_gep_optimize_prompt_and_assets', real.target);

// 4. No boilerplate gene in the store can become a planned work item.
const genesRaw = JSON.parse(fs.readFileSync(path.join(repoRoot, 'assets', 'gep', 'genes.json'), 'utf8'));
const geneList = Array.isArray(genesRaw) ? genesRaw : (genesRaw.genes || []);
let boilerplateGenes = 0;
for (const gene of geneList) {
  if (!gene || !gene.id) continue;
  if (!isGenericProcessStrategy(gene.strategy)) continue;
  boilerplateGenes += 1;
  const m = buildMutation({
    signals: ['external_task', 'no_actionable_signals'],
    selectedGene: { id: gene.id, category: gene.category, strategy: gene.strategy },
  });
  check('boilerplate gene ' + gene.id + ' is not planned as a work item', m.target === NO_ACTIONABLE_TARGET, m.target);
}
check('the gene store still holds boilerplate genes (the detector finds them)', boilerplateGenes > 0, String(boilerplateGenes));

// 5. The CURRENT run state must not plan a boilerplate gene as the work item.
const statePath = path.join(
  process.env.WORKSPACE_DIR || '/home/ralf618/.openclaw/workspace',
  'memory',
  'evolution',
  'evolution_solidify_state.json'
);
if (fs.existsSync(statePath)) {
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const lastRun = state && state.last_run ? state.last_run : null;
  const mutation = lastRun && lastRun.mutation ? lastRun.mutation : null;
  const target = mutation && mutation.target ? String(mutation.target) : '';
  const effect = mutation && mutation.expected_effect ? String(mutation.expected_effect) : '';
  check('the run state records a planned mutation', !!mutation);
  let pointsAtBoilerplate = false;
  if (target.indexOf('gene:') === 0) {
    const geneId = target.slice(5);
    const gene = geneList.find(function (g) { return g && g.id === geneId; });
    if (gene && isGenericProcessStrategy(gene.strategy)) pointsAtBoilerplate = true;
  }
  check('the run state does not plan a boilerplate gene as the work item', !pointsAtBoilerplate, target);
  check('the run state carries no generic placeholder effect', effect !== GENERIC_PLACEHOLDER_EFFECT, effect);
  check('the run state mutation carries no gene-category override', !mutation.category_override, JSON.stringify(mutation.category_override));
  const triggerSignals = Array.isArray(mutation.trigger_signals) ? mutation.trigger_signals : [];
  check(
    'the run state mutation carries no category-alignment trigger',
    !triggerSignals.some(function (s) { return String(s).indexOf('align:mutation_category_') === 0; }),
    triggerSignals.join(',')
  );
} else {
  console.log('[INFO] run state not found at ' + statePath + ' -- the state checks are skipped.');
}

if (failures > 0) {
  console.error('[FAIL] validate-mutation-boilerplate-target: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log('[SUCCESS] validate-mutation-boilerplate-target: a boilerplate-matched gene is never planned as a placeholder work item.');
