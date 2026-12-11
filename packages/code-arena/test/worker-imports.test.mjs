// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createWorkerImportProvider, workerImportFunctions } from "../src/WorkerImports.mjs";

const leb = (value) => {
  const bytes = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value) byte |= 0x80;
    bytes.push(byte);
  } while (value);
  return bytes;
};

const text = (value) => {
  const bytes = [...new TextEncoder().encode(value)];
  return [...leb(bytes.length), ...bytes];
};

function moduleWithImport(moduleName, name) {
  const header = [0, 97, 115, 109, 1, 0, 0, 0];
  const type = [1, 0x60, 0, 1, 0x7f];
  const imported = [1, ...text(moduleName), ...text(name), 0, 0];
  const section = (id, bytes) => [id, ...leb(bytes.length), ...bytes];
  return new WebAssembly.Module(
    new Uint8Array([...header, ...section(1, type), ...section(2, imported)]),
  );
}

test("code-arena Worker provider exposes typed import aliases and dynamic host functions", (t) => {
  let ticks = 0;
  t.mock.method(performance, "now", () => ++ticks);
  const events = [];
  const provider = createWorkerImportProvider({ helperNames: [] }, (message) =>
    events.push(message),
  );
  const adapter = provider.createInstance({
    module: moduleWithImport("wasm_code_arena_v1", "create"),
    memory: new WebAssembly.Memory({ initial: 1 }),
    address: "i64",
    getMainInstance: () =>
      new WebAssembly.Instance(
        new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      ),
    emit: (message) => events.push(message),
  });

  assert.equal(workerImportFunctions.length, 5);
  assert.deepEqual(Object.keys(adapter.imports), ["wasm_code_arena_v1"]);
  assert.deepEqual([...adapter.hostFunctions.keys()], ["wasm_code_arena_v1"]);
  assert.deepEqual([...adapter.hostFunctions.get("wasm_code_arena_v1").keys()].sort(), [
    "create",
    "destroy",
    "invoke",
    "publish",
    "release",
  ]);
  new WebAssembly.Instance(moduleWithImport("wasm_code_arena_v1", "create"), adapter.imports);
  // A rejected publication still spends time in the Worker import handler.
  assert.equal(adapter.imports.wasm_code_arena_v1.publish(0, 0, 0n, 0n, 0), 0n);
  adapter.retire();
  provider.close();
  assert.ok(events.find((event) => event.type === "code_cache_stats").stats.totalPublishMs > 0);
});

test("code-arena Worker provider maps only explicitly configured namespaces", () => {
  const provider = createWorkerImportProvider({ namespaces: ["example_v1", "example_compat_v1"] });
  const adapter = provider.createInstance({
    module: moduleWithImport("example_compat_v1", "create"),
    memory: new WebAssembly.Memory({ initial: 1 }),
    address: "i64",
    getMainInstance: () =>
      new WebAssembly.Instance(
        new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      ),
    emit() {},
  });
  assert.deepEqual(Object.keys(adapter.imports).sort(), ["example_compat_v1", "example_v1"]);
  assert.deepEqual([...adapter.hostFunctions.keys()].sort(), ["example_compat_v1", "example_v1"]);
  provider.close();
});

test("provider close cancels pending cache hydration over the injected transport", async () => {
  let closed;
  const provider = createWorkerImportProvider({}, (message, transfer) => {
    if (message.type !== "code_cache_hydrate_req") return;
    const peer = structuredClone(message.port, { transfer });
    closed = once(peer, "close");
    peer.start();
  });
  provider.createInstance({
    module: moduleWithImport("wasm_code_arena_v1", "create"),
    memory: new WebAssembly.Memory({ initial: 1 }),
    address: "i64",
    getMainInstance: () => ({ exports: {} }),
  });
  provider.close();
  assert.ok(closed, "the injected transport received a hydration request");
  await closed;
});

test("code-arena Worker provider does not add imports when the module does not request them", () => {
  const events = [];
  const provider = createWorkerImportProvider({ helperNames: [] }, (message) =>
    events.push(message),
  );
  const adapter = provider.createInstance({
    module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
    memory: new WebAssembly.Memory({ initial: 1 }),
    address: "i64",
    getMainInstance: () => ({ exports: {} }),
    emit() {},
  });
  assert.deepEqual(adapter, {});
  assert.throws(
    () =>
      provider.createInstance({
        module: moduleWithImport("wasm_code_arena_v1", "create"),
        memory: new WebAssembly.Memory({ initial: 1 }),
        address: "i32",
        getMainInstance: () => ({ exports: {} }),
        emit() {},
      }),
    /require wasm64/,
  );
  provider.close();
  assert.deepEqual(events, []);
});
