// SPDX-License-Identifier: MIT
import {
  LOOKUP_MEMORY_IMPORT_NAME,
  rewriteCallIndirect,
} from "./call-indirect-rewriter.js";
import { packExecutablePayload } from "./fragment-packer.js";
import { hashWasmBytes } from "./persistent-code-cache.js";

export const PROT_NONE = 0x0;
export const PROT_READ = 0x1;
export const PROT_WRITE = 0x2;
export const PROT_EXEC = 0x4;

export const MAP_FIXED = 0x10;
export const MAP_FIXED_NOREPLACE = 0x100000;
export const MREMAP_DONTUNMAP = 4;
export const MADV_DONTNEED = 4;
export const MADV_FREE = 8;
export const F_SEAL_WRITE = 0x02;

export const EPERM = -1;
export const ENOMEM = -12;
export const EACCES = -13;
export const EEXIST = -17;
export const EINVAL = -22;
export const ENOSPC = -28;

export function createSharedExecProcessState() {
  return {
    registry: new Map(),
    lazyVmas: new Map(),
    sealedRanges: [],
    execAliases: new Map(),
    epochView: new Int32Array(new SharedArrayBuffer(4)),
    invalidations: [],
    workers: new Set(),
    lookupSlices: [],
    cutoffCap: null,
  };
}

const SAB_HEADER_BYTES = 64;
const SAB_DEFAULT_SEAL_CAPACITY = 64;
const SAB_RING_ENTRY_U64 = 4; // [epoch, kind, start, end]
const SAB_KIND_INVALIDATE = 1n;
const SAB_KIND_CUTOFF_CAP = 2n;

/**
 * Allocates a SharedArrayBuffer-backed cross-Worker coordination ring + authoritative
 * seal/MDWE state that can be transferred via postMessage without shared JS heap.
 */
export function createSharedExecSabState(ringCapacity = 256, sealCapacity = SAB_DEFAULT_SEAL_CAPACITY) {
  if (!Number.isInteger(ringCapacity) || ringCapacity < 16 || (ringCapacity & (ringCapacity - 1)) !== 0) {
    throw new RangeError(`ringCapacity must be a power of 2 >= 16 (got ${ringCapacity})`);
  }
  if (!Number.isInteger(sealCapacity) || sealCapacity < 1) {
    throw new RangeError(`sealCapacity must be >= 1 (got ${sealCapacity})`);
  }
  const sealBytes = sealCapacity * 16;
  const buffer = new SharedArrayBuffer(SAB_HEADER_BYTES + sealBytes + ringCapacity * SAB_RING_ENTRY_U64 * 8);
  const headerI32 = new Int32Array(buffer, 0, 16);
  headerI32[1] = ringCapacity;
  headerI32[3] = sealCapacity;
  return { buffer, ringCapacity, sealCapacity };
}

/**
 * Bounded O(1) LRU cache for compiled WebAssembly.Modules keyed by wasmBytes hash + abiKey.
 * Prevents V8 Wasm code-space exhaustion during long-running JIT sessions.
 */
export function createBoundedModuleCache({ maxEntries = 256 } = {}) {
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError(`maxEntries must be >= 1 (got ${maxEntries})`);
  }
  const entries = new Map();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  return {
    getOrCompile(wasmBytes, abiKey = "default") {
      const key = `${abiKey}:${hashWasmBytes(wasmBytes)}`;
      const existing = entries.get(key);
      if (existing !== undefined) {
        hits++;
        // Refresh LRU recency
        entries.delete(key);
        entries.set(key, existing);
        return existing;
      }
      misses++;
      const mod = new WebAssembly.Module(wasmBytes);
      if (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) {
          entries.delete(oldestKey);
          evictions++;
        }
      }
      entries.set(key, mod);
      return mod;
    },
    clear() {
      entries.clear();
    },
    stats() {
      return { hits, misses, evictions, size: entries.size, maxEntries };
    },
  };
}

