#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Cycle #0144 validation: the landed-asset scan must SEE the reuse ids that
// this repository recorded in its own GEP ledger.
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
// This script proves, offline and deterministically (reads are COUNTED,
// never timed):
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
// ---------------------------------------------------------------------------

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const sg = require(path.join(REPO_ROOT, 'src', 'gep', 'stagnationGuard'));
const ledgerModule = require(path.join(REPO_ROOT, 'src', 'gep', 'landedAssetLedger'));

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

let failures = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log('[PASS] ' + label);
    return true;
  }
  failures += 1;
  console.error('[FAIL] ' + label + (detail === undefined ? '' : ' -> ' + detail));
  return false;
}

const tmpDirs = [];
function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-landed-ledger-'));
  tmpDirs.push(dir);
  return dir;
}

/**
 * A temp repository tree whose GEP ledger carries the given reuse ids and
 * is BIGGER than the scan's 512 KB cap (so the tree walk skips it exactly
 * like the real ledger).
 */
function tmpTreeWithLedger(ids, opts) {
  const o = opts || {};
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
  if (o.oversized !== false && Buffer.byteLength(body) < OVERSIZED_LEDGER_BYTES) {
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

process.on('exit', function () {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  }
});

// ---------------------------------------------------------------------------
// 1. the landed-and-credited asset is now reported as landed
// ---------------------------------------------------------------------------
(function () {
  const verdict = sg.detectRedundantAsset(TARGET_ID, { root: REPO_ROOT });
  check(
    '(1) sha256:245fae82... is redundant (was: redundant=false / asset_not_found)',
    verdict.redundant === true,
    JSON.stringify(verdict)
  );
  check('(1) reason is asset_already_present', verdict.reason === 'asset_already_present', verdict.reason);
  check(
    '(1) paths include the GEP ledger file',
    Array.isArray(verdict.paths) && verdict.paths.indexOf(LEDGER_PATH) !== -1,
    JSON.stringify(verdict.paths)
  );
  // The id really is in the ledger (guards against a typo in this script).
  const raw = fs.readFileSync(LEDGER_PATH, 'utf8');
  check('(1) the ledger really carries the id', raw.indexOf(TARGET_ID) !== -1);
})();

// ---------------------------------------------------------------------------
// 2. the other 7 ledger-only reuse ids are detected too
// ---------------------------------------------------------------------------
(function () {
  const raw = fs.readFileSync(LEDGER_PATH, 'utf8');
  let allOk = true;
  const detail = [];
  for (const id of LEDGER_ONLY_IDS) {
    if (raw.indexOf(id) === -1) {
      allOk = false;
      detail.push(id + ' is not in the ledger at all');
      continue;
    }
    const verdict = sg.detectRedundantAsset(id, { root: REPO_ROOT });
    const ok = verdict.redundant === true
      && verdict.reason === 'asset_already_present'
      && Array.isArray(verdict.paths)
      && verdict.paths.indexOf(LEDGER_PATH) !== -1;
    if (!ok) {
      allOk = false;
      detail.push(id + ' -> ' + JSON.stringify(verdict));
    }
  }
  check('(2) all 7 ledger-only reuse ids are detected (ledger in paths)', allOk, detail.join(' | '));
})();

// ---------------------------------------------------------------------------
// 3. an id that was never landed is still "asset_not_found"
// ---------------------------------------------------------------------------
(function () {
  const verdict = sg.detectRedundantAsset(FRESH_ID, { root: REPO_ROOT });
  check('(3) a never-landed id is not redundant', verdict.redundant === false, JSON.stringify(verdict));
  check('(3) reason is asset_not_found', verdict.reason === 'asset_not_found', verdict.reason);
  check('(3) paths stay empty', Array.isArray(verdict.paths) && verdict.paths.length === 0, JSON.stringify(verdict.paths));
})();

// ---------------------------------------------------------------------------
// 4. every reason code is unchanged
// ---------------------------------------------------------------------------
(function () {
  const missingRoot = path.join(os.tmpdir(), 'gep-landed-ledger-missing-' + process.pid + '-' + Date.now());
  const missing = sg.detectRedundantAsset(FRESH_ID, { root: missingRoot });
  check('(4) root_not_found is preserved', missing.reason === 'root_not_found', missing.reason);

  const empty = sg.detectRedundantAsset('', { root: REPO_ROOT });
  check('(4) no_asset_id is preserved', empty.reason === 'no_asset_id', empty.reason);

  // A truncated scan still reports asset_not_found_scan_truncated.
  const tree = tmpTreeWithLedger([]);
  const truncated = sg.detectRedundantAsset(FRESH_ID, { root: tree.dir, maxFiles: 1 });
  check(
    '(4) asset_not_found_scan_truncated is preserved',
    truncated.reason === 'asset_not_found_scan_truncated',
    truncated.reason
  );

  const present = sg.detectRedundantAsset(TARGET_ID, { root: REPO_ROOT });
  check('(4) asset_already_present is preserved', present.reason === 'asset_already_present', present.reason);
})();

// ---------------------------------------------------------------------------
// 5. cache proof: two consecutive scans read the ledger ONCE; the cache is
//    invalidated when the ledger size or mtime changes
// ---------------------------------------------------------------------------
(function () {
  const tree = tmpTreeWithLedger([FRESH_ID]);
  ledgerModule.resetStats();
  ledgerModule.clearCache();

  const first = sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
  const afterFirst = ledgerModule.getStats();
  const second = sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
  const afterSecond = ledgerModule.getStats();

  check('(5) the ledger-backed id is landed', first.redundant === true, JSON.stringify(first));
  check('(5) the second scan gives the same verdict', second.redundant === true, JSON.stringify(second));
  check(
    '(5) the first scan read the ledger exactly ONCE',
    afterFirst.reads === 1,
    'reads=' + afterFirst.reads
  );
  check(
    '(5) the SECOND scan did NOT re-read the ledger (total reads still 1)',
    afterSecond.reads === 1,
    'reads=' + afterSecond.reads
  );
  check(
    '(5) the second scan was served from the cache',
    afterSecond.cacheHits === 1,
    JSON.stringify(afterSecond)
  );

  // Size change -> cache miss -> one more read.
  fs.appendFileSync(tree.ledgerPath, '{"type":"EvolutionEvent","id":"evt_extra","reused_asset_id":null}\n');
  sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
  check(
    '(5) a size change invalidates the cache (reads = 2)',
    ledgerModule.getStats().reads === 2,
    JSON.stringify(ledgerModule.getStats())
  );

  // mtime-only change -> cache miss -> one more read.
  const stat = fs.statSync(tree.ledgerPath);
  fs.utimesSync(tree.ledgerPath, stat.atime, new Date(stat.mtimeMs + 5000));
  sg.detectRedundantAsset(FRESH_ID, { root: tree.dir });
  check(
    '(5) an mtime change invalidates the cache (reads = 3)',
    ledgerModule.getStats().reads === 3,
    JSON.stringify(ledgerModule.getStats())
  );
})();

// ---------------------------------------------------------------------------
// 6. the scanned counter and the truncated flag are NOT changed by the
//    ledger read (the ledger is a SEPARATE source)
// ---------------------------------------------------------------------------
(function () {
  const tree = tmpTreeWithLedger([FRESH_ID]);
  const withLedger = sg.scanLandedAssets([FRESH_ID], { root: tree.dir });
  const withoutLedger = sg.scanLandedAssets([FRESH_ID], {
    root: tree.dir,
    ignore: [tree.ledgerPath]
  });
  check(
    '(6) the scanned counter is unchanged by the ledger read',
    withLedger.scanned === withoutLedger.scanned,
    withLedger.scanned + ' vs ' + withoutLedger.scanned
  );
  check(
    '(6) the truncated flag is unchanged by the ledger read',
    withLedger.truncated === withoutLedger.truncated,
    String(withLedger.truncated) + ' vs ' + String(withoutLedger.truncated)
  );
  check(
    '(6) the ledger-only id IS landed when the ledger is read',
    withLedger.landed[FRESH_ID].redundant === true,
    JSON.stringify(withLedger.landed[FRESH_ID])
  );
  check(
    '(6) the ledger-only id is NOT landed when the ledger is ignored',
    withoutLedger.landed[FRESH_ID].redundant === false,
    JSON.stringify(withoutLedger.landed[FRESH_ID])
  );
  check(
    '(6) the ignored scan reports asset_not_found',
    withoutLedger.landed[FRESH_ID].reason === 'asset_not_found',
    withoutLedger.landed[FRESH_ID].reason
  );
})();

// ---------------------------------------------------------------------------
// 7. a needle that straddles a chunk boundary is still found
// ---------------------------------------------------------------------------
(function () {
  const dir = tmpDir();
  const ledgerPath = path.join(dir, 'assets', 'gep', 'events.jsonl');
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const hex = 'd'.repeat(64);
  const field = '"reused_asset_id":"sha256:' + hex + '"';
  // The field starts at byte 58, so it straddles the 64-byte chunk boundary.
  const prefix = 'x'.repeat(58);
  fs.writeFileSync(ledgerPath, prefix + field + '\n' + 'y'.repeat(200));
  ledgerModule.clearCache();

  const verdict = sg.detectRedundantAsset('sha256:' + hex, { root: dir, ledgerChunkBytes: 64 });
  check(
    '(7) a needle straddling a chunk boundary is found',
    verdict.redundant === true && verdict.paths.indexOf(ledgerPath) !== -1,
    JSON.stringify(verdict)
  );
})();

// ---------------------------------------------------------------------------
// 8. a missing / unreadable / malformed ledger degrades to fail open
// ---------------------------------------------------------------------------
(function () {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'note.txt'), 'nothing here\n');
  let verdict = null;
  let threw = null;
  try {
    verdict = sg.detectRedundantAsset(FRESH_ID, { root: dir });
  } catch (err) {
    threw = err;
  }
  check('(8) a missing ledger does not throw', threw === null, String(threw));
  check('(8) a missing ledger degrades to asset_not_found', !!verdict && verdict.reason === 'asset_not_found', verdict && verdict.reason);

  // An unreadable ledger (a directory where the file should be).
  const brokenDir = tmpDir();
  fs.mkdirSync(path.join(brokenDir, 'assets', 'gep', 'events.jsonl'), { recursive: true });
  let brokenVerdict = null;
  let brokenThrew = null;
  try {
    brokenVerdict = sg.detectRedundantAsset(FRESH_ID, { root: brokenDir });
  } catch (err) {
    brokenThrew = err;
  }
  check('(8) an unreadable ledger does not throw', brokenThrew === null, String(brokenThrew));
  check(
    '(8) an unreadable ledger degrades to asset_not_found',
    !!brokenVerdict && brokenVerdict.reason === 'asset_not_found',
    brokenVerdict && brokenVerdict.reason
  );

  // A malformed ledger (garbage, no JSON at all).
  const malformedDir = tmpDir();
  fs.mkdirSync(path.join(malformedDir, 'assets', 'gep'), { recursive: true });
  fs.writeFileSync(path.join(malformedDir, 'assets', 'gep', 'events.jsonl'), 'not json at all {{{\n');
  let malformedVerdict = null;
  let malformedThrew = null;
  try {
    malformedVerdict = sg.detectRedundantAsset(FRESH_ID, { root: malformedDir });
  } catch (err) {
    malformedThrew = err;
  }
  check('(8) a malformed ledger does not throw', malformedThrew === null, String(malformedThrew));
  check(
    '(8) a malformed ledger degrades to asset_not_found',
    !!malformedVerdict && malformedVerdict.reason === 'asset_not_found',
    malformedVerdict && malformedVerdict.reason
  );
})();

console.log('');
if (failures === 0) {
  console.log('[VALIDATION OK] cycle #0144 -- the landed-asset scan sees the reuse ids recorded in the GEP ledger.');
} else {
  console.error('[VALIDATION FAILED] cycle #0144 -- ' + failures + ' assertion(s) failed.');
}
process.exit(failures === 0 ? 0 : 1);
