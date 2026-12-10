#!/usr/bin/env node
// Cycle #0125 validation: the perf_bottleneck signal hygiene.
//
// src/gep/signals.js used to derive perf_bottleneck with ONE coarse regex
// over the WHOLE prose corpus:
//
//   if (PERF_INCIDENT_RE.test(proseCorpus))
//
// The corpus holds the agent's own transcript, today's journal, MEMORY.md,
// USER.md and the integration report - and it is full of QUOTED incident
// text. Measured on the cycle #0125 corpus:
//
//   transcript (24 lines)  -> 4 hits, ALL the agent's own diagnostic command
//                             ("grep -Eic 'heap out of memory|FATAL ERROR:|
//                              received SIGKILL|oom-kill'")
//   MEMORY.md (458 lines)  -> 2 hits, both historical, already-resolved
//                             long-term-memory lessons
//   todayLog / USER.md     -> 0 hits
//
// ZERO live incidents existed, yet perf_bottleneck fired, the intent became
// OPTIMIZE and the optimizer gene was selected again - the same self-feeding
// loop cycle #0123 cut for log_error. The error path got the live-vs-quoted
// treatment (classifyErrorEvidence); the perf path never did.
//
// This script proves, end to end:
//   1. the two REAL-WORLD false positives no longer fire perf_bottleneck
//      (a tool-call line that only quotes incident patterns, a
//      long-term-memory lesson about an already-resolved incident);
//   2. every LIVE incident report still fires perf_bottleneck;
//   3. the classifier judges PER LINE (one live line among quoted ones is
//      still found) and names the reason (quoted vs historical);
//   4. the coarse tag and the classifier verdict can never disagree;
//   5. the REAL MEMORY.md lessons that used to re-arm the signal are silent.

'use strict';

const fs = require('fs');
const path = require('path');

const hygiene = require(path.join(__dirname, '..', 'skills', 'signal-hygiene'));
const { extractSignals } = require(path.join(__dirname, '..', 'src', 'gep', 'signals'));

const EMPTY_INPUT = {
  recentSessionTranscript: '',
  todayLog: '',
  memorySnippet: '',
  userSnippet: '',
  recentEvents: [],
  integrationReport: '',
};

const MEMORY_CANDIDATES = [
  '/home/ralf618/.openclaw/workspace/MEMORY.md',
  path.join(__dirname, '..', 'MEMORY.md'),
  path.join(__dirname, '..', '..', 'MEMORY.md'),
  path.join(__dirname, '..', '..', '..', 'MEMORY.md'),
];

// The exact shape from the cycle #0125 corpus: a transcript record whose
// tool call only greps FOR incident patterns.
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

// The exact shape from the cycle #0125 corpus: a long-term-memory lesson
// about an incident that was already resolved.
const MEMORY_LESSON_LINE =
  '- 历史失败是 `node index.js --loop` **常驻模式**导致 job 永不结束 → `job execution timed out`';

const LIVE_INCIDENTS = [
  'lastErrorReason=timeout lastDiagnostics.summary="cron: job execution timed out (last phase: model-call-started)"',
  'the worker was OOM killed',
  'the process ran out of memory',
  'the query took too long',
  'CPU usage above 95 percent',
  'latency spike on the api',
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

function signalsFor(patch) {
  return extractSignals(Object.assign({}, EMPTY_INPUT, patch));
}

function firesPerf(signals) {
  return Array.isArray(signals) && signals.some((s) => String(s).startsWith('perf_bottleneck'));
}

function readRealMemory() {
  for (const p of MEMORY_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return { path: p, text: fs.readFileSync(p, 'utf8') };
    } catch (e) {
      /* try the next candidate */
    }
  }
  return null;
}

// --- 1. the real-world false positives --------------------------------------

const toolCallSignals = signalsFor({ recentSessionTranscript: TOOL_CALL_LINE });
check(
  'a tool-call line that only quotes incident patterns does not fire perf_bottleneck',
  !firesPerf(toolCallSignals),
  JSON.stringify(toolCallSignals)
);

const lessonSignals = signalsFor({ memorySnippet: MEMORY_LESSON_LINE });
check(
  'an already-resolved memory lesson does not fire perf_bottleneck',
  !firesPerf(lessonSignals),
  JSON.stringify(lessonSignals)
);

const bothSignals = signalsFor({
  recentSessionTranscript: TOOL_CALL_LINE,
  memorySnippet: MEMORY_LESSON_LINE,
});
check(
  'both false positives together do not fire perf_bottleneck',
  !firesPerf(bothSignals),
  JSON.stringify(bothSignals)
);

// --- 2. the live incidents --------------------------------------------------

