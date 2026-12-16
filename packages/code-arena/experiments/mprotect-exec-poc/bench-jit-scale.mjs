// SPDX-License-Identifier: MIT
import { createGeneratedCodeImports } from "../../src/generated-code-imports.js";
import { createPersistentCodeCache } from "../../src/persistent-code-cache.js";
import { LOOKUP_MEMORY_IMPORT_NAME, rewriteCallIndirect } from "./call-indirect-rewriter.mjs";
import {
  createExecLookupTable,
  createPrivateLookupMemory,
  DEFAULT_FAST_CUTOFF,
} from "./exec-lookup-table.mjs";
import { encodeWfrgBundle, WFRG_MAGIC } from "./fragment-packer.mjs";
import { createPosixExecArena, PROT_EXEC, PROT_READ, PROT_WRITE } from "./posix-exec-arena.mjs";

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

function lebS64(value) {
  let v = BigInt(value);
  const out = [];
  while (true) {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    const done = (v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0);
    if (!done) b |= 0x80;
    out.push(b);
    if (done) break;
  }
  return out;
}

function encodeSection(id, body) {
  return new Uint8Array([id, ...lebU32(body.length), ...body]);
}

function nameBytes(s) {
  const b = new TextEncoder().encode(s);
  return [...lebU32(b.length), ...b];
}

function buildBenchWasmModule(funcCount = 1) {
  const magic = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  // Types:
  //   0: (i64)->i64
  //   1: (i64 fnPtr, i32 iters)->i64
  const types = encodeSection(1, [
    2,
    0x60, 1, 0x7e, 1, 0x7e,
    0x60, 2, 0x7e, 0x7f, 1, 0x7e,
  ]);
  // Imports: env.memory (shared memory64), env.table (table64 funcref)
  const imports = encodeSection(2, [
    2,
    ...nameBytes("env"), ...nameBytes("memory"), 0x02, 0x07, ...lebU32(512), ...lebU32(1024),
    ...nameBytes("env"), ...nameBytes("table"), 0x01, 0x70, 0x04, ...lebU32(1),
  ]);

  const funcTypes = [0, 1];
  for (let i = 2; i < funcCount; i++) funcTypes.push(0);
  const funcs = encodeSection(3, [...lebU32(funcTypes.length), ...funcTypes.map((t) => lebU32(t)).flat()]);

  const exports = encodeSection(7, [
    2,
    ...nameBytes("static_target"), 0x00, 0,
    ...nameBytes("bench_loop"), 0x00, 1,
  ]);

  // elem: put func 0 in table slot 1
  const elem = encodeSection(9, [
    1,
    0x00, 0x42, 0x01, 0x0b, // table 0, i64.const 1
    0x01, 0x00,
  ]);

  // func 0: static target f(x) = x * 3 + 7
  const staticBody = [0x00, 0x20, 0x00, 0x42, 0x03, 0x7e, 0x42, 0x07, 0x7c, 0x0b];
  // func 1: bench_loop(i64 fnPtr, i32 iters) -> i64
  const loopBody = [
    0x02, 0x01, 0x7e, 0x01, 0x7f,
    0x03, 0x40,
      0x20, 0x02,
      0x20, 0x03, 0xad, // i64.extend_i32_u
      0x20, 0x00, // fnPtr
      0x11, 0x00, 0x00, // call_indirect type 0, table 0
      0x7c, // i64.add
      0x21, 0x02,
      0x20, 0x03, 0x41, 0x01, 0x6a, 0x22, 0x03,
      0x20, 0x01, 0x49,
      0x0d, 0x00,
    0x0b,
    0x20, 0x02,
    0x0b,
  ];
  const fillerBody = new Array(256).fill(0x01); // nop padding
  const fillerFunc = [0x00, ...fillerBody, 0x20, 0x00, 0x0b];

  const codeParts = [
    ...lebU32(funcTypes.length),
    ...lebU32(staticBody.length), ...staticBody,
    ...lebU32(loopBody.length), ...loopBody,
  ];
  for (let i = 2; i < funcCount; i++) {
    codeParts.push(...lebU32(fillerFunc.length), ...fillerFunc);
  }
  const code = encodeSection(10, codeParts);

  const total = magic.length + types.length + imports.length + funcs.length + exports.length + elem.length + code.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const s of [magic, types, imports, funcs, exports, elem, code]) {
    out.set(s, off);
    off += s.length;
  }
  return out;
}

