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
  encodeWfrgBundle,
  EPERM,
  F_SEAL_WRITE,
  findCallIndirectSites,
  LOOKUP_MEMORY_IMPORT_NAME,
  MAP_FIXED_NOREPLACE,
  MREMAP_DONTUNMAP,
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

test("overflow static slots evicted from bounded L1 TLB refill O(1) via staticOverflowRanges without trapping", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 70040n, maximum: 70040n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(16);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 16, maxLoadFactor: 0.5 });
  const arena = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 32, lookupTable: lt, missHandlerSlot: 2,
  });
  table.set(2n, createMissTrampoline((addr) => arena.resolveMiss(addr), { addressType: "i64" }));

  const rw = rewriteCallIndirect(buildCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
    missHandlerSlot: 2,
  });
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });

  // Populate 24 overflow static slots (70000..70023) into a 16-slot (max 8 active) L1 table
  for (let s = 70000; s < 70024; s++) {
    table.set(BigInt(s), inst.exports.static_fn);
  }
  assert.equal(arena.registerStaticRange(70000, 24), 24);
  assert.equal(lt.stats().count, 8);
  assert.equal(lt.stats().evictions, 16);

  // Calling all 24 overflow static slots (including the 16 evicted ones) succeeds cleanly!
  for (let s = 70000; s < 70024; s++) {
    assert.equal(inst.exports.call_raw(BigInt(s), 10n), 35n);
  }
  assert.ok(arena.stats().staticTlbRefills > 0);
});

test("dynamicFastCutoff handles 100k+ static slots at fast-path speed and steps down on low-address mprotect(PROT_EXEC)", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 100010n, maximum: 100010n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(4096);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 4096, dynamicCutoff: true });
  const arena = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 64, lookupTable: lt, missHandlerSlot: 2,
  });
  table.set(2n, createMissTrampoline((addr) => arena.resolveMiss(addr), { addressType: "i64" }));

  const rw = rewriteCallIndirect(buildCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: lt.capacity,
    dynamicFastCutoff: true,
    missHandlerSlot: 2,
  });
  assert.equal(rw.dynamicFastCutoff, true);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem },
  });

  // Giant multi-.so static table growth to 100,000 slots: raises cutoff with ZERO L1 pollution!
  table.set(80000n, inst.exports.static_fn);
  arena.registerStaticRange(65536, 34464);
  assert.equal(lt.getFastCutoff(), 100000n);
  assert.equal(lt.stats().count, 0);

  assert.equal(inst.exports.call_raw(80000n, 10n), 35n);
  assert.equal(arena.stats().totalMissResolutions, 0); // hit fast path directly!

  // Now an app maps executable code at 64 KiB (0x10000 < 100000): cutoff steps down automatically!
  const buf64K = 0x10000;
  const len = writeWfrgMulAdd(mem, buf64K, 9, 1);
  assert.equal(arena.mprotect(buf64K, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(lt.getFastCutoff(), 0x10000n);
  assert.equal(inst.exports.call_raw(BigInt(buf64K), 10n), 91n);

  // Previously registered overflow static slot 80000 STILL works via O(1) miss refill!
  assert.equal(inst.exports.call_raw(80000n, 10n), 35n);
  assert.ok(arena.stats().staticTlbRefills >= 1);
});

