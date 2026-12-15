// SPDX-License-Identifier: MIT
import { createGeneratedCodeImports } from "../../src/GeneratedCodeImports.mjs";
import { createPersistentCodeCache } from "../../src/PersistentCodeCache.mjs";
import { packExecutablePayload, WFRG_MAGIC } from "./fragment-packer.mjs";
import {
  createPosixExecArena,
  PROT_EXEC,
  PROT_READ,
  PROT_WRITE,
} from "./posix-exec-arena.mjs";

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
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

function buildWasmCallerAndLoop() {
  const name = (s) => [s.length, ...new TextEncoder().encode(s)];
  const sec = (id, b) => [id, b.length, ...b];
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const types = sec(1, [
    2,
    0x60, 1, 0x7e, 1, 0x7e, // type 0: (i64)->i64
    0x60, 2, 0x7f, 0x7f, 1, 0x7e, // type 1: (i32 slot, i32 iters)->i64
  ]);
  const imports = sec(2, [1, ...name("env"), ...name("table"), 0x01, 0x70, 0x00, 1]);
  const funcs = sec(3, [1, 1]);
  const exports = sec(7, [1, ...name("bench_loop"), 0x00, 0]);
  // local 2: i64 acc = 0; local 3: i32 i = 0
  const body = [
    0x02, 0x01, 0x7e, 0x01, 0x7f,
    0x03, 0x40, // loop
    0x20, 0x02, // local.get 2 (acc)
    0x20, 0x03, 0xad, // local.get 3 -> i64.extend_i32_u
    0x20, 0x00, // local.get 0 (slot)
    0x11, 0x00, 0x00, // call_indirect type 0
    0x7c, // i64.add
    0x21, 0x02, // local.set 2
    0x20, 0x03, 0x41, 0x01, 0x6a, 0x22, 0x03, // i = i + 1
    0x20, 0x01, 0x49, // i < iters
    0x0d, 0x00, // br_if loop
    0x0b, // end loop
    0x20, 0x02, // return acc
    0x0b,
  ];
  const code = sec(10, [1, body.length, ...body]);
  return new WebAssembly.Module(new Uint8Array([...magic, ...types, ...imports, ...funcs, ...exports, ...code]));
}

const mem = new WebAssembly.Memory({ initial: 2n, maximum: 4n, shared: true, address: "i64" });
const table = new WebAssembly.Table({ initial: 64, maximum: 64, element: "anyfunc" });
const cache = createPersistentCodeCache({ maxEntries: 128 });
const arena = createPosixExecArena({ memory: mem, table, maxSlots: 32, codeCache: cache });

// 1. Cold vs Fragment vs Cached compile latency
const coldWfrgUs = [];
const coldWasmUs = [];
const warmCacheUs = [];

for (let i = 0; i < 50; i++) {
  const len = writeWfrgMulAdd(mem, 4096, (i % 7) + 1, (i % 11) + 1);
  const raw = new Uint8Array(mem.buffer, 4096, len);
  const t0 = process.hrtime.bigint();
  const { wasmBytes } = packExecutablePayload(raw);
  new WebAssembly.Module(wasmBytes);
  const t1 = process.hrtime.bigint();
  coldWfrgUs.push(Number(t1 - t0) / 1000);

  const t2 = process.hrtime.bigint();
  new WebAssembly.Module(wasmBytes);
  const t3 = process.hrtime.bigint();
  coldWasmUs.push(Number(t3 - t2) / 1000);

  // Prime cache then measure hit
  cache.getOrCompile(wasmBytes, "bench-abi");
  const t4 = process.hrtime.bigint();
  cache.getOrCompile(wasmBytes, "bench-abi");
  const t5 = process.hrtime.bigint();
  warmCacheUs.push(Number(t5 - t4) / 1000);
}

// 2. Invocation latency: direct Wasm call_indirect vs JS host code-arena invoke()
const lenExec = writeWfrgMulAdd(mem, 8192, 3, 7);
arena.mprotect(8192, lenExec, PROT_READ | PROT_EXEC);
const slot = arena.execEntry(8192);
const caller = new WebAssembly.Instance(buildWasmCallerAndLoop(), { env: { table } });