function writeWfrgV1(mem, offset, mulConst, addConst) {
  const body = [0x00, 0x20, 0x00, ...[0x42, ...lebS64(mulConst)], 0x7e, ...[0x42, ...lebS64(addConst)], 0x7c, 0x0b];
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

// Setup 64 MiB shared memory64 + 64K-entry (1 MiB) linear lookup table at 0x100000
const mem = new WebAssembly.Memory({ initial: 1024n, maximum: 1024n, shared: true, address: "i64" });
const table = new WebAssembly.Table({ initial: 20480n, maximum: 20480n, element: "anyfunc", address: "i64" });
const lookupTable = createExecLookupTable({
  memory: mem,
  baseOffset: 0x100000,
  capacity: 65536,
  fastCutoff: DEFAULT_FAST_CUTOFF,
});
const cache = createPersistentCodeCache({ maxEntries: 4096 });
const arena = createPosixExecArena({
  memory: mem,
  table,
  baseSlot: 16,
  maxSlots: 20000,
  codeCache: cache,
  lookupTable,
});

// 1. 10 MiB synthetic module rewrite vs AOT skip
const largeMod = buildBenchWasmModule(39000); // ~10 MiB
const rw0 = process.hrtime.bigint();
const rwRes = rewriteCallIndirect(largeMod, {
  lookupTableBase: lookupTable.baseOffset,
  lookupTableCapacity: lookupTable.capacity,
  fastCutoff: lookupTable.fastCutoff,
});
const rw1 = process.hrtime.bigint();
const skip0 = process.hrtime.bigint();
const skipRes = rewriteCallIndirect(rwRes.wasmBytes, {
  lookupTableBase: lookupTable.baseOffset,
  lookupTableCapacity: lookupTable.capacity,
});
const skip1 = process.hrtime.bigint();
console.log(
  `REWRITE_10MB_MS=${(Number(rw1 - rw0) / 1e6).toFixed(2)} bytes=${(largeMod.byteLength / (1024 * 1024)).toFixed(2)}MiB funcs=${rwRes.totalFunctions} sites=${rwRes.rewrittenSites}`,
);
console.log(
  `AOT_SKIP_10MB_MS=${(Number(skip1 - skip0) / 1e6).toFixed(3)} alreadyInstrumented=${skipRes.alreadyInstrumented}`,
);

// 2. Call-path microbenchmark: uninstrumented static vs rewritten static vs rewritten raw-addr (mem0 & memory 1) vs JS invoke
const rawSmall = buildBenchWasmModule(2);
const rwSmall = rewriteCallIndirect(rawSmall, {
  lookupTableBase: lookupTable.baseOffset,
  lookupTableCapacity: lookupTable.capacity,
  fastCutoff: lookupTable.fastCutoff,
});
const ltMem1 = createPrivateLookupMemory(65536);
const lookupTableM1 = createExecLookupTable({
  memory: ltMem1,
  capacity: 65536,
  fastCutoff: DEFAULT_FAST_CUTOFF,
});
const rwSmallM1 = rewriteCallIndirect(rawSmall, {
  lookupMemoryMode: "multi-memory",
  lookupTableCapacity: lookupTableM1.capacity,
  fastCutoff: lookupTableM1.fastCutoff,
});
const rwSmallInline = rewriteCallIndirect(rawSmall, {
  lookupTableBase: lookupTable.baseOffset,
  lookupTableCapacity: lookupTable.capacity,
  fastCutoff: lookupTable.fastCutoff,
  inlineFastCheck: true,
});
const plainInst = new WebAssembly.Instance(new WebAssembly.Module(rawSmall), { env: { memory: mem, table } });
const rwInst = new WebAssembly.Instance(new WebAssembly.Module(rwSmall.wasmBytes), { env: { memory: mem, table } });
const rwInstM1 = new WebAssembly.Instance(new WebAssembly.Module(rwSmallM1.wasmBytes), {
  env: { memory: mem, table, [LOOKUP_MEMORY_IMPORT_NAME]: ltMem1 },
});
const rwInstInline = new WebAssembly.Instance(new WebAssembly.Module(rwSmallInline.wasmBytes), {
  env: { memory: mem, table },
});

const jitAddr = 0x02000000; // >= 16 MiB fastCutoff
const jitLen = writeWfrgV1(mem, jitAddr, 3, 7);
if (arena.mprotect(jitAddr, jitLen, PROT_READ | PROT_EXEC) !== 0) throw new Error("mprotect failed");
lookupTableM1.set(jitAddr, arena.execEntry(jitAddr));

const hostMod = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x06, 0x01, 0x60, 0x01, 0x7e, 0x01, 0x7e,
  0x02, 0x33, 0x02,
    0x03, 0x65, 0x6e, 0x76, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x07, 0x00, 0x80, 0x08,
    0x03, 0x65, 0x6e, 0x76, 0x19, 0x5f, 0x5f, 0x69, 0x6e, 0x64, 0x69, 0x72, 0x65, 0x63, 0x74,
    0x5f, 0x66, 0x75, 0x6e, 0x63, 0x74, 0x69, 0x6f, 0x6e, 0x5f, 0x74, 0x61, 0x62, 0x6c, 0x65,
    0x01, 0x70, 0x04, 0x00,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x06, 0x01, 0x02, 0x62, 0x30, 0x00, 0x00,
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x42, 0x07, 0x7c, 0x0b,
]);
const modOff = 0x01800000;
new Uint8Array(mem.buffer, modOff, hostMod.byteLength).set(hostMod);
const hostAdapter = createGeneratedCodeImports({ memory: mem, helpers: {}, maxSlots: 8, maxBytes: 4096, maxArenas: 1 });
const hostApi = hostAdapter.imports.wasm_code_arena;
const arenaId = hostApi.create();
const genMask = hostApi.publish(arenaId, 0, BigInt(modOff), BigInt(hostMod.byteLength), 1);
if (genMask === 0n) throw new Error("hostApi.publish failed");

