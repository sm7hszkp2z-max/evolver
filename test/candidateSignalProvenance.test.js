'use strict';

// ---------------------------------------------------------------------------
// Cycle #0131 regression guard: capability-candidate provenance.
//
// The candidate pool (assets/gep/candidates.jsonl) is append-only. Every cycle
// renders the last N candidates back into the GEP prompt with the signal
// payload that was frozen into `shape.params` AT CREATION TIME.
//
// In cycle #0131 the prompt therefore presented a candidate created on
// 2026-12-12 (signals: external_task, log_error, errsig:USER**: Exec completed
// ...) under the title "Repair recurring runtime errors", as if it were the
// current work item -- while the cycle's own signals were
// ["external_task","no_actionable_signals"] and that error signature had
// already been removed from the signal extractor by cycle #0129.
//
// The patch under test marks such candidates HISTORICAL (and stops
// advertising their stale signal list as the current cycle's params), while
// leaving every live candidate byte-identical to the previous rendering.
// ---------------------------------------------------------------------------

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { renderCandidatesPreview } = require('../src/gep/candidates');

const CURRENT_SIGNALS = ['external_task', 'no_actionable_signals'];

const STALE_ERRSIG = 'errsig:USER**: Exec completed (rapid-ce, code 0) :: 6:SSL routines::unexpected eof while reading';

// ---------------------------------------------------------------------------
// Reference implementation of the PRE-PATCH renderer. Any behavioural change
// that is not explicitly allowed by cycle #0131 shows up as a byte difference
// against this function.
// ---------------------------------------------------------------------------
function legacyRenderCandidatesPreview(candidates, maxChars = 1400) {
  const list = Array.isArray(candidates) ? candidates : [];
  const lines = [];
  for (const c of list) {
    const s = c && c.shape ? c.shape : {};
    lines.push(`- ${c.id}: ${c.title}`);
    lines.push(`  - input: ${s.input || ''}`);
    lines.push(`  - output: ${s.output || ''}`);
    lines.push(`  - invariants: ${s.invariants || ''}`);
    lines.push(`  - params: ${s.params || ''}`);
    lines.push(`  - failure_points: ${s.failure_points || ''}`);
    if (s.evidence) lines.push(`  - evidence: ${s.evidence}`);
  }
  const joined = lines.join('\n');
  if (!maxChars || joined.length <= maxChars) return joined;
  return joined.slice(0, Math.max(0, maxChars - 20)) + ' ...[TRUNCATED]';
}

function makeCandidate(opts) {
  const signals = Array.isArray(opts.signals) ? opts.signals.slice() : [];
  const shape = {
    title: opts.title,
    input: 'Recent session transcript + memory snippets + user instructions',
    output: 'A safe, auditable evolution patch guided by GEP assets',
    invariants: 'Protocol order, small reversible patches, validation, append-only events',
    params: `Signals: ${signals.join(', ')}`,
    failure_points: 'Missing signals, over-broad changes, skipped validation, missing knowledge solidification',
    evidence: opts.evidence === undefined ? 'Signal present: log_error' : opts.evidence,
  };
  return {
    type: 'CapabilityCandidate',
    id: opts.id,
    title: opts.title,
    source: opts.source || 'signals',
    created_at: opts.created_at,
    signals,
    shape,
  };
}

function paramsLineOf(rendered) {
  const line = rendered.split('\n').find(l => l.startsWith('  - params:'));
  return line === undefined ? '' : line;
}