test("multi-Worker dynamicFastCutoff broadcasts step-down and rejects shared mem0 slice", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sharedState = createSharedExecProcessState();

  const tableA = new WebAssembly.Table({ initial: 100010n, maximum: 100010n, element: "anyfunc", address: "i64" });
  const ltMemA = createPrivateLookupMemory(4096);
  const ltA = createExecLookupTable({ memory: ltMemA, capacity: 4096, dynamicCutoff: true });

  const tableB = new WebAssembly.Table({ initial: 100010n, maximum: 100010n, element: "anyfunc", address: "i64" });
  const ltMemB = createPrivateLookupMemory(4096);
  const ltB = createExecLookupTable({ memory: ltMemB, capacity: 4096, dynamicCutoff: true });

  const arenaA = createPosixExecArena({
    memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, lookupTable: ltA, sharedState, missHandlerSlot: 2,
  });
  const arenaB = createPosixExecArena({
    memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, lookupTable: ltB, sharedState, missHandlerSlot: 2,
  });
  tableA.set(2n, createMissTrampoline((addr) => arenaA.resolveMiss(addr), { addressType: "i64" }));
  tableB.set(2n, createMissTrampoline((addr) => arenaB.resolveMiss(addr), { addressType: "i64" }));

  // Verify shared-mem0 guard: a third Worker reusing ltA's exact slice MUST throw!
  const tableC = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  assert.throws(
    () => createPosixExecArena({ memory: mem, table: tableC, baseSlot: 16, maxSlots: 32, lookupTable: ltA, sharedState }),
    /share the same lookupTable slice/i,
  );

  const rw = rewriteCallIndirect(buildCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: ltA.capacity,
    dynamicFastCutoff: true,
    missHandlerSlot: 2,
  });
  const mod = new WebAssembly.Module(rw.wasmBytes);
  const instA = new WebAssembly.Instance(mod, { env: { memory: mem, table: tableA, [LOOKUP_MEMORY_IMPORT_NAME]: ltMemA } });
  const instB = new WebAssembly.Instance(mod, { env: { memory: mem, table: tableB, [LOOKUP_MEMORY_IMPORT_NAME]: ltMemB } });

  tableA.set(80000n, instA.exports.static_fn);
  tableB.set(80000n, instB.exports.static_fn);
  arenaA.registerStaticRange(65536, 34464);
  arenaB.registerStaticRange(65536, 34464);
  assert.equal(ltB.getFastCutoff(), 100000n);

  // Worker A maps code at 64 KiB -> broadcasts cutoff step-down to Worker B synchronously!
  const buf = 0x10000;
  const len = writeWfrgMulAdd(mem, buf, 4, 3);
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(ltB.getFastCutoff(), 0x10000n);
  assert.equal(instB.exports.call_raw(BigInt(buf), 10n), 43n);
  assert.equal(instB.exports.call_raw(80000n, 10n), 35n);
});

test("memoryMaxPages honoring, MREMAP_DONTUNMAP, and setVmaName in procMaps() work cleanly", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 2048n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const badArena = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 64, memoryMaxPages: 1024,
  });
  const arena = createPosixExecArena({
    memory: mem, table, baseSlot: 16, maxSlots: 64, memoryMaxPages: 2048,
  });

  const buf1 = 0x100000;
  const buf2 = 0x120000;
  const len = writeWfrgMulAdd(mem, buf1, 6, 1);
  // 1024 < 2048 triggers LinkError -> -EINVAL (-22), while 2048 succeeds
  assert.equal(badArena.mprotect(buf1, len, PROT_READ | PROT_EXEC), -22);
  assert.equal(arena.mprotect(buf1, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(arena.setVmaName(buf1, len, "jit-code-space"), 0);

  let maps = arena.procMaps();
  assert.equal(maps.length, 1);
  assert.equal(maps[0].name, "jit-code-space");

  new Uint8Array(mem.buffer, buf2, len).set(new Uint8Array(mem.buffer, buf1, len));
  assert.equal(arena.mremap(buf1, len, buf2, len, MREMAP_DONTUNMAP), 0);
  assert.equal(arena.execEntry(buf1), 0);
  assert.equal(table.get(BigInt(arena.execEntry(buf2)))(10n), 61n);
});

test("DataCount (id=12) precedes Code (id=10) and splitSlowPath toggles resolveSlowFuncIdx", () => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // Pure-import module containing DataCount (section 12, count=0) and no Code section (10)
  const modWithDataCount = new Uint8Array([
    ...magic,
    ...sec(1, [1, 0x60, 1, 0x7e, 1, 0x7e]),
    ...sec(2, [1, ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(1), ...lebU32(1)]),
    ...sec(12, [0]), // DataCount = 0
  ]);

  const rwSplit = rewriteCallIndirect(modWithDataCount, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: 4096,
    splitSlowPath: true,
  });
  assert.equal(rwSplit.splitSlowPath, true);
  assert.equal(rwSplit.resolveSlowFuncIdx, rwSplit.resolveFuncIdx + 1);
  // Must validate cleanly in V8 (Code section 10 MUST follow DataCount section 12!)
  assert.ok(new WebAssembly.Module(rwSplit.wasmBytes) instanceof WebAssembly.Module);

  const rwMono = rewriteCallIndirect(modWithDataCount, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: 4096,
    splitSlowPath: false,
  });
  assert.equal(rwMono.splitSlowPath, false);
  assert.equal(rwMono.resolveSlowFuncIdx, -1);
  assert.ok(new WebAssembly.Module(rwMono.wasmBytes) instanceof WebAssembly.Module);
});

