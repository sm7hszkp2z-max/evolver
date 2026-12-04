const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { buildGepPrompt, buildStagnationGuardBlock } = require('../src/gep/prompt');

// Cycle #0105 fixture: the Hub asset that was ALREADY fully landed in this
// repository while the guard kept matching it for six consecutive cycles.
const ASSET_ID = 'sha256:81500e6e810a0c8dcbec5fc14cfe956c0ac7f86fc4fcd609db561e892fb5a21e';
// The hub payload fixture deliberately carries a DIFFERENT asset id, so the
// "no noise" checks below can assert on ASSET_ID without matching the hub block.
const HUB_ASSET_ID = 'sha256:hub-fixture-asset-id';
const ALREADY_PRESENT_PATHS = [
  '/home/ralf618/evolver/skills/long-file-writer/SKILL.md',
  '/home/ralf618/evolver/skills/long-file-writer/index.js'
];

const GENE_ID = 'gene_gep_innovate_from_opportunity';
const STRATEGY = [
  'Extract opportunity signals and identify the specific user need or system gap',
  'Search existing Genes and Capsules for partial matches (avoid reinventing)',
  'Design a minimal, testable implementation plan (prefer small increments)'
];

function redundantVerdict(overrides) {
  const base = {
    verdict: 'redundant-asset',
    stalled: false,
    redundant: true,
    reason: 'asset_already_present',
    asset_id: ASSET_ID,
    plateau: {
      stalled: false,
      reason: 'recent_failure',
      consecutiveStalled: 6,
      variance: 0,
      window: 20
    },
    asset: {
      redundant: true,
      reason: 'asset_already_present',
      paths: ALREADY_PRESENT_PATHS.slice()
    }
  };
  return Object.assign(base, overrides || {});
}

function hubBlockWithJson() {
  return [
    'Hub Matched Solution (STRONG REFERENCE):',
    '- Asset: ' + HUB_ASSET_ID,
    '- Payload:',
    '```json',
    JSON.stringify({ id: 'capsule_fixture', asset_id: HUB_ASSET_ID, strategy: STRATEGY }, null, 2),
    '```'
  ].join('\n');
}

