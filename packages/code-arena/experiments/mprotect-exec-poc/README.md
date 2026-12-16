<!-- SPDX-License-Identifier: MIT -->

# Experimental PoC: POSIX `mmap` + `mprotect(PROT_READ | PROT_EXEC)` Data-to-Code Execution

> [!NOTE]
> The 4 core modules (`exec-lookup-table`, `call-indirect-rewriter`, `fragment-packer`, `posix-exec-arena`) have now been promoted into `@wasys-dev/code-arena/posix-exec` (`../../src/`), and the `.mjs` files in this folder are thin re-export shims. Fast-path cutoff is aligned with Linux `vm.mmap_min_addr` (`64 KiB` = `0x10000`) plus `registerStaticSlot` / `registerStaticRange` for overflow static slots `>= 65536`.

## Overview

This exploratory PoC demonstrates a POSIX-shaped "data block -> code block" primitive on top of WebAssembly's Harvard architecture (`@wasys-dev/code-arena` + `WebAssembly.Table`):

1. **`fragment-packer.mjs`**: Accepts either a complete `.wasm` module (`\0asm\x01\0\0\0`) or a lightweight `WFRG` fragment (`magic="WFRG"`, version, signature, code body) and wraps it into a valid shared memory64 `.wasm` module importing `env.memory` and exporting `entry`.
2. **`posix-exec-arena.mjs`**: Implements `mprotect(addr, len, prot)`, `munmap(addr, len)`, `execEntry(addr)`, `resetForExec()`, and `resetForForkChild()`:
   - Enforces **W^X** (`PROT_WRITE | PROT_EXEC` rejected with `-13` / `-EACCES`).
   - Transitions `RW -> RX`: compiles (with optional `PersistentCodeCache`), instantiates against `env.memory`, and binds `entry` into a shared `WebAssembly.Table` slot.
   - Transitions `RX -> RW`, `munmap`, `exec`, or `fork` child: clears the table slot and reclaims the slot immediately without leaking across generations.
3. **`wasm_exec_mem.h` & `demo.c`**: Minimal portable C API (`wasm_exec_entry(fn_type, buf)`) that maps to `wasm_exec_mem.exec_entry` on `__wasm__` and degrades to an identity cast on native x86-64/ARM64.

## Measured Results (`bench.mjs`, Node v25.9.0 / V8)

| Metric | Measured Value | Notes |
|---|---|---|
| `WFRG` fragment pack + cold compile (median, 50 runs) | **19.54 us** | Header parse + Wasm section encode + `WebAssembly.Module` |
| Raw `.wasm` cold compile (median, 50 runs) | **1.55 us** | Minimal 1-function memory64 module |
| `PersistentCodeCache` warm hit (median, 50 runs) | **1.70 us** | Hash lookup + cached `WebAssembly.Module` reuse |
| Direct Wasm `call_indirect` via `table_slot` (1M calls) | **3.60 ns/call** | Stays 100% inside Wasm/V8 without JS trampoline |
| JS host `wasm_code_arena.invoke()` (1M calls) | **21.76 ns/call** | JS-to-Wasm boundary + arena lookup overhead |
| `call_indirect` vs JS `invoke()` speedup | **6.05x** | Direct table-slot dispatch eliminates JS hop |
| 1,000-gen `RW -> RX -> RW` churn (cached) | **10.78 ms** total | `activeRegions=1`, `releases=1000` (zero slot leak) |

