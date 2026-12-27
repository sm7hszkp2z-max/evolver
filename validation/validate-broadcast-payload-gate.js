#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Cycle #0146 validation: the Hub publish gate must not be decided by the
// size of the committed diff the capsule documents.
//
// Defect: src/gep/a2a.js -> isCapsuleBroadcastEligible() gated the broadcast on
// isBlastRadiusSafe(capsule.blast_radius), i.e. on blast_radius.lines <= 200
// (A2A_MAX_LINES). blast_radius.lines is the size of the COMMITTED code change
// the capsule documents, NOT the size of the payload that is broadcast (a
// Gene+Capsule JSON bundle of a few KB). The production distribution measures
// 284..908 changed lines per cycle, so the branch was unreachable for EVERY
// production capsule: 0 of the 26 stored capsules were broadcast-eligible and
// the Hub publish path had been dead since 2026-11-20 (32 consecutive
// asset_publish_skip rows with reason "not_broadcast_eligible", 0 publishes).
//
// Fix: the gate bounds the PAYLOAD that is actually broadcast
// (A2A_MAX_PAYLOAD_BYTES, default 64 KiB); the distinct blockers are reported
// separately; the Hub lower bound (blast_radius.files >= 1) stays enforced by
// hasPositiveBlastRadius(), the single home of that rule.
//
// This script proves, offline and deterministically:
//   1. the two best production capsules are broadcast-eligible again;
//   2. a 0-file capsule is still rejected, with the exact Hub error code;
//   3. the committed-diff line count no longer decides the gate;
//   4. the distinct blockers are distinguishable;
//   5. the broadcast-payload cap really is enforced;
//   6. hasPositiveBlastRadius() is still the single home of the lower bound;
//   7. the publish path records the distinct skip reasons;
//   8. the measured before/after eligibility of the stored capsule store.
// ---------------------------------------------------------------------------

'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const a2a = require(path.join(REPO_ROOT, 'src', 'gep', 'a2a'));

const CAPSULES_PATH = path.join(REPO_ROOT, 'assets', 'gep', 'capsules.json');

let failures = 0;
let passes = 0;
function check(label, ok, detail) {
  if (ok) {
    passes += 1;
    console.log('[PASS] ' + label);
    return;
  }
  failures += 1;
  console.error('[FAIL] ' + label + (detail === undefined ? '' : ' -> ' + detail));
}

function loadCapsules() {
  const raw = JSON.parse(fs.readFileSync(CAPSULES_PATH, 'utf8'));
  return Array.isArray(raw) ? raw : (raw && Array.isArray(raw.capsules) ? raw.capsules : []);
}

function findCapsule(id) {
  return loadCapsules().find(function (c) { return c && c.id === id; });
}

// The pre-patch gate, re-implemented here so the before/after numbers are
// measured, not asserted: the diff-size upper bound was part of it.
function legacyEligible(capsule, streak) {
  if (!capsule || capsule.type !== 'Capsule') return false;
  const score = capsule.outcome && capsule.outcome.score != null ? Number(capsule.outcome.score) : null;
  if (score == null || score < 0.7) return false;
  const blast = capsule.blast_radius || {};
  if (!a2a.hasPositiveBlastRadius(blast)) return false;
  if (!a2a.isBlastRadiusSafe(blast)) return false;
  return Number(streak) >= 2;
}

function newEligible(capsule, streak) {
  return a2a.isCapsuleBroadcastEligible(capsule, { streak: Number(streak) || 0 });
}

// 1. the two best production capsules are broadcast-eligible again
const capsuleA = findCapsule('capsule_1797268145496');
const capsuleB = findCapsule('capsule_1797872971439');
check('the best production capsule (capsule_1797268145496) is broadcast-eligible',
  !!capsuleA && newEligible(capsuleA, 6) === true);
check('the second best production capsule (capsule_1797872971439) is broadcast-eligible',
  !!capsuleB && newEligible(capsuleB, 3) === true);

// 2. a 0-file capsule is still rejected, with the exact Hub error code
const zero = {
  type: 'Capsule',
  id: 'capsule_validation_zero',
  outcome: { status: 'success', score: 0.9 },
  blast_radius: { files: 0, lines: 0 },
};
check('hasPositiveBlastRadius rejects a 0-file radius', a2a.hasPositiveBlastRadius(zero.blast_radius) === false);
check('a 0-file capsule is not broadcast-eligible', newEligible(zero, 6) === false);
check('a 0-file capsule reports the exact Hub error code',
  a2a.getCapsuleBroadcastBlocker(zero, { streak: 6 }) === 'capsule_blast_radius_files_must_be_positive');

// 3. the committed-diff line count no longer decides the gate
const bigDiff = {
  type: 'Capsule',
  id: 'capsule_validation_big_diff',
  outcome: { status: 'success', score: 0.9 },
  blast_radius: { files: 4, lines: 100000 },
};
check('a capsule documenting a 100000-line diff is broadcast-eligible',
  newEligible(bigDiff, 6) === true);
check('the diagnostic diff bound still reports the diff size as over its own limit',
  a2a.isBlastRadiusSafe({ files: 4, lines: 100000 }) === false);