test("O(1)/O(log N) indexing scales smoothly to 10,000 independent executable regions", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 10200n, maximum: 10200n, element: "anyfunc", address: "i64" });
  const ltMem = createPrivateLookupMemory(16384);
  const lt = createExecLookupTable({ memory: ltMem, capacity: 16384, maxLoadFactor: 0.7 });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 10100, lookupTable: lt });

  // Write identical WFRG body across 10,000 independent regions so cache hits keep compile fast
  const baseStart = 0x100000;
  for (let i = 0; i < 10000; i++) {
    const addr = baseStart + i * 64;
    const len = writeWfrgMulAdd(mem, addr, 3, 7);
    assert.equal(arena.mprotect(addr, len, PROT_READ | PROT_EXEC), 0);
  }
  assert.equal(arena.stats().activeRegions, 10000);
  assert.equal(arena.execEntry(baseStart + 9876 * 64) > 0, true);
  assert.equal(arena.resolveMiss(baseStart + 5432 * 64) > 0n, true);
  assert.equal(arena.procMaps().length, 10000);

  // Partial range teardown across [5000..5100)
  assert.equal(arena.mprotect(baseStart + 5000 * 64, 100 * 64, PROT_READ | PROT_WRITE), 0);
  assert.equal(arena.stats().activeRegions, 9900);
});

test("createMissTrampoline normalizes signed i32/i64 high-bit addresses as unsigned", () => {
  const seen32 = [];
  const tramp32 = createMissTrampoline((addr) => {
    seen32.push(addr);
    return 42n;
  }, { addressType: "i32" });
  assert.equal(tramp32(-2147483648), 42); // 0x80000000 passed as signed i32
  assert.deepEqual(seen32, [0x80000000n]);

  const seen64 = [];
  const tramp64 = createMissTrampoline((addr) => {
    seen64.push(addr);
    return 99n;
  }, { addressType: "i64" });
  assert.equal(tramp64(-1n), 99n); // 0xffffffffffffffffn passed as signed -1n
  assert.deepEqual(seen64, [0xffffffffffffffffn]);
});

test("cross-Worker remote munmap shoots down Worker A and prunes sharedState.invalidations", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const sharedState = createSharedExecProcessState();
  const tableA = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemA = createPrivateLookupMemory(4096);
  const ltA = createExecLookupTable({ memory: ltMemA, capacity: 4096 });

  const tableB = new WebAssembly.Table({ initial: 128n, maximum: 128n, element: "anyfunc", address: "i64" });
  const ltMemB = createPrivateLookupMemory(4096);
  const ltB = createExecLookupTable({ memory: ltMemB, capacity: 4096 });

  const arenaA = createPosixExecArena({
    memory: mem, table: tableA, baseSlot: 16, maxSlots: 64, lookupTable: ltA, sharedState,
  });
  const arenaB = createPosixExecArena({
    memory: mem, table: tableB, baseSlot: 16, maxSlots: 64, lookupTable: ltB, sharedState,
  });

  const rw = rewriteCallIndirect(buildCallerWasm64(), {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: ltA.capacity,
  });
  const instA = new WebAssembly.Instance(new WebAssembly.Module(rw.wasmBytes), {
    env: { memory: mem, table: tableA, [LOOKUP_MEMORY_IMPORT_NAME]: ltMemA },
  });

  const buf = 0x100000;
  const len = writeWfrgMulAdd(mem, buf, 4, 1);
  assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
  assert.equal(instA.exports.call_raw(BigInt(buf), 10n), 41n);

  // Worker B has NEVER called `buf`, yet calls munmap(buf, len): MUST shoot down Worker A!
  assert.equal(arenaB.munmap(buf, len), 0);
  assert.equal(arenaA.execEntry(buf), 0);
  assert.throws(() => instA.exports.call_raw(BigInt(buf), 10n), /table|function|null|index/i);

  // 100 churns across A & B must leave sharedState.invalidations pruned to 0!
  for (let i = 0; i < 100; i++) {
    assert.equal(arenaA.mprotect(buf, len, PROT_READ | PROT_EXEC), 0);
    assert.equal(arenaB.munmap(buf, len), 0);
  }
  assert.equal(sharedState.invalidations.length, 0);
});

