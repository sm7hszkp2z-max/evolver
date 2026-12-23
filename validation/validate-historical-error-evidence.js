#!/usr/bin/env node
'use strict';

// ---------------------------------------------------------------------------
// Cycle #0141 validation: a historical narration of a failure is a RECORD,
// not a live fault.
//
// THE DEFECT
// -----------
// skills/signal-hygiene classifyErrorEvidence had no "historical narration"
// rule, so the agent own daily-journal line that narrates the 20:38
// heartbeat round of 12-23 (a round that DID deliver its report and whose
// quota recovered) was classified
//
//   {"live":true,"direct":true,"quoted":false,"success":false,
//    "reason":"live_direct_failure"}
//
// src/gep/signals.js therefore pushed the coarse log_error tag and the
// errsig: signature on every cycle, src/gep/solidify.js mapped log_error ->
// repair, and the selector kept matching a boilerplate gene.
//
// THE FIX
// -------
// The error path got the two rules its perf twin received in cycle #0125:
//   (c) a historical narration of a PAST failure is a record, not a live
//       fault (ERROR_HISTORY_RE);
//   (d) a doc bullet whose error token survives ONLY inside inline code
//       spans is a REFERENCE to a failure, not a report of one.
//
// A live fault is NEVER hidden: a direct failure stated in plain prose stays
// live, a live error surfaced by a tool result stays live, and an incident
// that says it is still open stays live.
//
// This script runs the assertions against the REAL captured line, read from
// the agent daily journal. When that daily file has been rotated away, the
// frozen copy of the very same line is used instead (and the rotation is
// reported), so the validation never depends on a file that expires.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');

const hygiene = require(path.join(__dirname, '..', 'skills', 'signal-hygiene'));
const { extractSignals, pickErrorSignatureLine } = require(path.join(__dirname, '..', 'src', 'gep', 'signals'));

const JOURNAL_FILE = '/home/ralf618/.openclaw/workspace/memory/2026-12-24.md';
const JOURNAL_MARKER = 'model_fallback_candidate_failed';

// The frozen copy of the captured line (byte-identical to the journal line,
// minus the trailing workspace comment).
const FROZEN_CAPTURED_LINE =
  '  - 链条：`model_fallback_candidate_failed` → `model_fallback_chain_stopped (reason=caller_signal_aborted)` → ' +
  '**`FailoverError: lane task error: lane=cron-nested durationMs=216787`** → 该轮被判 error。' +
  '另见 `agent run superseded by a newer session writer`（并发写入抢占）与 skill-workshop-review lane 的 Error。 ' +
  '<!-- project: path:/home/ralf618/.openclaw/workspace -->';

const LIVE_DIRECT_LINE = 'Error: ENOENT: no such file or directory, open /tmp/x';
const LIVE_TOOL_RESULT_LINE =
  '**TOOLRESULT**: {"status":"failed"} :: error: cannot read file';

let failures = 0;
let warnings = 0;

function check(name, condition, detail) {
  if (condition) {
    console.log('[PASS] ' + name);
  } else {
    failures += 1;
    console.error('[FAIL] ' + name + (detail ? ' -- ' + detail : ''));
  }
}
function warn(name, detail) {
  warnings += 1;
  console.log('[WARN] ' + name + (detail ? ' -- ' + detail : ''));
}
function info(name) {
  console.log('[INFO] ' + name);
}

// --- 1. the REAL captured line ------------------------------------------------
console.log('=== 1. the real captured journal line ===');
let capturedLine = null;
try {
  if (fs.existsSync(JOURNAL_FILE)) {
    const text = fs.readFileSync(JOURNAL_FILE, 'utf8');
    const found = text.split('\n').find(l => l.indexOf(JOURNAL_MARKER) !== -1);
    if (found) capturedLine = found;
  }
} catch (e) {
  warn('could not read the daily journal', String(e && e.message ? e.message : e));
}

if (capturedLine) {
  info('captured from ' + JOURNAL_FILE + ': ' + capturedLine.slice(0, 120));
} else {
  warn('the daily journal no longer carries the captured line (' + JOURNAL_FILE + ') -- the frozen copy is used instead');
  capturedLine = FROZEN_CAPTURED_LINE;
}

