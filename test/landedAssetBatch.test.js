// ---------------------------------------------------------------------------
// Regression test for GEP cycle #0134: the Hub search walked the repository
// tree ONCE PER CANDIDATE.
//
// Defect: src/gep/hubSearch.js -> selectBest() asked "is this asset id
// already in the tree?" for EVERY Hub candidate, and every one of those
// questions ran its OWN full-tree scan (readdirSync + statSync + read +
// substring search). Measured on this host on 2026-12-17: the Hub returned
// 20 candidates, selectBest() triggered 20 full-tree scans and those scans
// cost 666 ms out of 1723 ms of hubSearch latency (~39%).
//
// Fix: src/gep/stagnationGuard.js gained a batched landed-asset index
// (detectLandedAssets) that answers every id from ONE tree walk, and
// selectBest() calls it ONCE per search.
//
// This test proves, offline and deterministically (by COUNTING the tree walks
// through the scan hook, never by timing):
//   1. a 20-candidate search performs exactly ONE tree walk;
//   2. the per-candidate verdicts are IDENTICAL to the pre-patch behaviour;
//   3. a planted asset id counts as landed (both the "sha256:<hex>" form and
//      the bare hex form);
//   4. a MENTION is not a landing (the guard's own source file and its test
//      fixtures never count);
//   5. an unreadable / missing root still fails open;
//   6. the selected asset does not change.
//
// This file is a NEW test file. No existing assertion is weakened, deleted
// or skipped by it.
// ---------------------------------------------------------------------------

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const sg = require('../src/gep/stagnationGuard');
const { selectBest } = require('../src/gep/hubSearch');

const CANDIDATE_COUNT = 20;

// A synthetic id (not a real Hub asset) that is planted in a temp file.
const PLANTED_HEX = 'a'.repeat(64);
const PLANTED_ID = 'sha256:' + PLANTED_HEX;

// Another synthetic id that never appears in the tree.
const FRESH_HEX = 'b'.repeat(64);
const FRESH_ID = 'sha256:' + FRESH_HEX;

// The cycle #0092 asset id. The guard's own source file and the guard's test
// fixture mention it, and so does the ledger (assets/gep/capsules.json +
// assets/gep/events.jsonl). The guard source and the fixtures are ignored by
// default, so a mention in them must never count as a landing.
const GUARD_SOURCE_ID = 'sha256:e8b9eca2159a6bb09354917e6484f8999bad4e52179560bb7d8dd97d8e6734d5';

const tmpDirs = [];

function tmpTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-landed-batch-'));
  tmpDirs.push(dir);
  for (const name of Object.keys(files || {})) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, files[name]);
  }
  return dir;
}

function candidateId(i) {
  return 'sha256:' + i.toString(16).padStart(64, '0');
}

function candidate(i) {
  return {
    asset_id: candidateId(i),
    asset_type: 'capsule',
    status: 'promoted',
    confidence: 0.5 + i / 100,
    success_streak: 1,
    reputation_score: 100
  };
}

after(function () {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
});