function buildHostArenaB0Module() {
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x06, 0x01, 0x60, 0x01, 0x7e, 0x01, 0x7e,
    0x02, 0x32, 0x02,
      0x03, 0x65, 0x6e, 0x76, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x07, 0x00, 0x10,
      0x03, 0x65, 0x6e, 0x76, 0x19, 0x5f, 0x5f, 0x69, 0x6e, 0x64, 0x69, 0x72, 0x65, 0x63, 0x74,
      0x5f, 0x66, 0x75, 0x6e, 0x63, 0x74, 0x69, 0x6f, 0x6e, 0x5f, 0x74, 0x61, 0x62, 0x6c, 0x65,
      0x01, 0x70, 0x04, 0x00,
    0x03, 0x02, 0x01, 0x00,
    0x07, 0x06, 0x01, 0x02, 0x62, 0x30, 0x00, 0x00,
    0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x42, 0x07, 0x7c, 0x0b,
  ]);
}

// Build equivalent module for GeneratedCodeImports invoke()
const hostMod = buildHostArenaB0Module();
const modOffset = 16384;
new Uint8Array(mem.buffer, modOffset, hostMod.byteLength).set(hostMod);
const hostAdapter = createGeneratedCodeImports({
  memory: mem,
  helpers: {},
  maxSlots: 8,
  maxBytes: 4096,
  maxArenas: 1,
});
const hostApi = hostAdapter.imports.wasm_code_arena_v1;
const arenaId = hostApi.create();
const genMask = hostApi.publish(arenaId, 0, BigInt(modOffset), BigInt(hostMod.byteLength), 1);
if (genMask === 0n) throw new Error("hostApi.publish failed");

// Warmup
caller.exports.bench_loop(slot, 10000);
for (let i = 0; i < 10000; i++) hostApi.invoke(arenaId, 0, 0, BigInt(i));

const ITERS = 1000000;
const w0 = process.hrtime.bigint();
const wSum = caller.exports.bench_loop(slot, ITERS);
const w1 = process.hrtime.bigint();
const wasmCallIndirectNs = Number(w1 - w0) / ITERS;

const h0 = process.hrtime.bigint();
let hSum = 0n;
for (let i = 0; i < ITERS; i++) hSum += hostApi.invoke(arenaId, 0, 0, BigInt(i));
const h1 = process.hrtime.bigint();
const jsInvokeNs = Number(h1 - h0) / ITERS;

// 3. 1000-gen replacement churn
const c0 = process.hrtime.bigint();
for (let i = 0; i < 1000; i++) {
  arena.mprotect(8192, 4096, PROT_READ | PROT_WRITE);
  const l = writeWfrgMulAdd(mem, 8192, 3, 7); // repeats cached fragment
  arena.mprotect(8192, l, PROT_READ | PROT_EXEC);
}
const c1 = process.hrtime.bigint();
const stats = arena.stats();

console.log(`COLD_WFRG_PACK_COMPILE_MEDIAN_US=${median(coldWfrgUs).toFixed(2)}`);
console.log(`COLD_WASM_COMPILE_MEDIAN_US=${median(coldWasmUs).toFixed(2)}`);
console.log(`WARM_CACHE_HIT_MEDIAN_US=${median(warmCacheUs).toFixed(2)}`);
console.log(`DIRECT_CALL_INDIRECT_NS=${wasmCallIndirectNs.toFixed(2)} (sum=${wSum})`);
console.log(`JS_HOST_INVOKE_NS=${jsInvokeNs.toFixed(2)} (sum=${hSum})`);
console.log(`CALL_INDIRECT_SPEEDUP=${(jsInvokeNs / wasmCallIndirectNs).toFixed(2)}x`);
console.log(`CHURN_1000_TOTAL_MS=${(Number(c1 - c0) / 1e6).toFixed(2)} activeRegions=${stats.activeRegions} releases=${stats.totalReleases}`);

hostAdapter.close();
cache.close();
