// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import {
  GeneratedCodeArena,
  createGeneratedCodeImports,
  createPersistentCodeCache,
  handleCodeCacheHostMessage,
  inspectGeneratedCode,
} from "../src/index.mjs";

test("cached modules remain usable when the origin denies IndexedDB", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    get() { throw new DOMException("Storage is disabled", "SecurityError"); },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else delete globalThis.indexedDB;
  });
  const cache = createPersistentCodeCache();
  try {
    await cache.ready;
    assert.equal(cache.backend, "memory");
    const bytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
    const module = cache.getOrCompile(bytes);
    assert.ok(module instanceof WebAssembly.Module);
    assert.equal(cache.getOrCompile(bytes), module);
  } finally {
    await cache.close();
  }
});

// Minimal valid wasm64 block module:
//   imports env.memory (shared memory64, min 0, max 16)
//   imports env.__indirect_function_table (table64 funcref, min 0)
//   defines & exports b0: (param i64) -> (result i64) { local.get 0; i64.const 7; i64.add }
const minimalBlockModule = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // type section: 1 type (i64)->(i64)
  0x01, 0x06, 0x01, 0x60, 0x01, 0x7e, 0x01, 0x7e,
  // import section: 2 imports (env.memory, env.__indirect_function_table)
  0x02, 0x32, 0x02,
    0x03, 0x65, 0x6e, 0x76, 0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x07, 0x00, 0x10,
    0x03, 0x65, 0x6e, 0x76, 0x19, 0x5f, 0x5f, 0x69, 0x6e, 0x64, 0x69, 0x72, 0x65, 0x63, 0x74,
    0x5f, 0x66, 0x75, 0x6e, 0x63, 0x74, 0x69, 0x6f, 0x6e, 0x5f, 0x74, 0x61, 0x62, 0x6c, 0x65,
    0x01, 0x70, 0x04, 0x00,
  // function section: 1 def of type 0
  0x03, 0x02, 0x01, 0x00,
  // export section: b0 -> func 0
  0x07, 0x06, 0x01, 0x02, 0x62, 0x30, 0x00, 0x00,
  // code section: body { local.get 0; i64.const 7; i64.add; end }
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x42, 0x07, 0x7c, 0x0b,
]);

test("inspectGeneratedCode accepts valid wasm64 block contract", () => {
  assert.doesNotThrow(() => inspectGeneratedCode(minimalBlockModule, 1));
  assert.throws(() => inspectGeneratedCode(new Uint8Array([0, 1, 2, 3]), 1));
});

test("GeneratedCodeArena publishes, invokes, and releases a block", () => {
  const memory = new WebAssembly.Memory({
    initial: 1n,
    maximum: 16n,
    shared: true,
    address: "i64",
  });
  const arena = new GeneratedCodeArena({ memory, maxSlots: 16, maxBytes: 65536 });
  const lease = arena.publish(minimalBlockModule, 1);
  assert.equal(lease.firstSlot, 1);
  assert.equal(arena.invoke(lease, 0, 35n), 42n);
  assert.equal(arena.release(lease), true);
  arena.close();
});

test("createGeneratedCodeImports serves fex_jit_v1 Host ABI lifecycle", () => {
  const memory = new WebAssembly.Memory({
    initial: 1n,
    maximum: 16n,
    shared: true,
    address: "i64",
  });
  new Uint8Array(memory.buffer).set(minimalBlockModule, 1024);
  const adapter = createGeneratedCodeImports({
    memory,
    helpers: {},
    maxSlots: 16,
    maxBytes: 65536,
    maxArenas: 2,
  });
  assert.equal(adapter.imports.wasm_code_arena_v1, adapter.imports.fex_jit_v1);
  const { create, publish, invoke, release, destroy } = adapter.imports.wasm_code_arena_v1;
  const id = create();
  assert.equal(id, 1);
  const slot = publish(id, 1, 1024n, BigInt(minimalBlockModule.byteLength), 1);
  assert.equal(slot, 1n);
  assert.equal(invoke(id, 1, 0, 100n), 107n);
  assert.equal(release(id, 1), 1);
  assert.equal(destroy(id), 1);
  adapter.close();
});

test("handleCodeCacheHostMessage is exported and ignores non-cache messages", () => {
  assert.equal(typeof handleCodeCacheHostMessage, "function");
  assert.equal(handleCodeCacheHostMessage(null, { host: {} }), false);
});
