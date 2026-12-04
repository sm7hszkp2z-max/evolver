#!/usr/bin/env node
// Cycle #0105 validation: the StagnationGuard verdict must REACH the Hand.
//
// The guard already knew that the matched Hub asset was fully landed in this
// repository (verdict "redundant-asset" / reason "asset_already_present"),
// but the verdict never entered the GEP prompt, so the Hand re-landed the
// same asset for six cycles in a row.
//
// This script is deliberately self-contained: it uses in-memory fixtures only
// and never reads the live repo state, so it stays stable across cycles.
'use strict';

const path = require('path');

const { buildGepPrompt, buildStagnationGuardBlock } = require(path.join(__dirname, '..', 'src', 'gep', 'prompt.js'));

const ASSET_ID = 'sha256:81500e6e810a0c8dcbec5fc14cfe956c0ac7f86fc4fcd609db561e892fb5a21e';
// The hub payload fixture deliberately carries a DIFFERENT asset id, so the
// "no noise" checks below can assert on ASSET_ID without matching the hub block.
const HUB_ASSET_ID = 'sha256:hub-fixture-asset-id';
const ALREADY_PRESENT_PATHS = [
  '/home/ralf618/evolver/skills/long-file-writer/SKILL.md',
  '/home/ralf618/evolver/skills/long-file-writer/index.js'
];
const STRATEGY = [
  'Extract opportunity signals and identify the specific user need or system gap',
  'Search existing Genes and Capsules for partial matches (avoid reinventing)'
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

function redundantVerdict() {
  return {
    verdict: 'redundant-asset',
    stalled: false,
    redundant: true,
    reason: 'asset_already_present',
    asset_id: ASSET_ID,
    plateau: { stalled: false, reason: 'recent_failure', consecutiveStalled: 6, variance: 0, window: 20 },
    asset: { redundant: true, reason: 'asset_already_present', paths: ALREADY_PRESENT_PATHS.slice() }
  };
}

function hubBlockWithJson() {
  return [
    'Hub Matched Solution (STRONG REFERENCE):',
    '- Asset: ' + HUB_ASSET_ID,
    '- Payload:',
    '```json',
    JSON.stringify({ id: 'capsule_validation_fixture', asset_id: HUB_ASSET_ID, strategy: STRATEGY }, null, 2),
    '```'
  ].join('\n');
}

function build(extra) {
  return buildGepPrompt(Object.assign({
    nowIso: '2026-11-29T00:00:00.000Z',
    context: 'validation context',
    signals: ['external_opportunity'],
    selector: { intent: 'innovate', reason: 'validation' },
    parentEventId: 'evt_validation',
    selectedGene: { id: 'gene_gep_innovate_from_opportunity', strategy: STRATEGY },
    capsuleCandidates: [],
    genesPreview: [],
    capsulesPreview: [],
    capabilityCandidatesPreview: '(none)',
    externalCandidatesPreview: '(none)',
    hubMatchedBlock: hubBlockWithJson(),
    narrativeSummary: '', // Keep live cycle history out of guard-only fixtures.
    cycleId: '0105'
  }, extra || {}));
}

const MARKERS = ['Context [Stagnation Guard]', 'asset_already_present', 'DO NOT re-land', ASSET_ID];

// 1. The redundant-asset verdict reaches the prompt.
const prompt = build({ stagnationVerdict: redundantVerdict() });
check('redundant-asset verdict renders the guard block', prompt.includes('Context [Stagnation Guard]'));
check('guard block names the asset id', prompt.includes(ASSET_ID));
check('guard block states the verdict reason', prompt.includes('asset_already_present'));
check('guard block forbids re-landing', prompt.includes('DO NOT re-land'));
for (const p of ALREADY_PRESENT_PATHS) {
  check('guard block lists already-present path ' + p, prompt.includes(p));
}
check('guard block keeps the hub link provable', prompt.includes('source_type=reference') && prompt.includes('reused_asset_id=' + ASSET_ID));

// 2. The block sits right after the hub matched solution block.
const hubIdx = prompt.indexOf('Context [Hub Matched Solution]:');
const guardIdx = prompt.indexOf('Context [Stagnation Guard]:');
const externalIdx = prompt.indexOf('Context [External Candidates]:');
check('guard block is placed after the hub block', hubIdx > -1 && guardIdx > hubIdx, 'hub=' + hubIdx + ' guard=' + guardIdx);
check('guard block is placed before the external candidates block', externalIdx > guardIdx, 'guard=' + guardIdx + ' external=' + externalIdx);

// 3. Zero noise on the normal paths.
const okPrompt = build({ stagnationVerdict: { verdict: 'ok', stalled: false, redundant: false, reason: 'variance_above_threshold' } });
const plainPrompt = build();
for (const marker of MARKERS) {
  check('ok verdict does not mention ' + marker, !okPrompt.includes(marker));
  check('no verdict does not mention ' + marker, !plainPrompt.includes(marker));
}
check('ok path is byte-identical to the default path', okPrompt.length === plainPrompt.length && okPrompt === plainPrompt);

// 4. The selected gene strategy survives.
for (const step of STRATEGY) {
  check('strategy step survives: ' + step, prompt.includes(step));
}

// 5. The embedded hub payload is still valid JSON.
const fences = prompt.match(/```json\n([\s\S]*?)\n```/g) || [];
const withAsset = fences.filter(function (f) { return f.indexOf(HUB_ASSET_ID) !== -1; });
check('prompt embeds a fenced json hub payload', withAsset.length > 0);
if (withAsset.length > 0) {
  const json = withAsset[0].match(/```json\n([\s\S]*?)\n```/)[1];
  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    parseError = err.message;
  }
  check('embedded hub payload is valid JSON', parseError === null, parseError || '');
  check('embedded hub payload is a JSON object', !!parsed && typeof parsed === 'object' && !Array.isArray(parsed));
}

// 6. A malformed verdict must never break prompt assembly.
const malformed = [null, undefined, 'redundant-asset', 42, {}, { verdict: 'redundant-asset' }, { verdict: 'redundant-asset', asset: { paths: 'not-an-array' } }];
let threw = null;
for (const verdict of malformed) {
  try {
    build({ stagnationVerdict: verdict });
    buildStagnationGuardBlock(verdict);
  } catch (err) {
    threw = String((verdict && verdict.verdict) || verdict) + ': ' + err.message;
    break;
  }
}
check('a malformed verdict never breaks prompt assembly', threw === null, threw || '');

if (failures > 0) {
  console.error('[FAIL] validate-stagnation-guard-prompt: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log('[SUCCESS] validate-stagnation-guard-prompt: the stagnation guard verdict reaches the Hand, and the normal path stays silent.');
