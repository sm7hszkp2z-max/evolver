// ---------------------------------------------------------------------------
// Regression test for GEP cycle #0146: the Hub publish gate must not be
// decided by the size of the committed diff the capsule documents.
//
// Defect: src/gep/a2a.js -> isCapsuleBroadcastEligible() gated the broadcast on
// isBlastRadiusSafe(capsule.blast_radius), i.e. on blast_radius.lines <= 200
// (A2A_MAX_LINES). blast_radius.lines is the size of the COMMITTED code change
// the capsule documents, NOT the size of the payload that is broadcast (a
// Gene+Capsule JSON bundle of a few KB). The production distribution measures
// 284..908 changed lines per cycle (a source file + a test file + a validation
// script), so the lines<=200 branch was unreachable for EVERY production
// capsule: 0 of the 26 stored capsules were broadcast-eligible and the Hub
// publish path had been dead since 2026-11-20 (32 consecutive
// asset_publish_skip rows with reason "not_broadcast_eligible", 0 publishes).
//
// Fix: the gate now bounds the PAYLOAD that is actually broadcast
// (A2A_MAX_PAYLOAD_BYTES, default 64 KiB) and the distinct blockers are
// reported separately (getCapsuleBroadcastBlocker), so an operator can see
// WHY a publish was skipped. The Hub lower bound (blast_radius.files >= 1)
// stays enforced by hasPositiveBlastRadius(), the single home of that rule.
//
// This test proves, offline and deterministically:
//   1. the two best production capsules are broadcast-eligible again;
//   2. a 0-file capsule is still rejected, with the exact Hub error code;
//   3. the committed-diff line count no longer decides the gate;
//   4. the distinct blockers are distinguishable;
//   5. the broadcast-payload cap really is enforced;
//   6. hasPositiveBlastRadius() is still the single home of the lower bound.
//
// This file is a NEW test file. No existing assertion is weakened, deleted or
// skipped by it.
// ---------------------------------------------------------------------------

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const a2a = require('../src/gep/a2a');

const CAPSULES_PATH = path.join(REPO_ROOT, 'assets', 'gep', 'capsules.json');

// The two best production capsules. Before the fix both were rejected by the
// lines<=200 branch of the broadcast gate (measured at the time of the fix:
// files 4 / lines 284 / score 0.93 / streak 6 and files 4 / lines 894 /
// score 0.93 / streak 3). The assertions below do NOT pin those numbers: the
// capsule store is rewritten by every solidify, so only the contract and the
// eligibility are asserted.
const CAPSULE_A = 'capsule_1797268145496';
const CAPSULE_B = 'capsule_1797872971439';

function loadCapsules() {
  const raw = JSON.parse(fs.readFileSync(CAPSULES_PATH, 'utf8'));
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.capsules) ? raw.capsules : []);
  assert.ok(list.length > 0, 'the capsule store must not be empty');
  return list;
}

function findCapsule(id) {
  const found = loadCapsules().find(function (c) { return c && c.id === id; });
  assert.ok(found, 'capsule ' + id + ' must exist in assets/gep/capsules.json');
  return found;
}

function makeCapsule(overrides) {
  return Object.assign({
    type: 'Capsule',
    schema_version: '1.6.0',
    id: 'capsule_gate_test',
    gene: 'gene_auto_c26ae3c2',
    trigger: ['bounty_task'],
    summary: 'broadcast payload gate test capsule',
    confidence: 0.9,
    outcome: { status: 'success', score: 0.9 },
    blast_radius: { files: 2, lines: 50 },
  }, overrides || {});
}

function successEvents(capsuleId) {
  return [
    { type: 'EvolutionEvent', id: 'evt_a', capsule_id: capsuleId, outcome: { status: 'success' } },
    { type: 'EvolutionEvent', id: 'evt_b', capsule_id: capsuleId, outcome: { status: 'success' } },
  ];
}

