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
  return Array.isArray(signals) && signals.some(s => String(s).startsWith(name));
}

function eventLine(message) {
  return JSON.stringify({
    type: 'message',
    id: 'evt-human-intent-test',
    timestamp: '2026-12-03T00:00:00.000Z',
    message,
  });
}

// The heartbeat prompt: a user-role message whose provenance says it came
// from the runtime, and which carries the OpenClaw runtime prompt inside
// __openclaw.modelPromptProjection.text.
const heartbeatLine = eventLine({
  role: 'user',
  content: '[OpenClaw heartbeat poll]',
  provenance: { kind: 'internal_system', sourceTool: 'heartbeat' },
  __openclaw: {
    modelPromptProjection: {
      version: 1,
      text: 'Recurring tasks are automations; create or change their schedules with the automations tool, not heartbeat scratch.',
    },
  },
});

// A human chat message.
const humanCustomLine = eventLine({ role: 'custom', content: '帮我加个导出 CSV 的功能' });

// The agent own daily journal line (Chinese, contains the shared word 改善).
const journalText = '### 2026-12-03 00:40 心跳（跨日，全绿）：**内存明显改善，RSS 转为下降**';

describe('signal-hygiene -- human-authored intent attribution', () => {
  it('drops internal_system heartbeat prompts', () => {
    assert.deepEqual(hygiene.extractHumanAuthoredProse([heartbeatLine]), []);
  });

  it('keeps the human chat message (role custom)', () => {
    const kept = hygiene.extractHumanAuthoredProse([humanCustomLine]);
    assert.equal(kept.length, 1);
    assert.ok(kept[0].includes('导出 CSV'), 'expected the human prose to survive, got ' + JSON.stringify(kept));
  });

  it('keeps a user message that carries no internal provenance', () => {
    const kept = hygiene.extractHumanAuthoredProse([
      eventLine({ role: 'user', content: 'please add a dark mode toggle' }),
    ]);
    assert.equal(kept.length, 1);
  });

  it('drops assistant and toolResult messages', () => {
    const kept = hygiene.extractHumanAuthoredProse([
      eventLine({ role: 'assistant', content: [{ type: 'text', text: 'please add a dark mode toggle' }] }),
      eventLine({ role: 'toolResult', content: 'please add a dark mode toggle' }),
    ]);
    assert.deepEqual(kept, []);
  });

  it('classifies who authored a line', () => {
    assert.equal(hygiene.classifyIntentSource(heartbeatLine).keep, false);
    assert.equal(hygiene.classifyIntentSource(heartbeatLine).author, 'system');
    assert.equal(hygiene.classifyIntentSource(humanCustomLine).keep, true);
    assert.equal(hygiene.classifyIntentSource(humanCustomLine).author, 'human');
  });

  it('detects Japanese kana', () => {
    assert.equal(hygiene.hasJapaneseKana('この仕組みを最適化'), true);
    assert.equal(hygiene.hasJapaneseKana('内存明显改善'), false);
  });
});

describe('extractSignals -- user intent comes from humans only', () => {
  it('does not turn the agent journal into a user improvement suggestion', () => {
    const r = extractSignals({ ...emptyInput, memorySnippet: journalText });
    assert.equal(hasSignal(r, 'user_improvement_suggestion'), false, 'unexpected signal: ' + JSON.stringify(r));
  });

  it('does not turn the heartbeat runtime prompt into a user feature request', () => {
    const r = extractSignals({ ...emptyInput, recentSessionTranscript: heartbeatLine });
    assert.equal(hasSignal(r, 'user_feature_request'), false, 'unexpected signal: ' + JSON.stringify(r));
    assert.equal(JSON.stringify(r).includes('automations tool'), false);
  });

  it('still reads a human feature request from the transcript', () => {
    const r = extractSignals({ ...emptyInput, recentSessionTranscript: humanCustomLine });
    assert.ok(hasSignal(r, 'user_feature_request'), 'expected user_feature_request in ' + JSON.stringify(r));
  });

  it('still reads a human feature request from USER.md', () => {
    const r = extractSignals({ ...emptyInput, userSnippet: 'Please add a dark mode toggle to the settings page.' });
    assert.ok(hasSignal(r, 'user_feature_request'), 'expected user_feature_request in ' + JSON.stringify(r));
  });

  it('Chinese 改善 alone never satisfies the Japanese improvement branch', () => {
    const r = extractSignals({ ...emptyInput, userSnippet: journalText });
    assert.equal(hasSignal(r, 'user_improvement_suggestion'), false, 'unexpected signal: ' + JSON.stringify(r));
  });

  it('a Japanese improvement request with kana still yields the signal', () => {
    const r = extractSignals({ ...emptyInput, userSnippet: 'この仕組みを最適化してください' });
    assert.ok(hasSignal(r, 'user_improvement_suggestion'), 'expected user_improvement_suggestion in ' + JSON.stringify(r));
  });

  it('leaves the defensive signals untouched', () => {
    const r = extractSignals({ ...emptyInput, todayLog: 'ERROR: TypeError: x of undefined' });
    assert.ok(hasSignal(r, 'log_error'), 'expected log_error in ' + JSON.stringify(r));
    assert.ok(hasSignal(r, 'errsig'), 'expected errsig in ' + JSON.stringify(r));
  });
});
