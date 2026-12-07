// ---------------------------------------------------------------------------
// Regression test for GEP cycle #0121.
//
// Defect: the Hub search-first path kept re-selecting a Hub asset this
// repository had already landed. One generic asset
// (sha256:52094b9f...) was matched and re-landed on 16 consecutive cycles, so
// every cycle was an empty cycle and the stagnation plateau metric never
// moved.
//
// Fix: src/gep/hubSearch.js now excludes candidates whose asset_id is already
// present in the tree. "Already landed" is answered by the stagnation guard's
// own scanner (detectRedundantAsset), so there is exactly one source of truth.
//
// This file is a NEW test file. No existing assertion is weakened, deleted or
// skipped by it.
// ---------------------------------------------------------------------------

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { pickBestMatch, selectBest, hubSearch } = require('../src/gep/hubSearch');
const { detectRedundantAsset } = require('../src/gep/stagnationGuard');

// The generic Hub asset that was matched and re-landed on 16 consecutive
// cycles. It really exists in this repository's ledger: assets/gep/genes.json,
// assets/gep/capsules.json and assets/gep/events.jsonl all carry it.
const LANDED_ID = 'sha256:52094b9fe9d1cc2f5506103a130681287dfb8739b1da37b048d05ca58a80d44a';
const FRESH_ID = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
const FRESH_ID_2 = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';

const REPO_ROOT = path.resolve(__dirname, '..');

// score = confidence * min(max(success_streak, 1), 5) * (reputation / 100)
const HIGH_SCORER = {
  asset_id: LANDED_ID,
  asset_type: 'capsule',
  status: 'promoted',
  confidence: 0.95,
  success_streak: 5,
  reputation_score: 100
}; // score 4.75

const LOW_SCORER = {
  asset_id: FRESH_ID,
  asset_type: 'capsule',
  status: 'promoted',
  confidence: 0.9,
  success_streak: 1,
  reputation_score: 100
}; // score 0.90

let signalCounter = 0;
function uniqueSignals(tag) {
  signalCounter += 1;
  return ['hub-landed-assets-' + tag + '-' + process.pid + '-' + Date.now() + '-' + signalCounter];
}

function tmpTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-hub-landed-'));
  Object.keys(files).forEach(function (rel) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, files[rel], 'utf8');
  });
  return dir;
}

// A minimal fake Hub: POST /a2a/fetch answers the search phase with the full
// candidate list and the fetch phase with only the requested asset ids.
function startFakeHub(initialResults) {
  let results = initialResults;
  const server = http.createServer(function (req, res) {
    let body = '';
    req.on('data', function (chunk) { body += chunk; });
    req.on('end', function () {
      let payload = { results: results };
      try {
        const msg = JSON.parse(body);
        const ids = msg && msg.payload && Array.isArray(msg.payload.asset_ids)
          ? msg.payload.asset_ids
          : null;
        if (ids) {
          payload = {
            results: results.filter(function (r) { return ids.indexOf(r.asset_id) !== -1; })
          };
        }
      } catch (_) { /* malformed body -> answer with the full list */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ payload: payload }));
    });
  });
  return new Promise(function (resolve) {
    server.listen(0, '127.0.0.1', function () {
      resolve({
        url: 'http://127.0.0.1:' + server.address().port,
        close: function () { return new Promise(function (done) { server.close(done); }); }
      });
    });
  });
}

