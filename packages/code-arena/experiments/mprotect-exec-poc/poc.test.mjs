// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packExecutablePayload, encodeWfrgBundle, WFRG_MAGIC } from "./fragment-packer.mjs";
import {
  createExecLookupTable,
  createPrivateLookupMemory,
  DEFAULT_FAST_CUTOFF,
} from "./exec-lookup-table.mjs";
import {
  rewriteCallIndirect,
  remapCodeOffset,
  createMissTrampoline,
  findCallIndirectSites,
  LOOKUP_MEMORY_IMPORT_NAME,
  AUTO_EXPORTED_TABLE_NAME,
} from "./call-indirect-rewriter.mjs";
import {
  createPosixExecArena,
  createSharedExecProcessState,
  createSharedExecSabState,
  createBoundedModuleCache,
  F_SEAL_WRITE,
  MADV_DONTNEED,
  MAP_FIXED,
  MAP_FIXED_NOREPLACE,
  MREMAP_DONTUNMAP,
  PROT_EXEC,
  PROT_READ,
  PROT_WRITE,
} from "./posix-exec-arena.mjs";
import { createWorkerImportProvider, workerImportFunctions } from "./worker-provider.mjs";

const POC_DIR = dirname(fileURLToPath(import.meta.url));

function writeWfrgMulAdd(mem, offset, mulConst, addConst) {
  const body = [0x00, 0x20, 0x00, 0x42, mulConst & 0x3f, 0x7e, 0x42, addConst & 0x3f, 0x7c, 0x0b];
  const u8 = new Uint8Array(mem.buffer);
  const view = new DataView(mem.buffer);
  view.setUint32(offset, WFRG_MAGIC, true);
  view.setUint16(offset + 4, 1, true);
  u8[offset + 6] = 1; // 1 param
  u8[offset + 7] = 1; // 1 result
  u8[offset + 8] = 0x7e; // i64
  u8[offset + 9] = 0x7e; // i64
  view.setUint32(offset + 10, body.length, true);
  u8.set(body, offset + 14);
  return 14 + body.length;
}

// Builds a real Wasm64 caller module with `call_indirect (i64) -> i64` on imported `env.table`
function buildWasmCallerModule() {
  const leb = (n) => [n];
  const name = (s) => [s.length, ...new TextEncoder().encode(s)];
  const sec = (id, b) => [id, b.length, ...b];
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // type 0: (i64)->i64, type 1: (i32, i64)->i64
  const types = sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7f, 0x7e, 1, 0x7e]);
  const imports = sec(2, [1, ...name("env"), ...name("table"), 0x01, 0x70, 0x00, 1]);
  const funcs = sec(3, [1, 1]);
  const exports = sec(7, [1, ...name("call_slot"), 0x00, 0]);
  // call_slot(slot: i32, arg: i64) -> i64: local.get 1, local.get 0, call_indirect type=0 table=0
  const body = [0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b];
  const code = sec(10, [1, ...leb(body.length), ...body]);
  return new WebAssembly.Module(new Uint8Array([...magic, ...types, ...imports, ...funcs, ...exports, ...code]));
}

test("fragment-packer wraps WFRG fragment into valid shared memory64 Wasm module", () => {
  const mem = new WebAssembly.Memory({ initial: 1n, maximum: 2n, shared: true, address: "i64" });
  const len = writeWfrgMulAdd(mem, 64, 3, 7);
  const raw = new Uint8Array(mem.buffer, 64, len);
  const packed = packExecutablePayload(raw);
  assert.equal(packed.kind, "fragment");
  const mod = new WebAssembly.Module(packed.wasmBytes);
  const inst = new WebAssembly.Instance(mod, { env: { memory: mem } });
  assert.equal(inst.exports.entry(10n), 37n);

  // Full .wasm passthrough
  const passthrough = packExecutablePayload(packed.wasmBytes);
  assert.equal(passthrough.kind, "wasm");
  assert.equal(passthrough.wasmBytes, packed.wasmBytes);
});

test("posix-exec-arena enforces W^X, supports RW->RX->RW->RX multi-gen, real call_indirect, and munmap/exec reset", () => {
  const mem = new WebAssembly.Memory({ initial: 1n, maximum: 2n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 64, maximum: 64, element: "anyfunc" });
  const arena = createPosixExecArena({ memory: mem, table, maxSlots: 32 });
  const caller = new WebAssembly.Instance(buildWasmCallerModule(), { env: { table } });

  const buf = 4096;
  const len1 = writeWfrgMulAdd(mem, buf, 3, 7);

  // W^X rejection
  assert.equal(arena.mprotect(buf, len1, PROT_WRITE | PROT_EXEC), -13);
  assert.equal(arena.execEntry(buf), 0);

  // Gen 1: RW -> RX -> Wasm call_indirect
  assert.equal(arena.mprotect(buf, len1, PROT_READ | PROT_EXEC), 0);
  const slot1 = arena.execEntry(buf);
  assert.ok(slot1 >= 1);
  assert.equal(caller.exports.call_slot(slot1, 10n), 37n);

  // Gen 2: RX -> RW (reclaims slot) -> patch -> RX -> Wasm call_indirect
  assert.equal(arena.mprotect(buf, 4096, PROT_READ | PROT_WRITE), 0);
  assert.equal(arena.execEntry(buf), 0);
  const len2 = writeWfrgMulAdd(mem, buf, 5, 1);
  assert.equal(arena.mprotect(buf, len2, PROT_READ | PROT_EXEC), 0);
  const slot2 = arena.execEntry(buf);
  assert.ok(slot2 >= 1);
  assert.equal(caller.exports.call_slot(slot2, 10n), 51n);

  // Churn 100 generations within 32-slot arena (no leak)
  for (let i = 0; i < 100; i++) {
    assert.equal(arena.mprotect(buf, 4096, PROT_READ | PROT_WRITE), 0);
    const l = writeWfrgMulAdd(mem, buf, 2, i % 17);
    assert.equal(arena.mprotect(buf, l, PROT_READ | PROT_EXEC), 0);
    const s = arena.execEntry(buf);
    assert.equal(caller.exports.call_slot(s, 10n), BigInt(20 + (i % 17)));
  }
  assert.equal(arena.stats().activeRegions, 1);

  // munmap & resetForExec
  assert.equal(arena.munmap(buf, 4096), 0);
  assert.equal(arena.execEntry(buf), 0);
  assert.equal(arena.stats().activeRegions, 0);
  assert.equal(arena.stats().freeSlots, 32);

  // exec / fork-child reset
  writeWfrgMulAdd(mem, buf, 4, 2);
  assert.equal(arena.mprotect(buf, 64, PROT_READ | PROT_EXEC), 0);
  assert.equal(arena.stats().activeRegions, 1);
  arena.resetForExec();
  assert.equal(arena.stats().activeRegions, 0);
  assert.equal(arena.execEntry(buf), 0);
});

test("demo.c compiles and runs cleanly on native host via wasm_exec_mem.h fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "wasm-exec-poc-"));
  try {
    const bin = join(dir, "demo");
    execFileSync("cc", ["-Wall", "-Wextra", "-Werror", `-I${POC_DIR}`, join(POC_DIR, "demo.c"), "-o", bin]);
    const out = execFileSync(bin, { encoding: "utf8" });
    assert.match(out, /demo ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker-provider exposes wasm_exec_mem, handles mprotect/munmap syscalls with baseSlot offset, and retires", () => {
  assert.deepEqual(workerImportFunctions, [
    { module: "wasm_exec_mem", name: "exec_entry", parameters: [0x7e], results: [0x7e] },
  ]);
  const memory = new WebAssembly.Memory({ initial: 1n, maximum: 2n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 8, element: "anyfunc" });
  const dummyFn = new WebAssembly.Instance(buildWasmCallerModule(), { env: { table } }).exports.call_slot;
  table.set(1, dummyFn);

  const provider = createWorkerImportProvider({ maxSlots: 16 });
  const inst = provider.createInstance({
    memory,
    getMainInstance: () => ({ exports: { __indirect_function_table: table } }),
  });
  const buf = 4096;
  const len = writeWfrgMulAdd(memory, buf, 3, 7);
  assert.equal(inst.onSyscall(226, BigInt(buf), BigInt(len), BigInt(PROT_READ | PROT_EXEC), -38n), 0n);
  const slot = Number(inst.imports.wasm_exec_mem.exec_entry(BigInt(buf)));
  assert.ok(slot >= 9);
  assert.equal(table.get(1), dummyFn);
  assert.equal(typeof table.get(slot), "function");
  inst.onSyscall(215, BigInt(buf), 4096n, 0n, 0n);
  assert.equal(inst.imports.wasm_exec_mem.exec_entry(BigInt(buf)), 0n);
  inst.retire();
});

test("exec-lookup-table handles collisions and Knuth backward-shift deletion with 0 tombstones", () => {
  const mem = new WebAssembly.Memory({ initial: 4n, maximum: 8n, shared: true, address: "i64" });
  const lt = createExecLookupTable({ memory: mem, baseOffset: 4096, capacity: 256 });
  // Force collisions with identical low bits
  const addrs = Array.from({ length: 120 }, (_, i) => BigInt(0x02000000 + i * 0x10000));
  for (let i = 0; i < addrs.length; i++) lt.set(addrs[i], i + 10);
  for (let i = 0; i < addrs.length; i++) assert.equal(lt.get(addrs[i]), BigInt(i + 10));

  // Delete every odd entry, then churn 2,000 cycles
  for (let i = 1; i < addrs.length; i += 2) assert.equal(lt.delete(addrs[i]), true);
  for (let i = 0; i < addrs.length; i += 2) assert.equal(lt.get(addrs[i]), BigInt(i + 10));
  for (let i = 1; i < addrs.length; i += 2) assert.equal(lt.get(addrs[i]), 0n);

  for (let c = 0; c < 2000; c++) {
    const a = BigInt(0x03000000 + (c % 64) * 64);
    lt.set(a, c + 100);
    assert.equal(lt.get(a), BigInt(c + 100));
    assert.equal(lt.delete(a), true);
    assert.equal(lt.get(a), 0n);
  }
  assert.equal(lt.stats().count, 60);
});

function buildStandardPosixCallerWasm64() {
  const leb = (n) => {
    const out = [];
    let v = n >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      out.push(b);
    } while (v !== 0);
    return out;
  };
  const name = (s) => [s.length, ...new TextEncoder().encode(s)];
  const sec = (id, b) => [id, ...leb(b.length), ...b];
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // type 0: (i64)->i64
  // type 1: (i64 fnPtr, i64 x)->i64
  // type 2: (i64, f64, i32)->i64
  // type 3: (i64 fnPtr, i64, f64, i32)->i64
  const types = sec(1, [
    4,
    0x60, 1, 0x7e, 1, 0x7e,
    0x60, 2, 0x7e, 0x7e, 1, 0x7e,
    0x60, 3, 0x7e, 0x7c, 0x7f, 1, 0x7e,
    0x60, 4, 0x7e, 0x7e, 0x7c, 0x7f, 1, 0x7e,
  ]);
  const imports = sec(2, [
    2,
    ...name("env"), ...name("memory"), 0x02, 0x07, ...leb(512), ...leb(1024),
    ...name("env"), ...name("table"), 0x01, 0x70, 0x04, ...leb(1),
  ]);
  // funcs: 0: static_fn, 1: call_raw, 2: tail_call_raw, 3: call_mixed
  const funcs = sec(3, [4, 0, 1, 1, 3]);
  const exports = sec(7, [
    4,
    ...name("static_fn"), 0x00, 0,
    ...name("call_raw"), 0x00, 1,
    ...name("tail_call_raw"), 0x00, 2,
    ...name("call_mixed"), 0x00, 3,
  ]);
  // elem: put func 0 in table slot 1
  const elem = sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]);
  const b0 = [0x00, 0x20, 0x00, 0x42, 0x02, 0x7e, 0x42, 0x09, 0x7c, 0x0b]; // x*2 + 9
  const b1 = [0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b]; // call_indirect type 0
  const b2 = [0x00, 0x20, 0x01, 0x20, 0x00, 0x13, 0x00, 0x00, 0x0b]; // return_call_indirect type 0
  const b3 = [0x00, 0x20, 0x01, 0x20, 0x02, 0x20, 0x03, 0x20, 0x00, 0x11, 0x02, 0x00, 0x0b]; // call_indirect type 2
  const code = sec(10, [4, ...leb(b0.length), ...b0, ...leb(b1.length), ...b1, ...leb(b2.length), ...b2, ...leb(b3.length), ...b3]);
  return new Uint8Array([...magic, ...types, ...imports, ...funcs, ...exports, ...elem, ...code]);
}

