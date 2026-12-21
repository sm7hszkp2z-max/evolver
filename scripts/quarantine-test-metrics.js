#!/usr/bin/env node
'use strict';
// One-time migration (EvoMap GEP cycle #0139): move the unit-test fixture
// failures out of the PRODUCTION metrics file.
//
// The production file task_metrics.jsonl carried failing rows that were
// produced by the LOCAL FAKE Hub servers of the test suite (the fake Hub
// deliberately fails). Every one of them carries one of the five fixture
// signatures below. They are MOVED (never deleted) into
// task_metrics.test.jsonl, stamped origin=test + quarantine_reason.
//
// Rows with ok === true are NOT moved: a successful row cannot be attributed
// to a fixture and it may be a real production call.
//
// Usage:
//   node scripts/quarantine-test-metrics.js --dry-run   (print the plan)
//   node scripts/quarantine-test-metrics.js              (perform it)

const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const paths = require(path.join(repoRoot, 'src', 'gep', 'paths'));

// The five fixture signatures produced by the local fake Hub servers.
const FIXTURE_SIGNATURES = [
  { label: 'hub_publish', error: 'capsule_blast_radius_files_must_be_positive' },
  { label: 'hub_publish', error: 'hub_unavailable' },
  { label: 'hub_review', error: 'socket failure ECONNRESET' },
  { label: 'hub_review', error: 'HTTP 503 Error' },
  { label: 'hub_review', error: 'circuit_open:' },
];

function isFixtureRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.ok !== false) return false;
  const label = String(row.label || '');
  const error = String(row.error || '');
  for (let i = 0; i < FIXTURE_SIGNATURES.length; i++) {
    const sig = FIXTURE_SIGNATURES[i];
    if (sig.label !== label) continue;
    if (sig.error === 'circuit_open:') {
      if (error.indexOf('circuit_open:') === 0) return true;
      continue;
    }
    if (error.indexOf(sig.error) !== -1) return true;
  }
  return false;
}

const dryRun = process.argv.indexOf('--dry-run') !== -1;
const dir = paths.getEvolutionDir();
const productionFile = path.join(dir, 'task_metrics.jsonl');
const testFile = path.join(dir, 'task_metrics.test.jsonl');

console.log('[Quarantine] evolution dir: ' + dir);
console.log('[Quarantine] production file: ' + productionFile);
console.log('[Quarantine] test file: ' + testFile);

if (!fs.existsSync(productionFile)) {
  console.log('[Quarantine] no production file, nothing to do');
  process.exit(0);
}

const raw = fs.readFileSync(productionFile, 'utf8');
const lines = raw.split('\n').filter(function (line) { return line.trim() !== ''; });
const keep = [];
const move = [];
let unparsed = 0;

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  let row = null;
  try {
    row = JSON.parse(line);
  } catch (_) {
    // A half-written line from a crashed writer is kept as it is.
    unparsed += 1;
    keep.push(line);
    continue;
  }
  if (isFixtureRow(row)) move.push(row);
  else keep.push(line);
}

const bySignature = {};
for (let i = 0; i < move.length; i++) {
  const key = String(move[i].label || '?') + ' :: ' + String(move[i].error || '');
  bySignature[key] = (bySignature[key] || 0) + 1;
}

console.log('[Quarantine] rows total=' + lines.length +
  ' move=' + move.length + ' keep=' + keep.length + ' unparsed=' + unparsed);
const keys = Object.keys(bySignature);
for (let i = 0; i < keys.length; i++) {
  console.log('[Quarantine]   move ' + bySignature[keys[i]] + 'x ' + keys[i]);
}

if (dryRun) {
  console.log('[Quarantine] DRY RUN: nothing was written');
  process.exit(0);
}

if (move.length > 0) {
  const moved = move.map(function (row) {
    return JSON.stringify(Object.assign({}, row, {
      origin: 'test',
      quarantine_reason: 'fixture_signature',
    }));
  }).join('\n') + '\n';
  fs.appendFileSync(testFile, moved, 'utf8');
}

fs.writeFileSync(productionFile, keep.length > 0 ? keep.join('\n') + '\n' : '', 'utf8');

console.log('[Quarantine] moved ' + move.length + ' row(s) into ' + testFile);
console.log('[Quarantine] production file now holds ' + keep.length + ' row(s)');
console.log('[Quarantine] DONE (nothing was deleted)');
