// Cycle #0123 -- a QUOTED, already-resolved error body is NOT a recurring
// failure.
//
// The signal corpus contains the agent OWN transcript, and the transcript
// replays historical provider failures on every run. src/gep/signals.js used
// to count recurring errors with a corpus-wide regex that never consulted
// the LIVE-vs-QUOTED classifier, so it kept publishing
//   recurring_errsig(3x):LLM ERROR] 429: {"error":{"message":"... Token Plan ..."}}
// for a MiniMax quota error that was never live (the 12-09 / 12-10 gateway
// logs contain zero "Token Plan" occurrences).
//
// The coarse tag (log_error), the fine signature (errsig:) and the recurring
// counter must all derive from ONE verdict, so they can never disagree.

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
};

function hasSignal(signals, name) {
  return Array.isArray(signals) && signals.some(function (s) { return String(s).startsWith(name); });
}

function findSignal(signals, name) {
  if (!Array.isArray(signals)) return null;
  for (const s of signals) {
    if (String(s).startsWith(name)) return String(s);
  }
  return null;
}

// The exact shape cycle #0123 kept publishing as a live recurring failure:
// a serialized provider error body replayed from the agent own transcript.
const QUOTED_TOKEN_PLAN_LINE =
  '[LLM ERROR] 429: {"error":{"message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)","type":"invalid_request_error"}}';

// A genuine, currently live failure: a direct failure statement.
const LIVE_FAILURE_LINE = 'news-collect-reuters: error: connection reset by peer';

describe('recurring errors -- a quoted error body is not a recurring failure', function () {
  it('does not fire recurring_error / recurring_errsig for 3 identical quoted lines', function () {
    const r = extractSignals({
      ...emptyInput,
      recentSessionTranscript: [
        QUOTED_TOKEN_PLAN_LINE,
        QUOTED_TOKEN_PLAN_LINE,
        QUOTED_TOKEN_PLAN_LINE,
      ].join('\n'),
    });
    assert.ok(
      !hasSignal(r, 'recurring_error'),
      'a quoted error body must not fire recurring_error: ' + JSON.stringify(r)
    );
    assert.ok(
      !hasSignal(r, 'recurring_errsig'),
      'a quoted error body must not fire recurring_errsig: ' + JSON.stringify(r)
    );
  });

  it('does not fire recurring_error for many quoted lines of mixed shape', function () {
    const quoted = [
      QUOTED_TOKEN_PLAN_LINE,
      '**TOOLRESULT**: {"status":"failed","code":"invalid_input","error":"SyntaxError: boom"}',
      '[LLM ERROR] 429: {"error":{"message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)","type":"invalid_request_error"}}',
      '**TOOLRESULT**: {"status":"failed","code":"invalid_input","error":"SyntaxError: boom"}',
    ];
    const r = extractSignals({ ...emptyInput, recentSessionTranscript: quoted.join('\n') });
    assert.ok(
      !hasSignal(r, 'recurring_error'),
      'quoted artifacts must not fire recurring_error: ' + JSON.stringify(r)
    );
    assert.ok(
      !hasSignal(r, 'recurring_errsig'),
      'quoted artifacts must not fire recurring_errsig: ' + JSON.stringify(r)
    );
  });

  it('the classifier sees a quoted artifact, not a live failure', function () {
    const v = hygiene.classifyErrorEvidence([QUOTED_TOKEN_PLAN_LINE]);
    assert.equal(v.live, false);
    assert.equal(v.quoted, true);
    assert.equal(v.reason, 'quoted_artifact_only');
  });
});

describe('recurring errors -- a repeated LIVE failure still fires', function () {
  it('fires recurring_error and recurring_errsig for 3 identical live lines', function () {
    const r = extractSignals({
      ...emptyInput,
      todayLog: [LIVE_FAILURE_LINE, LIVE_FAILURE_LINE, LIVE_FAILURE_LINE].join('\n'),
    });
    assert.ok(
      hasSignal(r, 'recurring_error'),
      'a repeated live failure must fire recurring_error: ' + JSON.stringify(r)
    );
    const sig = findSignal(r, 'recurring_errsig(');
    assert.ok(sig, 'a repeated live failure must fire recurring_errsig: ' + JSON.stringify(r));
    assert.ok(sig.includes('(3x)'), 'the recurring signature must carry the count: ' + sig);
    assert.ok(
      sig.includes('connection reset by peer'),
      'the recurring signature must carry the failure: ' + sig
    );
  });

  it('keeps the threshold at 3 repetitions', function () {
    const r = extractSignals({
      ...emptyInput,
      todayLog: [LIVE_FAILURE_LINE, LIVE_FAILURE_LINE].join('\n'),
    });
    assert.ok(hasSignal(r, 'log_error'), 'two live failures are still live: ' + JSON.stringify(r));
    assert.ok(
      !hasSignal(r, 'recurring_error'),
      'two repetitions must not fire recurring_error: ' + JSON.stringify(r)
    );
  });
});

describe('recurring errors -- coarse and fine verdicts always agree', function () {
  const corpora = [
    ['quoted token plan body', QUOTED_TOKEN_PLAN_LINE],
    ['quoted tool result', '**TOOLRESULT**: {"status":"failed","code":"invalid_input","error":"SyntaxError: boom"}'],
    ['already resolved failure', 'news-collect-reuters: status error, previously failed - it has been fixed'],
    ['success report quoting a status', 'exec completed (code 0) :: reuters status error'],
    ['plain prose', 'nothing interesting here'],
    ['single live failure', LIVE_FAILURE_LINE],
    ['three live failures', [LIVE_FAILURE_LINE, LIVE_FAILURE_LINE, LIVE_FAILURE_LINE].join('\n')],
  ];

  for (const [label, corpus] of corpora) {
    it('log_error absent => recurring_error absent: ' + label, function () {
      const r = extractSignals({ ...emptyInput, recentSessionTranscript: corpus });
      const coarse = hasSignal(r, 'log_error');
      const recurring = hasSignal(r, 'recurring_error');
      if (!coarse) {
        assert.ok(
          !recurring,
          'no live failure means no recurring_error: ' + JSON.stringify(r)
        );
      }
    });
  }

  it('a corpus with quoted artifacts and one live failure is not recurring', function () {
    const r = extractSignals({
      ...emptyInput,
      recentSessionTranscript: [
        QUOTED_TOKEN_PLAN_LINE,
        QUOTED_TOKEN_PLAN_LINE,
        QUOTED_TOKEN_PLAN_LINE,
        LIVE_FAILURE_LINE,
      ].join('\n'),
    });
    assert.ok(hasSignal(r, 'log_error'), 'the live failure stays visible: ' + JSON.stringify(r));
    assert.ok(
      !hasSignal(r, 'recurring_error'),
      'one live failure is not a recurring failure: ' + JSON.stringify(r)
    );
  });
});