test("call-indirect-rewriter enables raw ((fn_t)buf)(x) calls, tail calls, mixed args, NX traps, and AOT idempotency", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 1024n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 1024n, maximum: 1024n, element: "anyfunc", address: "i64" });
  const lt = createExecLookupTable({ memory: mem, baseOffset: 0x100000, capacity: 4096 });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 256, lookupTable: lt });

  const rawWasm = buildStandardPosixCallerWasm64();
  const rw = rewriteCallIndirect(rawWasm, {
    lookupTableBase: lt.baseOffset,
    lookupTableCapacity: lt.capacity,
    fastCutoff: DEFAULT_FAST_CUTOFF,
  });
  assert.equal(rw.alreadyInstrumented, false);
  assert.equal(rw.rewrittenSites, 3);
  assert.equal(rw.rewrittenFunctions, 3);
  assert.equal(remapCodeOffset(rw.deltaMap, 1, rw.deltaMap[0].newCodeOffset), rw.deltaMap[0].origCodeOffset);

  // AOT idempotency: second rewrite skips cleanly
  const rw2 = rewriteCallIndirect(rw.wasmBytes, {
    lookupTableBase: lt.baseOffset,
    lookupTableCapacity: lt.capacity,
  });
  assert.equal(rw2.alreadyInstrumented, true);
  assert.equal(rw2.rewrittenSites, 0);

  const plainInst = new WebAssembly.Instance(new WebAssembly.Module(rawWasm), { env: { memory: mem, table } });
  const rwInst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), { env: { memory: mem, table } });

  // 1. Static function pointer (slot 1 < fastCutoff) works on both
  assert.equal(plainInst.exports.call_raw(1n, 10n), 29n);
  assert.equal(rwInst.exports.call_raw(1n, 10n), 29n);

  // 2. Write WFRG v1 at high linear address 0x01800000 (> 16 MiB cutoff & > table.length)
  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 3, 7);
  assert.equal(arena.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);

  // Before rewrite: calling raw `buf` traps (table out of bounds)
  assert.throws(() => plainInst.exports.call_raw(BigInt(buf), 10n));
  // After rewrite: calling raw `buf` directly works for call_indirect & return_call_indirect!
  assert.equal(rwInst.exports.call_raw(BigInt(buf), 10n), 37n);
  assert.equal(rwInst.exports.tail_call_raw(BigInt(buf), 10n), 37n);

  // 3. Mixed-type signature (i64, f64, i32) -> i64 via stack-top rewrite
  const mixedBuf = 0x01810000;
  const mixedBundle = encodeWfrgBundle([
    {
      offset: 0,
      params: [0x7e, 0x7c, 0x7f],
      results: [0x7e],
      // (a + i64(b) + i64(c))
      body: new Uint8Array([0x00, 0x20, 0x00, 0x20, 0x01, 0xb0, 0x7c, 0x20, 0x02, 0xad, 0x7c, 0x0b]),
    },
  ]);
  new Uint8Array(mem.buffer, mixedBuf, mixedBundle.byteLength).set(mixedBundle);
  assert.equal(arena.mprotect(mixedBuf, mixedBundle.byteLength, PROT_READ | PROT_EXEC), 0);
  assert.equal(rwInst.exports.call_mixed(BigInt(mixedBuf), 100n, 23.0, 7), 130n);

  // 4. NX enforcement: mprotect(RW) or munmap causes subsequent raw call to trap!
  assert.equal(arena.mprotect(buf, 4096, PROT_READ | PROT_WRITE), 0);
  assert.throws(() => rwInst.exports.call_raw(BigInt(buf), 10n));
  assert.equal(arena.munmap(mixedBuf, 4096), 0);
  assert.throws(() => rwInst.exports.call_mixed(BigInt(mixedBuf), 100n, 23.0, 7));
});

test("WFRG v2 bundle and 16,384 active JIT functions in 64K lookup table", () => {
  const mem = new WebAssembly.Memory({ initial: 1024n, maximum: 1024n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 20480n, maximum: 20480n, element: "anyfunc", address: "i64" });
  const lt = createExecLookupTable({ memory: mem, baseOffset: 0x100000, capacity: 65536 });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 20000, lookupTable: lt });

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupTableBase: lt.baseOffset,
    lookupTableCapacity: lt.capacity,
  });
  const caller = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), { env: { memory: mem, table } });

  const allAddrs = [];
  for (let b = 0; b < 64; b++) {
    const entries = [];
    const base = 0x02000000 + b * 65536;
    for (let j = 0; j < 256; j++) {
      const id = b * 256 + j;
      const off = j * 64;
      allAddrs.push({ addr: BigInt(base + off), id });
      entries.push({
        offset: off,
        params: [0x7e],
        results: [0x7e],
        body: new Uint8Array([0x00, 0x20, 0x00, 0x42, (id & 0x3f), 0x7c, 0x0b]), // x + (id & 63)
      });
    }
    const bundle = encodeWfrgBundle(entries);
    new Uint8Array(mem.buffer, base, bundle.byteLength).set(bundle);
    assert.equal(arena.mprotect(base, bundle.byteLength, PROT_READ | PROT_EXEC), 0);
  }

  assert.equal(arena.stats().activeRegions, 64);
  assert.equal(arena.stats().totalInstances, 64);
  assert.equal(arena.stats().activeEntries, 16384);
  assert.equal(lt.stats().count, 16384);

  for (const idx of [0, 255, 4096, 12345, 16383]) {
    const { addr, id } = allAddrs[idx];
    assert.equal(caller.exports.call_raw(addr, 100n), BigInt(100 + (id & 0x3f)));
  }

  arena.resetForExec();
  assert.equal(arena.stats().activeEntries, 0);
  assert.equal(lt.stats().count, 0);
});

