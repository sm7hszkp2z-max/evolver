// ---------------------------------------------------------------------------
// Regression test for GEP cycle #0144: the landed-asset scan could not see
// the reuse ids this repository recorded in its own GEP ledger.
//
// Defect: src/gep/stagnationGuard.js answered "is this Hub asset already
// landed in this repository?" by walking the tree and substring matching the
// asset id. The walk skips every file above DEFAULT_MAX_FILE_BYTES (512 KB).
// assets/gep/events.jsonl -- the GEP ledger, and the ONLY file in this
// repository above that cap -- is exactly where this repository records
// "reused_asset_id" for every Hub asset it landed. Measured on 2026-12-26:
//   detectRedundantAsset("sha256:245fae82...") -> { redundant: false,
//   reason: "asset_not_found", paths: [] } even though the ledger records
//   that exact id as a reuse (event evt_1796923053881, 2026-12-10).
//   8 of the 24 reuse ids in the ledger were invisible to the scan.
//
// Fix: src/gep/landedAssetLedger.js reads the ledger ONCE (bounded chunks
// with an overlap), caches the ids by (path, size, mtimeMs) and the guard
// merges them into the verdict.
//
// This test proves, offline and deterministically (reads are COUNTED, never
// timed):
//   1. the landed-and-credited asset is now reported as landed, with the
//      ledger file in its paths;
//   2. the other 7 ledger-only reuse ids are detected too;
//   3. an id that was never landed is still "asset_not_found";
//   4. every reason code is unchanged;
//   5. two consecutive scans read the ledger ONCE, and the cache is
//      invalidated when the ledger size or mtime changes;
//   6. the scanned counter and the truncated flag are NOT changed by the
//      ledger read;
//   7. a needle that straddles a chunk boundary is still found;
//   8. a missing / unreadable / malformed ledger degrades to fail open.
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
const ledgerModule = require('../src/gep/landedAssetLedger');

const LEDGER_PATH = path.join(REPO_ROOT, 'assets', 'gep', 'events.jsonl');

// The asset this repository landed on 2026-12-10 (event evt_1796923053881)
// and credited as a reuse. Its ONLY landing record is the oversized ledger.
const TARGET_ID = 'sha256:245fae82e9cc5d367720a63a7e0fffc6a5c7aa773bd287af909692b07ff63c1a';

// The other 7 reuse ids whose only landing record is the oversized ledger.
const LEDGER_ONLY_IDS = [
  'sha256:0066765ee17ca24c5eb3edffe98b2133a6d8b0f56ee11a383c3299ae0e2267df',
  'sha256:82086b9e50150608b17e6b0a75618b09bdaeaecc5693c6ac0605c828014e9376',
  'sha256:8ee194bf761e5fdbcb303d466c68e0aec02e0a8f6affac114693aef8ee72ee0a',
  'sha256:a949aaae9dbeda56afc610c92f0d92f496078e735d2a4fdda4e2a076c6bc84a2',
  'sha256:a9fb018ed0c6a7c55e144841f291a6d7292af5a28a56c01301a469a7de988243',
  'sha256:ad59c0f95c542338dd2c54a5154eec125dde106bfdba3966315b4d6f34f71d0c',
  'sha256:e4a6de34c1676c585f824a6eb027571b95a388d01cdc95025084198dd6182ecd'
];

// An id that was never landed anywhere.
const FRESH_ID = 'sha256:' + 'c'.repeat(64);

const OVERSIZED_LEDGER_BYTES = 600 * 1024;

const tmpDirs = [];

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-landed-ledger-test-'));
  tmpDirs.push(dir);
  return dir;
}

/**
 * A temp repository tree whose GEP ledger carries the given reuse ids and
 * is BIGGER than the scan's 512 KB cap (so the tree walk skips it exactly
 * like the real ledger).
 */
