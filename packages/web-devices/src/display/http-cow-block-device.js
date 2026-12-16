// SPDX-License-Identifier: MIT

export const MAX_HTTP_COW_DISK_BYTES = 8 * 1024 * 1024 * 1024;
const DEFAULT_SECTOR_SIZE = 512;
const DEFAULT_PAGE_SIZE = 65536;
const DEFAULT_MAX_CLEAN_BYTES = 128 * 1024 * 1024;
const READAHEAD_MAX_PAGES = 4;

function toUint8Array(value, label) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  throw new TypeError(`${label} must be a Uint8Array, ArrayBufferView, or ArrayBuffer`);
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

function isAllZeroChunk(bytes) {
  const len = bytes.byteLength;
  let i = 0;
  if ((bytes.byteOffset & 3) === 0 && len >= 4) {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, len >>> 2);
    for (let w = 0; w < words.length; w++) {
      if (words[w] !== 0) return false;
    }
    i = words.length << 2;
  }
  for (; i < len; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

export function createHttpCowBlockDevice(options = {}) {
  const {
    capacity,
    fetchChunk,
    sectorSize = DEFAULT_SECTOR_SIZE,
    pageSize = DEFAULT_PAGE_SIZE,
    maxCleanBytes = DEFAULT_MAX_CLEAN_BYTES,
  } = options;

  if (!Number.isSafeInteger(sectorSize) || sectorSize <= 0) {
    throw new RangeError("HttpCowBlockDevice sectorSize must be a positive safe integer");
  }
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || pageSize % sectorSize !== 0) {
    throw new RangeError(`HttpCowBlockDevice pageSize must be a positive multiple of ${sectorSize}`);
  }
  if (!Number.isSafeInteger(maxCleanBytes) || maxCleanBytes < pageSize) {
    throw new RangeError("HttpCowBlockDevice maxCleanBytes must be at least one pageSize");
  }
  if (
    !Number.isSafeInteger(capacity) ||
    capacity <= 0 ||
    capacity > MAX_HTTP_COW_DISK_BYTES ||
    capacity % sectorSize !== 0
  ) {
    throw new RangeError(
      `HttpCowBlockDevice capacity must be a positive multiple of ${sectorSize} up to 8 GiB`,
    );
  }
  if (typeof fetchChunk !== "function") {
    throw new TypeError("HttpCowBlockDevice fetchChunk must be a function");
  }

  const dirtyPages = new Map();
  const cleanPages = new Map();
  const zeroPages = new Set();
  const inFlight = new Map();

  let cleanBytes = 0;
  let closed = false;
  let cacheHits = 0;
  let cacheMisses = 0;
  let dirtyHits = 0;
  let zeroPageReadHits = 0;
  let skippedZeroWrites = 0;
  let coalescedFetches = 0;
  let evictions = 0;
  let fetches = 0;
  let fetchedBytes = 0;
  let reads = 0;
  let writes = 0;
  let flushes = 0;
  let bytesRead = 0;
  let bytesWritten = 0;
  let lastMissPageIndex = -2;
  let seqMissStreak = 0;

  function pageByteLength(pageIndex) {
    const start = pageIndex * pageSize;
    return Math.min(pageSize, capacity - start);
  }

  function evictCleanIfNeeded() {
    while (cleanBytes > maxCleanBytes && cleanPages.size > 0) {
      const oldestKey = cleanPages.keys().next().value;
      const evicted = cleanPages.get(oldestKey);
      cleanPages.delete(oldestKey);
      cleanBytes -= evicted.byteLength;
      evictions += 1;
    }
  }

  function putCleanPage(pageIndex, pageBytes) {
    if (closed || dirtyPages.has(pageIndex) || zeroPages.has(pageIndex)) {
      return;
    }
    const existing = cleanPages.get(pageIndex);
    if (existing !== undefined) {
      cleanPages.delete(pageIndex);
      cleanBytes -= existing.byteLength;
    }
    cleanPages.set(pageIndex, pageBytes);
    cleanBytes += pageBytes.byteLength;
    evictCleanIfNeeded();
  }

  function fetchPage(pageIndex, maxPages = 1) {
    const pending = inFlight.get(pageIndex);
    if (pending) {
      coalescedFetches += 1;
      return pending;
    }
    const pageStart = pageIndex * pageSize;
    let runPages = 1;
    let totalExpectedLen = pageByteLength(pageIndex);
    const totalPages = Math.ceil(capacity / pageSize);
    while (runPages < maxPages && pageIndex + runPages < totalPages) {
      const nextIdx = pageIndex + runPages;
      if (
        inFlight.has(nextIdx) ||
        cleanPages.has(nextIdx) ||
        dirtyPages.has(nextIdx) ||
        zeroPages.has(nextIdx)
      ) {
        break;
      }
      totalExpectedLen += pageByteLength(nextIdx);
      runPages += 1;
    }
    const batchPromise = (async () => {
      fetches += 1;
      const raw = await fetchChunk(pageStart, totalExpectedLen);
      const chunk = toUint8Array(raw, "fetchChunk result");
      if (chunk.byteLength < totalExpectedLen) {
        throw new Error(
          `HttpCowBlockDevice short chunk at ${pageStart}: got ${chunk.byteLength} of ${totalExpectedLen} bytes`,
        );
      }
      fetchedBytes += totalExpectedLen;
      let offsetInChunk = 0;
      let firstPageBytes = null;
      for (let i = 0; i < runPages; i++) {
        const idx = pageIndex + i;
        const expectedLen = pageByteLength(idx);
        const slice =
          runPages === 1 &&
          chunk.byteLength === expectedLen &&
          chunk.byteOffset === 0 &&
          chunk.buffer.byteLength === expectedLen
            ? chunk
            : chunk.slice(offsetInChunk, offsetInChunk + expectedLen);
        putCleanPage(idx, slice);
        if (i === 0) firstPageBytes = slice;
        offsetInChunk += expectedLen;
      }
      return firstPageBytes;
    })();
    for (let i = 0; i < runPages; i++) {
      const idx = pageIndex + i;
      const pagePromise =
        i === 0
          ? batchPromise
          : batchPromise.then(() => {
              const cached = cleanPages.get(idx);
              if (cached !== undefined) return cached;
              return dirtyPages.get(idx);
            });
      inFlight.set(idx, pagePromise);
      pagePromise.finally(() => {
        if (inFlight.get(idx) === pagePromise) {
          inFlight.delete(idx);
        }
      });
    }
    return batchPromise;
  }

  async function getWritableDirtyPage(pageIndex) {
    let dirty = dirtyPages.get(pageIndex);
    if (dirty !== undefined) {
      return dirty;
    }
    const pageLen = pageByteLength(pageIndex);
    dirty = new Uint8Array(pageLen);
    if (zeroPages.has(pageIndex)) {
      zeroPages.delete(pageIndex);
    } else {
      const clean = cleanPages.get(pageIndex);
      if (clean !== undefined) {
        dirty.set(clean);
        cleanPages.delete(pageIndex);
        cleanBytes -= clean.byteLength;
      } else {
        const fetched = await fetchPage(pageIndex);
        if (closed) {
          throw new Error("HttpCowBlockDevice is closed");
        }
        // Re-check in case a concurrent full-page write/zero occurred while awaiting fetch.
        const existingDirty = dirtyPages.get(pageIndex);
        if (existingDirty !== undefined) {
          return existingDirty;
        }
        if (zeroPages.has(pageIndex)) {
          zeroPages.delete(pageIndex);
        } else {
          dirty.set(fetched);
          const stillClean = cleanPages.get(pageIndex);
          if (stillClean !== undefined) {
            cleanPages.delete(pageIndex);
            cleanBytes -= stillClean.byteLength;
          }
        }
      }
    }
    dirtyPages.set(pageIndex, dirty);
    return dirty;
  }

  async function read(offset, target) {
    if (closed) {
      throw new Error("HttpCowBlockDevice is closed");
    }
    const dst = toUint8Array(target, "read target");
    const totalLen = dst.byteLength;
    validateSpan(offset, totalLen, capacity, sectorSize, "read");
    if (totalLen === 0) {
      reads += 1;
      return 0;
    }

    const firstPage = Math.floor(offset / pageSize);
    const lastPage = Math.floor((offset + totalLen - 1) / pageSize);
    let dstOff = 0;

    for (let p = firstPage; p <= lastPage; p++) {
      const pageStart = p * pageSize;
      const pageLen = pageByteLength(p);
      const inPageOff = p === firstPage ? offset - pageStart : 0;
      const copyLen = Math.min(pageLen - inPageOff, totalLen - dstOff);

      if (zeroPages.has(p)) {
        dst.fill(0, dstOff, dstOff + copyLen);
        zeroPageReadHits += 1;
      } else {
        const dirty = dirtyPages.get(p);
        if (dirty !== undefined) {
          dst.set(dirty.subarray(inPageOff, inPageOff + copyLen), dstOff);
          dirtyHits += 1;
        } else {
          const clean = cleanPages.get(p);
          if (clean !== undefined) {
            cleanPages.delete(p);
            cleanPages.set(p, clean);
            dst.set(clean.subarray(inPageOff, inPageOff + copyLen), dstOff);
            cacheHits += 1;
          } else {
            cacheMisses += 1;
            if (p === lastMissPageIndex + 1) {
              seqMissStreak += 1;
            } else {
              seqMissStreak = 1;
            }
            lastMissPageIndex = p;
            const raPages =
              seqMissStreak >= 2 && maxCleanBytes >= pageSize * READAHEAD_MAX_PAGES
                ? READAHEAD_MAX_PAGES
                : 1;
            const fetched = await fetchPage(p, raPages);
            if (closed) {
              throw new Error("HttpCowBlockDevice is closed");
            }
            if (zeroPages.has(p)) {
              dst.fill(0, dstOff, dstOff + copyLen);
            } else {
              const concurrentDirty = dirtyPages.get(p);
              const srcPage = concurrentDirty !== undefined ? concurrentDirty : fetched;
              dst.set(srcPage.subarray(inPageOff, inPageOff + copyLen), dstOff);
            }
          }
        }
      }
      dstOff += copyLen;
    }

    reads += 1;
    bytesRead += totalLen;
    return totalLen;
  }

  async function write(offset, source) {
    if (closed) {
      throw new Error("HttpCowBlockDevice is closed");
    }
    const src = toUint8Array(source, "write source");
    const totalLen = src.byteLength;
    validateSpan(offset, totalLen, capacity, sectorSize, "write");
    if (totalLen === 0) {
      writes += 1;
      return 0;
    }

    const firstPage = Math.floor(offset / pageSize);
    const lastPage = Math.floor((offset + totalLen - 1) / pageSize);
    let srcOff = 0;

    for (let p = firstPage; p <= lastPage; p++) {
      const pageStart = p * pageSize;
      const pageLen = pageByteLength(p);
      const inPageOff = p === firstPage ? offset - pageStart : 0;
      const copyLen = Math.min(pageLen - inPageOff, totalLen - srcOff);
      const srcSlice = src.subarray(srcOff, srcOff + copyLen);

      if (copyLen === pageLen) {
        const clean = cleanPages.get(p);
        if (clean !== undefined) {
          cleanPages.delete(p);
          cleanBytes -= clean.byteLength;
        }
        if (isAllZeroChunk(srcSlice)) {
          dirtyPages.delete(p);
          zeroPages.add(p);
          skippedZeroWrites += 1;
        } else {
          zeroPages.delete(p);
          let dirty = dirtyPages.get(p);
          if (dirty === undefined) {
            dirty = new Uint8Array(pageLen);
            dirtyPages.set(p, dirty);
          }
          dirty.set(srcSlice);
        }
      } else {
        const dirty = await getWritableDirtyPage(p);
        dirty.set(srcSlice, inPageOff);
      }

      srcOff += copyLen;
    }

    writes += 1;
    bytesWritten += totalLen;
    return totalLen;
  }

  async function writeZeroes(offset, length) {
    if (closed) {
      throw new Error("HttpCowBlockDevice is closed");
    }
    validateSpan(offset, length, capacity, sectorSize, "writeZeroes");
    if (length === 0) {
      writes += 1;
      return 0;
    }

    const firstPage = Math.floor(offset / pageSize);
    const lastPage = Math.floor((offset + length - 1) / pageSize);
    let rem = length;

    for (let p = firstPage; p <= lastPage; p++) {
      const pageStart = p * pageSize;
      const pageLen = pageByteLength(p);
      const inPageOff = p === firstPage ? offset - pageStart : 0;
      const zeroLen = Math.min(pageLen - inPageOff, rem);

      if (zeroLen === pageLen) {
        dirtyPages.delete(p);
        const clean = cleanPages.get(p);
        if (clean !== undefined) {
          cleanPages.delete(p);
          cleanBytes -= clean.byteLength;
        }
        zeroPages.add(p);
      } else if (!zeroPages.has(p)) {
        const dirty = await getWritableDirtyPage(p);
        dirty.fill(0, inPageOff, inPageOff + zeroLen);
      }

      rem -= zeroLen;
    }

    writes += 1;
    bytesWritten += length;
    return length;
  }

  async function flush() {
    if (closed) {
      throw new Error("HttpCowBlockDevice is closed");
    }
    flushes += 1;
  }

  async function close() {
    if (closed) return;
    closed = true;
    dirtyPages.clear();
    cleanPages.clear();
    zeroPages.clear();
    inFlight.clear();
    cleanBytes = 0;
  }

  function getStats() {
    return {
      backend: "http-cow",
      capacity,
      sectorSize,
      pageSize,
      maxCleanBytes,
      closed,
      cleanPages: cleanPages.size,
      cleanBytes,
      dirtyPages: dirtyPages.size,
      zeroPages: zeroPages.size,
      inFlightCount: inFlight.size,
      cacheHits,
      cacheMisses,
      dirtyHits,
      zeroPageReadHits,
      skippedZeroWrites,
      coalescedFetches,
      evictions,
      fetches,
      fetchedBytes,
      reads,
      writes,
      flushes,
      bytesRead,
      bytesWritten,
    };
  }

  return {
    capacity,
    read,
    write,
    writeZeroes,
    flush,
    close,
    getStats,
  };
}
