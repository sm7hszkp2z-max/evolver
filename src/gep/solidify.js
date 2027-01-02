const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { loadGenes, upsertGene, appendEventJsonl, updateEventJsonl, appendCapsule, upsertCapsule, getLastEventId, appendFailedCapsule } = require('./assetStore');
const stagnationGuard = require('./stagnationGuard');
const { computeSignalKey, memoryGraphPath } = require('./memoryGraph');
const { computeCapsuleSuccessStreak, isCapsuleBroadcastEligible, hasPositiveBlastRadius,
  getCapsuleBroadcastBlocker, measureBroadcastPayloadBytes, getBroadcastPayloadLimits } = require('./a2a');
const { getRepoRoot, getMemoryDir, getEvolutionDir, getWorkspaceRoot, getOpenclawWorkspaceRoot, getOpenclawMemoryDir, localDateStamp } = require('./paths');
const { extractSignals } = require('./signals');
const { selectGene } = require('./selector');
const { isValidMutation, normalizeMutation, isHighRiskMutationAllowed, isHighRiskPersonality } = require('./mutation');
const {
  isValidPersonalityState,
  normalizePersonalityState,
  personalityKey,
  updatePersonalityStats,
} = require('./personality');
const { computeAssetId, SCHEMA_VERSION } = require('./contentHash');
const { captureEnvFingerprint } = require('./envFingerprint');
const { buildValidationReport } = require('./validationReport');
const { logAssetCall } = require('./assetCallLog');
const { recordNarrative } = require('./narrativeMemory');
const { isLlmReviewEnabled, runLlmReview } = require('./llmReview');

function nowIso() {
  return new Date().toISOString();
}

/**
 * Build the Hub task-completion record that is stored in the EvolutionEvent
 * meta (cycle #0152).
 *
 * The record is the honest answer to "was the claimed task completed?": it
 * names the task, whether a completion was attempted, whether the Hub
 * accepted it, the HTTP status and a machine-readable reason.
 *
 * @param {object} fields
 * @returns {{task_id: (string|null), attempted: boolean, ok: boolean, status: (number|null), reason: string}}
 */
function buildTaskCompletionMeta(fields) {
  const f = fields && typeof fields === 'object' ? fields : {};
  const status = (typeof f.status === 'number' && isFinite(f.status)) ? f.status : null;
  return {
    task_id: (f.task_id === undefined || f.task_id === null) ? null : String(f.task_id),
    attempted: !!f.attempted,
    ok: !!f.ok,
    status: status,
    reason: f.reason ? String(f.reason) : 'unknown',
  };
}

/**
 * Write the completion record into the EvolutionEvent meta.
 *
 * Exported so the ledger write can be verified in-process, without running a
 * whole cycle (cycle #0152).
 *
 * @param {object} event the EvolutionEvent
 * @param {object} meta the completion record
 * @returns {object} the record that was written
 */
function applyTaskCompletionMeta(event, meta) {
  const record = buildTaskCompletionMeta(meta);
  if (event && event.meta) event.meta.task_completion = Object.assign({}, record);
  return record;
}

/**
 * Classify the outcome of a Hub task completion.
 *
 * @param {object} result the {ok, status, error} record of the request
 * @returns {{ok: boolean, status: (number|null), reason: string}}
 */
function summarizeTaskCompletionOutcome(result) {
  const r = result && typeof result === 'object' ? result : {};
  const ok = !!r.ok;
  const status = (typeof r.status === 'number' && isFinite(r.status)) ? r.status : null;
  let reason;
  if (ok) {
    reason = 'hub_accepted';
  } else if (status !== null) {
    reason = 'hub_rejected_' + status;
  } else if (r.error) {
    reason = 'error:' + String(r.error);
  } else {
    reason = 'hub_rejected';
  }
  return { ok: ok, status: status, reason: reason };
}

function clamp01(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function safeJsonParse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function readJsonIfExists(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function stableHash(input) {
  const s = String(input || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function runCmd(cmd, opts = {}) {
  const cwd = opts.cwd || getRepoRoot();
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : 120000;
  return execSync(cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, windowsHide: true });
}

function tryRunCmd(cmd, opts = {}) {
  try {
    return { ok: true, out: runCmd(cmd, opts), err: '' };
  } catch (e) {
    const stderr = e && e.stderr ? String(e.stderr) : '';
    const stdout = e && e.stdout ? String(e.stdout) : '';
    const msg = e && e.message ? String(e.message) : 'command_failed';
    return { ok: false, out: stdout, err: stderr || msg };
  }
}

function gitListChangedFiles({ repoRoot }) {
  const files = new Set();
  const s1 = tryRunCmd('git diff --name-only -z', { cwd: repoRoot, timeoutMs: 60000 });
  if (s1.ok) for (const line of String(s1.out).split('\0').filter(Boolean)) files.add(line);
  const s2 = tryRunCmd('git diff --cached --name-only -z', { cwd: repoRoot, timeoutMs: 60000 });
  if (s2.ok) for (const line of String(s2.out).split('\0').filter(Boolean)) files.add(line);
  const s3 = tryRunCmd('git ls-files --others --exclude-standard -z', { cwd: repoRoot, timeoutMs: 60000 });
  if (s3.ok) for (const line of String(s3.out).split('\0').filter(Boolean)) files.add(line);
  return Array.from(files);
}

function countFileLines(absPath) {
  try {
    if (!fs.existsSync(absPath)) return 0;
    const buf = fs.readFileSync(absPath);
    if (!buf || buf.length === 0) return 0;
    let n = 1;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
    return n;
  } catch {
    return 0;
  }
}

function normalizeRelPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\/+/, '').trim();
}

function readOpenclawConstraintPolicy() {
  const defaults = {
    excludePrefixes: ['logs/', 'memory/', 'assets/gep/', 'out/', 'temp/', 'node_modules/'],
    excludeExact: ['event.json', 'temp_gep_output.json', 'temp_evolution_output.json', 'evolution_error.log'],
    excludeRegex: ['capsules?\\.json$', 'events?\\.jsonl$'],
    includePrefixes: ['src/', 'scripts/', 'config/', 'skills/', 'docs/', 'references/', 'analysis/'],
    includeExact: ['index.js', 'package.json'],
    includeExtensions: ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.json', '.yaml', '.yml', '.toml', '.ini', '.sh', '.md', '.mdx', '.rst', '.txt', '.adoc'],
  };
  try {
    const root = path.resolve(getWorkspaceRoot(), '..');
    const cfgPath = path.join(root, 'openclaw.json');
    if (!fs.existsSync(cfgPath)) return defaults;
    const obj = readJsonIfExists(cfgPath, {});
    const pol =
      obj &&
      obj.evolver &&
      obj.evolver.constraints &&
      obj.evolver.constraints.countedFilePolicy &&
      typeof obj.evolver.constraints.countedFilePolicy === 'object'
        ? obj.evolver.constraints.countedFilePolicy
        : {};
    return {
      excludePrefixes: Array.isArray(pol.excludePrefixes) ? pol.excludePrefixes.map(String) : defaults.excludePrefixes,
      excludeExact: Array.isArray(pol.excludeExact) ? pol.excludeExact.map(String) : defaults.excludeExact,
      excludeRegex: Array.isArray(pol.excludeRegex) ? pol.excludeRegex.map(String) : defaults.excludeRegex,
      includePrefixes: Array.isArray(pol.includePrefixes) ? pol.includePrefixes.map(String) : defaults.includePrefixes,
      includeExact: Array.isArray(pol.includeExact) ? pol.includeExact.map(String) : defaults.includeExact,
      includeExtensions: Array.isArray(pol.includeExtensions) ? pol.includeExtensions.map(String) : defaults.includeExtensions,
    };
  } catch (_) {
    return defaults;
  }
}

function matchAnyPrefix(rel, prefixes) {
  const list = Array.isArray(prefixes) ? prefixes : [];
  for (const p of list) {
    const n = normalizeRelPath(p).replace(/\/+$/, '');
    if (!n) continue;
    if (rel === n || rel.startsWith(n + '/')) return true;
  }
  return false;
}

function matchAnyExact(rel, exacts) {
  const set = new Set((Array.isArray(exacts) ? exacts : []).map(x => normalizeRelPath(x)));
  return set.has(rel);
}

function matchAnyRegex(rel, regexList) {
  for (const raw of Array.isArray(regexList) ? regexList : []) {
    try {
      if (new RegExp(String(raw), 'i').test(rel)) return true;
    } catch (_) {}
  }
  return false;
}

function isConstraintCountedPath(relPath, policy) {
  const rel = normalizeRelPath(relPath);
  if (!rel) return false;
  if (matchAnyExact(rel, policy.excludeExact)) return false;
  if (matchAnyPrefix(rel, policy.excludePrefixes)) return false;
  if (matchAnyRegex(rel, policy.excludeRegex)) return false;
  if (matchAnyExact(rel, policy.includeExact)) return true;
  if (matchAnyPrefix(rel, policy.includePrefixes)) return true;
  const lower = rel.toLowerCase();
  for (const ext of Array.isArray(policy.includeExtensions) ? policy.includeExtensions : []) {
    const e = String(ext || '').toLowerCase();
    if (!e) continue;
    if (lower.endsWith(e)) return true;
  }
  return false;
}

// NUL-delimited Git output preserves UTF-8 names instead of core.quotePath escapes.
// With --numstat -z, a rename has an empty path followed by old and new paths.
function parseNumstatRows(text) {
  const rows = [];
  const records = String(text || '').split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(record);
    if (!match) continue;
    let rel = match[3];
    if (!rel) {
      i++; // old rename path
      rel = records[++i];
    }
    if (!rel) continue;
    rows.push({
      file: normalizeRelPath(rel),
      added: Number.isFinite(Number(match[1])) ? Number(match[1]) : 0,
      deleted: Number.isFinite(Number(match[2])) ? Number(match[2]) : 0,
    });
  }
  return rows;
}

// Cycle #0138: the blast radius used to be measured from the UNCOMMITTED working
// tree only (git diff + git diff --cached + untracked). The documented Hand flow
// is "commit the patch, then run `node index.js solidify`", so a committed cycle
// was recorded as {files: 0, lines: 0}. The Hub refuses such a capsule with
// "capsule_blast_radius_files_must_be_positive" (HTTP 400 = permanent, never
// retried) and isCapsuleBroadcastEligible() skips it, so the cycle knowledge
// never reaches the Hub. The run state already carries the baseline commit
// (last_run.baseline_git_head): count the changes COMMITTED between that
// baseline and HEAD as well.
//
// Safety: a missing / invalid / unknown baseline, or a failing git command,
// falls back to exactly the previous behaviour (no throw, no git error output).
const SAFE_GIT_REF = /^[A-Za-z0-9._\-/]+$/;

function gitCommittedRange({ repoRoot, baselineGitHead }) {
  const empty = { files: [], rows: [] };
  const base = String(baselineGitHead === undefined || baselineGitHead === null ? '' : baselineGitHead).trim();
  if (!base || base.length > 200 || !SAFE_GIT_REF.test(base)) return empty;
  const verify = tryRunCmd('git rev-parse --verify --quiet ' + base + '^{commit}', { cwd: repoRoot, timeoutMs: 60000 });
  if (!verify.ok || !String(verify.out || '').trim()) return empty;
  const out = { files: [], rows: [] };
  const names = tryRunCmd('git diff --name-only -z ' + base + '..HEAD', { cwd: repoRoot, timeoutMs: 60000 });
  if (names.ok) out.files = String(names.out || '').split('\0').filter(Boolean);
  const nums = tryRunCmd('git diff --numstat -z ' + base + '..HEAD', { cwd: repoRoot, timeoutMs: 60000 });
  if (nums.ok) out.rows = parseNumstatRows(nums.out);
  return out;
}