test("demo-standard-posix.c compiles and runs cleanly on native host", () => {
  const dir = mkdtempSync(join(tmpdir(), "wasm-exec-std-poc-"));
  try {
    const bin = join(dir, "demo-standard-posix");
    execFileSync("cc", ["-Wall", "-Wextra", "-Werror", `-I${POC_DIR}`, join(POC_DIR, "demo-standard-posix.c"), "-o", bin]);
    const out = execFileSync(bin, { encoding: "utf8" });
    assert.match(out, /standard posix demo ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Fibonacci hash keeps maxProbeDist <= 12 under 10,000 stride churns", () => {
  const mem = new WebAssembly.Memory({ initial: 64n, maximum: 64n, shared: true, address: "i64" });
  const lt = createExecLookupTable({ memory: mem, baseOffset: 0x100000, capacity: 4096 });
  for (let i = 0; i < 1024; i++) {
    lt.set(BigInt(0x03000000 + i * 64), i + 1);
  }
  for (let i = 0; i < 10000; i++) {
    const a = BigInt(0x03000000 + (i % 1024) * 64);
    lt.delete(a);
    lt.set(a + 0x1000000n, i + 1);
    lt.delete(a + 0x1000000n);
    lt.set(a, i + 1);
  }
  const st = lt.stats();
  assert.equal(st.count, 1024);
  assert.ok(st.maxProbeDist <= 12, `expected maxProbeDist <= 12, got ${st.maxProbeDist}`);
});

test("mmapExec(PROT_EXEC), MAP_FIXED, mremap zero-recompile, and madvise(MADV_DONTNEED) work via missHandlerSlot", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 256n, maximum: 256n, element: "anyfunc", address: "i64" });
  const lt = createExecLookupTable({ memory: mem, baseOffset: 0x100000, capacity: 4096 });
  const missSlot = 2;
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 128, lookupTable: lt, missHandlerSlot: missSlot });
  table.set(BigInt(missSlot), createMissTrampoline(arena.resolveMiss, { addressType: "i64" }));

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupTableBase: lt.baseOffset,
    lookupTableCapacity: lt.capacity,
    missHandlerSlot: missSlot,
  });
  const caller = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), { env: { memory: mem, table } });

  // 1. mmap(PROT_READ|PROT_EXEC) without mprotect: lazily compiles on first call!
  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 4, 5);
  assert.equal(arena.mmapExec(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(arena.stats().totalCompiles, 0);
  assert.equal(caller.exports.call_raw(BigInt(buf), 10n), 45n);
  assert.equal(arena.stats().totalCompiles, 1);
  assert.equal(arena.stats().totalMissResolutions, 1);
  // Second call hits L1 lookup table directly without calling missHandlerSlot!
  assert.equal(caller.exports.call_raw(BigInt(buf), 10n), 45n);
  assert.equal(arena.stats().totalMissResolutions, 1);

  // 2. Unmapped address still traps cleanly via missHandlerSlot (NX)
  assert.throws(() => caller.exports.call_raw(0x01900000n, 10n));

  // 3. mremap relocates active JIT region with ZERO recompilation
  const newBuf = 0x01820000;
  assert.equal(arena.mremap(buf, len, newBuf, len), 0);
  assert.equal(arena.stats().totalCompiles, 1);
  assert.throws(() => caller.exports.call_raw(BigInt(buf), 10n));
  assert.equal(caller.exports.call_raw(BigInt(newBuf), 10n), 45n);

  // 4. MAP_FIXED silent overwrite reclaims prior mapping
  const lenNew = writeWfrgMulAdd(mem, newBuf, 2, 1);
  assert.equal(arena.mmapExec(newBuf, lenNew, PROT_READ | PROT_EXEC, MAP_FIXED), 0);
  assert.equal(caller.exports.call_raw(BigInt(newBuf), 10n), 21n);

  // 5. madvise(MADV_DONTNEED) invalidates active mapping
  assert.equal(arena.madvise(newBuf, 4096, MADV_DONTNEED), 0);
  assert.throws(() => caller.exports.call_raw(BigInt(newBuf), 10n));
});

test("multi-Worker clone(CLONE_VM) lazily binds Worker A mprotect(PROT_EXEC) into Worker B private table", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sharedRegistry = new Map();
  const missSlot = 2;

  // Worker A
  const tableA = new WebAssembly.Table({ initial: 256n, maximum: 256n, element: "anyfunc", address: "i64" });
  const ltA = createExecLookupTable({ memory: mem, baseOffset: 0x100000, capacity: 4096 });
  const arenaA = createPosixExecArena({
    memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, lookupTable: ltA, sharedRegistry, missHandlerSlot: missSlot,
  });
  tableA.set(BigInt(missSlot), createMissTrampoline(arenaA.resolveMiss, { addressType: "i64" }));

  // Worker B (shares mem + sharedRegistry, private tableB + ltB)
  const tableB = new WebAssembly.Table({ initial: 256n, maximum: 256n, element: "anyfunc", address: "i64" });
  const ltB = createExecLookupTable({ memory: mem, baseOffset: 0x200000, capacity: 4096 });
  const arenaB = createPosixExecArena({
    memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, lookupTable: ltB, sharedRegistry, missHandlerSlot: missSlot,
  });
  tableB.set(BigInt(missSlot), createMissTrampoline(arenaB.resolveMiss, { addressType: "i64" }));

  const callerBBytes = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupTableBase: ltB.baseOffset,
    lookupTableCapacity: ltB.capacity,
    missHandlerSlot: missSlot,
  }).wasmBytes;
  const callerB = new WebAssembly.Instance(new WebAssembly.Module(callerBBytes), { env: { memory: mem, table: tableB } });

  // Worker A compiles and publishes at buf
  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 3, 7);
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(arenaA.stats().totalCompiles, 1);

  // Worker B calls raw `buf` directly -> misses ltB -> instantiates shared module locally -> 0 new compiles!
  assert.equal(callerB.exports.call_raw(BigInt(buf), 10n), 37n);
  assert.equal(arenaB.stats().totalCompiles, 0);
  assert.equal(arenaB.stats().totalInstances, 1);
  assert.equal(arenaB.stats().totalMissResolutions, 1);

  // Subsequent call in Worker B hits ltB with 0 miss resolutions
  assert.equal(callerB.exports.call_raw(BigInt(buf), 20n), 67n);
  assert.equal(arenaB.stats().totalMissResolutions, 1);
});

test("JIT module imports host table and calls both host static function and another JIT function via raw pointer", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 256n, maximum: 256n, element: "anyfunc", address: "i64" });
  const lt = createExecLookupTable({ memory: mem, baseOffset: 0x100000, capacity: 4096 });
  const arena = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 64, lookupTable: lt, importTable: true, rewriteJitModules: true,
  });

  const rwCaller = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupTableBase: lt.baseOffset,
    lookupTableCapacity: lt.capacity,
  });
  const hostCaller = new WebAssembly.Instance(new WebAssembly.Module(rwCaller.wasmBytes), { env: { memory: mem, table } });

  // Target JIT function #1: g(x) = x + 100
  const bufG = 0x01800000;
  const bundleG = encodeWfrgBundle([
    { offset: 0, params: [0x7e], results: [0x7e], body: new Uint8Array([0x00, 0x20, 0x00, 0x42, 0xe4, 0x00, 0x7c, 0x0b]) },
  ]);
  new Uint8Array(mem.buffer, bufG, bundleG.byteLength).set(bundleG);
  assert.equal(arena.mprotect(bufG, bundleG.byteLength, PROT_READ | PROT_EXEC), 0);

  // Caller JIT function #2: h(x) = host_static_fn(x) + g(x)
  // host_static_fn is in table slot 1 (x*2 + 9), g is at raw addr bufG (0x01800000)
  const bufGConst = (() => {
    let v = BigInt(bufG);
    const out = [];
    while (true) {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v === 0n && (b & 0x40) === 0) { out.push(b); break; }
      out.push(b | 0x80);
    }
    return out;
  })();
  const bufH = 0x01810000;
  const bundleH = encodeWfrgBundle([
    {
      offset: 0,
      params: [0x7e],
      results: [0x7e],
      body: new Uint8Array([
        0x00,
        0x20, 0x00, 0x42, 0x01, 0x11, 0x00, 0x00, // call_indirect static slot 1: x*2 + 9
        0x20, 0x00, 0x42, ...bufGConst, 0x11, 0x00, 0x00, // call_indirect raw addr bufG: x + 100
        0x7c, // i64.add
        0x0b,
      ]),
    },
  ]);
  new Uint8Array(mem.buffer, bufH, bundleH.byteLength).set(bundleH);
  assert.equal(arena.mprotect(bufH, bundleH.byteLength, PROT_READ | PROT_EXEC), 0);

  // h(10) = (10*2 + 9) + (10 + 100) = 29 + 110 = 139
  assert.equal(hostCaller.exports.call_raw(BigInt(bufH), 10n), 139n);
});

test("Multi-Memory (memory 1) isolates lookup table from user memory 0 and shares compiled Module across Workers", () => {
  const mem0 = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sharedState = createSharedExecProcessState();

  const tableA = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemA = createPrivateLookupMemory(4096);
  const ltA = createExecLookupTable({ memory: ltMemA, capacity: 4096 });
  assert.equal(ltA.baseOffset, 0);

  const tableB = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemB = createPrivateLookupMemory(4096);
  const ltB = createExecLookupTable({ memory: ltMemB, capacity: 4096 });

  const arenaA = createPosixExecArena({
    memory: mem0,
    table: tableA,
    baseSlot: 16,
    maxSlots: 64,
    lookupTable: ltA,
    sharedState,
    rewriteJitModules: true,
    missHandlerSlot: 2,
  });
  const arenaB = createPosixExecArena({
    memory: mem0,
    table: tableB,
    baseSlot: 16,
    maxSlots: 64,
    lookupTable: ltB,
    sharedState,
    rewriteJitModules: true,
    missHandlerSlot: 2,
  });

  tableA.set(2n, createMissTrampoline((addr) => arenaA.resolveMiss(addr), { addressType: "i64" }));
  tableB.set(2n, createMissTrampoline((addr) => arenaB.resolveMiss(addr), { addressType: "i64" }));

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: ltA.capacity,
    missHandlerSlot: 2,
  });
  assert.equal(rw.lookupMemoryMode, "multi-memory");
  assert.equal(rw.lookupMemIdx, 1);

  // Exact same compiled WebAssembly.Module shared by Worker A and Worker B!
  const sharedCallerMod = new WebAssembly.Module(rw.wasmBytes);
  const instA = new WebAssembly.Instance(sharedCallerMod, {
    env: { memory: mem0, table: tableA, [LOOKUP_MEMORY_IMPORT_NAME]: ltMemA },
  });
  const instB = new WebAssembly.Instance(sharedCallerMod, {
    env: { memory: mem0, table: tableB, [LOOKUP_MEMORY_IMPORT_NAME]: ltMemB },
  });

  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem0, buf, 4, 9);
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);

  // Corrupt user memory 0 at offset 0..4096: must NOT affect private memory 1 lookup table!
  new Uint8Array(mem0.buffer, 0, 4096).fill(0xff);

  assert.equal(instA.exports.call_raw(BigInt(buf), 10n), 49n);
  // Worker B resolves lazily from sharedState into its own private memory 1 & tableB
  assert.equal(instB.exports.call_raw(BigInt(buf), 10n), 49n);
  assert.equal(arenaB.stats().totalCompiles, 0);
});