function tmpTreeWithLedger(ids) {
  const dir = tmpDir();
  const ledgerPath = path.join(dir, 'assets', 'gep', 'events.jsonl');
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const lines = [];
  for (const id of ids || []) {
    lines.push(JSON.stringify({
      type: 'EvolutionEvent',
      id: 'evt_test_' + String(id).slice(-8),
      source_type: 'reference',
      reused_asset_id: id,
      outcome: { status: 'success', score: 0.9 }
    }));
  }
  let body = lines.join('\n') + '\n';
  if (Buffer.byteLength(body) < OVERSIZED_LEDGER_BYTES) {
    body += 'x'.repeat(OVERSIZED_LEDGER_BYTES - Buffer.byteLength(body) + 16) + '\n';
  }
  fs.writeFileSync(ledgerPath, body);
  fs.writeFileSync(path.join(dir, 'note.txt'), 'nothing landed in here\n');
  // A few extra files so a scan with a small maxFiles really truncates.
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(dir, 'c.txt'), 'c\n');
  return { dir: dir, ledgerPath: ledgerPath };
}

after(function () {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
});

describe('cycle #0144 -- the landed-asset scan sees the reuse ids in the GEP ledger', function () {
  it('(a) the landed-and-credited asset is reported as landed', function () {
    const verdict = sg.detectRedundantAsset(TARGET_ID, { root: REPO_ROOT });
    assert.equal(verdict.redundant, true, 'the asset landed on 2026-12-10 must be redundant now');
    assert.equal(verdict.reason, 'asset_already_present');
    assert.ok(
      verdict.paths.indexOf(LEDGER_PATH) !== -1,
      'expected the GEP ledger in the paths, got: ' + JSON.stringify(verdict.paths)
    );
  });

  it('(b) every ledger-only reuse id is detected', function () {
    const raw = fs.readFileSync(LEDGER_PATH, 'utf8');
    for (const id of LEDGER_ONLY_IDS) {
      assert.ok(raw.indexOf(id) !== -1, 'fixture ' + id + ' must really be in the ledger');
      const verdict = sg.detectRedundantAsset(id, { root: REPO_ROOT });
      assert.equal(verdict.redundant, true, id + ' must be reported as landed');
      assert.equal(verdict.reason, 'asset_already_present', id);
      assert.ok(verdict.paths.indexOf(LEDGER_PATH) !== -1, id + ' must carry the ledger path');
    }
  });

  it('(c) an id that was never landed is still asset_not_found', function () {
    const verdict = sg.detectRedundantAsset(FRESH_ID, { root: REPO_ROOT });
    assert.equal(verdict.redundant, false);
    assert.equal(verdict.reason, 'asset_not_found');
    assert.deepEqual(verdict.paths, []);
  });

  it('(d) every reason code is unchanged', function () {
    const missingRoot = path.join(os.tmpdir(), 'gep-landed-ledger-test-missing-' + process.pid + '-' + Date.now());
    assert.equal(sg.detectRedundantAsset(FRESH_ID, { root: missingRoot }).reason, 'root_not_found');
    assert.equal(sg.detectRedundantAsset('', { root: REPO_ROOT }).reason, 'no_asset_id');

    const tree = tmpTreeWithLedger([]);
    const truncated = sg.detectRedundantAsset(FRESH_ID, { root: tree.dir, maxFiles: 1 });
    assert.equal(truncated.reason, 'asset_not_found_scan_truncated');

    const present = sg.detectRedundantAsset(TARGET_ID, { root: REPO_ROOT });
    assert.equal(present.reason, 'asset_already_present');
  });

  it('(e) two consecutive scans read the ledger ONCE (cache proof)', function () {
    const tree = tmpTreeWithLedger([FRESH_ID]);
    ledgerModule.resetStats();
    ledgerModule.clearCache();

    const first = sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
    const afterFirst = ledgerModule.getStats();
    const second = sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
    const afterSecond = ledgerModule.getStats();

    assert.equal(first.redundant, true);
    assert.equal(second.redundant, true);
    assert.equal(afterFirst.reads, 1, 'the first scan reads the ledger once');
    assert.equal(afterSecond.reads, 1, 'the SECOND scan must NOT re-read the ledger');
    assert.equal(afterSecond.cacheHits, 1, 'the second scan is served from the cache');
  });

  it('(f) the cache is invalidated when the ledger size or mtime changes', function () {
    const tree = tmpTreeWithLedger([FRESH_ID]);
    ledgerModule.resetStats();
    ledgerModule.clearCache();

    sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
    assert.equal(ledgerModule.getStats().reads, 1);

    fs.appendFileSync(tree.ledgerPath, '{"type":"EvolutionEvent","id":"evt_extra","reused_asset_id":null}\n');
    sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
    assert.equal(ledgerModule.getStats().reads, 2, 'a size change must invalidate the cache');

    const stat = fs.statSync(tree.ledgerPath);
    fs.utimesSync(tree.ledgerPath, stat.atime, new Date(stat.mtimeMs + 5000));
    sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
    assert.equal(ledgerModule.getStats().reads, 3, 'an mtime change must invalidate the cache');
  });

  it('(g) the scanned counter and the truncated flag are NOT changed by the ledger read', function () {
    const tree = tmpTreeWithLedger([FRESH_ID]);
    const withLedger = sg.scanLandedAssets([FRESH_ID], { root: tree.dir });
    const withoutLedger = sg.scanLandedAssets([FRESH_ID], {
      root: tree.dir,
      ignore: [tree.ledgerPath]
    });
    assert.equal(withLedger.scanned, withoutLedger.scanned, 'the ledger read must not inflate the scanned counter');
    assert.equal(withLedger.truncated, withoutLedger.truncated, 'the ledger read must not change the truncated flag');
    assert.equal(withLedger.landed[FRESH_ID].redundant, true);
    assert.equal(withoutLedger.landed[FRESH_ID].redundant, false);
    assert.equal(withoutLedger.landed[FRESH_ID].reason, 'asset_not_found');
  });

  it('(h) a needle that straddles a chunk boundary is still found', function () {
    const dir = tmpDir();
    const ledgerPath = path.join(dir, 'assets', 'gep', 'events.jsonl');
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const hex = 'd'.repeat(64);
    const field = '"reused_asset_id":"sha256:' + hex + '"';
    // The field starts at byte 58, so it straddles the 64-byte chunk boundary.
    fs.writeFileSync(ledgerPath, 'x'.repeat(58) + field + '\n' + 'y'.repeat(200));
    ledgerModule.clearCache();

    const verdict = sg.detectRedundantAsset('sha256:' + hex, { root: dir, ledgerChunkBytes: 64 });
    assert.equal(verdict.redundant, true, 'a boundary-straddling needle must not be missed');
    assert.ok(verdict.paths.indexOf(ledgerPath) !== -1);
  });

  it('(i) a missing / unreadable / malformed ledger degrades to fail open', function () {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'note.txt'), 'nothing here\n');
    const missing = sg.detectRedundantAsset(FRESH_ID, { root: dir });
    assert.equal(missing.reason, 'asset_not_found');
    assert.equal(missing.redundant, false);

    const brokenDir = tmpDir();
    fs.mkdirSync(path.join(brokenDir, 'assets', 'gep', 'events.jsonl'), { recursive: true });
    const broken = sg.detectRedundantAsset(FRESH_ID, { root: brokenDir });
    assert.equal(broken.reason, 'asset_not_found');
    assert.equal(broken.redundant, false);

    const malformedDir = tmpDir();
    fs.mkdirSync(path.join(malformedDir, 'assets', 'gep'), { recursive: true });
    fs.writeFileSync(path.join(malformedDir, 'assets', 'gep', 'events.jsonl'), 'not json at all {{{\n');
    const malformed = sg.detectRedundantAsset(FRESH_ID, { root: malformedDir });
    assert.equal(malformed.reason, 'asset_not_found');
    assert.equal(malformed.redundant, false);
  });

  it('(j) the guard source and the new fixtures are still ignored (a mention is not a landing)', function () {
    const ignores = sg.defaultIgnorePaths();
    assert.ok(ignores.indexOf(path.join(REPO_ROOT, 'test', 'landedAssetLedger.test.js')) !== -1);
    assert.ok(ignores.indexOf(path.join(REPO_ROOT, 'validation', 'validate-landed-asset-ledger.js')) !== -1);
  });
});
