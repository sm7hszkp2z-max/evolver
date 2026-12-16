#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Cycle #0134 validation: the Hub search must walk the repository tree ONCE
// per search, not once per candidate.
//
// Defect: src/gep/hubSearch.js -> selectBest() called isAssetLanded() for
// EVERY Hub candidate, and each of those calls ran its OWN full-tree scan
// (readdirSync + statSync + read + substring search) to find one asset id
// string. Measured on this host on 2026-12-17: 20 Hub candidates -> 20 full
// tree scans -> 666 ms out of 1723 ms of hubSearch latency (~39%).
//
// Fix: src/gep/stagnationGuard.js gained a batched landed-asset index
// (detectLandedAssets) that answers every id from ONE tree walk, and
// selectBest() calls it ONCE per search.
//
// This script proves, offline and deterministically (the tree walks are
// COUNTED through the scan hook, never timed):
//   1. a 20-candidate search performs exactly ONE tree walk;
//   2. the pre-patch shape (one scan per candidate) really was 20 walks;
//   3. the per-candidate verdicts are IDENTICAL to the pre-patch behaviour;
//   4. a planted asset id counts as landed in BOTH id forms;
//   5. a MENTION is not a landing (the guard source and the fixtures never
//      count);
//   6. a missing / unreadable root still fails open;
//   7. the selected asset does not change.
// ---------------------------------------------------------------------------

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const sg = require(path.join(REPO_ROOT, 'src', 'gep', 'stagnationGuard'));
const { selectBest } = require(path.join(REPO_ROOT, 'src', 'gep', 'hubSearch'));

const CANDIDATE_COUNT = 20;
const PLANTED_HEX = 'a'.repeat(64);
const PLANTED_ID = 'sha256:' + PLANTED_HEX;
const FRESH_HEX = 'b'.repeat(64);
const FRESH_ID = 'sha256:' + FRESH_HEX;
const GUARD_SOURCE_ID = 'sha256:e8b9eca2159a6bb09354917e6484f8999bad4e52179560bb7d8dd97d8e6734d5';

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
function tmpTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-landed-batch-val-'));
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

