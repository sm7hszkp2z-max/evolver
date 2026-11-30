const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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
  return Array.isArray(signals) && signals.some(function (s) { return String(s).startsWith(name); });
}

// The REAL current MEMORY.md. Its "gep_prompt_*.txt" mention (line 294) is
// what fired the phantom protocol_drift signal on every single cycle.
const MEMORY_CANDIDATES = [
  '/home/ralf618/.openclaw/workspace/MEMORY.md',
  path.join(__dirname, '..', 'MEMORY.md'),
  path.join(__dirname, '..', '..', 'MEMORY.md'),
  path.join(__dirname, '..', '..', '..', 'MEMORY.md'),
];

function readRealMemory() {
  for (const p of MEMORY_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
    } catch (e) { /* try the next candidate */ }
  }
  return null;
}

const REAL_MEMORY = readRealMemory();
const MEMORY_FIXTURE = REAL_MEMORY !== null
  ? REAL_MEMORY
  : '- 真实状态在 memory/evolution/ （evolution_solidify_state.json / gep_prompt_*.txt）';

describe('protocol drift -- prose and file names are NOT drift', function () {
  it('the real MEMORY.md does not fire protocol_drift', function () {
    const r = extractSignals({ ...emptyInput, memorySnippet: MEMORY_FIXTURE });
    assert.ok(
      !hasSignal(r, 'protocol_drift'),
      'MEMORY.md must not fire protocol_drift: ' + JSON.stringify(r)
    );
  });

  it('MEMORY.md does not fire log_error either', function () {
    const r = extractSignals({ ...emptyInput, memorySnippet: MEMORY_FIXTURE });
    assert.ok(!hasSignal(r, 'log_error'), JSON.stringify(r));
  });

  const prose = [
    'gep_prompt_Cycle_#0108_run_1796058242492.txt',
    'Prompt file: /home/ralf618/.openclaw/workspace/memory/evolution/gep_prompt_*.txt',
    'prompt assembly',
    'the GEP prompt contains the mandatory objects',
    'signals.js ... gep_prompt files',
    'we fixed the prompt file',
    'the prompt template drifted',
  ];

  for (const line of prose) {
    it('does not fire protocol_drift for: ' + line, function () {
      const r = extractSignals({ ...emptyInput, recentSessionTranscript: line });
      assert.ok(
        !hasSignal(r, 'protocol_drift'),
        'prose about the prompt must not fire protocol_drift: ' + JSON.stringify(r)
      );
    });
  }

  it('the classifier reports the prose corpus as clean', function () {
    const v = hygiene.classifyProtocolDrift(prose);
    assert.equal(v.live, false);
    assert.equal(v.line, null);
    assert.equal(v.lines.length, 0);
  });
});

describe('protocol drift -- a real payload violation IS drift', function () {
  const violations = [
    '{"type": "Mutation", "id": "mut_undefined"}',
    '{"type": "Mutation", "id": "mut_1"}',
    '{"type": "EvolutionEvent", "id": "evt_1"}',
    '{"type": "Logic", "id": "mut_1"}',
    'mutation id was mut_undefined',
  ];

  for (const line of violations) {
    it('fires protocol_drift for: ' + line, function () {
      const r = extractSignals({ ...emptyInput, recentSessionTranscript: line });
      assert.ok(
        hasSignal(r, 'protocol_drift'),
        'a real protocol violation must fire protocol_drift: ' + JSON.stringify(r)
      );
    });
  }

  it('fires protocol_drift for a markdown-fenced GEP payload', function () {
    const r = extractSignals({
      ...emptyInput,
      recentSessionTranscript:
        '```json\n{"type": "Mutation", "id": "mut_1", "category": "repair", "trigger_signals": ["x"]}\n```',
    });
    assert.ok(hasSignal(r, 'protocol_drift'), JSON.stringify(r));
  });

  it('does not fire protocol_drift for a complete GEP payload', function () {
    const r = extractSignals({
      ...emptyInput,
      recentSessionTranscript:
        '{"type": "Mutation", "id": "mut_1", "category": "repair", "trigger_signals": ["x"]}',
    });
    assert.ok(!hasSignal(r, 'protocol_drift'), JSON.stringify(r));
  });
});

describe('protocol drift -- no global suppression any more', function () {
  it('an incidental EvolutionEvent no longer hides a real violation', function () {
    const r = extractSignals({
      ...emptyInput,
      recentSessionTranscript:
        'Context [Signals]: ["bounty_task","EvolutionEvent"]\n{"type": "Mutation", "id": "mut_undefined"}',
    });
    assert.ok(
      hasSignal(r, 'protocol_drift'),
      'a real violation must survive an incidental EvolutionEvent: ' + JSON.stringify(r)
    );
  });

  it('the classifier judges each line on its own', function () {
    const v = hygiene.classifyProtocolDrift([
      'the protocol defines an EvolutionEvent object',
      '{"type": "Mutation", "id": "mut_undefined"}',
    ]);
    assert.equal(v.live, true);
    assert.equal(v.direct, true);
    assert.ok(v.lines.length >= 1);
  });
});

describe('protocol drift -- the other signals are unchanged', function () {
  it('still detects a feature request', function () {
    const r = extractSignals({
      ...emptyInput,
      userSnippet: 'Please add a dark mode toggle to the settings page.',
    });
    assert.ok(hasSignal(r, 'user_feature_request'), JSON.stringify(r));
  });

  it('still detects a performance incident', function () {
    const r = extractSignals({
      ...emptyInput,
      todayLog: 'lastErrorReason=timeout lastDiagnostics.summary="cron: job execution timed out"',
    });
    assert.ok(hasSignal(r, 'perf_bottleneck'), JSON.stringify(r));
  });

  it('still detects a missing memory file', function () {
    const r = extractSignals({ ...emptyInput, todayLog: 'memory.md missing' });
    assert.ok(hasSignal(r, 'memory_missing'), JSON.stringify(r));
  });

  it('still detects a live failure', function () {
    const r = extractSignals({ ...emptyInput, todayLog: 'error: cannot read file' });
    assert.ok(hasSignal(r, 'log_error'), JSON.stringify(r));
  });

  it('does not lose any signal for a MEMORY.md corpus', function () {
    const r = extractSignals({ ...emptyInput, memorySnippet: MEMORY_FIXTURE });
    assert.ok(Array.isArray(r), JSON.stringify(r));
    assert.ok(!hasSignal(r, 'log_error'), JSON.stringify(r));
    assert.ok(!hasSignal(r, 'protocol_drift'), JSON.stringify(r));
  });
});
