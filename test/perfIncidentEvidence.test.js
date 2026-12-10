'use strict';
// Proof for cycle #0125: perf_bottleneck must be derived from LIVE
// performance-incident evidence, not from a coarse keyword scan over the
// WHOLE prose corpus.
//
// BEFORE the fix (src/gep/signals.js used PERF_INCIDENT_RE.test(proseCorpus)):
//   * a transcript tool-call line that merely greps FOR incident patterns
//     ("grep -Eic 'heap out of memory|FATAL ERROR:|received SIGKILL|oom-kill'")
//     fired perf_bottleneck - the agent was TALKING ABOUT incidents;
//   * a long-term-memory lesson about an ALREADY RESOLVED incident
//     ("- 历史失败是 `node index.js --loop` **常驻模式**导致 job 永不结束 ->
//      `job execution timed out`")
//     fired perf_bottleneck - a record, not a live fault;
//   * ZERO live incidents existed in the cycle #0125 corpus, yet the signal
//     fired, the intent became OPTIMIZE and the optimizer gene was selected
//     again - the same self-feeding loop cycle #0123 cut for log_error.
//
// AFTER the fix: the very same corpus produces NO perf_bottleneck, while a
// real incident report still does.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { extractSignals } = require('../src/gep/signals');
const hygiene = require('../skills/signal-hygiene');

const emptyInput = {
  recentSessionTranscript: '',
  todayLog: '',
  memorySnippet: '',
  userSnippet: '',
  recentEvents: [],
  integrationReport: '',
};

function hasSignal(signals, name) {
  return Array.isArray(signals) && signals.some((s) => String(s).startsWith(name));
}

// --- the real-world shapes that must NOT fire ------------------------------

// A real transcript record from the cycle #0125 corpus: the agent's own
// diagnostic command, where the incident phrases appear ONLY inside the
// command string of a tool call.
const TOOL_CALL_LINE = JSON.stringify({
  type: 'message',
  id: '6d8c9669-9f9c-4842-9abc-f94b46e1eb19',
  timestamp: '2026-12-09T17:15:09.889Z',
  message: {
    role: 'assistant',
    content: [
      {
        type: 'toolCall',
        id: 'call_01a25bcd275e7662b43b88a6',
        name: 'exec',
        arguments: {
          title: 'Update state and final verification',
          code: `const cmd = "grep -Eic 'heap out of memory|FATAL ERROR:|received SIGKILL|oom-kill' $L";`,
        },
      },
    ],
  },
});

// A real long-term-memory lesson (MEMORY.md) about an incident that is
// already resolved - the structural difference to a runtime diagnostic record
// is that the incident phrase sits inside an inline code span of a
// documentation bullet and the narration is historical.
const MEMORY_LESSON_LINE =
  '- 历史失败是 `node index.js --loop` **常驻模式**导致 job 永不结束 → `job execution timed out`';

// --- the live cases that MUST still fire -----------------------------------

const LIVE_INCIDENTS = [
  'lastErrorReason=timeout lastDiagnostics.summary="cron: job execution timed out (last phase: model-call-started)"',
  'the worker was OOM killed',
  'the process ran out of memory',
  'the query took too long',
  'CPU usage above 95 percent',
  'latency spike on the api',
];