test("Hybrid memory64 + table32 module rewrites with i32 table resolver and executes via memory 1", () => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32Test(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32Test(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }

  // Type 0: (i64)->i64, Type 1: (i32 fnSlot, i64 arg)->i64
  // Imports: env.memory (memory64 shared), env.table (table32 funcref!)
  const hybridBytes = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7f, 0x7e, 1, 0x7e]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32Test(512), ...lebU32Test(512),
      ...str("env"), ...str("table"), 0x01, 0x70, 0x00, ...lebU32Test(16),
    ]),
    ...sec(3, [2, 0, 1]),
    ...sec(7, [1, ...str("call32"), 0x00, 1]),
    ...sec(9, [1, 0x00, 0x41, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x03, 0x7e, 0x42, 0x05, 0x7c, 0x0b,
      9, 0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b,
    ]),
  ]);

  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table32 = new WebAssembly.Table({ initial: 64, maximum: 64, element: "anyfunc" });
  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });

  const rw = rewriteCallIndirect(hybridBytes, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
  });
  assert.equal(rw.isMemory64, true);
  assert.equal(rw.isTable64, false);

  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table: table32, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });
  // Static slot 1 (< 16 MiB fast path): 10 * 3 + 5 = 35
  assert.equal(inst.exports.call32(1, 10n), 35n);

  // Dynamic JIT address >= 16 MiB stored at slot 9
  const dynAddr = 0x01500000;
  table32.set(9, inst.exports.call32 ? new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array([
    ...magic,
    ...sec(1, [1, 0x60, 1, 0x7e, 1, 0x7e]),
    ...sec(3, [1, 0]),
    ...sec(7, [1, ...str("f"), 0x00, 0]),
    ...sec(10, [1, 7, 0x00, 0x20, 0x00, 0x42, 0x2a, 0x7c, 0x0b]),
  ]))).exports.f : null);
  lt.set(dynAddr, 9);
  assert.equal(inst.exports.call32(dynAddr, 10n), 52n);
});

test("findCallIndirectSites & rewriter handle try_table (0x1f), call_ref (0x14), and multi-memory memarg", () => {
  // Synthetic body:
  //   locals=0 (0x00)
  //   i32.const 0 (0x41 0x00)
  //   i64.load align=3|0x40 memIdx=1 offset=0 (0x29 0x43 0x01 0x00)
  //   drop (0x1a)
  //   try_table void (0x1f 0x40 0x01 0x02 0x00) nop (0x01) end (0x0b)
  //   call_ref 0 (0x14 0x00) -> drop (0x1a)
  //   call_indirect type=0 table=0 (0x11 0x00 0x00) <- MUST find exact offset here!
  //   end (0x0b)
  const syntheticBody = new Uint8Array([
    0x00,
    0x41, 0x00,
    0x29, 0x43, 0x01, 0x00,
    0x1a,
    0x1f, 0x40, 0x01, 0x02, 0x00, 0x01, 0x0b,
    0x14, 0x00, 0x1a,
    0x11, 0x00, 0x00,
    0x0b,
  ]);
  const sites = findCallIndirectSites(syntheticBody, 1);
  assert.deepEqual(sites, [18]);

  // Real V8 validation + execution of a module with try_table + call_indirect
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, b.length, ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  const modWithTryTable = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x03, 1, 1,
      ...str("env"), ...str("table"), 0x01, 0x70, 0x04, 1,
    ]),
    ...sec(3, [2, 0, 1]),
    ...sec(7, [1, ...str("run"), 0x00, 1]),
    ...sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x02, 0x7e, 0x42, 0x03, 0x7c, 0x0b,
      16, 0x00, 0x02, 0x40, 0x1f, 0x40, 0x01, 0x02, 0x00, 0x01, 0x0b, 0x0b, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b,
    ]),
  ]);
  // Note: fix body length (18 bytes) & section lengths cleanly:
  const body1 = [10, 0x00, 0x20, 0x00, 0x42, 0x02, 0x7e, 0x42, 0x03, 0x7c, 0x0b];
  const body2Content = [0x00, 0x02, 0x40, 0x1f, 0x40, 0x01, 0x02, 0x00, 0x01, 0x0b, 0x0b, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b];
  const codePayload = [2, ...body1, body2Content.length, ...body2Content];
  const validTryTableMod = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x07, 1, 1,
      ...str("env"), ...str("table"), 0x01, 0x70, 0x04, 1,
    ]),
    ...sec(3, [2, 0, 1]),
    ...sec(7, [1, ...str("run"), 0x00, 1]),
    ...sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, codePayload),
  ]);
  const ltMem = createPrivateLookupMemory(4096);
  const rw = rewriteCallIndirect(validTryTableMod, { lookupMemoryMode: "multi-memory", lookupTableCapacity: 4096 });
  assert.equal(rw.rewrittenSites, 1);
  const mem = new WebAssembly.Memory({ initial: 1n, maximum: 1n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 8n, maximum: 8n, element: "anyfunc", address: "i64" });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });
  assert.equal(inst.exports.run(1n, 20n), 43n);
});

test("Partial-range mprotect(PROT_READ) / munmap invalidates only overlapping entries in a WFRG v2 bundle", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 512n, maximum: 512n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });
  const arena = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 300, lookupTable: lt,
  });

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
  });
  const caller = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });

  const entries = [];
  for (let i = 0; i < 32; i++) {
    entries.push({
      offset: i * 64,
      params: [0x7e],
      results: [0x7e],
      body: new Uint8Array([0x00, 0x20, 0x00, 0x42, i + 1, 0x7c, 0x0b]),
    });
  }
  const bundle = encodeWfrgBundle(entries);
  const base = 0x01800000;
  new Uint8Array(mem.buffer, base, bundle.byteLength).set(bundle);
  assert.equal(arena.mprotect(base, bundle.byteLength, PROT_READ | PROT_EXEC), 0);
  assert.equal(arena.stats().activeEntries, 32);

  // Unprotect entries 10..15 only ([base + 10*64, base + 16*64))
  assert.equal(arena.mprotect(base + 10 * 64, 6 * 64, PROT_READ), 0);
  assert.equal(arena.stats().activeEntries, 26);
  assert.equal(arena.stats().activeRegions, 1);

  assert.equal(caller.exports.call_raw(BigInt(base + 9 * 64), 100n), 110n);
  assert.equal(caller.exports.call_raw(BigInt(base + 16 * 64), 100n), 117n);
  for (let k = 10; k < 16; k++) {
    assert.throws(() => caller.exports.call_raw(BigInt(base + k * 64), 100n), /table|function|null|index/i);
  }
});

test("Cross-Worker membarrier() shootdown prevents stale code execution in sibling Workers", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sharedState = createSharedExecProcessState();

  const tableA = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemA = createPrivateLookupMemory(4096);
  const ltA = createExecLookupTable({ memory: ltMemA, capacity: 4096 });

  const tableB = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemB = createPrivateLookupMemory(4096);
  const ltB = createExecLookupTable({ memory: ltMemB, capacity: 4096 });

  const arenaA = createPosixExecArena({
    memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, lookupTable: ltA, sharedState, missHandlerSlot: 2,
  });
  const arenaB = createPosixExecArena({
    memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, lookupTable: ltB, sharedState, missHandlerSlot: 2,
  });
  tableA.set(2n, createMissTrampoline((addr) => arenaA.resolveMiss(addr), { addressType: "i64" }));
  tableB.set(2n, createMissTrampoline((addr) => arenaB.resolveMiss(addr), { addressType: "i64" }));

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: ltA.capacity,
    missHandlerSlot: 2,
  });
  const mod = new WebAssembly.Module(rw.wasmBytes);
  const instB = new WebAssembly.Instance(mod, { env: { memory: mem, table: tableB, [LOOKUP_MEMORY_IMPORT_NAME]: ltMemB } });

  const buf = 0x01800000;
  const len1 = writeWfrgMulAdd(mem, buf, 3, 1);
  assert.equal(arenaA.mprotect(buf, len1, PROT_READ | PROT_EXEC), 0);
  // Worker B executes gen 1 cleanly
  assert.equal(instB.exports.call_raw(BigInt(buf), 10n), 31n);

  // Worker A drops PROT_EXEC and issues membarrier() shootdown
  assert.equal(arenaA.mprotect(buf, len1, PROT_READ | PROT_WRITE), 0);
  assert.equal(arenaA.membarrier(), 0);
  assert.throws(() => instB.exports.call_raw(BigInt(buf), 10n), /table|function|null|index/i);

  // Worker A writes gen 2 (x * 9 + 2) and re-protects PROT_EXEC
  const len2 = writeWfrgMulAdd(mem, buf, 9, 2);
  assert.equal(arenaA.mprotect(buf, len2, PROT_READ | PROT_EXEC), 0);
  assert.equal(instB.exports.call_raw(BigInt(buf), 10n), 92n);
});

test("clearCache(addr, len) invalidates dual-mapped memfd code and triggers lazy recompile on next call", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });
  const arena = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 64, lookupTable: lt, missHandlerSlot: 2,
  });
  table.set(2n, createMissTrampoline((addr) => arena.resolveMiss(addr), { addressType: "i64" }));

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
    missHandlerSlot: 2,
  });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });

  const buf = 0x01800000;
  const len1 = writeWfrgMulAdd(mem, buf, 4, 5);
  assert.equal(arena.mmapExec(buf, 4096, PROT_READ | PROT_EXEC), 0);
  assert.equal(inst.exports.call_raw(BigInt(buf), 10n), 45n);

  // Dual-mapped RW alias overwrites bytes in place, then calls __builtin___clear_cache
  writeWfrgMulAdd(mem, buf, 7, 11);
  assert.equal(arena.clearCache(buf, 64), 0);
  assert.equal(inst.exports.call_raw(BigInt(buf), 10n), 81n);
});

test("MAP_FIXED_NOREPLACE returns -EEXIST without clobbering active code, and setMdwe(true) blocks PROT_EXEC with -EACCES", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64 });

  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 2, 3);
  assert.equal(arena.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(arena.mmapExec(buf, len, PROT_READ | PROT_EXEC, MAP_FIXED_NOREPLACE), -17);
  const slot = arena.execEntry(buf);
  assert.equal(table.get(BigInt(slot))(10n), 23n);

  arena.setMdwe(true);
  const buf2 = 0x01810000;
  const len2 = writeWfrgMulAdd(mem, buf2, 5, 1);
  assert.equal(arena.mprotect(buf2, len2, PROT_READ | PROT_EXEC), -13);
  assert.equal(arena.mmapExec(buf2, len2, PROT_READ | PROT_EXEC), -13);
});

