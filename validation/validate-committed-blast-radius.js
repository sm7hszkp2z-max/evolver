#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Cycle #0138 validation: the blast radius of a cycle must include the changes
// the cycle COMMITTED between the run's baseline commit and HEAD.
//
// Defect: src/gep/solidify.js -> computeBlastRadius() measured the UNCOMMITTED
// working tree only (git diff + git diff --cached + untracked). The documented
// Hand flow is "commit the patch, then run `node index.js solidify`", so a
// committed cycle was recorded as {files: 0, lines: 0}. The Hub refuses such a
// capsule with "capsule_blast_radius_files_must_be_positive" (HTTP 400 =
// permanent, never retried) and isCapsuleBroadcastEligible() skips it, so the
// cycle knowledge never reached the Hub.
//
// This script proves, offline and deterministically:
//   1. a clean tree with no baseline measures 0/0 (the pre-patch shape);
//   2. the same tree with the baseline commit measures the committed files and
//      the committed churn;
//   3. an uncommitted change is still counted and a file is counted only once;
//   4. a missing / invalid / unknown baseline falls back safely (no throw);
//   5. the solidify call site really passes last_run.baseline_git_head;
//   6. the anti-pattern publish path applies the SAME lower bound as the main
//      publish path, and that rule still has a single home (src/gep/a2a.js).
// ---------------------------------------------------------------------------

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const { computeBlastRadius } = require(path.join(REPO_ROOT, 'src', 'gep', 'solidify'));
const { hasPositiveBlastRadius } = require(path.join(REPO_ROOT, 'src', 'gep', 'a2a'));

let failures = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log('[PASS] ' + label);
    return;
  }
  failures += 1;
  console.error('[FAIL] ' + label + (detail === undefined ? '' : ' -> ' + detail));
}

const tmpDirs = [];
function git(cwd, args) {
  return execFileSync('git', args, {
    cwd: cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'ralf_618',
      GIT_AUTHOR_EMAIL: 'ralf_618@icloud.com',
      GIT_COMMITTER_NAME: 'ralf_618',
      GIT_COMMITTER_EMAIL: 'ralf_618@icloud.com',
    }),
  });
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-committed-blast-val-'));
  tmpDirs.push(dir);
  git(dir, ['init', '-q']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'one.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'two.js'), 'module.exports = 2;\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(path.join(dir, 'src', 'one.js'), 'module.exports = 1; // changed\n');
  fs.writeFileSync(path.join(dir, 'src', 'two.js'), 'module.exports = 2; // changed\n');
  fs.writeFileSync(path.join(dir, 'src', 'three.js'), 'module.exports = 3;\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'cycle patch']);
  return { dir: dir, baseSha: baseSha, headSha: git(dir, ['rev-parse', 'HEAD']).trim() };
}

try {
  const repo = makeRepo();

  const legacy = computeBlastRadius({ repoRoot: repo.dir, baselineUntracked: [] });
  check('pre-patch shape: a clean tree without a baseline measures 0 files', legacy.files === 0, 'files=' + legacy.files);
  check('pre-patch shape: a clean tree without a baseline measures 0 lines', legacy.lines === 0, 'lines=' + legacy.lines);

  const blast = computeBlastRadius({
    repoRoot: repo.dir,
    baselineUntracked: [],
    baselineGitHead: repo.baseSha,
  });
  check('a committed cycle measures at least 2 files', blast.files >= 2, 'files=' + blast.files);
  check('a committed cycle measures a positive churn', blast.lines > 0, 'lines=' + blast.lines);
  check('the committed files are listed', blast.changed_files.indexOf('src/one.js') >= 0 && blast.changed_files.indexOf('src/three.js') >= 0,
    JSON.stringify(blast.changed_files));

  fs.writeFileSync(path.join(repo.dir, 'src', 'one.js'), 'module.exports = 1; // changed again\n');
  fs.writeFileSync(path.join(repo.dir, 'src', 'four.js'), 'module.exports = 4;\n');
  const mixed = computeBlastRadius({
    repoRoot: repo.dir,
    baselineUntracked: [],
    baselineGitHead: repo.baseSha,
  });
  check('an uncommitted file is still counted', mixed.changed_files.indexOf('src/four.js') >= 0, JSON.stringify(mixed.changed_files));
  check('a file in both the commit range and the working tree counts ONCE',
    mixed.changed_files.filter(function (f) { return f === 'src/one.js'; }).length === 1,
    JSON.stringify(mixed.changed_files));

  let threw = false;
  let invalid = null;
  try {
    invalid = computeBlastRadius({ repoRoot: repo.dir, baselineUntracked: [], baselineGitHead: 'not a ref!!; rm -rf /' });
  } catch (e) {
    threw = true;
  }
  check('an invalid baseline does not throw', !threw);
  check('an invalid baseline falls back to the legacy behaviour (only the uncommitted files)',
    !threw && invalid && invalid.files === 2 && invalid.changed_files.indexOf('src/three.js') < 0,
    invalid ? 'files=' + invalid.files + ' ' + JSON.stringify(invalid.changed_files) : 'no result');

  threw = false;
  try {
    computeBlastRadius({ repoRoot: repo.dir, baselineUntracked: [], baselineGitHead: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' });
  } catch (e) {
    threw = true;
  }
  check('an unknown baseline does not throw', !threw);

  const source = fs.readFileSync(path.join(REPO_ROOT, 'src', 'gep', 'solidify.js'), 'utf8');
  check('the solidify call site passes baseline_git_head', source.indexOf('baselineGitHead: lastRun && lastRun.baseline_git_head') >= 0);
  check('the anti-pattern publish path applies the lower bound',
    source.indexOf('if (!hasPositiveBlastRadius(apCapsule.blast_radius))') >= 0);
  check('the anti-pattern publish path logs the exact Hub reason',
    source.indexOf("var apSkipReason = 'capsule_blast_radius_files_must_be_positive'") >= 0);
  check('the lower bound still has a single home (src/gep/a2a.js)',
    source.indexOf('function hasPositiveBlastRadius') < 0 &&
    fs.readFileSync(path.join(REPO_ROOT, 'src', 'gep', 'a2a.js'), 'utf8').indexOf('function hasPositiveBlastRadius') >= 0);
  check('hasPositiveBlastRadius rejects a 0-file radius', hasPositiveBlastRadius({ files: 0, lines: 10 }) === false);
  check('hasPositiveBlastRadius accepts a positive radius', hasPositiveBlastRadius({ files: 2, lines: 10 }) === true);
} finally {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

if (failures > 0) {
  console.error('VALIDATION FAILED (' + failures + ' failing check(s))');
  process.exit(1);
}
console.log('VALIDATION PASSED');
