// Cycle #0138: the blast radius of a cycle must also count the changes the
// cycle COMMITTED between the run's baseline commit and HEAD.
//
// Defect: computeBlastRadius() only looked at the UNCOMMITTED working tree
// (git diff + git diff --cached + untracked). The documented Hand flow is
// "commit the patch, then run `node index.js solidify`", so a committed cycle
// was recorded as {files: 0, lines: 0}. The Hub then refuses the capsule
// ("capsule_blast_radius_files_must_be_positive", HTTP 400 -> permanent, never
// retried) and isCapsuleBroadcastEligible() skips it, so the cycle knowledge
// never reaches the Hub.
//
// This test builds a THROWAWAY git repository in a temp dir: the evolver
// repository history is never touched.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { computeBlastRadius } = require('../src/gep/solidify');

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

// base commit (2 files) -> cycle commit (2 changed files + 1 new file)
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-committed-blast-'));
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
  const headSha = git(dir, ['rev-parse', 'HEAD']).trim();

  return { dir: dir, baseSha: baseSha, headSha: headSha };
}

describe('committed blast radius (cycle #0138)', function () {
  after(function () {
    for (const dir of tmpDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  it('counts the files a cycle COMMITTED between the baseline and HEAD', function () {
    const repo = makeRepo();

    // The pre-patch shape: a clean tree measures 0 files -> the defect.
    const legacy = computeBlastRadius({ repoRoot: repo.dir, baselineUntracked: [] });
    assert.equal(legacy.files, 0, 'without a baseline a committed cycle measures 0 files');
    assert.equal(legacy.lines, 0, 'without a baseline a committed cycle measures 0 lines');

    const blast = computeBlastRadius({
      repoRoot: repo.dir,
      baselineUntracked: [],
      baselineGitHead: repo.baseSha,
    });

    assert.ok(blast.files >= 2, 'the committed files must be counted, got ' + blast.files);
    assert.ok(blast.lines > 0, 'the committed churn must be counted, got ' + blast.lines);
    assert.ok(blast.changed_files.indexOf('src/one.js') >= 0, 'src/one.js must be in the changed files');
    assert.ok(blast.changed_files.indexOf('src/three.js') >= 0, 'src/three.js must be in the changed files');
  });

  it('still counts uncommitted changes and counts a file only once', function () {
    const repo = makeRepo();

    // One uncommitted (unstaged) edit + one untracked file.
    fs.writeFileSync(path.join(repo.dir, 'src', 'one.js'), 'module.exports = 1; // changed again\n');
    fs.writeFileSync(path.join(repo.dir, 'src', 'four.js'), 'module.exports = 4;\n');

    const blast = computeBlastRadius({
      repoRoot: repo.dir,
      baselineUntracked: [],
      baselineGitHead: repo.baseSha,
    });

    const ones = blast.changed_files.filter(f => f === 'src/one.js').length;
    assert.equal(ones, 1, 'a file in both the commit range and the working tree counts ONCE');
    assert.ok(blast.changed_files.indexOf('src/four.js') >= 0, 'the untracked file must still be counted');
    assert.ok(blast.files >= 3, 'committed + uncommitted files must all be counted, got ' + blast.files);
    assert.ok(blast.lines > 0, 'the churn must be counted, got ' + blast.lines);
  });

  it('falls back safely when the baseline is missing, invalid or unknown', function () {
    const repo = makeRepo();

    assert.doesNotThrow(function () {
      computeBlastRadius({ repoRoot: repo.dir, baselineUntracked: [] });
    }, 'a missing baseline must not throw');

    const invalid = computeBlastRadius({
      repoRoot: repo.dir,
      baselineUntracked: [],
      baselineGitHead: 'not a ref!!; rm -rf /',
    });
    assert.equal(invalid.files, 0, 'an invalid baseline must fall back to the legacy behaviour');

    const unknown = computeBlastRadius({
      repoRoot: repo.dir,
      baselineUntracked: [],
      baselineGitHead: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    });
    assert.equal(unknown.files, 0, 'an unknown baseline must fall back to the legacy behaviour');

    const same = computeBlastRadius({
      repoRoot: repo.dir,
      baselineUntracked: [],
      baselineGitHead: repo.headSha,
    });
    assert.equal(same.files, 0, 'a baseline equal to HEAD means no committed change');
  });
});