for (const phrase of LIVE_INCIDENTS) {
  const sigs = signalsFor({ todayLog: phrase });
  check('a live incident still fires perf_bottleneck: ' + phrase, firesPerf(sigs), JSON.stringify(sigs));
}

const assistantReport = JSON.stringify({
  type: 'message',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'the worker was OOM killed during the last run' }],
  },
});
check(
  'an assistant report of a live incident still fires perf_bottleneck',
  firesPerf(signalsFor({ recentSessionTranscript: assistantReport })),
  JSON.stringify(signalsFor({ recentSessionTranscript: assistantReport }))
);

// --- 3. the classifier judges per line and names the reason ---------------

const quotedVerdict = hygiene.classifyPerfIncidentEvidence([TOOL_CALL_LINE]);
check(
  'the tool-call line is classified as quoted',
  quotedVerdict.live === false && quotedVerdict.quoted === true,
  JSON.stringify(quotedVerdict)
);

const historicalVerdict = hygiene.classifyPerfIncidentEvidence([MEMORY_LESSON_LINE]);
check(
  'the memory lesson is classified as historical',
  historicalVerdict.live === false && historicalVerdict.historical === true,
  JSON.stringify(historicalVerdict)
);

const mixedVerdict = hygiene.classifyPerfIncidentEvidence([
  TOOL_CALL_LINE,
  MEMORY_LESSON_LINE,
  'the query took too long',
]);
check(
  'one live line among quoted ones is still found (per line, not per corpus)',
  mixedVerdict.live === true && mixedVerdict.line === 'the query took too long',
  JSON.stringify(mixedVerdict)
);

const emptyVerdict = hygiene.classifyPerfIncidentEvidence([]);
check(
  'an empty corpus carries no evidence',
  emptyVerdict.live === false && emptyVerdict.reason === 'no_perf_incident_evidence',
  JSON.stringify(emptyVerdict)
);

// --- 4. one verdict drives the signal --------------------------------------

const agreeCases = [
  { todayLog: TOOL_CALL_LINE },
  { memorySnippet: MEMORY_LESSON_LINE },
  { todayLog: LIVE_INCIDENTS[0] },
  { todayLog: 'the query took too long' },
  { todayLog: 'DB 回读确认：enabled=1、model/timeout=1800/message 均未受影响。' },
  { todayLog: 'widen it: openclaw cron edit <jobId> --timeout-seconds 1800' },
];
for (const patch of agreeCases) {
  const sigs = signalsFor(patch);
  const verdict = hygiene.classifyPerfIncidentEvidence([
    patch.todayLog || '',
    patch.memorySnippet || '',
  ]);
  check(
    'the coarse tag and the verdict agree: ' + JSON.stringify(patch),
    verdict.live === firesPerf(sigs),
    'verdict=' + JSON.stringify(verdict) + ' signals=' + JSON.stringify(sigs)
  );
}

check(
  'one vocabulary: signals.js re-exports the skill regex unchanged',
  hygiene.PERF_INCIDENT_RE instanceof RegExp &&
    hygiene.PERF_INCIDENT_RE.source === require(path.join(__dirname, '..', 'src', 'gep', 'signals')).PERF_INCIDENT_RE.source
);

// --- 5. the REAL MEMORY.md lessons -----------------------------------------

const realMemory = readRealMemory();
if (!realMemory) {
  console.log('[INFO] no MEMORY.md found - the real-memory check was skipped');
} else {
  const lessonLines = realMemory.text
    .split('\n')
    .filter((l) => /历史失败是|超时表现/.test(l));
  check('the real MEMORY.md still carries the historical lessons', lessonLines.length > 0, realMemory.path);
  for (const line of lessonLines) {
    const sigs = signalsFor({ memorySnippet: line });
    check(
      'the real MEMORY.md lesson does not fire perf_bottleneck: ' + line.slice(0, 60),
      !firesPerf(sigs),
      JSON.stringify(sigs)
    );
    const verdict = hygiene.classifyPerfIncidentEvidence([line]);
    check(
      'the real MEMORY.md lesson is not live evidence: ' + line.slice(0, 60),
      verdict.live === false,
      JSON.stringify(verdict)
    );
  }
  const wholeMemory = signalsFor({ memorySnippet: realMemory.text });
  console.log(
    '[INFO] the real MEMORY.md (' + realMemory.path + ') -> perf_bottleneck fired: ' + firesPerf(wholeMemory)
  );
}

if (failures > 0) {
  console.error('[FAIL] validate-perf-incident-evidence: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log(
  '[SUCCESS] validate-perf-incident-evidence: perf_bottleneck fires only on a LIVE performance incident.'
);
process.exit(0);