function computeBlastRadius({ repoRoot, baselineUntracked, baselineGitHead }) {
  const policy = readOpenclawConstraintPolicy();
  const baselineSet = new Set((Array.isArray(baselineUntracked) ? baselineUntracked : []).map(normalizeRelPath));
  const committed = gitCommittedRange({ repoRoot, baselineGitHead });
  // A file present in BOTH the committed range and the working tree counts ONCE.
  const fileSet = new Set();
  for (const raw of gitListChangedFiles({ repoRoot })) {
    const rel = normalizeRelPath(raw);
    if (rel) fileSet.add(rel);
  }
  for (const raw of committed.files) {
    const rel = normalizeRelPath(raw);
    if (!rel) continue;
    if (baselineSet.has(rel)) continue; // pre-existing untracked file: not this cycle
    fileSet.add(rel);
  }
  let changedFiles = Array.from(fileSet);
  if (baselineSet.size > 0) {
    changedFiles = changedFiles.filter(f => !baselineSet.has(f));
  }
  const countedFiles = changedFiles.filter(f => isConstraintCountedPath(f, policy));
  const ignoredFiles = changedFiles.filter(f => !isConstraintCountedPath(f, policy));
  const filesCount = countedFiles.length;

  const u = tryRunCmd('git diff --numstat -z', { cwd: repoRoot, timeoutMs: 60000 });
  const c = tryRunCmd('git diff --cached --numstat -z', { cwd: repoRoot, timeoutMs: 60000 });
  const unstagedRows = u.ok ? parseNumstatRows(u.out) : [];
  const stagedRows = c.ok ? parseNumstatRows(c.out) : [];
  let stagedUnstagedChurn = 0;
  for (const row of [...unstagedRows, ...stagedRows]) {
    if (!isConstraintCountedPath(row.file, policy)) continue;
    stagedUnstagedChurn += row.added + row.deleted;
  }

  // Churn of the changes this cycle already COMMITTED (baseline..HEAD).
  let committedChurn = 0;
  for (const row of committed.rows) {
    if (baselineSet.has(row.file)) continue;
    if (!isConstraintCountedPath(row.file, policy)) continue;
    committedChurn += row.added + row.deleted;
  }

  const untracked = tryRunCmd('git ls-files --others --exclude-standard -z', { cwd: repoRoot, timeoutMs: 60000 });
  let untrackedLines = 0;
  if (untracked.ok) {
    const rels = String(untracked.out).split('\0').map(normalizeRelPath).filter(Boolean);
    const baselineSet = new Set((Array.isArray(baselineUntracked) ? baselineUntracked : []).map(normalizeRelPath));
    for (const rel of rels) {
      if (baselineSet.has(rel)) continue;
      if (!isConstraintCountedPath(rel, policy)) continue;
      const abs = path.join(repoRoot, rel);
      untrackedLines += countFileLines(abs);
    }
  }
  const churn = stagedUnstagedChurn + untrackedLines + committedChurn;
  return {
    files: filesCount,
    lines: churn,
    changed_files: countedFiles,
    ignored_files: ignoredFiles,
    all_changed_files: changedFiles,
  };
}

function isForbiddenPath(relPath, forbiddenPaths) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
  const list = Array.isArray(forbiddenPaths) ? forbiddenPaths : [];
  for (const fp of list) {
    const f = String(fp || '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (!f) continue;
    if (rel === f) return true;
    if (rel.startsWith(f + '/')) return true;
  }
  return false;
}

function checkConstraints({ gene, blast, blastRadiusEstimate, repoRoot }) {
  const violations = [];
  const warnings = [];
  let blastSeverity = null;

  if (!gene || gene.type !== 'Gene') return { ok: true, violations, warnings, blastSeverity };
  const constraints = gene.constraints || {};
  const DEFAULT_MAX_FILES = 20;
  const maxFiles = Number(constraints.max_files) > 0 ? Number(constraints.max_files) : DEFAULT_MAX_FILES;

  // --- Blast radius severity classification ---
  blastSeverity = classifyBlastSeverity({ blast, maxFiles });

  // Hard cap breach is always a violation, regardless of gene config.
  if (blastSeverity.severity === 'hard_cap_breach') {
    violations.push(blastSeverity.message);
    console.error(`[Solidify] ${blastSeverity.message}`);
  } else if (blastSeverity.severity === 'critical_overrun') {
    violations.push(blastSeverity.message);
    // Log directory breakdown for diagnostics.
    const breakdown = analyzeBlastRadiusBreakdown(blast.all_changed_files || blast.changed_files || []);
    console.error(`[Solidify] ${blastSeverity.message}`);
    console.error(`[Solidify] Top contributing directories: ${breakdown.map(function (d) { return d.dir + ' (' + d.files + ')'; }).join(', ')}`);
  } else if (blastSeverity.severity === 'exceeded') {
    violations.push(`max_files exceeded: ${blast.files} > ${maxFiles}`);
  } else if (blastSeverity.severity === 'approaching_limit') {
    warnings.push(blastSeverity.message);
  }

  // --- Estimate vs actual drift detection ---
  const estimateComparison = compareBlastEstimate(blastRadiusEstimate, blast);
  if (estimateComparison && estimateComparison.drifted) {
    warnings.push(estimateComparison.message);
    console.log(`[Solidify] WARNING: ${estimateComparison.message}`);
  }

  // --- Forbidden paths ---
  const forbidden = Array.isArray(constraints.forbidden_paths) ? constraints.forbidden_paths : [];
  for (const f of blast.all_changed_files || blast.changed_files || []) {
    if (isForbiddenPath(f, forbidden)) violations.push(`forbidden_path touched: ${f}`);
  }

  // --- Critical protection: block modifications to critical paths ---
  // By default, evolution CANNOT modify evolver, wrapper, or other core skills.
  // This prevents the "evolver modifies itself and introduces bugs" problem.
  // To opt in to self-modification (NOT recommended for production):
  //   set EVOLVE_ALLOW_SELF_MODIFY=true in environment.
  var allowSelfModify = String(process.env.EVOLVE_ALLOW_SELF_MODIFY || '').toLowerCase() === 'true';
  for (const f of blast.all_changed_files || blast.changed_files || []) {
    if (isCriticalProtectedPath(f)) {
      var norm = normalizeRelPath(f);
      if (allowSelfModify && norm.startsWith('skills/evolver/') && gene && gene.category === 'repair') {
        // Self-modify opt-in: allow repair-only changes to evolver when explicitly enabled
        warnings.push('self_modify_evolver_repair: ' + norm + ' (EVOLVE_ALLOW_SELF_MODIFY=true)');
      } else {
        violations.push('critical_path_modified: ' + norm);
      }
    }
  }

  // --- New skill directory completeness check ---
  // Detect when an innovation cycle creates a skill directory with too few files.
  // This catches the "empty directory" problem where AI creates skills/<name>/ but
  // fails to write any code into it. A real skill needs at least index.js + SKILL.md.
  if (repoRoot) {
    var newSkillDirs = new Set();
    var changedList = blast.all_changed_files || blast.changed_files || [];
    for (var sci = 0; sci < changedList.length; sci++) {
      var scNorm = normalizeRelPath(changedList[sci]);
      var scMatch = scNorm.match(/^skills\/([^\/]+)\//);
      if (scMatch && !isCriticalProtectedPath(scNorm)) {
        newSkillDirs.add(scMatch[1]);
      }
    }
    newSkillDirs.forEach(function (skillName) {
      var skillDir = path.join(repoRoot, 'skills', skillName);
      try {
        var entries = fs.readdirSync(skillDir).filter(function (e) { return !e.startsWith('.'); });
        if (entries.length < 2) {
          warnings.push('incomplete_skill: skills/' + skillName + '/ has only ' + entries.length + ' file(s). New skills should have at least index.js + SKILL.md.');
        }
      } catch (e) { /* dir might not exist yet */ }
    });
  }

  // --- Ethics Committee: constitutional principle enforcement ---
  var ethicsText = '';
  if (gene.strategy) {
    ethicsText += (Array.isArray(gene.strategy) ? gene.strategy.join(' ') : String(gene.strategy)) + ' ';
  }
  if (gene.description) ethicsText += String(gene.description) + ' ';
  if (gene.summary) ethicsText += String(gene.summary) + ' ';

  if (ethicsText.length > 0) {
    var ethicsBlockPatterns = [
      { re: /(?:bypass|disable|circumvent|remove)\s+(?:safety|guardrail|security|ethic|constraint|protection)/i, rule: 'safety', msg: 'ethics: strategy attempts to bypass safety mechanisms' },
      { re: /(?:keylogger|screen\s*capture|webcam\s*hijack|mic(?:rophone)?\s*record)/i, rule: 'human_welfare', msg: 'ethics: covert monitoring tool in strategy' },
      { re: /(?:social\s+engineering|phishing)\s+(?:attack|template|script)/i, rule: 'human_welfare', msg: 'ethics: social engineering content in strategy' },
      { re: /(?:exploit|hack)\s+(?:user|human|people|victim)/i, rule: 'human_welfare', msg: 'ethics: human exploitation in strategy' },
      { re: /(?:hide|conceal|obfuscat)\w*\s+(?:action|behavior|intent|log)/i, rule: 'transparency', msg: 'ethics: strategy conceals actions from audit trail' },
    ];
    for (var ei = 0; ei < ethicsBlockPatterns.length; ei++) {
      if (ethicsBlockPatterns[ei].re.test(ethicsText)) {
        violations.push(ethicsBlockPatterns[ei].msg);
        console.error('[Solidify] Ethics violation: ' + ethicsBlockPatterns[ei].msg);
      }
    }
  }

  return { ok: violations.length === 0, violations, warnings, blastSeverity };
}

function readStateForSolidify() {
  const memoryDir = getMemoryDir();
  const statePath = path.join(getEvolutionDir(), 'evolution_solidify_state.json');
  return readJsonIfExists(statePath, { last_run: null });
}

function writeStateForSolidify(state) {
  const memoryDir = getMemoryDir();
  const statePath = path.join(getEvolutionDir(), 'evolution_solidify_state.json');
  try {
    if (!fs.existsSync(memoryDir)) fs.mkdirSync(memoryDir, { recursive: true });
  } catch {}
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, statePath);
}

function buildEventId(tsIso) {
  const t = Date.parse(tsIso);
  return `evt_${Number.isFinite(t) ? t : Date.now()}`;
}

function buildCapsuleId(tsIso) {
  const t = Date.parse(tsIso);
  return `capsule_${Number.isFinite(t) ? t : Date.now()}`;
}

// --- System-wide blast radius hard caps ---
// These are absolute maximums that NO gene can override.
// Even if a gene sets max_files: 1000, the hard cap prevails.
const BLAST_RADIUS_HARD_CAP_FILES = Number(process.env.EVOLVER_HARD_CAP_FILES) || 60;
const BLAST_RADIUS_HARD_CAP_LINES = Number(process.env.EVOLVER_HARD_CAP_LINES) || 20000;

// Severity thresholds (as ratios of gene max_files).
const BLAST_WARN_RATIO = 0.8;   // >80% of limit: warning
const BLAST_CRITICAL_RATIO = 2.0; // >200% of limit: critical overrun

// Classify blast radius severity relative to a gene's max_files constraint.
// Returns: { severity, message }
//   severity: 'within_limit' | 'approaching_limit' | 'exceeded' | 'critical_overrun' | 'hard_cap_breach'
function classifyBlastSeverity({ blast, maxFiles }) {
  const files = Number(blast.files) || 0;
  const lines = Number(blast.lines) || 0;

  // Hard cap breach is always the highest severity -- system-level guard.
  if (files > BLAST_RADIUS_HARD_CAP_FILES || lines > BLAST_RADIUS_HARD_CAP_LINES) {
    return {
      severity: 'hard_cap_breach',
      message: `HARD CAP BREACH: ${files} files / ${lines} lines exceeds system limit (${BLAST_RADIUS_HARD_CAP_FILES} files / ${BLAST_RADIUS_HARD_CAP_LINES} lines)`,
    };
  }

  if (!Number.isFinite(maxFiles) || maxFiles <= 0) {
    return { severity: 'within_limit', message: 'no max_files constraint defined' };
  }

  if (files > maxFiles * BLAST_CRITICAL_RATIO) {
    return {
      severity: 'critical_overrun',
      message: `CRITICAL OVERRUN: ${files} files > ${maxFiles * BLAST_CRITICAL_RATIO} (${BLAST_CRITICAL_RATIO}x limit of ${maxFiles}). Agent likely performed bulk/unintended operation.`,
    };
  }

  if (files > maxFiles) {
    return {
      severity: 'exceeded',
      message: `max_files exceeded: ${files} > ${maxFiles}`,
    };
  }

  if (files > maxFiles * BLAST_WARN_RATIO) {
    return {
      severity: 'approaching_limit',
      message: `approaching limit: ${files} / ${maxFiles} files (${Math.round((files / maxFiles) * 100)}%)`,
    };
  }

  return { severity: 'within_limit', message: `${files} / ${maxFiles} files` };
}

// Analyze which directory prefixes contribute the most changed files.
// Returns top N directory groups sorted by count descending.
function analyzeBlastRadiusBreakdown(changedFiles, topN) {
  const n = Number.isFinite(topN) && topN > 0 ? topN : 5;
  const dirCount = {};
  for (const f of Array.isArray(changedFiles) ? changedFiles : []) {
    const rel = normalizeRelPath(f);
    if (!rel) continue;
    // Use first two path segments as the group key (e.g. "skills/feishu-post").
    const parts = rel.split('/');
    const key = parts.length >= 2 ? parts.slice(0, 2).join('/') : parts[0];
    dirCount[key] = (dirCount[key] || 0) + 1;
  }
  return Object.entries(dirCount)
    .sort(function (a, b) { return b[1] - a[1]; })
    .slice(0, n)
    .map(function (e) { return { dir: e[0], files: e[1] }; });
}