export function createPosixExecArena({
  memory,
  table,
  shadowTable = null,
  getShadowTable = null,
  baseSlot = 0,
  maxSlots = 1024,
  codeCache = null,
  lookupTable = null,
  sharedRegistry = null,
  sharedState = null,
  sharedSab = null,
  importTable = false,
  rewriteJitModules = false,
  missHandlerSlot = 0,
  allowWxe = false,
  mdwe = false,
  autoShootdown = true,
  minExecAddr = undefined,
  memory64 = undefined,
  memoryMaxPages = undefined,
  abiKey = "posix-exec-poc-v1",
  initialRegions = null,
  initialLazyVmas = null,
  initialStaticOverflowRanges = null,
  initialExecAliases = null,
} = {}) {
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new TypeError("memory must be a WebAssembly.Memory");
  }
  if (!(table instanceof WebAssembly.Table)) {
    throw new TypeError("table must be a WebAssembly.Table");
  }
  const tableIs64 = typeof table.length === "bigint";
  const tableIndex = (slot) => (tableIs64 ? BigInt(slot) : slot);
  if (Number(table.length) < baseSlot + maxSlots + 1) {
    throw new RangeError(
      `table length ${table.length} must be >= baseSlot + maxSlots + 1 (${baseSlot + maxSlots + 1})`,
    );
  }
  let shadowTableIs64 = false;
  if (shadowTable !== null && shadowTable !== undefined) {
    if (!(shadowTable instanceof WebAssembly.Table)) {
      throw new TypeError("shadowTable must be a WebAssembly.Table");
    }
    if (Number(shadowTable.length) < baseSlot + maxSlots + 1) {
      throw new RangeError(
        `shadowTable length ${shadowTable.length} must be >= baseSlot + maxSlots + 1 (${baseSlot + maxSlots + 1})`,
      );
    }
    shadowTableIs64 = typeof shadowTable.length === "bigint";
  }
  const setTableSlot = (slot, fn) => {
    table.set(tableIndex(slot), fn);
    const st = shadowTable ?? (typeof getShadowTable === "function" ? getShadowTable() : null);
    if (st instanceof WebAssembly.Table && slot < Number(st.length)) {
      const stIdx = typeof st.length === "bigint" ? BigInt(slot) : slot;
      st.set(stIdx, fn);
    }
  };

  let memoryIs64;
  if (memory64 !== undefined) {
    memoryIs64 = Boolean(memory64);
  } else {
    try {
      memory.grow(0n);
      memoryIs64 = true;
    } catch {
      memoryIs64 = false;
    }
  }
  const memoryIsShared =
    typeof SharedArrayBuffer !== "undefined" && memory.buffer instanceof SharedArrayBuffer;

  const sabBuffer =
    sharedSab instanceof SharedArrayBuffer
      ? sharedSab
      : sharedSab && sharedSab.buffer instanceof SharedArrayBuffer
        ? sharedSab.buffer
        : null;
  const sabHeaderI32 = sabBuffer ? new Int32Array(sabBuffer, 0, 16) : null;
  const sabHeaderU64 = sabBuffer ? new BigUint64Array(sabBuffer, 0, 8) : null;
  const sabSealCap = sabHeaderI32 ? sabHeaderI32[3] || SAB_DEFAULT_SEAL_CAPACITY : 0;
  const sabSealBytes = sabSealCap * 16;
  const sabSealU64 = sabBuffer ? new BigUint64Array(sabBuffer, SAB_HEADER_BYTES, sabSealCap * 2) : null;
  const sabRingCap = sabHeaderI32
    ? sabHeaderI32[1] || ((sabBuffer.byteLength - SAB_HEADER_BYTES - sabSealBytes) / 32)
    : 0;
  const sabRingMask = sabRingCap > 0 ? sabRingCap - 1 : 0;
  const sabRingU64 = sabBuffer
    ? new BigUint64Array(sabBuffer, SAB_HEADER_BYTES + sabSealBytes, sabRingCap * SAB_RING_ENTRY_U64)
    : null;
  let localSabEpoch = sabHeaderI32 ? Atomics.load(sabHeaderI32, 0) : 0;
  if (sabHeaderU64 && lookupTable && lookupTable.hasDynamicCutoff) {
    const sabCap = Atomics.load(sabHeaderU64, 2);
    if (sabCap > 0n && sabCap < lookupTable.getFastCutoff()) {
      lookupTable.setFastCutoff(sabCap);
    }
  }

  if (sharedState && lookupTable) {
    for (const s of sharedState.lookupSlices) {
      if (s.memory === lookupTable.memory && s.baseOffset === lookupTable.baseOffset) {
        throw new Error(
          "multi-Worker processes cannot share the same lookupTable slice across distinct WebAssembly.Tables; use per-Worker private memory 1",
        );
      }
    }
    sharedState.lookupSlices.push({ memory: lookupTable.memory, baseOffset: lookupTable.baseOffset });
    if (sharedState.cutoffCap !== null && lookupTable.hasDynamicCutoff && sharedState.cutoffCap < lookupTable.getFastCutoff()) {
      lookupTable.setFastCutoff(sharedState.cutoffCap);
    }
  }

  const registry = sharedState ? sharedState.registry : sharedRegistry;
  const freeSlots = [];
  for (let s = baseSlot + maxSlots; s >= baseSlot + 1; s--) {
    freeSlots.push(s);
  }

  // Active regions in this Worker: start -> { start, end, slot, bindings, compiledModule, generation, vmaName }
  const regions = new Map();
  // Sorted interval index for O(log N) overlap queries + O(1) bindingByAddr lookup
  const sortedRegions = [];
  let maxRegionLen = 0n;
  const bindingByAddr = new Map();
  // Lazy PROT_EXEC VMAs (from mmap(PROT_EXEC) / memfd dual-mapping / clearCache): start -> { start, end, sealed, vmaName }
  const lazyVmas = new Map();
  // Dual-mapping W^X aliases: rxStart -> { rxStart, rxEnd, rwStart, rwEnd }
  const execAliases = new Map();
  if (Array.isArray(initialExecAliases)) {
    for (const a of initialExecAliases) {
      execAliases.set(a.rxStart, { ...a });
    }
  }

  const effectiveMemoryMaxPages =
    memoryMaxPages !== undefined
      ? Number(memoryMaxPages)
      : Math.max(262144, Math.ceil(memory.buffer.byteLength / 65536));
  const minAddr =
    minExecAddr !== undefined
      ? BigInt(minExecAddr)
      : lookupTable
        ? BigInt(lookupTable.fastCutoff)
        : 0n;
  let mdweEnabled = Boolean(mdwe);
  let localEpoch = sharedState ? Atomics.load(sharedState.epochView, 0) : 0;
  let generation = 0;
  let totalCompiles = 0;
  let totalInstances = 0;
  let cacheHits = 0;
  let totalReleases = 0;
  let totalMissResolutions = 0;
  let tlbRefills = 0;
  let staticTlbRefills = 0;
  let activeEntries = 0;
  const staticOverflowRanges = Array.isArray(initialStaticOverflowRanges)
    ? initialStaticOverflowRanges.map((r) => ({ start: r.start, end: r.end }))
    : [];

  function allocSlot() {
    return freeSlots.length > 0 ? freeSlots.pop() : 0;
  }

  function insertSortedRegion(region) {
    const len = region.end - region.start;
    if (len > maxRegionLen) maxRegionLen = len;
    let lo = 0;
    let hi = sortedRegions.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sortedRegions[mid].start < region.start) lo = mid + 1;
      else hi = mid;
    }
    sortedRegions.splice(lo, 0, region);
  }

  function removeSortedRegion(region) {
    let lo = 0;
    let hi = sortedRegions.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cur = sortedRegions[mid];
      if (cur === region) {
        sortedRegions.splice(mid, 1);
        if (sortedRegions.length === 0) maxRegionLen = 0n;
        return;
      }
      if (cur.start < region.start) lo = mid + 1;
      else if (cur.start > region.start) hi = mid - 1;
      else {
        // Fallback linear scan around equal starts
        for (let i = mid; i >= 0 && sortedRegions[i].start === region.start; i--) {
          if (sortedRegions[i] === region) { sortedRegions.splice(i, 1); return; }
        }
        for (let i = mid + 1; i < sortedRegions.length && sortedRegions[i].start === region.start; i++) {
          if (sortedRegions[i] === region) { sortedRegions.splice(i, 1); return; }
        }
        return;
      }
    }
  }

  function collectOverlappingRegions(start, end) {
    const out = [];
    if (sortedRegions.length === 0) return out;
    const minStart = start > maxRegionLen ? start - maxRegionLen : 0n;
    let lo = 0;
    let hi = sortedRegions.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sortedRegions[mid].start < minStart) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < sortedRegions.length; i++) {
      const r = sortedRegions[i];
      if (r.start >= end) break;
      if (r.end > start) out.push(r);
    }
    return out;
  }

  function isRegisteredStaticOverflow(addr) {
    for (let i = 0; i < staticOverflowRanges.length; i++) {
      const r = staticOverflowRanges[i];
      if (addr >= r.start && addr < r.end) return true;
    }
    return false;
  }

  function withSabSealLock(fn) {
    if (!sabHeaderI32) return fn();
    while (Atomics.compareExchange(sabHeaderI32, 6, 0, 1) !== 0) {
      // short spinlock across Workers
    }
    try {
      return fn();
    } finally {
      Atomics.store(sabHeaderI32, 6, 0);
    }
  }

  function hasSabSealedOverlap(start, end) {
    if (!sabHeaderI32 || !sabSealU64) return false;
    if (Atomics.load(sabHeaderI32, 7) === 0) return false;
    return withSabSealLock(() => {
      const cnt = Atomics.load(sabHeaderI32, 7);
      for (let i = 0; i < cnt; i++) {
        const s = sabSealU64[i * 2];
        const e = sabSealU64[i * 2 + 1];
        if (s < end && start < e) return true;
      }
      return false;
    });
  }

  function addSabSealedRange(start, end) {
    if (!sabHeaderI32 || !sabSealU64) return;
    withSabSealLock(() => {
      const cnt = Atomics.load(sabHeaderI32, 7);
      for (let i = 0; i < cnt; i++) {
        if (sabSealU64[i * 2] === start && sabSealU64[i * 2 + 1] === end) return;
      }
      if (cnt < sabSealCap) {
        sabSealU64[cnt * 2] = start;
        sabSealU64[cnt * 2 + 1] = end;
        Atomics.store(sabHeaderI32, 7, cnt + 1);
      }
    });
  }

  function subtractSabSealedRange(start, end) {
    if (!sabHeaderI32 || !sabSealU64) return;
    if (Atomics.load(sabHeaderI32, 7) === 0) return;
    withSabSealLock(() => {
      const cnt = Atomics.load(sabHeaderI32, 7);
      const cur = [];
      for (let i = 0; i < cnt; i++) {
        cur.push({ start: sabSealU64[i * 2], end: sabSealU64[i * 2 + 1] });
      }
      const next = subtractRanges(cur, start, end);
      const writeCnt = Math.min(next.length, sabSealCap);
      for (let i = 0; i < writeCnt; i++) {
        sabSealU64[i * 2] = next[i].start;
        sabSealU64[i * 2 + 1] = next[i].end;
      }
      Atomics.store(sabHeaderI32, 7, writeCnt);
    });
  }

  function relocateSabSealedRange(oldStart, oldRangeEnd, newStart, newEnd) {
    if (!sabHeaderI32 || !sabSealU64) return;
    if (Atomics.load(sabHeaderI32, 7) === 0) return;
    withSabSealLock(() => {
      const cnt = Atomics.load(sabHeaderI32, 7);
      const cur = [];
      const moved = [];
      for (let i = 0; i < cnt; i++) {
        const s = sabSealU64[i * 2];
        const e = sabSealU64[i * 2 + 1];
        cur.push({ start: s, end: e });
        if (s < oldRangeEnd && oldStart < e) {
          const ovStart = s > oldStart ? s : oldStart;
          const ovEnd = e < oldRangeEnd ? e : oldRangeEnd;
          const nextStart = newStart + (ovStart - oldStart);
          let nextEnd = newStart + (ovEnd - oldStart);
          if (nextEnd > newEnd) nextEnd = newEnd;
          if (nextEnd > nextStart) moved.push({ start: nextStart, end: nextEnd });
        }
      }
      if (moved.length === 0) return;
      const next = subtractRanges(cur, oldStart, oldRangeEnd);
      for (const m of moved) next.push(m);
      const writeCnt = Math.min(next.length, sabSealCap);
      for (let i = 0; i < writeCnt; i++) {
        sabSealU64[i * 2] = next[i].start;
        sabSealU64[i * 2 + 1] = next[i].end;
      }
      Atomics.store(sabHeaderI32, 7, writeCnt);
    });
  }

  function replaySabRange(fromEpoch, toEpoch) {
    if (!sabHeaderI32 || !sabRingU64 || toEpoch < fromEpoch) return 0;
    const delta = toEpoch - fromEpoch + 1;
    if (delta > sabRingCap || delta < 0) {
      for (const r of Array.from(regions.values())) {
        releaseOverlapping(r.start, r.end, { localOnly: true });
      }
      lazyVmas.clear();
      const sabCap = Atomics.load(sabHeaderU64, 2);
      if (sabCap > 0n && lookupTable && lookupTable.hasDynamicCutoff && sabCap < lookupTable.getFastCutoff()) {
        lookupTable.setFastCutoff(sabCap);
      }
      return delta > 0 ? delta : 1;
    }
    let replayed = 0;
    for (let e = fromEpoch; e <= toEpoch; e++) {
      const slotBase = ((e - 1) & sabRingMask) * SAB_RING_ENTRY_U64;
      let spin = 0;
      let slotEpoch = Atomics.load(sabRingU64, slotBase);
      while (slotEpoch < BigInt(e) && spin < 10000) {
        slotEpoch = Atomics.load(sabRingU64, slotBase);
        spin++;
      }
      if (slotEpoch !== BigInt(e)) {
        for (const r of Array.from(regions.values())) {
          releaseOverlapping(r.start, r.end, { localOnly: true });
        }
        lazyVmas.clear();
        break;
      }
      const kind = sabRingU64[slotBase + 1];
      const start = sabRingU64[slotBase + 2];
      const end = sabRingU64[slotBase + 3];
      if (kind === SAB_KIND_INVALIDATE) {
        if (end > start) {
          releaseOverlapping(start, end, { localOnly: true });
          removeOverlappingLazy(start, end, { localOnly: true });
        }
      } else if (kind === SAB_KIND_CUTOFF_CAP) {
        if (start > 0n && lookupTable && lookupTable.hasDynamicCutoff && start < lookupTable.getFastCutoff()) {
          lookupTable.setFastCutoff(start);
        }
      }
      replayed++;
    }
    return replayed;
  }

  function publishSabEvent(kind, start, end) {
    if (!sabHeaderI32 || !sabRingU64) return;
    const seq = Atomics.add(sabHeaderI32, 0, 1) + 1;
    const slotBase = ((seq - 1) & sabRingMask) * SAB_RING_ENTRY_U64;
    sabRingU64[slotBase + 1] = kind;
    sabRingU64[slotBase + 2] = BigInt(start);
    sabRingU64[slotBase + 3] = BigInt(end);
    Atomics.store(sabRingU64, slotBase, BigInt(seq));
    if (seq > localSabEpoch + 1) {
      replaySabRange(localSabEpoch + 1, seq - 1);
    }
    localSabEpoch = seq;
  }

  function isMdweEnabled() {
    if (mdweEnabled) return true;
    if (sabHeaderI32 && (Atomics.load(sabHeaderI32, 2) & 1) !== 0) return true;
    return false;
  }

  function lowerDynamicCutoffForExec(start) {
    const nextCutoff = start > minAddr ? start : minAddr;
    if (lookupTable && lookupTable.hasDynamicCutoff && nextCutoff < lookupTable.getFastCutoff()) {
      lookupTable.setFastCutoff(nextCutoff);
    }
    if (sabHeaderU64) {
      const prevCap = Atomics.load(sabHeaderU64, 2);
      if (prevCap === 0n || nextCutoff < prevCap) {
        Atomics.store(sabHeaderU64, 2, nextCutoff);
        publishSabEvent(SAB_KIND_CUTOFF_CAP, nextCutoff, 0n);
      }
    }
    if (sharedState && (sharedState.cutoffCap === null || nextCutoff < sharedState.cutoffCap)) {
      sharedState.cutoffCap = nextCutoff;
      const nextEpoch = Atomics.add(sharedState.epochView, 0, 1) + 1;
      sharedState.invalidations.push({ epoch: nextEpoch, start: 0n, end: 0n, cutoffCap: nextCutoff });
      localEpoch = nextEpoch;
      if (autoShootdown) {
        membarrier();
      }
    }
  }

  function hasSealedOverlap(start, end) {
    const overlapping = collectOverlappingRegions(start, end);
    for (let i = 0; i < overlapping.length; i++) {
      if (overlapping[i].sealed) return true;
    }
    for (const vma of lazyVmas.values()) {
      if (vma.sealed && vma.start < end && start < vma.end) return true;
    }
    if (hasSabSealedOverlap(start, end)) return true;
    if (sharedState) {
      for (const vma of sharedState.lazyVmas.values()) {
        if (vma.sealed && vma.start < end && start < vma.end) return true;
      }
      for (const s of sharedState.sealedRanges) {
        if (s.start < end && start < s.end) return true;
      }
    }
    return false;
  }

  function resolveCodeSourceStart(start, end) {
    for (const a of execAliases.values()) {
      if (start >= a.rxStart && end <= a.rxEnd) {
        return a.rwStart + (start - a.rxStart);
      }
    }
    if (sharedState) {
      for (const a of sharedState.execAliases.values()) {
        if (start >= a.rxStart && end <= a.rxEnd) {
          return a.rwStart + (start - a.rxStart);
        }
      }
    }
    return start;
  }

  function registerExecAlias(rxAddr, rwAddr, len) {
    const rxStart = BigInt(rxAddr);
    const rwStart = BigInt(rwAddr);
    const size = BigInt(len);
    if (size === 0n || rxStart < 0n || rwStart < 0n) return EINVAL;
    if (rxStart < minAddr) return EACCES;
    const rxEnd = rxStart + size;
    const rwEnd = rwStart + size;
    const memLen = BigInt(memory.buffer.byteLength);
    if (rxEnd > memLen || rwEnd > memLen) return EINVAL;
    const alias = { rxStart, rxEnd, rwStart, rwEnd };
    execAliases.set(rxStart, alias);
    if (sharedState) {
      sharedState.execAliases.set(rxStart, alias);
    }
    return 0;
  }

  function subtractRanges(ranges, start, end) {
    const next = [];
    for (const r of ranges) {
      if (!(r.start < end && start < r.end)) {
        next.push(r);
        continue;
      }
      if (r.start < start) {
        next.push({ start: r.start, end: start });
      }
      if (end < r.end) {
        next.push({ start: end, end: r.end });
      }
    }
    return next;
  }

  function subtractAliasMap(map, start, end) {
    for (const [k, a] of Array.from(map.entries())) {
      if (!(a.rxStart < end && start < a.rxEnd)) continue;
      map.delete(k);
      if (a.rxStart < start) {
        const leftLen = start - a.rxStart;
        map.set(a.rxStart, {
          rxStart: a.rxStart,
          rxEnd: start,
          rwStart: a.rwStart,
          rwEnd: a.rwStart + leftLen,
        });
      }
      if (end < a.rxEnd) {
        const skip = end - a.rxStart;
        map.set(end, {
          rxStart: end,
          rxEnd: a.rxEnd,
          rwStart: a.rwStart + skip,
          rwEnd: a.rwEnd,
        });
      }
    }
  }

  function relocateAliases(map, oldStart, oldRangeEnd, newStart, newEnd) {
    const moved = [];
    for (const a of map.values()) {
      if (a.rxStart < oldRangeEnd && oldStart < a.rxEnd) {
        const ovStart = a.rxStart > oldStart ? a.rxStart : oldStart;
        const ovEnd = a.rxEnd < oldRangeEnd ? a.rxEnd : oldRangeEnd;
        const nextRxStart = newStart + (ovStart - oldStart);
        let nextRxEnd = newStart + (ovEnd - oldStart);
        if (nextRxEnd > newEnd) nextRxEnd = newEnd;
        if (nextRxEnd > nextRxStart) {
          const rwShift = ovStart - a.rxStart;
          const nextRwStart = a.rwStart + rwShift;
          moved.push({
            rxStart: nextRxStart,
            rxEnd: nextRxEnd,
            rwStart: nextRwStart,
            rwEnd: nextRwStart + (nextRxEnd - nextRxStart),
          });
        }
      }
    }
    if (moved.length === 0) return false;
    subtractAliasMap(map, oldStart, oldRangeEnd);
    for (const m of moved) {
      subtractAliasMap(map, m.rxStart, m.rxEnd);
      map.set(m.rxStart, m);
    }
    return true;
  }

  function relocateSealedRanges(oldStart, oldRangeEnd, newStart, newEnd) {
    relocateSabSealedRange(oldStart, oldRangeEnd, newStart, newEnd);
    if (!sharedState || sharedState.sealedRanges.length === 0) return;
    const moved = [];
    for (const s of sharedState.sealedRanges) {
      if (s.start < oldRangeEnd && oldStart < s.end) {
        const ovStart = s.start > oldStart ? s.start : oldStart;
        const ovEnd = s.end < oldRangeEnd ? s.end : oldRangeEnd;
        const nextStart = newStart + (ovStart - oldStart);
        let nextEnd = newStart + (ovEnd - oldStart);
        if (nextEnd > newEnd) nextEnd = newEnd;
        if (nextEnd > nextStart) {
          moved.push({ start: nextStart, end: nextEnd });
        }
      }
    }
    if (moved.length === 0) return;
    sharedState.sealedRanges = subtractRanges(sharedState.sealedRanges, oldStart, oldRangeEnd);
    for (const m of moved) {
      sharedState.sealedRanges.push(m);
    }
  }

  function unregisterExecAlias(rxAddr, len) {
    const start = BigInt(rxAddr);
    const size = BigInt(len);
    if (size === 0n || start < 0n) return EINVAL;
    const end = start + size;
    subtractAliasMap(execAliases, start, end);
    if (sharedState) {
      subtractAliasMap(sharedState.execAliases, start, end);
    }
    return 0;
  }

  function hasOverlappingMapping(start, end) {
    for (const region of collectOverlappingRegions(start, end)) {
      for (const b of region.bindings) {
        if (b.addr < end && start < b.endAddr) return true;
      }
    }
    for (const vma of lazyVmas.values()) {
      if (vma.start < end && start < vma.end) return true;
    }
    if (sharedState) {
      for (const vma of sharedState.lazyVmas.values()) {
        if (vma.start < end && start < vma.end) return true;
      }
    }
    return false;
  }

  function releaseOverlapping(start, end, { localOnly = false, skipSealed = false } = {}) {
    if (!localOnly && sharedState) {
      syncWorker();
    }
    let hadOverlap = false;
    let sharedHadOverlap = false;
    const overlappedSpans = [];

    for (const region of collectOverlappingRegions(start, end)) {
      if (skipSealed && region.sealed) continue;

      const removed = [];
      const kept = [];
      for (const b of region.bindings) {
        if (b.addr < end && start < b.endAddr) {
          removed.push(b);
        } else {
          kept.push(b);
        }
      }
      if (removed.length === 0) continue;

      hadOverlap = true;
      overlappedSpans.push({ start: region.start, end: region.end });

      for (const b of removed) {
        setTableSlot(b.slot, null);
        freeSlots.push(b.slot);
        bindingByAddr.delete(b.addr);
        if (lookupTable) lookupTable.delete(b.addr);
        if (!localOnly && registry) registry.delete(b.addr);
        activeEntries--;
      }

      if (kept.length === 0) {
        regions.delete(region.start);
        removeSortedRegion(region);
        totalReleases++;
      } else {
        region.bindings = kept;
        region.slot = kept[0].slot;
        if (!localOnly && registry) {
          const keptSpecs = kept.map(({ exportName, offset }) => ({ exportName, offset }));
          for (const b of kept) {
            registry.set(b.addr, {
              regionStart: region.start,
              regionEnd: region.end,
              compiledModule: region.compiledModule,
              entries: keptSpecs,
            });
          }
        }
      }
    }

    if (!localOnly && registry && registry.size > 0) {
      const checkedRegions = new Set();
      for (const rec of Array.from(registry.values())) {
        if (checkedRegions.has(rec.regionStart)) continue;
        if (!(rec.regionStart < end && start < rec.regionEnd)) continue;
        checkedRegions.add(rec.regionStart);

        const endAddrs = computeBindingRanges(rec.regionStart, rec.regionEnd, rec.entries);
        const keptSpecs = [];
        const keptAddrs = [];
        let removedAny = false;
        for (let i = 0; i < rec.entries.length; i++) {
          const spec = rec.entries[i];
          const bAddr = rec.regionStart + BigInt(spec.offset);
          const bEnd = endAddrs[i];
          if (bAddr < end && start < bEnd) {
            registry.delete(bAddr);
            removedAny = true;
          } else {
            keptSpecs.push(spec);
            keptAddrs.push(bAddr);
          }
        }
        if (removedAny) {
          sharedHadOverlap = true;
          if (!hadOverlap) {
            overlappedSpans.push({ start: rec.regionStart, end: rec.regionEnd });
          }
          for (const addr of keptAddrs) {
            registry.set(addr, {
              regionStart: rec.regionStart,
              regionEnd: rec.regionEnd,
              compiledModule: rec.compiledModule,
              entries: keptSpecs,
            });
          }
        }
      }
    }

    if (!localOnly && sabHeaderI32) {
      publishSabEvent(SAB_KIND_INVALIDATE, start, end);
    }
    if (!localOnly && sharedState && (hadOverlap || sharedHadOverlap)) {
      const nextEpoch = Atomics.add(sharedState.epochView, 0, 1) + 1;
      sharedState.invalidations.push({ epoch: nextEpoch, start, end });
      localEpoch = nextEpoch;
      if (autoShootdown) {
        membarrier();
      }
    }

    return { hadOverlap: hadOverlap || sharedHadOverlap, overlappedSpans };
  }

  function removeOverlappingLazy(start, end, { localOnly = false, skipSealed = false } = {}) {
    const removedSpans = [];
    for (const vma of Array.from(lazyVmas.values())) {
      if (skipSealed && vma.sealed) continue;
      if (vma.start < end && start < vma.end) {
        lazyVmas.delete(vma.start);
        removedSpans.push(vma);
      }
    }
    if (!localOnly && sharedState) {
      for (const vma of Array.from(sharedState.lazyVmas.values())) {
        if (skipSealed && vma.sealed) continue;
        if (vma.start < end && start < vma.end) {
          sharedState.lazyVmas.delete(vma.start);
          removedSpans.push(vma);
        }
      }
    }
    return removedSpans;
  }

  function pruneSharedInvalidations() {
    if (!sharedState || sharedState.invalidations.length === 0 || sharedState.workers.size === 0) return;
    let minEpoch = Infinity;
    for (const w of sharedState.workers) {
      if (w.localEpoch < minEpoch) minEpoch = w.localEpoch;
    }
    let drop = 0;
    const arr = sharedState.invalidations;
    while (drop < arr.length && arr[drop].epoch <= minEpoch) {
      drop++;
    }
    if (drop > 0) arr.splice(0, drop);
  }

  function syncWorker() {
    let replayed = 0;
    if (sabHeaderI32 && sabRingU64) {
      const curSabEpoch = Atomics.load(sabHeaderI32, 0);
      if (curSabEpoch !== localSabEpoch) {
        replayed += replaySabRange(localSabEpoch + 1, curSabEpoch);
        localSabEpoch = curSabEpoch;
      }
    }
    if (!sharedState) return replayed;
    const curEpoch = Atomics.load(sharedState.epochView, 0);
    if (curEpoch === localEpoch) return replayed;
    for (const inv of sharedState.invalidations) {
      if (inv.epoch > localEpoch && inv.epoch <= curEpoch) {
        if (inv.cutoffCap !== undefined && lookupTable && lookupTable.hasDynamicCutoff) {
          if (inv.cutoffCap < lookupTable.getFastCutoff()) {
            lookupTable.setFastCutoff(inv.cutoffCap);
          }
        }
        if (inv.end > inv.start) {
          releaseOverlapping(inv.start, inv.end, { localOnly: true });
          removeOverlappingLazy(inv.start, inv.end, { localOnly: true });
        }
        replayed++;
      }
    }
    localEpoch = curEpoch;
    pruneSharedInvalidations();
    return replayed;
  }

  function membarrier() {
    if (!sharedState) return 0;
    for (const worker of sharedState.workers) {
      worker.syncWorker();
    }
    pruneSharedInvalidations();
    return 0;
  }

  function buildImports() {
    const env = { memory };
    if (importTable) {
      env.__indirect_function_table = table;
    }
    if (lookupTable && lookupTable.memory && lookupTable.memory !== memory) {
      env[LOOKUP_MEMORY_IMPORT_NAME] = lookupTable.memory;
    }
    return { env };
  }

  function computeBindingRanges(start, end, entries) {
    const sorted = entries
      .map((spec, index) => ({ spec, index, addr: start + BigInt(spec.offset) }))
      .sort((a, b) => (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : a.index - b.index));
    const endAddrs = new Array(entries.length);
    for (let i = 0; i < sorted.length; i++) {
      const cur = sorted[i];
      const nextAddr = i + 1 < sorted.length ? sorted[i + 1].addr : end;
      endAddrs[cur.index] = nextAddr > cur.addr ? nextAddr : cur.addr + 1n;
    }
    return endAddrs;
  }

  function bindCompiledModule(
    start,
    end,
    compiledModule,
    entries,
    { syncShared = true, sealed = false, vmaName = null } = {},
  ) {
    if (regions.has(start)) {
      releaseOverlapping(start, end, { localOnly: true });
    }
    if (freeSlots.length < entries.length) {
      return ENOMEM;
    }
    const allocatedSlots = [];
    const registeredAddrs = [];
    try {
      const instance = new WebAssembly.Instance(compiledModule, buildImports());
      totalInstances++;

      const endAddrs = computeBindingRanges(start, end, entries);
      let effectiveEnd = end;
      for (const ea of endAddrs) {
        if (ea > effectiveEnd) effectiveEnd = ea;
      }
      const bindings = [];
      for (let i = 0; i < entries.length; i++) {
        const spec = entries[i];
        const fn = instance.exports[spec.exportName];
        if (typeof fn !== "function") {
          throw new Error(`missing export ${spec.exportName}`);
        }
        const slot = allocSlot();
        allocatedSlots.push(slot);
        setTableSlot(slot, fn);
        const entryAddr = start + BigInt(spec.offset);
        if (lookupTable) {
          lookupTable.set(entryAddr, slot);
          registeredAddrs.push(entryAddr);
        }
        const binding = {
          addr: entryAddr,
          endAddr: endAddrs[i],
          slot,
          exportName: spec.exportName,
          offset: spec.offset,
        };
        bindings.push(binding);
        if (syncShared && registry) {
          registry.set(entryAddr, {
            regionStart: start,
            regionEnd: effectiveEnd,
            compiledModule,
            entries,
          });
        }
      }

      activeEntries += bindings.length;
      const newRegion = {
        start,
        end: effectiveEnd,
        slot: bindings[0].slot,
        bindings,
        compiledModule,
        generation: ++generation,
        sealed: Boolean(sealed) || hasSealedOverlap(start, effectiveEnd),
        vmaName,
      };
      regions.set(start, newRegion);
      insertSortedRegion(newRegion);
      for (let i = 0; i < bindings.length; i++) {
        bindingByAddr.set(bindings[i].addr, { region: newRegion, binding: bindings[i] });
      }
      return 0;
    } catch {
      for (const s of allocatedSlots) {
        setTableSlot(s, null);
        freeSlots.push(s);
      }
      if (lookupTable) {
        for (const a of registeredAddrs) lookupTable.delete(a);
      }
      return EINVAL;
    }
  }

  function compileAndBind(start, end, meta = {}) {
    const size = Number(end - start);
    const srcStart = resolveCodeSourceStart(start, end);
    const raw = new Uint8Array(memory.buffer, Number(srcStart), size);
    try {
      let { wasmBytes, entries } = packExecutablePayload(raw, {
        importMemory: true,
        importTable,
        memory64: memoryIs64,
        sharedMemory: memoryIsShared,
        table64: tableIs64,
        maxPages: effectiveMemoryMaxPages,
      });

      if (rewriteJitModules && lookupTable) {
        const useMultiMem = Boolean(lookupTable.memory && lookupTable.memory !== memory);
        wasmBytes = rewriteCallIndirect(wasmBytes, {
          lookupMemoryMode: useMultiMem ? "multi-memory" : "mem0",
          lookupTableBase: useMultiMem ? 0 : lookupTable.baseOffset,
          lookupTableCapacity: lookupTable.capacity,
          fastCutoff: lookupTable.fastCutoff,
          dynamicFastCutoff: Boolean(lookupTable.hasDynamicCutoff),
          missHandlerSlot: importTable ? missHandlerSlot : 0,
          addressType: memoryIs64 ? "i64" : "i32",
          tableAddressType: tableIs64 ? "i64" : "i32",
        }).wasmBytes;
      }

      let compiledModule;
      if (codeCache && typeof codeCache.getOrCompile === "function") {
        const readHits = () => {
          if (typeof codeCache.stats === "function") return codeCache.stats().hits ?? 0;
          if (typeof codeCache.getStats === "function") return codeCache.getStats().hits ?? 0;
          return codeCache.stats?.hits ?? 0;
        };
        const prevHits = readHits();
        const cached = codeCache.getOrCompile(wasmBytes, abiKey);
        compiledModule = cached && typeof cached === "object" && "module" in cached ? cached.module : cached;
        if (readHits() > prevHits) {
          cacheHits++;
        } else {
          totalCompiles++;
        }
      } else {
        compiledModule = new WebAssembly.Module(wasmBytes);
        totalCompiles++;
      }

      return bindCompiledModule(start, end, compiledModule, entries, meta);
    } catch {
      return EINVAL;
    }
  }

  function mprotect(addr, len, prot) {
    const start = BigInt(addr);
    const size = BigInt(len);
    const flags = prot | 0;
    if (size === 0n || start < 0n) return EINVAL;
    const end = start + size;

    if ((flags & PROT_EXEC) !== 0 && isMdweEnabled()) {
      return EACCES;
    }
    if ((flags & (PROT_WRITE | PROT_EXEC)) === (PROT_WRITE | PROT_EXEC) && !allowWxe) {
      return EACCES;
    }
    if ((flags & PROT_WRITE) !== 0) {
      syncWorker();
      if (hasSealedOverlap(start, end)) {
        return EPERM;
      }
    }

    if ((flags & PROT_EXEC) === 0) {
      releaseOverlapping(start, end);
      removeOverlappingLazy(start, end);
      return 0;
    }

    if (start < minAddr) {
      return EACCES;
    }
    if (end > BigInt(memory.buffer.byteLength)) {
      return EINVAL;
    }

    lowerDynamicCutoffForExec(start);
    releaseOverlapping(start, end);
    removeOverlappingLazy(start, end);
    return compileAndBind(start, end);
  }

  function mmapExec(addr, len, prot, flags = 0) {
    const start = BigInt(addr);
    const size = BigInt(len);
    const p = prot | 0;
    if (size === 0n || start < 0n) return EINVAL;
    const end = start + size;

    if ((p & PROT_EXEC) !== 0 && isMdweEnabled()) {
      return EACCES;
    }
    if ((p & (PROT_WRITE | PROT_EXEC)) === (PROT_WRITE | PROT_EXEC) && !allowWxe) {
      return EACCES;
    }
    if ((p & PROT_EXEC) !== 0 && start < minAddr) {
      return EACCES;
    }
    if ((flags & MAP_FIXED_NOREPLACE) !== 0) {
      syncWorker();
      if (hasOverlappingMapping(start, end)) {
        return EEXIST;
      }
    } else if ((flags & MAP_FIXED) !== 0) {
      releaseOverlapping(start, end);
      removeOverlappingLazy(start, end);
    }
    if ((p & PROT_EXEC) !== 0) {
      lowerDynamicCutoffForExec(start);
      const vma = { start, end, sealed: false };
      lazyVmas.set(start, vma);
      if (sharedState) {
        sharedState.lazyVmas.set(start, vma);
      }
    }
    return 0;
  }

  function clearCache(addr, len) {
    const start = BigInt(addr);
    const size = BigInt(len);
    if (size === 0n || start < 0n) return EINVAL;
    const end = start + size;
    syncWorker();

    if (hasSealedOverlap(start, end)) {
      return 0;
    }

    const { overlappedSpans } = releaseOverlapping(start, end, { skipSealed: true });
    const removedLazy = removeOverlappingLazy(start, end, { skipSealed: true });

    const spansToRestore = [];
    for (const s of overlappedSpans) spansToRestore.push(s);
    for (const l of removedLazy) spansToRestore.push(l);
    if (spansToRestore.length === 0 && end <= BigInt(memory.buffer.byteLength) && start >= minAddr) {
      spansToRestore.push({ start, end });
    }

    for (const span of spansToRestore) {
      const vma = { start: span.start, end: span.end, sealed: false };
      lazyVmas.set(span.start, vma);
      if (sharedState) {
        sharedState.lazyVmas.set(span.start, vma);
      }
    }
    return 0;
  }

  function sealRegion(addr, len, seals = F_SEAL_WRITE) {
    const start = BigInt(addr);
    const size = BigInt(len);
    if (size === 0n || start < 0n || (seals & F_SEAL_WRITE) === 0) return EINVAL;
    const end = start + size;
    syncWorker();
    let matched = 0;
    for (const region of collectOverlappingRegions(start, end)) {
      region.sealed = true;
      matched++;
    }
    for (const vma of lazyVmas.values()) {
      if (vma.start < end && start < vma.end) {
        vma.sealed = true;
        matched++;
      }
    }
    if (sharedState) {
      for (const vma of sharedState.lazyVmas.values()) {
        if (vma.start < end && start < vma.end) {
          vma.sealed = true;
          matched++;
        }
      }
      if (sharedState.registry.size > 0) {
        for (const rec of sharedState.registry.values()) {
          if (rec.regionStart < end && start < rec.regionEnd) {
            rec.sealed = true;
            matched++;
          }
        }
      }
      if (matched > 0) {
        const dup = sharedState.sealedRanges.some((s) => s.start === start && s.end === end);
        if (!dup) {
          sharedState.sealedRanges.push({ start, end });
        }
      }
    }
    if (matched > 0 && sabHeaderI32) {
      addSabSealedRange(start, end);
    }
    return matched > 0 ? 0 : EINVAL;
  }

  function setVmaName(addr, len, name) {
    const start = BigInt(addr);
    const size = BigInt(len);
    if (size === 0n || start < 0n) return EINVAL;
    const end = start + size;
    const label = name === null || name === undefined ? null : String(name);
    let matched = 0;
    for (const region of collectOverlappingRegions(start, end)) {
      region.vmaName = label;
      matched++;
    }
    for (const vma of lazyVmas.values()) {
      if (vma.start < end && start < vma.end) {
        vma.vmaName = label;
        matched++;
      }
    }
    return matched > 0 ? 0 : EINVAL;
  }

  function pkeyAlloc() {
    return ENOSPC;
  }

  function pkeyMprotect(addr, len, prot, pkey = 0) {
    if ((pkey | 0) !== 0) return EINVAL;
    return mprotect(addr, len, prot);
  }

  function procMaps() {
    const out = [];
    for (const r of sortedRegions) {
      out.push({
        start: r.start,
        end: r.end,
        perms: "r-xp",
        active: true,
        sealed: Boolean(r.sealed),
        entryCount: r.bindings.length,
        name: r.vmaName ?? null,
      });
    }
    for (const v of lazyVmas.values()) {
      out.push({
        start: v.start,
        end: v.end,
        perms: "r-xp",
        active: false,
        sealed: Boolean(v.sealed),
        entryCount: 0,
        name: v.vmaName ?? null,
      });
    }
    out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    return out;
  }

  function mremap(oldAddr, oldLen, newAddr, newLen, flags = 0) {
    const oldStart = BigInt(oldAddr);
    const oldSize = BigInt(oldLen);
    const newStart = BigInt(newAddr);
    const newSize = BigInt(newLen);
    if (oldSize === 0n || newSize === 0n || oldStart < 0n || newStart < 0n) return EINVAL;
    if ((flags & MREMAP_DONTUNMAP) !== 0 && oldSize !== newSize) return EINVAL;

    const newEnd = newStart + newSize;
    if (newStart < minAddr) return EACCES;
    if (newEnd > BigInt(memory.buffer.byteLength)) return EINVAL;

    syncWorker();

    const oldRangeEnd = oldStart + oldSize;
    const relocateMetadata = (spanEnd) => {
      lowerDynamicCutoffForExec(newStart);
      relocateSealedRanges(oldStart, spanEnd, newStart, newEnd);
      relocateAliases(execAliases, oldStart, spanEnd, newStart, newEnd);
      if (sharedState) {
        relocateAliases(sharedState.execAliases, oldStart, spanEnd, newStart, newEnd);
      }
    };

    // Relocate active region in-place without recompiling!
    const region = regions.get(oldStart);
    if (region) {
      const oldEnd = region.end;
      const spanEnd = oldEnd > oldRangeEnd ? oldEnd : oldRangeEnd;
      relocateMetadata(spanEnd);
      regions.delete(oldStart);
      removeSortedRegion(region);
      if (newStart !== oldStart) {
        releaseOverlapping(newStart, newEnd);
      }
      const delta = newStart - oldStart;
      const keptBindings = [];
      for (const b of region.bindings) {
        bindingByAddr.delete(b.addr);
        if (lookupTable) lookupTable.delete(b.addr);
        if (registry) registry.delete(b.addr);
        const nextAddr = b.addr + delta;
        if (nextAddr >= newEnd) {
          setTableSlot(b.slot, null);
          freeSlots.push(b.slot);
          activeEntries--;
          continue;
        }
        b.addr = nextAddr;
        const nextBEnd = b.endAddr + delta;
        b.endAddr = nextBEnd > newEnd ? newEnd : nextBEnd;
        keptBindings.push(b);
      }
      if (keptBindings.length === 0) {
        totalReleases++;
      } else {
        const entrySpecs = keptBindings.map(({ exportName, offset }) => ({ exportName, offset }));
        for (const b of keptBindings) {
          bindingByAddr.set(b.addr, { region, binding: b });
          if (lookupTable) lookupTable.set(b.addr, b.slot);
          if (registry) {
            registry.set(b.addr, {
              regionStart: newStart,
              regionEnd: newEnd,
              compiledModule: region.compiledModule,
              entries: entrySpecs,
              sealed: region.sealed,
            });
          }
        }
        region.bindings = keptBindings;
        region.slot = keptBindings[0].slot;
        region.start = newStart;
        region.end = newEnd;
        regions.set(newStart, region);
        insertSortedRegion(region);
      }
      if (sabHeaderI32) {
        publishSabEvent(SAB_KIND_INVALIDATE, oldStart, oldEnd);
      }
      if (sharedState) {
        const nextEpoch = Atomics.add(sharedState.epochView, 0, 1) + 1;
        sharedState.invalidations.push({ epoch: nextEpoch, start: oldStart, end: oldEnd });
        localEpoch = nextEpoch;
        if (autoShootdown) {
          membarrier();
        }
      }
      return 0;
    }

    // Cross-Worker remote mremap: region was compiled by another Worker, not yet instantiated locally.
    if (registry && registry.size > 0) {
      const remoteEntries = [];
      let sampleRec = null;
      for (const [bAddr, rec] of registry.entries()) {
        if (rec.regionStart === oldStart) {
          remoteEntries.push(bAddr);
          if (!sampleRec) sampleRec = rec;
        }
      }
      if (sampleRec) {
        const oldEnd = sampleRec.regionEnd;
        relocateMetadata(oldEnd > oldRangeEnd ? oldEnd : oldRangeEnd);
        for (const bAddr of remoteEntries) {
          registry.delete(bAddr);
        }
        if (newStart !== oldStart) {
          releaseOverlapping(newStart, newEnd);
        }
        const keptSpecs = sampleRec.entries.filter((spec) => newStart + BigInt(spec.offset) < newEnd);
        for (const spec of keptSpecs) {
          const nextAddr = newStart + BigInt(spec.offset);
          registry.set(nextAddr, {
            regionStart: newStart,
            regionEnd: newEnd,
            compiledModule: sampleRec.compiledModule,
            entries: keptSpecs,
            sealed: Boolean(sampleRec.sealed),
          });
        }
        if (sabHeaderI32) {
          publishSabEvent(SAB_KIND_INVALIDATE, oldStart, oldEnd);
        }
        if (sharedState) {
          const nextEpoch = Atomics.add(sharedState.epochView, 0, 1) + 1;
          sharedState.invalidations.push({ epoch: nextEpoch, start: oldStart, end: oldEnd });
          localEpoch = nextEpoch;
          if (autoShootdown) {
            membarrier();
          }
        }
        return 0;
      }
    }

    const vma = lazyVmas.get(oldStart) || sharedState?.lazyVmas.get(oldStart);
    if (vma) {
      const spanEnd = vma.end > oldRangeEnd ? vma.end : oldRangeEnd;
      relocateMetadata(spanEnd);
      lazyVmas.delete(oldStart);
      sharedState?.lazyVmas.delete(oldStart);
      const nextVma = {
        start: newStart,
        end: newEnd,
        sealed: Boolean(vma.sealed),
        vmaName: vma.vmaName ?? null,
      };
      lazyVmas.set(newStart, nextVma);
      sharedState?.lazyVmas.set(newStart, nextVma);
      return 0;
    }

    // Relocate alias if only an alias existed at oldStart
    const localMoved = relocateAliases(execAliases, oldStart, oldRangeEnd, newStart, newEnd);
    const sharedMoved = sharedState
      ? relocateAliases(sharedState.execAliases, oldStart, oldRangeEnd, newStart, newEnd)
      : false;
    if (localMoved || sharedMoved) {
      lowerDynamicCutoffForExec(newStart);
    }
    return 0;
  }

  function madvise(addr, len, advice) {
    const start = BigInt(addr);
    const size = BigInt(len);
    if (size === 0n || start < 0n) return EINVAL;
    if (advice === MADV_DONTNEED || advice === MADV_FREE) {
      const end = start + size;
      releaseOverlapping(start, end);
      removeOverlappingLazy(start, end);
    }
    return 0;
  }

  function munmap(addr, len) {
    const start = BigInt(addr);
    const size = BigInt(len);
    if (size === 0n || start < 0n) return EINVAL;
    const end = start + size;
    releaseOverlapping(start, end);
    removeOverlappingLazy(start, end);
    unregisterExecAlias(start, size);
    if (sharedState && sharedState.sealedRanges.length > 0) {
      sharedState.sealedRanges = subtractRanges(sharedState.sealedRanges, start, end);
    }
    if (sabHeaderI32) {
      subtractSabSealedRange(start, end);
    }
    return 0;
  }

  /**
   * Slow-path miss handler invoked when a call_indirect misses the Worker's L1 table:
   *  1. Sync any pending cross-Worker invalidations (`syncWorker`).
   *  2. If another Worker already compiled this address (`registry`), instantiate
   *     its compiled WebAssembly.Module locally into THIS Worker's table + lookupTable.
   *  3. Else if `addr` falls within a lazy `mmap(PROT_EXEC)` / `clearCache` VMA, compile & bind now.
   *  4. Else return `addr` unchanged so `call_indirect` traps cleanly (NX).
   */
  function resolveMiss(addr) {
    const target = BigInt(addr);
    totalMissResolutions++;
    syncWorker();

    // O(1) L1 Exec-TLB refill for active functions evicted from bounded lookupTable
    const localHit = bindingByAddr.get(target);
    if (localHit) {
      if (lookupTable) lookupTable.set(target, localHit.binding.slot);
      tlbRefills++;
      return BigInt(localHit.binding.slot);
    }

    if (registry) {
      const shared = registry.get(target);
      if (shared) {
        const existing = regions.get(shared.regionStart);
        if (!existing) {
          const rc = bindCompiledModule(
            shared.regionStart,
            shared.regionEnd,
            shared.compiledModule,
            shared.entries,
            { syncShared: false },
          );
          if (rc === 0) {
            const r = regions.get(shared.regionStart);
            const hit = r?.bindings.find((b) => b.addr === target);
            if (hit) return BigInt(hit.slot);
          }
        } else {
          const hit = existing.bindings.find((b) => b.addr === target);
          if (hit) return BigInt(hit.slot);
        }
      }
    }

    const findLazyVma = () => {
      for (const vma of lazyVmas.values()) {
        if (target >= vma.start && target < vma.end) return vma;
      }
      if (sharedState) {
        for (const vma of sharedState.lazyVmas.values()) {
          if (target >= vma.start && target < vma.end) return vma;
        }
      }
      return null;
    };

    const vma = findLazyVma();
    if (vma) {
      lazyVmas.delete(vma.start);
      sharedState?.lazyVmas.delete(vma.start);
      releaseOverlapping(vma.start, vma.end, { localOnly: true });
      const rc = compileAndBind(vma.start, vma.end, {
        sealed: Boolean(vma.sealed),
        vmaName: vma.vmaName ?? null,
      });
      if (rc === 0) {
        const r = regions.get(vma.start);
        const hit = r?.bindings.find((b) => b.addr === target);
        if (hit) return BigInt(hit.slot);
      }
      return target;
    }

    // O(1) L1 Exec-TLB refill for overflow static slots >= fastCutoff
    if (isRegisteredStaticOverflow(target)) {
      if (lookupTable) lookupTable.set(target, target);
      tlbRefills++;
      staticTlbRefills++;
      return target;
    }

    return target;
  }

  function execEntry(addr) {
    const target = BigInt(addr);
    if (lookupTable) {
      const slot = lookupTable.get(target);
      if (slot !== 0n) return Number(slot);
    }
    const hit = bindingByAddr.get(target);
    if (hit) return hit.binding.slot;
    for (const r of collectOverlappingRegions(target, target + 1n)) {
      for (const b of r.bindings) {
        if (target >= b.addr && target < b.endAddr) return b.slot;
      }
    }
    return 0;
  }

  function resolveFunction(fnPtr) {
    syncWorker();
    const fnBig = BigInt.asUintN(memoryIs64 ? 64 : 32, BigInt(fnPtr));
    if (fnBig === 0n) return null;
    const cutoff = lookupTable ? lookupTable.getFastCutoff() : minAddr;
    const tableLen = BigInt(table.length);
    if (fnBig < cutoff) {
      return fnBig < tableLen ? table.get(tableIndex(Number(fnBig))) : null;
    }
    let slot = execEntry(fnBig);
    if (slot === 0) {
      const resolved = resolveMiss(fnBig);
      if (resolved !== fnBig || isRegisteredStaticOverflow(fnBig)) {
        slot = Number(resolved);
      }
    }
    if (slot <= 0 || BigInt(slot) >= tableLen) return null;
    return table.get(tableIndex(slot));
  }

  function setMdwe(enabled = true) {
    mdweEnabled = Boolean(enabled);
    if (sabHeaderI32) {
      if (mdweEnabled) {
        Atomics.or(sabHeaderI32, 2, 1);
      } else {
        Atomics.and(sabHeaderI32, 2, ~1);
      }
    }
  }

  function resetAll() {
    for (const region of Array.from(regions.values())) {
      releaseOverlapping(region.start, region.end);
    }
    lazyVmas.clear();
    if (sharedState) sharedState.lazyVmas.clear();
  }

  function cloneForForkChild(childOptions = {}) {
    syncWorker();
    const inheritedRegions = [];
    for (const r of regions.values()) {
      inheritedRegions.push({
        start: r.start,
        end: r.end,
        compiledModule: r.compiledModule,
        entries: r.bindings.map(({ exportName, offset }) => ({ exportName, offset })),
      });
    }
    const inheritedLazyVmas = Array.from(lazyVmas.values()).map((v) => ({
      start: v.start,
      end: v.end,
    }));

    return createPosixExecArena({
      memory: childOptions.memory ?? memory,
      table: childOptions.table ?? table,
      shadowTable: childOptions.shadowTable ?? shadowTable,
      getShadowTable: childOptions.getShadowTable ?? getShadowTable,
      baseSlot: childOptions.baseSlot ?? baseSlot,
      maxSlots: childOptions.maxSlots ?? maxSlots,
      codeCache: childOptions.codeCache ?? codeCache,
      lookupTable: childOptions.lookupTable ?? null,
      sharedRegistry: childOptions.sharedRegistry ?? null,
      sharedState: childOptions.sharedState ?? null,
      sharedSab: childOptions.sharedSab ?? null,
      importTable: childOptions.importTable ?? importTable,
      rewriteJitModules: childOptions.rewriteJitModules ?? rewriteJitModules,
      missHandlerSlot: childOptions.missHandlerSlot ?? missHandlerSlot,
      allowWxe: childOptions.allowWxe ?? allowWxe,
      mdwe: childOptions.mdwe ?? mdweEnabled,
      autoShootdown: childOptions.autoShootdown ?? autoShootdown,
      minExecAddr: childOptions.minExecAddr ?? minAddr,
      memory64: childOptions.memory64 ?? memoryIs64,
      memoryMaxPages: childOptions.memoryMaxPages ?? effectiveMemoryMaxPages,
      abiKey: childOptions.abiKey ?? abiKey,
      initialRegions: inheritedRegions,
      initialLazyVmas: inheritedLazyVmas,
      initialStaticOverflowRanges: staticOverflowRanges,
      initialExecAliases: Array.from(execAliases.values()),
    });
  }

  if (Array.isArray(initialRegions)) {
    for (const r of initialRegions) {
      bindCompiledModule(r.start, r.end, r.compiledModule, r.entries);
    }
  }
  if (Array.isArray(initialLazyVmas)) {
    for (const v of initialLazyVmas) {
      lazyVmas.set(v.start, { start: v.start, end: v.end, sealed: false });
    }
  }

  function getEffectiveCutoffCap() {
    let cap = sharedState?.cutoffCap ?? null;
    if (sabHeaderU64) {
      const sabCap = Atomics.load(sabHeaderU64, 2);
      if (sabCap > 0n && (cap === null || sabCap < cap)) cap = sabCap;
    }
    return cap;
  }

  function registerStaticSlot(slot) {
    const s = BigInt(slot);
    if (!lookupTable) return false;
    if (s >= minAddr) {
      staticOverflowRanges.push({ start: s, end: s + 1n });
    }
    if (lookupTable.hasDynamicCutoff) {
      const curCutoff = lookupTable.getFastCutoff();
      const cap = getEffectiveCutoffCap();
      if (
        s + 1n > curCutoff &&
        (cap === null || cap === undefined || s + 1n <= cap) &&
        !hasOverlappingMapping(curCutoff, s + 1n)
      ) {
        lookupTable.setFastCutoff(s + 1n);
        return true;
      }
    }
    return lookupTable.registerStaticSlot(s);
  }

  function registerStaticRange(startSlot, count) {
    const start = BigInt(startSlot);
    const n = Number(count);
    if (!lookupTable || n <= 0) return 0;
    const end = start + BigInt(n);
    const effectiveStart = start > minAddr ? start : minAddr;
    if (end > effectiveStart) {
      staticOverflowRanges.push({ start: effectiveStart, end });
    }
    if (lookupTable.hasDynamicCutoff) {
      const curCutoff = lookupTable.getFastCutoff();
      const cap = getEffectiveCutoffCap();
      if (
        end > curCutoff &&
        (cap === null || cap === undefined || end <= cap) &&
        !hasOverlappingMapping(curCutoff, end)
      ) {
        lookupTable.setFastCutoff(end);
        return Number(end - effectiveStart);
      }
    }
    return lookupTable.registerStaticRange(start, n);
  }

  const arena = {
    mprotect,
    mmapExec,
    clearCache,
    icacheFlush: clearCache,
    sealRegion,
    setVmaName,
    pkeyAlloc,
    pkeyMprotect,
    procMaps,
    mremap,
    madvise,
    munmap,
    registerExecAlias,
    unregisterExecAlias,
    resolveMiss,
    syncWorker,
    membarrier,
    setMdwe,
    execEntry,
    resolveFunction,
    registerStaticSlot,
    registerStaticRange,
    cloneForForkChild,
    resetForExec: resetAll,
    resetForForkChild: resetAll,
    get localEpoch() {
      return localEpoch;
    },
    stats() {
      return {
        activeRegions: regions.size,
        activeEntries,
        lazyVmas: lazyVmas.size,
        freeSlots: freeSlots.length,
        generation,
        totalCompiles,
        totalInstances,
        cacheHits,
        totalReleases,
        totalMissResolutions,
        tlbRefills,
        staticTlbRefills,
        mdweEnabled: isMdweEnabled(),
        localEpoch,
        minExecAddr: minAddr,
      };
    },
  };

  if (sharedState) {
    sharedState.workers.add(arena);
  }

  return arena;
}