test("cloneForForkChild inherits compiled JIT modules with 0 recompiles and isolates child munmap from parent", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const parentTable = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const parentLt = createExecLookupTable({ memory: createPrivateLookupMemory(4096), capacity: 4096 });
  const parentArena = createPosixExecArena({
    memory: mem, table: parentTable, baseSlot: 16, maxSlots: 64, lookupTable: parentLt,
  });

  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 6, 4);
  assert.equal(parentArena.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);

  const childTable = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const childLt = createExecLookupTable({ memory: createPrivateLookupMemory(4096), capacity: 4096 });
  const childArena = parentArena.cloneForForkChild({ table: childTable, lookupTable: childLt });

  assert.equal(childArena.stats().activeRegions, 1);
  assert.equal(childArena.stats().totalCompiles, 0);
  const childSlot = childArena.execEntry(buf);
  assert.ok(childSlot > 0);
  assert.equal(childTable.get(BigInt(childSlot))(10n), 64n);

  // Child munmap isolates cleanly from parent
  assert.equal(childArena.munmap(buf, len), 0);
  assert.equal(childArena.execEntry(buf), 0);
  const parentSlot = parentArena.execEntry(buf);
  assert.equal(parentTable.get(BigInt(parentSlot))(10n), 64n);
});

test("Bounded L1 Exec-TLB evicts cold entries at maxLoadFactor and transparently refills O(1) via resolveMiss", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(16);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 16, maxLoadFactor: 0.5 });
  const arena = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 64, lookupTable: lt, missHandlerSlot: 2,
  });
  table.set(2n, createMissTrampoline((addr) => arena.resolveMiss(addr), { addressType: "i64" }));

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
    missHandlerSlot: 2,
  });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });

  const entries = [];
  for (let i = 0; i < 32; i++) {
    entries.push({
      offset: i * 64,
      params: [0x7e],
      results: [0x7e],
      body: new Uint8Array([0x00, 0x20, 0x00, 0x42, i + 1, 0x7c, 0x0b]),
    });
  }
  const bundle = encodeWfrgBundle(entries);
  const base = 0x01800000;
  new Uint8Array(mem.buffer, base, bundle.byteLength).set(bundle);
  assert.equal(arena.mprotect(base, bundle.byteLength, PROT_READ | PROT_EXEC), 0);

  // Bounded 16-entry L1 table at maxLoadFactor=0.5 holds at most 8 entries, evicting 24!
  assert.equal(lt.stats().count, 8);
  assert.equal(lt.stats().evictions, 24);

  const compilesBefore = arena.stats().totalCompiles;
  const instancesBefore = arena.stats().totalInstances;
  // Calling all 32 functions (including the 24 evicted from L1) succeeds via O(1) TLB refill!
  for (let i = 0; i < 32; i++) {
    assert.equal(inst.exports.call_raw(BigInt(base + i * 64), 100n), BigInt(100 + i + 1));
  }
  assert.ok(arena.stats().tlbRefills > 0);
  assert.equal(arena.stats().totalCompiles, compilesBefore);
  assert.equal(arena.stats().totalInstances, instancesBefore);
});

test("Synchronous autoShootdown invalidates sibling Workers on mprotect(RW) without explicit membarrier()", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sharedState = createSharedExecProcessState();
  const tableA = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const tableB = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemB = createPrivateLookupMemory(4096);
  const ltB = createExecLookupTable({ memory: ltMemB, capacity: 4096 });

  const arenaA = createPosixExecArena({
    memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, sharedState, missHandlerSlot: 2,
  });
  const arenaB = createPosixExecArena({
    memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, lookupTable: ltB, sharedState, missHandlerSlot: 2,
  });
  tableB.set(2n, createMissTrampoline((addr) => arenaB.resolveMiss(addr), { addressType: "i64" }));

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: ltB.capacity,
    missHandlerSlot: 2,
  });
  const instB = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table: tableB, [LOOKUP_MEMORY_IMPORT_NAME]: ltMemB },
  });

  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 5, 2);
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(instB.exports.call_raw(BigInt(buf), 10n), 52n);

  // No membarrier() call: mprotect(RW) synchronously shoots down Worker B!
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_WRITE), 0);
  assert.throws(() => instB.exports.call_raw(BigInt(buf), 10n), /table|function|null|index/i);
});

test("VM_MMAP_MIN_ADDR (64 KiB) returns -EACCES below 64 KiB, allows 1 MiB exec, and supports overflow static slots", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 70016n, maximum: 70016n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64, lookupTable: lt });

  assert.equal(DEFAULT_FAST_CUTOFF, 0x10000);
  assert.equal(arena.stats().minExecAddr, 0x10000n);

  const rw = rewriteCallIndirect(buildStandardPosixCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
  });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });

  // Below vm.mmap_min_addr (64 KiB) -> -EACCES (-13)
  const belowMinAddr = 0x00008000;
  const lenBad = writeWfrgMulAdd(mem, belowMinAddr, 2, 1);
  assert.equal(arena.mprotect(belowMinAddr, lenBad, PROT_READ | PROT_EXEC), -13);
  assert.equal(arena.mmapExec(belowMinAddr, lenBad, PROT_READ | PROT_EXEC), -13);

  // At 1 MiB (0x00100000 >= 64 KiB) -> standard Linux allows PROT_EXEC!
  const oneMiB = 0x00100000;
  const lenOk = writeWfrgMulAdd(mem, oneMiB, 4, 7);
  assert.equal(arena.mprotect(oneMiB, lenOk, PROT_READ | PROT_EXEC), 0);
  assert.equal(inst.exports.call_raw(BigInt(oneMiB), 10n), 47n);

  // Overflow static slot >= 65536 registered via registerStaticSlot()
  table.set(70000n, inst.exports.static_fn);
  assert.equal(arena.registerStaticSlot(1), false);
  assert.equal(arena.registerStaticSlot(70000), true);
  assert.equal(inst.exports.call_raw(70000n, 10n), 29n);
});

test("prepareTableForExec unlocks fixed-max internal table 0, auto-exports it, and multi-memory rejects defined memories", () => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }

  // Upstream-style module: imports env.memory (memory64), defines INTERNAL fixed-max table 0 (min=2, max=2, NOT exported!)
  const upstreamWasm = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]),
    ...sec(2, [1, ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512)]),
    ...sec(3, [2, 0, 1]),
    ...sec(4, [1, 0x70, 0x05, 2, 2]), // table64 + has-max (0x04 | 0x01 = 0x05), min=2, max=2!
    ...sec(7, [1, ...str("call_raw"), 0x00, 1]),
    ...sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x03, 0x7e, 0x42, 0x04, 0x7c, 0x0b,
      9, 0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b,
    ]),
  ]);

  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });
  const rw = rewriteCallIndirect(upstreamWasm, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
    prepareTableForExec: true,
  });
  assert.equal(rw.tableUnlocked, true);
  assert.equal(rw.exportedTableName, AUTO_EXPORTED_TABLE_NAME);

  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });
  const exportedTable = inst.exports[AUTO_EXPORTED_TABLE_NAME];
  assert.ok(exportedTable instanceof WebAssembly.Table);
  // Table was fixed max=2, now unlocked and growable!
  exportedTable.grow(32n);

  const arena = createPosixExecArena({ memory: mem, table: exportedTable, baseSlot: 8, maxSlots: 24, lookupTable: lt });
  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 7, 3);
  assert.equal(arena.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(inst.exports.call_raw(1n, 10n), 34n);
  assert.equal(inst.exports.call_raw(BigInt(buf), 10n), 73n);

  // Also verify multi-memory rejects modules that define memories in Memory section (even with imported memory 0)
  const mixedMemMod = new Uint8Array([
    ...magic,
    ...sec(2, [1, ...str("env"), ...str("memory"), 0x02, 0x03, 1, 1]),
    ...sec(5, [1, 0x00, 1]),
  ]);
  assert.throws(
    () => rewriteCallIndirect(mixedMemMod, { lookupMemoryMode: "multi-memory" }),
    /defines memories/i,
  );
});

test("findCallIndirectSites decodes WasmGC (0xfb) instructions including br_on_cast without false positives", () => {
  // Synthetic body containing:
  //   locals=0 (0x00)
  //   struct.new 0x11 (0xfb 0x00 0x11) -> 0x11 is typeIdx, NOT call_indirect!
  //   struct.get 0x11 0x13 (0xfb 0x02 0x11 0x13) -> 0x11/0x13 are immediates!
  //   br_on_cast flags=0x03 label=0x11 ht1=0x13 ht2=0x00 (0xfb 0x18 0x03 0x11 0x13 0x00)
  //   call_indirect type=0 table=0 (0x11 0x00 0x00) <- real site at offset 15!
  //   end (0x0b)
  const gcBody = new Uint8Array([
    0x00,
    0xfb, 0x00, 0x11,
    0xfb, 0x02, 0x11, 0x13,
    0xfb, 0x18, 0x03, 0x11, 0x13, 0x00,
    0x11, 0x00, 0x00,
    0x0b,
  ]);
  assert.deepEqual(findCallIndirectSites(gcBody, 1), [14]);
});

test("pkeyAlloc/pkeyMprotect, sealRegion (F_SEAL_WRITE), procMaps(), and WFRG importStackPointer work cleanly", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64 });

  assert.equal(arena.pkeyAlloc(), -28); // -ENOSPC

  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 3, 8);
  assert.equal(arena.pkeyMprotect(buf, len, PROT_READ | PROT_EXEC, 1), -22); // invalid pkey
  assert.equal(arena.pkeyMprotect(buf, len, PROT_READ | PROT_EXEC, 0), 0); // pkey=0 delegates to mprotect

  // Seal region against future writes (F_SEAL_WRITE)
  assert.equal(arena.sealRegion(buf, len, F_SEAL_WRITE), 0);
  assert.equal(arena.mprotect(buf, len, PROT_READ | PROT_WRITE), -1); // -EPERM

  // Sealed code survives icacheFlush / clearCache
  assert.equal(arena.icacheFlush(buf, len), 0);
  const slot = arena.execEntry(buf);
  assert.equal(table.get(BigInt(slot))(10n), 38n);

  const maps = arena.procMaps();
  assert.equal(maps.length, 1);
  assert.equal(maps[0].start, BigInt(buf));
  assert.equal(maps[0].perms, "r-xp");
  assert.equal(maps[0].sealed, true);

  // Verify WFRG importStackPointer generates valid global.get __stack_pointer Wasm64 module
  const packed = packExecutablePayload(new Uint8Array(mem.buffer, buf, len), {
    importMemory: true,
    importStackPointer: true,
    memory64: true,
  });
  const spGlobal = new WebAssembly.Global({ value: "i64", mutable: true }, 0x10000n);
  const spInst = new WebAssembly.Instance(new WebAssembly.Module(packed.wasmBytes), {
    env: { memory: mem, __stack_pointer: spGlobal },
  });
  assert.equal(spInst.exports.entry(10n), 38n);
});