// Warmup
plainInst.exports.bench_loop(1n, 50000);
rwInst.exports.bench_loop(1n, 50000);
rwInst.exports.bench_loop(BigInt(jitAddr), 50000);
rwInstM1.exports.bench_loop(BigInt(jitAddr), 50000);
rwInstInline.exports.bench_loop(1n, 50000);
rwInstInline.exports.bench_loop(BigInt(jitAddr), 50000);
for (let i = 0; i < 10000; i++) hostApi.invoke(arenaId, 0, 0, BigInt(i));

const ITERS = 5000000;
const tP0 = process.hrtime.bigint();
const sumPlain = plainInst.exports.bench_loop(1n, ITERS);
const tP1 = process.hrtime.bigint();

const tS0 = process.hrtime.bigint();
const sumStatic = rwInst.exports.bench_loop(1n, ITERS);
const tS1 = process.hrtime.bigint();

const tD0 = process.hrtime.bigint();
const sumDyn = rwInst.exports.bench_loop(BigInt(jitAddr), ITERS);
const tD1 = process.hrtime.bigint();

const tM0 = process.hrtime.bigint();
const sumDynM1 = rwInstM1.exports.bench_loop(BigInt(jitAddr), ITERS);
const tM1 = process.hrtime.bigint();

const tI0 = process.hrtime.bigint();
const sumInlineStatic = rwInstInline.exports.bench_loop(1n, ITERS);
const tI1 = process.hrtime.bigint();

const tID0 = process.hrtime.bigint();
const sumInlineDyn = rwInstInline.exports.bench_loop(BigInt(jitAddr), ITERS);
const tID1 = process.hrtime.bigint();

const H_ITERS = 1000000;
const tH0 = process.hrtime.bigint();
let sumHost = 0n;
for (let i = 0; i < H_ITERS; i++) sumHost += hostApi.invoke(arenaId, 0, 0, BigInt(i));
const tH1 = process.hrtime.bigint();

const plainNs = Number(tP1 - tP0) / ITERS;
const staticNs = Number(tS1 - tS0) / ITERS;
const dynNs = Number(tD1 - tD0) / ITERS;
const dynM1Ns = Number(tM1 - tM0) / ITERS;
const inlineStaticNs = Number(tI1 - tI0) / ITERS;
const inlineDynNs = Number(tID1 - tID0) / ITERS;
const hostNs = Number(tH1 - tH0) / H_ITERS;

console.log(`PLAIN_STATIC_CALL_INDIRECT_NS=${plainNs.toFixed(2)} sum=${sumPlain}`);
console.log(`REWRITTEN_STATIC_FASTPATH_NS=${staticNs.toFixed(2)} overhead=${(staticNs - plainNs).toFixed(2)}ns sum=${sumStatic}`);
console.log(`INLINE_FASTCHECK_STATIC_NS=${inlineStaticNs.toFixed(2)} overhead=${(inlineStaticNs - plainNs).toFixed(2)}ns sum=${sumInlineStatic}`);
console.log(`REWRITTEN_RAW_ADDR_MEM0_NS=${dynNs.toFixed(2)} speedup_vs_js=${(hostNs / dynNs).toFixed(2)}x sum=${sumDyn}`);
console.log(`INLINE_FASTCHECK_RAW_MEM0_NS=${inlineDynNs.toFixed(2)} speedup_vs_js=${(hostNs / inlineDynNs).toFixed(2)}x sum=${sumInlineDyn}`);
console.log(`REWRITTEN_RAW_ADDR_MEM1_NS=${dynM1Ns.toFixed(2)} speedup_vs_js=${(hostNs / dynM1Ns).toFixed(2)}x sum=${sumDynM1}`);
console.log(`JS_HOST_INVOKE_NS=${hostNs.toFixed(2)} sum=${sumHost}`);

