// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { packExecutablePayload, WFRG_MAGIC } from "./fragment-packer.mjs";
import {
  createPosixExecArena,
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

test("worker-provider exposes wasm_exec_mem_v1, handles mprotect/munmap syscalls with baseSlot offset, and retires", () => {
  assert.deepEqual(workerImportFunctions, [
    { module: "wasm_exec_mem_v1", name: "exec_entry", parameters: [0x7e], results: [0x7e] },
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
  const slot = Number(inst.imports.wasm_exec_mem_v1.exec_entry(BigInt(buf)));
  assert.ok(slot >= 9);
  assert.equal(table.get(1), dummyFn);
  assert.equal(typeof table.get(slot), "function");
  inst.onSyscall(215, BigInt(buf), 4096n, 0n, 0n);
  assert.equal(inst.imports.wasm_exec_mem_v1.exec_entry(BigInt(buf)), 0n);
  inst.retire();
});
