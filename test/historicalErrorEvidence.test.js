// Cycle #0141 -- a HISTORICAL narration of a failure is a RECORD, not a live
// fault, and a documentation bullet that quotes the failure as an inline
// code span is a REFERENCE to a failure, not a report of one.
//
// THE DEFECT
// -----------
// The error-evidence classifier (skills/signal-hygiene, classifyErrorEvidence)
// had the quoted-artifact rule, the already-resolved rule and the success
// rule -- but NOT the two rules its perf twin received in cycle #0125:
//
//   (c) a historical narration of a PAST failure is a record, not a live
//       fault (perf twin: PERF_HISTORY_RE);
//   (d) a doc bullet whose error token survives ONLY inside inline code
//       spans is a REFERENCE to a failure, not a report of one (perf twin
//       rule (d): isDocBullet(s) && !PERF_INCIDENT_RE.test(stripCodeSpans(s))).
//
// Consequence on the real corpus: the agent daily journal line below (a
// hand-written narration of the 20:38 heartbeat round of 12-23, which DID
// deliver its report and whose quota recovered) was classified
//
//   {"live":true,"direct":true,"quoted":false,"success":false,
//    "reason":"live_direct_failure"}
//
// so src/gep/signals.js pushed the coarse log_error tag and the errsig:
// signature on EVERY cycle, src/gep/solidify.js mapped log_error -> repair,
// and the selector kept matching a boilerplate gene. Eight cycles in a row
// landed nothing.
//
// THE RULE OF THE FIX
// -------------------
// A live fault is NEVER hidden: a direct failure stated in plain prose
// (outside the code spans) stays live, and a line that says the incident is
// still open stays live.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { extractSignals, pickErrorSignatureLine } = require('../src/gep/signals');
const hygiene = require('../skills/signal-hygiene');

const emptyInput = {
  recentSessionTranscript: '',
  todayLog: '',
  memorySnippet: '',
  userSnippet: '',
  recentEvents: [],
};

function hasSignal(signals, name) {
  return Array.isArray(signals) && signals.some(function (s) { return String(s).startsWith(name); });
}

// The EXACT line captured from /home/ralf618/.openclaw/workspace/memory/2026-12-24.md
// (line 7) in cycle #0141. It is frozen here so the test does not depend on
// the daily journal file still existing.
const CAPTURED_JOURNAL_LINE =
  '  - 链条：`model_fallback_candidate_failed` → `model_fallback_chain_stopped (reason=caller_signal_aborted)` → ' +
  '**`FailoverError: lane task error: lane=cron-nested durationMs=216787`** → 该轮被判 error。' +
  '另见 `agent run superseded by a newer session writer`（并发写入抢占）与 skill-workshop-review lane 的 Error。 ' +
  '<!-- project: path:/home/ralf618/.openclaw/workspace -->';

// A doc bullet that quotes the failure as an inline code span and states no
// failure of its own: a REFERENCE to a failure, not a report of one.
const QUOTED_CODE_SPAN_BULLET =
  '- 运行时提示 `Error: cannot read file` 已记录在本轮日志里';

// A historical narration in plain prose (no code spans at all).
const HISTORICAL_PROSE_LINE = '昨日那场采集失败：源不可达';

// A DIRECT failure in plain prose: the canonical live fault.
const LIVE_DIRECT_LINE = 'Error: ENOENT: no such file or directory, open /tmp/x';

// A toolResult line whose failure is stated in plain prose OUTSIDE the
// quoted payload: a real error surfaced by a tool result must stay live.
const LIVE_TOOL_RESULT_LINE =
  '**TOOLRESULT**: {"status":"failed"} :: error: cannot read file';

