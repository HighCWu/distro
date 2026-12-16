// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadWorkerImportProviders } from "../../kernel/dist/worker-imports.js";
import { createWorkerImportProvider, workerImportFunctions } from "../src/worker-imports.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_MOD_URL = pathToFileURL(path.resolve(HERE, "../src/worker-imports.js")).href;

function encodeU32(n) {
  const out = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
}

function encodeStr(s) {
  const bytes = new TextEncoder().encode(s);
  return [...encodeU32(bytes.length), ...bytes];
}

function buildImportOnlyWasm(imports) {
  // Type 0: () -> (i32)
  // Type 1: (i32) -> (i32)
  // Type 2: (i32, i32, i32, i64, i32) -> (i32)
  // Type 3: (i32, i64, i32, i64, i32) -> (i32)
  // Type 4: (i32, i32, i32) -> (i32)
  const types = [
    [0x60, 0x00, 0x01, 0x7f],
    [0x60, 0x01, 0x7f, 0x01, 0x7f],
    [0x60, 0x05, 0x7f, 0x7f, 0x7f, 0x7e, 0x7f, 0x01, 0x7f],
    [0x60, 0x05, 0x7f, 0x7e, 0x7f, 0x7e, 0x7f, 0x01, 0x7f],
    [0x60, 0x03, 0x7f, 0x7f, 0x7f, 0x01, 0x7f],
  ];
  const typeSec = [types.length, ...types.flat()];
  const impSec = [
    imports.length,
    ...imports.flatMap(([mod, name, typeIdx]) => [
      ...encodeStr(mod),
      ...encodeStr(name),
      0x00,
      ...encodeU32(typeIdx),
    ]),
  ];
  const bytes = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, ...encodeU32(typeSec.length), ...typeSec,
    0x02, ...encodeU32(impSec.length), ...impSec,
  ];
  return new WebAssembly.Module(new Uint8Array(bytes));
}

test("loadWorkerImportProviders validates @wasys-dev/web-devices/worker cleanly", async () => {
  const events = [];
  const loaded = await loadWorkerImportProviders(
    [{ id: "web-devices", module: WORKER_MOD_URL }],
    (id, msg) => events.push({ id, msg }),
  );
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, "web-devices");
  assert.equal(loaded[0].functionImports.length, workerImportFunctions.length);
  loaded[0].provider.close?.();
});

test("createWorkerImportProvider binds zero-wrapper direct functions and ignores non-requesting modules", () => {
  const emitted = [];
  const provider = createWorkerImportProvider({}, (msg) => emitted.push(msg));
  const memory = new WebAssembly.Memory({ initial: 2n, maximum: 16n, shared: true, address: "i64" });

  // Module with no device imports gets empty imports and allocates no bridges.
  const emptyMod = buildImportOnlyWasm([]);
  const emptyInst = provider.createInstance({ module: emptyMod, memory, address: "i64" });
  assert.deepEqual(emptyInst.imports, {});
  assert.equal(emitted.length, 0);
  // Dynamic libraries can still resolve lazy hostFunctions.
  assert.equal(typeof emptyInst.hostFunctions.get("wasm_display")?.get("surface_create"), "function");
  assert.equal(typeof emptyInst.hostFunctions.get("wasm_gpu")?.get("submit"), "function");
  emptyInst.retire();

  // Module importing wasm_display, wasm_audio, wasm_gpu gets direct zero-wrapper tables.
  const devMod = buildImportOnlyWasm([
    ["wasm_display", "surface_destroy", 1],
    ["wasm_audio", "stream_close", 1],
    ["wasm_gpu", "context_destroy", 1],
  ]);
  const devInst = provider.createInstance({ module: devMod, memory, address: "i64" });
  assert.equal(typeof devInst.imports.wasm_display.surface_destroy, "function");
  assert.equal(typeof devInst.imports.wasm_audio.stream_close, "function");
  assert.equal(typeof devInst.imports.wasm_gpu.context_destroy, "function");
  assert.equal(devInst.imports.fex_disp_v1, undefined);
  assert.equal(devInst.imports.fex_audio_v1, undefined);
  assert.equal(devInst.imports.fex_gpu_v1, undefined);
  assert.ok(emitted.some((m) => m.type === "display_init"));
  assert.ok(emitted.some((m) => m.type === "gpu_backend_info"));

  // Rejects i32 when device imports are requested.
  assert.throws(
    () => provider.createInstance({ module: devMod, memory, address: "i32" }),
    /require wasm64/,
  );

  provider.close();
});
