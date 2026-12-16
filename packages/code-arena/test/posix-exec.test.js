// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_EXPORTED_TABLE_NAME,
  createExecLookupTable,
  createMissTrampoline,
  createPosixExecArena,
  createPrivateLookupMemory,
  createSharedExecProcessState,
  DEFAULT_FAST_CUTOFF,
  EACCES,
  EPERM,
  F_SEAL_WRITE,
  LOOKUP_MEMORY_IMPORT_NAME,
  PROT_EXEC,
  PROT_READ,
  PROT_WRITE,
  rewriteCallIndirect,
  VM_MMAP_MIN_ADDR,
  WFRG_MAGIC,
} from "../src/posix-exec.js";

function lebU32(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sec(id, body) {
  return [id, ...lebU32(body.length), ...body];
}

function str(s) {
  const b = new TextEncoder().encode(s);
  return [...lebU32(b.length), ...b];
}

function writeWfrgMulAdd(mem, offset, mulConst, addConst) {
  const body = [0x00, 0x20, 0x00, 0x42, mulConst & 0x3f, 0x7e, 0x42, addConst & 0x3f, 0x7c, 0x0b];
  const u8 = new Uint8Array(mem.buffer);
  const view = new DataView(mem.buffer);
  view.setUint32(offset, WFRG_MAGIC, true);
  view.setUint16(offset + 4, 1, true);
  u8[offset + 6] = 1;
  u8[offset + 7] = 1;
  u8[offset + 8] = 0x7e;
  u8[offset + 9] = 0x7e;
  view.setUint32(offset + 10, body.length, true);
  u8.set(body, offset + 14);
  return 14 + body.length;
}

function buildCallerWasm64({ exportTableOnly = false } = {}) {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const types = sec(1, [2, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 2, 0x7e, 0x7e, 1, 0x7e]);
  const imports = exportTableOnly
    ? sec(2, [1, ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512)])
    : sec(2, [
        2,
        ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(512),
        ...str("env"), ...str("table"), 0x01, 0x70, 0x04, ...lebU32(1),
      ]);
  const tableSec = exportTableOnly ? sec(4, [1, 0x70, 0x05, 2, 2]) : [];
  const funcs = sec(3, [2, 0, 1]);
  const exports = sec(7, [2, ...str("static_fn"), 0x00, 0, ...str("call_raw"), 0x00, 1]);
  const elem = sec(9, [1, 0x00, 0x42, 0x01, 0x0b, 0x01, 0x00]);
  const code = sec(10, [
    2,
    10, 0x00, 0x20, 0x00, 0x42, 0x03, 0x7e, 0x42, 0x05, 0x7c, 0x0b,
    9, 0x00, 0x20, 0x01, 0x20, 0x00, 0x11, 0x00, 0x00, 0x0b,
  ]);
  return new Uint8Array([...magic, ...types, ...imports, ...funcs, ...tableSec, ...exports, ...elem, ...code]);
}

test("posix-exec aligns fastCutoff with Linux VM_MMAP_MIN_ADDR (64 KiB) and supports overflow static slots", () => {
  assert.equal(VM_MMAP_MIN_ADDR, 65536);
  assert.equal(DEFAULT_FAST_CUTOFF, 65536);

  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 66000n, maximum: 66000n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096 });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 64, lookupTable: lt });

  const rw = rewriteCallIndirect(buildCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
  });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });

  // < 64 KiB -> -EACCES (-13)
  const lowAddr = 0x8000;
  const lowLen = writeWfrgMulAdd(mem, lowAddr, 2, 1);
  assert.equal(arena.mprotect(lowAddr, lowLen, PROT_READ | PROT_EXEC), EACCES);

  // 1 MiB (>= 64 KiB) -> executes cleanly
  const oneMiB = 0x100000;
  const okLen = writeWfrgMulAdd(mem, oneMiB, 5, 4);
  assert.equal(arena.mprotect(oneMiB, okLen, PROT_READ | PROT_EXEC), 0);
  assert.equal(inst.exports.call_raw(BigInt(oneMiB), 10n), 54n);

  // Overflow static slot >= 65536 via registerStaticRange
  table.set(65540n, inst.exports.static_fn);
  assert.equal(arena.registerStaticRange(65535, 6), 5);
  assert.equal(inst.exports.call_raw(65540n, 10n), 35n);
});

test("posix-exec prepareTableForExec unlocks fixed table 0 and supports mem0 + multi-memory + fork/shootdown/seal", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const rw = rewriteCallIndirect(buildCallerWasm64({ exportTableOnly: true }), {
    lookupTableBase: 0x20000,
    lookupTableCapacity: 4096,
    prepareTableForExec: true,
    missHandlerSlot: 2,
  });
  assert.equal(rw.tableUnlocked, true);
  assert.equal(rw.exportedTableName, AUTO_EXPORTED_TABLE_NAME);

  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), { env: { memory: mem } });
  const table = inst.exports[AUTO_EXPORTED_TABLE_NAME];
  table.grow(64n);

  const sharedState = createSharedExecProcessState();
  const lt = createExecLookupTable({ memory: mem, baseOffset: 0x20000, capacity: 4096, maxLoadFactor: 0.5 });
  const arenaA = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 32, lookupTable: lt, sharedState, missHandlerSlot: 2,
  });
  table.set(2n, createMissTrampoline((addr) => arenaA.resolveMiss(addr), { addressType: "i64" }));

  const buf = 0x100000;
  const len = writeWfrgMulAdd(mem, buf, 7, 2);
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(inst.exports.call_raw(BigInt(buf), 10n), 72n);

  // Fork inheritance
  const childTable = new WebAssembly.Table({ initial: 64n, maximum: 64n, element: "anyfunc", address: "i64" });
  const childArena = arenaA.cloneForForkChild({ table: childTable });
  assert.equal(childArena.stats().totalCompiles, 0);
  assert.equal(childTable.get(BigInt(childArena.execEntry(buf)))(10n), 72n);

  // Seal against PROT_WRITE
  assert.equal(arenaA.sealRegion(buf, len, F_SEAL_WRITE), 0);
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_WRITE), EPERM);
});
