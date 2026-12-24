#!/usr/bin/env node
'use strict';
// ---------------------------------------------------------------------------
// Validate the Hub telemetry ok flag and the bounded metrics read
// (EvoMap GEP cycle #0143).
//
// SELF-PROVISIONING: every fixture is built inside this script, in a temp
// dir. The behavioural assertions never touch live repo data and never
// depend on a hard-coded snapshot that can rot (the cycle #0141 lesson:
// a stale data precondition made the whole cycle roll back).
//
//   A. the telemetry ok flag follows the HTTP status
//      A1. 404 -> ok:false, status 404
//      A2. 422 -> ok:false, status 422
//      A3. 200 -> ok:true,  status 200
//      A4. a response without a status -> ok:true (unchanged)
//   B. the retry policy is untouched
//      B1. a 4xx is not retried (attempts stay 1) and does not trip the
//          circuit breaker
//      B2. a 5xx is still retried and still throws httpError
//   C. the metrics read honours its limit
//      C1. 1000 rows + limit 200 -> exactly the last 200 rows, oldest-first
//      C2. the bytes read stay bounded (independent of the file size)
//      C3. a malformed line is skipped, never fatal
//   D. the asset files keep their shape
//      D1. assets/gep/capsules.json and assets/gep/genes.json parse as JSON
//          OBJECTS (never a bare array)
//      D2. every line of assets/gep/events.jsonl is valid JSON
// ---------------------------------------------------------------------------

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const retry = require(path.join(repoRoot, 'src', 'gep', 'retry'));
const metrics = require(path.join(repoRoot, 'src', 'gep', 'metrics'));

let failures = 0;
let checks = 0;
function check(name, condition, detail) {
  checks += 1;
  if (condition) {
    console.log('[PASS] ' + name);
    return true;
  }
  failures += 1;
  console.error('[FAIL] ' + name + (detail ? ' -- ' + detail : ''));
  return false;
}

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    statusText: 'FAKE ' + status,
    headers: { get: function () { return null; } },
    text: function () { return Promise.resolve(body || ''); },
    json: function () { return Promise.resolve(body ? JSON.parse(body) : null); },
  };
}

async function callWithFake(url, status, body, extra) {
  const options = {
    fetchImpl: function () { return Promise.resolve(fakeResponse(status, body)); },
    onComplete: function (info) { callWithFake.last = info; },
    onRetry: function () {},
    sleep: function () { return Promise.resolve(); },
    random: function () { return 0; },
    attempts: 3,
  };
  const opts = extra || {};
  Object.keys(opts).forEach(function (k) { options[k] = opts[k]; });
  callWithFake.calls = 0;
  const counting = options.fetchImpl;
  options.fetchImpl = function () { callWithFake.calls += 1; return counting.apply(null, arguments); };
  let thrown = null;
  let response = null;
  try {
    response = await retry.fetchWithRetry(url, {}, options);
  } catch (err) {
    thrown = err;
  }
  return { info: callWithFake.last, calls: callWithFake.calls, thrown: thrown, response: response };
}

function fixtureRows(count, origin, offsetMs) {
  const rows = [];
  const base = Date.UTC(2026, 0, 1) + (offsetMs || 0);
  for (let i = 0; i < count; i++) {
    rows.push({
      at: new Date(base + i * 1000).toISOString(),
      label: 'hub_review',
      duration_ms: i,
      status: 200,
      retry_count: 0,
      ok: true,
      error: null,
      origin: origin || 'production',
      n: i,
    });
  }
  return rows;
}

function writeRowsFile(file, rows, trailing) {
  const lines = rows.map(function (r) { return JSON.stringify(r); });
  let text = lines.join('\n') + '\n';
  if (trailing) text += trailing;
  fs.writeFileSync(file, text);
}

