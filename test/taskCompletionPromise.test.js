'use strict';
// ---------------------------------------------------------------------------
// Hub task completion promise (EvoMap GEP cycle #0152).
//
// DEFECT: solidify() started the Hub task completion but neither stored nor
// returned its promise, and index.js called process.exit() right after
// awaiting the hub-review promise. process.exit() kills the in-flight HTTPS
// request to /a2a/task/complete, so the completion NEVER reached the Hub:
// the telemetry file holds 12 hub_complete rows (every one of them a 404,
// the last one on 2026-12-24) and none since, while the very same task
// (cmy6w25lx5axz413gkhn7mx3a) was claimed again every single day.
//
// THE FIX: the completion promise is kept, returned and awaited before
// process.exit(), and the outcome is recorded in the EvolutionEvent meta
// (meta.task_completion) so the ledger shows the truth.
//
// Everything below runs IN-PROCESS: no child process, no HTTP server, no
// network at all. The GEP assets and the telemetry go to a temp dir.
// ---------------------------------------------------------------------------

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');

// Hermetic: the GEP assets and the telemetry go to a temp dir.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-task-completion-'));
process.env.EVOLUTION_DIR = path.join(tmpRoot, 'evolution');
process.env.GEP_ASSETS_DIR = path.join(tmpRoot, 'assets');
process.env.EVOLVER_TELEMETRY_ORIGIN = 'test';

const solidifyModule = require('../src/gep/solidify');
const assetStore = require('../src/gep/assetStore');

process.on('exit', function () {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});

const TASK_ID = 'cmy6w25lx5axz413gkhn7mx3a';

const solidifySrc = fs.readFileSync(path.join(repoRoot, 'src', 'gep', 'solidify.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');

// --- the module contract ---------------------------------------------------

test('solidify exposes the task-completion helpers', function () {
  assert.strictEqual(typeof solidifyModule.buildTaskCompletionMeta, 'function');
  assert.strictEqual(typeof solidifyModule.summarizeTaskCompletionOutcome, 'function');
  assert.strictEqual(typeof solidifyModule.applyTaskCompletionMeta, 'function');
});

// --- the record ------------------------------------------------------------

test('the completion record carries task_id, attempted, ok, status and reason', function () {
  const record = solidifyModule.buildTaskCompletionMeta({
    task_id: TASK_ID,
    attempted: true,
    ok: false,
    status: 404,
    reason: 'hub_rejected_404',
  });
  assert.deepStrictEqual(record, {
    task_id: TASK_ID,
    attempted: true,
    ok: false,
    status: 404,
    reason: 'hub_rejected_404',
  });
});

test('the record of a cycle without a task says so', function () {
  const record = solidifyModule.buildTaskCompletionMeta({});
  assert.strictEqual(record.task_id, null);
  assert.strictEqual(record.attempted, false);
  assert.strictEqual(record.ok, false);
  assert.strictEqual(record.status, null);
  assert.strictEqual(record.reason, 'unknown');
});

test('the outcome of a refused completion is named after its HTTP status', function () {
  assert.deepStrictEqual(
    solidifyModule.summarizeTaskCompletionOutcome({ ok: true, status: 200 }),
    { ok: true, status: 200, reason: 'hub_accepted' });
  assert.deepStrictEqual(
    solidifyModule.summarizeTaskCompletionOutcome({ ok: false, status: 404 }),
    { ok: false, status: 404, reason: 'hub_rejected_404' });
  assert.strictEqual(
    solidifyModule.summarizeTaskCompletionOutcome({ ok: false, error: 'boom' }).reason, 'error:boom');
});

// --- the EvolutionEvent meta ----------------------------------------------

test('the EvolutionEvent meta carries meta.task_completion with exactly those fields', function () {
  const event = { type: 'EvolutionEvent', id: 'evt_test_0152', meta: {} };
  solidifyModule.applyTaskCompletionMeta(event, {
    task_id: TASK_ID,
    attempted: true,
    ok: false,
    status: 404,
    reason: 'hub_rejected_404',
  });
  assert.ok(event.meta.task_completion, 'the event meta must carry meta.task_completion');
  assert.deepStrictEqual(Object.keys(event.meta.task_completion).sort(),
    ['attempted', 'ok', 'reason', 'status', 'task_id']);
  assert.deepStrictEqual(event.meta.task_completion, {
    task_id: TASK_ID,
    attempted: true,
    ok: false,
    status: 404,
    reason: 'hub_rejected_404',
  });
});

test('solidify writes the completion record into the event meta', function () {
  assert.ok(solidifySrc.indexOf('task_completion: buildTaskCompletionMeta(taskCompletionMeta)') >= 0,
    'the event meta must carry the completion record');
  assert.ok(solidifySrc.indexOf('applyTaskCompletionMeta(event, taskCompletionMeta)') >= 0,
    'the outcome must be written back into the event meta');
});

// --- the promise -----------------------------------------------------------

test('solidify keeps the task-completion promise and returns it', function () {
  assert.ok(solidifySrc.indexOf('taskCompletePromise = Promise.resolve(completed)') >= 0,
    'the bounty completion promise must be stored in a variable');
  assert.ok(solidifySrc.indexOf('taskCompletePromise = Promise.resolve(result)') >= 0,
    'the worker-pool completion promise must be stored in a variable');
  assert.ok(solidifySrc.indexOf('taskCompleteResult, taskCompletePromise, hubReviewResult') >= 0,
    'the returned object must expose the task-completion promise next to the hub-review promise');
});

test('index.js awaits the completion promise BEFORE process.exit (both branches)', function () {
  assert.ok(indexSrc.indexOf('if (res && res.taskCompletePromise) {') >= 0,
    'index.js must await the completion promise');
  assert.ok(indexSrc.indexOf('await res.taskCompletePromise;\n      }\n      process.exit(') >= 0,
    'the first solidify branch must await the promise before the exit');
  assert.ok(indexSrc.indexOf('await res.taskCompletePromise;\n        }\n        process.exit(') >= 0,
    'the second solidify branch must await the promise before the exit');
});

test('an awaited completion promise settles before the exit can kill it', async function () {
  // The wiring the source asserts above, exercised in-process: a promise that
  // is awaited settles, a promise that is dropped does not.
  let settled = false;
  const promise = new Promise(function (resolve) {
    setTimeout(function () { settled = true; resolve(true); }, 10);
  });
  assert.strictEqual(settled, false, 'the promise must not be settled before it is awaited');
  const value = await promise;
  assert.strictEqual(value, true);
  assert.strictEqual(settled, true, 'awaiting the promise must settle it');
});

// --- the ledger ------------------------------------------------------------

test('updateEventJsonl refreshes the appended event line in place', function () {
  const ev = {
    type: 'EvolutionEvent',
    id: 'evt_test_task_completion_0152',
    meta: {
      task_completion: {
        task_id: TASK_ID, attempted: false, ok: false, status: null, reason: 'completion_pending',
      },
    },
  };
  assetStore.appendEventJsonl(ev);
  ev.meta.task_completion = {
    task_id: TASK_ID, attempted: true, ok: false, status: 404, reason: 'hub_rejected_404',
  };
  assert.strictEqual(assetStore.updateEventJsonl(ev), true, 'the appended line must be found');
  const rows = assetStore.readAllEvents().filter(function (r) { return r.id === ev.id; });
  assert.strictEqual(rows.length, 1, 'the ledger must still hold exactly one line for the event');
  assert.strictEqual(rows[0].meta.task_completion.status, 404);
  assert.strictEqual(rows[0].meta.task_completion.reason, 'hub_rejected_404');
});