describe('hubSearch -- already-landed Hub assets are excluded from reuse (cycle #0121)', () => {
  const hubs = [];
  const prevHubUrl = process.env.A2A_HUB_URL;

  after(async function () {
    for (const hub of hubs) await hub.close();
    if (prevHubUrl === undefined) delete process.env.A2A_HUB_URL;
    else process.env.A2A_HUB_URL = prevHubUrl;
  });

  it('(a) skips a landed candidate and reuses a candidate that is not landed', async function () {
    const hub = await startFakeHub([HIGH_SCORER, LOW_SCORER]);
    hubs.push(hub);
    process.env.A2A_HUB_URL = hub.url;

    const root = tmpTree({ 'already-landed.txt': 'asset ' + LANDED_ID + ' was landed here\n' });
    const res = await hubSearch(uniqueSignals('a'), { root: root, threshold: 0.5, timeoutMs: 5000 });

    assert.equal(res.hit, true, 'expected a hit for the candidate that is NOT landed');
    assert.equal(res.asset_id, FRESH_ID, 'the already-landed candidate must not be selected');
    assert.equal(res.match.asset_id, FRESH_ID);
  });

  it('(b) reports a miss when every candidate is already landed', async function () {
    const hub = await startFakeHub([HIGH_SCORER, LOW_SCORER]);
    hubs.push(hub);
    process.env.A2A_HUB_URL = hub.url;

    const root = tmpTree({
      'landed-a.txt': LANDED_ID + '\n',
      'landed-b.txt': FRESH_ID + '\n'
    });
    const res = await hubSearch(uniqueSignals('b'), { root: root, threshold: 0.5, timeoutMs: 5000 });

    assert.equal(res.hit, false, 'an all-landed candidate set must be a MISS, not a reuse');
    assert.equal(res.reason, 'all_candidates_already_landed');
    assert.equal(res.asset_id, undefined, 'a miss must never fabricate a reused asset id');
    assert.equal(res.skipped_landed, 2);
  });

  it('(c) keeps the previous behaviour when nothing is landed', async function () {
    // No opts at all -> today's behaviour: the highest scorer still wins.
    const pick = pickBestMatch([HIGH_SCORER, LOW_SCORER], 0.5);
    assert.ok(pick, 'pickBestMatch must still return a match');
    assert.equal(pick.match.asset_id, LANDED_ID, 'the highest scorer must still win');
    assert.equal(pick.score, 4.75);

    // End to end with an empty tree: nothing is landed, so the highest scorer
    // is still selected.
    const hub = await startFakeHub([HIGH_SCORER, LOW_SCORER]);
    hubs.push(hub);
    process.env.A2A_HUB_URL = hub.url;

    const root = tmpTree({ 'readme.txt': 'nothing landed here\n' });
    const res = await hubSearch(uniqueSignals('c'), { root: root, threshold: 0.5, timeoutMs: 5000 });
    assert.equal(res.hit, true);
    assert.equal(res.asset_id, LANDED_ID, 'the highest scorer must still win end to end');
  });

  it('(d) fails open when the landed-asset scan cannot run', async function () {
    const hub = await startFakeHub([HIGH_SCORER, LOW_SCORER]);
    hubs.push(hub);
    process.env.A2A_HUB_URL = hub.url;

    const missingRoot = path.join(os.tmpdir(), 'gep-hub-landed-missing-' + Date.now());
    const res = await hubSearch(uniqueSignals('d'), { root: missingRoot, threshold: 0.5, timeoutMs: 5000 });
    assert.equal(res.hit, true, 'a broken scan must not make the Hub search fatal');
    assert.equal(res.asset_id, LANDED_ID);
  });

  it('(e) the real ledger really carries the re-landed asset id', function () {
    const verdict = detectRedundantAsset(LANDED_ID, { root: REPO_ROOT, ignore: [__filename] });
    assert.equal(verdict.redundant, true, 'the fixture id must exist in the local ledger');
    assert.ok(
      verdict.paths.some(function (p) { return /assets[\\/]gep[\\/]genes\.json$/.test(p); }),
      'expected a hit in assets/gep/genes.json, got: ' + JSON.stringify(verdict.paths)
    );

    // The same scan, applied to the selection, skips that candidate.
    const selection = selectBest([HIGH_SCORER, LOW_SCORER], 0.5, {
      excludeLanded: true,
      root: REPO_ROOT,
      ignore: [__filename]
    });
    assert.equal(selection.skippedLanded, 1);
    assert.equal(selection.eligible, 1);
    assert.ok(selection.pick);
    assert.equal(selection.pick.match.asset_id, FRESH_ID);
  });
});