test("raw .wasm in SharedArrayBuffer memory succeeds without TypeError and large >200 KiB WFRG v2 bundle does not overflow stack", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 512n, maximum: 512n, element: "anyfunc", address: "i64" });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 256 });

  // 1) Raw .wasm written directly into SharedArrayBuffer memory
  const rawWasm = packExecutablePayload(
    (() => {
      const tmp = new Uint8Array(64);
      const n = writeWfrgMulAdd({ buffer: tmp.buffer }, 0, 9, 4);
      return tmp.subarray(0, n);
    })(),
    { importMemory: true, memory64: true, maxPages: 512 },
  ).wasmBytes;
  const rawAddr = 0x01800000;
  new Uint8Array(mem.buffer, rawAddr, rawWasm.byteLength).set(rawWasm);
  assert.equal(arena.mprotect(rawAddr, rawWasm.byteLength, PROT_READ | PROT_EXEC), 0);
  const rawSlot = arena.execEntry(rawAddr);
  assert.ok(rawSlot > 0);
  assert.equal(table.get(BigInt(rawSlot))(10n), 94n);

  // 2) Large WFRG v2 bundle (>200 KiB bytecode) must not throw RangeError: Maximum call stack size exceeded
  const nopPadBody = new Uint8Array(1600);
  nopPadBody[0] = 0x00; // locals
  nopPadBody.fill(0x01, 1, nopPadBody.length - 4); // nop sled
  nopPadBody[nopPadBody.length - 4] = 0x20; // local.get 0
  nopPadBody[nopPadBody.length - 3] = 0x00;
  nopPadBody[nopPadBody.length - 2] = 0x0b; // end
  // Fix: keep valid body of length 1599 (0x00, nops..., 0x20, 0x00, 0x0b)
  const validBody = nopPadBody.subarray(0, 1599);

  const entries = [];
  for (let i = 0; i < 140; i++) {
    entries.push({
      offset: i * 16,
      params: [0x7e],
      results: [0x7e],
      body: validBody,
    });
  }
  const bundle = encodeWfrgBundle(entries);
  assert.ok(bundle.byteLength > 220 * 1024);
  const bigAddr = 0x01900000;
  new Uint8Array(mem.buffer, bigAddr, bundle.byteLength).set(bundle);
  assert.equal(arena.mprotect(bigAddr, bundle.byteLength, PROT_READ | PROT_EXEC), 0);
  const bigSlot = arena.execEntry(bigAddr + 139 * 16);
  assert.ok(bigSlot > 0);
  assert.equal(table.get(BigInt(bigSlot))(77n), 77n);
});

test("memory64 + table32 with importTable compiles WFRG cleanly without LinkError", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table32 = new WebAssembly.Table({ initial: 128, maximum: 128, element: "anyfunc" });
  const arena = createPosixExecArena({
    memory: mem,
    table: table32,
    baseSlot: 16,
    maxSlots: 64,
    importTable: true,
  });

  const addr = 0x01800000;
  const len = writeWfrgMulAdd(mem, addr, 6, 5);
  assert.equal(arena.mprotect(addr, len, PROT_READ | PROT_EXEC), 0);
  const slot = arena.execEntry(addr);
  assert.ok(slot > 0);
  assert.equal(table32.get(slot)(10n), 65n);
});

test("partial clearCache on WFRG v2 bundle does not leak table slots after resolveMiss", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64 });

  const makeMulAddBody = (mul, add) =>
    new Uint8Array([0x00, 0x20, 0x00, 0x42, mul, 0x7e, 0x42, add, 0x7c, 0x0b]);
  const bundle = encodeWfrgBundle([
    { offset: 0, params: [0x7e], results: [0x7e], body: makeMulAddBody(2, 1) },
    { offset: 16, params: [0x7e], results: [0x7e], body: makeMulAddBody(3, 2) },
    { offset: 32, params: [0x7e], results: [0x7e], body: makeMulAddBody(4, 3) },
    { offset: 48, params: [0x7e], results: [0x7e], body: makeMulAddBody(5, 4) },
  ]);

  const base = 0x01800000;
  new Uint8Array(mem.buffer, base, bundle.byteLength).set(bundle);
  assert.equal(arena.mprotect(base, bundle.byteLength, PROT_READ | PROT_EXEC), 0);
  const freeAfterCompile = arena.stats().freeSlots;
  assert.equal(freeAfterCompile, 60);

  // Partially clear ONLY entry 2 (offset 32..48)
  assert.equal(arena.clearCache(base + 32, 16), 0);
  assert.equal(arena.execEntry(base + 32), 0);

  // Trigger lazy recompile via resolveMiss -> must release the 3 surviving slots before rebinding
  const resolved = arena.resolveMiss(BigInt(base + 32));
  assert.ok(resolved > 0n);
  assert.equal(arena.stats().freeSlots, freeAfterCompile);
  assert.equal(arena.stats().activeRegions, 1);
  assert.equal(table.get(BigInt(arena.execEntry(base)))(10n), 21n);
  assert.equal(table.get(resolved)(10n), 43n);
});

test("cross-Worker sealRegion and remote mremap synchronize across Workers and enforce MREMAP_DONTUNMAP", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sharedState = createSharedExecProcessState();

  const tableA = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemA = createPrivateLookupMemory(4096);
  const ltA = createExecLookupTable({ memory: ltMemA, capacity: 4096 });
  const arenaA = createPosixExecArena({
    memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, lookupTable: ltA, sharedState, missHandlerSlot: 2,
  });

  const tableB = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemB = createPrivateLookupMemory(4096);
  const ltB = createExecLookupTable({ memory: ltMemB, capacity: 4096 });
  const arenaB = createPosixExecArena({
    memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, lookupTable: ltB, sharedState, missHandlerSlot: 2,
  });

  const buf1 = 0x01800000;
  const len1 = writeWfrgMulAdd(mem, buf1, 3, 1);
  assert.equal(arenaA.mprotect(buf1, len1, PROT_READ | PROT_EXEC), 0);
  // Worker A seals; Worker B (which never touched buf1) must get -EPERM on PROT_WRITE
  assert.equal(arenaA.sealRegion(buf1, len1, F_SEAL_WRITE), 0);
  assert.equal(arenaB.mprotect(buf1, len1, PROT_READ | PROT_WRITE), -1);

  // Worker A compiles a second unsealed region; Worker B calls mremap remotely without local instantiation
  const buf2 = 0x01810000;
  const buf3 = 0x01820000;
  const len2 = writeWfrgMulAdd(mem, buf2, 8, 2);
  assert.equal(arenaA.mprotect(buf2, len2, PROT_READ | PROT_EXEC), 0);
  assert.equal(arenaB.mremap(buf2, len2, buf3, len2 * 2, MREMAP_DONTUNMAP), -22); // size mismatch with DONTUNMAP
  assert.equal(arenaB.mremap(buf2, len2, buf3, len2, 0), 0);
  assert.equal(arenaA.execEntry(buf2), 0);
  const slotB = arenaB.resolveMiss(BigInt(buf3));
  assert.ok(slotB > 0n);
  assert.equal(tableB.get(slotB)(10n), 82n);
});

test("rewriteCallIndirect skips WasmGC typed-ref (0x63/0x64) imports and table elemType cleanly", () => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }

  // Module with WasmGC struct type 0, global import (ref null 0) = [0x63, 0x00], and internal fixed-max table 0
  const gcImportMod = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x5f, 0x00, 0x60, 1, 0x7e, 1, 0x7e]), // type 0: struct {}, type 1: (i64)->i64
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512),
      ...str("env"), ...str("gc_glob"), 0x03, 0x63, 0x00, 0x00, // global (ref null 0), const
    ]),
    ...sec(3, [1, 1]),
    ...sec(4, [1, 0x70, 0x05, 2, 2]), // table64 + max=2
    ...sec(7, [1, ...str("f"), 0x00, 0]),
    ...sec(10, [1, 4, 0x00, 0x20, 0x00, 0x0b]),
  ]);

  const rw = rewriteCallIndirect(gcImportMod, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: 4096,
    prepareTableForExec: true,
  });
  assert.equal(rw.tableUnlocked, true);
  assert.equal(rw.exportedTableName, AUTO_EXPORTED_TABLE_NAME);
  assert.ok(WebAssembly.validate(rw.wasmBytes));
});

test("Dual-Mapping W^X alias (registerExecAlias) compiles from rwAddr while binding to rxAddr", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64 });

  const rwAddr = 0x01800000;
  const rxAddr = 0x01900000;
  const mapLen = 4096;

  // Register W^X alias: rxAddr reads source bytes from rwAddr; rxAddr memory remains zeroed!
  assert.equal(arena.registerExecAlias(rxAddr, rwAddr, mapLen), 0);
  const codeLen1 = writeWfrgMulAdd(mem, rwAddr, 4, 3);
  assert.equal(arena.mmapExec(rxAddr, codeLen1, PROT_READ | PROT_EXEC), 0);

  const slot1 = arena.resolveMiss(BigInt(rxAddr));
  assert.ok(slot1 > 0n);
  assert.equal(table.get(slot1)(10n), 43n);

  // Overwrite rwAddr with v2 + clearCache(rxAddr) -> compiles latest rwAddr bytes cleanly
  const codeLen2 = writeWfrgMulAdd(mem, rwAddr, 9, 7);
  assert.equal(arena.clearCache(rxAddr, codeLen2), 0);
  const slot2 = arena.resolveMiss(BigInt(rxAddr));
  assert.ok(slot2 > 0n);
  assert.equal(table.get(slot2)(10n), 97n);

  assert.equal(arena.munmap(rxAddr, codeLen2), 0);
  assert.equal(arena.execEntry(rxAddr), 0);
});

