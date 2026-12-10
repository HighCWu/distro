// SPDX-License-Identifier: MIT
// Adapted in part from MIT pithings/unkernel (js/core/jit.ts) and
// MIT/Apache-2.0 tidemarksh/tidemark (packages/engine/src/index.ts); see THIRD_PARTY_NOTICES.md.

const FNV_OFFSET_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const HAS_SHARED_ARRAY_BUFFER = typeof SharedArrayBuffer === "function";
const EMPTY_OPS = Object.freeze([]);

function readU32LE(bytes, offset) {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

let lastHashH1 = 0;
let lastHashH2 = 0;
let cachedU32Buf = null;
let cachedU32View = null;

function getWholeBufferU32(buf) {
  const len = buf.byteLength;
  if (len === 0 || (len % 4) !== 0 || len > 0x7fffffff) return null;
  if (buf !== cachedU32Buf || cachedU32View.byteLength !== len) {
    cachedU32Buf = buf;
    cachedU32View = new Uint32Array(buf);
  }
  return cachedU32View;
}

function computeHashPair(bytes) {
  const len = bytes.byteLength;
  const wordCount = len >>> 2;
  let h1 = FNV_OFFSET_32;
  let h2 = (FNV_OFFSET_32 ^ len) >>> 0;
  if ((bytes.byteOffset % 4) === 0 && wordCount > 0) {
    const whole = getWholeBufferU32(bytes.buffer);
    if (whole) {
      const base = bytes.byteOffset / 4;
      const end = base + wordCount;
      for (let i = base; i < end; i++) {
        const w = whole[i];
        h1 = Math.imul(h1 ^ w, FNV_PRIME_32) >>> 0;
        h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) >>> 0;
      }
    } else {
      const words = new Uint32Array(bytes.buffer, bytes.byteOffset, wordCount);
      for (let i = 0; i < wordCount; i++) {
        const w = words[i];
        h1 = Math.imul(h1 ^ w, FNV_PRIME_32) >>> 0;
        h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) >>> 0;
      }
    }
  } else {
    for (let i = 0, off = 0; i < wordCount; i++, off += 4) {
      const w = readU32LE(bytes, off);
      h1 = Math.imul(h1 ^ w, FNV_PRIME_32) >>> 0;
      h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) >>> 0;
    }
  }
  const tailStart = wordCount << 2;
  for (let i = tailStart; i < len; i++) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, FNV_PRIME_32) >>> 0;
    h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
  }
  lastHashH1 = h1;
  lastHashH2 = h2;
  return len;
}

const HEX_BYTES = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

function formatHashKey(h1, h2, len) {
  return (
    HEX_BYTES[(h1 >>> 24) & 0xff] +
    HEX_BYTES[(h1 >>> 16) & 0xff] +
    HEX_BYTES[(h1 >>> 8) & 0xff] +
    HEX_BYTES[h1 & 0xff] +
    HEX_BYTES[(h2 >>> 24) & 0xff] +
    HEX_BYTES[(h2 >>> 16) & 0xff] +
    HEX_BYTES[(h2 >>> 8) & 0xff] +
    HEX_BYTES[h2 & 0xff] +
    "-" +
    len
  );
}

/**
 * Compute a stable 64-bit FNV-1a + length key for emitted Wasm module bytes.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function hashWasmBytes(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("hashWasmBytes requires a Uint8Array");
  }
  const len = computeHashPair(bytes);
  return formatHashKey(lastHashH1, lastHashH2, len);
}

function bytesEqual(a, b, aWords = null, aOff = 0, aLen = a ? a.byteLength : 0) {
  if (a === b && aOff === 0 && aLen === a.byteLength) return true;
  if (!a || !b || aLen !== b.byteLength) return false;
  const len = aLen;
  const baseByteA = a.byteOffset + aOff;
  if ((baseByteA % 4) === 0 && (b.byteOffset % 4) === 0 && len >= 4) {
    const wordCount = len >>> 2;
    const wholeA = aWords === null ? getWholeBufferU32(a.buffer) : null;
    const wholeB = getWholeBufferU32(b.buffer);
    const wa = aWords ?? wholeA ?? new Uint32Array(a.buffer, baseByteA, wordCount);
    const wb = wholeB ?? new Uint32Array(b.buffer, b.byteOffset, wordCount);
    const baseA = aWords === null && wholeA ? (baseByteA / 4) : 0;
    const baseB = wholeB ? (b.byteOffset / 4) : 0;
    for (let i = 0; i < wordCount; i++) {
      if (wa[baseA + i] !== wb[baseB + i]) return false;
    }
    const tailStart = wordCount << 2;
    for (let i = tailStart; i < len; i++) {
      if (a[aOff + i] !== b[i]) return false;
    }
    return true;
  }
  for (let i = 0; i + 4 <= len; i += 4) {
    if (readU32LE(a, aOff + i) !== readU32LE(b, i)) return false;
  }
  for (let i = len & ~3; i < len; i++) {
    if (a[aOff + i] !== b[i]) return false;
  }
  return true;
}

/**
 * Track compiled `WebAssembly.Module` instances via `FinalizationRegistry` and
 * nudge V8 GC using short-lived `ArrayBuffer` + `transfer(0)` allocations with
 * exponential backoff when uncollected released modules accumulate.
 */
export function createWasmModuleGcNudger({
  nudgeThreshold = 64,
  initialNudgeBytes = 64 * 1024 * 1024,
  maxNudgeBytes = 128 * 1024 * 1024,
  patienceMs = 5000,
  maxPatienceMs = 60_000,
  now = () => (typeof performance?.now === "function" ? performance.now() : Date.now()),
  nudgeFn = null,
} = {}) {
  const threshold = Math.max(1, nudgeThreshold | 0);
  const initBytes = Math.max(1024, Math.floor(initialNudgeBytes));
  const maxBytes = Math.max(initBytes, Math.floor(maxNudgeBytes));
  const patience = Math.max(0, patienceMs);
  const maxPatience = Math.max(patience, Math.floor(maxPatienceMs));

  let released = 0;
  let collected = 0;
  let nudges = 0;
  let lastNudgeBytes = 0;
  let currentNudgeBytes = initBytes;
  let lastNudgeAtMs = 0;
  let lastNudgeCollected = 0;
  let lastNudgeReleased = 0;
  let consecutiveStalls = 0;
  let hasNudged = false;

  const registry =
    typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry(() => {
          collected += 1;
        })
      : null;

  function track(module) {
    if (!registry || (typeof module !== "object" && typeof module !== "function") || module === null) {
      return;
    }
    try {
      registry.register(module, undefined);
    } catch {
      // Ignore non-registerable mock values.
    }
  }

  function maybeNudge(force = false) {
    const uncollected = Math.max(0, released - collected);
    if (uncollected < (force ? 1 : threshold)) {
      if (collected > lastNudgeCollected) {
        currentNudgeBytes = initBytes;
        consecutiveStalls = 0;
        hasNudged = false;
      }
      return false;
    }
    const nowTime = now();
    let targetBytes = currentNudgeBytes;
    const madeProgress = collected > lastNudgeCollected;
    if (!hasNudged || madeProgress) {
      targetBytes = initBytes;
      consecutiveStalls = 0;
    } else if (force) {
      targetBytes = currentNudgeBytes;
    } else {
      if (released <= lastNudgeReleased) {
        return false;
      }
      const effectivePatience = Math.min(maxPatience, patience * (1 << Math.min(6, consecutiveStalls)));
      if (nowTime - lastNudgeAtMs < effectivePatience) {
        return false;
      }
      targetBytes = Math.min(maxBytes, currentNudgeBytes * 2);
    }

    if (typeof nudgeFn === "function") {
      try {
        nudgeFn(targetBytes);
      } catch (err) {
        if (err instanceof RangeError) {
          currentNudgeBytes = Math.max(1024 * 1024, Math.floor(targetBytes / 2));
        }
        return false;
      }
    } else if (typeof ArrayBuffer === "function" && typeof ArrayBuffer.prototype.transfer === "function") {
      try {
        const buf = new ArrayBuffer(targetBytes);
        buf.transfer(0);
      } catch (err) {
        if (err instanceof RangeError) {
          currentNudgeBytes = Math.max(1024 * 1024, Math.floor(targetBytes / 2));
        }
        return false;
      }
    } else {
      return false;
    }

    if (hasNudged && !madeProgress) {
      consecutiveStalls += 1;
    }
    nudges += 1;
    lastNudgeBytes = targetBytes;
    currentNudgeBytes = targetBytes;
    lastNudgeAtMs = nowTime;
    lastNudgeCollected = collected;
    lastNudgeReleased = released;
    hasNudged = true;
    return true;
  }

  function onCompile(module) {
    track(module);
    maybeNudge();
  }

  function onRelease() {
    released += 1;
    maybeNudge();
  }

  function onReleaseBatch(count) {
    const n = Math.floor(count);
    if (!(n > 0)) return;
    released += n;
    maybeNudge();
  }

  function getStats() {
    return {
      released,
      collected,
      uncollected: Math.max(0, released - collected),
      nudges,
      lastNudgeBytes,
    };
  }

  return {
    track,
    onCompile,
    onRelease,
    onReleaseBatch,
    maybeNudge,
    forceNudge: () => maybeNudge(true),
    getStats,
  };
}