const capturedVerdict = hygiene.classifyErrorEvidence([capturedLine]);
console.log('verdict: ' + JSON.stringify(capturedVerdict));

check('the captured narration is NOT live', capturedVerdict.live === false, JSON.stringify(capturedVerdict));
check('the captured narration is not a live_direct_failure',
  capturedVerdict.reason !== 'live_direct_failure', capturedVerdict.reason);
check('the captured narration is historical (a record of a past failure)',
  capturedVerdict.historical === true && capturedVerdict.reason === 'historical_error_only',
  JSON.stringify(capturedVerdict));

const emptyInput = {
  recentSessionTranscript: '',
  todayLog: capturedLine,
  memorySnippet: '',
  userSnippet: '',
  recentEvents: [],
};
const signals = extractSignals(emptyInput);
const signalList = Array.isArray(signals) ? signals : (Array.isArray(signals.signals) ? signals.signals : []);
const hasLogError = signalList.some(s => String(s).startsWith('log_error'));
const hasErrsig = signalList.some(s => String(s).startsWith('errsig:'));
check('the captured narration fires no log_error', !hasLogError, JSON.stringify(signals));
check('the captured narration produces no errsig signature', !hasErrsig, JSON.stringify(signals));
check('pickErrorSignatureLine returns null for the captured narration',
  pickErrorSignatureLine([capturedLine]) === null);

// --- 2. a live fault is never hidden -----------------------------------------
console.log('\n=== 2. a live fault is never hidden ===');
const directVerdict = hygiene.classifyErrorEvidence([LIVE_DIRECT_LINE]);
check('a plain direct failure is still live', directVerdict.live === true, JSON.stringify(directVerdict));
check('a plain direct failure is still direct', directVerdict.direct === true, JSON.stringify(directVerdict));
check('a plain direct failure still reports live_direct_failure',
  directVerdict.reason === 'live_direct_failure', directVerdict.reason);

const toolVerdict = hygiene.classifyErrorEvidence([LIVE_TOOL_RESULT_LINE]);
check('a live error reported inside a toolResult line is still live',
  toolVerdict.live === true, JSON.stringify(toolVerdict));
check('a live error reported inside a toolResult line is still direct',
  toolVerdict.direct === true, JSON.stringify(toolVerdict));

const openVerdict = hygiene.classifyErrorEvidence(['昨日那场 DNS 封锁仍在持续，采集失败：源不可达']);
check('an incident that says it is still open stays live',
  openVerdict.live === true, JSON.stringify(openVerdict));

const proseVerdict = hygiene.classifyErrorEvidence(['该轮 exec error: disk full']);
check('a direct failure stated in plain prose stays live even on a past-tense line',
  proseVerdict.live === true && proseVerdict.direct === true, JSON.stringify(proseVerdict));

const mixedVerdict = hygiene.classifyErrorEvidence([capturedLine, LIVE_DIRECT_LINE]);
check('the narration does not hide a real fault next to it',
  mixedVerdict.live === true && mixedVerdict.direct === true, JSON.stringify(mixedVerdict));

// --- 3. the two new rules, one by one ----------------------------------------
console.log('\n=== 3. the two new rules ===');
const historicalVerdict = hygiene.classifyErrorEvidence(['昨日那场采集失败：源不可达']);
check('a historical narration in plain prose is historical, not live',
  historicalVerdict.live === false && historicalVerdict.historical === true,
  JSON.stringify(historicalVerdict));

const quotedBulletVerdict = hygiene.classifyErrorEvidence([
  '- 运行时提示 `Error: cannot read file` 已记录在本轮日志里',
]);
check('a doc bullet whose failure survives only inside a code span is quoted, not live',
  quotedBulletVerdict.live === false && quotedBulletVerdict.quoted === true,
  JSON.stringify(quotedBulletVerdict));

console.log('\n=== result ===');
console.log('failures: ' + failures + ', warnings: ' + warnings);
if (failures > 0) {
  console.error('VALIDATION FAILED');
  process.exit(1);
}
console.log('VALIDATION PASSED');
process.exit(0);
