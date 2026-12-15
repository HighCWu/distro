// SPDX-License-Identifier: MIT
import { createPosixExecArena } from "./posix-exec-arena.mjs";

export const workerImportFunctions = [
  {
    module: "wasm_exec_mem_v1",
    name: "exec_entry",
    parameters: [0x7e], // i64 ptr
    results: [0x7e], // i64 table slot
  },
];

export function createWorkerImportProvider(options = {}) {
  const maxSlots = typeof options?.maxSlots === "number" ? options.maxSlots : 128;
  return {
    createInstance({ memory, address, getMainInstance }) {
      let arena = null;
      const ensureArena = () => {
        if (arena) return arena;
        const main = getMainInstance();
        const table = main?.exports?.__indirect_function_table;
        if (!(table instanceof WebAssembly.Table)) {
          throw new Error("main module must export growable __indirect_function_table");
        }
        const baseSlot = Number(table.length);
        table.grow(typeof table.length === "bigint" ? BigInt(maxSlots + 1) : maxSlots + 1);
        arena = createPosixExecArena({
          memory,
          table,
          baseSlot,
          maxSlots,
          allowWxe: Boolean(options?.allowWxe),
        });
        return arena;
      };

      return {
        imports: {
          wasm_exec_mem_v1: {
            exec_entry(addr) {
              return BigInt(ensureArena().execEntry(addr));
            },
          },
        },
        onSyscall(nr, arg0, arg1, arg2, _result) {
          if (nr === 226) {
            return BigInt(ensureArena().mprotect(arg0, arg1, Number(arg2)));
          }
          if (nr === 215 && arena) {
            arena.munmap(arg0, arg1);
          }
          return undefined;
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
