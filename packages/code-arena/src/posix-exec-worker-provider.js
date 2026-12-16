// SPDX-License-Identifier: MIT
import {
  DEFAULT_FAST_CUTOFF,
  createExecLookupTable,
  createPrivateLookupMemory,
} from "./exec-lookup-table.js";
import {
  AUTO_EXPORTED_TABLE_NAME,
  LOOKUP_MEMORY_IMPORT_NAME,
  createMissTrampoline,
  rewriteCallIndirect,
} from "./call-indirect-rewriter.js";
import {
  EACCES,
  PROT_EXEC,
  PROT_READ,
  PROT_WRITE,
  createBoundedModuleCache,
  createPosixExecArena,
  createSharedExecSabState,
} from "./posix-exec-arena.js";

export const POSIX_EXEC_IMPORT_NAMESPACE = "wasm_exec_mem";
export const workerImportFunctions = [];

const SYS_PRCTL = 167;
const SYS_MUNMAP = 215;
const SYS_MREMAP = 216;
const SYS_MMAP = 222;
const SYS_MPROTECT = 226;
const SYS_MADVISE = 233;
const SYS_MEMBARRIER = 283;
const SYS_PKEY_MPROTECT = 288;
const SYS_PKEY_ALLOC = 289;

export const POSIX_EXEC_SYSCALL_NUMBERS = Object.freeze([
  SYS_PRCTL,
  SYS_MUNMAP,
  SYS_MREMAP,
  SYS_MMAP,
  SYS_MPROTECT,
  SYS_MADVISE,
  SYS_MEMBARRIER,
  SYS_PKEY_MPROTECT,
  SYS_PKEY_ALLOC,
]);

const PR_SET_MDWE = 65n;
const PR_GET_MDWE = 66n;
const PR_SET_VMA = 0x53564d41n;
const PR_SET_VMA_ANON_NAME = 0n;

function readCString(memory, ptr, maxLen = 256) {
  const addr = Number(ptr);
  if (!Number.isSafeInteger(addr) || addr <= 0) return null;
  const u8 = new Uint8Array(memory.buffer);
  if (addr >= u8.byteLength) return null;
  const limit = Math.min(u8.byteLength, addr + maxLen);
  let end = addr;
  while (end < limit && u8[end] !== 0) end++;
  return new TextDecoder().decode(u8.subarray(addr, end));
}