describe('capability candidate signal provenance', () => {
  it('marks a candidate whose signals are absent from the current cycle as historical', () => {
    const stale = makeCandidate({
      id: 'cand_stale01',
      title: 'Repair recurring runtime errors',
      created_at: '2026-12-12T17:12:16.306Z',
      signals: ['external_task', 'log_error', STALE_ERRSIG],
    });

    const rendered = renderCandidatesPreview([stale], 1400, CURRENT_SIGNALS);

    assert.ok(rendered.includes('[HISTORICAL'), 'expected a HISTORICAL marker, got:\n' + rendered);
    assert.ok(rendered.includes('2026-12-12'), 'expected the creation date, got:\n' + rendered);
    assert.ok(rendered.includes(stale.title), 'the title must be kept');
    assert.ok(rendered.includes(stale.shape.evidence), 'the evidence must be kept');

    const params = paramsLineOf(rendered);
    assert.ok(params.length > 0, 'the params line must still exist');
    assert.ok(!params.includes('log_error'), 'stale signal list must not be advertised as params: ' + params);
    assert.ok(!params.includes('errsig'), 'stale errsig payload must not be advertised as params: ' + params);
    assert.ok(!rendered.includes('Signals: external_task, log_error'), 'the frozen params must be gone');
  });

  it('keeps a candidate that shares only a generic signal historical', () => {
    // 'external_task' is present in both cycles, but the candidate also froze
    // 'log_error', which this cycle does not have. A naive "any shared signal"
    // rule would keep re-presenting it as current work.
    const stale = makeCandidate({
      id: 'cand_stale02',
      title: 'Repair recurring runtime errors',
      created_at: '2026-12-13T17:03:12.358Z',
      signals: ['external_task', 'log_error'],
    });

    const rendered = renderCandidatesPreview([stale], 1400, CURRENT_SIGNALS);
    assert.ok(rendered.includes('[HISTORICAL'), 'expected a HISTORICAL marker, got:\n' + rendered);
    assert.ok(rendered.includes('2026-12-13'), 'expected the creation date, got:\n' + rendered);
  });

  it('renders a candidate matching the current cycle byte-identically to the pre-patch rendering', () => {
    const live = makeCandidate({
      id: 'cand_live01',
      title: 'Repeated tool usage: exec',
      source: 'transcript',
      created_at: '2026-12-14T17:03:25.948Z',
      signals: ['external_task', 'no_actionable_signals'],
      evidence: 'Observed 7 occurrences of tool call marker for exec.',
    });

    const legacy = legacyRenderCandidatesPreview([live], 1400);
    const patched = renderCandidatesPreview([live], 1400, CURRENT_SIGNALS);
    assert.equal(patched, legacy);
    assert.ok(!patched.includes('HISTORICAL'), 'a live candidate must not be marked historical');
    assert.ok(patched.includes('params: Signals: external_task, no_actionable_signals'));
  });

  it('renders live candidates byte-identically even when mixed with historical ones', () => {
    const live = makeCandidate({
      id: 'cand_live02',
      title: 'Repeated tool usage: wait',
      source: 'transcript',
      created_at: '2026-12-14T17:03:25.948Z',
      signals: ['external_task', 'no_actionable_signals'],
      evidence: 'Observed 2 occurrences of tool call marker for wait.',
    });
    const stale = makeCandidate({
      id: 'cand_stale03',
      title: 'Repair recurring runtime errors',
      created_at: '2026-12-12T17:12:16.306Z',
      signals: ['external_task', 'log_error', STALE_ERRSIG],
    });

    const legacyLiveBlock = legacyRenderCandidatesPreview([live], 1400);
    const patched = renderCandidatesPreview([live, stale], 4000, CURRENT_SIGNALS);
    assert.ok(patched.includes(legacyLiveBlock), 'the live block must be byte-identical');
    assert.ok(patched.includes('[HISTORICAL'));
  });

  it('keeps the no-current-signals path byte-identical to the pre-patch rendering', () => {
    const live = makeCandidate({
      id: 'cand_live03',
      title: 'Repeated tool usage: exec',
      created_at: '2026-12-14T17:03:25.948Z',
      signals: ['external_task', 'no_actionable_signals'],
      evidence: 'Observed 7 occurrences of tool call marker for exec.',
    });
    const stale = makeCandidate({
      id: 'cand_stale04',
      title: 'Repair recurring runtime errors',
      created_at: '2026-12-12T17:12:16.306Z',
      signals: ['external_task', 'log_error', STALE_ERRSIG],
    });
    const all = [live, stale];

    assert.equal(renderCandidatesPreview(all, 1400), legacyRenderCandidatesPreview(all, 1400));
    assert.equal(renderCandidatesPreview(all, 1400, null), legacyRenderCandidatesPreview(all, 1400));
    assert.equal(renderCandidatesPreview(all, 1400, undefined), legacyRenderCandidatesPreview(all, 1400));
    assert.ok(!renderCandidatesPreview(all, 1400).includes('HISTORICAL'));
  });

  it('treats a candidate without any frozen signal list as live', () => {
    const noSignals = {
      type: 'CapabilityCandidate',
      id: 'cand_nosig',
      title: 'Repeated tool usage: exec',
      created_at: '2026-12-14T17:03:25.948Z',
      signals: [],
      shape: {
        input: 'in', output: 'out', invariants: 'inv',
        params: 'Signals: (none)', failure_points: 'fp', evidence: 'ev',
      },
    };
    const legacy = legacyRenderCandidatesPreview([noSignals], 1400);
    assert.equal(renderCandidatesPreview([noSignals], 1400, CURRENT_SIGNALS), legacy);
  });
});