async function main() {
  console.log('=== A. the telemetry ok flag follows the HTTP status ===');

  const r404 = await callWithFake('https://validate-404.example/x', 404, '{"error":"not found"}');
  check('a 404 is reported with ok:false', r404.info && r404.info.ok === false,
    'got ok=' + (r404.info && r404.info.ok));
  check('a 404 is reported with status 404', r404.info && r404.info.status === 404,
    'got status=' + (r404.info && r404.info.status));

  const r422 = await callWithFake('https://validate-422.example/x', 422, '{"error":"invalid"}');
  check('a 422 is reported with ok:false', r422.info && r422.info.ok === false,
    'got ok=' + (r422.info && r422.info.ok));
  check('a 422 is reported with status 422', r422.info && r422.info.status === 422,
    'got status=' + (r422.info && r422.info.status));

  const r200 = await callWithFake('https://validate-200.example/x', 200, '{"ok":true}');
  check('a 200 is still reported with ok:true', r200.info && r200.info.ok === true,
    'got ok=' + (r200.info && r200.info.ok));
  check('a 200 is still reported with status 200', r200.info && r200.info.status === 200,
    'got status=' + (r200.info && r200.info.status));

  const noStatus = [];
  await retry.fetchWithRetry('https://validate-nostatus.example/x', {}, {
    fetchImpl: function () { return Promise.resolve({ text: function () { return Promise.resolve(''); } }); },
    onComplete: function (info) { noStatus.push(info); },
    sleep: function () { return Promise.resolve(); },
    random: function () { return 0; },
  });
  check('a response without a status stays ok:true',
    noStatus.length === 1 && noStatus[0].ok === true,
    'got ' + JSON.stringify(noStatus[0] || null));

  console.log('=== B. the retry policy is untouched ===');

  retry.resetCircuitBreaker();
  const r4xx = await callWithFake('https://validate-4xx.example/x', 404, '{"error":"nope"}',
    { circuitThreshold: 1 });
  check('a 4xx is not retried (attempts stay 1)', r4xx.calls === 1, 'calls=' + r4xx.calls);
  const breaker = retry.getCircuitState('validate-4xx.example');
  check('a 4xx does not trip the circuit breaker',
    breaker && breaker.state === 'closed' && breaker.failures === 0,
    'breaker=' + JSON.stringify(breaker));
  retry.resetCircuitBreaker();

  const r5xx = await callWithFake('https://validate-5xx.example/x', 500, '{"error":"boom"}');
  check('a 5xx is still retried', r5xx.calls === 3, 'calls=' + r5xx.calls);
  check('a 5xx still throws httpError with the status',
    !!r5xx.thrown && r5xx.thrown.status === 500,
    'thrown=' + (r5xx.thrown && r5xx.thrown.status));
  retry.resetCircuitBreaker();

  console.log('=== C. the metrics read honours its limit ===');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-validate-hub-telemetry-ok-'));
  const savedDir = process.env.EVOLUTION_DIR;
  const savedOrigin = process.env.EVOLVER_TELEMETRY_ORIGIN;
  process.env.EVOLUTION_DIR = tmpDir;
  delete process.env.EVOLVER_TELEMETRY_ORIGIN;
  try {
    const file = metrics.metricsPathFor('production');
    writeRowsFile(file, fixtureRows(1000, 'production'));
    const size = fs.statSync(file).size;

    const rows = metrics.readTaskMetrics(200, { origin: 'production' });
    check('limit 200 on 1000 rows returns exactly 200 rows', rows.length === 200,
      'got ' + rows.length);
    check('the returned rows are the LAST 200 rows, oldest-first',
      rows.length === 200 && rows[0].n === 800 && rows[199].n === 999,
      'first=' + (rows[0] && rows[0].n) + ' last=' + (rows[199] && rows[199].n));

    const stats = metrics.readRowsFromWithStats(file, 200);
    check('the bytes read stay bounded (the whole file is not read)',
      stats.bytesRead > 0 && stats.bytesRead < size,
      'bytesRead=' + stats.bytesRead + ' fileSize=' + size);
    check('the rows parsed stay bounded (the whole file is not parsed)',
      stats.rowsParsed > 0 && stats.rowsParsed < 1000,
      'rowsParsed=' + stats.rowsParsed);

    // The same limit must cost the same on a 10x bigger file.
    const bigFile = path.join(tmpDir, 'big_metrics.jsonl');
    writeRowsFile(bigFile, fixtureRows(10000, 'production'));
    const bigStats = metrics.readRowsFromWithStats(bigFile, 200);
    check('the same limit reads the same number of bytes on a 10x bigger file',
      bigStats.bytesRead === stats.bytesRead,
      'small=' + stats.bytesRead + ' big=' + bigStats.bytesRead);
    check('the 10x bigger file is still not read as a whole',
      bigStats.bytesRead < fs.statSync(bigFile).size,
      'bytesRead=' + bigStats.bytesRead);

    // A malformed (half-written) last line is skipped, never fatal.
    const broken = path.join(tmpDir, 'broken_metrics.jsonl');
    writeRowsFile(broken, fixtureRows(300, 'production'), '{"at":"2026-01-01T00:00:00.000Z","n":30');
    const brokenRows = metrics.readRowsFrom(broken, 200);
    check('a malformed line is skipped and never fatal',
      brokenRows.length === 200 && brokenRows[199].n === 299,
      'rows=' + brokenRows.length);
  } finally {
    if (savedDir === undefined) delete process.env.EVOLUTION_DIR;
    else process.env.EVOLUTION_DIR = savedDir;
    if (savedOrigin === undefined) delete process.env.EVOLVER_TELEMETRY_ORIGIN;
    else process.env.EVOLVER_TELEMETRY_ORIGIN = savedOrigin;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('=== D. the asset files keep their shape ===');

  const assetsDir = path.join(repoRoot, 'assets', 'gep');
  ['capsules.json', 'genes.json'].forEach(function (name) {
    const file = path.join(assetsDir, name);
    let parsed = null;
    let raw = null;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (_) {}
    if (raw === null) {
      check(name + ' exists', false, 'file not found: ' + file);
      return;
    }
    try { parsed = JSON.parse(raw); } catch (e) {
      check(name + ' parses as JSON', false, e.message);
      return;
    }
    check(name + ' parses as a JSON OBJECT (never a bare array)',
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed),
      'got ' + (Array.isArray(parsed) ? 'an array' : typeof parsed));
  });

  const eventsFile = path.join(assetsDir, 'events.jsonl');
  if (!fs.existsSync(eventsFile)) {
    check('events.jsonl exists', false, 'file not found: ' + eventsFile);
  } else {
    const lines = fs.readFileSync(eventsFile, 'utf8').split('\n');
    let bad = 0;
    let total = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.trim() === '') continue;
      total += 1;
      try { JSON.parse(line); } catch (_) { bad += 1; }
    }
    check('every line of events.jsonl is valid JSON (' + total + ' lines)',
      total > 0 && bad === 0, bad + ' invalid line(s)');
  }

  console.log('');
  console.log('checks: ' + checks + ', failures: ' + failures);
  if (failures > 0) {
    console.error('[VALIDATION FAILED] ' + failures + ' check(s) failed');
    process.exit(1);
  }
  console.log('[VALIDATION OK] the Hub telemetry ok flag and the bounded metrics read hold');
}

main().catch(function (err) {
  console.error('[VALIDATION ERROR] ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