test("partial WFRG v2 bundle hole returns execEntry=0 and allows MAP_FIXED_NOREPLACE", () => {
  const mem = new WebAssembly.Memory({ initial: 512n, maximum: 512n, shared: true, address: "i64" });
  const table = new WebAssembly.Table({ initial: 256n, maximum: 256n, element: "anyfunc", address: "i64" });
  const arena = createPosixExecArena({ memory: mem, table, baseSlot: 16, maxSlots: 128 });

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
  const base = 0x100000;
  new Uint8Array(mem.buffer, base, bundle.byteLength).set(bundle);
  assert.equal(arena.mprotect(base, bundle.byteLength, PROT_READ | PROT_EXEC), 0);

  // Unmap entries 10..15
  assert.equal(arena.munmap(base + 10 * 64, 6 * 64), 0);
  assert.equal(arena.execEntry(base + 10 * 64), 0);
  // Hole is free: MAP_FIXED_NOREPLACE succeeds (0), while live entry 9 still returns -EEXIST (-17)
  assert.equal(arena.mmapExec(base + 10 * 64, 6 * 64, PROT_READ | PROT_EXEC, MAP_FIXED_NOREPLACE), 0);
  assert.equal(arena.mmapExec(base + 9 * 64, 64, PROT_READ | PROT_EXEC, MAP_FIXED_NOREPLACE), -17);
});

test("WasmGC multi-byte valtype (0x63/0x64) in locals, blocktype, and select t* decodes cleanly", () => {
  // Function body:
  //   locals: 1 group: count=1, valtype=(ref null ht=0x11) -> [0x01, 0x01, 0x63, 0x11]
  //   block (ref 0x11) ... end -> [0x02, 0x64, 0x11, 0x01, 0x0b]
  //   select [(ref 0x11)] -> [0x1c, 0x01, 0x64, 0x11]
  //   call_indirect type=0 table=0 -> [0x11, 0x00, 0x00]
  //   end -> [0x0b]
  const body = new Uint8Array([
    0x01, 0x01, 0x63, 0x11,
    0x02, 0x64, 0x11, 0x01, 0x0b,
    0x1c, 0x01, 0x64, 0x11,
    0x11, 0x00, 0x00,
    0x0b,
  ]);
  // Manual instrStart check via skipLocals behavior: site MUST be at offset 13 (not 2 or 3 or 6 or 12!)
  assert.deepEqual(findCallIndirectSites(body, 4), [13]);
});

test("tableless module with missHandlerSlot > 0 rewrites and validates cleanly in V8", () => {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const tablelessMod = new Uint8Array([
    ...magic,
    ...sec(1, [1, 0x60, 1, 0x7e, 1, 0x7e]),
    ...sec(2, [1, ...str("env"), ...str("memory"), 0x02, 0x07, ...lebU32(1), ...lebU32(1)]),
    ...sec(3, [1, 0]),
    ...sec(7, [1, ...str("id"), 0x00, 0]),
    ...sec(10, [1, 4, 0x00, 0x20, 0x00, 0x0b]),
  ]);
  const rw = rewriteCallIndirect(tablelessMod, {
    lookupMemoryMode: "multi-memory",
    lookupTableCapacity: 4096,
    missHandlerSlot: 2,
  });
  assert.ok(new WebAssembly.Module(rw.wasmBytes) instanceof WebAssembly.Module);
});