function build(extra) {
  return buildGepPrompt(Object.assign({
    nowIso: '2026-11-29T00:00:00.000Z',
    context: 'test context',
    signals: ['external_opportunity'],
    selector: { intent: 'innovate', reason: 'test' },
    parentEventId: 'evt_test',
    selectedGene: { id: GENE_ID, strategy: STRATEGY },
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

// Markers that must ONLY show up when the guard says the asset is redundant.
const REDUNDANCY_MARKERS = [
  'Context [Stagnation Guard]',
  'asset_already_present',
  'DO NOT re-land',
  ASSET_ID
];

describe('buildGepPrompt -- stagnation guard block (cycle #0105)', () => {
  it('tells the Hand that the matched asset is already landed', () => {
    const prompt = build({ stagnationVerdict: redundantVerdict() });
    assert.ok(prompt.includes('Context [Stagnation Guard]'), 'the guard block must be rendered');
    assert.ok(prompt.includes(ASSET_ID), 'the guard block must name the asset id');
    assert.ok(prompt.includes('asset_already_present'), 'the guard block must state the verdict reason');
    assert.ok(prompt.includes('DO NOT re-land'), 'the guard block must forbid re-landing the asset');
    assert.ok(prompt.includes('source_type=reference'), 'the guard block must keep the hub link provable');
    assert.ok(prompt.includes('reused_asset_id=' + ASSET_ID), 'the guard block must name the reused asset id');
  });

  it('lists every path the asset is already present at', () => {
    const prompt = build({ stagnationVerdict: redundantVerdict() });
    for (const p of ALREADY_PRESENT_PATHS) {
      assert.ok(prompt.includes(p), 'the guard block must list the already-present path: ' + p);
    }
    assert.ok(prompt.includes('Already present at:'), 'the guard block must label the path list');
  });

  it('places the guard block right after the hub matched solution block', () => {
    const prompt = build({ stagnationVerdict: redundantVerdict() });
    const hubIdx = prompt.indexOf('Context [Hub Matched Solution]:');
    const guardIdx = prompt.indexOf('Context [Stagnation Guard]:');
    const externalIdx = prompt.indexOf('Context [External Candidates]:');
    assert.ok(hubIdx > -1, 'the hub block must exist');
    assert.ok(guardIdx > hubIdx, 'the guard block must come after the hub block');
    assert.ok(externalIdx > guardIdx, 'the guard block must come before the external candidates block');
  });

  it('renders NOTHING for an ok verdict (no-noise regression)', () => {
    const prompt = build({ stagnationVerdict: { verdict: 'ok', stalled: false, redundant: false, reason: 'variance_above_threshold' } });
    for (const marker of REDUNDANCY_MARKERS) {
      assert.ok(!prompt.includes(marker), 'the ok path must not mention: ' + marker);
    }
    assert.ok(!prompt.includes('Context [Stagnation Guard]'), 'the ok path must not render the guard block');
  });

  it('renders NOTHING when no verdict is supplied at all', () => {
    const prompt = build();
    for (const marker of REDUNDANCY_MARKERS) {
      assert.ok(!prompt.includes(marker), 'the default path must not mention: ' + marker);
    }
  });

  it('renders NOTHING for a stalled verdict (that signal path is unchanged)', () => {
    const prompt = build({
      stagnationVerdict: {
        verdict: 'stalled',
        stalled: true,
        redundant: false,
        reason: 'stable_success_plateau',
        asset_id: null,
        plateau: { stalled: true, reason: 'stable_success_plateau', consecutiveStalled: 6, variance: 0, window: 20 },
        asset: { redundant: false, reason: 'asset_not_found', paths: [] }
      }
    });
    assert.ok(!prompt.includes('Context [Stagnation Guard]'), 'only the redundant-asset verdict renders the block');
    assert.ok(!prompt.includes('DO NOT re-land'), 'only the redundant-asset verdict renders the directive');
  });

  it('produces a byte-identical prompt for the ok path and the default path', () => {
    const withoutVerdict = build();
    const withOkVerdict = build({ stagnationVerdict: { verdict: 'ok', stalled: false, redundant: false, reason: 'no_history' } });
    assert.equal(withOkVerdict.length, withoutVerdict.length, 'the ok path must add zero characters');
    assert.equal(withOkVerdict, withoutVerdict, 'the ok path must be byte-identical to the default path');
  });

  it('keeps every strategy step of the selected gene', () => {
    const prompt = build({ stagnationVerdict: redundantVerdict() });
    for (const step of STRATEGY) {
      assert.ok(prompt.includes(step), 'the strategy step must survive: ' + step);
    }
    assert.ok(prompt.includes('ACTIVE STRATEGY (' + GENE_ID + ')'), 'the active strategy header must survive');
  });

  it('keeps the embedded hub payload valid JSON', () => {
    const prompt = build({ stagnationVerdict: redundantVerdict() });
    const fences = prompt.match(/```json\n([\s\S]*?)\n```/g) || [];
    assert.ok(fences.length > 0, 'the prompt must embed a fenced json payload');
    const withAsset = fences.filter(function (f) { return f.indexOf(HUB_ASSET_ID) !== -1; });
    assert.ok(withAsset.length > 0, 'the hub payload fence must carry the asset id');
    const json = withAsset[0].match(/```json\n([\s\S]*?)\n```/)[1];
    let parsed = null;
    try {
      parsed = JSON.parse(json);
    } catch (err) {
      assert.fail('the embedded hub payload must stay valid JSON: ' + err.message);
    }
    assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'the embedded payload must be a JSON object');
    assert.equal(parsed.asset_id, HUB_ASSET_ID, 'the embedded payload must keep the hub asset id');
  });

  it('never throws on a malformed verdict', () => {
    const malformed = [null, undefined, 'redundant-asset', 42, {}, { verdict: 'redundant-asset' }, { verdict: 'redundant-asset', asset: 'nope' }];
    for (const verdict of malformed) {
      assert.doesNotThrow(function () {
        build({ stagnationVerdict: verdict });
      }, 'a malformed verdict must not break prompt assembly: ' + JSON.stringify(verdict));
    }
    assert.doesNotThrow(function () { buildStagnationGuardBlock(null); });
    assert.doesNotThrow(function () { buildStagnationGuardBlock({ verdict: 'redundant-asset', asset: { paths: 'not-an-array' } }); });
  });
});
