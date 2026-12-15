<!-- SPDX-License-Identifier: MIT -->

# Experimental PoC: POSIX `mmap` + `mprotect(PROT_READ | PROT_EXEC)` Data-to-Code Execution

## Overview

This exploratory PoC demonstrates a POSIX-shaped "data block -> code block" primitive on top of WebAssembly's Harvard architecture (`@wasys-dev/code-arena` + `WebAssembly.Table`):

1. **`fragment-packer.mjs`**: Accepts either a complete `.wasm` module (`\0asm\x01\0\0\0`) or a lightweight `WFRG` fragment (`magic="WFRG"`, version, signature, code body) and wraps it into a valid shared memory64 `.wasm` module importing `env.memory` and exporting `entry`.
2. **`posix-exec-arena.mjs`**: Implements `mprotect(addr, len, prot)`, `munmap(addr, len)`, `execEntry(addr)`, `resetForExec()`, and `resetForForkChild()`:
   - Enforces **W^X** (`PROT_WRITE | PROT_EXEC` rejected with `-13` / `-EACCES`).
   - Transitions `RW -> RX`: compiles (with optional `PersistentCodeCache`), instantiates against `env.memory`, and binds `entry` into a shared `WebAssembly.Table` slot.
   - Transitions `RX -> RW`, `munmap`, `exec`, or `fork` child: clears the table slot and reclaims the slot immediately without leaking across generations.
3. **`wasm_exec_mem.h` & `demo.c`**: Minimal portable C API (`wasm_exec_entry(fn_type, buf)`) that maps to `wasm_exec_mem_v1.exec_entry` on `__wasm__` and degrades to an identity cast on native x86-64/ARM64.

## Measured Results (`bench.mjs`, Node v25.9.0 / V8)

| Metric | Measured Value | Notes |
|---|---|---|
| `WFRG` fragment pack + cold compile (median, 50 runs) | **19.54 us** | Header parse + Wasm section encode + `WebAssembly.Module` |
| Raw `.wasm` cold compile (median, 50 runs) | **1.55 us** | Minimal 1-function memory64 module |
| `PersistentCodeCache` warm hit (median, 50 runs) | **1.70 us** | Hash lookup + cached `WebAssembly.Module` reuse |
| Direct Wasm `call_indirect` via `table_slot` (1M calls) | **3.60 ns/call** | Stays 100% inside Wasm/V8 without JS trampoline |
| JS host `wasm_code_arena_v1.invoke()` (1M calls) | **21.76 ns/call** | JS-to-Wasm boundary + arena lookup overhead |
| `call_indirect` vs JS `invoke()` speedup | **6.05x** | Direct table-slot dispatch eliminates JS hop |
| 1,000-gen `RW -> RX -> RW` churn (cached) | **10.78 ms** total | `activeRegions=1`, `releases=1000` (zero slot leak) |

## Real Linux-on-Wasm64 VM Integration (`worker-provider.mjs`)

Wired cleanly via `@wasys-dev/kernel`'s opt-in `workerImportProviders` (`onSyscall` hook on `WorkerImportInstance`, zero overhead when unused):

- Guest compiles with `-Wl,--export-table -Wl,--growable-table` and passes `--worker` provider `worker-provider.mjs`.
- `SYS_mprotect (226)` -> `posix-exec-arena.mprotect()` (grows `table64` past guest slots via `baseSlot`, compiles `WFRG`/`.wasm` against shared `memory`, binds table slot).
- `wasm_exec_entry(fn_type, buf)` -> returns `BigInt(slot)`, executed in guest C via native `call_indirect`.
- **Live VM E2E Result** (`demo_vm.c` running as `/init` inside `bootMachine`):
  - `gen1(10)=37`, `gen2(10)=51` (RW -> RX -> RW patch -> RX -> munmap)
  - First cold `mprotect(PROT_READ|PROT_EXEC)` + `wasm_exec_entry`: **490.00 us** (end-to-end syscall + fragment pack + V8 compile + table bind)
  - Real-VM `call_indirect` over 1M iterations: **3.97 ns/call** (`::vm-test::pass`)

## Stage 4.2 Evaluation: `dylink` `memfd` / `dlopen` -> `code-arena` Fast Path

### Architectural Comparison

- **General `dylink_process.ts` (`dlopen`)**: Designed for ELF/Wasm shared libraries with `dylink0` metadata, GOT/TLS/data relocations, symbol interposition, and multi-Worker snapshot replay (`DylinkWorkerSnapshot`). Bypassing `dylink` for arbitrary `.so` modules would break GOT/TLS coherence and Worker graph replay invariants.
- **Relocation-free pure-code `memfd` / `mprotect(PROT_EXEC)` -> `code-arena`**: Suitable when dynamically generated code has **no** `dylink0` GOT/TLS relocations and **no** cross-library symbol resolution (e.g., JIT tracelets, regex/SQL/BPF compilers, `wafex` blocks).

### Engineering Verdict

- **Do NOT force into general `dylink` `dlopen`**: Keep `dylink_process.ts` unmodified for full `.so` correctness and Worker replay safety.
- **Keep as an opt-in user-space/JIT primitive**: Publishing directly into a `WebAssembly.Table` slot for `call_indirect` gives a **6.05x** call speedup (`3.60 ns` vs `21.76 ns`) and deterministic W^X slot reclamation (`10.78 ms` per 1,000 generations), making it a strong candidate for an opt-in `RTLD_LOCAL` pure-code `memfd` or `wasm_exec_mem_v1` extension in the future.
