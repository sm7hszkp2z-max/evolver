function stableHash(input) {
  // Deterministic lightweight hash (not cryptographic).
  const s = String(input || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function clip(text, maxChars) {
  const s = String(text || '');
  if (!maxChars || s.length <= maxChars) return s;
  return s.slice(0, Math.max(0, maxChars - 20)) + ' ...[TRUNCATED]';
}

function toLines(text) {
  return String(text || '')
    .split('\n')
    .map(l => l.trimEnd())
    .filter(Boolean);
}

function extractToolCalls(transcript) {
  const lines = toLines(transcript);
  const calls = [];
  for (const line of lines) {
    const m = line.match(/\[TOOL:\s*([^\]]+)\]/i);
    if (m && m[1]) calls.push(m[1].trim());
  }
  return calls;
}

function countFreq(items) {
  const map = new Map();
  for (const it of items) map.set(it, (map.get(it) || 0) + 1);
  return map;
}

function buildFiveQuestionsShape({ title, signals, evidence }) {
  // Keep it short and structured; this is a template, not a perfect inference.
  const input = 'Recent session transcript + memory snippets + user instructions';
  const output = 'A safe, auditable evolution patch guided by GEP assets';
  const invariants = 'Protocol order, small reversible patches, validation, append-only events';
  const params = `Signals: ${Array.isArray(signals) ? signals.join(', ') : ''}`.trim();
  const failurePoints = 'Missing signals, over-broad changes, skipped validation, missing knowledge solidification';
  return {
    title: String(title || '').slice(0, 120),
    input,
    output,
    invariants,
    params: params || 'Signals: (none)',
    failure_points: failurePoints,
    evidence: clip(evidence, 240),
  };
}

function extractCapabilityCandidates({ recentSessionTranscript, signals }) {
  const candidates = [];
  const toolCalls = extractToolCalls(recentSessionTranscript);
  const freq = countFreq(toolCalls);

  for (const [tool, count] of freq.entries()) {
    if (count < 2) continue;
    const title = `Repeated tool usage: ${tool}`;
    const evidence = `Observed ${count} occurrences of tool call marker for ${tool}.`;
    const shape = buildFiveQuestionsShape({ title, signals, evidence });
    candidates.push({
      type: 'CapabilityCandidate',
      id: `cand_${stableHash(title)}`,
      title,
      source: 'transcript',
      created_at: new Date().toISOString(),
      signals: Array.isArray(signals) ? signals : [],
      shape,
    });
  }

  // Signals-as-candidates: capture recurring pain points as reusable capability shapes.
  const signalList = Array.isArray(signals) ? signals : [];
  const signalCandidates = [
    // Defensive signals
    { signal: 'log_error', title: 'Repair recurring runtime errors' },
    { signal: 'protocol_drift', title: 'Prevent protocol drift and enforce auditable outputs' },
    { signal: 'windows_shell_incompatible', title: 'Avoid platform-specific shell assumptions (Windows compatibility)' },
    { signal: 'session_logs_missing', title: 'Harden session log detection and fallback behavior' },
    // Opportunity signals (innovation)
    { signal: 'user_feature_request', title: 'Implement user-requested feature' },
    { signal: 'user_improvement_suggestion', title: 'Apply user improvement suggestion' },
    { signal: 'perf_bottleneck', title: 'Resolve performance bottleneck' },
    { signal: 'capability_gap', title: 'Fill capability gap' },
    { signal: 'stable_success_plateau', title: 'Explore new strategies during stability plateau' },
    { signal: 'external_opportunity', title: 'Evaluate external A2A asset for local adoption' },
  ];

  for (const sc of signalCandidates) {
    if (!signalList.some(s => s === sc.signal || s.startsWith(sc.signal + ':'))) continue;
    const evidence = `Signal present: ${sc.signal}`;
    const shape = buildFiveQuestionsShape({ title: sc.title, signals, evidence });
    candidates.push({
      type: 'CapabilityCandidate',
      id: `cand_${stableHash(sc.signal)}`,
      title: sc.title,
      source: 'signals',
      created_at: new Date().toISOString(),
      signals: signalList,
      shape,
    });
  }

  // Dedup by id
  const seen = new Set();
  return candidates.filter(c => {
    if (!c || !c.id) return false;
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Capability-candidate provenance.
//
// The candidate pool (assets/gep/candidates.jsonl) is append-only: every cycle
// persists the candidates it derived and the NEXT cycle renders the last N of
// them back into the GEP prompt. The signal payload frozen into `shape.params`
// at creation time can therefore be days old.
//
// Cycle #0131 got it wrong: a candidate created 2026-12-12, whose frozen signals
// were ["external_task","log_error","errsig:..."], was rendered under the title
// "Repair recurring runtime errors" as if it were the current work item, even
// though the current cycle's signals were ["external_task","no_actionable_signals"]
// and that error signature had already been removed from the signal extractor.
//
// Rule: a candidate is LIVE for the current cycle only when EVERY signal it
// captured is still present in the current cycle's signal set. A candidate that
// carries at least one signal the current cycle does not have is HISTORICAL:
// it is still shown (title + evidence carry real information) but it is marked
// as historical and its stale signal list is no longer advertised as the
// current cycle's params.
//
// Back-compat: when the current signals are not supplied, the rendering stays
// byte-identical to the previous behaviour.
// ---------------------------------------------------------------------------

function candidateOwnSignals(candidate) {
  if (!candidate || !Array.isArray(candidate.signals)) return [];
  return candidate.signals.filter(s => typeof s === 'string' && s.length > 0);
}

function isLiveForSignals(candidate, currentSignals) {
  const own = candidateOwnSignals(candidate);
  if (!own.length) return true;
  const current = new Set(
    (Array.isArray(currentSignals) ? currentSignals : []).filter(s => typeof s === 'string' && s.length > 0)
  );
  // Every signal the candidate captured must still be present this cycle.
  // A shared generic signal (e.g. "external_task") alone does NOT make a
  // candidate live -- otherwise a stale error candidate keeps looking current
  // forever, which is exactly the signal echo this rule removes.
  return own.every(s => current.has(s));
}

function candidateDateLabel(candidate) {
  const created = candidate && candidate.created_at ? String(candidate.created_at) : '';
  const m = created.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  return created ? created.slice(0, 24) : 'unknown date';
}

function renderCandidatesPreview(candidates, maxChars = 1400, currentSignals = null) {
  const list = Array.isArray(candidates) ? candidates : [];
  const current = Array.isArray(currentSignals)
    ? currentSignals
    : (currentSignals && typeof currentSignals === 'object' && Array.isArray(currentSignals.signals)
        ? currentSignals.signals
        : null);
  const lines = [];
  for (const c of list) {
    const s = c && c.shape ? c.shape : {};
    const historical = current !== null && !isLiveForSignals(c, current);
    if (historical) {
      const dateLabel = candidateDateLabel(c);
      lines.push(`- ${c.id}: ${c.title} [HISTORICAL - captured ${dateLabel} - signals not present in this cycle]`);
      lines.push(`  - input: ${s.input || ''}`);
      lines.push(`  - output: ${s.output || ''}`);
      lines.push(`  - invariants: ${s.invariants || ''}`);
      lines.push(`  - params: (historical - signals captured ${dateLabel} - not present in this cycle)`);
      lines.push(`  - failure_points: ${s.failure_points || ''}`);
      if (s.evidence) lines.push(`  - evidence: ${s.evidence}`);
      continue;
    }
    lines.push(`- ${c.id}: ${c.title}`);
    lines.push(`  - input: ${s.input || ''}`);
    lines.push(`  - output: ${s.output || ''}`);
    lines.push(`  - invariants: ${s.invariants || ''}`);
    lines.push(`  - params: ${s.params || ''}`);
    lines.push(`  - failure_points: ${s.failure_points || ''}`);
    if (s.evidence) lines.push(`  - evidence: ${s.evidence}`);
  }
  return clip(lines.join('\n'), maxChars);
}

module.exports = {
  extractCapabilityCandidates,
  renderCandidatesPreview,
};

