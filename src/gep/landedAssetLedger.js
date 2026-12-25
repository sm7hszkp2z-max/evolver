// ---------------------------------------------------------------------------
// landedAssetLedger -- the repository's own GEP ledger as a source of
// landed-asset ids (cycle #0144).
//
// Cycle #0144 defect: src/gep/stagnationGuard.js answered "is this Hub asset
// already landed in this repository?" by walking the tree and substring
// matching the asset id. That walk skips every file above
// DEFAULT_MAX_FILE_BYTES (512 KB). assets/gep/events.jsonl -- the GEP ledger,
// and the ONLY file in this repository above that cap -- is exactly where
// this repository records "reused_asset_id" for every Hub asset it landed.
// The result was that an asset this repository landed AND credited was
// reported as NOT landed (measured on 2026-12-26: 8 of the 24 reuse ids in
// the ledger were invisible to the scan).
//
// This module reads that ledger ONCE, in bounded chunks, extracts the reuse
// ids and caches them keyed by (absolute path, size, mtimeMs). The scan is
// the HOT PATH of every Hub search (cycle #0134 measured 666 ms of 1723 ms
// of hubSearch latency in those tree walks), so a second scan of an unchanged
// ledger must cost one statSync and NO read at all.
//
// FAIL OPEN, ALWAYS: a missing, unreadable or malformed ledger yields an
// empty id set -- never an exception, never a fatal caller.
// ---------------------------------------------------------------------------

'use strict';

const fs = require('fs');
const path = require('path');

// The ledger is read in chunks of this size.
const DEFAULT_CHUNK_BYTES = 256 * 1024;

// The overlap must be LONGER than the longest needle, otherwise a needle
// that straddles a chunk boundary would be missed. The longest match is
// "reused_asset_id":"sha256:<64 hex>" = 92 bytes, so 128 bytes is enough.
const OVERLAP_BYTES = 128;

// Only these fields are landing records. "asset_id" is deliberately NOT one
// of them: on an EvolutionEvent it is the hash of the capsule THIS repository
// landed, not the Hub asset that was reused.
const REUSE_ID_RE = /"(?:reused_asset_id|hub_asset_id)"\s*:\s*"(?:sha256:)?([0-9a-fA-F]{64})"/g;

// absolute path -> { size, mtimeMs, ids }
const cache = new Map();

const stats = {
  reads: 0,       // how many times the ledger file was actually opened+scanned
  chunks: 0,      // how many read() calls the chunked scan made
  cacheHits: 0,   // scans answered from the cache
  cacheMisses: 0, // scans that had to read the file
  errors: 0       // unreadable / missing / malformed ledgers
};

/**
 * The default GEP ledger of a repository root.
 *
 * @param {string} root
 * @returns {string} absolute path
 */
function defaultLedgerPath(root) {
  return path.join(path.resolve(String(root || '.')), 'assets', 'gep', 'events.jsonl');
}

/**
 * Collect every reuse id in one chunk of ledger text.
 *
 * @param {string} text
 * @param {Set<string>} ids
 */
function collectIds(text, ids) {
  REUSE_ID_RE.lastIndex = 0;
  let match = REUSE_ID_RE.exec(text);
  while (match !== null) {
    const hex = match[1].toLowerCase();
    ids.add('sha256:' + hex);
    ids.add(hex);
    match = REUSE_ID_RE.exec(text);
  }
}

/**
 * Scan the ledger file in bounded chunks with an overlap.
 *
 * A needle that straddles a chunk boundary is still found: the tail of the
 * previous chunk (OVERLAP_BYTES) is carried into the next one.
 *
 * @param {string} absPath
 * @param {object} [opts] { chunkBytes }
 * @returns {Set<string>}
 */
function scanLedgerFile(absPath, opts) {
  const o = opts || {};
  const ids = new Set();
  const chunkBytes =
    Number.isFinite(o.chunkBytes) && o.chunkBytes >= 16 ? Math.floor(o.chunkBytes) : DEFAULT_CHUNK_BYTES;

  let fd = null;
  try {
    fd = fs.openSync(absPath, 'r');
    stats.reads += 1;
    const buf = Buffer.alloc(chunkBytes);
    let carry = Buffer.alloc(0);
    let position = 0;
    for (;;) {
      const bytes = fs.readSync(fd, buf, 0, chunkBytes, position);
      if (!bytes) break;
      position += bytes;
      stats.chunks += 1;
      const chunk = carry.length
        ? Buffer.concat([carry, Buffer.from(buf.slice(0, bytes))])
        : Buffer.from(buf.slice(0, bytes));
      collectIds(chunk.toString('utf8'), ids);
      carry = chunk.length > OVERLAP_BYTES ? Buffer.from(chunk.slice(chunk.length - OVERLAP_BYTES)) : chunk;
    }
  } catch (_) {
    // FAIL OPEN: a partially readable ledger still yields whatever was read.
    stats.errors += 1;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) { /* best effort */ }
    }
  }
  return ids;
}

/**
 * Read the reuse ids of a GEP ledger, with a (path, size, mtimeMs) cache.
 *
 * FAIL OPEN: a missing or unreadable ledger yields { ok: false, ids: empty }.
 *
 * @param {string} ledgerPath
 * @param {object} [opts] { chunkBytes }
 * @returns {{ok: boolean, path: string, ids: Set<string>, cached: boolean, error: string|null}}
 */
function readLedgerAssetIds(ledgerPath, opts) {
  const o = opts || {};
  const abs = path.resolve(String(ledgerPath || ''));
  const empty = { ok: false, path: abs, ids: new Set(), cached: false, error: 'stat_failed' };

  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (_) {
    stats.errors += 1;
    return empty;
  }
  if (!stat.isFile()) {
    stats.errors += 1;
    empty.error = 'not_a_file';
    return empty;
  }

  const entry = cache.get(abs);
  if (entry && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs) {
    stats.cacheHits += 1;
    return { ok: true, path: abs, ids: entry.ids, cached: true, error: null };
  }

  stats.cacheMisses += 1;
  const ids = scanLedgerFile(abs, o);
  cache.set(abs, { size: stat.size, mtimeMs: stat.mtimeMs, ids: ids });
  return { ok: true, path: abs, ids: ids, cached: false, error: null };
}

/**
 * The read/cache counters. Used by the validation script and the regression
 * test to PROVE (by counting, never by timing) that an unchanged ledger is
 * not re-read.
 */
function getStats() {
  return {
    reads: stats.reads,
    chunks: stats.chunks,
    cacheHits: stats.cacheHits,
    cacheMisses: stats.cacheMisses,
    errors: stats.errors
  };
}

/** Reset the counters (the cache itself is kept). */
function resetStats() {
  stats.reads = 0;
  stats.chunks = 0;
  stats.cacheHits = 0;
  stats.cacheMisses = 0;
  stats.errors = 0;
}

/** Drop the whole cache (used by tests that mutate a ledger). */
function clearCache() {
  cache.clear();
}

module.exports = {
  defaultLedgerPath,
  readLedgerAssetIds,
  getStats,
  resetStats,
  clearCache,
  DEFAULT_CHUNK_BYTES,
  OVERLAP_BYTES
};