describe('cycle #0141 -- the captured journal narration is NOT live evidence', function () {
  it('is classified as historical, not as a live direct failure', function () {
    const v = hygiene.classifyErrorEvidence([CAPTURED_JOURNAL_LINE]);
    assert.equal(v.live, false, 'a past failure must not be live: ' + JSON.stringify(v));
    assert.notEqual(v.reason, 'live_direct_failure', JSON.stringify(v));
    assert.equal(v.historical, true, JSON.stringify(v));
    assert.equal(v.reason, 'historical_error_only', JSON.stringify(v));
  });

  it('does not fire log_error and does not produce an error signature', function () {
    const r = extractSignals({ ...emptyInput, todayLog: CAPTURED_JOURNAL_LINE });
    assert.ok(
      !hasSignal(r, 'log_error'),
      'a historical narration must not fire log_error: ' + JSON.stringify(r)
    );
    assert.ok(
      !hasSignal(r, 'errsig:'),
      'a historical narration must not produce an error signature: ' + JSON.stringify(r)
    );
    assert.equal(pickErrorSignatureLine([CAPTURED_JOURNAL_LINE]), null);
  });

  it('does not hide a REAL fault that sits next to the narration', function () {
    const v = hygiene.classifyErrorEvidence([CAPTURED_JOURNAL_LINE, LIVE_DIRECT_LINE]);
    assert.equal(v.live, true, 'the live fault must survive: ' + JSON.stringify(v));
    assert.equal(v.direct, true, JSON.stringify(v));
    assert.equal(v.reason, 'live_direct_failure', JSON.stringify(v));
    assert.equal(v.line, LIVE_DIRECT_LINE, JSON.stringify(v));
  });
});

describe('cycle #0141 -- a live fault is never hidden', function () {
  it('keeps a plain direct failure live', function () {
    const v = hygiene.classifyErrorEvidence([LIVE_DIRECT_LINE]);
    assert.equal(v.live, true, JSON.stringify(v));
    assert.equal(v.direct, true, JSON.stringify(v));
    assert.equal(v.reason, 'live_direct_failure', JSON.stringify(v));
  });

  it('keeps a live error reported inside a toolResult line live', function () {
    const v = hygiene.classifyErrorEvidence([LIVE_TOOL_RESULT_LINE]);
    assert.equal(v.live, true, 'a real error surfaced by a tool result must stay live: ' + JSON.stringify(v));
    assert.equal(v.direct, true, JSON.stringify(v));
  });

  it('keeps a live fault in plain prose live even when the line narrates the past', function () {
    const line = '该轮 exec error: disk full';
    const v = hygiene.classifyErrorEvidence([line]);
    assert.equal(v.live, true, 'a plain-prose direct failure must never be hidden: ' + JSON.stringify(v));
    assert.equal(v.direct, true, JSON.stringify(v));
  });

  it('keeps an OPEN incident live even when the line narrates the past', function () {
    const line = '昨日那场 DNS 封锁仍在持续，采集失败：源不可达';
    const v = hygiene.classifyErrorEvidence([line]);
    assert.equal(v.live, true, 'an open incident must stay live: ' + JSON.stringify(v));
    assert.equal(v.reason, 'live_indirect_failure', JSON.stringify(v));
  });
});

describe('cycle #0141 -- the two new rules, one by one', function () {
  it('a historical narration in plain prose is historical, not live', function () {
    const v = hygiene.classifyErrorEvidence([HISTORICAL_PROSE_LINE]);
    assert.equal(v.live, false, JSON.stringify(v));
    assert.equal(v.historical, true, JSON.stringify(v));
    assert.equal(v.reason, 'historical_error_only', JSON.stringify(v));
  });

  it('a doc bullet whose failure survives only inside a code span is quoted', function () {
    const v = hygiene.classifyErrorEvidence([QUOTED_CODE_SPAN_BULLET]);
    assert.equal(v.live, false, 'a reference to a failure is not a live failure: ' + JSON.stringify(v));
    assert.equal(v.quoted, true, JSON.stringify(v));
    assert.equal(v.reason, 'quoted_artifact_only', JSON.stringify(v));
  });

  it('the coarse tag and the fine signature agree on the captured narration', function () {
    const r = extractSignals({ ...emptyInput, todayLog: CAPTURED_JOURNAL_LINE });
    assert.equal(
      hasSignal(r, 'log_error'),
      hasSignal(r, 'errsig:'),
      'the coarse tag and the fine signature must agree: ' + JSON.stringify(r)
    );
  });

  it('the coarse tag and the fine signature agree on a live fault', function () {
    const r = extractSignals({ ...emptyInput, todayLog: LIVE_DIRECT_LINE });
    assert.ok(hasSignal(r, 'log_error'), JSON.stringify(r));
    assert.ok(hasSignal(r, 'errsig:'), JSON.stringify(r));
  });
});