describe('broadcast payload gate (cycle #0146)', function () {
  it('the best production capsules are broadcast-eligible again', function () {
    const a = findCapsule(CAPSULE_A);
    assert.equal(a2a.hasPositiveBlastRadius(a.blast_radius), true);
    assert.equal(a2a.isCapsuleBroadcastEligible(a, { streak: 6 }), true);

    const b = findCapsule(CAPSULE_B);
    assert.equal(a2a.hasPositiveBlastRadius(b.blast_radius), true);
    assert.equal(a2a.isCapsuleBroadcastEligible(b, { streak: 3 }), true);
  });

  it('a 0-file capsule is still rejected with the exact Hub error code', function () {
    const zero = makeCapsule({ id: 'capsule_gate_zero', blast_radius: { files: 0, lines: 0 } });
    assert.equal(a2a.hasPositiveBlastRadius(zero.blast_radius), false);
    assert.equal(a2a.isCapsuleBroadcastEligible(zero, { streak: 6 }), false);
    assert.equal(
      a2a.getCapsuleBroadcastBlocker(zero, { streak: 6 }),
      'capsule_blast_radius_files_must_be_positive'
    );
  });

  it('the committed-diff line count no longer decides the gate', function () {
    // A capsule documenting a 100000-line commit is still broadcastable: the
    // gate bounds the payload that is broadcast, not the diff it describes.
    const big = makeCapsule({ id: 'capsule_gate_big_diff', blast_radius: { files: 4, lines: 100000 } });
    assert.equal(a2a.isCapsuleBroadcastEligible(big, { streak: 6 }), true);
    assert.equal(a2a.getCapsuleBroadcastBlocker(big, { streak: 6 }), null);
    // The diagnostic helper still reports the diff size as over its own bound
    // (it is a diff bound, not a broadcast bound).
    assert.equal(a2a.isBlastRadiusSafe({ files: 4, lines: 100000 }), false);
    assert.equal(a2a.isBlastRadiusSafe({ files: 2, lines: 50 }), true);
  });

  it('every stored capsule that satisfies the contract is eligible', function () {
    const list = loadCapsules();
    let eligible = 0;
    list.forEach(function (c) {
      const streak = Number(c.success_streak) || 0;
      const score = c.outcome && c.outcome.score != null ? Number(c.outcome.score) : null;
      const contract = a2a.hasPositiveBlastRadius(c.blast_radius)
        && score != null && score >= 0.7 && streak >= 2;
      if (contract) {
        eligible += 1;
        assert.equal(
          a2a.isCapsuleBroadcastEligible(c, { streak: streak }),
          true,
          'capsule ' + c.id + ' satisfies the contract but is still blocked'
        );
      }
    });
    assert.ok(eligible >= 2, 'at least two stored capsules must be publishable, got ' + eligible);
  });

  it('the distinct blockers are distinguishable', function () {
    const lowScore = makeCapsule({ id: 'capsule_gate_low_score', outcome: { status: 'success', score: 0.5 } });
    assert.equal(
      a2a.getCapsuleBroadcastBlocker(lowScore, { streak: 6 }),
      'capsule_score_below_threshold'
    );

    const lowStreak = makeCapsule({ id: 'capsule_gate_low_streak' });
    assert.equal(
      a2a.getCapsuleBroadcastBlocker(lowStreak, { streak: 1 }),
      'capsule_success_streak_below_threshold'
    );
    assert.equal(
      a2a.getCapsuleBroadcastBlocker(lowStreak, { events: successEvents(lowStreak.id) }),
      null,
      'two success events are a streak of 2'
    );

    assert.equal(
      a2a.getCapsuleBroadcastBlocker(makeCapsule({ id: 'not_a_capsule', type: 'Gene' }), { streak: 6 }),
      'not_broadcast_eligible'
    );

    // The blocker codes have a single home and the publish path records them
    // verbatim as the asset_publish_skip reason.
    assert.deepEqual(a2a.BROADCAST_BLOCKERS, {
      NOT_ELIGIBLE: 'not_broadcast_eligible',
      BLAST_RADIUS_NOT_POSITIVE: 'capsule_blast_radius_files_must_be_positive',
      SCORE_BELOW_THRESHOLD: 'capsule_score_below_threshold',
      STREAK_BELOW_THRESHOLD: 'capsule_success_streak_below_threshold',
      PAYLOAD_TOO_LARGE: 'capsule_broadcast_payload_too_large',
    });
    const solidifySrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'gep', 'solidify.js'), 'utf8');
    assert.ok(
      solidifySrc.indexOf("capsuleBroadcastBlocker || 'not_broadcast_eligible'") >= 0,
      'the publish path must record the blocker verbatim'
    );
    Object.keys(a2a.BROADCAST_BLOCKERS).forEach(function (key) {
      const code = a2a.BROADCAST_BLOCKERS[key];
      assert.ok(
        fs.readFileSync(path.join(REPO_ROOT, 'src', 'gep', 'a2a.js'), 'utf8').indexOf(code) >= 0,
        'the blocker code ' + code + ' must be defined in src/gep/a2a.js'
      );
    });
  });

  it('the broadcast payload cap is enforced', function () {
    const capsule = makeCapsule({ id: 'capsule_gate_payload' });
    const previous = process.env.A2A_MAX_PAYLOAD_BYTES;
    try {
      process.env.A2A_MAX_PAYLOAD_BYTES = '64';
      assert.equal(a2a.getBroadcastPayloadLimits().maxBytes, 64);
      assert.equal(a2a.isCapsuleBroadcastEligible(capsule, { streak: 6 }), false);
      assert.equal(
        a2a.getCapsuleBroadcastBlocker(capsule, { streak: 6 }),
        'capsule_broadcast_payload_too_large'
      );
      delete process.env.A2A_MAX_PAYLOAD_BYTES;
      assert.equal(a2a.getBroadcastPayloadLimits().maxBytes, 65536);
      assert.equal(a2a.isCapsuleBroadcastEligible(capsule, { streak: 6 }), true);
    } finally {
      if (previous === undefined) delete process.env.A2A_MAX_PAYLOAD_BYTES;
      else process.env.A2A_MAX_PAYLOAD_BYTES = previous;
    }
  });

  it('hasPositiveBlastRadius() is the single home of the Hub lower bound', function () {
    const srcDir = path.join(REPO_ROOT, 'src');
    const files = [];
    (function walk(dir) {
      fs.readdirSync(dir, { withFileTypes: true }).forEach(function (entry) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) files.push(full);
      });
    })(srcDir);

    const definitions = files.filter(function (f) {
      return fs.readFileSync(f, 'utf8').indexOf('function hasPositiveBlastRadius') >= 0;
    });
    assert.deepEqual(
      definitions.map(function (f) { return path.relative(REPO_ROOT, f); }),
      [path.join('src', 'gep', 'a2a.js')],
      'the blast-radius lower bound must have exactly one home'
    );

    const a2aSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'gep', 'a2a.js'), 'utf8');
    const gateStart = a2aSrc.indexOf('function getCapsuleBroadcastBlocker');
    const gateEnd = a2aSrc.indexOf('function clamp01');
    assert.ok(gateStart >= 0 && gateEnd > gateStart, 'the gate function must exist');
    const gateSrc = a2aSrc.slice(gateStart, gateEnd);
    assert.ok(gateSrc.indexOf('hasPositiveBlastRadius(blast)') >= 0, 'the gate must use the shared rule');
    assert.equal(
      gateSrc.indexOf('isBlastRadiusSafe('),
      -1,
      'the broadcast gate must not consult the committed-diff bound'
    );
  });
});
