#!/usr/bin/env node
// Cycle #0108 validation: the protocol_drift signal hygiene.
//
// src/gep/signals.js used to derive protocol_drift with ONE substring test
// over the WHOLE signal corpus:
//
//   if (lower.includes('prompt') && !lower.includes('evolutionevent'))
//
// The corpus holds the agent's own memory and transcript, and MEMORY.md
// documents the gep_prompt_*.txt file pattern - so the signal fired on
// EVERY cycle, deterministically, and kept the cycle re-detecting its own
// history (126 memory_graph rows carry the phantom signal). The second half
// of the test made it worse: one incidental "EvolutionEvent" anywhere in the
// corpus silenced the signal globally, hiding real violations.
//
// This script proves, end to end:
//   1. the REAL current MEMORY.md no longer fires protocol_drift;
//   2. prose about the prompt (file names, "Prompt file: ...") stays silent;
//   3. a real invalid GEP payload (undefined mutation id, hallucinated type,
//      missing mandatory fields, a fenced payload) DOES fire it;
//   4. an incidental "EvolutionEvent" no longer suppresses a real violation;
//   5. the other signals are untouched (no new log_error, no signal loss).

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

function readRealMemory() {
  for (const p of MEMORY_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return { path: p, text: fs.readFileSync(p, 'utf8') };
    } catch (e) { /* try the next candidate */ }
  }
  return null;
}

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

function hasSignal(signals, name) {
  return Array.isArray(signals) && signals.some((s) => String(s).startsWith(name));
}

// --- 1. the REAL MEMORY.md is clean ----------------------------------------
const realMemory = readRealMemory();
check('the real MEMORY.md was found', realMemory !== null,
  realMemory ? '' : 'none of ' + MEMORY_CANDIDATES.join(', '));

if (realMemory) {
  const memorySignals = signalsFor({ memorySnippet: realMemory.text });
  check('the real MEMORY.md does not fire protocol_drift',
    !hasSignal(memorySignals, 'protocol_drift'), JSON.stringify(memorySignals));
  check('the real MEMORY.md does not fire log_error',
    !hasSignal(memorySignals, 'log_error'), JSON.stringify(memorySignals));

  const verdict = hygiene.classifyProtocolDrift(realMemory.text.split('\n'));
  check('the classifier reports the real MEMORY.md as clean',
    verdict.live === false, JSON.stringify(verdict));
}

// --- 2. prose about the prompt stays silent --------------------------------
const proseCorpus = [
  'gep_prompt_Cycle_#0108_run_1796058242492.txt',
  'Prompt file: /home/ralf618/.openclaw/workspace/memory/evolution/gep_prompt_*.txt',
  'prompt assembly',
  'the GEP prompt contains the mandatory objects',
  'signals.js ... gep_prompt files',
  'we fixed the prompt file',
].join('\n');

const proseSignals = signalsFor({ recentSessionTranscript: proseCorpus });
check('prose about the prompt does not fire protocol_drift',
  !hasSignal(proseSignals, 'protocol_drift'), JSON.stringify(proseSignals));

// --- 3. a real invalid payload DOES fire -----------------------------------
const violations = [
  ['an undefined mutation id', '{"type": "Mutation", "id": "mut_undefined"}'],
  ['a Mutation without category / trigger_signals', '{"type": "Mutation", "id": "mut_1"}'],
  ['an EvolutionEvent without intent / signals', '{"type": "EvolutionEvent", "id": "evt_1"}'],
  ['a hallucinated object type', '{"type": "Logic", "id": "mut_1"}'],
  ['a fenced Mutation payload',
   '```json\n{"type": "Mutation", "id": "mut_1", "category": "repair", "trigger_signals": ["x"]}\n```'],
];

for (const entry of violations) {
  const name = entry[0];
  const payload = entry[1];
  const sigs = signalsFor({ recentSessionTranscript: payload });
  check('a real violation fires protocol_drift: ' + name,
    hasSignal(sigs, 'protocol_drift'), JSON.stringify(sigs));
}

// A complete, well-formed payload is a definition, not a violation.
const validSignals = signalsFor({
  recentSessionTranscript: '{"type": "Mutation", "id": "mut_1", "category": "repair", "trigger_signals": ["x"]}',
});
check('a complete GEP payload does not fire protocol_drift',
  !hasSignal(validSignals, 'protocol_drift'), JSON.stringify(validSignals));

// --- 4. no global suppression any more -------------------------------------
const mixedSignals = signalsFor({
  recentSessionTranscript:
    'Context [Signals]: ["bounty_task","EvolutionEvent"]\n{"type": "Mutation", "id": "mut_undefined"}',
});
check('an incidental EvolutionEvent no longer hides a real violation',
  hasSignal(mixedSignals, 'protocol_drift'), JSON.stringify(mixedSignals));

const mixedVerdict = hygiene.classifyProtocolDrift([
  'the protocol defines an EvolutionEvent object',
  '{"type": "Mutation", "id": "mut_undefined"}',
]);
check('the classifier judges every line on its own',
  mixedVerdict.live === true && mixedVerdict.direct === true, JSON.stringify(mixedVerdict));

// --- 5. the other signals are untouched ------------------------------------
const featureSignals = signalsFor({ userSnippet: 'Please add a dark mode toggle to the settings page.' });
check('a feature request is still detected',
  hasSignal(featureSignals, 'user_feature_request'), JSON.stringify(featureSignals));

const perfSignals = signalsFor({
  todayLog: 'lastErrorReason=timeout lastDiagnostics.summary="cron: job execution timed out"',
});
check('a performance incident is still detected',
  hasSignal(perfSignals, 'perf_bottleneck'), JSON.stringify(perfSignals));

const missingSignals = signalsFor({ todayLog: 'memory.md missing' });
check('a missing memory file is still detected',
  hasSignal(missingSignals, 'memory_missing'), JSON.stringify(missingSignals));

const failureSignals = signalsFor({ todayLog: 'error: cannot read file' });
check('a live failure is still detected',
  hasSignal(failureSignals, 'log_error'), JSON.stringify(failureSignals));

if (failures > 0) {
  console.error('[FAIL] validate-protocol-drift-signal: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log('[SUCCESS] validate-protocol-drift-signal: protocol_drift fires only on a real GEP payload violation.');
process.exit(0);
