// SPDX-License-Identifier: MIT
import { rewriteCallIndirect } from "./call-indirect-rewriter.mjs";
import { packExecutablePayload } from "./fragment-packer.mjs";

export const PROT_NONE = 0x0;
export const PROT_READ = 0x1;
export const PROT_WRITE = 0x2;
export const PROT_EXEC = 0x4;

export const MAP_FIXED = 0x10;
export const MADV_DONTNEED = 4;
export const MADV_FREE = 8;

const EACCES = -13;
const EINVAL = -22;
const ENOMEM = -12;

export function createPosixExecArena({
  memory,
  table,
  baseSlot = 0,
  maxSlots = 1024,
  codeCache = null,
  lookupTable = null,
  sharedRegistry = null,
  importTable = false,
  rewriteJitModules = false,
  missHandlerSlot = 0,
  allowWxe = false,
  abiKey = "posix-exec-poc-v1",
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

  const freeSlots = [];
  for (let s = baseSlot + maxSlots; s >= baseSlot + 1; s--) {
    freeSlots.push(s);
  }

  // Active regions in this Worker: start -> { start, end, slot, bindings, compiledModule, generation }
  const regions = new Map();
  // Lazy PROT_EXEC VMAs (from mmap(PROT_EXEC) / memfd dual-mapping): start -> { start, end }
  const lazyVmas = new Map();

  let generation = 0;
  let totalCompiles = 0;
  let totalInstances = 0;
  let cacheHits = 0;
  let totalReleases = 0;
  let totalMissResolutions = 0;
  let activeEntries = 0;

  function allocSlot() {
    return freeSlots.length > 0 ? freeSlots.pop() : 0;
  }

  function releaseRegion(region) {
    for (const b of region.bindings) {
      table.set(tableIndex(b.slot), null);
      freeSlots.push(b.slot);
      if (lookupTable) lookupTable.delete(b.addr);
      if (sharedRegistry) sharedRegistry.delete(b.addr);
      activeEntries--;
    }
    regions.delete(region.start);
    totalReleases++;
  }

  function releaseOverlapping(start, end) {
    for (const region of Array.from(regions.values())) {
      if (region.start < end && start < region.end) {
        releaseRegion(region);
      }
    }
  }

  function removeOverlappingLazy(start, end) {
    for (const vma of Array.from(lazyVmas.values())) {
      if (vma.start < end && start < vma.end) {
        lazyVmas.delete(vma.start);
      }
    }
  }

  function buildImports() {
    return importTable
      ? { env: { memory, __indirect_function_table: table } }
      : { env: { memory } };
  }

  function bindCompiledModule(start, end, compiledModule, entries) {
    if (freeSlots.length < entries.length) {
      return ENOMEM;
    }
    const allocatedSlots = [];
    const registeredAddrs = [];
    try {
      const instance = new WebAssembly.Instance(compiledModule, buildImports());
      totalInstances++;

      const bindings = [];
      for (const spec of entries) {
        const fn = instance.exports[spec.exportName];
        if (typeof fn !== "function") {
          throw new Error(`missing export ${spec.exportName}`);
        }
        const slot = allocSlot();
        allocatedSlots.push(slot);
        table.set(tableIndex(slot), fn);
        const entryAddr = start + BigInt(spec.offset);
        if (lookupTable) {
          lookupTable.set(entryAddr, slot);
          registeredAddrs.push(entryAddr);
        }
        const binding = { addr: entryAddr, slot, exportName: spec.exportName, offset: spec.offset };
        bindings.push(binding);
        if (sharedRegistry) {
          sharedRegistry.set(entryAddr, {
            regionStart: start,
            regionEnd: end,
            compiledModule,
            entries,
          });
        }
      }

      activeEntries += bindings.length;
      regions.set(start, {
        start,
        end,
        slot: bindings[0].slot,
        bindings,
        compiledModule,
        generation: ++generation,
      });
      return 0;
    } catch {
      for (const s of allocatedSlots) {
        table.set(tableIndex(s), null);
        freeSlots.push(s);
      }
      if (lookupTable) {
        for (const a of registeredAddrs) lookupTable.delete(a);
      }
      return EINVAL;
    }
  }

  function compileAndBind(start, end) {
    const size = Number(end - start);
    const raw = new Uint8Array(memory.buffer, Number(start), size);
    try {
      let { wasmBytes, entries } = packExecutablePayload(raw, {
        importMemory: true,
        importTable,
        memory64: true,
      });

      if (rewriteJitModules && lookupTable) {
        wasmBytes = rewriteCallIndirect(wasmBytes, {
          lookupTableBase: lookupTable.baseOffset,
          lookupTableCapacity: lookupTable.capacity,
          fastCutoff: lookupTable.fastCutoff,
          missHandlerSlot,
          addressType: "i64",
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

      return bindCompiledModule(start, end, compiledModule, entries);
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

    if ((flags & (PROT_WRITE | PROT_EXEC)) === (PROT_WRITE | PROT_EXEC) && !allowWxe) {
      return EACCES;
    }

    if ((flags & PROT_EXEC) === 0) {
      releaseOverlapping(start, end);
      removeOverlappingLazy(start, end);
      return 0;
    }

    if (end > BigInt(memory.buffer.byteLength)) {
      return EINVAL;
    }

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

    if ((p & (PROT_WRITE | PROT_EXEC)) === (PROT_WRITE | PROT_EXEC) && !allowWxe) {
      return EACCES;
    }
    if ((flags & MAP_FIXED) !== 0) {
      releaseOverlapping(start, end);
      removeOverlappingLazy(start, end);
    }
    if ((p & PROT_EXEC) !== 0) {
      lazyVmas.set(start, { start, end });
    }
    return 0;
  }

  function mremap(oldAddr, oldLen, newAddr, newLen) {
    const oldStart = BigInt(oldAddr);
    const oldSize = BigInt(oldLen);
    const newStart = BigInt(newAddr);
    const newSize = BigInt(newLen);
    if (oldSize === 0n || newSize === 0n || oldStart < 0n || newStart < 0n) return EINVAL;

    const newEnd = newStart + newSize;
    if (newEnd > BigInt(memory.buffer.byteLength)) return EINVAL;

    // Relocate active region in-place without recompiling!
    const region = regions.get(oldStart);
    if (region) {
      regions.delete(oldStart);
      if (newStart !== oldStart) {
        releaseOverlapping(newStart, newEnd);
      }
      const delta = newStart - oldStart;
      for (const b of region.bindings) {
        if (lookupTable) lookupTable.delete(b.addr);
        if (sharedRegistry) sharedRegistry.delete(b.addr);
        b.addr += delta;
        if (lookupTable) lookupTable.set(b.addr, b.slot);
        if (sharedRegistry) {
          sharedRegistry.set(b.addr, {
            regionStart: newStart,
            regionEnd: newEnd,
            compiledModule: region.compiledModule,
            entries: region.bindings.map(({ exportName, offset }) => ({ exportName, offset })),
          });
        }
      }
      region.start = newStart;
      region.end = newEnd;
      regions.set(newStart, region);
      return 0;
    }

    const vma = lazyVmas.get(oldStart);
    if (vma) {
      lazyVmas.delete(oldStart);
      lazyVmas.set(newStart, { start: newStart, end: newEnd });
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
    return 0;
  }

  /**
   * Slow-path miss handler invoked when a call_indirect misses the Worker's L1 table:
   *  1. If another Worker already compiled this address (`sharedRegistry`), instantiate
   *     its compiled WebAssembly.Module locally into THIS Worker's table + lookupTable.
   *  2. Else if `addr` falls within a lazy `mmap(PROT_EXEC)` VMA, compile & bind now.
   *  3. Else return `addr` unchanged so `call_indirect` traps cleanly (NX).
   */
  function resolveMiss(addr) {
    const target = BigInt(addr);
    totalMissResolutions++;

    if (sharedRegistry) {
      const shared = sharedRegistry.get(target);
      if (shared && !regions.has(shared.regionStart)) {
        const rc = bindCompiledModule(
          shared.regionStart,
          shared.regionEnd,
          shared.compiledModule,
          shared.entries,
        );
        if (rc === 0) {
          const r = regions.get(shared.regionStart);
          const hit = r?.bindings.find((b) => b.addr === target);
          if (hit) return BigInt(hit.slot);
        }
      }
    }

    for (const vma of lazyVmas.values()) {
      if (target >= vma.start && target < vma.end) {
        lazyVmas.delete(vma.start);
        const rc = compileAndBind(vma.start, vma.end);
        if (rc === 0) {
          const r = regions.get(vma.start);
          const hit = r?.bindings.find((b) => b.addr === target);
          if (hit) return BigInt(hit.slot);
        }
        return target;
      }
    }

    return target;
  }

  function execEntry(addr) {
    const target = BigInt(addr);
    if (lookupTable) {
      const slot = lookupTable.get(target);
      if (slot !== 0n) return Number(slot);
    }
    const exact = regions.get(target);
    if (exact) return exact.slot;
    for (const r of regions.values()) {
      for (const b of r.bindings) {
        if (b.addr === target) return b.slot;
      }
      if (target >= r.start && target < r.end) return r.slot;
    }
    return 0;
  }

  function resetAll() {
    for (const region of Array.from(regions.values())) {
      releaseRegion(region);
    }
    lazyVmas.clear();
  }

  return {
    mprotect,
    mmapExec,
    mremap,
    madvise,
    munmap,
    resolveMiss,
    execEntry,
    resetForExec: resetAll,
    resetForForkChild: resetAll,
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
      };
    },
  };
}