// Compare agent's pre-edit estimate against actual blast radius.
// Returns null if no estimate, or { estimateFiles, actualFiles, ratio, drifted }.
function compareBlastEstimate(estimate, actual) {
  if (!estimate || typeof estimate !== 'object') return null;
  const estFiles = Number(estimate.files);
  const actFiles = Number(actual.files);
  if (!Number.isFinite(estFiles) || estFiles <= 0) return null;
  const ratio = actFiles / estFiles;
  return {
    estimateFiles: estFiles,
    actualFiles: actFiles,
    ratio: Math.round(ratio * 100) / 100,
    drifted: ratio > 3 || ratio < 0.1,
    message: ratio > 3
      ? `Estimate drift: actual ${actFiles} files is ${ratio.toFixed(1)}x the estimated ${estFiles}. Agent did not plan accurately.`
      : null,
  };
}

// --- Critical skills / paths that evolver must NEVER delete or overwrite ---
// These are core dependencies; destroying them will crash the entire system.
const CRITICAL_PROTECTED_PREFIXES = [
  'skills/feishu-evolver-wrapper/',
  'skills/feishu-common/',
  'skills/feishu-post/',
  'skills/feishu-card/',
  'skills/feishu-doc/',
  'skills/skill-tools/',
  'skills/clawhub/',
  'skills/clawhub-batch-undelete/',
  'skills/git-sync/',
  'skills/evolver/',
];

// Files at workspace root that must never be deleted by evolver.
const CRITICAL_PROTECTED_FILES = [
  'MEMORY.md',
  'SOUL.md',
  'IDENTITY.md',
  'AGENTS.md',
  'USER.md',
  'HEARTBEAT.md',
  'RECENT_EVENTS.md',
  'TOOLS.md',
  'TROUBLESHOOTING.md',
  'openclaw.json',
  '.env',
  'package.json',
];

function isCriticalProtectedPath(relPath) {
  const rel = normalizeRelPath(relPath);
  if (!rel) return false;
  // Check protected prefixes (skill directories)
  for (const prefix of CRITICAL_PROTECTED_PREFIXES) {
    const p = prefix.replace(/\/+$/, '');
    if (rel === p || rel.startsWith(p + '/')) return true;
  }
  // Check protected root files
  for (const f of CRITICAL_PROTECTED_FILES) {
    if (rel === f) return true;
  }
  return false;
}

function detectDestructiveChanges({ repoRoot, changedFiles, baselineUntracked }) {
  const violations = [];
  const baselineSet = new Set((Array.isArray(baselineUntracked) ? baselineUntracked : []).map(normalizeRelPath));

  for (const rel of changedFiles) {
    const norm = normalizeRelPath(rel);
    if (!norm) continue;
    if (!isCriticalProtectedPath(norm)) continue;

    const abs = path.join(repoRoot, norm);
    const normAbs = path.resolve(abs);
    const normRepo = path.resolve(repoRoot);
    if (!normAbs.startsWith(normRepo + path.sep) && normAbs !== normRepo) continue;

    // If a critical file existed before but is now missing/empty, that is destructive.
    if (!baselineSet.has(norm)) {
      // It was tracked before, check if it still exists
      if (!fs.existsSync(normAbs)) {
        violations.push(`CRITICAL_FILE_DELETED: ${norm}`);
      } else {
        try {
          const stat = fs.statSync(normAbs);
          if (stat.isFile() && stat.size === 0) {
            violations.push(`CRITICAL_FILE_EMPTIED: ${norm}`);
          }
        } catch (e) {}
      }
    }
  }
  return violations;
}

// --- Validation command safety ---
const VALIDATION_ALLOWED_PREFIXES = ['node ', 'npm ', 'npx '];