test("WasmGC rec type group computes resolveTypeIdx accurately and executes", () => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }

  // Type section has 1 rec group containing 2 struct types, followed by 2 func types:
  //   type 0: struct {}
  //   type 1: struct { (mut i32) }
  //   type 2: (i64) -> i64
  //   type 3: (i64, i64) -> i64
  const recMod = new Uint8Array([
    ...magic,
    ...sec(1, [
      3, // 3 top-level type entries (1 rec group of 2 structs + 2 func types) => 4 defined types total!
      0x4e, 0x02,
        0x5f, 0x00, // type 0: struct {}
        0x5f, 0x01, 0x7f, 0x01, // type 1: struct { mut i32 }
      0x60, 0x01, 0x7e, 0x01, 0x7e, // type 2: (i64)->i64
      0x60, 0x02, 0x7e, 0x7e, 0x01, 0x7e, // type 3: (i64, i64)->i64
    ]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512),
      ...str("env"), ...str("table"), 0x01, 0x70, 0x04, 0x40, // table64
    ]),
    ...sec(3, [2, 2, 3]), // func 0: type 2, func 1: type 3
    ...sec(7, [2, ...str("static_fn"), 0x00, 0, ...str("call_raw"), 0x00, 1]),
    ...sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x02, 0x7e, 0x42, 0x05, 0x7c, 0x0b,
      9, 0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x02, 0x00, 0x0b,
    ]),
  ]);

  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });
  const rw = rewriteCallIndirect(recMod, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
  });
  assert.ok(WebAssembly.validate(rw.wasmBytes));

  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64, lookupTable: lt });
  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 4, 9);
  assert.equal(arena.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(inst.exports.call_raw(1n, 10n), 25n);
  assert.equal(inst.exports.call_raw(BigInt(buf), 10n), 49n);
});

test("32-bit table encodes high-bit i32.const fastCutoff and missHandlerSlot with valid s32 LEB128", () => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }

  const mod32 = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x00, 1,
      ...str("env"), ...str("table"), 0x01, 0x70, 0x00, 4,
    ]),
    ...sec(3, [1, 1]),
    ...sec(7, [1, ...str("call_raw"), 0x00, 0]),
    ...sec(10, [1, 9, 0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b]),
  ]);

  const rw = rewriteCallIndirect(mod32, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: 4096,
    fastCutoff: 0x80000000,
    missHandlerSlot: 0x80000001,
    addressType: "i32",
    tableAddressType: "i32",
  });
  assert.ok(WebAssembly.validate(rw.wasmBytes));
});

test("partial munmap preserves remaining sealedRanges, mremap relocates execAliases, and missing oldStart leaves unrelated seals intact", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sharedState = createSharedExecProcessState();
  const tableA = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const tableB = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arenaA = createPosixExecArena({ memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, sharedState });
  const arenaB = createPosixExecArena({ memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, sharedState });

  // Two entries in [0x01800000, 0x01820000), seal whole [0x01800000, 0x01820000)
  const bufA = 0x01800000;
  const lenA = writeWfrgMulAdd(mem, bufA, 2, 1);
  const bufB = 0x01810000;
  const lenB = writeWfrgMulAdd(mem, bufB, 3, 2);
  assert.equal(arenaA.mprotect(bufA, lenA, PROT_READ | PROT_EXEC), 0);
  assert.equal(arenaA.mprotect(bufB, lenB, PROT_READ | PROT_EXEC), 0);
  assert.equal(arenaA.sealRegion(bufA, 0x20000, F_SEAL_WRITE), 0);

  // Partial munmap of first 64 KiB [bufA, bufA + 0x10000) must keep [bufB, bufA + 0x20000) sealed!
  assert.equal(arenaA.munmap(bufA, 0x10000), 0);
  assert.equal(arenaB.mprotect(bufA, lenA, PROT_READ | PROT_WRITE), 0); // unmapped half is writable
  assert.equal(arenaB.mprotect(bufB, lenB, PROT_READ | PROT_WRITE), -1); // remaining half stays -EPERM!

  // Calling mremap on a non-existent oldStart must NOT corrupt bufB's sealed range
  assert.equal(arenaA.mremap(0x01808000, 0x10000, 0x01850000, 0x10000, 0), 0);
  assert.equal(arenaB.mprotect(bufB, lenB, PROT_READ | PROT_WRITE), -1);

  // Dual-mapping alias relocated via mremap keeps clearCache working at newRx
  const rwAddr = 0x01900000;
  const rxOld = 0x01910000;
  const rxNew = 0x01920000;
  assert.equal(arenaA.registerExecAlias(rxOld, rwAddr, 4096), 0);
  const cLen1 = writeWfrgMulAdd(mem, rwAddr, 5, 1);
  assert.equal(arenaA.mmapExec(rxOld, cLen1, PROT_READ | PROT_EXEC), 0);
  assert.equal(tableA.get(arenaA.resolveMiss(BigInt(rxOld)))(10n), 51n);

  assert.equal(arenaA.mremap(rxOld, cLen1, rxNew, cLen1, 0), 0);
  const cLen2 = writeWfrgMulAdd(mem, rwAddr, 7, 4);
  assert.equal(arenaA.clearCache(rxNew, cLen2), 0);
  assert.equal(tableA.get(arenaA.resolveMiss(BigInt(rxNew)))(10n), 74n);
});

test("non-shared memory64 and memory32 compile and execute WFRG cleanly without LinkError", () => {
  // 1) Non-shared memory64 (bounded & unbounded)
  const mem64Unshared = new WebAssembly.Memory({ initial: 16n, address: "i64" });
  const table64 = new WebAssembly.Table({ initial: 64n, element: "anyfunc", address: "i64" });
  const arena64 = createPosixExecArena({ memory: mem64Unshared, table: table64, baseSlot: 8, maxSlots: 32 });
  const buf64 = 0x00020000;
  const len64 = writeWfrgMulAdd(mem64Unshared, buf64, 5, 6);
  assert.equal(arena64.mprotect(buf64, len64, PROT_READ | PROT_EXEC), 0);
  assert.equal(arena64.resolveFunction(buf64)(10n), 56n);

  // 2) Non-shared memory32 + table32
  const mem32 = new WebAssembly.Memory({ initial: 8, maximum: 16 });
  const table32 = new WebAssembly.Table({ initial: 64, element: "anyfunc" });
  const arena32 = createPosixExecArena({ memory: mem32, table: table32, baseSlot: 8, maxSlots: 32 });
  const buf32 = 0x00020000;
  const wfrg32 = new Uint8Array(14 + 10);
  const dv = new DataView(wfrg32.buffer);
  dv.setUint32(0, WFRG_MAGIC, true);
  dv.setUint16(4, 1, true);
  wfrg32[6] = 1; // 1 param
  wfrg32[7] = 1; // 1 result
  wfrg32[8] = 0x7f; // i32
  wfrg32[9] = 0x7f; // i32
  dv.setUint32(10, 10, true); // bodyLen = 10
  wfrg32.set([0x00, 0x20, 0x00, 0x41, 0x04, 0x6c, 0x41, 0x09, 0x6a, 0x0b], 14);
  new Uint8Array(mem32.buffer, buf32, wfrg32.length).set(wfrg32);
  assert.equal(arena32.mprotect(buf32, wfrg32.length, PROT_READ | PROT_EXEC), 0);
  assert.equal(arena32.resolveFunction(buf32)(10), 49);
});

test("shadowTable mirrors dylink tailTable, targetTables rewrites table 1, and resolveFunction resolves all tiers", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const tailTable = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });
  const arena = createPosixExecArena({
    memory: mem,
    table,
    shadowTable: tailTable,
    baseSlot: 16,
    maxSlots: 64,
    lookupTable: lt,
    missHandlerSlot: 2,
  });
  const missTramp = createMissTrampoline((addr) => arena.resolveMiss(addr), { addressType: "i64" });
  table.set(2n, missTramp);
  tailTable.set(2n, missTramp);

  // Module with static func in table 0 & table 1, calling return_call_indirect on table 1!
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }
  const modDual = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]),
    ...sec(2, [
      3,
      ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512),
      ...str("env"), ...str("table"), 0x01, 0x70, 0x04, 0x40,
      ...str("env"), ...str("tail_table"), 0x01, 0x70, 0x04, 0x40,
    ]),
    ...sec(3, [2, 0, 1]),
    ...sec(7, [2, ...str("static_fn"), 0x00, 0, ...str("tail_call_t1"), 0x00, 1]),
    ...sec(9, [1, 0x02, 0x01, 0x42, 0x01, 0x0b, 0x00, 0x01, 0x00]), // active table 1 at offset 1
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x02, 0x7e, 0x42, 0x03, 0x7c, 0x0b,
      9, 0x00, 0x20, 0x01, 0x20, 0x00, 0x13, 0x00, 0x01, 0x0b, // return_call_indirect type=0 table=1
    ]),
  ]);

  const rw = rewriteCallIndirect(modDual, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
    targetTables: [0, 1],
    missHandlerSlot: 2,
  });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, tail_table: tailTable, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });
  table.set(1n, inst.exports.static_fn);

  // Lazy mmapExec -> resolveFunction compiles & returns callable, and tail_call_t1 resolves via table 1!
  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 7, 5);
  assert.equal(arena.mmapExec(buf, len, PROT_READ | PROT_EXEC), 0);
  const resolvedFn = arena.resolveFunction(buf);
  assert.equal(typeof resolvedFn, "function");
  assert.equal(resolvedFn(10n), 75n);
  const slot = arena.execEntry(buf);
  assert.equal(tailTable.get(BigInt(slot))(10n), 75n);
  assert.equal(inst.exports.tail_call_t1(BigInt(buf), 10n), 75n);
  assert.equal(arena.resolveFunction(1n)(10n), 23n);
  assert.equal(arena.resolveFunction(0x01890000), null); // NX returns null

  assert.equal(arena.munmap(buf, len), 0);
  assert.equal(tailTable.get(BigInt(slot)), null);
});