try {
  // --- 1 + 2: ONE tree walk for the whole search ---------------------------
  const emptyDir = tmpTree({ 'readme.txt': 'nothing landed here\n' });
  const candidates = [];
  for (let i = 0; i < CANDIDATE_COUNT; i++) candidates.push(candidate(i));

  let scans = 0;
  const selection = selectBest(candidates, 0.1, {
    excludeLanded: true,
    root: emptyDir,
    onScan: function () { scans += 1; }
  });
  check(
    'a ' + CANDIDATE_COUNT + '-candidate search walks the repository tree exactly ONCE',
    scans === 1,
    'walks=' + scans
  );
  check('nothing is landed in an empty tree', selection.eligible === CANDIDATE_COUNT && selection.skippedLanded === 0);

  let perCandidateScans = 0;
  for (const asset of candidates) {
    sg.detectRedundantAsset(asset.asset_id, {
      root: emptyDir,
      onScan: function () { perCandidateScans += 1; }
    });
  }
  check(
    'the pre-patch shape walked the tree once per candidate (' + CANDIDATE_COUNT + ' walks)',
    perCandidateScans === CANDIDATE_COUNT,
    'walks=' + perCandidateScans
  );
  console.log(
    '[INFO] tree walks for a ' + CANDIDATE_COUNT + '-candidate search: batched=' + scans +
    ' pre-patch=' + perCandidateScans
  );

  // --- 3: the verdicts did not change ---------------------------------------
  const plantedDir = tmpTree({
    'landed.txt': 'already landed: ' + PLANTED_ID + '\n',
    'landed-again.txt': 'also landed: ' + PLANTED_ID + '\n',
    'nested/deep/note.md': 'nothing here\n'
  });
  const ids = [];
  for (let i = 0; i < CANDIDATE_COUNT; i++) ids.push(i === 3 ? PLANTED_ID : candidateId(i));

  const batch = sg.detectLandedAssets(ids, { root: plantedDir });
  let verdictsMatch = true;
  let mismatch = null;
  for (const id of ids) {
    const single = sg.detectRedundantAsset(id, { root: plantedDir });
    const batched = batch.landed[id];
    if (!batched || batched.redundant !== single.redundant || batched.reason !== single.reason) {
      verdictsMatch = false;
      mismatch = id + ' single=' + JSON.stringify(single) + ' batched=' + JSON.stringify(batched);
      break;
    }
  }
  check('the batched verdicts are identical to the per-candidate verdicts', verdictsMatch, mismatch);
  check('exactly one candidate is landed', batch.landedIds.length === 1 && batch.landedIds[0] === PLANTED_ID);
  check('the planted id is landed', batch.landed[PLANTED_ID].redundant === true);
  check(
    'every file that carries the id is reported, not only the first one',
    batch.landed[PLANTED_ID].paths.length === 2,
    'paths=' + JSON.stringify(batch.landed[PLANTED_ID].paths)
  );
  check('an unplanted id is not landed', batch.landed[candidateId(0)].redundant === false);

  // --- 4: both id forms ------------------------------------------------------
  const bareDir = tmpTree({ 'bare.txt': PLANTED_HEX + '\n' });
  const bareSingle = sg.detectRedundantAsset(PLANTED_ID, { root: bareDir });
  check('the bare hex form counts as landed', bareSingle.redundant === true && bareSingle.reason === 'asset_already_present');
  const bareBatch = sg.detectLandedAssets([PLANTED_ID, PLANTED_HEX], { root: bareDir });
  check(
    'the batched index answers both the "sha256:<hex>" and the bare hex form',
    bareBatch.landed[PLANTED_ID].redundant === true && bareBatch.landed[PLANTED_HEX].redundant === true
  );
  const fullDir = tmpTree({ 'full.txt': PLANTED_ID + '\n' });
  check(
    'the bare hex id matches a file that carries the full "sha256:<hex>" form',
    sg.detectRedundantAsset(PLANTED_HEX, { root: fullDir }).redundant === true
  );
  check(
    'the batched index answers the bare hex id for a full-form file',
    sg.detectLandedAssets([PLANTED_HEX], { root: fullDir }).landed[PLANTED_HEX].redundant === true
  );

  // --- 5: a mention is not a landing -----------------------------------------
  const ledger = sg.detectRedundantAsset(GUARD_SOURCE_ID, { root: REPO_ROOT });
  check('the ledger really carries the cycle #0092 asset id', ledger.redundant === true);

  const ledgerFiles = [
    path.join(REPO_ROOT, 'assets', 'gep', 'capsules.json'),
    path.join(REPO_ROOT, 'assets', 'gep', 'events.jsonl')
  ];
  const mentionVerdict = sg.detectRedundantAsset(GUARD_SOURCE_ID, { root: REPO_ROOT, ignore: ledgerFiles });
  check(
    'a mention in the guard source / the test fixtures is not a landing',
    mentionVerdict.redundant === false,
    JSON.stringify(mentionVerdict.paths)
  );
  const mentionBatch = sg.detectLandedAssets([GUARD_SOURCE_ID], { root: REPO_ROOT, ignore: ledgerFiles });
  check(
    'the batched index does not count a mention either',
    mentionBatch.landed[GUARD_SOURCE_ID].redundant === false
  );
  const ignores = sg.defaultIgnorePaths();
  check(
    'the default ignore list covers the guard source and its fixtures',
    ignores.indexOf(path.join(REPO_ROOT, 'src', 'gep', 'stagnationGuard.js')) !== -1 &&
    ignores.indexOf(path.join(REPO_ROOT, 'test', 'stagnationGuard.test.js')) !== -1 &&
    ignores.indexOf(path.join(REPO_ROOT, 'test', 'hubSearchLandedAssets.test.js')) !== -1
  );

  // --- 6: fail open -----------------------------------------------------------
  const missing = path.join(os.tmpdir(), 'gep-landed-batch-val-missing-' + process.pid + '-' + Date.now());
  const missingSingle = sg.detectRedundantAsset(PLANTED_ID, { root: missing });
  check('a missing root fails open', missingSingle.redundant === false && missingSingle.reason === 'root_not_found');
  const missingBatch = sg.detectLandedAssets([PLANTED_ID], { root: missing });
  check(
    'a missing root fails open in the batched index too',
    !!missingBatch.landed[PLANTED_ID] && missingBatch.landed[PLANTED_ID].redundant === false
  );
  const notADir = path.join(tmpTree({ 'file.txt': 'not a directory\n' }), 'file.txt');
  const brokenSingle = sg.detectRedundantAsset(PLANTED_ID, { root: notADir });
  check('an unreadable root fails open', brokenSingle.redundant === false);
  const brokenBatch = sg.detectLandedAssets([PLANTED_ID], { root: notADir });
  check(
    'an unreadable root fails open in the batched index too',
    !!brokenBatch.landed[PLANTED_ID] && brokenBatch.landed[PLANTED_ID].redundant === false
  );
  const emptyId = sg.detectRedundantAsset('', { root: plantedDir });
  check('an empty id is still "no asset id"', emptyId.redundant === false && emptyId.reason === 'no_asset_id');

  // --- 7: the selected asset does not change ---------------------------------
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
  const picked = selectBest([landed, fresh], 0.5, { excludeLanded: true, root: plantedDir });
  check(
    'a landed candidate is still skipped and the next best is picked',
    picked.skippedLanded === 1 && picked.eligible === 1 && !!picked.pick && picked.pick.match.asset_id === FRESH_ID
  );
  const plain = selectBest([landed, fresh], 0.5, { root: plantedDir });
  check(
    'without the exclusion the highest scorer still wins',
    plain.pick && plain.pick.match.asset_id === PLANTED_ID && plain.skippedLanded === 0
  );
} finally {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
}

if (failures > 0) {
  console.error('[FAIL] validate-landed-asset-batch: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log('[SUCCESS] validate-landed-asset-batch: the landed-asset tree scan is batched into ONE walk per Hub search.');
process.exit(0);