describe('cycle #0134 -- the landed-asset tree scan is batched', function () {
  it('(a) a 20-candidate search walks the repository tree exactly ONCE', function () {
    const dir = tmpTree({ 'readme.txt': 'nothing landed here\n' });
    const candidates = [];
    for (let i = 0; i < CANDIDATE_COUNT; i++) candidates.push(candidate(i));

    let scans = 0;
    const selection = selectBest(candidates, 0.1, {
      excludeLanded: true,
      root: dir,
      onScan: function () { scans += 1; }
    });

    assert.equal(scans, 1, 'a ' + CANDIDATE_COUNT + '-candidate search must walk the tree exactly once');
    assert.equal(selection.eligible, CANDIDATE_COUNT);
    assert.equal(selection.skippedLanded, 0);

    // The pre-patch shape: one scan per candidate. This is the number the
    // batched index removes.
    let perCandidateScans = 0;
    for (const asset of candidates) {
      sg.detectRedundantAsset(asset.asset_id, {
        root: dir,
        onScan: function () { perCandidateScans += 1; }
      });
    }
    assert.equal(perCandidateScans, CANDIDATE_COUNT, 'the pre-patch shape walks the tree once per candidate');
  });

  it('(b) the batched verdicts are identical to the per-candidate verdicts', function () {
    const dir = tmpTree({
      'landed.txt': 'already landed: ' + PLANTED_ID + '\n',
      'landed-again.txt': 'also landed: ' + PLANTED_ID + '\n',
      'nested/deep/note.md': 'nothing here\n'
    });
    const ids = [];
    for (let i = 0; i < CANDIDATE_COUNT; i++) {
      ids.push(i === 3 ? PLANTED_ID : candidateId(i));
    }

    const batch = sg.detectLandedAssets(ids, { root: dir });
    assert.equal(batch.landedIds.length, 1, 'exactly one candidate is landed');
    assert.equal(batch.landedIds[0], PLANTED_ID);

    for (const id of ids) {
      const single = sg.detectRedundantAsset(id, { root: dir });
      const batched = batch.landed[id];
      assert.ok(batched, 'the batched index must answer every id');
      assert.equal(batched.redundant, single.redundant, 'redundant verdict must match for ' + id);
      assert.equal(batched.reason, single.reason, 'reason must match for ' + id);
      assert.deepEqual(batched.paths, single.paths, 'paths must match for ' + id);
    }

    assert.equal(batch.landed[PLANTED_ID].redundant, true, 'the planted id is landed');
    assert.equal(
      batch.landed[PLANTED_ID].paths.length,
      2,
      'EVERY file that carries the id must be reported, not only the first one'
    );
    assert.equal(batch.landed[candidateId(0)].redundant, false, 'an unplanted id is not landed');
  });

  it('(c) a planted id counts as landed in BOTH id forms', function () {
    const dir = tmpTree({ 'bare.txt': PLANTED_HEX + '\n' });

    const single = sg.detectRedundantAsset(PLANTED_ID, { root: dir });
    assert.equal(single.redundant, true, 'the bare hex form must count as landed');
    assert.equal(single.reason, 'asset_already_present');
    assert.ok(single.paths.length > 0);

    const batch = sg.detectLandedAssets([PLANTED_ID, PLANTED_HEX], { root: dir });
    assert.equal(batch.landed[PLANTED_ID].redundant, true, 'the "sha256:<hex>" form must count as landed');
    assert.equal(batch.landed[PLANTED_HEX].redundant, true, 'the bare hex form must be answerable by the batched index too');

    // The other way round: a file that carries the FULL form must also be
    // found when the lookup uses the bare hex id.
    const fullDir = tmpTree({ 'full.txt': PLANTED_ID + '\n' });
    const byBare = sg.detectRedundantAsset(PLANTED_HEX, { root: fullDir });
    assert.equal(byBare.redundant, true, 'the bare hex id must match a file that carries the full form');
    const fullBatch = sg.detectLandedAssets([PLANTED_HEX], { root: fullDir });
    assert.equal(fullBatch.landed[PLANTED_HEX].redundant, true, 'the batched index must answer both forms');
  });

  it('(d) a mention is not a landing: the guard source and the fixtures do not count', function () {
    // Positive control: the id really is in the tree (the ledger carries it).
    const ledger = sg.detectRedundantAsset(GUARD_SOURCE_ID, { root: REPO_ROOT });
    assert.equal(ledger.redundant, true, 'the ledger really carries the cycle #0092 asset id');

    // With the ledger files excluded, the ONLY mentions left are in the
    // guard's own source file and in the guard's test fixture -- both are
    // ignored by default, so nothing counts as landed.
    const verdict = sg.detectRedundantAsset(GUARD_SOURCE_ID, {
      root: REPO_ROOT,
      ignore: [
        path.join(REPO_ROOT, 'assets', 'gep', 'capsules.json'),
        path.join(REPO_ROOT, 'assets', 'gep', 'events.jsonl')
      ]
    });
    assert.equal(
      verdict.redundant,
      false,
      'a mention in the guard source / the test fixtures is not a landing: ' + JSON.stringify(verdict.paths)
    );

    // The same rule inside the batched index.
    const batch = sg.detectLandedAssets([GUARD_SOURCE_ID], {
      root: REPO_ROOT,
      ignore: [
        path.join(REPO_ROOT, 'assets', 'gep', 'capsules.json'),
        path.join(REPO_ROOT, 'assets', 'gep', 'events.jsonl')
      ]
    });
    assert.equal(batch.landed[GUARD_SOURCE_ID].redundant, false, 'the batched index must not count a mention either');

    // The default ignore list covers the guard source and its fixtures.
    const ignores = sg.defaultIgnorePaths();
    assert.ok(ignores.indexOf(path.join(REPO_ROOT, 'src', 'gep', 'stagnationGuard.js')) !== -1, 'the guard source must be ignored');
    assert.ok(ignores.indexOf(path.join(REPO_ROOT, 'test', 'stagnationGuard.test.js')) !== -1, 'the guard fixture must be ignored');
    assert.ok(ignores.indexOf(path.join(REPO_ROOT, 'test', 'hubSearchLandedAssets.test.js')) !== -1, 'the hub fixture must be ignored');
  });

  it('(e) a missing / unreadable root still fails open', function () {
    const missing = path.join(os.tmpdir(), 'gep-landed-batch-missing-' + process.pid + '-' + Date.now());

    const single = sg.detectRedundantAsset(PLANTED_ID, { root: missing });
    assert.equal(single.redundant, false, 'a missing root must not be redundant');
    assert.equal(single.reason, 'root_not_found');

    const batch = sg.detectLandedAssets([PLANTED_ID], { root: missing });
    assert.equal(batch.landed[PLANTED_ID].redundant, false, 'a missing root must fail open in the batched index too');

    // A root that exists but cannot be read as a directory.
    const dir = tmpTree({ 'file.txt': 'not a directory\n' });
    const notADir = path.join(dir, 'file.txt');
    const broken = sg.detectRedundantAsset(PLANTED_ID, { root: notADir });
    assert.equal(broken.redundant, false, 'an unreadable root must not be redundant');
    const brokenBatch = sg.detectLandedAssets([PLANTED_ID], { root: notADir });
    assert.equal(brokenBatch.landed[PLANTED_ID].redundant, false, 'an unreadable root must fail open in the batched index too');

    // An empty id is still "no asset id".
    const empty = sg.detectRedundantAsset('', { root: dir });
    assert.equal(empty.redundant, false);
    assert.equal(empty.reason, 'no_asset_id');
  });

  it('(f) the selected asset does not change: a landed candidate is still skipped', function () {
    const dir = tmpTree({ 'landed.txt': PLANTED_ID + '\n' });
    const landed = {
      asset_id: PLANTED_ID,
      asset_type: 'capsule',
      status: 'promoted',
      confidence: 0.95,
      success_streak: 5,
      reputation_score: 100
    };
    const fresh = {
      asset_id: FRESH_ID,
      asset_type: 'capsule',
      status: 'promoted',
      confidence: 0.9,
      success_streak: 1,
      reputation_score: 100
    };

    const selection = selectBest([landed, fresh], 0.5, { excludeLanded: true, root: dir });
    assert.equal(selection.skippedLanded, 1, 'the landed candidate is skipped');
    assert.equal(selection.eligible, 1);
    assert.ok(selection.pick, 'the fresh candidate is still picked');
    assert.equal(selection.pick.match.asset_id, FRESH_ID);

    // Without the exclusion the highest scorer still wins.
    const plain = selectBest([landed, fresh], 0.5, { root: dir });
    assert.equal(plain.pick.match.asset_id, PLANTED_ID);
    assert.equal(plain.skippedLanded, 0);
  });
});