const DEFAULT_COMPILE_MODULE = (bytes) => new WebAssembly.Module(bytes);

/**
 * Persistent LRU cache for compiled `WebAssembly.Module` instances keyed by
 * emitted Wasm byte hash, backed by IndexedDB in browser contexts with a clean
 * in-memory fallback in Node/headless environments.
 */
export function createPersistentCodeCache({
  dbName = "fex-code-cache-v1",
  abiKey = "",
  maxEntries = 65536,
  maxTotalBytes = Infinity,
  maxPendingWrites = undefined,
  maxPendingBytes = undefined,
  batchFlushMs = 16,
  onPersist = null,
  onModuleCompiled = null,
  hydrateFromHost = null,
  compileModule = DEFAULT_COMPILE_MODULE,
  gcNudger = null,
  idleModuleEvictMs = 1_800_000,
  idleMinResidentModules = undefined,
  rehydrateStaleMs = 35_000,
  now = null,
} = {}) {
  const canUseCompileScratch = compileModule === DEFAULT_COMPILE_MODULE;
  let compileScratchBuf = null;
  let compileScratchU8 = null;
  function copyToCompileScratch(src, off, len) {
    if (!compileScratchBuf || compileScratchBuf.byteLength < len) {
      let nextCap = compileScratchBuf ? compileScratchBuf.byteLength : 65536;
      while (nextCap < len) nextCap *= 2;
      compileScratchBuf = new ArrayBuffer(nextCap);
      compileScratchU8 = new Uint8Array(compileScratchBuf);
    }
    const dst = len === compileScratchU8.byteLength ? compileScratchU8 : compileScratchU8.subarray(0, len);
    dst.set(off === 0 && len === src.byteLength ? src : src.subarray(off, off + len));
    return dst;
  }
  const cap = Math.max(1, maxEntries | 0);
  const byteCap =
    Number.isFinite(maxTotalBytes) && maxTotalBytes > 0
      ? Math.floor(maxTotalBytes)
      : Infinity;
  const pendingWritesCap =
    Number.isFinite(maxPendingWrites) && maxPendingWrites > 0
      ? Math.floor(maxPendingWrites)
      : Math.max(256, cap);
  const pendingBytesCap =
    Number.isFinite(maxPendingBytes) && maxPendingBytes > 0
      ? Math.floor(maxPendingBytes)
      : Number.isFinite(byteCap)
        ? byteCap
        : 512 * 1024 * 1024;
  const expectedAbiKey = abiKey ? String(abiKey) : "";
  const mem = new Map();
  const emittedCompiledHashes = typeof onModuleCompiled === "function" ? new Set() : null;

  function emitModuleCompiled(hashKey, module) {
    if (!emittedCompiledHashes || closed || !hashKey || module === null || module === undefined) {
      return;
    }
    if (emittedCompiledHashes.has(hashKey)) {
      return;
    }
    emittedCompiledHashes.add(hashKey);
    try {
      onModuleCompiled(hashKey, module);
    } catch {
      // Ignore callback errors so compilation and caching never fail.
    }
  }

  function toCacheKey(hash) {
    return expectedAbiKey ? `${expectedAbiKey}:${hash}` : hash;
  }
  let hits = 0;
  let misses = 0;
  let stores = 0;
  let bytesSaved = 0;
  let totalBytes = 0;
  let retainedBytes = 0;
  let evictions = 0;
  let compileCount = 0;
  let compileErrors = 0;
  let hydratedEntries = 0;
  let sharedModuleHits = 0;
  let hydratedMs = 0;
  let hydrateDebug = {
    sharedBufferBytes: 0,
    rowCount: 0,
    deltaCount: 0,
    modCount: 0,
    skipReason: null,
  };
  let lazyMaterializations = 0;
  let lazyMaterializeMs = 0;
  let totalCompileMs = 0;
  let lastCompileMs = 0;
  let totalHashMs = 0;
  let idleModuleDrops = 0;
  let accessCount = 0;
  let lastKey = null;
  let lastEntry = null;
  let lastH1 = 0;
  let lastH2 = 0;
  let lastLen = -1;

  function nowMs() {
    if (typeof now === "function") return now();
    return typeof performance?.now === "function" ? performance.now() : Date.now();
  }
  const wallNowMs = typeof performance?.now === "function" ? () => performance.now() : () => Date.now();

  const nudger = gcNudger ?? createWasmModuleGcNudger({ now: nowMs });
  const idleEvictThresholdMs =
    typeof idleModuleEvictMs === "number" && Number.isFinite(idleModuleEvictMs) && idleModuleEvictMs > 0
      ? idleModuleEvictMs
      : 0;
  const idleResidentFloor =
    typeof idleMinResidentModules === "number" && Number.isFinite(idleMinResidentModules) && idleMinResidentModules >= 0
      ? Math.floor(idleMinResidentModules)
      : idleEvictThresholdMs >= 60_000
        ? 32768
        : 0;
  let sampledNowMs = idleEvictThresholdMs > 0 ? nowMs() : 0;
  let lastIdleSweepMs = sampledNowMs;

  const idb = typeof globalThis !== "undefined" ? globalThis.indexedDB : undefined;
  const hasIdb = Boolean(idb && typeof idb.open === "function");
  const canPersist = hasIdb || typeof onPersist === "function";
  let dbPromise = null;
  let openedDb = null;
  let closed = false;
  let closePromise = null;
  let idbErrors = 0;
  let idbTransactions = 0;
  let idbCommittedTransactions = 0;
  let idbDroppedPendingOps = 0;
  let idbDeduplicatedPuts = 0;
  let txEpoch = 0;
  const BATCH_FLUSH_THRESHOLD = 64;
  const BATCH_FLUSH_DELAY_MS =
    typeof batchFlushMs === "number" && Number.isFinite(batchFlushMs) && batchFlushMs >= 0
      ? batchFlushMs
      : 16;
  const MAX_PERSISTED_HASHES = 65536;
  const pendingWrites = new Set();
  const queuedWrites = new Map();
  const persistedHashes = new Set();
  let queuedBytes = 0;
  let queuedClear = false;
  let flushScheduled = false;
  let flushTimer = undefined;
  let flushTimerKick = null;

  function openDb() {
    if (!hasIdb || closed) return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = new Promise((resolve) => {
        try {
          const req = idb.open(dbName, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains("modules")) {
              db.createObjectStore("modules", { keyPath: "hash" });
            }
          };
          req.onsuccess = () => {
            const db = req.result;
            if (closed) {
              try {
                db.close?.();
              } catch {
                // ignore
              }
              dbPromise = null;
              resolve(null);
              return;
            }
            openedDb = db;
            db.onclose = () => {
              if (openedDb === db) openedDb = null;
              dbPromise = null;
            };
            db.onversionchange = () => {
              try {
                db.close?.();
              } catch {
                // ignore
              }
              if (openedDb === db) openedDb = null;
              dbPromise = null;
            };
            resolve(db);
          };
          req.onerror = () => {
            idbErrors += 1;
            dbPromise = null;
            resolve(null);
          };
          req.onblocked = () => {
            idbErrors += 1;
            dbPromise = null;
            resolve(null);
          };
        } catch {
          idbErrors += 1;
          dbPromise = null;
          resolve(null);
        }
      });
    }
    return dbPromise;
  }

  function hydrateEntry(hash, rowAbiKey, rawBytes, earlyKeys, abiPrefix, rowHits = 0) {
    if (hash && rowAbiKey !== expectedAbiKey) {
      evictions++;
      if (canPersist && !closed) {
        queueDelete(hash);
        return true;
      }
      return false;
    }
    if (
      !hash ||
      !rawBytes ||
      rawBytes.byteLength < 8 ||
      rawBytes[0] !== 0x00 ||
      rawBytes[1] !== 0x61 ||
      rawBytes[2] !== 0x73 ||
      rawBytes[3] !== 0x6d
    ) {
      if (hash) {
        compileErrors++;
        evictions++;
        if (canPersist && !closed) {
          queueDelete(hash);
          return true;
        }
      }
      return false;
    }
    const key =
      abiPrefix && !String(hash).startsWith(abiPrefix)
        ? toCacheKey(hash)
        : hash;
    if (mem.has(key)) {
      return false;
    }
    const entry = {
      module: null,
      lazy: true,
      abiKey: expectedAbiKey,
      bytes: rawBytes,
      words: null,
      packedU8: null,
      packedOff: 0,
      byteLength: rawBytes.byteLength,
    };
    if (Number.isFinite(rowHits) && rowHits > 0) {
      entry.hits = Math.floor(rowHits);
    }
    mem.set(key, entry);
    if (persistedHashes.size < MAX_PERSISTED_HASHES) {
      persistedHashes.add(key);
    }
    totalBytes += entry.byteLength;
    retainedBytes += entry.byteLength;
    hydratedEntries++;
    return false;
  }

  function finalizeHydration(earlyKeys, queuedDeletes) {
    if (hydratedEntries > 0) {
      lastKey = null;
      lastEntry = null;
      lastLen = -1;
    }
    if (earlyKeys) {
      for (let i = 0; i < earlyKeys.length; i++) {
        const ek = earlyKeys[i];
        const ev = mem.get(ek);
        if (ev) {
          touchLru(ek, ev, true);
          lastKey = ek;
          lastEntry = ev;
          lastLen = -1;
        }
      }
    }
    evictIfNeeded();
    if (queuedDeletes && canPersist && !closed) {
      scheduleBatchFlush();
    }
  }

  function hydrateFromRowList(rows) {
    if (closed) {
      hydrateDebug.skipReason = hydrateDebug.skipReason ?? "closed";
      return;
    }
    const beforeHydrated = hydratedEntries;
    hydrateDebug.deltaCount += rows.length;
    const earlyKeys = hydratedEntries === 0 && mem.size > 0 ? Array.from(mem.keys()) : null;
    const abiPrefix = expectedAbiKey ? `${expectedAbiKey}:` : "";
    const excessEnd = Math.max(0, rows.length - cap);
    let queuedDeletes = false;
    for (let i = 0; i < excessEnd; i++) {
      const staleRow = rows[i];
      rows[i] = null;
      if (staleRow?.hash) {
        evictions++;
        if (canPersist && !closed) {
          queueDelete(staleRow.hash);
          queuedDeletes = true;
        }
      }
    }
    for (let i = excessEnd; i < rows.length; i++) {
      const row = rows[i];
      rows[i] = null;
      if (closed) break;
      const rowAbiKey = row?.abiKey ? String(row.abiKey) : "";
      const rawBytes =
        row?.bytes instanceof Uint8Array
          ? row.bytes
          : row?.bytes instanceof ArrayBuffer
            ? new Uint8Array(row.bytes)
            : null;
      const rowHits = Number.isFinite(row?.hits)
        ? row.hits
        : Number.isFinite(row?.hitCount)
          ? row.hitCount
          : 0;
      if (hydrateEntry(row?.hash, rowAbiKey, rawBytes, earlyKeys, abiPrefix, rowHits)) {
        queuedDeletes = true;
      }
    }
    finalizeHydration(earlyKeys, queuedDeletes);
    if (
      hydratedEntries > beforeHydrated &&
      (hydrateDebug.skipReason === "all_early_keys" ||
        hydrateDebug.skipReason === "no_entries_added" ||
        hydrateDebug.skipReason === "empty_packed" ||
        hydrateDebug.skipReason === "host_null")
    ) {
      hydrateDebug.skipReason = null;
    }
  }

  function hydrateFromPackedBuffer(sab, count) {
    hydrateDebug.sharedBufferBytes = sab && typeof sab.byteLength === "number" ? sab.byteLength : 0;
    if (closed) {
      hydrateDebug.skipReason = "closed";
      return;
    }
    if (!(sab instanceof SharedArrayBuffer || sab instanceof ArrayBuffer)) {
      hydrateDebug.skipReason = "invalid_buffer";
      return;
    }
    const u8 = new Uint8Array(sab);
    const dv = new DataView(sab);
    const u32 = new Uint32Array(sab, 0, u8.byteLength >>> 2);
    if (u8.byteLength < 16 || dv.getUint32(0, true) !== 0x46455843 || dv.getUint32(4, true) !== 1) {
      hydrateDebug.skipReason = "bad_header";
      return;
    }
    const headerCount = dv.getUint32(8, true);
    const rowCount = count === undefined || count === null ? headerCount : Math.min(count >>> 0, headerCount);
    hydrateDebug.rowCount = rowCount;
    if (rowCount === 0) {
      hydrateDebug.skipReason = "empty_packed";
      return;
    }
    const isShared = typeof SharedArrayBuffer === "function" && sab instanceof SharedArrayBuffer;
    const decoder = typeof TextDecoder === "function" ? new TextDecoder() : null;
    const decodeScratch = decoder && isShared ? new Uint8Array(256) : null;
    const decodeAscii = (start, len) => {
      if (len === 0) return "";
      if (decoder && !isShared) return decoder.decode(u8.subarray(start, start + len));
      if (decoder && isShared) {
        if (len <= decodeScratch.byteLength) {
          decodeScratch.set(u8.subarray(start, start + len));
          return decoder.decode(decodeScratch.subarray(0, len));
        }
        return decoder.decode(u8.slice(start, start + len));
      }
      let s = "";
      for (let i = 0; i < len; i++) {
        s += String.fromCharCode(u8[start + i]);
      }
      return s;
    };
    const earlyKeys = hydratedEntries === 0 && mem.size > 0 ? Array.from(mem.keys()) : null;
    const abiPrefix = expectedAbiKey ? `${expectedAbiKey}:` : "";
    let expectedAbiBytes = null;
    if (expectedAbiKey.length > 0) {
      expectedAbiBytes = new Uint8Array(expectedAbiKey.length);
      for (let k = 0; k < expectedAbiKey.length; k++) {
        expectedAbiBytes[k] = expectedAbiKey.charCodeAt(k) & 0xff;
      }
    }
    const expectedAbiLen = expectedAbiBytes ? expectedAbiBytes.byteLength : 0;
    const excessEnd = Math.max(0, rowCount - cap);
    let queuedDeletes = false;
    let addedFromPacked = 0;
    let skippedEarly = 0;
    let off = 16;
    for (let i = 0; i < rowCount && off + 12 <= u8.byteLength; i++) {
      if (closed) {
        hydrateDebug.skipReason = "closed";
        break;
      }
      let hashLen, abiLen, bytesLen;
      if (u32) {
        const wOff = off >>> 2;
        hashLen = u32[wOff];
        abiLen = u32[wOff + 1];
        bytesLen = u32[wOff + 2];
      } else {
        hashLen = dv.getUint32(off, true);
        abiLen = dv.getUint32(off + 4, true);
        bytesLen = dv.getUint32(off + 8, true);
      }
      off += 12;
      if (off + hashLen + abiLen + bytesLen > u8.byteLength) {
        hydrateDebug.skipReason = "truncated";
        break;
      }
      const hash = decodeAscii(off, hashLen);
      off += hashLen;
      if (i < excessEnd) {
        off = (off + abiLen + bytesLen + 3) & ~3;
        if (hash) {
          evictions++;
          if (canPersist && !closed) {
            queueDelete(hash);
            queuedDeletes = true;
          }
        }
        continue;
      }
      let abiMatches = abiLen === expectedAbiLen;
      if (abiMatches && expectedAbiLen > 0) {
        for (let k = 0; k < expectedAbiLen; k++) {
          if (u8[off + k] !== expectedAbiBytes[k]) {
            abiMatches = false;
            break;
          }
        }
      }
      off += abiLen;
      if (!abiMatches) {
        off = (off + bytesLen + 3) & ~3;
        if (hash) {
          evictions++;
          if (canPersist && !closed) {
            queueDelete(hash);
            queuedDeletes = true;
          }
        }
        continue;
      }
      const bytesOff = off;
      off = (off + bytesLen + 3) & ~3;
      if (
        !hash ||
        bytesLen < 8 ||
        u8[bytesOff] !== 0x00 ||
        u8[bytesOff + 1] !== 0x61 ||
        u8[bytesOff + 2] !== 0x73 ||
        u8[bytesOff + 3] !== 0x6d
      ) {
        if (hash) {
          compileErrors++;
          evictions++;
          if (canPersist && !closed) {
            queueDelete(hash);
            queuedDeletes = true;
          }
        }
        continue;
      }
      const key =
        abiPrefix && !hash.startsWith(abiPrefix)
          ? abiPrefix + hash
          : hash;
      if (mem.has(key)) {
        skippedEarly++;
        continue;
      }
      const entry = {
        module: null,
        lazy: true,
        abiKey: expectedAbiKey,
        bytes: null,
        words: null,
        packedU8: u8,
        packedOff: bytesOff,
        byteLength: bytesLen,
      };
      mem.set(key, entry);
      if (persistedHashes.size < MAX_PERSISTED_HASHES) {
        persistedHashes.add(key);
      }
      totalBytes += bytesLen;
      retainedBytes += bytesLen;
      hydratedEntries++;
      addedFromPacked++;
    }
    if (addedFromPacked === 0 && !hydrateDebug.skipReason) {
      const keptRows = rowCount - excessEnd;
      hydrateDebug.skipReason = skippedEarly >= keptRows ? "all_early_keys" : "no_entries_added";
    }
    finalizeHydration(earlyKeys, queuedDeletes);
  }

  function hydrateCompiledModules(compiledModules) {
    if (closed || !compiledModules) return 0;
    const entries =
      compiledModules instanceof Map || Array.isArray(compiledModules)
        ? compiledModules
        : typeof compiledModules[Symbol.iterator] === "function"
          ? compiledModules
          : typeof compiledModules === "object"
            ? Object.entries(compiledModules)
            : null;
    if (!entries) return 0;
    const abiPrefix = expectedAbiKey ? `${expectedAbiKey}:` : "";
    const now = idleEvictThresholdMs > 0 ? nowMs() : sampledNowMs;
    if (idleEvictThresholdMs > 0) {
      sampledNowMs = now;
    }
    let installed = 0;
    let scanned = 0;
    let needsEvict = false;
    for (const pair of entries) {
      if (closed) break;
      scanned += 1;
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const rawHash = pair[0];
      const mod = pair[1];
      if (!rawHash || (typeof mod !== "object" && typeof mod !== "function") || mod === null) continue;
      const hashStr = String(rawHash);
      const key = abiPrefix && !hashStr.startsWith(abiPrefix) ? abiPrefix + hashStr : hashStr;
      const existing = mem.get(key);
      if (existing) {
        if ((existing.abiKey ?? "") !== expectedAbiKey) continue;
        if (existing.module === null) {
          existing.module = mod;
          existing.lazy = false;
          existing.fromSharedModule = true;
          existing.lastUsedAt = now;
          nudger.track(mod);
          releaseEntryBytes(existing);
          installed += 1;
        } else if (existing.packedU8 || (existing.bytes && !queuedWrites.has(key))) {
          releaseEntryBytes(existing);
        }
      } else {
        const entry = {
          module: mod,
          lazy: false,
          fromSharedModule: true,
          abiKey: expectedAbiKey,
          bytes: null,
          words: null,
          packedU8: null,
          packedOff: 0,
          byteLength: 0,
          lastUsedAt: now,
        };
        mem.set(key, entry);
        nudger.track(mod);
        hydratedEntries += 1;
        installed += 1;
        needsEvict = true;
      }
    }
    if (scanned > hydrateDebug.modCount) {
      hydrateDebug.modCount = scanned;
    }
    if (needsEvict) {
      evictIfNeeded();
    }
    return installed;
  }

  /**
   * Prioritize and precompile up to `limit` uncompiled entries in `mem`
   * using `selectPrecompileCandidates` with bounded concurrency.
   */
  async function precompileTopCandidates(compileFn = compileModule, limit = 256, options = {}) {
    if (closed || mem.size === 0) return 0;
    const compile = typeof compileFn === "function" ? compileFn : compileModule;
    const rawConcurrency =
      typeof options === "number" ? options : options?.concurrency;
    const maxConcurrency =
      Number.isFinite(rawConcurrency) && rawConcurrency > 0
        ? Math.floor(rawConcurrency)
        : 4;
    const candidates = selectPrecompileEntries(mem, limit, {
      preferSmaller: true,
      deterministicTieBreak: true,
    });
    if (candidates.length === 0) return 0;

    let nextIndex = 0;
    let compiled = 0;
    const workerCount = Math.min(maxConcurrency, candidates.length);

    async function worker() {
      while (!closed) {
        const idx = nextIndex++;
        if (idx >= candidates.length) break;
        const candidate = candidates[idx];
        candidates[idx] = null;
        const key = candidate.hash;
        const memEntry = candidate.entry;
        if (!memEntry || memEntry.module !== null || mem.get(key) !== memEntry) continue;
        let compileBytes = memEntry.packedU8
          ? memEntry.packedU8.slice(memEntry.packedOff, memEntry.packedOff + memEntry.byteLength)
          : memEntry.bytes
            ? HAS_SHARED_ARRAY_BUFFER && memEntry.bytes.buffer instanceof SharedArrayBuffer
              ? new Uint8Array(memEntry.bytes)
              : memEntry.bytes
            : null;
        if (!compileBytes) continue;
        try {
          const mod = await compile(compileBytes, candidate);
          compileBytes = null;
          if (closed) break;
          const current = mem.get(key);
          if (!current || current !== memEntry || current.module !== null) continue;
          if (!mod || (typeof mod !== "object" && typeof mod !== "function")) continue;
          current.module = mod;
          current.lazy = false;
          current.fromSharedModule = false;
          if (idleEvictThresholdMs > 0) {
            sampledNowMs = nowMs();
            current.lastUsedAt = sampledNowMs;
          }
          nudger.onCompile(mod);
          releaseEntryBytes(current);
          emitModuleCompiled(key, mod);
          compiled += 1;
        } catch {
          compileErrors++;
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return compiled;
  }

  const MAX_REHYDRATE_ATTEMPTS = 32;
  const staleRehydrateMs =
    Number.isFinite(rehydrateStaleMs) && rehydrateStaleMs > 0 ? rehydrateStaleMs : 35_000;
  let readySettled = false;
  let rehydrateInFlight = false;
  let rehydratePending = false;
  let rehydrateGen = 0;
  let rehydrateStartedAt = 0;
  let rehydrateAttempts = 0;
  let rehydrateHits = 0;
  let consecutiveZeroHitRehydrates = 0;
  const MAX_CONSECUTIVE_ZERO_HIT_REHYDRATES = 8;

  function applyHostResult(hostResult) {
    if (!hostResult || closed) return 0;
    if (Array.isArray(hostResult)) {
      return hostResult.length > 0 ? hydrateIncremental({ deltaRows: hostResult }) : 0;
    }
    if (typeof hostResult === "object") {
      const rowList =
        Array.isArray(hostResult.deltaRows) && hostResult.deltaRows.length > 0
          ? hostResult.deltaRows
          : Array.isArray(hostResult.rows) && hostResult.rows.length > 0
            ? hostResult.rows
            : null;
      return hydrateIncremental({
        sharedBuffer: hostResult.sharedBuffer ?? null,
        count: hostResult.count,
        deltaRows: rowList,
        compiledModules: hostResult.compiledModules ?? null,
      });
    }
    return 0;
  }

  function maybeRehydrateFromHost() {
    if (
      closed ||
      !readySettled ||
      rehydrateAttempts >= MAX_REHYDRATE_ATTEMPTS ||
      typeof hydrateFromHost !== "function"
    ) {
      return;
    }
    if (consecutiveZeroHitRehydrates >= MAX_CONSECUTIVE_ZERO_HIT_REHYDRATES) {
      rehydratePending = false;
      return;
    }
    const backoffShift = consecutiveZeroHitRehydrates >= 5 ? consecutiveZeroHitRehydrates - 4 : 0;
    const missStep = 256 << backoffShift;
    const atCheckpoint = misses === 32 || misses === 128 || (misses >= 256 && (misses & (missStep - 1)) === 0);
    if (!atCheckpoint && !rehydratePending) return;
    const needsMoreHydration =
      hydrateDebug.skipReason === "all_early_keys" ||
      hydratedEntries < 4096 ||
      (hydrateDebug.modCount || 0) < 4096;
    if (
      !needsMoreHydration &&
      hydrateDebug.sharedBufferBytes > 0 &&
      (hydrateDebug.rowCount || 0) >= 4096
    ) {
      rehydratePending = false;
      return;
    }
    const nowTime = nowMs();
    if (rehydrateInFlight && nowTime - rehydrateStartedAt < staleRehydrateMs) {
      if (atCheckpoint) {
        rehydratePending = true;
      }
      return;
    }
    rehydratePending = false;
    rehydrateGen += 1;
    const gen = rehydrateGen;
    rehydrateInFlight = true;
    rehydrateStartedAt = nowTime;
    rehydrateAttempts += 1;
    const rehydrateInfo = {
      rehydrate: true,
      hydratedEntries,
      rowCount: hydrateDebug.rowCount,
      modCount: hydrateDebug.modCount,
    };
    void Promise.resolve()
      .then(() => hydrateFromHost(rehydrateInfo))
      .then(
        (res) => {
          if (!closed) {
            if (applyHostResult(res) > 0) {
              rehydrateHits += 1;
              consecutiveZeroHitRehydrates = 0;
            } else {
              consecutiveZeroHitRehydrates += 1;
            }
          }
        },
        () => {
          if (!closed) {
            consecutiveZeroHitRehydrates += 1;
          }
        },
      )
      .finally(() => {
        if (rehydrateGen === gen) {
          rehydrateInFlight = false;
        }
      });
  }

  const ready = (async () => {
    const hydrateStart = nowMs();
    if (typeof hydrateFromHost === "function") {
      try {
        let hostResult = await hydrateFromHost();
        if (hostResult && typeof hostResult === "object" && !Array.isArray(hostResult)) {
          const rowList =
            Array.isArray(hostResult.deltaRows) && hostResult.deltaRows.length > 0
              ? hostResult.deltaRows
              : Array.isArray(hostResult.rows) && hostResult.rows.length > 0
                ? hostResult.rows
                : null;
          if (hostResult.sharedBuffer) {
            hydrateFromPackedBuffer(hostResult.sharedBuffer, hostResult.count);
            if (rowList) {
              hydrateFromRowList(rowList);
            }
            if (hostResult.compiledModules) {
              hydrateCompiledModules(hostResult.compiledModules);
            }
            hostResult = null;
            hydratedMs = Math.max(0, nowMs() - hydrateStart);
            return;
          }
          if (rowList || hostResult.compiledModules) {
            if (rowList) {
              hydrateFromRowList(rowList);
            }
            if (hostResult.compiledModules) {
              if (!rowList) {
                hydrateDebug.skipReason = "compiled_only_no_shared_buffer";
              }
              hydrateCompiledModules(hostResult.compiledModules);
            }
            hostResult = null;
            hydratedMs = Math.max(0, nowMs() - hydrateStart);
            return;
          }
        }
        if (Array.isArray(hostResult)) {
          hydrateFromRowList(hostResult);
          hostResult = null;
          hydratedMs = Math.max(0, nowMs() - hydrateStart);
          return;
        }
        hydrateDebug.skipReason = "host_null";
      } catch (err) {
        hydrateDebug.skipReason = `host_error:${err?.name || "Error"}`;
        // Fall back to direct IndexedDB hydration below.
      }
    }
    const db = await openDb();
    if (!db || closed || closePromise) {
      if (!db && !hydrateDebug.skipReason) {
        hydrateDebug.skipReason = "no_idb";
      }
      hydratedMs = Math.max(0, nowMs() - hydrateStart);
      return;
    }
    await new Promise((resolve) => {
      try {
        const tx = db.transaction("modules", "readonly");
        const store = tx.objectStore("modules");
        const req = store.getAll();
        req.onsuccess = () => {
          if (closed) {
            resolve();
            return;
          }
          let rows = Array.isArray(req.result) ? req.result : [];
          hydrateFromRowList(rows);
          rows = null;
          resolve();
        };
        req.onerror = () => {
          idbErrors += 1;
          resolve();
        };
        tx.onerror = () => {
          idbErrors += 1;
          resolve();
        };
        tx.onabort = () => {
          idbErrors += 1;
          resolve();
        };
      } catch {
        idbErrors += 1;
        resolve();
      }
    });
    hydratedMs = Math.max(0, nowMs() - hydrateStart);
  })().finally(() => {
    readySettled = true;
    if (!closed && typeof hydrateFromHost === "function" && hydratedEntries <= 512 && misses >= 16) {
      rehydratePending = true;
    }
  });

  function subRetainedBytes(entry) {
    if (entry && (entry.bytes || entry.packedU8)) {
      retainedBytes = Math.max(0, retainedBytes - entry.byteLength);
    }
  }

  function releaseEntryBytes(entry) {
    if (entry && (entry.bytes || entry.packedU8)) {
      retainedBytes = Math.max(0, retainedBytes - entry.byteLength);
      entry.bytes = null;
      entry.words = null;
      entry.packedU8 = null;
      entry.packedOff = 0;
    }
  }

  function touchLru(hash, entry, isExisting = false, knownAbsent = false) {
    if (hash === lastKey && entry === lastEntry) return;
    if (isExisting) {
      if (mem.size === 1) return;
      mem.delete(hash);
      mem.set(hash, entry);
      return;
    }
    const prev = knownAbsent ? undefined : mem.get(hash);
    if (prev) {
      totalBytes -= prev.byteLength;
      releaseEntryBytes(prev);
      if (prev.module !== null) {
        prev.module = null;
        nudger.onRelease();
      }
      mem.delete(hash);
    }
    mem.set(hash, entry);
    totalBytes += entry.byteLength;
    if (entry.bytes || entry.packedU8) retainedBytes += entry.byteLength;
  }

  function trackIdbOp(promise) {
    pendingWrites.add(promise);
    return promise.finally(() => {
      pendingWrites.delete(promise);
    });
  }

  function evictIfNeeded() {
    if (mem.size <= cap && totalBytes <= byteCap) return;
    let evictedAny = false;
    for (const [oldestKey, oldestEntry] of mem) {
      if (mem.size <= cap && totalBytes <= byteCap) break;
      mem.delete(oldestKey);
      emittedCompiledHashes?.delete(oldestKey);
      if (oldestEntry) {
        totalBytes = Math.max(0, totalBytes - oldestEntry.byteLength);
        subRetainedBytes(oldestEntry);
        if (oldestEntry.module !== null) {
          oldestEntry.module = null;
          nudger.onRelease();
        }
      }
      evictions++;
      if (oldestKey === lastKey) {
        lastKey = null;
        lastEntry = null;
        lastLen = -1;
      }
      if (canPersist && !closed) {
        queueDelete(oldestKey);
        evictedAny = true;
      }
    }
    if (evictedAny && canPersist && !closed) {
      scheduleBatchFlush();
    }
  }

  function submitIdbBatch(db, doClear, ops) {
    const batchEpoch = txEpoch;
    idbTransactions += 1;
    const txPromise = new Promise((resolve) => {
      let settled = false;
      const done = (isError = false) => {
        if (settled) return;
        settled = true;
        if (batchEpoch === txEpoch) {
          if (isError) {
            idbErrors += 1;
          } else {
            idbCommittedTransactions += 1;
            if (doClear) persistedHashes.clear();
            for (let i = 0; i < ops.length; i++) {
              const [hash, item] = ops[i];
              if (item.op === "delete") {
                persistedHashes.delete(hash);
              } else if (item.op === "put") {
                if (persistedHashes.size < MAX_PERSISTED_HASHES) {
                  persistedHashes.add(hash);
                }
                if (item.bytes) {
                  const entry = mem.get(hash);
                  if (entry && entry.bytes === item.bytes) {
                    releaseEntryBytes(entry);
                  }
                  item.bytes = null;
                }
              }
            }
          }
        }
        resolve();
      };
      try {
        const tx = db.transaction("modules", "readwrite");
        tx.oncomplete = () => done(false);
        tx.onerror = () => done(true);
        tx.onabort = () => done(true);
        const store = tx.objectStore("modules");
        if (doClear) {
          store.clear();
        }
        for (let i = 0; i < ops.length; i++) {
          const [hash, item] = ops[i];
          if (item.op === "delete") {
            store.delete(hash);
          } else {
            store.put({ hash, abiKey: expectedAbiKey, bytes: item.bytes });
          }
        }
        if (typeof tx.commit === "function") {
          tx.commit();
        }
      } catch {
        done(true);
      }
    });
    return trackIdbOp(txPromise);
  }

  function forwardPersistBatch(doClear, ops) {
    if (typeof onPersist !== "function") return false;
    if (!doClear && ops.length === 0) return true;
    const totalChunks = ops.length === 0 ? 1 : Math.ceil(ops.length / BATCH_FLUSH_THRESHOLD);
    for (let c = 0; c < totalChunks; c++) {
      const start = c * BATCH_FLUSH_THRESHOLD;
      const end = Math.min(ops.length, start + BATCH_FLUSH_THRESHOLD);
      const chunkClear = c === 0 && doClear;
      idbTransactions += 1;
      try {
        const payloadOps = new Array(end - start);
        for (let i = start; i < end; i++) {
          const [hash, item] = ops[i];
          payloadOps[i - start] =
            item.op === "delete"
              ? { hash, op: "delete" }
              : { hash, op: "put", abiKey: expectedAbiKey, bytes: item.bytes };
        }
        onPersist({ dbName, clear: chunkClear, ops: payloadOps });
        idbCommittedTransactions += 1;
        if (chunkClear) persistedHashes.clear();
        for (let i = start; i < end; i++) {
          const [hash, item] = ops[i];
          if (item.op === "delete") {
            persistedHashes.delete(hash);
          } else if (item.op === "put") {
            if (persistedHashes.size < MAX_PERSISTED_HASHES) {
              persistedHashes.add(hash);
            }
            if (item.bytes) {
              const entry = mem.get(hash);
              if (entry && entry.bytes === item.bytes) {
                releaseEntryBytes(entry);
              }
              item.bytes = null;
            }
          }
        }
      } catch {
        idbErrors += 1;
        return false;
      }
    }
    return true;
  }

  function drainQueuedWritesForPersist() {
    if (typeof onPersist !== "function") return false;
    const doClear = queuedClear;
    queuedClear = false;
    const total = queuedWrites.size;
    if (!doClear && total === 0) return true;
    if (total === 0) {
      queuedBytes = 0;
      return forwardPersistBatch(true, EMPTY_OPS);
    }
    const items = [];
    let payloadOps = [];
    let chunkIndex = 0;
    let ok = true;
    const flushChunk = (chunkClear) => {
      idbTransactions += 1;
      try {
        onPersist({ dbName, clear: chunkClear, ops: payloadOps });
        idbCommittedTransactions += 1;
        if (chunkClear) persistedHashes.clear();
        for (let i = 0; i < items.length; i++) {
          const opObj = payloadOps[i];
          const item = items[i];
          const hash = opObj.hash;
          if (item.op === "delete") {
            persistedHashes.delete(hash);
          } else if (item.op === "put") {
            if (persistedHashes.size < MAX_PERSISTED_HASHES) {
              persistedHashes.add(hash);
            }
            if (item.bytes) {
              const entry = mem.get(hash);
              if (entry && entry.bytes === item.bytes) {
                releaseEntryBytes(entry);
              }
              item.bytes = null;
            }
          }
        }
        return true;
      } catch {
        idbErrors += 1;
        return false;
      }
    };
    for (const [hash, item] of queuedWrites) {
      items.push(item);
      payloadOps.push(
        item.op === "delete"
          ? { hash, op: "delete" }
          : { hash, op: "put", abiKey: expectedAbiKey, bytes: item.bytes },
      );
      if (payloadOps.length >= BATCH_FLUSH_THRESHOLD) {
        const chunkClear = chunkIndex === 0 && doClear;
        chunkIndex += 1;
        ok = flushChunk(chunkClear);
        items.length = 0;
        payloadOps = [];
        if (!ok) break;
      }
    }
    queuedWrites.clear();
    queuedBytes = 0;
    if (ok && payloadOps.length > 0) {
      ok = flushChunk(chunkIndex === 0 && doClear);
    }
    return ok;
  }

  async function drainQueuedWrites() {
    if (typeof onPersist === "function") {
      flushScheduled = false;
      drainQueuedWritesForPersist();
      return;
    }
    const db = openedDb ?? (await openDb());
    flushScheduled = false;
    const doClear = queuedClear;
    queuedClear = false;
    if (!db) {
      queuedWrites.clear();
      queuedBytes = 0;
      return;
    }
    const ops = queuedWrites.size > 0 ? Array.from(queuedWrites.entries()) : EMPTY_OPS;
    queuedWrites.clear();
    queuedBytes = 0;
    if (!doClear && ops.length === 0) return;
    await submitIdbBatch(db, doClear, ops);
  }

  function cancelScheduledTimer() {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (flushTimerKick) {
      const kick = flushTimerKick;
      flushTimerKick = null;
      flushScheduled = false;
      kick(false);
    }
  }

  function scheduleBatchFlush() {
    if (closed) return;
    if ((openedDb !== null || typeof onPersist === "function") && queuedWrites.size >= BATCH_FLUSH_THRESHOLD) {
      flushRemainingSync();
      return;
    }
    if (flushScheduled) return;
    flushScheduled = true;
    const p = new Promise((resolve) => {
      let settled = false;
      const run = (doDrain) => {
        if (settled) return;
        settled = true;
        flushTimer = undefined;
        flushTimerKick = null;
        if (!doDrain) {
          resolve();
          return;
        }
        void drainQueuedWrites().then(resolve, resolve);
      };
      flushTimerKick = run;
      if (BATCH_FLUSH_DELAY_MS === 0) {
        queueMicrotask(() => run(true));
      } else {
        flushTimer = setTimeout(() => run(true), BATCH_FLUSH_DELAY_MS);
        flushTimer?.unref?.();
      }
    });
    void trackIdbOp(p);
  }

  function setQueuedOp(hash, item) {
    const prev = queuedWrites.get(hash);
    if (prev?.op === "put") {
      queuedBytes = Math.max(0, queuedBytes - prev.bytes.byteLength);
      queuedWrites.delete(hash);
    }
    queuedWrites.set(hash, item);
    if (item.op === "put") {
      queuedBytes += item.bytes.byteLength;
      if (queuedWrites.size > pendingWritesCap || queuedBytes > pendingBytesCap) {
        for (const [k, v] of queuedWrites) {
          if (queuedWrites.size <= pendingWritesCap && queuedBytes <= pendingBytesCap) break;
          if (k === hash || v.op !== "put") continue;
          queuedWrites.delete(k);
          queuedBytes = Math.max(0, queuedBytes - v.bytes.byteLength);
          const droppedEntry = mem.get(k);
          if (droppedEntry && droppedEntry.bytes === v.bytes) {
            releaseEntryBytes(droppedEntry);
          }
          v.bytes = null;
          idbDroppedPendingOps += 1;
        }
      }
    }
  }

  function queueDelete(hash) {
    persistedHashes.delete(hash);
    setQueuedOp(hash, { op: "delete" });
  }

  function deleteEntry(hash) {
    queueDelete(hash);
    scheduleBatchFlush();
  }

  function clearIdbStore() {
    persistedHashes.clear();
    queuedWrites.clear();
    queuedBytes = 0;
    queuedClear = true;
    scheduleBatchFlush();
  }

  function persistEntry(hash, bytes) {
    if (persistedHashes.has(hash)) {
      idbDeduplicatedPuts += 1;
      const entry = mem.get(hash);
      if (entry && entry.bytes === bytes) {
        releaseEntryBytes(entry);
      }
      return;
    }
    setQueuedOp(hash, { op: "put", bytes });
    scheduleBatchFlush();
  }

  function evictEntry(key, isCompileError = false) {
    const prev = mem.get(key);
    if (prev) {
      totalBytes = Math.max(0, totalBytes - prev.byteLength);
      subRetainedBytes(prev);
      if (prev.module !== null) {
        prev.module = null;
        nudger.onRelease();
      }
    }
    mem.delete(key);
    emittedCompiledHashes?.delete(key);
    evictions++;
    if (isCompileError) compileErrors++;
    if (key === lastKey) {
      lastKey = null;
      lastEntry = null;
      lastLen = -1;
    }
    if (canPersist && !closed) {
      deleteEntry(key);
    }
  }

  function entryBytesMatch(entry, bytes) {
    if (entry.bytes) {
      return bytesEqual(entry.bytes, bytes, entry.words);
    }
    if (entry.packedU8) {
      return bytesEqual(entry.packedU8, bytes, null, entry.packedOff, entry.byteLength);
    }
    return true;
  }

  function materializeEntry(key, entry, callerBytes = null) {
    if (entry.module !== null) return entry.module;
    const hasCallerBytes = callerBytes instanceof Uint8Array;
    if (!entry.lazy || (!entry.bytes && !entry.packedU8 && !hasCallerBytes)) {
      evictEntry(key, true);
      return null;
    }
    const t0 = nowMs();
    let mod;
    try {
      const callerIsNonSab =
        hasCallerBytes &&
        !(HAS_SHARED_ARRAY_BUFFER && callerBytes.buffer instanceof SharedArrayBuffer);
      const entryBytesIsNonSab =
        !hasCallerBytes &&
        !entry.packedU8 &&
        entry.bytes &&
        !(HAS_SHARED_ARRAY_BUFFER && entry.bytes.buffer instanceof SharedArrayBuffer);
      const compileBytes = callerIsNonSab
        ? callerBytes
        : entryBytesIsNonSab
          ? entry.bytes
          : canUseCompileScratch
            ? hasCallerBytes
              ? copyToCompileScratch(callerBytes, 0, callerBytes.byteLength)
              : entry.packedU8
                ? copyToCompileScratch(entry.packedU8, entry.packedOff, entry.byteLength)
                : copyToCompileScratch(entry.bytes, 0, entry.bytes.byteLength)
            : entry.packedU8
              ? entry.packedU8.slice(entry.packedOff, entry.packedOff + entry.byteLength)
              : HAS_SHARED_ARRAY_BUFFER && entry.bytes.buffer instanceof SharedArrayBuffer
                ? new Uint8Array(entry.bytes)
                : entry.bytes;
      mod = compileModule(compileBytes);
    } catch {
      evictEntry(key, true);
      return null;
    }
    const t1 = nowMs();
    lazyMaterializations += 1;
    lazyMaterializeMs += Math.max(0, t1 - t0);
    entry.module = mod;
    entry.lazy = false;
    entry.fromSharedModule = false;
    if (idleEvictThresholdMs > 0) {
      sampledNowMs = t1;
      entry.lastUsedAt = t1;
    }
    nudger.onCompile(mod);
    releaseEntryBytes(entry);
    emitModuleCompiled(key, mod);
    return mod;
  }

  function evictIdleModules(nowTime = nowMs(), idleMs = idleEvictThresholdMs, protectHot = false, minResident = 0, maxDrops = 512) {
    if (closed || !(idleMs > 0)) return 0;
    let residentCount = 0;
    if (minResident > 0) {
      for (const entry of mem.values()) {
        if (entry.module !== null) residentCount += 1;
      }
      if (residentCount <= minResident) return 0;
    }
    const dropCap = typeof maxDrops === "number" && Number.isFinite(maxDrops) && maxDrops > 0 ? Math.floor(maxDrops) : Infinity;
    let dropped = 0;
    for (const entry of mem.values()) {
      if (dropped >= dropCap) {
        break;
      }
      if (minResident > 0 && residentCount <= minResident) {
        break;
      }
      if (entry.module === null || typeof entry.lastUsedAt !== "number") {
        continue;
      }
      if (protectHot && entry === lastEntry) {
        continue;
      }
      const isHotOrShared = (entry.hits ?? 0) >= 2 || entry.fromSharedModule === true;
      const effectiveIdleMs = protectHot && isHotOrShared ? idleMs * 4 : idleMs;
      if (nowTime - entry.lastUsedAt >= effectiveIdleMs) {
        entry.module = null;
        entry.lazy = true;
        entry.fromSharedModule = false;
        if (entry === lastEntry) {
          lastKey = null;
          lastEntry = null;
          lastLen = -1;
        }
        idleModuleDrops += 1;
        dropped += 1;
        if (minResident > 0) residentCount -= 1;
      }
    }
    if (dropped > 0) {
      if (typeof nudger.onReleaseBatch === "function") {
        nudger.onReleaseBatch(dropped);
      } else {
        for (let i = 0; i < dropped; i++) {
          nudger.onRelease();
        }
      }
      compileScratchBuf = null;
      compileScratchU8 = null;
    }
    return dropped;
  }

  function maybeCheckIdleModules() {
    if (idleEvictThresholdMs > 0 && (++accessCount & 63) === 0) {
      sampledNowMs = nowMs();
      if (sampledNowMs - lastIdleSweepMs >= Math.min(idleEvictThresholdMs, 15000)) {
        lastIdleSweepMs = sampledNowMs;
        evictIdleModules(sampledNowMs, idleEvictThresholdMs, true, idleResidentFloor);
      }
    }
  }

  function getOrCompile(bytes, options) {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("getOrCompile requires a Uint8Array");
    }
    const takeOwnership = options ? Boolean(options.takeOwnership) : false;
    const beforeCompile = options ? options.beforeCompile ?? null : null;
    maybeCheckIdleModules();
    const hashStart = wallNowMs();
    const len = computeHashPair(bytes);
    totalHashMs += Math.max(0, wallNowMs() - hashStart);
    const h1 = lastHashH1;
    const h2 = lastHashH2;
    if (
      lastEntry !== null &&
      lastLen === len &&
      lastH1 === h1 &&
      lastH2 === h2 &&
      entryBytesMatch(lastEntry, bytes)
    ) {
      const wasHit = lastEntry.module !== null;
      const mod = lastEntry.module ?? materializeEntry(lastKey, lastEntry, bytes);
      if (mod !== null) {
        if (idleEvictThresholdMs > 0) lastEntry.lastUsedAt = sampledNowMs;
        lastEntry.hits = (lastEntry.hits ?? 0) + 1;
        hits++;
        if (wasHit && lastEntry.fromSharedModule) sharedModuleHits++;
        bytesSaved += len;
        return mod;
      }
    }
    const hashKey = formatHashKey(h1, h2, len);
    const hash = expectedAbiKey ? `${expectedAbiKey}:${hashKey}` : hashKey;
    const existing = mem.get(hash);
    let knownAbsent = !existing;
    if (existing) {
      if ((existing.abiKey ?? "") !== expectedAbiKey || (existing.module == null && !existing.lazy)) {
        evictEntry(hash, existing.module == null);
        knownAbsent = true;
      } else if (entryBytesMatch(existing, bytes)) {
        const wasHit = existing.module !== null;
        const mod = existing.module ?? materializeEntry(hash, existing, bytes);
        if (mod !== null) {
          if (idleEvictThresholdMs > 0) existing.lastUsedAt = sampledNowMs;
          existing.hits = (existing.hits ?? 0) + 1;
          touchLru(hash, existing, true);
          lastKey = hash;
          lastEntry = existing;
          lastH1 = h1;
          lastH2 = h2;
          lastLen = len;
          hits++;
          if (wasHit && existing.fromSharedModule) sharedModuleHits++;
          bytesSaved += len;
          return mod;
        }
        knownAbsent = true;
      }
    }
    misses++;
    maybeRehydrateFromHost();
    const isSab = typeof SharedArrayBuffer === "function" && bytes.buffer instanceof SharedArrayBuffer;
    const owned = takeOwnership && !isSab ? bytes : new Uint8Array(bytes);
    if (beforeCompile) {
      beforeCompile(owned);
    }
    const compileStart = nowMs();
    let module;
    try {
      module = compileModule(owned);
    } catch (err) {
      compileErrors++;
      throw err;
    }
    const compileElapsed = Math.max(0, nowMs() - compileStart);
    compileCount++;
    totalCompileMs += compileElapsed;
    lastCompileMs = compileElapsed;
    nudger.onCompile(module);
    if (closed) {
      nudger.onRelease();
      return module;
    }
    const entry = {
      module,
      lazy: false,
      abiKey: expectedAbiKey,
      bytes: canPersist ? owned : null,
      words: null,
      packedU8: null,
      packedOff: 0,
      byteLength: owned.byteLength,
      lastUsedAt: idleEvictThresholdMs > 0 ? (sampledNowMs = nowMs()) : 0,
    };
    touchLru(hash, entry, false, knownAbsent);
    lastKey = hash;
    lastEntry = entry;
    lastH1 = h1;
    lastH2 = h2;
    lastLen = len;
    evictIfNeeded();
    stores++;
    if (canPersist && !closed) {
      persistEntry(hash, owned);
    }
    emitModuleCompiled(hash, module);
    return module;
  }

  function get(hash) {
    if (closed) return undefined;
    maybeCheckIdleModules();
    const key = toCacheKey(hash);
    if (key === lastKey && lastEntry !== null) {
      if ((lastEntry.abiKey ?? "") !== expectedAbiKey || (lastEntry.module == null && !lastEntry.lazy)) {
        evictEntry(key, lastEntry.module == null);
        return undefined;
      }
      if (lastEntry.module === null && !lastEntry.bytes && !lastEntry.packedU8) {
        return undefined;
      }
      const wasHit = lastEntry.module !== null;
      const mod = lastEntry.module ?? materializeEntry(key, lastEntry);
      if (mod !== null) {
        if (idleEvictThresholdMs > 0) lastEntry.lastUsedAt = sampledNowMs;
        lastEntry.hits = (lastEntry.hits ?? 0) + 1;
        if (wasHit && lastEntry.fromSharedModule) sharedModuleHits++;
      }
      return mod === null ? undefined : mod;
    }
    const entry = mem.get(key);
    if (!entry) return undefined;
    if ((entry.abiKey ?? "") !== expectedAbiKey || (entry.module == null && !entry.lazy)) {
      evictEntry(key, entry.module == null);
      return undefined;
    }
    if (entry.module === null && !entry.bytes && !entry.packedU8) {
      return undefined;
    }
    const wasHit = entry.module !== null;
    const mod = entry.module ?? materializeEntry(key, entry);
    if (mod === null) return undefined;
    if (idleEvictThresholdMs > 0) entry.lastUsedAt = sampledNowMs;
    entry.hits = (entry.hits ?? 0) + 1;
    if (wasHit && entry.fromSharedModule) sharedModuleHits++;
    touchLru(key, entry, true);
    lastKey = key;
    lastEntry = entry;
    lastLen = -1;
    return mod;
  }

  function set(hash, module, bytes = null) {
    if (closed) return;
    const key = toCacheKey(hash);
    const byteLength = bytes instanceof Uint8Array ? bytes.byteLength : 0;
    if (module !== null && module !== undefined) {
      nudger.track(module);
    }
    const entry = {
      module,
      lazy: false,
      abiKey: expectedAbiKey,
      bytes: null,
      words: null,
      packedU8: null,
      packedOff: 0,
      byteLength,
      lastUsedAt: idleEvictThresholdMs > 0 ? (sampledNowMs = nowMs()) : 0,
    };
    touchLru(key, entry, false);
    lastKey = key;
    lastEntry = entry;
    lastLen = -1;
    evictIfNeeded();
    emitModuleCompiled(key, module);
  }

  function clear() {
    for (const entry of mem.values()) {
      if (entry.module !== null) {
        entry.module = null;
        nudger.onRelease();
      }
      releaseEntryBytes(entry);
    }
    mem.clear();
    emittedCompiledHashes?.clear();
    cachedU32Buf = null;
    cachedU32View = null;
    compileScratchBuf = null;
    compileScratchU8 = null;
    lastKey = null;
    lastEntry = null;
    lastLen = -1;
    hits = 0;
    misses = 0;
    stores = 0;
    bytesSaved = 0;
    totalBytes = 0;
    retainedBytes = 0;
    evictions = 0;
    compileCount = 0;
    compileErrors = 0;
    hydratedEntries = 0;
    sharedModuleHits = 0;
    hydrateDebug = {
      sharedBufferBytes: 0,
      rowCount: 0,
      deltaCount: 0,
      modCount: 0,
      skipReason: null,
    };
    lazyMaterializations = 0;
    lazyMaterializeMs = 0;
    totalCompileMs = 0;
    lastCompileMs = 0;
    totalHashMs = 0;
    rehydrateAttempts = 0;
    rehydrateHits = 0;
    consecutiveZeroHitRehydrates = 0;
    rehydrateInFlight = false;
    rehydratePending = false;
    rehydrateGen += 1;
    rehydrateStartedAt = 0;
    sampledNowMs = idleEvictThresholdMs > 0 ? nowMs() : 0;
    lastIdleSweepMs = sampledNowMs;
    txEpoch += 1;
    idbTransactions = 0;
    idbCommittedTransactions = 0;
    idbDroppedPendingOps = 0;
    idbDeduplicatedPuts = 0;
    persistedHashes.clear();
    if (canPersist && !closed) {
      clearIdbStore();
    }
  }

  function flushRemainingSync() {
    if (closed || (queuedWrites.size === 0 && !queuedClear)) {
      cancelScheduledTimer();
      return;
    }
    const hasPersistHook = typeof onPersist === "function";
    if (!hasPersistHook && openedDb === null) return;
    cancelScheduledTimer();
    if (hasPersistHook) {
      drainQueuedWritesForPersist();
    } else {
      const doClear = queuedClear;
      queuedClear = false;
      const ops = queuedWrites.size > 0 ? Array.from(queuedWrites.entries()) : EMPTY_OPS;
      queuedWrites.clear();
      queuedBytes = 0;
      void submitIdbBatch(openedDb, doClear, ops);
    }
  }

  async function flush() {
    if (closed) return;
    flushRemainingSync();
    await ready;
    while (!closed && (pendingWrites.size > 0 || queuedWrites.size > 0 || queuedClear)) {
      if (queuedWrites.size > 0 || queuedClear) {
        if (openedDb !== null || typeof onPersist === "function") {
          flushRemainingSync();
        } else {
          cancelScheduledTimer();
          await drainQueuedWrites();
        }
      }
      if (pendingWrites.size > 0) {
        await Promise.allSettled(pendingWrites);
      } else {
        await Promise.resolve();
      }
    }
  }

  function close() {
    if (closePromise) return closePromise;
    if (!closed) {
      flushRemainingSync();
    }
    closePromise = (async () => {
      if (closed) return;
      try {
        await flush();
      } finally {
        closed = true;
        cancelScheduledTimer();
        queuedWrites.clear();
        queuedBytes = 0;
        queuedClear = false;
        for (const entry of mem.values()) {
          if (entry.module !== null) {
            entry.module = null;
            nudger.onRelease();
          }
          releaseEntryBytes(entry);
        }
        mem.clear();
        nudger.forceNudge?.();
        emittedCompiledHashes?.clear();
        persistedHashes.clear();
        cachedU32Buf = null;
        cachedU32View = null;
        compileScratchBuf = null;
        totalBytes = 0;
        retainedBytes = 0;
        lastKey = null;
        lastEntry = null;
        lastH1 = 0;
        lastH2 = 0;
        lastLen = -1;
        if (openedDb) {
          const db = openedDb;
          openedDb = null;
          dbPromise = null;
          try {
            db.close?.();
          } catch {
            // ignore
          }
        } else {
          dbPromise = null;
        }
      }
    })();
    return closePromise;
  }

  function getStats() {
    const lookups = hits + misses;
    const hitRate = lookups > 0 ? Math.min(1, Math.max(0, hits / lookups)) : 0;
    const committedTx = Math.min(idbCommittedTransactions, idbTransactions);
    return {
      hits,
      misses,
      stores,
      hitRate,
      entries: mem.size,
      maxEntries: cap,
      totalBytes,
      retainedBytes,
      maxTotalBytes: Number.isFinite(byteCap) ? byteCap : null,
      bytesSaved,
      evictions,
      compileCount,
      compileErrors,
      hydratedEntries,
      sharedModuleHits,
      hydratedMs,
      hydrateDebug: { ...hydrateDebug },
      rehydrateAttempts,
      rehydrateHits,
      lazyMaterializations,
      lazyMaterializeMs,
      totalCompileMs,
      avgCompileMs: compileCount > 0 ? totalCompileMs / compileCount : 0,
      lastCompileMs,
      totalHashMs,
      idbErrors,
      idbTransactions,
      idbCommittedTransactions: committedTx,
      idbPendingOps: queuedWrites.size,
      idbDroppedPendingOps,
      idbDeduplicatedPuts,
      gcStats: {
        ...nudger.getStats(),
        idleModuleDrops,
      },
      backend: hasIdb ? "indexeddb" : "memory",
      closed,
    };
  }

  function hydrateIncremental({ sharedBuffer = null, count = undefined, deltaRows = null, compiledModules = null } = {}) {
    if (closed) return 0;
    const before = hydratedEntries;
    if (sharedBuffer) {
      hydrateDebug.skipReason = null;
      hydrateFromPackedBuffer(sharedBuffer, count);
    }
    if (Array.isArray(deltaRows) && deltaRows.length > 0) {
      hydrateFromRowList(deltaRows);
    }
    let installedMods = 0;
    if (compiledModules) {
      installedMods = hydrateCompiledModules(compiledModules);
    }
    const addedEntries = hydratedEntries - before;
    if (addedEntries > 0 || installedMods > 0) {
      hydrateDebug.skipReason = null;
    }
    return addedEntries > 0 ? addedEntries : installedMods;
  }

  return {
    backend: hasIdb ? "indexeddb" : "memory",
    ready,
    getOrCompile,
    get,
    set,
    clear,
    evictIdleModules,
    hydrateCompiledModules,
    hydrateIncremental,
    precompileTopCandidates,
    flush,
    flushSync: flushRemainingSync,
    close,
    getStats,
  };
}

function selectPrecompileEntries(entries, limit = 256, options = {}) {
  const cap = Number.isFinite(limit) ? Math.floor(limit) : 256;
  if (!entries || cap <= 0) return [];
  const preferSmaller = Boolean(options?.preferSmaller);
  const deterministicTieBreak = Boolean(options?.deterministicTieBreak);
  const list = [];
  const pushCandidate = (item, fallbackKey = null) => {
    if (!item || typeof item !== "object") return;
    if (item.module !== null && item.module !== undefined) return;
    const byteLength = Number.isFinite(item.byteLength)
      ? item.byteLength
      : item.bytes?.byteLength ?? 0;
    if (byteLength < 8) return;
    const hitScore = Number.isFinite(item.hits)
      ? item.hits
      : Number.isFinite(item.hitCount)
        ? item.hitCount
        : 0;
    const hash = item.hash ?? fallbackKey;
    list.push({
      hash,
      hashKey: deterministicTieBreak
        ? typeof hash === "string"
          ? hash
          : String(hash ?? "")
        : "",
      entry: item,
      hits: Math.max(0, hitScore),
      byteLength,
    });
  };

  if (entries instanceof Map) {
    for (const [k, v] of entries) {
      pushCandidate(v, k);
    }
  } else if (typeof entries[Symbol.iterator] === "function") {
    for (const item of entries) {
      if (Array.isArray(item) && item.length >= 2) {
        pushCandidate(item[1], item[0]);
      } else {
        pushCandidate(item);
      }
    }
  }

  list.sort((a, b) => {
    if (b.hits !== a.hits) return b.hits - a.hits;
    if (a.byteLength !== b.byteLength) {
      return preferSmaller ? a.byteLength - b.byteLength : b.byteLength - a.byteLength;
    }
    if (deterministicTieBreak && a.hashKey !== b.hashKey) {
      return a.hashKey < b.hashKey ? -1 : 1;
    }
    return 0;
  });

  if (list.length > cap) {
    list.length = cap;
  }
  return list;
}

/**
 * Prioritize uncompiled hydrated/cached Wasm entries for background
 * precompilation by hit count (descending) then byte size (descending),
 * capped at `limit` (default 256).
 */
export function selectPrecompileCandidates(entries, limit = 256) {
  const list = selectPrecompileEntries(entries, limit);
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    list[i] =
      c.hash !== undefined && c.hash !== null && c.entry.hash !== c.hash
        ? { ...c.entry, hash: c.hash }
        : c.entry;
  }
  return list;
}