5. **Standard POSIX Zero-Macro Mode (`call-indirect-rewriter.mjs` + `exec-lookup-table.mjs` + `demo-standard-posix.c`)**:
   - Rewrites `call_indirect` / `return_call_indirect` (`table 0`) using a **single-buffer zero-allocation** `Code` section rewriter (contiguous unchanged function runs copied in bulk with `indexOf(0x11/0x13)` pre-filter; AOT-marked `wasys.exec_mem_instrumented` binaries skip in `~0.10 ms`).
   - Supports **Multi-Memory (`memory 1`, `env.__wasys_exec_lookup_mem`, fixed `offset = 0`)** isolation via `createPrivateLookupMemory(capacity)` — zero footprint in user `memory 0`, tamper-proof against guest memory corruption, and byte-identical `WebAssembly.Module` sharing across Workers with per-Worker private `memory 1` tables.
   - Independently detects `isMemory64` vs `isTable64` (cleanly supporting `memory64 + table32` hybrids) and decodes Wasm EH/GC/Multi-Memory opcodes (`try_table` `0x1f`, `throw_ref` `0x0a`, `call_ref`/`return_call_ref` `0x14`/`0x15`, `align | 0x40` `memarg`).
   - Constant-threshold fast path (`p < 0x01000000`) keeps static function pointers at native `call_indirect` speed; linear-memory addresses (`>= 16 MiB`) resolve in pure Wasm via 64-bit Fibonacci multiplicative hashing, `memarg.offset` base folding, peeled Probe #0 outside the loop, and Knuth Algorithm R backward-shift deletion (zero tombstones).
   - Full OS-grade multi-Worker & POSIX lifecycle in `posix-exec-arena.mjs`:
     - Cross-Worker invalidation shootdown (`createSharedExecProcessState`, `execEpoch`, `syncWorker()`, `membarrier()`).
     - Per-binding partial-range `mprotect(RW)` / `munmap` / `madvise` invalidation inside `WFRG` v2 multi-entry bundles.
     - `clearCache(addr, len)` (`__builtin___clear_cache` support for dual-mapped `memfd` RW+RX overwrites).
     - `MAP_FIXED_NOREPLACE` (`-17` `-EEXIST`), `setMdwe(true)` (`prctl(PR_SET_MDWE)`, `-13` `-EACCES`), and `cloneForForkChild()` (inherits parent's compiled `WebAssembly.Module` bindings with `0` recompiles while isolating child mutations).
     - **v4 Hardening**: synchronous `autoShootdown` on `mprotect(RW)` / `munmap` / `mremap` / `madvise` / `clearCache` (matching real Linux TLB shootdown without explicit `membarrier()`), `minExecAddr >= fastCutoff` guard against low-address static-slot collisions, bounded L1 Exec-TLB eviction (`maxLoadFactor`) with O(1) `resolveMiss` refill (`tlbRefills`), `prepareTableForExec` (auto-export & unlock fixed-max internal `table 0` on unmodified upstream `.wasm`), WasmGC (`0xfb`) opcode decoding, `definedMemoryCount > 0` multi-memory guard, `pkeyAlloc`/`pkeyMprotect`, `sealRegion` (`F_SEAL_WRITE`), `procMaps()`, and optional `importStackPointer` in `WFRG`.
   - Produces a binary-searchable `deltaMap` (`remapCodeOffset`) to map post-rewrite code offsets back to original pre-rewrite offsets.

## Measured Results (`bench-jit-scale.mjs`, Node v25.9.0 / V8)

| Metric | Measured Value | Notes |
|---|---|---|
| 9.78 MiB Wasm (39,001 funcs) cold rewrite (single-buffer) | **34.70 ms** | **2.72x faster** than v2 (`94.30 ms`), zero per-function chunk allocations |
| 9.78 MiB AOT-marked (`wasys.exec_mem_instrumented`) skip | **0.104 ms** | Instant skip when preprocessed at build time |
| Static `call_indirect` fast-path (`p < 16 MiB`, 5M calls) | **2.83 ns/call** | Inlined by TurboFan; faster than plain `call_indirect` (`6.44 ns`) |
| Standard POSIX `((fn_t)buf)(x)` on `memory 0` (5M calls) | **3.70 ns/call** | Folded base + peeled Probe #0 (**13.12x faster** than 48.51 ns JS `invoke()`) |
| Standard POSIX `((fn_t)buf)(x)` on `memory 1` (Multi-Memory) | **8.63 ns/call** | Full W^X isolated per-Worker `memory 1` (**5.62x faster** than JS `invoke()`) |
| 1,024 functions: `1024 x WFRG v1` vs `4 x WFRG v2 (256-entry)` | **86.23 ms -> 16.93 ms** | **5.09x faster** compile, **256x fewer** `WebAssembly.Instance` objects |
| 16,384 active JIT functions (64K lookup table, load=0.25) | **2.19 ns/call** | Fibonacci hash keeps **`maxProbeDist = 1`** in 1 MiB table |
| 10,000-cycle stride churn (Knuth Algorithm R + Fibonacci) | **6.60 ms** | Zero tombstones, **`maxProbeDist = 1`** (down from 1216) |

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

- **General `dylink-process.ts` (`dlopen`)**: Designed for ELF/Wasm shared libraries with `dylink0` metadata, GOT/TLS/data relocations, symbol interposition, and multi-Worker snapshot replay (`DylinkWorkerSnapshot`). Bypassing `dylink` for arbitrary `.so` modules would break GOT/TLS coherence and Worker graph replay invariants.
- **Relocation-free pure-code `memfd` / `mprotect(PROT_EXEC)` -> `code-arena`**: Suitable when dynamically generated code has **no** `dylink0` GOT/TLS relocations and **no** cross-library symbol resolution (e.g., JIT tracelets, regex/SQL/BPF compilers, `wafex` blocks).

### Engineering Verdict

- **Do NOT force into general `dylink` `dlopen`**: Keep `dylink-process.ts` unmodified for full `.so` correctness and Worker replay safety.
- **Keep as an opt-in user-space/JIT primitive**: Publishing directly into a `WebAssembly.Table` slot for `call_indirect` gives a **6.05x** call speedup (`3.60 ns` vs `21.76 ns`) and deterministic W^X slot reclamation (`10.78 ms` per 1,000 generations), making it a strong candidate for an opt-in `RTLD_LOCAL` pure-code `memfd` or `wasm_exec_mem` extension in the future.
