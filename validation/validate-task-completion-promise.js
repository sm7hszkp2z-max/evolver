#!/usr/bin/env node
'use strict';
// Hub task completion promise validator (EvoMap GEP cycle #0152).
//
// DEFECT: the Hub task-completion promise was neither stored nor returned by
// solidify(), and index.js called process.exit() right after awaiting the
// hub-review promise. process.exit() kills the in-flight HTTPS request to
// /a2a/task/complete, so the completion NEVER reached the Hub: the telemetry
// file holds 12 hub_complete rows (all 404, the last one on 2026-12-24) and
// none since, while the very same task (cmy6w25lx5axz413gkhn7mx3a) was
// claimed again every single day.
//
// THE FIX: the promise is kept, returned and awaited before process.exit(),
// and the outcome is recorded in the EvolutionEvent meta (meta.task_completion)
// so the ledger shows the truth.
//
// Run: node validation/validate-task-completion-promise.js
// Exit code 0 = every check passed.
//
// Everything runs IN-PROCESS: no child process, no HTTP server, no network.
// The GEP assets and the telemetry go to a temp dir.
process.env.EVOLVER_TELEMETRY_ORIGIN = 'test';

const fs = require('fs');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gep-validate-task-completion-'));
process.env.EVOLUTION_DIR = path.join(tmpRoot, 'evolution');
process.env.GEP_ASSETS_DIR = path.join(tmpRoot, 'assets');

const solidifyModule = require(path.join(repoRoot, 'src', 'gep', 'solidify'));
const assetStore = require(path.join(repoRoot, 'src', 'gep', 'assetStore'));

let failures = 0;
let passes = 0;

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

function check(name, fn) {
  try {
    fn();
    passes += 1;
    console.log('PASS  ' + name);
  } catch (e) {
    failures += 1;
    console.error('FAIL  ' + name + ': ' + (e && e.message ? e.message : e));
  }
}

const TASK_ID = 'cmy6w25lx5axz413gkhn7mx3a';

const solidifySrc = fs.readFileSync(path.join(repoRoot, 'src', 'gep', 'solidify.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8');

// --- the module contract ---------------------------------------------------
check('solidify exposes the task-completion helpers', function () {
  assert(typeof solidifyModule.buildTaskCompletionMeta === 'function', 'buildTaskCompletionMeta');
  assert(typeof solidifyModule.summarizeTaskCompletionOutcome === 'function', 'summarizeTaskCompletionOutcome');
  assert(typeof solidifyModule.applyTaskCompletionMeta === 'function', 'applyTaskCompletionMeta');
});

// --- the record ------------------------------------------------------------
check('the completion record carries task_id, attempted, ok, status and reason', function () {
  const record = solidifyModule.buildTaskCompletionMeta({
    task_id: TASK_ID, attempted: true, ok: false, status: 404, reason: 'hub_rejected_404',
  });
  assert(record.task_id === TASK_ID, 'task_id');
  assert(record.attempted === true, 'attempted');
  assert(record.ok === false, 'ok');
  assert(record.status === 404, 'status');
  assert(record.reason === 'hub_rejected_404', 'reason');
  const empty = solidifyModule.buildTaskCompletionMeta({});
  assert(empty.task_id === null && empty.attempted === false && empty.ok === false, 'the empty record');
  assert(empty.status === null && empty.reason === 'unknown', 'the empty record fields');
});

check('the outcome of a refused completion is named after its HTTP status', function () {
  assert(solidifyModule.summarizeTaskCompletionOutcome({ ok: true, status: 200 }).reason === 'hub_accepted');
  assert(solidifyModule.summarizeTaskCompletionOutcome({ ok: false, status: 404 }).reason === 'hub_rejected_404');
  assert(solidifyModule.summarizeTaskCompletionOutcome({ ok: false, error: 'boom' }).reason === 'error:boom');
});

// --- the EvolutionEvent meta ----------------------------------------------
check('the EvolutionEvent meta carries meta.task_completion with exactly those fields', function () {
  const event = { type: 'EvolutionEvent', id: 'evt_validate_0152', meta: {} };
  solidifyModule.applyTaskCompletionMeta(event, {
    task_id: TASK_ID, attempted: true, ok: false, status: 404, reason: 'hub_rejected_404',
  });
  assert(event.meta.task_completion, 'the event meta must carry meta.task_completion');
  assert(JSON.stringify(Object.keys(event.meta.task_completion).sort()) ===
    JSON.stringify(['attempted', 'ok', 'reason', 'status', 'task_id']), 'the exact field set');
  assert(event.meta.task_completion.task_id === TASK_ID, 'task_id');
  assert(event.meta.task_completion.attempted === true, 'attempted');
  assert(event.meta.task_completion.ok === false, 'ok');
  assert(event.meta.task_completion.status === 404, 'status');
  assert(event.meta.task_completion.reason === 'hub_rejected_404', 'reason');
});

check('solidify writes the completion record into the event meta', function () {
  assert(solidifySrc.indexOf('task_completion: buildTaskCompletionMeta(taskCompletionMeta)') >= 0,
    'the event meta must carry the completion record');
  assert(solidifySrc.indexOf('applyTaskCompletionMeta(event, taskCompletionMeta)') >= 0,
    'the outcome must be written back into the event meta');
  assert(solidifySrc.indexOf('flushTaskCompletionToLedger();') >= 0,
    'the ledger must be refreshed once the outcome is known');
});

// --- the promise -----------------------------------------------------------
check('solidify KEEPS the task-completion promise', function () {
  assert(solidifySrc.indexOf('taskCompletePromise = Promise.resolve(completed)') >= 0,
    'the bounty completion promise must be stored in a variable');
  assert(solidifySrc.indexOf('taskCompletePromise = Promise.resolve(result)') >= 0,
    'the worker-pool completion promise must be stored in a variable');
});

check('the returned object exposes the task-completion promise', function () {
  assert(solidifySrc.indexOf('taskCompleteResult, taskCompletePromise, hubReviewResult') >= 0,
    'the returned object must expose the task-completion promise next to the hub-review promise');
});

check('index.js AWAITS the completion promise before process.exit (both branches)', function () {
  assert(indexSrc.indexOf('if (res && res.taskCompletePromise) {') >= 0,
    'index.js must await the completion promise');
  assert(indexSrc.indexOf('await res.taskCompletePromise;\n      }\n      process.exit(') >= 0,
    'the first solidify branch must await the promise before the exit');
  assert(indexSrc.indexOf('await res.taskCompletePromise;\n        }\n        process.exit(') >= 0,
    'the second solidify branch must await the promise before the exit');
});

// --- the ledger ------------------------------------------------------------
check('the ledger line is refreshed in place with the completion outcome', function () {
  const ev = {
    type: 'EvolutionEvent',
    id: 'evt_validate_task_completion_0152',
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
  assert(assetStore.updateEventJsonl(ev) === true, 'the appended line must be found and rewritten');
  const rows = assetStore.readAllEvents().filter(function (r) { return r.id === ev.id; });
  assert(rows.length === 1, 'the ledger must still hold exactly one line for the event');
  assert(rows[0].meta.task_completion.status === 404, 'the refreshed line must carry the status');
  assert(rows[0].meta.task_completion.reason === 'hub_rejected_404', 'the refreshed line must carry the reason');
});

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }

if (failures > 0) {
  console.error('[FAIL] validate-task-completion-promise: ' + failures + ' check(s) failed.');
  process.exit(1);
}
console.log('[SUCCESS] validate-task-completion-promise: ' + passes +
  ' checks passed - the Hub task completion is awaited before process.exit() and its outcome is recorded in meta.task_completion.');