// 3. Multi-entry bundle vs single-entry compile (1024 unique functions)
const singleArena = createPosixExecArena({ memory: mem, table, baseSlot: 100, maxSlots: 2048 });
const s0 = process.hrtime.bigint();
for (let i = 0; i < 1024; i++) {
  const off = 0x02100000 + i * 64;
  const len = writeWfrgV1(mem, off, i + 1, i + 3);
  if (singleArena.mprotect(off, len, PROT_READ | PROT_EXEC) !== 0) throw new Error("single mprotect failed");
}
const s1 = process.hrtime.bigint();
const singleStats = singleArena.stats();
singleArena.resetForExec();

const bundleStart = process.hrtime.bigint();
for (let b = 0; b < 4; b++) {
  const entries = [];
  for (let j = 0; j < 256; j++) {
    const id = b * 256 + j;
    entries.push({
      offset: j * 64,
      params: [0x7e],
      results: [0x7e],
      body: new Uint8Array([0x00, 0x20, 0x00, 0x42, ...lebS64(id + 1), 0x7e, 0x42, ...lebS64(id + 3), 0x7c, 0x0b]),
    });
  }
  const bundle = encodeWfrgBundle(entries);
  const base = 0x02200000 + b * 65536;
  new Uint8Array(mem.buffer, base, bundle.byteLength).set(bundle);
  if (arena.mprotect(base, bundle.byteLength, PROT_READ | PROT_EXEC) !== 0) throw new Error("bundle mprotect failed");
}
const bundleEnd = process.hrtime.bigint();
const singleMs = Number(s1 - s0) / 1e6;
const bundleMs = Number(bundleEnd - bundleStart) / 1e6;
console.log(
  `COMPILE_1024_SINGLE_MS=${singleMs.toFixed(2)} instances=${singleStats.totalInstances} | BUNDLE_4x256_MS=${bundleMs.toFixed(2)} instances=4 speedup=${(singleMs / bundleMs).toFixed(2)}x`,
);

// 4. 16,384 active JIT functions in 64K lookup table
arena.resetForExec();
const activeAddrs = [];
for (let b = 0; b < 64; b++) {
  const entries = [];
  const base = 0x02400000 + b * 65536;
  for (let j = 0; j < 256; j++) {
    const id = b * 256 + j;
    const off = j * 64;
    activeAddrs.push(BigInt(base + off));
    entries.push({
      offset: off,
      params: [0x7e],
      results: [0x7e],
      body: new Uint8Array([0x00, 0x20, 0x00, 0x42, ...lebS64((id % 97) + 1), 0x7e, 0x42, ...lebS64(id), 0x7c, 0x0b]),
    });
  }
  const bundle = encodeWfrgBundle(entries);
  new Uint8Array(mem.buffer, base, bundle.byteLength).set(bundle);
  if (arena.mprotect(base, bundle.byteLength, PROT_READ | PROT_EXEC) !== 0) throw new Error("16k bundle failed");
}
const ltStats = lookupTable.stats();
const scaleAddr = activeAddrs[12345];
rwInst.exports.bench_loop(scaleAddr, 50000);
const sc0 = process.hrtime.bigint();
const scaleSum = rwInst.exports.bench_loop(scaleAddr, 2000000);
const sc1 = process.hrtime.bigint();
console.log(
  `SCALE_16K_ACTIVE_NS=${(Number(sc1 - sc0) / 2000000).toFixed(2)} active=${ltStats.count} load=${ltStats.loadFactor.toFixed(2)} maxProbeDist=${ltStats.maxProbeDist} sum=${scaleSum}`,
);

// 5. 10,000-cycle zero-tombstone lookup table churn
const ch0 = process.hrtime.bigint();
for (let i = 0; i < 10000; i++) {
  const a = BigInt(0x03000000 + (i % 1024) * 64);
  lookupTable.delete(a);
  lookupTable.set(a + 0x1000000n, i + 1);
  lookupTable.delete(a + 0x1000000n);
  lookupTable.set(a, i + 1);
}
const ch1 = process.hrtime.bigint();
const chStats = lookupTable.stats();
console.log(
  `CHURN_10K_LOOKUP_MS=${(Number(ch1 - ch0) / 1e6).toFixed(2)} count=${chStats.count} maxProbeDist=${chStats.maxProbeDist}`,
);

hostAdapter.close();
cache.close();