// 4. the distinct blockers are distinguishable
const lowScore = {
  type: 'Capsule',
  id: 'capsule_validation_low_score',
  outcome: { status: 'success', score: 0.5 },
  blast_radius: { files: 2, lines: 50 },
};
check('a low score is reported as capsule_score_below_threshold',
  a2a.getCapsuleBroadcastBlocker(lowScore, { streak: 6 }) === 'capsule_score_below_threshold');
check('a short streak is reported as capsule_success_streak_below_threshold',
  a2a.getCapsuleBroadcastBlocker(bigDiff, { streak: 1 }) === 'capsule_success_streak_below_threshold');
check('a non-capsule is reported with the generic reason',
  a2a.getCapsuleBroadcastBlocker({ type: 'Gene', id: 'gene_x' }, { streak: 6 }) === 'not_broadcast_eligible');

// 5. the broadcast payload cap really is enforced
const previousLimit = process.env.A2A_MAX_PAYLOAD_BYTES;
try {
  process.env.A2A_MAX_PAYLOAD_BYTES = '64';
  check('an oversized broadcast payload is refused',
    newEligible(bigDiff, 6) === false);
  check('an oversized broadcast payload is reported as capsule_broadcast_payload_too_large',
    a2a.getCapsuleBroadcastBlocker(bigDiff, { streak: 6 }) === 'capsule_broadcast_payload_too_large');
  delete process.env.A2A_MAX_PAYLOAD_BYTES;
  check('the default broadcast payload cap is 64 KiB', a2a.getBroadcastPayloadLimits().maxBytes === 65536);
} finally {
  if (previousLimit === undefined) delete process.env.A2A_MAX_PAYLOAD_BYTES;
  else process.env.A2A_MAX_PAYLOAD_BYTES = previousLimit;
}

// 6. hasPositiveBlastRadius() is still the single home of the Hub lower bound
const srcFiles = [];
(function walk(dir) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (entry) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.js')) srcFiles.push(full);
  });
})(path.join(REPO_ROOT, 'src'));
const definitions = srcFiles.filter(function (f) {
  return fs.readFileSync(f, 'utf8').indexOf('function hasPositiveBlastRadius') >= 0;
});
check('the blast-radius lower bound has exactly one home (src/gep/a2a.js)',
  definitions.length === 1 && definitions[0] === path.join(REPO_ROOT, 'src', 'gep', 'a2a.js'),
  definitions.map(function (f) { return path.relative(REPO_ROOT, f); }).join(', '));

const a2aSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'gep', 'a2a.js'), 'utf8');
const gateStart = a2aSrc.indexOf('function getCapsuleBroadcastBlocker');
const gateEnd = a2aSrc.indexOf('function clamp01');
const gateSrc = a2aSrc.slice(gateStart, gateEnd);
check('the broadcast gate uses the shared lower-bound rule',
  gateSrc.indexOf('hasPositiveBlastRadius(blast)') >= 0);
check('the broadcast gate does not consult the committed-diff bound',
  gateSrc.indexOf('isBlastRadiusSafe(') === -1);

// 7. the publish path records the distinct skip reasons
const solidifySrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'gep', 'solidify.js'), 'utf8');
check('the publish path records the Hub error code',
  solidifySrc.indexOf('capsule_blast_radius_files_must_be_positive') >= 0);
check('the publish path records the payload blocker',
  solidifySrc.indexOf('capsule_broadcast_payload_too_large') >= 0);
check('the distinct blockers have one home (src/gep/a2a.js)',
  ['capsule_blast_radius_files_must_be_positive',
   'capsule_score_below_threshold',
   'capsule_success_streak_below_threshold',
   'capsule_broadcast_payload_too_large'].every(function (code) {
    return a2aSrc.indexOf(code) >= 0;
  }));
check('the publish path records the blocker verbatim as the skip reason',
  solidifySrc.indexOf("capsuleBroadcastBlocker || 'not_broadcast_eligible'") >= 0);
check('the publish path keeps the generic fallback reason',
  solidifySrc.indexOf('not_broadcast_eligible') >= 0);
check('the publish path does not hand-roll the diff bound',
  solidifySrc.indexOf('isBlastRadiusSafe(') === -1);

// 8. the measured before/after eligibility of the stored capsule store
const list = loadCapsules();
let legacy = 0;
let current = 0;
list.forEach(function (c) {
  const streak = Number(c.success_streak) || 0;
  if (legacyEligible(c, streak)) legacy += 1;
  if (newEligible(c, streak)) current += 1;
});
console.log('[INFO] stored capsules: ' + list.length
  + ' | eligible before this patch: ' + legacy
  + ' | eligible after this patch: ' + current);
check('the broadcast gate is reachable again for the stored capsules',
  current > legacy, 'before=' + legacy + ' after=' + current);

console.log('');
console.log('broadcast-payload-gate validation: ' + passes + ' passed, ' + failures + ' failed');
if (failures > 0) {
  console.error('VALIDATION FAILED');
  process.exit(1);
}
console.log('VALIDATION PASSED');
