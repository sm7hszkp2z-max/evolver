const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { extractSignals } = require('../src/gep/signals');
const { propagateStagnationSignal } = require('../src/evolve');
const { buildGepPrompt } = require('../src/gep/prompt');

// ---------------------------------------------------------------------------
// Cycle #0118 regression guard.
//
// The evolver used to manufacture its own stagnation: src/gep/signals.js
// pushed 'evolution_stagnation_detected' + 'stable_success_plateau' whenever
// the dedup filter removed every extracted signal, and 'stable_success_plateau'
// whenever there were no signals at all. Neither branch had any evidence.
//
// The authoritative plateau detector is src/gep/stagnationGuard.js; its verdict
// reaches the cycle through propagateStagnationSignal() in src/evolve.js.
// In cycle #0118 the guard said verdict=ok / variance_above_threshold, yet the
// fabricated signals made the prompt assert "System has detected stagnation"
// and forced INTENT=INNOVATE every single cycle.
//
// These tests pin the provenance rule: the plateau signal has exactly ONE
// source -- the guard verdict.
// ---------------------------------------------------------------------------

const PLATEAU_SIGNALS = ['stable_success_plateau', 'evolution_stagnation_detected'];

const EMPTY_INPUT = {
  recentSessionTranscript: '',
  todayLog: '',
  memorySnippet: '',
  userSnippet: '',
  recentEvents: [],
};

function hasPlateauSignal(signals) {
  return Array.isArray(signals) && signals.some(function (s) {
    return PLATEAU_SIGNALS.indexOf(String(s)) !== -1;
  });
}

// A history where 'user_feature_request' was processed in 3 of the last 8
// events, so the dedup filter suppresses it.
function overProcessedHistory() {
  const events = [];
  for (let i = 0; i < 3; i++) {
    events.push({
      intent: 'optimize',
      signals: ['user_feature_request'],
      genes_used: ['gene_fixture'],
      blast_radius: { files: 1, lines: 1 },
    });
  }
  return events;
}

function buildPrompt(extra) {
  return buildGepPrompt(Object.assign({
    nowIso: '2026-12-07T00:00:00.000Z',
    context: 'test context',
    signals: ['external_task'],
    selector: { intent: 'optimize', reason: 'test' },
    parentEventId: 'evt_test',
    selectedGene: { id: 'gene_fixture', strategy: ['do it'] },
    capsuleCandidates: [],
    genesPreview: [],
    capsulesPreview: [],
    capabilityCandidatesPreview: '(none)',
    externalCandidatesPreview: '(none)',
    narrativeSummary: '',
    cycleId: '0118',
  }, extra || {}));
}

describe('stagnation signal provenance (cycle #0118)', () => {
  it('(a) invents NO plateau signal when every signal was suppressed by dedup', () => {
    const signals = extractSignals(Object.assign({}, EMPTY_INPUT, {
      userSnippet: 'Please add a dark mode toggle to the settings page.',
      recentEvents: overProcessedHistory(),
    }));
    assert.ok(!hasPlateauSignal(signals),
      'the dedup branch must not assert a plateau: ' + JSON.stringify(signals));
    assert.ok(signals.indexOf('evolution_stagnation_detected') === -1,
      'evolution_stagnation_detected must not be fabricated: ' + JSON.stringify(signals));
    assert.ok(signals.indexOf('signals_suppressed_all') !== -1,
      'the suppressed-all fact must still be recorded: ' + JSON.stringify(signals));
  });

  it('(b) invents NO plateau signal when there are no signals at all', () => {
    const signals = extractSignals(EMPTY_INPUT);
    assert.ok(!hasPlateauSignal(signals),
      'the empty branch must not assert a plateau: ' + JSON.stringify(signals));
    assert.ok(signals.indexOf('no_actionable_signals') !== -1,
      'the no-actionable fact must still be recorded: ' + JSON.stringify(signals));
  });

  it('(c) still yields the plateau signal from a STALLED guard verdict', () => {
    const signals = ['external_task'];
    propagateStagnationSignal(signals, {
      verdict: 'stalled',
      stalled: true,
      redundant: false,
      reason: 'stable_success_plateau',
    });
    assert.ok(signals.indexOf('stable_success_plateau') !== -1,
      'the guard verdict must still reach the cycle signals: ' + JSON.stringify(signals));
  });

  it('(c2) an ok guard verdict injects NO plateau signal', () => {
    const signals = ['external_task'];
    propagateStagnationSignal(signals, {
      verdict: 'ok',
      stalled: false,
      redundant: false,
      reason: 'variance_above_threshold',
    });
    assert.ok(!hasPlateauSignal(signals),
      'an ok verdict must not inject a plateau: ' + JSON.stringify(signals));
  });

  it('(d) the prompt never claims stagnation while the guard verdict is ok', () => {
    const prompt = buildPrompt({
      signals: ['external_task', 'stable_success_plateau'],
      stagnationVerdict: {
        verdict: 'ok',
        stalled: false,
        redundant: false,
        reason: 'variance_above_threshold',
      },
    });
    assert.ok(prompt.indexOf('CRITICAL STAGNATION DIRECTIVE') === -1,
      'the prompt must not contradict an ok verdict');
  });

  it('(d2) the prompt keeps the directive when the guard verdict is stalled', () => {
    const prompt = buildPrompt({
      signals: ['external_task', 'stable_success_plateau'],
      stagnationVerdict: {
        verdict: 'stalled',
        stalled: true,
        redundant: false,
        reason: 'stable_success_plateau',
      },
    });
    assert.ok(prompt.indexOf('CRITICAL STAGNATION DIRECTIVE') !== -1,
      'a stalled verdict must still force the innovation directive');
  });
});