describe('extractSignals -- perf_bottleneck needs LIVE incident evidence', () => {
  it('a tool-call line that only quotes incident patterns does not produce perf_bottleneck', () => {
    const r = extractSignals({ ...emptyInput, recentSessionTranscript: TOOL_CALL_LINE });
    assert.ok(
      !hasSignal(r, 'perf_bottleneck'),
      'a quoted incident pattern must not fire perf_bottleneck: ' + JSON.stringify(r)
    );
  });

  it('an already-resolved memory lesson does not produce perf_bottleneck', () => {
    const r = extractSignals({ ...emptyInput, memorySnippet: MEMORY_LESSON_LINE });
    assert.ok(
      !hasSignal(r, 'perf_bottleneck'),
      'a historical lesson must not fire perf_bottleneck: ' + JSON.stringify(r)
    );
  });

  it('a real timeout incident still produces perf_bottleneck', () => {
    const r = extractSignals({
      ...emptyInput,
      todayLog:
        'lastErrorReason=timeout lastDiagnostics.summary="cron: job execution timed out (last phase: model-call-started)"',
    });
    assert.ok(
      hasSignal(r, 'perf_bottleneck'),
      'expected perf_bottleneck in ' + JSON.stringify(r)
    );
  });

  it('other incident phrasings still produce perf_bottleneck', () => {
    for (const phrase of LIVE_INCIDENTS.slice(1)) {
      const r = extractSignals({ ...emptyInput, todayLog: phrase });
      assert.ok(hasSignal(r, 'perf_bottleneck'), 'expected perf_bottleneck for: ' + phrase);
    }
  });

  it('an assistant report of a live incident still produces perf_bottleneck', () => {
    const line = JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'the worker was OOM killed during the last run' }],
      },
    });
    const r = extractSignals({ ...emptyInput, recentSessionTranscript: line });
    assert.ok(
      hasSignal(r, 'perf_bottleneck'),
      'a live incident report must still fire: ' + JSON.stringify(r)
    );
  });

  it('one verdict drives the signal: coarse tag and classifier agree', () => {
    const cases = [
      { todayLog: TOOL_CALL_LINE },
      { memorySnippet: MEMORY_LESSON_LINE },
      { todayLog: LIVE_INCIDENTS[0] },
      { todayLog: 'the query took too long' },
      { todayLog: 'DB 回读确认：enabled=1、model/timeout=1800/message 均未受影响。' },
    ];
    for (const patch of cases) {
      const r = extractSignals({ ...emptyInput, ...patch });
      const verdict = hygiene.classifyPerfIncidentEvidence([
        patch.todayLog || '',
        patch.memorySnippet || '',
      ]);
      assert.equal(
        verdict.live,
        hasSignal(r, 'perf_bottleneck'),
        'the coarse tag and the verdict must agree: ' + JSON.stringify(patch)
      );
    }
  });
});

describe('classifyPerfIncidentEvidence -- live vs quoted, line by line', () => {
  it('reports the two real-world false positives as NOT live', () => {
    const verdict = hygiene.classifyPerfIncidentEvidence([TOOL_CALL_LINE, MEMORY_LESSON_LINE]);
    assert.equal(verdict.live, false, 'quoted + historical must not be live');
    assert.equal(verdict.line, null);
    assert.deepEqual(verdict.lines, []);
  });

  it('names the reason: a quoted pattern is quoted, a resolved lesson is historical', () => {
    const quoted = hygiene.classifyPerfIncidentEvidence([TOOL_CALL_LINE]);
    assert.equal(quoted.quoted, true, 'the tool-call line is a quoted artifact');
    const historical = hygiene.classifyPerfIncidentEvidence([MEMORY_LESSON_LINE]);
    assert.equal(historical.historical, true, 'the memory lesson is a historical narration');
  });

  it('reports a live incident with the offending line', () => {
    const verdict = hygiene.classifyPerfIncidentEvidence(['the worker was OOM killed']);
    assert.equal(verdict.live, true);
    assert.equal(verdict.reason, 'live_perf_incident');
    assert.equal(verdict.line, 'the worker was OOM killed');
    assert.deepEqual(verdict.lines, ['the worker was OOM killed']);
  });

  it('finds a live incident among quoted ones (per line, not per corpus)', () => {
    const verdict = hygiene.classifyPerfIncidentEvidence([
      TOOL_CALL_LINE,
      MEMORY_LESSON_LINE,
      'the query took too long',
    ]);
    assert.equal(verdict.live, true, 'one live line must still be found');
    assert.equal(verdict.line, 'the query took too long');
  });

  it('an empty corpus carries no evidence', () => {
    const verdict = hygiene.classifyPerfIncidentEvidence([]);
    assert.equal(verdict.live, false);
    assert.equal(verdict.reason, 'no_perf_incident_evidence');
  });

  it('keeps one vocabulary: the exported regex is the one the verdict uses', () => {
    assert.ok(hygiene.PERF_INCIDENT_RE instanceof RegExp);
    assert.equal(
      hygiene.PERF_INCIDENT_RE.source,
      require('../src/gep/signals').PERF_INCIDENT_RE.source
    );
  });
});