export function createPosixExecWorkerProvider(options = {}) {
  const maxSlots = typeof options?.maxSlots === "number" ? options.maxSlots : 1024;
  const lookupTableCapacity =
    typeof options?.lookupTableCapacity === "number" ? options.lookupTableCapacity : 8192;
  const maxLoadFactor = typeof options?.maxLoadFactor === "number" ? options.maxLoadFactor : 0.7;
  const cacheMaxEntries = typeof options?.cacheMaxEntries === "number" ? options.cacheMaxEntries : 256;
  const allowWxe = Boolean(options?.allowWxe);
  const inlineFastCheck = Boolean(options?.inlineFastCheck);
  const splitSlowPath = options?.splitSlowPath !== false;
  const useMissHandler = options?.useMissHandler !== false;

  const codeCache = createBoundedModuleCache({ maxEntries: cacheMaxEntries });

  return {
    transformModule(bytes, { dynamic = false, address = "i64" } = {}) {
      const res = rewriteCallIndirect(bytes, {
        lookupMemoryMode: "multi-memory",
        lookupMemoryImportModule: POSIX_EXEC_IMPORT_NAMESPACE,
        lookupTableCapacity,
        dynamicFastCutoff: true,
        prepareTableForExec: true,
        targetTables: dynamic ? [0, 1] : [0],
        missHandlerSlot: useMissHandler ? "auto" : 0,
        splitSlowPath,
        inlineFastCheck,
        addressType: address,
      });
      const execSab = createSharedExecSabState().buffer;
      return {
        wasmBytes: res.wasmBytes,
        execSab,
        meta: {
          missHandlerSlot: res.missHandlerSlot,
          exportedTableName: res.exportedTableName,
          table0InitialSize: res.table0InitialSize,
          isTable64: res.isTable64,
        },
      };
    },

    createInstance({ memory, address, getMainInstance, getTailTable, transformMeta, sharedExecSab }) {
      const lookupMem = createPrivateLookupMemory(lookupTableCapacity);
      const lookupTable = createExecLookupTable({
        memory: lookupMem,
        capacity: lookupTableCapacity,
        dynamicCutoff: true,
        maxLoadFactor,
      });

      let arena = null;
      let initialized = false;

      const ensureArena = (explicitMain = null) => {
        if (arena) return arena;
        if (initialized) return null;
        const main = explicitMain ?? getMainInstance?.();
        if (!main || !main.exports) return null;
        initialized = true;

        const exportedName = transformMeta?.exportedTableName;
        const table =
          main.exports.__indirect_function_table ??
          (exportedName ? main.exports[exportedName] : null) ??
          main.exports[AUTO_EXPORTED_TABLE_NAME];
        if (!(table instanceof WebAssembly.Table)) {
          return null;
        }

        const tailTable = typeof getTailTable === "function" ? getTailTable() : null;
        const tableIs64 = typeof table.length === "bigint";
        const missSlot = transformMeta?.missHandlerSlot ?? 0;
        const curLen = Number(table.length);
        const baseSlot = Math.max(curLen, missSlot);
        const neededLen = baseSlot + maxSlots + 1;
        if (curLen < neededLen) {
          const delta = neededLen - curLen;
          table.grow(tableIs64 ? BigInt(delta) : delta);
          if (tailTable instanceof WebAssembly.Table && Number(tailTable.length) < neededLen) {
            const tailDelta = neededLen - Number(tailTable.length);
            const tailIs64 = typeof tailTable.length === "bigint";
            tailTable.grow(tailIs64 ? BigInt(tailDelta) : tailDelta);
          }
        }

        arena = createPosixExecArena({
          memory,
          table,
          shadowTable: tailTable instanceof WebAssembly.Table ? tailTable : null,
          getShadowTable: typeof getTailTable === "function" ? getTailTable : null,
          baseSlot,
          maxSlots,
          codeCache,
          lookupTable,
          sharedSab: sharedExecSab ?? null,
          missHandlerSlot: missSlot,
          allowWxe,
          memory64: address === "i64",
        });

        if (missSlot > 0) {
          const missTramp = createMissTrampoline((addr) => arena.resolveMiss(addr), {
            addressType: tableIs64 ? "i64" : "i32",
          });
          table.set(tableIs64 ? BigInt(missSlot) : missSlot, missTramp);
          if (tailTable instanceof WebAssembly.Table) {
            const tailIs64 = typeof tailTable.length === "bigint";
            tailTable.set(tailIs64 ? BigInt(missSlot) : missSlot, missTramp);
          }
        }

        const initialSize = transformMeta?.table0InitialSize ?? 0;
        if (initialSize > DEFAULT_FAST_CUTOFF) {
          arena.registerStaticRange(DEFAULT_FAST_CUTOFF, initialSize - DEFAULT_FAST_CUTOFF);
        }
        return arena;
      };

      return {
        syscallNumbers: POSIX_EXEC_SYSCALL_NUMBERS,
        imports: {
          [POSIX_EXEC_IMPORT_NAMESPACE]: {
            [LOOKUP_MEMORY_IMPORT_NAME]: lookupMem,
          },
        },
        onInstantiated(mainInstance) {
          ensureArena(mainInstance);
        },
        resolveTableFunction(fnPtr) {
          const a = ensureArena();
          return a ? a.resolveFunction(fnPtr) : null;
        },
        beforeSyscall(nr, a0, a1, a2, a3, a4, a5) {
          if (nr === SYS_MMAP && (Number(a2) & PROT_EXEC) !== 0) {
            const prot = Number(a2);
            const a = ensureArena();
            if (a && a.stats().mdweEnabled) {
              return { returnValue: BigInt(EACCES) };
            }
            if (!allowWxe && (prot & (PROT_WRITE | PROT_EXEC)) === (PROT_WRITE | PROT_EXEC)) {
              return { returnValue: BigInt(EACCES) };
            }
            const dataProt = (prot & ~PROT_EXEC) || PROT_READ;
            return { args: [a0, a1, BigInt(dataProt), a3, a4, a5] };
          }
          return undefined;
        },
        onSyscall(nr, a0, a1, a2, result, a3 = 0n, a4 = 0n) {
          switch (nr) {
            case SYS_MPROTECT: {
              const a = ensureArena();
              if (!a) return undefined;
              return BigInt(a.mprotect(a0, a1, Number(a2)));
            }
            case SYS_MUNMAP: {
              if (result === 0n && arena) {
                arena.munmap(a0, a1);
              }
              return undefined;
            }
            case SYS_MREMAP: {
              if (result >= 0n && arena) {
                arena.mremap(a0, a1, result, a2, Number(a3));
              }
              return undefined;
            }
            case SYS_MMAP: {
              if (result >= 0n && (Number(a2) & PROT_EXEC) !== 0) {
                const a = ensureArena();
                if (a) {
                  const rc = a.mmapExec(result, a1, Number(a2), Number(a3));
                  if (rc < 0) return BigInt(rc);
                }
              }
              return undefined;
            }
            case SYS_MADVISE: {
              if (arena) {
                arena.madvise(a0, a1, Number(a2));
              }
              return undefined;
            }
            case SYS_PRCTL: {
              if (a0 === PR_SET_MDWE) {
                const a = ensureArena();
                if (a) {
                  a.setMdwe((Number(a1) & 1) !== 0);
                  return 0n;
                }
              } else if (a0 === PR_GET_MDWE) {
                const a = ensureArena();
                if (a) return a.stats().mdweEnabled ? 1n : 0n;
              } else if (a0 === PR_SET_VMA && a1 === PR_SET_VMA_ANON_NAME && arena) {
                const name = a4 === 0n ? null : readCString(memory, a4);
                arena.setVmaName(a2, a3, name);
                return 0n;
              }
              return undefined;
            }
            case SYS_MEMBARRIER: {
              if (arena) arena.membarrier();
              return undefined;
            }
            case SYS_PKEY_MPROTECT: {
              const a = ensureArena();
              if (!a) return undefined;
              return BigInt(a.pkeyMprotect(a0, a1, Number(a2), Number(a3)));
            }
            case SYS_PKEY_ALLOC: {
              const a = ensureArena();
              if (!a) return undefined;
              return BigInt(a.pkeyAlloc());
            }
            default:
              return undefined;
          }
        },
        retire() {
          if (arena) {
            arena.resetForExec();
            arena = null;
          }
        },
      };
    },
  };
}

export const createWorkerImportProvider = createPosixExecWorkerProvider;
