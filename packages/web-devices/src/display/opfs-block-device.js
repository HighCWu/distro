// SPDX-License-Identifier: MIT
// Sparse-extent, clean-flush, and snapshot writeGeneration hygiene adapted from
// pithings/unkernel (js/core/opfs-disk.ts & js/core/block.ts, MIT);
// see THIRD_PARTY_NOTICES.md.

const MAX_OPFS_DISK_BYTES = 4 * 1024 * 1024 * 1024;
const SEED_CHUNK_BYTES = 4 * 1024 * 1024;

function generateDiskUid(name) {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `opfs-${name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function toUint8Array(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  throw new TypeError("OpfsBlockDevice buffer must be a Uint8Array or ArrayBuffer");
}

function validateSpan(offset, length, capacity, sectorSize, opName) {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(`${opName} offset must be a non-negative safe integer`);
  }
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`${opName} length must be a non-negative safe integer`);
  }
  if (offset % sectorSize !== 0 || length % sectorSize !== 0) {
    throw new RangeError(`${opName} range must be aligned to ${sectorSize}-byte sectors`);
  }
  if (length > capacity - offset) {
    throw new RangeError(`${opName} range [${offset}, ${offset + length}) exceeds capacity ${capacity}`);
  }
}

const FILE_ERROR_NAMES = {
  [-1]: "FILE_ERROR_FAILED",
  [-2]: "FILE_ERROR_IN_USE",
  [-3]: "FILE_ERROR_EXISTS",
  [-4]: "FILE_ERROR_NOT_FOUND",
  [-5]: "FILE_ERROR_ACCESS_DENIED",
  [-6]: "FILE_ERROR_TOO_MANY_OPENED",
  [-7]: "FILE_ERROR_NO_MEMORY",
  [-8]: "FILE_ERROR_NO_SPACE",
  [-9]: "FILE_ERROR_NOT_A_DIRECTORY",
  [-10]: "FILE_ERROR_INVALID_OPERATION",
  [-11]: "FILE_ERROR_SECURITY",
  [-12]: "FILE_ERROR_ABORT",
  [-13]: "FILE_ERROR_NOT_A_FILE",
  [-14]: "FILE_ERROR_NOT_EMPTY",
  [-15]: "FILE_ERROR_INVALID_URL",
  [-16]: "FILE_ERROR_IO",
};

function isAllZeroChunk(bytes) {
  const len = bytes.byteLength;
  let i = 0;
  if ((bytes.byteOffset % 4) === 0 && len >= 4) {
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, Math.floor(len / 4));
    for (let w = 0; w < u32.length; w++) {
      if (u32[w] !== 0) return false;
    }
    i = u32.length * 4;
  }
  for (; i < len; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function assertFullWrite(bytesWritten, expectedBytes, offset, label) {
  if (bytesWritten !== expectedBytes) {
    if (bytesWritten > expectedBytes || bytesWritten < 0) {
      const signed = bytesWritten | 0;
      const errName = FILE_ERROR_NAMES[signed] ?? "FILE_ERROR_UNKNOWN";
      throw new Error(
        `${label} write failed at ${offset}: ${errName} (${signed}, raw=${bytesWritten}, expected=${expectedBytes})`,
      );
    }
    throw new Error(
      `${label} short write at ${offset}: wrote ${bytesWritten} of ${expectedBytes} bytes`,
    );
  }
}

function isTransientLockError(err) {
  const name = err?.name || "";
  const msg = err?.message || String(err || "");
  return (
    name === "NoModificationAllowedError" ||
    msg.includes("NoModificationAllowedError") ||
    msg.includes("Access Handles cannot be created")
  );
}

async function createSyncAccessHandleWithRetry(handle, maxAttempts = 6) {
  let delayMs = 10;
  for (let attempt = 1; ; attempt++) {
    try {
      return await handle.createSyncAccessHandle();
    } catch (err) {
      if (attempt >= maxAttempts || !isTransientLockError(err)) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 160);
    }
  }
}

export async function createOpfsBlockDevice(options = {}) {
  const {
    name = "fex-disk.img",
    capacity: requestedCapacity,
    initialImage = null,
    seedChunkReader = null,
    storageRoot = null,
    workerUrl = typeof Worker !== "undefined" ? new URL("./opfs-block-worker.js", import.meta.url) : null,
    sectorSize = 512,
    pageSize = 65536,
    maxCachedBytes = 32 * 1024 * 1024,
    reset = false,
    uid: requestedUid = null,
    writeGeneration: initialWriteGeneration = 0,
    assumeZeroInit = false,
  } = options;

  if (requestedUid !== null && (typeof requestedUid !== "string" || requestedUid.length === 0)) {
    throw new TypeError("OpfsBlockDevice uid must be a non-empty string when provided");
  }
  if (!Number.isSafeInteger(initialWriteGeneration) || initialWriteGeneration < 0) {
    throw new RangeError("OpfsBlockDevice writeGeneration must be a non-negative safe integer");
  }
  let uid = requestedUid ?? generateDiskUid(name);
  let writeGeneration = initialWriteGeneration;
  let sealed = false;

  function bumpWriteGenerationIfSealed() {
    if (sealed) {
      writeGeneration += 1;
      sealed = false;
    }
  }

  function syncWorkerSnapshotMeta(res) {
    if (!res || typeof res !== "object") return;
    if (typeof res.uid === "string" && res.uid.length > 0 && requestedUid === null) {
      uid = res.uid;
    }
    if (Number.isSafeInteger(res.writeGeneration) && res.writeGeneration >= 0) {
      writeGeneration = Math.max(writeGeneration, res.writeGeneration);
    }
    if (res.skippedZeroWrite === true) {
      skippedZeroWrites += 1;
    }
    if (Number.isSafeInteger(res.skippedZeroWrites) && res.skippedZeroWrites >= 0) {
      skippedZeroWrites = Math.max(skippedZeroWrites, res.skippedZeroWrites);
    }
  }

  if (typeof name !== "string" || name.length === 0) {
    throw new TypeError("OpfsBlockDevice name must be a non-empty string");
  }
  if (!Number.isSafeInteger(sectorSize) || sectorSize <= 0) {
    throw new RangeError("OpfsBlockDevice sectorSize must be a positive integer");
  }
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || pageSize % sectorSize !== 0) {
    throw new RangeError(`OpfsBlockDevice pageSize must be a positive multiple of ${sectorSize}`);
  }
  if (!Number.isSafeInteger(maxCachedBytes) || maxCachedBytes < pageSize) {
    throw new RangeError("OpfsBlockDevice maxCachedBytes must be at least one pageSize");
  }
  if (seedChunkReader !== null && typeof seedChunkReader !== "function") {
    throw new TypeError("OpfsBlockDevice seedChunkReader must be a function");
  }

  let seedBytes = toUint8Array(initialImage);
  let seedReader = seedChunkReader;
  const capacity = requestedCapacity ?? seedBytes?.byteLength;
  if (
    !Number.isSafeInteger(capacity) ||
    capacity <= 0 ||
    capacity > MAX_OPFS_DISK_BYTES ||
    capacity % sectorSize !== 0
  ) {
    throw new RangeError(
      `OpfsBlockDevice capacity must be a positive multiple of ${sectorSize} up to 4 GiB`,
    );
  }
  if (seedBytes !== null) {
    if (seedBytes.byteLength % sectorSize !== 0 || seedBytes.byteLength > capacity) {
      throw new RangeError("OpfsBlockDevice initialImage must be sector-aligned and fit within capacity");
    }
  }

  let worker = null;
  let workerNextId = 1;
  const workerPending = new Map();
  let fileHandle = null;
  let syncHandle = null;
  let backend = "writable-stream";
  let seededFromInitial = false;
  let seedSkippedZeroChunks = 0;
  const totalPages = Math.ceil(capacity / pageSize);
  const knownZeroPages = new Uint32Array((totalPages + 31) >>> 5);
  let zeroPageReadHits = 0;
  let skippedZeroWrites = 0;

  function pageByteLength(pageIndex) {
    const pageStart = pageIndex * pageSize;
    return Math.min(pageSize, capacity - pageStart);
  }

  function isKnownZeroPage(pageIndex) {
    return (knownZeroPages[pageIndex >>> 5] & (1 << (pageIndex & 31))) !== 0;
  }

  function markKnownZeroPage(pageIndex) {
    knownZeroPages[pageIndex >>> 5] |= 1 << (pageIndex & 31);
  }

  function clearKnownZeroPage(pageIndex) {
    knownZeroPages[pageIndex >>> 5] &= ~(1 << (pageIndex & 31));
  }

  function markKnownZeroSpan(offset, length) {
    if (length <= 0) return;
    const spanEnd = offset + length;
    const firstFullPage = Math.ceil(offset / pageSize);
    const lastPage = Math.floor((spanEnd - 1) / pageSize);
    for (let p = firstFullPage; p <= lastPage; p++) {
      if (p * pageSize + pageByteLength(p) <= spanEnd) {
        markKnownZeroPage(p);
      }
    }
  }

  function clearKnownZeroSpan(offset, length) {
    if (length <= 0) return;
    const firstPage = Math.floor(offset / pageSize);
    const lastPage = Math.floor((offset + length - 1) / pageSize);
    for (let p = firstPage; p <= lastPage; p++) {
      clearKnownZeroPage(p);
    }
  }

  if (assumeZeroInit && seedBytes === null && seedReader === null) {
    knownZeroPages.fill(0xffffffff);
  }

  function workerCall(payload, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = workerNextId++;
      workerPending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, ...payload }, transfer);
      } catch (err) {
        workerPending.delete(id);
        reject(err);
      }
    });
  }

  const useWorkerBackend = storageRoot === null && typeof Worker !== "undefined" && workerUrl !== null;

  if (useWorkerBackend) {
    backend = "worker-sync-access-handle";
    worker = new Worker(workerUrl, { type: "module" });
    worker.onmessage = (event) => {
      const msg = event?.data;
      if (!msg || typeof msg !== "object") return;
      const entry = workerPending.get(msg.id);
      if (!entry) return;
      workerPending.delete(msg.id);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(new Error(msg.error || "OpfsBlockWorker RPC failed"));
    };
    worker.onerror = (err) => {
      const error = err instanceof Error ? err : new Error(err?.message || "OpfsBlockWorker error");
      for (const entry of workerPending.values()) entry.reject(error);
      workerPending.clear();
    };

    let openRes = null;
    const hasSeed = seedBytes !== null || seedReader !== null;
    try {
      openRes = await workerCall({
        op: "open",
        name,
        totalBytes: capacity,
        reset,
        deferFinalize: true,
        sparse: !hasSeed,
        uid: requestedUid,
        writeGeneration: initialWriteGeneration,
      });
      syncWorkerSnapshotMeta(openRes);
      if (!hasSeed && (reset || openRes.existingSize === 0)) {
        knownZeroPages.fill(0xffffffff);
      }
      if (openRes.needsSeed && hasSeed) {
        if (seedBytes !== null) {
          for (let off = 0; off < seedBytes.byteLength; off += SEED_CHUNK_BYTES) {
            const view = seedBytes.subarray(off, Math.min(seedBytes.byteLength, off + SEED_CHUNK_BYTES));
            if (isAllZeroChunk(view)) {
              seedSkippedZeroChunks += 1;
              markKnownZeroSpan(off, view.byteLength);
              continue;
            }
            const chunk = view.slice();
            const chunkLen = chunk.byteLength;
            const res = await workerCall({ op: "write", offset: off, buffer: chunk.buffer }, [chunk.buffer]);
            assertFullWrite(res.bytesWritten, chunkLen, off, "OpfsBlockDevice worker seed");
          }
          if (seedBytes.byteLength < capacity) {
            markKnownZeroSpan(seedBytes.byteLength, capacity - seedBytes.byteLength);
          }
          seededFromInitial = true;
        } else if (seedReader !== null) {
          for (let off = 0; off < capacity; off += SEED_CHUNK_BYTES) {
            const chunkLen = Math.min(SEED_CHUNK_BYTES, capacity - off);
            const chunk = toUint8Array(await seedReader(off, chunkLen));
            if (chunk.byteLength !== chunkLen) {
              throw new Error(`seedChunkReader returned ${chunk.byteLength} bytes, expected ${chunkLen}`);
            }
            if (isAllZeroChunk(chunk)) {
              seedSkippedZeroChunks += 1;
              markKnownZeroSpan(off, chunkLen);
              continue;
            }
            const transferBuf =
              chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
                ? chunk.buffer
                : chunk.slice().buffer;
            const res = await workerCall({ op: "write", offset: off, buffer: transferBuf }, [transferBuf]);
            assertFullWrite(res.bytesWritten, chunkLen, off, "OpfsBlockDevice worker seed");
          }
          seededFromInitial = true;
        }
        await workerCall({ op: "flush" });
      }
    } catch (err) {
      if (openRes?.needsSeed) {
        try {
          await workerCall({ op: "abortSeed" });
        } catch {
          // ignore cleanup errors
        }
      }
      try {
        worker?.terminate?.();
      } catch {
        // ignore
      }
      worker = null;
      workerPending.clear();
      throw err;
    }
  } else {
    const root =
      storageRoot ??
      (typeof globalThis.navigator !== "undefined" &&
      typeof globalThis.navigator?.storage?.getDirectory === "function"
        ? await globalThis.navigator.storage.getDirectory()
        : null);
    if (!root || typeof root.getFileHandle !== "function") {
      throw new Error("OPFS storageRoot is unavailable");
    }

    fileHandle = await root.getFileHandle(name, { create: true });

    if (typeof fileHandle.createSyncAccessHandle === "function") {
      backend = "sync-access-handle";
      syncHandle = await createSyncAccessHandleWithRetry(fileHandle);
      const existingSize = syncHandle.getSize();
      const hasSeed = seedBytes !== null || seedReader !== null;
      if (!hasSeed && (reset || existingSize === 0)) {
        knownZeroPages.fill(0xffffffff);
      }
      const needsSeed = hasSeed ? (reset || existingSize !== capacity) : (reset || existingSize > capacity);
      if (needsSeed) {
        try {
          let modified = false;
          if ((reset || hasSeed) && existingSize > 0) {
            syncHandle.truncate(0);
            syncHandle.flush();
          }
          if (seedBytes !== null) {
            for (let off = 0; off < seedBytes.byteLength; off += SEED_CHUNK_BYTES) {
              const chunk = seedBytes.subarray(off, Math.min(seedBytes.byteLength, off + SEED_CHUNK_BYTES));
              if (isAllZeroChunk(chunk)) {
                seedSkippedZeroChunks += 1;
                markKnownZeroSpan(off, chunk.byteLength);
                continue;
              }
              const written = syncHandle.write(chunk, { at: off });
              assertFullWrite(written, chunk.byteLength, off, "OpfsBlockDevice syncHandle seed");
              modified = true;
            }
            if (seedBytes.byteLength < capacity) {
              markKnownZeroSpan(seedBytes.byteLength, capacity - seedBytes.byteLength);
            }
            seededFromInitial = true;
          } else if (seedReader !== null) {
            for (let off = 0; off < capacity; off += SEED_CHUNK_BYTES) {
              const chunkLen = Math.min(SEED_CHUNK_BYTES, capacity - off);
              const chunk = toUint8Array(await seedReader(off, chunkLen));
              if (chunk.byteLength !== chunkLen) {
                throw new Error(`seedChunkReader returned ${chunk.byteLength} bytes, expected ${chunkLen}`);
              }
              if (isAllZeroChunk(chunk)) {
                seedSkippedZeroChunks += 1;
                markKnownZeroSpan(off, chunkLen);
                continue;
              }
              const written = syncHandle.write(chunk, { at: off });
              assertFullWrite(written, chunkLen, off, "OpfsBlockDevice syncHandle seed");
              modified = true;
            }
            seededFromInitial = true;
          }
          if (syncHandle.getSize() > capacity) {
            syncHandle.truncate(capacity);
            modified = true;
          }
          if (modified) {
            syncHandle.flush();
          }
        } catch (err) {
          try {
            if (syncHandle.getSize() > 0) {
              syncHandle.truncate(0);
            }
            syncHandle.flush();
          } catch {
            // ignore
          }
          try {
            syncHandle.close();
          } catch {
            // ignore
          }
          syncHandle = null;
          throw err;
        }
      }
    } else {
      const file = await fileHandle.getFile();
      const hasSeed = seedBytes !== null || seedReader !== null;
      const needsSeed = hasSeed ? (reset || file.size !== capacity) : (reset || file.size > capacity);
      if (needsSeed) {
        const writable = await fileHandle.createWritable();
        let aborted = false;
        try {
          if ((reset || hasSeed) && typeof writable.truncate === "function") {
            await writable.truncate(0);
          }
          if (hasSeed) {
            if (seedBytes !== null) {
              for (let off = 0; off < seedBytes.byteLength; off += SEED_CHUNK_BYTES) {
                const chunk = seedBytes.subarray(off, Math.min(seedBytes.byteLength, off + SEED_CHUNK_BYTES));
                if (isAllZeroChunk(chunk)) {
                  seedSkippedZeroChunks += 1;
                  continue;
                }
                await writable.write({ type: "write", position: off, data: chunk });
              }
              seededFromInitial = true;
            } else if (seedReader !== null) {
              for (let off = 0; off < capacity; off += SEED_CHUNK_BYTES) {
                const chunkLen = Math.min(SEED_CHUNK_BYTES, capacity - off);
                const chunk = toUint8Array(await seedReader(off, chunkLen));
                if (chunk.byteLength !== chunkLen) {
                  throw new Error(`seedChunkReader returned ${chunk.byteLength} bytes, expected ${chunkLen}`);
                }
                if (isAllZeroChunk(chunk)) {
                  seedSkippedZeroChunks += 1;
                  continue;
                }
                await writable.write({ type: "write", position: off, data: chunk });
              }
              seededFromInitial = true;
            }
          }
          if (!hasSeed && file.size > capacity && typeof writable.truncate === "function") {
            await writable.truncate(capacity);
          }
        } catch (err) {
          if (typeof writable.abort === "function") {
            aborted = true;
            try {
              await writable.abort(err);
            } catch {
              // ignore abort errors
            }
          } else if (typeof writable.truncate === "function") {
            try {
              await writable.truncate(0);
            } catch {
              // ignore truncate errors
            }
          }
          throw err;
        } finally {
          if (!aborted) {
            await writable.close();
          }
        }
      }
    }
  }

  // Release large transient seed buffer/callback references once open/seed completes.
  seedBytes = null;
  seedReader = null;

  const maxPages = Math.max(1, Math.floor(maxCachedBytes / pageSize));
  const isPow2Page = (pageSize & (pageSize - 1)) === 0;
  const pageMask = isPow2Page ? pageSize - 1 : 0;
  const pageCache = new Map();
  const dirtySectors = new Set();
  const prefetchedPages = new Set();
  const inFlightPrefetches = new Map();
  const inFlightEvictions = new Map();
  let closed = false;
  let closing = false;
  let closePromise = null;
  let evictions = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let mruPageHits = 0;
  let readAheadHits = 0;
  let coalescedWrites = 0;
  let batchedReads = 0;
  let lastPageIndex = -1;
  let lastPageBuf = null;
  let mruTailPageIndex = -1;
  let lastReadPageIndex = -1;
  let consecutiveSeqReads = 0;
  let reads = 0;
  let writes = 0;
  let flushes = 0;
  let skippedFlushes = 0;
  let dirtySinceFlush = false;
  let coalesceScratch = null;
  let coalesceScratchLen = 0;
  let coalesceScratchView = null;
  let bytesRead = 0;
  let bytesWritten = 0;

  function getCoalesceScratch(byteLength) {
    if (!coalesceScratch || coalesceScratch.byteLength < byteLength) {
      let nextCap = coalesceScratch ? coalesceScratch.byteLength : Math.max(pageSize * 2, 65536);
      while (nextCap < byteLength) nextCap *= 2;
      coalesceScratch = new Uint8Array(nextCap);
      coalesceScratchLen = 0;
      coalesceScratchView = null;
    }
    if (byteLength === coalesceScratch.byteLength) {
      return coalesceScratch;
    }
    if (coalesceScratchLen !== byteLength || !coalesceScratchView) {
      coalesceScratchLen = byteLength;
      coalesceScratchView = coalesceScratch.subarray(0, byteLength);
    }
    return coalesceScratchView;
  }

  function ensureOpen() {
    if (closed || closing) {
      throw new Error("OpfsBlockDevice is closed");
    }
  }

  function touchPage(pageIndex, entry) {
    if (pageIndex !== mruTailPageIndex || pageCache.get(pageIndex) !== entry) {
      pageCache.delete(pageIndex);
      pageCache.set(pageIndex, entry);
      mruTailPageIndex = pageIndex;
    }
    lastPageIndex = pageIndex;
    lastPageBuf = entry;
  }

  function getPage(pageIndex, countHits) {
    if (pageIndex === lastPageIndex && lastPageBuf !== null) {
      if (countHits) {
        cacheHits += 1;
        mruPageHits += 1;
      }
      return lastPageBuf;
    }
    const entry = pageCache.get(pageIndex);
    if (entry) {
      if (countHits) {
        cacheHits += 1;
        touchPage(pageIndex, entry);
      } else {
        lastPageIndex = pageIndex;
        lastPageBuf = entry;
      }
    }
    return entry;
  }

  async function writePagesToOpfs(entries, { sync = true } = {}) {
    if (entries.length === 0) return;
    const clearPageSectors = (pageIndex, byteLength) => {
      const startSector = (pageIndex * pageSize) / sectorSize;
      const count = Math.ceil(byteLength / sectorSize);
      for (let i = 0; i < count; i++) {
        dirtySectors.delete(startSector + i);
      }
    };

    // Coalesce contiguous dirty pages into single write spans, capped to bound
    // transient scratch and worker-transfer memory on large flushes.
    const maxCoalesceRunBytes = Math.max(pageSize * 2, 1024 * 1024);
    const runs = [];
    let currentRun = [entries[0]];
    let currentRunBytes = entries[0][1].data.byteLength;
    for (let i = 1; i < entries.length; i++) {
      const nextBytes = entries[i][1].data.byteLength;
      if (
        entries[i][0] === currentRun[currentRun.length - 1][0] + 1 &&
        currentRunBytes + nextBytes <= maxCoalesceRunBytes
      ) {
        currentRun.push(entries[i]);
        currentRunBytes += nextBytes;
      } else {
        runs.push(currentRun);
        currentRun = [entries[i]];
        currentRunBytes = nextBytes;
      }
    }
    runs.push(currentRun);

    const buildRunBuffer = (run, forTransfer = false) => {
      if (run.length === 1) {
        return forTransfer ? run[0][1].data.slice() : run[0][1].data;
      }
      coalescedWrites += 1;
      let totalBytes = 0;
      for (const [, entry] of run) totalBytes += entry.data.byteLength;
      const combined = forTransfer ? new Uint8Array(totalBytes) : getCoalesceScratch(totalBytes);
      let off = 0;
      for (const [, entry] of run) {
        combined.set(entry.data, off);
        off += entry.data.byteLength;
      }
      return combined;
    };

    if (worker) {
      for (const run of runs) {
        const buf = buildRunBuffer(run, true);
        const expectedBytes = buf.byteLength;
        const offset = run[0][0] * pageSize;
        const res = await workerCall({ op: "write", offset, buffer: buf.buffer }, [buf.buffer]);
        assertFullWrite(res.bytesWritten, expectedBytes, offset, "OpfsBlockDevice worker");
        syncWorkerSnapshotMeta(res);
        if (res.skippedZeroWrite !== true) {
          dirtySinceFlush = true;
        }
        for (const [pageIndex, entry] of run) {
          entry.dirty = false;
          clearPageSectors(pageIndex, entry.data.byteLength);
        }
      }
      if (sync) {
        const flushRes = await workerCall({ op: "flush" });
        syncWorkerSnapshotMeta(flushRes);
        dirtySinceFlush = false;
      }
      return;
    }
    if (syncHandle) {
      for (const run of runs) {
        const buf = buildRunBuffer(run, false);
        const offset = run[0][0] * pageSize;
        const written = syncHandle.write(buf, { at: offset });
        assertFullWrite(written, buf.byteLength, offset, "OpfsBlockDevice syncHandle");
        dirtySinceFlush = true;
        for (const [pageIndex, entry] of run) {
          entry.dirty = false;
          clearPageSectors(pageIndex, entry.data.byteLength);
        }
      }
      if (sync) {
        syncHandle.flush();
        dirtySinceFlush = false;
      }
      return;
    }
    const writable = await fileHandle.createWritable({ keepExistingData: true });
    try {
      for (const run of runs) {
        const buf = buildRunBuffer(run, false);
        await writable.write({
          type: "write",
          position: run[0][0] * pageSize,
          data: buf,
        });
        for (const [pageIndex, entry] of run) {
          entry.dirty = false;
          clearPageSectors(pageIndex, entry.data.byteLength);
        }
      }
    } finally {
      await writable.close();
    }
  }

  async function evictIfNeeded(protectFirst = -1, protectLast = -1) {
    while (pageCache.size >= maxPages) {
      let evictIndex = -1;
      for (const idx of pageCache.keys()) {
        if (idx < protectFirst || idx > protectLast) {
          evictIndex = idx;
          break;
        }
      }
      if (evictIndex === -1) {
        break;
      }
      const evictEntry = pageCache.get(evictIndex);
      pageCache.delete(evictIndex);
      prefetchedPages.delete(evictIndex);
      if (evictIndex === lastPageIndex) {
        lastPageIndex = -1;
        lastPageBuf = null;
      }
      if (evictIndex === mruTailPageIndex) {
        mruTailPageIndex = -1;
      }
      evictions += 1;
      if (evictEntry.dirty) {
        const writeback = writePagesToOpfs([[evictIndex, evictEntry]], { sync: false });
        inFlightEvictions.set(evictIndex, writeback);
        try {
          await writeback;
        } finally {
          if (inFlightEvictions.get(evictIndex) === writeback) {
            inFlightEvictions.delete(evictIndex);
          }
        }
      }
    }
  }

  async function readSpanFromOpfs(spanStart, spanBytes) {
    if (worker) {
      const res = await workerCall({ op: "read", offset: spanStart, length: spanBytes });
      return new Uint8Array(res.buffer);
    }
    if (syncHandle) {
      const data = new Uint8Array(spanBytes);
      const n = syncHandle.read(data, { at: spanStart });
      if (n < 0 || n > spanBytes) {
        const signed = n | 0;
        const errName = FILE_ERROR_NAMES[signed] ?? "FILE_ERROR_UNKNOWN";
        throw new Error(
          `OpfsBlockDevice syncHandle read failed at ${spanStart}: ${errName} (${signed}, raw=${n}, requested=${spanBytes})`,
        );
      }
      if (n < spanBytes) {
        data.fill(0, n, spanBytes);
      }
      return data;
    }
    const file = await fileHandle.getFile();
    const slice =
      typeof file.slice === "function"
        ? file.slice(spanStart, spanStart + spanBytes)
        : { arrayBuffer: () => file.arrayBuffer().then((ab) => ab.slice(spanStart, spanStart + spanBytes)) };
    const loaded = new Uint8Array(await slice.arrayBuffer());
    if (loaded.byteLength === spanBytes) {
      return loaded;
    }
    const data = new Uint8Array(spanBytes);
    data.set(loaded, 0);
    return data;
  }

  async function loadPage(pageIndex, protectFirst = -1, protectLast = -1) {
    await evictIfNeeded(protectFirst, protectLast);
    const pageStart = pageIndex * pageSize;
    const len = pageByteLength(pageIndex);
    const data = isKnownZeroPage(pageIndex)
      ? new Uint8Array(len)
      : await readSpanFromOpfs(pageStart, len);
    if (closed || closing) {
      return null;
    }
    const already = pageCache.get(pageIndex);
    if (already) {
      touchPage(pageIndex, already);
      return already;
    }
    const entry = { data, dirty: false };
    touchPage(pageIndex, entry);
    return entry;
  }

  async function loadPageRun(runStart, runEnd, protectFirst, protectLast) {
    if (runStart === runEnd) {
      cacheMisses += 1;
      await loadPage(runStart, protectFirst, protectLast);
      return;
    }
    const spanStart = runStart * pageSize;
    const spanEnd = runEnd * pageSize + pageByteLength(runEnd);
    const spanBytes = spanEnd - spanStart;
    batchedReads += 1;
    cacheMisses += runEnd - runStart + 1;
    const batchData = await readSpanFromOpfs(spanStart, spanBytes);
    if (closed || closing) {
      return;
    }
    let offsetInBatch = 0;
    for (let p = runStart; p <= runEnd; p++) {
      if (closed || closing) {
        return;
      }
      const len = pageByteLength(p);
      const already = pageCache.get(p);
      if (already) {
        touchPage(p, already);
      } else {
        await evictIfNeeded(protectFirst, protectLast);
        const pageData = batchData.slice(offsetInBatch, offsetInBatch + len);
        touchPage(p, { data: pageData, dirty: false });
      }
      offsetInBatch += len;
    }
  }

  function allPagesCached(firstPage, lastPage) {
    if (firstPage === lastPage) {
      return (firstPage === lastPageIndex && lastPageBuf !== null) || pageCache.has(firstPage);
    }
    for (let p = firstPage; p <= lastPage; p++) {
      if (p === lastPageIndex && lastPageBuf !== null) continue;
      if (!pageCache.has(p)) return false;
    }
    return true;
  }

  function allPagesKnownZeroUncached(firstPage, lastPage) {
    for (let p = firstPage; p <= lastPage; p++) {
      if ((p === lastPageIndex && lastPageBuf !== null) || pageCache.has(p) || !isKnownZeroPage(p)) {
        return false;
      }
    }
    return true;
  }

  async function ensurePagesLoaded(firstPage, lastPage) {
    if (inFlightPrefetches.size > 0 || inFlightEvictions.size > 0) {
      for (let p = firstPage; p <= lastPage; p++) {
        while (inFlightEvictions.has(p) || inFlightPrefetches.has(p)) {
          const inflightEvict = inFlightEvictions.get(p);
          if (inflightEvict) {
            await inflightEvict;
          }
          const inflight = inFlightPrefetches.get(p);
          if (inflight) {
            await inflight;
          }
        }
      }
    }
    let runStart = -1;
    for (let p = firstPage; p <= lastPage; p++) {
      const existing = pageCache.get(p);
      if (existing) {
        if (runStart !== -1) {
          await loadPageRun(runStart, p - 1, firstPage, lastPage);
          runStart = -1;
        }
        cacheHits += 1;
        touchPage(p, existing);
      } else if (isKnownZeroPage(p)) {
        if (runStart !== -1) {
          await loadPageRun(runStart, p - 1, firstPage, lastPage);
          runStart = -1;
        }
        await evictIfNeeded(firstPage, lastPage);
        if (closed || closing) {
          return;
        }
        touchPage(p, { data: new Uint8Array(pageByteLength(p)), dirty: false });
        zeroPageReadHits += 1;
      } else if (runStart === -1) {
        runStart = p;
      }
    }
    if (runStart !== -1) {
      await loadPageRun(runStart, lastPage, firstPage, lastPage);
    }
  }

  function scheduleReadAhead(lastPage) {
    if (closed || closing || maxPages <= 2) return;
    for (let ahead = 1; ahead <= 2; ahead++) {
      const p = lastPage + ahead;
      if (
        p >= totalPages ||
        isKnownZeroPage(p) ||
        pageCache.has(p) ||
        inFlightPrefetches.has(p) ||
        inFlightEvictions.has(p)
      ) {
        continue;
      }
      if (pageCache.size + inFlightPrefetches.size >= maxPages) break;
      const promise = loadPage(p)
        .then(() => {
          if (!closed && pageCache.has(p)) {
            prefetchedPages.add(p);
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlightPrefetches.delete(p);
        });
      inFlightPrefetches.set(p, promise);
    }
  }

  function applyRead(offset, target, countHits) {
    const len = target.byteLength;
    const firstPage = Math.floor(offset / pageSize);
    const lastPage = Math.floor((offset + len - 1) / pageSize);
    if (firstPage === lastReadPageIndex + 1) {
      consecutiveSeqReads += 1;
    } else if (firstPage !== lastReadPageIndex) {
      consecutiveSeqReads = 0;
    }
    lastReadPageIndex = lastPage;

    if (firstPage === lastPage) {
      const pageOffset = offset - firstPage * pageSize;
      const entry = getPage(firstPage, countHits);
      if (prefetchedPages.size > 0 && prefetchedPages.delete(firstPage)) {
        readAheadHits += 1;
      }
      if (pageOffset === 0 && len === entry.data.byteLength) {
        target.set(entry.data, 0);
      } else {
        target.set(entry.data.subarray(pageOffset, pageOffset + len), 0);
      }
    } else {
      let cursor = offset;
      let dstOff = 0;
      let remaining = len;
      while (remaining > 0) {
        const pageIndex = Math.floor(cursor / pageSize);
        const pageOffset = cursor - pageIndex * pageSize;
        const entry = getPage(pageIndex, countHits);
        if (prefetchedPages.size > 0 && prefetchedPages.delete(pageIndex)) {
          readAheadHits += 1;
        }
        const chunkLen = Math.min(remaining, entry.data.byteLength - pageOffset);
        if (pageOffset === 0 && chunkLen === entry.data.byteLength) {
          target.set(entry.data, dstOff);
        } else {
          target.set(entry.data.subarray(pageOffset, pageOffset + chunkLen), dstOff);
        }
        cursor += chunkLen;
        dstOff += chunkLen;
        remaining -= chunkLen;
      }
    }
    reads += 1;
    bytesRead += len;
    if (consecutiveSeqReads >= 1) {
      scheduleReadAhead(lastPage);
    }
    return len;
  }

  async function writeFullPageMiss(pageIndex, offset, source, zeroLength = 0) {
    while (inFlightEvictions.has(pageIndex) || inFlightPrefetches.has(pageIndex)) {
      const pendingEvict = inFlightEvictions.get(pageIndex);
      if (pendingEvict) {
        await pendingEvict;
      }
      const pending = inFlightPrefetches.get(pageIndex);
      if (pending) {
        await pending;
      }
    }
    const existing = pageCache.get(pageIndex);
    if (existing) {
      cacheHits += 1;
      touchPage(pageIndex, existing);
      ensureOpen();
      return source ? applyWrite(offset, source, false) : applyWriteZeroes(offset, zeroLength, false);
    }
    cacheMisses += 1;
    await evictIfNeeded(pageIndex, pageIndex);
    ensureOpen();
    const data = source ? source.slice() : new Uint8Array(zeroLength);
    const entry = { data, dirty: true };
    touchPage(pageIndex, entry);
    const len = data.byteLength;
    const startSector = Math.floor(offset / sectorSize);
    const sectorCount = Math.floor(len / sectorSize);
    for (let i = 0; i < sectorCount; i++) {
      dirtySectors.add(startSector + i);
    }
    writes += 1;
    bytesWritten += len;
    return len;
  }

  function applyWrite(offset, source, countHits) {
    const len = source.byteLength;
    const firstPage = Math.floor(offset / pageSize);
    const lastPage = Math.floor((offset + len - 1) / pageSize);
    if (firstPage === lastPage) {
      const pageOffset = offset - firstPage * pageSize;
      const entry = getPage(firstPage, countHits);
      entry.data.set(source, pageOffset);
      entry.dirty = true;
    } else {
      let cursor = offset;
      let srcOff = 0;
      let remaining = len;
      while (remaining > 0) {
        const pageIndex = Math.floor(cursor / pageSize);
        const pageOffset = cursor - pageIndex * pageSize;
        const entry = getPage(pageIndex, countHits);
        const chunkLen = Math.min(remaining, entry.data.byteLength - pageOffset);
        entry.data.set(source.subarray(srcOff, srcOff + chunkLen), pageOffset);
        entry.dirty = true;
        cursor += chunkLen;
        srcOff += chunkLen;
        remaining -= chunkLen;
      }
    }
    const startSector = offset / sectorSize;
    const sectorCount = len / sectorSize;
    for (let i = 0; i < sectorCount; i++) {
      dirtySectors.add(startSector + i);
    }
    writes += 1;
    bytesWritten += len;
    return len;
  }

  function applyWriteZeroes(offset, length, countHits) {
    const firstPage = Math.floor(offset / pageSize);
    const lastPage = Math.floor((offset + length - 1) / pageSize);
    if (firstPage === lastPage) {
      const pageOffset = offset - firstPage * pageSize;
      const entry = getPage(firstPage, countHits);
      entry.data.fill(0, pageOffset, pageOffset + length);
      entry.dirty = true;
    } else {
      let cursor = offset;
      let remaining = length;
      while (remaining > 0) {
        const pageIndex = Math.floor(cursor / pageSize);
        const pageOffset = cursor - pageIndex * pageSize;
        const entry = getPage(pageIndex, countHits);
        const chunkLen = Math.min(remaining, entry.data.byteLength - pageOffset);
        entry.data.fill(0, pageOffset, pageOffset + chunkLen);
        entry.dirty = true;
        cursor += chunkLen;
        remaining -= chunkLen;
      }
    }
    const startSector = offset / sectorSize;
    const sectorCount = length / sectorSize;
    for (let i = 0; i < sectorCount; i++) {
      dirtySectors.add(startSector + i);
    }
    writes += 1;
    bytesWritten += length;
    return length;
  }

  async function flushInternal() {
    if (inFlightEvictions.size > 0) {
      await Promise.allSettled(inFlightEvictions.values());
    }
    if (inFlightPrefetches.size > 0) {
      await Promise.allSettled(inFlightPrefetches.values());
    }
    const dirtyEntries = [];
    for (const [pageIndex, entry] of pageCache.entries()) {
      if (entry.dirty) {
        dirtyEntries.push([pageIndex, entry]);
      }
    }
    dirtyEntries.sort((a, b) => a[0] - b[0]);
    if (dirtyEntries.length > 0) {
      await writePagesToOpfs(dirtyEntries);
    } else if (dirtySinceFlush) {
      if (worker) {
        const flushRes = await workerCall({ op: "flush" });
        syncWorkerSnapshotMeta(flushRes);
      } else if (syncHandle) {
        syncHandle.flush();
      }
      dirtySinceFlush = false;
    } else {
      skippedFlushes += 1;
    }
    flushes += 1;
  }

  return {
    capacity,
    read(offset, target) {
      ensureOpen();
      if (!(target instanceof Uint8Array)) {
        throw new TypeError("OpfsBlockDevice read target must be a Uint8Array");
      }
      const len = target.byteLength;
      validateSpan(offset, len, capacity, sectorSize, "read");
      if (len === 0) {
        reads += 1;
        return 0;
      }
      const firstPage = Math.floor(offset / pageSize);
      const lastPage = Math.floor((offset + len - 1) / pageSize);
      if (firstPage === lastPage) {
        const entry = getPage(firstPage, true);
        if (entry) {
          if (firstPage === lastReadPageIndex + 1) {
            consecutiveSeqReads += 1;
          } else if (firstPage !== lastReadPageIndex) {
            consecutiveSeqReads = 0;
          }
          lastReadPageIndex = firstPage;
          if (prefetchedPages.size > 0 && prefetchedPages.delete(firstPage)) {
            readAheadHits += 1;
          }
          const pageOffset = isPow2Page ? (offset & pageMask) : (offset - firstPage * pageSize);
          if (pageOffset === 0 && len === entry.data.byteLength) {
            target.set(entry.data, 0);
          } else {
            target.set(entry.data.subarray(pageOffset, pageOffset + len), 0);
          }
          reads += 1;
          bytesRead += len;
          if (consecutiveSeqReads >= 1) {
            scheduleReadAhead(firstPage);
          }
          return len;
        }
        if (isKnownZeroPage(firstPage)) {
          target.fill(0);
          zeroPageReadHits += 1;
          reads += 1;
          bytesRead += len;
          return len;
        }
        return ensurePagesLoaded(firstPage, firstPage).then(() => {
          ensureOpen();
          return applyRead(offset, target, false);
        });
      }
      if (allPagesCached(firstPage, lastPage)) {
        return applyRead(offset, target, true);
      }
      if (allPagesKnownZeroUncached(firstPage, lastPage)) {
        target.fill(0);
        zeroPageReadHits += lastPage - firstPage + 1;
        reads += 1;
        bytesRead += len;
        return len;
      }
      return ensurePagesLoaded(firstPage, lastPage).then(() => {
        ensureOpen();
        return applyRead(offset, target, false);
      });
    },
    write(offset, source) {
      ensureOpen();
      if (!(source instanceof Uint8Array)) {
        throw new TypeError("OpfsBlockDevice write source must be a Uint8Array");
      }
      const len = source.byteLength;
      validateSpan(offset, len, capacity, sectorSize, "write");
      if (len === 0) {
        writes += 1;
        return 0;
      }
      bumpWriteGenerationIfSealed();
      clearKnownZeroSpan(offset, len);
      const firstPage = Math.floor(offset / pageSize);
      const lastPage = Math.floor((offset + len - 1) / pageSize);
      if (firstPage === lastPage) {
        const entry = getPage(firstPage, true);
        const pageOffset = isPow2Page ? (offset & pageMask) : (offset - firstPage * pageSize);
        if (entry) {
          entry.data.set(source, pageOffset);
          entry.dirty = true;
          const startSector = Math.floor(offset / sectorSize);
          const sectorCount = Math.floor(len / sectorSize);
          for (let i = 0; i < sectorCount; i++) {
            dirtySectors.add(startSector + i);
          }
          writes += 1;
          bytesWritten += len;
          return len;
        }
        if (pageOffset === 0 && len === pageByteLength(firstPage)) {
          return writeFullPageMiss(firstPage, offset, source);
        }
        return ensurePagesLoaded(firstPage, firstPage).then(() => {
          ensureOpen();
          return applyWrite(offset, source, false);
        });
      }
      if (allPagesCached(firstPage, lastPage)) {
        return applyWrite(offset, source, true);
      }
      return ensurePagesLoaded(firstPage, lastPage).then(() => {
        ensureOpen();
        return applyWrite(offset, source, false);
      });
    },
    writeZeroes(offset, length) {
      ensureOpen();
      validateSpan(offset, length, capacity, sectorSize, "writeZeroes");
      if (length === 0) {
        writes += 1;
        return 0;
      }
      bumpWriteGenerationIfSealed();
      const firstPage = Math.floor(offset / pageSize);
      const lastPage = Math.floor((offset + length - 1) / pageSize);
      if (allPagesCached(firstPage, lastPage)) {
        const res = applyWriteZeroes(offset, length, true);
        markKnownZeroSpan(offset, length);
        return res;
      }
      if (allPagesKnownZeroUncached(firstPage, lastPage)) {
        writes += 1;
        bytesWritten += length;
        return length;
      }
      if (firstPage === lastPage) {
        const pageOffset = isPow2Page ? (offset & pageMask) : (offset - firstPage * pageSize);
        if (pageOffset === 0 && length === pageByteLength(firstPage)) {
          return writeFullPageMiss(firstPage, offset, null, length).then((n) => {
            markKnownZeroSpan(offset, length);
            return n;
          });
        }
      }
      return ensurePagesLoaded(firstPage, lastPage).then(() => {
        ensureOpen();
        const res = applyWriteZeroes(offset, length, false);
        markKnownZeroSpan(offset, length);
        return res;
      });
    },
    async flush() {
      ensureOpen();
      await flushInternal();
    },
    getSnapshotState() {
      return {
        uid,
        writeGeneration,
        capacity,
        dirtySinceFlush,
        sealed,
      };
    },
    async getSnapshotStateAsync() {
      ensureOpen();
      if (worker) {
        const stateRes = await workerCall({ op: "get_snapshot_state" });
        syncWorkerSnapshotMeta(stateRes);
      }
      let hasDirtyPage = dirtySinceFlush;
      if (!hasDirtyPage) {
        for (const entry of pageCache.values()) {
          if (entry.dirty) {
            hasDirtyPage = true;
            break;
          }
        }
      }
      return {
        uid,
        writeGeneration,
        capacity,
        dirtySinceFlush: hasDirtyPage,
        sealed,
        zeroPageReadHits,
        skippedZeroWrites,
      };
    },
    async sealSnapshot() {
      ensureOpen();
      await flushInternal();
      if (worker) {
        const sealRes = await workerCall({ op: "seal_snapshot" });
        syncWorkerSnapshotMeta(sealRes);
      }
      sealed = true;
      return {
        uid,
        writeGeneration,
      };
    },
    verifySnapshotState(record) {
      if (!record || typeof record !== "object") return false;
      if (typeof record.uid !== "string" || record.uid.length === 0) return false;
      if (record.uid !== uid) return false;
      if (record.writeGeneration !== writeGeneration) return false;
      if (record.totalBytes !== capacity) return false;
      return true;
    },
    async close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        let flushError = null;
        let workerCloseError = null;
        try {
          await flushInternal();
        } catch (err) {
          flushError = err;
        } finally {
          closed = true;
          if (worker) {
            let closeTimer = null;
            try {
              await Promise.race([
                workerCall({ op: "close" }),
                new Promise((_, reject) => {
                  closeTimer = setTimeout(() => reject(new Error("OpfsBlockWorker close timeout")), 5000);
                }),
              ]);
            } catch (err) {
              workerCloseError = err;
            } finally {
              if (closeTimer !== null) clearTimeout(closeTimer);
              for (const entry of workerPending.values()) {
                entry.reject(new Error("OpfsBlockDevice closed"));
              }
              workerPending.clear();
              worker.onmessage = null;
              worker.onerror = null;
              try {
                worker.terminate?.();
              } catch {
                // ignore
              }
              worker = null;
            }
          }
          if (syncHandle) {
            try {
              syncHandle.close();
            } catch {
              // ignore
            } finally {
              syncHandle = null;
            }
          }
          fileHandle = null;
          pageCache.clear();
          prefetchedPages.clear();
          inFlightPrefetches.clear();
          inFlightEvictions.clear();
          dirtySectors.clear();
          coalesceScratch = null;
          lastPageIndex = -1;
          lastPageBuf = null;
          mruTailPageIndex = -1;
        }
        if (flushError) throw flushError;
        if (workerCloseError) throw workerCloseError;
      })();
      return closePromise;
    },
    getStats() {
      let dirtyPageCount = 0;
      for (const entry of pageCache.values()) {
        if (entry.dirty) {
          dirtyPageCount += 1;
        }
      }
      return {
        name,
        uid,
        writeGeneration,
        sealed,
        capacity,
        sectorSize,
        pageSize,
        maxCachedBytes,
        backend,
        seededFromInitial,
        seedSkippedZeroChunks,
        closed,
        cachedPages: pageCache.size,
        dirtyPageCount,
        dirtySectorCount: dirtySectors.size,
        evictions,
        cacheHits,
        cacheMisses,
        mruPageHits,
        readAheadHits,
        zeroPageReadHits,
        skippedZeroWrites,
        coalescedWrites,
        batchedReads,
        reads,
        writes,
        flushes,
        skippedFlushes,
        dirtySinceFlush,
        bytesRead,
        bytesWritten,
      };
    },
  };
}