test("SharedArrayBuffer ring (createSharedExecSabState) coordinates Workers without sharedState and handles ring wrap", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sab = createSharedExecSabState(16); // small 16-entry ring to test wrap-around!

  const tableA = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltA = createExecLookupTable({ memory: createPrivateLookupMemory(4096), capacity: 4096, dynamicCutoff: true });
  const arenaA = createPosixExecArena({ memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, lookupTable: ltA, sharedSab: sab });

  const tableB = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltB = createExecLookupTable({ memory: createPrivateLookupMemory(4096), capacity: 4096, dynamicCutoff: true });
  const arenaB = createPosixExecArena({ memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, lookupTable: ltB, sharedSab: sab });

  // Lower cutoff & seal on Worker A -> Worker B syncs solely through SharedArrayBuffer!
  const buf = 0x01800000;
  const len = writeWfrgMulAdd(mem, buf, 4, 2);
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(arenaA.sealRegion(buf, len, F_SEAL_WRITE), 0);
  assert.equal(arenaB.mprotect(buf, len, PROT_READ | PROT_WRITE), -1); // -EPERM via SAB seal!

  // Test ring wrap-around (>16 invalidations) flushes stale local region on Worker B safely
  const buf2 = 0x01810000;
  const len2 = writeWfrgMulAdd(mem, buf2, 6, 1);
  assert.equal(arenaB.mprotect(buf2, len2, PROT_READ | PROT_EXEC), 0);
  assert.ok(arenaB.execEntry(buf2) > 0);

  for (let i = 0; i < 20; i++) {
    const tmp = 0x01820000 + i * 64;
    const tlen = writeWfrgMulAdd(mem, tmp, 2, i & 15);
    assert.equal(arenaA.mprotect(tmp, tlen, PROT_READ | PROT_EXEC), 0);
    assert.equal(arenaA.munmap(tmp, tlen), 0);
  }
  arenaB.syncWorker();
  assert.equal(arenaB.execEntry(buf2), 0); // flushed safely on ring wrap!
});

test("createBoundedModuleCache evicts LRU entries and inlineFastCheck validates + executes cleanly", () => {
  const lru = createBoundedModuleCache({ maxEntries: 3 });
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64, codeCache: lru });

  for (let i = 0; i < 5; i++) {
    const off = 0x01800000 + i * 64;
    const len = writeWfrgMulAdd(mem, off, i + 1, 1);
    assert.equal(arena.mprotect(off, len, PROT_READ | PROT_EXEC), 0);
  }
  const st = lru.stats();
  assert.equal(st.size, 3);
  assert.equal(st.evictions, 2);

  // inlineFastCheck: true mode
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }
  const mod = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512),
      ...str("env"), ...str("table"), 0x01, 0x70, 0x04, 0x40,
    ]),
    ...sec(3, [2, 0, 1]),
    ...sec(7, [2, ...str("static_fn"), 0x00, 0, ...str("call_raw"), 0x00, 1]),
    ...sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x03, 0x7e, 0x42, 0x01, 0x7c, 0x0b,
      11, 0x01, 0x01, 0x7e, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b,
    ]),
  ]);

  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096, dynamicCutoff: true });
  const rw = rewriteCallIndirect(mod, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
    dynamicFastCutoff: true,
    inlineFastCheck: true,
  });
  assert.equal(rw.inlineFastCheck, true);
  assert.ok(WebAssembly.validate(rw.wasmBytes));
  assert.ok(rw.deltaMap.length === 2 && rw.deltaMap[1].delta > 0);
  assert.equal(remapCodeOffset(rw.deltaMap, 1, rw.deltaMap[1].newCodeOffset), rw.deltaMap[1].origCodeOffset);

  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });
  const jitAddr = 0x01900000;
  const jitLen = writeWfrgMulAdd(mem, jitAddr, 8, 3);
  const inlineArena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64, lookupTable: lt });
  assert.equal(inlineArena.mprotect(jitAddr, jitLen, PROT_READ | PROT_EXEC), 0);
  assert.equal(inst.exports.call_raw(1n, 10n), 31n);
  assert.equal(inst.exports.call_raw(BigInt(jitAddr), 10n), 83n);
});

test("i64.lt_u (0x54) & i64.ge_u (0x5a) treat high-bit 64-bit pointers as unsigned, and inlineFastCheck deltaMap tracks headerDelta", () => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const sec = (id, b) => [id, ...lebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  function lebU32(n) {
    const out = [];
    let v = n >>> 0;
    do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
    return out;
  }

  const mod = new Uint8Array([
    ...magic,
    ...sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]),
    ...sec(2, [
      2,
      ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512),
      ...str("env"), ...str("table"), 0x01, 0x70, 0x04, 0x40,
    ]),
    ...sec(3, [2, 0, 1]),
    ...sec(7, [2, ...str("target_fn"), 0x00, 0, ...str("call_raw"), 0x00, 1]),
    ...sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]),
    ...sec(10, [
      2,
      10, 0x00, 0x20, 0x00, 0x42, 0x06, 0x7e, 0x42, 0x07, 0x7c, 0x0b, // target_fn(x) = x*6+7
      // call_raw with 2 nops before call_indirect (locals=0 -> headerDelta=+1):
      11, 0x00, 0x01, 0x01, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b,
    ]),
  ]);

  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });

  const highBitPtr = 0x8000_0000_0001_0000n; // negative if interpreted as signed i64!
  lt.set(highBitPtr, 1n);

  for (const inlineFastCheck of [false, true]) {
    const rw = rewriteCallIndirect(mod, {
      lookupMemoryMode: "multi-memory",
      lookupTableCapacity: lt.capacity,
      inlineFastCheck,
    });
    assert.ok(WebAssembly.validate(rw.wasmBytes));
    if (inlineFastCheck) {
      // Check headerDelta before first call_indirect site
      const firstEntry = rw.deltaMap[0];
      assert.equal(firstEntry.origCodeOffset, 1); // bodyHeaderLen
      assert.equal(remapCodeOffset(rw.deltaMap, 1, firstEntry.newCodeOffset + 1), 2);
    }
    const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
      env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
    });
    assert.equal(inst.exports.call_raw(highBitPtr, 10n), 67n);
  }
});

test("publishSabEvent replays concurrent events, late-joining Worker inherits SAB seals & MDWE, and resolveFunction normalizes 32-bit unsigned", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sab = createSharedExecSabState(16, 16);

  const tableA = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arenaA = createPosixExecArena({ memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, sharedSab: sab });
  const tableB = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arenaB = createPosixExecArena({ memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, sharedSab: sab });

  // Both Workers hold region X; Worker B also holds region Y
  const bufX = 0x01800000;
  const lenX = writeWfrgMulAdd(mem, bufX, 2, 3);
  const bufY = 0x01810000;
  const lenY = writeWfrgMulAdd(mem, bufY, 4, 5);
  assert.equal(arenaA.mprotect(bufX, lenX, PROT_READ | PROT_EXEC), 0);
  assert.equal(arenaB.mprotect(bufX, lenX, PROT_READ | PROT_EXEC), 0);
  assert.equal(arenaB.mprotect(bufY, lenY, PROT_READ | PROT_EXEC), 0);

  // Concurrent invalidation race: Worker B unmaps X (seq=1), then Worker A unmaps Y (seq=2) WITHOUT calling syncWorker() first!
  assert.equal(arenaB.munmap(bufX, lenX), 0);
  assert.equal(arenaA.munmap(bufY, lenY), 0);
  assert.equal(arenaA.execEntry(bufX), 0); // Worker A must NOT have skipped seq=1!

  // Seal + MDWE on Worker A, then late-joining Worker C attaches to sab
  const bufSeal = 0x01820000;
  const lenSeal = writeWfrgMulAdd(mem, bufSeal, 5, 1);
  assert.equal(arenaA.mprotect(bufSeal, lenSeal, PROT_READ | PROT_EXEC), 0);
  assert.equal(arenaA.sealRegion(bufSeal, lenSeal, F_SEAL_WRITE), 0);
  arenaA.setMdwe(true);

  const tableC = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const arenaC = createPosixExecArena({ memory: mem, table: tableC, baseSlot: 16, maxSlots: 64, sharedSab: sab });
  assert.equal(arenaC.mprotect(bufSeal, lenSeal, PROT_READ | PROT_WRITE), -1); // -EPERM for late-joiner!
  assert.equal(arenaC.mprotect(0x01830000, lenSeal, PROT_READ | PROT_EXEC), -13); // -EACCES via shared MDWE!

  // Relocate sealed region via mremap + trigger >16 ring-wrap invalidations -> relocated seal survives!
  const bufSealNew = 0x01840000;
  assert.equal(arenaA.mremap(bufSeal, lenSeal, bufSealNew, lenSeal, 0), 0);
  arenaA.setMdwe(false);
  for (let i = 0; i < 20; i++) {
    const tmp = 0x01850000 + i * 64;
    const tlen = writeWfrgMulAdd(mem, tmp, 2, i & 15);
    assert.equal(arenaA.mprotect(tmp, tlen, PROT_READ | PROT_EXEC), 0);
    assert.equal(arenaA.munmap(tmp, tlen), 0);
  }
  assert.equal(arenaC.mprotect(bufSealNew, lenSeal, PROT_READ | PROT_WRITE), -1);

  // resolveFunction on memory32 with signed negative i32 high-bit pointer (-2147483648 == 0x80000000)
  const mem32 = new WebAssembly.Memory({ initial: 8, maximum: 16 });
  const tbl32 = new WebAssembly.Table({ initial: 64, element: "anyfunc" });
  const lt32 = createExecLookupTable({ memory: createPrivateLookupMemory(4096), capacity: 4096 });
  const arena32 = createPosixExecArena({ memory: mem32, table: tbl32, baseSlot: 8, maxSlots: 32, lookupTable: lt32 });
  const fnMod = new WebAssembly.Instance(
    new WebAssembly.Module(
      new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f,
        0x03, 0x02, 0x01, 0x00,
        0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00,
        0x0a, 0x06, 0x01, 0x04, 0x00, 0x20, 0x00, 0x0b,
      ]),
    ),
  );
  tbl32.set(9, fnMod.exports.f);
  lt32.set(0x80000000n, 9n);
  const resolved32 = arena32.resolveFunction(-2147483648); // signed i32 representation of 0x80000000
  assert.equal(typeof resolved32, "function");
  assert.equal(resolved32(42), 42);
});