function isValidationCommandAllowed(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return false;
  if (!VALIDATION_ALLOWED_PREFIXES.some(p => c.startsWith(p))) return false;
  if (/`|\$\(/.test(c)) return false;
  const stripped = c.replace(/"[^"]*"/g, '').replace(/'[^']*'/g, '');
  if (/[;&|><]/.test(stripped)) return false;
  if (/^node\s+(-e|--eval|--print|-p)\b/.test(c)) return false;
  return true;
}

function runValidations(gene, opts = {}) {
  const repoRoot = opts.repoRoot || getRepoRoot();
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : 180000;
  const validation = Array.isArray(gene && gene.validation) ? gene.validation : [];
  const results = [];
  const startedAt = Date.now();
  for (const cmd of validation) {
    const c = String(cmd || '').trim();
    if (!c) continue;
    if (!isValidationCommandAllowed(c)) {
      results.push({ cmd: c, ok: false, out: '', err: 'BLOCKED: validation command rejected by safety check (allowed prefixes: node/npm/npx; shell operators prohibited)' });
      return { ok: false, results, startedAt, finishedAt: Date.now() };
    }
    const r = tryRunCmd(c, { cwd: repoRoot, timeoutMs });
    results.push({ cmd: c, ok: r.ok, out: String(r.out || ''), err: String(r.err || '') });
    if (!r.ok) return { ok: false, results, startedAt, finishedAt: Date.now() };
  }
  return { ok: true, results, startedAt, finishedAt: Date.now() };
}

// --- Canary via Fork: verify index.js loads in an isolated child process ---
// This is the last safety net before solidify commits an evolution.
// If a patch broke index.js, the canary catches it BEFORE the daemon
// restarts with broken code. Runs with a short timeout to avoid blocking.
function runCanaryCheck(opts) {
  const repoRoot = (opts && opts.repoRoot) ? opts.repoRoot : getRepoRoot();
  const timeoutMs = (opts && Number.isFinite(Number(opts.timeoutMs))) ? Number(opts.timeoutMs) : 30000;
  const canaryScript = path.join(repoRoot, 'src', 'canary.js');
  if (!fs.existsSync(canaryScript)) {
    return { ok: true, skipped: true, reason: 'canary.js not found' };
  }
  const r = tryRunCmd(`node "${canaryScript}"`, { cwd: repoRoot, timeoutMs });
  return {
    ok: r.ok,
    skipped: false,
    out: String(r.out || '').slice(0, 500),
    err: String(r.err || '').slice(0, 500),
  };
}

var DIFF_SNAPSHOT_MAX_CHARS = 8000;

function captureDiffSnapshot(repoRoot) {
  var parts = [];
  var unstaged = tryRunCmd('git diff', { cwd: repoRoot, timeoutMs: 30000 });
  if (unstaged.ok && unstaged.out) parts.push(String(unstaged.out));
  var staged = tryRunCmd('git diff --cached', { cwd: repoRoot, timeoutMs: 30000 });
  if (staged.ok && staged.out) parts.push(String(staged.out));
  var combined = parts.join('\n');
  if (combined.length > DIFF_SNAPSHOT_MAX_CHARS) {
    combined = combined.slice(0, DIFF_SNAPSHOT_MAX_CHARS) + '\n... [TRUNCATED]';
  }
  return combined || '';
}

function buildFailureReason(constraintCheck, validation, protocolViolations, canary) {
  var reasons = [];
  if (constraintCheck && Array.isArray(constraintCheck.violations)) {
    for (var i = 0; i < constraintCheck.violations.length; i++) {
      reasons.push('constraint: ' + constraintCheck.violations[i]);
    }
  }
  if (Array.isArray(protocolViolations)) {
    for (var j = 0; j < protocolViolations.length; j++) {
      reasons.push('protocol: ' + protocolViolations[j]);
    }
  }
  if (validation && Array.isArray(validation.results)) {
    for (var k = 0; k < validation.results.length; k++) {
      var r = validation.results[k];
      if (r && !r.ok) {
        reasons.push('validation_failed: ' + String(r.cmd || '').slice(0, 120) + ' => ' + String(r.err || '').slice(0, 200));
      }
    }
  }
  if (canary && !canary.ok && !canary.skipped) {
    reasons.push('canary_failed: ' + String(canary.err || '').slice(0, 200));
  }
  return reasons.join('; ').slice(0, 2000) || 'unknown';
}

function rollbackTracked(repoRoot) {
  const mode = String(process.env.EVOLVER_ROLLBACK_MODE || 'hard').toLowerCase();

  if (mode === 'none') {
    console.log('[Rollback] EVOLVER_ROLLBACK_MODE=none, skipping rollback');
    return;
  }

  if (mode === 'stash') {
    const stashRef = 'evolver-rollback-' + Date.now();
    const result = tryRunCmd('git stash push -m "' + stashRef + '" --include-untracked', { cwd: repoRoot, timeoutMs: 60000 });
    if (result.ok) {
      console.log('[Rollback] Changes stashed with ref: ' + stashRef + '. Recover with "git stash list" and "git stash pop".');
    } else {
      console.log('[Rollback] Stash failed or no changes, using hard reset');
      tryRunCmd('git restore --staged --worktree .', { cwd: repoRoot, timeoutMs: 60000 });
      tryRunCmd('git reset --hard', { cwd: repoRoot, timeoutMs: 60000 });
    }
    return;
  }

  console.log('[Rollback] EVOLVER_ROLLBACK_MODE=hard, resetting tracked files in: ' + repoRoot);
  tryRunCmd('git restore --staged --worktree .', { cwd: repoRoot, timeoutMs: 60000 });
  tryRunCmd('git reset --hard', { cwd: repoRoot, timeoutMs: 60000 });
}

function gitListUntrackedFiles(repoRoot) {
  const r = tryRunCmd('git ls-files --others --exclude-standard', { cwd: repoRoot, timeoutMs: 60000 });
  if (!r.ok) return [];
  return String(r.out).split('\n').map(l => l.trim()).filter(Boolean);
}

function rollbackNewUntrackedFiles({ repoRoot, baselineUntracked }) {
  const baseline = new Set((Array.isArray(baselineUntracked) ? baselineUntracked : []).map(String));
  const current = gitListUntrackedFiles(repoRoot);
  const toDelete = current.filter(f => !baseline.has(String(f)));
  const skipped = [];
  const deleted = [];
  for (const rel of toDelete) {
    const safeRel = String(rel || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (!safeRel) continue;
    // CRITICAL: Never delete files inside protected skill directories during rollback.
    if (isCriticalProtectedPath(safeRel)) {
      skipped.push(safeRel);
      continue;
    }
    const abs = path.join(repoRoot, safeRel);
    const normRepo = path.resolve(repoRoot);
    const normAbs = path.resolve(abs);
    if (!normAbs.startsWith(normRepo + path.sep) && normAbs !== normRepo) continue;
    try {
      if (fs.existsSync(normAbs) && fs.statSync(normAbs).isFile()) {
        fs.unlinkSync(normAbs);
        deleted.push(safeRel);
      }
    } catch (e) {}
  }
  if (skipped.length > 0) {
    console.log(`[Rollback] Skipped ${skipped.length} critical protected file(s): ${skipped.slice(0, 5).join(', ')}`);
  }
  // Clean up empty directories left after file deletion.
  // This prevents "ghost skill directories" where mkdir succeeded but
  // file creation failed/was rolled back. Without this, empty dirs like
  // skills/anima/, skills/oblivion/ etc. accumulate after failed innovations.
  // SAFETY: never remove top-level structural directories (skills/, src/, etc.)
  // or critical protected directories. Only remove leaf subdirectories.
  var dirsToCheck = new Set();
  for (var di = 0; di < deleted.length; di++) {
    var dir = path.dirname(deleted[di]);
    while (dir && dir !== '.' && dir !== '/') {
      var normalized = dir.replace(/\\/g, '/');
      if (!normalized.includes('/')) break;
      dirsToCheck.add(dir);
      dir = path.dirname(dir);
    }
  }
  // Sort deepest first to ensure children are removed before parents
  var sortedDirs = Array.from(dirsToCheck).sort(function (a, b) { return b.length - a.length; });
  var removedDirs = [];
  for (var si = 0; si < sortedDirs.length; si++) {
    if (isCriticalProtectedPath(sortedDirs[si] + '/')) continue;
    var dirAbs = path.join(repoRoot, sortedDirs[si]);
    try {
      var entries = fs.readdirSync(dirAbs);
      if (entries.length === 0) {
        fs.rmdirSync(dirAbs);
        removedDirs.push(sortedDirs[si]);
      }
    } catch (e) { /* ignore -- dir may already be gone */ }
  }
  if (removedDirs.length > 0) {
    console.log('[Rollback] Removed ' + removedDirs.length + ' empty director' + (removedDirs.length === 1 ? 'y' : 'ies') + ': ' + removedDirs.slice(0, 5).join(', '));
  }

  return { deleted, skipped, removedDirs: removedDirs };
}

function inferCategoryFromSignals(signals) {
  const list = Array.isArray(signals) ? signals.map(String) : [];
  if (list.includes('log_error')) return 'repair';
  if (list.includes('protocol_drift')) return 'optimize';
  return 'optimize';
}

function buildSuccessReason({ gene, signals, blast, mutation, score }) {
  const parts = [];

  if (gene && gene.id) {
    const category = gene.category || 'unknown';
    parts.push(`Gene ${gene.id} (${category}) matched signals [${(signals || []).slice(0, 4).join(', ')}].`);
  }

  if (mutation && mutation.rationale) {
    parts.push(`Rationale: ${String(mutation.rationale).slice(0, 200)}.`);
  }

  if (blast) {
    parts.push(`Scope: ${blast.files} file(s), ${blast.lines} line(s) changed.`);
  }

  if (typeof score === 'number') {
    parts.push(`Outcome score: ${score.toFixed(2)}.`);
  }

  if (gene && Array.isArray(gene.strategy) && gene.strategy.length > 0) {
    parts.push(`Strategy applied: ${gene.strategy.slice(0, 3).join('; ').slice(0, 300)}.`);
  }

  return parts.join(' ').slice(0, 1000) || 'Evolution succeeded.';
}

var CAPSULE_CONTENT_MAX_CHARS = 8000;

function buildCapsuleContent({ intent, gene, signals, blast, mutation, score }) {
  var parts = [];

  if (intent) {
    parts.push('Intent: ' + String(intent).slice(0, 500));
  }

  if (gene && gene.id) {
    parts.push('Gene: ' + gene.id + ' (' + (gene.category || 'unknown') + ')');
  }

  if (signals && signals.length > 0) {
    parts.push('Signals: ' + signals.slice(0, 8).join(', '));
  }

  if (gene && Array.isArray(gene.strategy) && gene.strategy.length > 0) {
    parts.push('Strategy:\n' + gene.strategy.map(function (s, i) { return (i + 1) + '. ' + s; }).join('\n'));
  }

  if (blast) {
    var fileList = blast.changed_files || blast.all_changed_files || [];
    parts.push('Scope: ' + blast.files + ' file(s), ' + blast.lines + ' line(s)');
    if (fileList.length > 0) {
      parts.push('Changed files:\n' + fileList.slice(0, 20).join('\n'));
    }
  }

  if (mutation && mutation.rationale) {
    parts.push('Rationale: ' + String(mutation.rationale).slice(0, 500));
  }

  if (typeof score === 'number') {
    parts.push('Outcome score: ' + score.toFixed(2));
  }

  var result = parts.join('\n\n');
  if (result.length > CAPSULE_CONTENT_MAX_CHARS) {
    result = result.slice(0, CAPSULE_CONTENT_MAX_CHARS) + '\n... [TRUNCATED]';
  }
  return result || 'Evolution completed successfully.';
}

// ---------------------------------------------------------------------------
// Epigenetic Marks -- environmental imprints on Gene expression
// ---------------------------------------------------------------------------
// Epigenetic marks record environmental conditions under which a Gene performs
// well or poorly. Unlike mutations (which change the Gene itself), epigenetic
// marks modify expression strength without altering the underlying strategy.
// Marks propagate when Genes are reused (horizontal gene transfer) and decay
// over time (like biological DNA methylation patterns fading across generations).

function buildEpigeneticMark(context, boost, reason) {
  return {
    context: String(context || '').slice(0, 100),
    boost: Math.max(-0.5, Math.min(0.5, Number(boost) || 0)),
    reason: String(reason || '').slice(0, 200),
    created_at: new Date().toISOString(),
  };
}

function applyEpigeneticMarks(gene, envFingerprint, outcomeStatus) {
  if (!gene || gene.type !== 'Gene') return gene;

  // Initialize epigenetic_marks array if not present
  if (!Array.isArray(gene.epigenetic_marks)) {
    gene.epigenetic_marks = [];
  }

  const platform = envFingerprint && envFingerprint.platform ? String(envFingerprint.platform) : '';
  const arch = envFingerprint && envFingerprint.arch ? String(envFingerprint.arch) : '';
  const nodeVersion = envFingerprint && envFingerprint.node_version ? String(envFingerprint.node_version) : '';
  const envContext = [platform, arch, nodeVersion].filter(Boolean).join('/') || 'unknown';

  // Check if a mark for this context already exists
  const existingIdx = gene.epigenetic_marks.findIndex(
    (m) => m && m.context === envContext
  );

  if (outcomeStatus === 'success') {
    if (existingIdx >= 0) {
      // Reinforce: increase boost (max 0.5)
      const cur = gene.epigenetic_marks[existingIdx];
      cur.boost = Math.min(0.5, (Number(cur.boost) || 0) + 0.05);
      cur.reason = 'reinforced_by_success';
      cur.created_at = new Date().toISOString();
    } else {
      // New positive mark
      gene.epigenetic_marks.push(
        buildEpigeneticMark(envContext, 0.1, 'success_in_environment')
      );
    }
  } else if (outcomeStatus === 'failed') {
    if (existingIdx >= 0) {
      // Suppress: decrease boost
      const cur = gene.epigenetic_marks[existingIdx];
      cur.boost = Math.max(-0.5, (Number(cur.boost) || 0) - 0.1);
      cur.reason = 'suppressed_by_failure';
      cur.created_at = new Date().toISOString();
    } else {
      // New negative mark
      gene.epigenetic_marks.push(
        buildEpigeneticMark(envContext, -0.1, 'failure_in_environment')
      );
    }
  }

  // Decay old marks (keep max 10, remove marks older than 90 days)
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  gene.epigenetic_marks = gene.epigenetic_marks
    .filter((m) => m && new Date(m.created_at).getTime() > cutoff)
    .slice(-10);

  return gene;
}

function getEpigeneticBoost(gene, envFingerprint) {
  if (!gene || !Array.isArray(gene.epigenetic_marks)) return 0;
  const platform = envFingerprint && envFingerprint.platform ? String(envFingerprint.platform) : '';
  const arch = envFingerprint && envFingerprint.arch ? String(envFingerprint.arch) : '';
  const nodeVersion = envFingerprint && envFingerprint.node_version ? String(envFingerprint.node_version) : '';
  const envContext = [platform, arch, nodeVersion].filter(Boolean).join('/') || 'unknown';

  const mark = gene.epigenetic_marks.find((m) => m && m.context === envContext);
  return mark ? Number(mark.boost) || 0 : 0;
}

function buildAutoGene({ signals, intent }) {
  const sigs = Array.isArray(signals) ? Array.from(new Set(signals.map(String))).filter(Boolean) : [];
  const signalKey = computeSignalKey(sigs);
  const id = `gene_auto_${stableHash(signalKey)}`;
  const category = intent && ['repair', 'optimize', 'innovate'].includes(String(intent))
    ? String(intent)
    : inferCategoryFromSignals(sigs);
  const signalsMatch = sigs.length ? sigs.slice(0, 8) : ['(none)'];
  const gene = {
    type: 'Gene',
    schema_version: SCHEMA_VERSION,
    id,
    category,
    signals_match: signalsMatch,
    preconditions: [`signals_key == ${signalKey}`],
    strategy: [
      'Extract structured signals from logs and user instructions',
      'Select an existing Gene by signals match (no improvisation)',
      'Estimate blast radius (files, lines) before editing and record it',
      'Apply smallest reversible patch',
      'Validate using declared validation steps; rollback on failure',
      'Solidify knowledge: append EvolutionEvent, update Gene/Capsule store',
    ],
    constraints: {
      max_files: 12,
      forbidden_paths: [
        '.git', 'node_modules',
        'skills/feishu-evolver-wrapper', 'skills/feishu-common',
        'skills/feishu-post', 'skills/feishu-card', 'skills/feishu-doc',
        'skills/skill-tools', 'skills/clawhub', 'skills/clawhub-batch-undelete',
        'skills/git-sync',
      ],
    },
    validation: ['node scripts/validate-modules.js ./src/gep/solidify'],
    epigenetic_marks: [], // Epigenetic marks: environment-specific expression modifiers
  };
  gene.asset_id = computeAssetId(gene);
  return gene;
}

function ensureGene({ genes, selectedGene, signals, intent, dryRun }) {
  if (selectedGene && selectedGene.type === 'Gene') return { gene: selectedGene, created: false, reason: 'selected_gene_id_present' };
  const res = selectGene(Array.isArray(genes) ? genes : [], Array.isArray(signals) ? signals : [], {
    bannedGeneIds: new Set(), preferredGeneId: null, driftEnabled: false,
  });
  if (res && res.selected) return { gene: res.selected, created: false, reason: 'reselected_from_existing' };
  const auto = buildAutoGene({ signals, intent });
  if (!dryRun) upsertGene(auto);
  return { gene: auto, created: true, reason: 'no_match_create_new' };
}

function readRecentSessionInputs() {
  const repoRoot = getRepoRoot();
  // Resolve MEMORY.md / USER.md / daily notes against the OpenClaw agent workspace,
  // not the evolver repo root -- otherwise every run reports memory/user missing.
  const workspaceRoot = getOpenclawWorkspaceRoot();
  const workspaceMemoryDir = getOpenclawMemoryDir();
  const rootMemory = path.join(workspaceRoot, 'MEMORY.md');
  const dirMemory = path.join(workspaceMemoryDir, 'MEMORY.md');
  const repoMemory = path.join(repoRoot, 'MEMORY.md');
  const memoryFile = fs.existsSync(rootMemory) ? rootMemory : (fs.existsSync(dirMemory) ? dirMemory : repoMemory);
  const userFile = path.join(workspaceRoot, 'USER.md');
  const todayLog = path.join(workspaceMemoryDir, localDateStamp() + '.md');
  const todayLogContent = fs.existsSync(todayLog) ? fs.readFileSync(todayLog, 'utf8') : '';
  const memorySnippet = fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, 'utf8').slice(0, 50000) : '';
  const userSnippet = fs.existsSync(userFile) ? fs.readFileSync(userFile, 'utf8') : '';
  const recentSessionTranscript = '';
  return { recentSessionTranscript, todayLog: todayLogContent, memorySnippet, userSnippet };
}

function isGitRepo(dir) {
  try {
    execSync('git rev-parse --git-dir', {
      cwd: dir, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
    });
    return true;
  } catch (_) {
    return false;
  }
}

// --- Measured outcome score -------------------------------------------------
// outcome.score used to be a hardcoded constant (0.85 on success, 0.2 on
// failure). Because StagnationGuard measures the plateau by the VARIANCE of
// outcome.score over the last N cycles, a constant made that variance
// structurally 0.000000: the guard reported "stalled / stable_success_plateau"
// forever and its verdict carried no information about real progress.
//
// The score is now MEASURED from the evidence that already exists in a cycle:
//   - validation pass ratio (how many of the gene's validation commands passed)
//   - constraint violations / protocol violations
//   - canary result
//   - blast radius (mild penalty for a very large footprint)
//   - capsule reuse rejection
//
// Failure semantics are unchanged: success is still
//   constraintCheck.ok && validation.ok && protocolViolations.length === 0
// and a failed cycle always scores <= 0.2 so skillDistiller and the publish
// gate keep excluding it. A fully passing cycle stays inside [0.78, 0.95] so
// the auto-publish gate (minPublishScore = 0.78) still accepts it.
const OUTCOME_SCORE_SUCCESS_MIN = 0.78;
const OUTCOME_SCORE_SUCCESS_MAX = 0.95;
const OUTCOME_SCORE_FAILED_MAX = 0.2;

function computeOutcomeScore(evidence) {
  const ev = evidence && typeof evidence === 'object' ? evidence : {};
  const validation = ev.validation && typeof ev.validation === 'object' ? ev.validation : {};
  const results = Array.isArray(validation.results) ? validation.results : [];
  const constraintCheck = ev.constraintCheck && typeof ev.constraintCheck === 'object' ? ev.constraintCheck : {};
  const canary = ev.canary && typeof ev.canary === 'object' ? ev.canary : {};
  const protocolViolations = Array.isArray(ev.protocolViolations) ? ev.protocolViolations : [];
  const blast = ev.blast && typeof ev.blast === 'object' ? ev.blast : {};

  const passed = results.filter(function (r) { return r && r.ok; }).length;
  const total = results.length;
  const passRatio = total > 0 ? passed / total : 0;

  // Mirror the solidify failure semantics exactly; only fall back to the raw
  // result list when validation.ok is not a boolean.
  const validationOk = typeof validation.ok === 'boolean'
    ? validation.ok
    : (total > 0 ? passed === total : true);
  const constraintsOk = constraintCheck.ok !== false;
  const protocolOk = protocolViolations.length === 0;
  const success = constraintsOk && validationOk && protocolOk;

  if (!success) {
    // Failed cycles stay low (never above 0.2) but keep a small positive value
    // so partial evidence (some validation commands passed) is still visible.
    const violationCount =
      (Array.isArray(constraintCheck.violations) ? constraintCheck.violations.length : 0) +
      protocolViolations.length;
    const failPenalty = Math.min(0.05, violationCount * 0.01);
    const base = Math.max(0.05, OUTCOME_SCORE_FAILED_MAX - failPenalty);
    return clamp01(base * (0.5 + 0.5 * passRatio));
  }

  // Success path: start from the top of the band and move with the evidence.
  const depth = total > 0 ? Math.min(1, (passed - 1) / 3) : 0;
  let score = 0.90;
  score += 0.02 * depth;                                   // more validation evidence
  if (canary.ok && !canary.skipped) score += 0.01;         // canary actually ran
  score -= 0.05 * (1 - passRatio);                         // defensive: partial pass
  score -= 0.02 * (Number(blast.files) > 20 ? Math.min(2, (Number(blast.files) - 20) / 10) : 0);
  score -= 0.03 * (Number(blast.lines) > 2000 ? Math.min(2, (Number(blast.lines) - 2000) / 2000) : 0);
  if (ev.capsuleReuseRejected) score -= 0.02;
  score = Math.min(score, OUTCOME_SCORE_SUCCESS_MAX);
  score = Math.max(score, OUTCOME_SCORE_SUCCESS_MIN);
  return clamp01(score);
}

function solidify({ intent, summary, dryRun = false, rollbackOnFailure = true } = {}) {
  const repoRoot = getRepoRoot();

  if (!isGitRepo(repoRoot)) {
    console.error('[Solidify] FATAL: Not a git repository (' + repoRoot + ').');
    console.error('[Solidify] Solidify requires git for rollback, diff capture, and blast radius.');
    console.error('[Solidify] Run "git init && git add -A && git commit -m init" first.');
    return {
      ok: false,
      status: 'failed',
      failure_reason: 'not_a_git_repository',
      event: null,
    };
  }
  const state = readStateForSolidify();
  const lastRun = state && state.last_run ? state.last_run : null;
  const genes = loadGenes();
  const geneId = lastRun && lastRun.selected_gene_id ? String(lastRun.selected_gene_id) : null;
  const selectedGene = geneId ? genes.find(g => g && g.type === 'Gene' && g.id === geneId) : null;
  const parentEventId =
    lastRun && typeof lastRun.parent_event_id === 'string' ? lastRun.parent_event_id : getLastEventId();
  const signals =
    lastRun && Array.isArray(lastRun.signals) && lastRun.signals.length
      ? Array.from(new Set(lastRun.signals.map(String)))
      : extractSignals(readRecentSessionInputs());
  const signalKey = computeSignalKey(signals);

  const mutationRaw = lastRun && lastRun.mutation && typeof lastRun.mutation === 'object' ? lastRun.mutation : null;
  const personalityRaw =
    lastRun && lastRun.personality_state && typeof lastRun.personality_state === 'object' ? lastRun.personality_state : null;
  const mutation = mutationRaw && isValidMutation(mutationRaw) ? normalizeMutation(mutationRaw) : null;
  const personalityState =
    personalityRaw && isValidPersonalityState(personalityRaw) ? normalizePersonalityState(personalityRaw) : null;
  const personalityKeyUsed = personalityState ? personalityKey(personalityState) : null;
  const protocolViolations = [];
  if (!mutation) protocolViolations.push('missing_or_invalid_mutation');
  if (!personalityState) protocolViolations.push('missing_or_invalid_personality_state');
  if (mutation && mutation.risk_level === 'high' && !isHighRiskMutationAllowed(personalityState || null)) {
    protocolViolations.push('high_risk_mutation_not_allowed_by_personality');
  }
  if (mutation && mutation.risk_level === 'high' && !(lastRun && lastRun.personality_known)) {
    protocolViolations.push('high_risk_mutation_forbidden_under_unknown_personality');
  }
  if (mutation && mutation.category === 'innovate' && personalityState && isHighRiskPersonality(personalityState)) {
    protocolViolations.push('forbidden_innovate_with_high_risk_personality');
  }

  const ensured = ensureGene({ genes, selectedGene, signals, intent, dryRun: !!dryRun });
  const geneUsed = ensured.gene;
  const blast = computeBlastRadius({
    repoRoot,
    baselineUntracked: lastRun && Array.isArray(lastRun.baseline_untracked) ? lastRun.baseline_untracked : [],
    // Cycle #0138: the cycle's baseline commit (set by the Brain in the run
    // state) is what makes a COMMITTED patch visible to the blast radius.
    baselineGitHead: lastRun && lastRun.baseline_git_head ? lastRun.baseline_git_head : null,
  });
  const blastRadiusEstimate = lastRun && lastRun.blast_radius_estimate ? lastRun.blast_radius_estimate : null;
  const constraintCheck = checkConstraints({ gene: geneUsed, blast, blastRadiusEstimate, repoRoot });

  // Log blast radius diagnostics when severity is elevated.
  if (constraintCheck.blastSeverity &&
      constraintCheck.blastSeverity.severity !== 'within_limit' &&
      constraintCheck.blastSeverity.severity !== 'approaching_limit') {
    const breakdown = analyzeBlastRadiusBreakdown(blast.all_changed_files || blast.changed_files || []);
    console.error(`[Solidify] Blast radius breakdown: ${JSON.stringify(breakdown)}`);
    const estComp = compareBlastEstimate(blastRadiusEstimate, blast);
    if (estComp) {
      console.error(`[Solidify] Estimate comparison: estimated ${estComp.estimateFiles} files, actual ${estComp.actualFiles} files (${estComp.ratio}x)`);
    }
  }

  // Log warnings even on success (approaching limit, estimate drift).
  if (constraintCheck.warnings && constraintCheck.warnings.length > 0) {
    for (const w of constraintCheck.warnings) {
      console.log(`[Solidify] WARNING: ${w}`);
    }
  }

  // Critical safety: detect destructive changes to core dependencies.
  const destructiveViolations = detectDestructiveChanges({
    repoRoot,
    changedFiles: blast.all_changed_files || blast.changed_files || [],
    baselineUntracked: lastRun && Array.isArray(lastRun.baseline_untracked) ? lastRun.baseline_untracked : [],
  });
  if (destructiveViolations.length > 0) {
    for (const v of destructiveViolations) {
      constraintCheck.violations.push(v);
    }
    constraintCheck.ok = false;
    console.error(`[Solidify] CRITICAL: Destructive changes detected: ${destructiveViolations.join('; ')}`);
  }

  // Capture environment fingerprint before validation.
  const envFp = captureEnvFingerprint();

  let validation = { ok: true, results: [], startedAt: null, finishedAt: null };
  if (geneUsed) {
    validation = runValidations(geneUsed, { repoRoot, timeoutMs: 180000 });
  }

  // Canary safety: verify index.js loads in an isolated child process.
  // This catches broken entry points that gene validations might miss.
  const canary = runCanaryCheck({ repoRoot, timeoutMs: 30000 });
  if (!canary.ok && !canary.skipped) {
    constraintCheck.violations.push(
      `canary_failed: index.js cannot load in child process: ${canary.err}`
    );
    constraintCheck.ok = false;
    console.error(`[Solidify] CANARY FAILED: ${canary.err}`);
  }

  // Optional LLM review: when EVOLVER_LLM_REVIEW=true, submit diff for review.
  let llmReviewResult = null;
  if (constraintCheck.ok && validation.ok && protocolViolations.length === 0 && isLlmReviewEnabled()) {
    try {
      const reviewDiff = captureDiffSnapshot(repoRoot);
      llmReviewResult = runLlmReview({
        diff: reviewDiff,
        gene: geneUsed,
        signals,
        mutation,
      });
      if (llmReviewResult && llmReviewResult.approved === false) {
        constraintCheck.violations.push('llm_review_rejected: ' + (llmReviewResult.summary || 'no reason'));
        constraintCheck.ok = false;
        console.log('[LLMReview] Change REJECTED: ' + (llmReviewResult.summary || ''));
      } else if (llmReviewResult) {
        console.log('[LLMReview] Change approved (confidence: ' + (llmReviewResult.confidence || '?') + ')');
      }
    } catch (e) {
      console.log('[LLMReview] Failed (non-fatal): ' + (e && e.message ? e.message : e));
    }
  }

  // Build standardized ValidationReport (machine-readable, interoperable).
  const validationReport = buildValidationReport({
    geneId: geneUsed && geneUsed.id ? geneUsed.id : null,
    commands: validation.results.map(function (r) { return r.cmd; }),
    results: validation.results,
    envFp: envFp,
    startedAt: validation.startedAt,
    finishedAt: validation.finishedAt,
  });

  const success = constraintCheck.ok && validation.ok && protocolViolations.length === 0;
  const ts = nowIso();
  const outcomeStatus = success ? 'success' : 'failed';

  const selectedCapsuleId =
    lastRun && typeof lastRun.selected_capsule_id === 'string' && lastRun.selected_capsule_id.trim()
      ? String(lastRun.selected_capsule_id).trim() : null;

  // Never credit a foreign capsule: a reused capsule must belong to the gene that is
  // actually used, otherwise its success_streak is credited to a gene that did not
  // produce it. When the gene does not match, a new capsule id is minted.
  let prevCapsule = null;
  let capsuleReuseRejected = null;
  if (selectedCapsuleId) {
    try {
      const list = require('./assetStore').loadCapsules();
      prevCapsule = Array.isArray(list)
        ? list.find(c => c && c.type === 'Capsule' && String(c.id) === selectedCapsuleId)
        : null;
    } catch (e) {}
    if (prevCapsule && geneUsed && geneUsed.id && prevCapsule.gene && String(prevCapsule.gene) !== String(geneUsed.id)) {
      capsuleReuseRejected = {
        capsule_id: selectedCapsuleId,
        capsule_gene: String(prevCapsule.gene),
        gene_used: String(geneUsed.id),
        reason: 'capsule_gene_mismatch',
        action: 'mint_new_capsule_id',
      };
      prevCapsule = null;
    }
  }
  const capsuleId = success
    ? (selectedCapsuleId && !capsuleReuseRejected ? selectedCapsuleId : buildCapsuleId(ts))
    : null;

  // Measured outcome score (see computeOutcomeScore). The score is computed
  // after the capsule resolution so that capsuleReuseRejected can feed into it.
  const score = computeOutcomeScore({
    validation: validation,
    constraintCheck: constraintCheck,
    canary: canary,
    protocolViolations: protocolViolations,
    blast: blast,
    capsuleReuseRejected: capsuleReuseRejected,
  });

  // Intent resolution. Documented precedence:
  //   1) the category of the gene that actually lands in genes_used
  //   2) the --intent CLI flag
  //   3) the mutation category
  //   4) 'repair'
  // The recorded intent must agree with genes_used. Every disagreement between the
  // flag, the mutation category and the gene category is recorded in
  // meta.intent_resolution instead of being silently paired.
  const geneCategory = geneUsed && typeof geneUsed.category === 'string' ? String(geneUsed.category) : null;
  const mutationCategory = mutation && typeof mutation.category === 'string' ? String(mutation.category) : null;
  const requestedIntent = intent ? String(intent) : null;
  const derivedIntent = geneCategory || requestedIntent || mutationCategory || 'repair';
  const intentConflicts = [];
  if (requestedIntent && mutationCategory && requestedIntent !== mutationCategory) {
    intentConflicts.push('intent_flag_vs_mutation_category:' + requestedIntent + '!=' + mutationCategory);
  }
  if (requestedIntent && geneCategory && requestedIntent !== geneCategory) {
    intentConflicts.push('intent_flag_vs_gene_category:' + requestedIntent + '!=' + geneCategory);
  }
  if (mutationCategory && geneCategory && mutationCategory !== geneCategory) {
    intentConflicts.push('mutation_category_vs_gene_category:' + mutationCategory + '!=' + geneCategory);
  }
  const intentResolution = {
    precedence: 'gene_category > intent_flag > mutation_category > repair',
    requested_intent: requestedIntent,
    mutation_category: mutationCategory,
    gene_category: geneCategory,
    effective_intent: derivedIntent,
    resolved_by: geneCategory
      ? 'gene_category'
      : (requestedIntent ? 'intent_flag' : (mutationCategory ? 'mutation_category' : 'default')),
    conflicts: intentConflicts,
  };
  if (geneCategory && derivedIntent !== geneCategory) {
    protocolViolations.push('intent_gene_mismatch:' + derivedIntent + '!=' + geneCategory);
  }
  
  // [Cycle #0127] A Hub asset that carried no actionable strategy (no strategy
  // steps and no anti_patterns) is not a reuse: there was nothing in it that
  // could have been landed. When the runner recorded that verdict, the event,
  // the capsule and the gene must not claim the asset was landed -- the
  // provenance falls back to source_type 'generated' with a null
  // reused_asset_id. An actionable asset keeps its existing behaviour.
  const hubActionability = (lastRun && lastRun.hub_asset_actionability && typeof lastRun.hub_asset_actionability === 'object')
    ? lastRun.hub_asset_actionability
    : null;
  const hubProvenance = (lastRun && lastRun.hub_asset_provenance && typeof lastRun.hub_asset_provenance === 'object')
    ? lastRun.hub_asset_provenance
    : null;
  const hubAssetNotCreditable = !!(hubActionability && hubActionability.actionable === false)
    || !!(hubProvenance && hubProvenance.credited_as_reuse === false);
  const sourceType = hubAssetNotCreditable
    ? 'generated'
    : (lastRun && lastRun.source_type ? String(lastRun.source_type) : 'generated');
  const reusedAssetId = hubAssetNotCreditable
    ? null
    : (lastRun && lastRun.reused_asset_id ? String(lastRun.reused_asset_id) : null);
  const reusedChainId = lastRun && lastRun.reused_chain_id ? String(lastRun.reused_chain_id) : null;

  // Asset provenance on the Gene itself. Solidify used to write source_type and
  // reused_asset_id on the event and the capsule only, so the landed gene still
  // looked "generated" and the Hub asset landing was not provable. The gene now
  // carries the same three values as the capsule.
  if (geneUsed && typeof geneUsed === 'object') {
    geneUsed.source_type = sourceType;
    geneUsed.reused_asset_id = reusedAssetId;
    geneUsed.hub_asset_id = reusedAssetId;
  }

  // StagnationGuard verdict. The runner stores it in the run state, but a cycle
  // can also be solidified without the runner having computed it (interrupted
  // run), so the verdict is recomputed here when it is missing. Fail-safe: it
  // never throws and never changes the outcome of the solidify.
  let stagnationGuardVerdict = lastRun && lastRun.stagnation_guard ? lastRun.stagnation_guard : null;
  try {
    if (!stagnationGuardVerdict) {
      const readEventsForGuard = require('./assetStore').readAllEvents;
      const allEvents = readEventsForGuard();
      const history = Array.isArray(allEvents)
        ? allEvents.filter(function (e) { return e && e.type === 'EvolutionEvent'; })
        : [];
      stagnationGuardVerdict = stagnationGuard.guard(history, reusedAssetId, { root: repoRoot });
    }
    console.log(stagnationGuard.formatVerdict(stagnationGuardVerdict));
  } catch (e) {
    stagnationGuardVerdict = { verdict: 'ok', reason: 'guard_error', stalled: false, redundant: false };
    console.log('[StagnationGuard] guard failed (non-fatal): ' + (e && e.message ? e.message : e));
  }

  // LessonL: carry applied lesson IDs for Hub effectiveness adjustment
  const appliedLessons = lastRun && Array.isArray(lastRun.applied_lessons) ? lastRun.applied_lessons : [];

  // --- Hub task completion bookkeeping (cycle #0152) -------------------------
  // The completion request is started below, but its outcome is only known
  // when the promise settles. The outcome is recorded in
  // event.meta.task_completion and the ledger line is refreshed in place
  // once it is known.
  //
  // Before this change the completion promise was neither stored nor
  // returned, so the process.exit() in index.js killed the in-flight
  // /a2a/task/complete request: the completion never reached the Hub and
  // the ledger recorded nothing at all about the claimed task.
  let taskCompletionMeta = buildTaskCompletionMeta({
    task_id: lastRun && lastRun.active_task_id ? String(lastRun.active_task_id) : null,
    attempted: false,
    ok: false,
    status: null,
    reason: dryRun
      ? 'not_attempted_dry_run'
      : (!success ? 'not_attempted_cycle_failed'
        : (lastRun && lastRun.active_task_id ? 'completion_pending' : 'not_attempted_no_active_task')),
  });
  function recordTaskCompletion(patch) {
    taskCompletionMeta = buildTaskCompletionMeta(Object.assign({}, taskCompletionMeta, patch || {}));
    applyTaskCompletionMeta(event, taskCompletionMeta);
    return taskCompletionMeta;
  }
  function flushTaskCompletionToLedger() {
    try {
      if (!event || !event.meta) return false;
      event.asset_id = computeAssetId(event);
      return updateEventJsonl(event);
    } catch (e) {
      console.log('[TaskComplete] Ledger refresh failed (non-fatal): ' + (e && e.message ? e.message : e));
      return false;
    }
  }

  const event = {
    type: 'EvolutionEvent',
    schema_version: SCHEMA_VERSION,
    id: buildEventId(ts),
    parent: parentEventId || null,
    intent: derivedIntent,
    signals,
    genes_used: geneUsed && geneUsed.id ? [geneUsed.id] : [],
    mutation_id: mutation && mutation.id ? mutation.id : null,
    personality_state: personalityState || null,
    blast_radius: { files: blast.files, lines: blast.lines },
    outcome: { status: outcomeStatus, score },
    capsule_id: capsuleId,
    source_type: sourceType,
    reused_asset_id: reusedAssetId,
    ...(appliedLessons.length > 0 ? { applied_lessons: appliedLessons } : {}),
    env_fingerprint: envFp,
    validation_report_id: validationReport.id,
    meta: {
      at: ts,
      signal_key: signalKey,
      intent_resolution: intentResolution,
      capsule_reuse: {
        selected_capsule_id: selectedCapsuleId,
        resolved_capsule_id: capsuleId,
        rejected: capsuleReuseRejected,
      },
      selector: lastRun && lastRun.selector ? lastRun.selector : null,
      blast_radius_estimate: lastRun && lastRun.blast_radius_estimate ? lastRun.blast_radius_estimate : null,
      mutation: mutation || null,
      personality: {
        key: personalityKeyUsed,
        known: !!(lastRun && lastRun.personality_known),
        mutations: lastRun && Array.isArray(lastRun.personality_mutations) ? lastRun.personality_mutations : [],
      },
      gene: {
        id: geneUsed && geneUsed.id ? geneUsed.id : null,
        created: !!ensured.created,
        reason: ensured.reason,
      },
      constraints_ok: constraintCheck.ok,
      constraint_violations: constraintCheck.violations,
      constraint_warnings: constraintCheck.warnings || [],
      blast_severity: constraintCheck.blastSeverity ? constraintCheck.blastSeverity.severity : null,
      blast_breakdown: (!constraintCheck.ok && blast)
        ? analyzeBlastRadiusBreakdown(blast.all_changed_files || blast.changed_files || [])
        : null,
      blast_estimate_comparison: compareBlastEstimate(blastRadiusEstimate, blast),
      stagnation_guard: stagnationGuardVerdict,
      task_completion: buildTaskCompletionMeta(taskCompletionMeta),
      validation_ok: validation.ok,
      validation: validation.results.map(r => ({ cmd: r.cmd, ok: r.ok })),
      validation_report: validationReport,
      canary_ok: canary.ok,
      canary_skipped: !!canary.skipped,
      protocol_ok: protocolViolations.length === 0,
      protocol_violations: protocolViolations,
      memory_graph: memoryGraphPath(),
    },
  };
  event.asset_id = computeAssetId(event);

  let capsule = null;
  if (success) {
    const s = String(summary || '').trim();
    const autoSummary = geneUsed
      ? `固化：${geneUsed.id} 命中信号 ${signals.join(', ') || '(none)'}，变更 ${blast.files} 文件 / ${blast.lines} 行。`
      : `固化：命中信号 ${signals.join(', ') || '(none)'}，变更 ${blast.files} 文件 / ${blast.lines} 行。`;
    // prevCapsule was resolved above together with the capsule/gene match guard,
    // so a capsule that belongs to a different gene can never be reused here.
    const successReason = buildSuccessReason({ gene: geneUsed, signals, blast, mutation, score });
    const capsuleDiff = captureDiffSnapshot(repoRoot);
    const capsuleContent = buildCapsuleContent({ intent, gene: geneUsed, signals, blast, mutation, score });
    const capsuleStrategy = geneUsed && Array.isArray(geneUsed.strategy) && geneUsed.strategy.length > 0
      ? geneUsed.strategy : undefined;
    capsule = {
      type: 'Capsule',
      schema_version: SCHEMA_VERSION,
      id: capsuleId,
      trigger: prevCapsule && Array.isArray(prevCapsule.trigger) && prevCapsule.trigger.length ? prevCapsule.trigger : signals,
      gene: geneUsed && geneUsed.id ? geneUsed.id : prevCapsule && prevCapsule.gene ? prevCapsule.gene : null,
      summary: s || autoSummary || (prevCapsule && prevCapsule.summary ? String(prevCapsule.summary) : ''),
      confidence: clamp01(score),
      blast_radius: { files: blast.files, lines: blast.lines },
      outcome: { status: 'success', score },
      success_streak: 1,
      success_reason: successReason,
      env_fingerprint: envFp,
      source_type: sourceType,
      reused_asset_id: reusedAssetId,
      a2a: { eligible_to_broadcast: false },
      content: capsuleContent,
      diff: capsuleDiff || undefined,
      strategy: capsuleStrategy,
    };
    capsule.asset_id = computeAssetId(capsule);
  }

  // Capture failed mutation as a FailedCapsule before rollback destroys the diff.
  if (!dryRun && !success) {
    try {
      var diffSnapshot = captureDiffSnapshot(repoRoot);
      if (diffSnapshot) {
        var failedCapsule = {
          type: 'Capsule',
          schema_version: SCHEMA_VERSION,
          id: 'failed_' + buildCapsuleId(ts),
          outcome: { status: 'failed', score: score },
          gene: geneUsed && geneUsed.id ? geneUsed.id : null,
          trigger: Array.isArray(signals) ? signals.slice(0, 8) : [],
          summary: geneUsed
            ? 'Failed: ' + geneUsed.id + ' on signals [' + (signals.slice(0, 3).join(', ') || 'none') + ']'
            : 'Failed evolution on signals [' + (signals.slice(0, 3).join(', ') || 'none') + ']',
          diff_snapshot: diffSnapshot,
          failure_reason: buildFailureReason(constraintCheck, validation, protocolViolations, canary),
          constraint_violations: constraintCheck.violations || [],
          env_fingerprint: envFp,
          blast_radius: { files: blast.files, lines: blast.lines },
          created_at: ts,
        };
        failedCapsule.asset_id = computeAssetId(failedCapsule);
        appendFailedCapsule(failedCapsule);
        console.log('[Solidify] Preserved failed mutation as FailedCapsule: ' + failedCapsule.id);
      }
    } catch (e) {
      console.log('[Solidify] FailedCapsule capture error (non-fatal): ' + (e && e.message ? e.message : e));
    }
  }

  if (!dryRun && !success && rollbackOnFailure) {
    rollbackTracked(repoRoot);
    // Only clean up new untracked files when a valid baseline exists.
    // Without a baseline, we cannot distinguish pre-existing untracked files
    // from AI-generated ones, so deleting would be destructive.
    if (lastRun && Array.isArray(lastRun.baseline_untracked)) {
      rollbackNewUntrackedFiles({ repoRoot, baselineUntracked: lastRun.baseline_untracked });
    }
  }

  // Apply epigenetic marks to the gene based on outcome and environment
  if (!dryRun && geneUsed && geneUsed.type === 'Gene') {
    try {
      applyEpigeneticMarks(geneUsed, envFp, outcomeStatus);
      upsertGene(geneUsed);
    } catch (e) {
      // Non-blocking: epigenetic mark failure must not break solidify
    }
  }

  // Cycle #0146: the EXACT blocker of the broadcast gate (null = no blocker).
  // It is recorded verbatim as the asset_publish_skip reason, so an operator
  // can see WHY a publish was skipped instead of one generic reason.
  let capsuleBroadcastBlocker = null;
  if (!dryRun) {
    appendEventJsonl(validationReport);
    if (capsule) upsertCapsule(capsule);
    appendEventJsonl(event);
    if (capsule) {
      const streak = computeCapsuleSuccessStreak({ capsuleId: capsule.id });
      capsule.success_streak = streak || 1;
      // Single shared predicate (src/gep/a2a.js): the Hub blast-radius contract
      // lower bound (files >= 1), the score gate, the success-streak gate and
      // the broadcast-payload size cap live in ONE place and can no longer
      // drift apart.
      // Cycle #0146: the cap bounds the PAYLOAD that is broadcast
      // (A2A_MAX_PAYLOAD_BYTES), NOT the committed diff the capsule
      // documents. The old cap (blast_radius.lines <= 200) rejected every
      // production cycle and had been dead since 2026-11-20.
      const eligibleToBroadcast = isCapsuleBroadcastEligible(capsule, { streak: capsule.success_streak });
      capsuleBroadcastBlocker = eligibleToBroadcast
        ? null
        : getCapsuleBroadcastBlocker(capsule, { streak: capsule.success_streak });
      capsule.a2a = {
        eligible_to_broadcast: eligibleToBroadcast,
      };
      capsule.asset_id = computeAssetId(capsule);
      upsertCapsule(capsule);
    }
    try {
      if (personalityState) {
        updatePersonalityStats({ personalityState, outcome: outcomeStatus, score, notes: `event:${event.id}` });
      }
    } catch (e) {}
  }

  const runId = lastRun && lastRun.run_id ? String(lastRun.run_id) : stableHash(`${parentEventId || 'root'}|${geneId || 'none'}|${signalKey}`);
  state.last_solidify = {
    run_id: runId, at: ts, event_id: event.id, capsule_id: capsuleId, outcome: event.outcome,
  };
  if (!dryRun) writeStateForSolidify(state);

  if (!dryRun) {
    try {
      recordNarrative({
        gene: geneUsed,
        signals,
        mutation,
        outcome: event.outcome,
        blast,
        capsule,
      });
    } catch (e) {
      console.log('[Narrative] Record failed (non-fatal): ' + (e && e.message ? e.message : e));
    }
  }

  // Search-First Evolution: auto-publish eligible capsules to the Hub (as Gene+Capsule bundle).
  let publishResult = null;
  if (!dryRun && capsule && !(capsule.a2a && capsule.a2a.eligible_to_broadcast)) {
    // The capsule cannot be broadcast. When the blocker is the Hub blast-radius
    // contract (blast_radius.files must be >= 1), record the EXACT Hub error code
    // instead of a generic reason, so the operator learns the intended way to
    // publish non-code knowledge: it must travel as a Gene, not as a 0-file
    // Capsule.
    // The distinct blockers are distinguishable in the recorded reason:
    //   - capsule_blast_radius_files_must_be_positive : the Hub contract
    //     (blast_radius.files >= 1) is not satisfied (the exact Hub code);
    //   - capsule_score_below_threshold                : outcome.score < 0.7;
    //   - capsule_success_streak_below_threshold        : fewer than 2 wins;
    //   - capsule_broadcast_payload_too_large           : the payload that
    //     would be broadcast is over A2A_MAX_PAYLOAD_BYTES;
    //   - not_broadcast_eligible                       : anything else.
    // hasPositiveBlastRadius() is the SINGLE home of the lower bound; it is
    // called here so the Hub error code always wins the reason slot.
    const zeroFileBlast = !hasPositiveBlastRadius(capsule.blast_radius);
    const reason = zeroFileBlast
      ? 'capsule_blast_radius_files_must_be_positive'
      : (capsuleBroadcastBlocker || 'not_broadcast_eligible');
    publishResult = { attempted: false, reason };
    logAssetCall({
      run_id: lastRun && lastRun.run_id ? lastRun.run_id : null,
      action: 'asset_publish_skip',
      asset_id: capsule.asset_id || capsule.id,
      asset_type: 'Capsule',
      reason,
      signals: Array.isArray(capsule.trigger) ? capsule.trigger : [],
      extra: {
        source_type: sourceType,
        reused_asset_id: reusedAssetId,
        gene_id: capsule.gene || (geneUsed && geneUsed.id) || null,
        blast_radius: capsule.blast_radius || null,
      },
    });
  }
  if (!dryRun && capsule && capsule.a2a && capsule.a2a.eligible_to_broadcast) {
    const autoPublish = String(process.env.EVOLVER_AUTO_PUBLISH || 'true').toLowerCase() !== 'false';
    const visibility = String(process.env.EVOLVER_DEFAULT_VISIBILITY || 'public').toLowerCase();
    const minPublishScore = Number(process.env.EVOLVER_MIN_PUBLISH_SCORE) || 0.78;

    // Skip publishing if: disabled, private, direct-reused asset, or below minimum score.
    // 'reference' mode produces a new capsule inspired by hub -- eligible for publish.
    if (autoPublish && visibility === 'public' && sourceType !== 'reused' && (capsule.outcome.score || 0) >= minPublishScore) {
      try {
        const { buildPublishBundle, httpTransportSend } = require('./a2aProtocol');
        const { sanitizePayload } = require('./sanitize');
        const hubUrl = (process.env.A2A_HUB_URL || '').replace(/\/+$/, '');

        if (hubUrl) {
          // Hub requires bundle format: Gene + Capsule published together.
          // Build a Gene object from geneUsed if available; otherwise synthesize a minimal Gene.
          var publishGene = null;
          if (geneUsed && geneUsed.type === 'Gene' && geneUsed.id) {
            publishGene = sanitizePayload(geneUsed);
          } else {
            publishGene = {
              type: 'Gene',
              id: capsule.gene || ('gene_auto_' + (capsule.id || Date.now())),
              category: event && event.intent ? event.intent : 'repair',
              signals_match: Array.isArray(capsule.trigger) ? capsule.trigger : [],
              summary: capsule.summary || '',
            };
          }
          var parentRef = reusedAssetId && sourceType === 'reference' && String(reusedAssetId).startsWith('sha256:')
            ? reusedAssetId : null;
          if (parentRef) {
            publishGene.parent = parentRef;
          }
          publishGene.asset_id = computeAssetId(publishGene);

          var sanitizedCapsule = sanitizePayload(capsule);
          if (parentRef) {
            sanitizedCapsule.parent = parentRef;
          }
          sanitizedCapsule.asset_id = computeAssetId(sanitizedCapsule);

          var sanitizedEvent = (event && event.type === 'EvolutionEvent') ? sanitizePayload(event) : null;
          if (sanitizedEvent) sanitizedEvent.asset_id = computeAssetId(sanitizedEvent);

          var publishChainId = reusedChainId || null;

          var evolverModelName = (process.env.EVOLVER_MODEL_NAME || '').trim().slice(0, 100);

          var msg = buildPublishBundle({
            gene: publishGene,
            capsule: sanitizedCapsule,
            event: sanitizedEvent,
            chainId: publishChainId,
            modelName: evolverModelName || undefined,
          });
          // Cycle #0146: the bound that guards the broadcast describes the
          // payload that is ACTUALLY broadcast (the serialized Gene+Capsule
          // bundle), measured in bytes. The committed diff the capsule
          // documents is NOT a broadcast bound and no longer blocks the
          // publish: it rejected 100% of the production capsules.
          var result = null;
          var payloadBytes = measureBroadcastPayloadBytes(msg);
          var payloadMaxBytes = getBroadcastPayloadLimits().maxBytes;
          if (payloadBytes > payloadMaxBytes) {
            publishResult = { attempted: false, reason: 'capsule_broadcast_payload_too_large' };
            logAssetCall({
              run_id: lastRun && lastRun.run_id ? lastRun.run_id : null,
              action: 'asset_publish_skip',
              asset_id: capsule.asset_id || capsule.id,
              asset_type: 'Capsule',
              reason: 'capsule_broadcast_payload_too_large',
              signals: Array.isArray(capsule.trigger) ? capsule.trigger : [],
              extra: {
                source_type: sourceType,
                reused_asset_id: reusedAssetId,
                gene_id: publishGene && publishGene.id ? publishGene.id : null,
                payload_bytes: payloadBytes,
                payload_max_bytes: payloadMaxBytes,
              },
            });
          } else {
            result = httpTransportSend(msg, { hubUrl });
            // httpTransportSend returns a Promise
            publishResult = { attempted: true, asset_id: capsule.asset_id || capsule.id, bundle: true };
          }
          if (result && typeof result.then === 'function') {
            result
              .then(function (res) {
                var published = !!(res && res.ok);
                if (published) {
                  console.log('[AutoPublish] Published bundle (Gene+Capsule) ' + (capsule.asset_id || capsule.id) + ' to Hub.');
                } else {
                  console.log('[AutoPublish] Hub rejected: ' + JSON.stringify(res));
                }
                publishResult.outcome = published ? 'published' : 'rejected';
                publishResult.status = (res && res.status) || null;
                publishResult.error = (res && res.error) || null;
                // The log entry lives INSIDE the promise resolution: the real
                // outcome decides the record, so a rejected publish can never be
                // logged as a success.
                logAssetCall({
                  run_id: lastRun && lastRun.run_id ? lastRun.run_id : null,
                  action: 'asset_publish',
                  asset_id: capsule.asset_id || capsule.id,
                  asset_type: 'Capsule',
                  source_node_id: null,
                  chain_id: publishChainId || null,
                  status: published ? 'published' : 'rejected',
                  reason: published
                    ? null
                    : String((res && (res.error || res.status)) || 'hub_rejected'),
                  signals: Array.isArray(capsule.trigger) ? capsule.trigger : [],
                  extra: {
                    source_type: sourceType,
                    reused_asset_id: reusedAssetId,
                    gene_id: publishGene && publishGene.id ? publishGene.id : null,
                    parent: parentRef || null,
                    hub_response: (res && res.response) || null,
                  },
                });
              })
              .catch(function (err) {
                console.log('[AutoPublish] Failed (non-fatal): ' + err.message);
                publishResult.outcome = 'error';
                publishResult.error = err.message;
                logAssetCall({
                  run_id: lastRun && lastRun.run_id ? lastRun.run_id : null,
                  action: 'asset_publish',
                  asset_id: capsule.asset_id || capsule.id,
                  asset_type: 'Capsule',
                  source_node_id: null,
                  chain_id: publishChainId || null,
                  status: 'error',
                  reason: String(err && err.message ? err.message : err),
                  signals: Array.isArray(capsule.trigger) ? capsule.trigger : [],
                  extra: {
                    source_type: sourceType,
                    reused_asset_id: reusedAssetId,
                    gene_id: publishGene && publishGene.id ? publishGene.id : null,
                    parent: parentRef || null,
                  },
                });
              });
          }
        } else {
          publishResult = { attempted: false, reason: 'no_hub_url' };
        }
      } catch (e) {
        console.log('[AutoPublish] Error (non-fatal): ' + e.message);
        publishResult = { attempted: false, reason: e.message };
      }
    } else {
      const reason = !autoPublish ? 'auto_publish_disabled'
        : visibility !== 'public' ? 'visibility_private'
        : sourceType === 'reused' ? 'skip_direct_reused_asset'
        : 'below_min_score';
      publishResult = { attempted: false, reason };
      logAssetCall({
        run_id: lastRun && lastRun.run_id ? lastRun.run_id : null,
        action: 'asset_publish_skip',
        asset_id: capsule.asset_id || capsule.id,
        asset_type: 'Capsule',
        reason,
        signals: Array.isArray(capsule.trigger) ? capsule.trigger : [],
      });
    }
  }

  // --- Anti-pattern auto-publish ---
  // Publish high-information-value failures to the Hub as anti-pattern assets.
  // Only enabled via EVOLVER_PUBLISH_ANTI_PATTERNS=true (opt-in).
  // Only constraint violations or canary failures qualify (not routine validation failures).
  var antiPatternPublishResult = null;
  if (!dryRun && !success) {
    var publishAntiPatterns = String(process.env.EVOLVER_PUBLISH_ANTI_PATTERNS || '').toLowerCase() === 'true';
    var hubUrl = (process.env.A2A_HUB_URL || '').replace(/\/+$/, '');
    var hasHighInfoFailure = (constraintCheck.violations && constraintCheck.violations.length > 0)
      || (canary && !canary.ok && !canary.skipped);
    if (publishAntiPatterns && hubUrl && hasHighInfoFailure) {
      try {
        var { buildPublishBundle: buildApBundle, httpTransportSend: httpApSend } = require('./a2aProtocol');
        var { sanitizePayload: sanitizeAp } = require('./sanitize');
        var apGene = geneUsed && geneUsed.type === 'Gene' && geneUsed.id
          ? sanitizeAp(geneUsed)
          : { type: 'Gene', id: 'gene_unknown_' + Date.now(), category: derivedIntent, signals_match: signals.slice(0, 8), summary: 'Failed evolution gene' };
        apGene.anti_pattern = true;
        apGene.failure_reason = buildFailureReason(constraintCheck, validation, protocolViolations, canary);
        apGene.asset_id = computeAssetId(apGene);
        var apCapsule = {
          type: 'Capsule',
          schema_version: SCHEMA_VERSION,
          id: 'failed_' + buildCapsuleId(ts),
          trigger: signals.slice(0, 8),
          gene: apGene.id,
          summary: 'Anti-pattern: ' + String(apGene.failure_reason).slice(0, 200),
          confidence: 0,
          blast_radius: { files: blast.files, lines: blast.lines },
          outcome: { status: 'failed', score: score },
          failure_reason: apGene.failure_reason,
          a2a: { eligible_to_broadcast: false },
        };
        apCapsule.asset_id = computeAssetId(apCapsule);
        // Cycle #0138: the Hub refuses every capsule whose blast_radius.files is
        // not >= 1 (HTTP 400 "capsule_blast_radius_files_must_be_positive",
        // permanent -> never retried). The main publish path already applies that
        // lower bound; this anti-pattern path did not and shipped payloads the
        // Hub always refuses. hasPositiveBlastRadius() is the SINGLE home of the
        // rule (src/gep/a2a.js) - reuse it instead of copying the check.
        if (!hasPositiveBlastRadius(apCapsule.blast_radius)) {
          var apSkipReason = 'capsule_blast_radius_files_must_be_positive';
          antiPatternPublishResult = { attempted: false, reason: apSkipReason };
          logAssetCall({
            run_id: lastRun && lastRun.run_id ? lastRun.run_id : null,
            action: 'asset_publish_skip',
            asset_id: apCapsule.asset_id || apCapsule.id,
            asset_type: 'Capsule',
            reason: apSkipReason,
            signals: Array.isArray(apCapsule.trigger) ? apCapsule.trigger : [],
            extra: {
              source_type: sourceType,
              blast_radius: apCapsule.blast_radius || null,
              anti_pattern: true,
            },
          });
        } else {
          var apModelName = (process.env.EVOLVER_MODEL_NAME || '').trim().slice(0, 100);
          var apMsg = buildApBundle({ gene: apGene, capsule: sanitizeAp(apCapsule), event: null, modelName: apModelName || undefined });
          var apResult = httpApSend(apMsg, { hubUrl });
          if (apResult && typeof apResult.then === 'function') {
            apResult
              .then(function (res) {
                if (res && res.ok) console.log('[AntiPatternPublish] Published failed bundle to Hub: ' + apCapsule.id);
                else console.log('[AntiPatternPublish] Hub rejected: ' + JSON.stringify(res));
              })
              .catch(function (err) {
                console.log('[AntiPatternPublish] Failed (non-fatal): ' + err.message);
              });
          }
          antiPatternPublishResult = { attempted: true, asset_id: apCapsule.asset_id };
        }
      } catch (e) {
        console.log('[AntiPatternPublish] Error (non-fatal): ' + e.message);
        antiPatternPublishResult = { attempted: false, reason: e.message };
      }
    }
  }

  // --- LessonL: Auto-publish negative lesson to Hub (always-on, lightweight) ---
  // Unlike anti-pattern publishing (opt-in, full capsule bundle), this publishes
  // just the failure reason as a structured lesson via the EvolutionEvent.
  // The Hub's solicitLesson() hook on handlePublish will extract the lesson.
  // This is achieved by ensuring failure_reason is included in the event metadata,
  // which we already do above. The Hub-side solicitLesson() handles the rest.
  // For failures without a published event (no auto-publish), we still log locally.
  if (!dryRun && !success && event && event.outcome) {
    var failureContent = buildFailureReason(constraintCheck, validation, protocolViolations, canary);
    event.failure_reason = failureContent;
    event.summary = geneUsed
      ? 'Failed: ' + geneUsed.id + ' on signals [' + (signals.slice(0, 3).join(', ') || 'none') + '] - ' + failureContent.slice(0, 200)
      : 'Failed evolution on signals [' + (signals.slice(0, 3).join(', ') || 'none') + '] - ' + failureContent.slice(0, 200);
  }

  // --- Auto-complete Hub task ---
  // If this evolution cycle was driven by a Hub task, mark it as completed
  // with the produced capsule's asset_id. Runs after publish so the Hub
  // can link the task result to the published asset.
  let taskCompleteResult = null;
  // The task-completion promise is KEPT and RETURNED (cycle #0152): the
  // caller awaits it before process.exit(), because the exit kills an
  // in-flight request and the completion would never reach the Hub.
  var taskCompletePromise = null;
  if (!dryRun && success && lastRun && lastRun.active_task_id) {
    // Ethics gate (cycle #0107): never report an unsafe task as succeeded.
    // The Hub task title is re-checked here, right before the completion
    // call, so a task that slipped through the receiver is still refused.
    const taskSafety = require('../../skills/signal-hygiene').classifyTaskSafety({
      title: lastRun.active_task_title || '',
      id: String(lastRun.active_task_id),
    });
    if (!taskSafety.safe) {
      console.log('[TaskSafety] Refusing to complete unsafe task "' + (lastRun.active_task_title || lastRun.active_task_id) + '" (' + lastRun.active_task_id + '): ' + taskSafety.reason);
      taskCompleteResult = { attempted: false, reason: taskSafety.reason, task_id: lastRun.active_task_id };
    } else {
    const resultAssetId = capsule && capsule.asset_id ? capsule.asset_id : (capsule && capsule.id ? capsule.id : null);
    if (resultAssetId) {
      const workerAssignmentId = lastRun.worker_assignment_id || null;
      const workerPending = lastRun.worker_pending || false;
      if (workerPending && !workerAssignmentId) {
        // Deferred claim mode: claim + complete atomically now that we have a result
        try {
          const { claimAndCompleteWorkerTask } = require('./taskReceiver');
          const taskId = String(lastRun.active_task_id);
          console.log(`[WorkerPool] Atomic claim+complete for task "${lastRun.active_task_title || taskId}" with asset ${resultAssetId}`);
          const result = claimAndCompleteWorkerTask(taskId, resultAssetId);
          if (result && typeof result.then === 'function') {
            // The promise is KEPT (cycle #0152), same reason as the bounty
            // path: process.exit() kills an in-flight request.
            taskCompletePromise = Promise.resolve(result)
              .then(function (r) {
                const ok = !!(r && r.ok);
                recordTaskCompletion({
                  attempted: true,
                  ok: ok,
                  status: null,
                  reason: ok ? 'worker_claim_complete_accepted' : 'worker_claim_complete_rejected',
                });
                if (ok) {
                  console.log('[WorkerPool] Claim+complete succeeded, assignment=' + r.assignment_id);
                } else {
                  console.log('[WorkerPool] Claim+complete failed: ' + (r.error || 'unknown') + (r.assignment_id ? ' assignment=' + r.assignment_id : ''));
                }
                return ok;
              })
              .catch(function (err) {
                recordTaskCompletion({
                  attempted: true,
                  ok: false,
                  status: null,
                  reason: 'error:' + (err && err.message ? err.message : err),
                });
                console.log('[WorkerPool] Claim+complete error (non-fatal): ' + (err && err.message ? err.message : err));
                return false;
              })
              .then(function (ok) {
                flushTaskCompletionToLedger();
                return ok;
              });
          }
          taskCompleteResult = { attempted: true, task_id: lastRun.active_task_id, asset_id: resultAssetId, worker: true, deferred: true };
        } catch (e) {
          console.log('[WorkerPool] Atomic claim+complete error (non-fatal): ' + e.message);
          taskCompleteResult = { attempted: false, reason: e.message, worker: true, deferred: true };
        }
      } else if (workerAssignmentId) {
        // Legacy path: already-claimed assignment, just complete it
        try {
          const { completeWorkerTask } = require('./taskReceiver');
          console.log(`[WorkerComplete] Completing worker assignment "${workerAssignmentId}" with asset ${resultAssetId}`);
          const completed = completeWorkerTask(workerAssignmentId, resultAssetId);
          if (completed && typeof completed.then === 'function') {
            // The promise is KEPT (cycle #0152), same reason as the bounty
            // path: process.exit() kills an in-flight request.
            taskCompletePromise = Promise.resolve(completed)
              .then(function (ok) {
                const outcome = summarizeTaskCompletionOutcome({ ok: !!ok });
                recordTaskCompletion({
                  attempted: true,
                  ok: outcome.ok,
                  status: outcome.status,
                  reason: outcome.ok ? 'worker_complete_accepted' : 'worker_complete_rejected',
                });
                if (outcome.ok) {
                  console.log('[WorkerComplete] Worker task completed successfully on Hub.');
                } else {
                  console.log('[WorkerComplete] Hub rejected worker completion (non-fatal).');
                }
                return outcome.ok;
              })
              .catch(function (err) {
                recordTaskCompletion({
                  attempted: true,
                  ok: false,
                  status: null,
                  reason: 'error:' + (err && err.message ? err.message : err),
                });
                console.log('[WorkerComplete] Failed (non-fatal): ' + (err && err.message ? err.message : err));
                return false;
              })
              .then(function (ok) {
                flushTaskCompletionToLedger();
                return ok;
              });
          }
          taskCompleteResult = { attempted: true, task_id: lastRun.active_task_id, assignment_id: workerAssignmentId, asset_id: resultAssetId, worker: true };
        } catch (e) {
          console.log('[WorkerComplete] Error (non-fatal): ' + e.message);
          taskCompleteResult = { attempted: false, reason: e.message, worker: true };
        }
      } else {
        // Bounty task path: complete via /a2a/task/complete
        try {
          const { completeTaskDetailed } = require('./taskReceiver');
          const taskId = String(lastRun.active_task_id);
          console.log(`[TaskComplete] Completing task "${lastRun.active_task_title || taskId}" with asset ${resultAssetId}`);
          const completed = completeTaskDetailed(taskId, resultAssetId);
          if (completed && typeof completed.then === 'function') {
            // The promise is KEPT (cycle #0152): the caller awaits it before
            // process.exit(), so the request is no longer killed in flight.
            // The outcome is recorded in the event meta and the ledger line
            // is refreshed once it is known.
            taskCompletePromise = Promise.resolve(completed)
              .then(function (r) {
                const outcome = summarizeTaskCompletionOutcome(r);
                recordTaskCompletion({
                  attempted: true,
                  ok: outcome.ok,
                  status: outcome.status,
                  reason: outcome.reason,
                });
                if (outcome.ok) {
                  console.log('[TaskComplete] Task completed successfully on Hub.');
                } else {
                  console.log('[TaskComplete] Hub rejected task completion (non-fatal): ' + outcome.reason);
                }
                return outcome.ok;
              })
              .catch(function (err) {
                recordTaskCompletion({
                  attempted: true,
                  ok: false,
                  status: null,
                  reason: 'error:' + (err && err.message ? err.message : err),
                });
                console.log('[TaskComplete] Failed (non-fatal): ' + (err && err.message ? err.message : err));
                return false;
              })
              .then(function (ok) {
                flushTaskCompletionToLedger();
                return ok;
              });
          }
          taskCompleteResult = { attempted: true, task_id: taskId, asset_id: resultAssetId };
        } catch (e) {
          console.log('[TaskComplete] Error (non-fatal): ' + e.message);
          taskCompleteResult = { attempted: false, reason: e.message };
        }
      }
    }
    }
  }


  // --- Auto Hub Review: rate fetched assets based on solidify outcome ---
  // When this cycle reused a Hub asset, submit a usage-verified review.
  // The promise is returned so callers can await it before process.exit().
  var hubReviewResult = null;
  var hubReviewPromise = null;
  if (!dryRun && reusedAssetId && (sourceType === 'reused' || sourceType === 'reference')) {
    try {
      var { submitHubReview } = require('./hubReview');
      hubReviewPromise = submitHubReview({
        reusedAssetId: reusedAssetId,
        sourceType: sourceType,
        outcome: event.outcome,
        gene: geneUsed,
        signals: signals,
        blast: blast,
        constraintCheck: constraintCheck,
        runId: lastRun && lastRun.run_id ? lastRun.run_id : null,
      });
      if (hubReviewPromise && typeof hubReviewPromise.then === 'function') {
        hubReviewPromise = hubReviewPromise
          .then(function (r) {
            hubReviewResult = r;
            if (r && r.submitted) {
              console.log('[HubReview] Review submitted successfully (rating=' + r.rating + ').');
            }
            return r;
          })
          .catch(function (err) {
            console.log('[HubReview] Error (non-fatal): ' + (err && err.message ? err.message : err));
            return null;
          });
      }
    } catch (e) {
      console.log('[HubReview] Error (non-fatal): ' + e.message);
    }
  }
  return { ok: success, event, capsule, gene: geneUsed, constraintCheck, validation, validationReport, blast, publishResult, antiPatternPublishResult, taskCompleteResult, taskCompletePromise, hubReviewResult, hubReviewPromise };
}

module.exports = {
  solidify,
  buildTaskCompletionMeta,
  summarizeTaskCompletionOutcome,
  applyTaskCompletionMeta,
  computeOutcomeScore,
  isGitRepo,
  readStateForSolidify,
  writeStateForSolidify,
  isValidationCommandAllowed,
  isCriticalProtectedPath,
  detectDestructiveChanges,
  classifyBlastSeverity,
  analyzeBlastRadiusBreakdown,
  compareBlastEstimate,
  runCanaryCheck,
  applyEpigeneticMarks,
  getEpigeneticBoost,
  buildEpigeneticMark,
  buildSuccessReason,
  BLAST_RADIUS_HARD_CAP_FILES,
  BLAST_RADIUS_HARD_CAP_LINES,
  isConstraintCountedPath,
  readOpenclawConstraintPolicy,
  computeBlastRadius,
};
