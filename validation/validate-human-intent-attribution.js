#!/usr/bin/env node
'use strict';

// Live-corpus proof for the human-intent attribution fix (cycle #0111).
//
// The decisive check runs against the REAL runtime corpus: the agent's own
// session transcript plus the agent's daily journal plus USER.md. Before the
// fix that corpus produced
//   user_improvement_suggestion:### 2026-12-03 00:40 ... 内存明显改善 ...
//   user_feature_request:create or change their schedules with the automations tool
// both of which are the agent talking to itself, not the user asking for
// anything.

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { extractSignals } = require('../src/gep/signals');
const store = require('../src/gep/sessionStore');

const WORKSPACE = process.env.OPENCLAW_WORKSPACE || '/home/ralf618/.openclaw/workspace';
const MEMORY_FILE = path.join(WORKSPACE, 'memory', '2026-12-03.md');
const USER_FILE = path.join(WORKSPACE, 'USER.md');

function signalsOf(result) {
  if (Array.isArray(result)) return result;
  return (result && result.signals) || [];
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (_) {
    return '';
  }
}

function liveTranscript() {
  try {
    const lines = store.readRecentSessionLines({
      maxBytes: 120000,
      sessionsPerDb: 3,
      rowsPerSession: 200,
      skipSessionKeys: ['evolver_hand_'],
    });
    return lines.join('\n');
  } catch (e) {
    console.log('[WARN] transcript unavailable: ' + e.message);
    return '';
  }
}

const transcript = liveTranscript();
const memory = readIfExists(MEMORY_FILE).slice(0, 50000);
const userMd = readIfExists(USER_FILE);

console.log('[INFO] transcript bytes: ' + transcript.length +
  ', memory bytes: ' + memory.length +
  ', USER.md bytes: ' + userMd.length);

const live = signalsOf(extractSignals({
  recentSessionTranscript: transcript,
  todayLog: '',
  memorySnippet: memory,
  userSnippet: userMd,
  recentEvents: [],
  integrationReport: '',
}));

console.log('[INFO] live corpus signals: ' + JSON.stringify(live));

// 1. The agent's own journal must never become a user improvement suggestion.
assert.ok(
  !live.some(s => String(s).startsWith('user_improvement_suggestion')),
  'FAIL: live corpus still yields user_improvement_suggestion: ' + JSON.stringify(live)
);
console.log('[PASS] live corpus yields no user_improvement_suggestion signal');

// 2. The heartbeat runtime prompt must never become a user feature request.
assert.ok(
  !live.some(s => String(s).includes('create or change their schedules with the automations tool')),
  'FAIL: live corpus still yields the heartbeat automations feature request'
);
console.log('[PASS] live corpus yields no heartbeat automations feature request');

// 3. A human-authored corpus MUST still yield a user feature request.
const humanLine = JSON.stringify({
  type: 'message',
  message: { role: 'custom', content: '帮我加个导出 CSV 的功能' },
});
const human = signalsOf(extractSignals({
  recentSessionTranscript: humanLine,
  todayLog: '',
  memorySnippet: '',
  userSnippet: '',
  recentEvents: [],
  integrationReport: '',
}));
assert.ok(
  human.some(s => String(s).startsWith('user_feature_request')),
  'FAIL: a human-authored request no longer yields user_feature_request: ' + JSON.stringify(human)
);
console.log('[PASS] human-authored request still yields user_feature_request: ' +
  JSON.stringify(human.filter(s => String(s).startsWith('user_feature_request'))));

// 4. The defensive signals are untouched.
const defensive = signalsOf(extractSignals({
  recentSessionTranscript: '',
  todayLog: 'ERROR: TypeError: x of undefined',
  memorySnippet: '',
  userSnippet: '',
  recentEvents: [],
  integrationReport: '',
}));
assert.ok(defensive.some(s => String(s).startsWith('log_error')), 'FAIL: log_error disappeared');
assert.ok(defensive.some(s => String(s).startsWith('errsig')), 'FAIL: errsig disappeared');
console.log('[PASS] defensive signals intact: ' +
  JSON.stringify(defensive.filter(s => String(s).startsWith('log_error') || String(s).startsWith('errsig'))));

console.log('VALIDATION PASS: human-intent attribution verified (live corpus clean, human request kept, defensive signals intact)');
