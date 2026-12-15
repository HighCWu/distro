// SPDX-License-Identifier: MIT
import { packExecutablePayload } from "./fragment-packer.mjs";

export const PROT_NONE = 0x0;
export const PROT_READ = 0x1;
export const PROT_WRITE = 0x2;
export const PROT_EXEC = 0x4;

const EACCES = -13;
const EINVAL = -22;
const ENOMEM = -12;

export function createPosixExecArena({
  memory,
  table,
  baseSlot = 0,
  maxSlots = 1024,
  codeCache = null,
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

  // Regions keyed by start bigint; each holds { start, end, slot, generation }
  const regions = new Map();
  let generation = 0;
  let totalCompiles = 0;
  let cacheHits = 0;
  let totalReleases = 0;

  function allocSlot() {
    return freeSlots.length > 0 ? freeSlots.pop() : 0;
  }

  function releaseRegion(region) {
    table.set(tableIndex(region.slot), null);
    freeSlots.push(region.slot);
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
      return 0;
    }

    if (end > BigInt(memory.buffer.byteLength)) {
      return EINVAL;
    }

    // Reclaim any prior executable mapping on this span before compiling new gen.
    releaseOverlapping(start, end);

    const slot = allocSlot();
    if (slot === 0) return ENOMEM;

    const raw = new Uint8Array(memory.buffer, Number(start), Number(size));
    let compiledModule;
    try {
      const { wasmBytes } = packExecutablePayload(raw, {
        importMemory: true,
        memory64: true,
      });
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
      const instance = new WebAssembly.Instance(compiledModule, { env: { memory } });
      const entry = instance.exports.entry;
      if (typeof entry !== "function") {
        freeSlots.push(slot);
        return EINVAL;
      }
      table.set(tableIndex(slot), entry);
      regions.set(start, { start, end, slot, generation: ++generation });
      return 0;
    } catch {
      freeSlots.push(slot);
      return EINVAL;
    }
  }

  function munmap(addr, len) {
    const start = BigInt(addr);
    const size = BigInt(len);
    if (size === 0n || start < 0n) return EINVAL;
    releaseOverlapping(start, start + size);
    return 0;
  }

  function execEntry(addr) {
    const target = BigInt(addr);
    const exact = regions.get(target);
    if (exact) return exact.slot;
    for (const r of regions.values()) {
      if (target >= r.start && target < r.end) return r.slot;
    }
    return 0;
  }

  function resetAll() {
    for (const region of Array.from(regions.values())) {
      releaseRegion(region);
    }
  }

  return {
    mprotect,
    munmap,
    execEntry,
    resetForExec: resetAll,
    resetForForkChild: resetAll,
    stats() {
      return {
        activeRegions: regions.size,
        freeSlots: freeSlots.length,
        generation,
        totalCompiles,
        cacheHits,
        totalReleases,
      };
    },
  };
}
