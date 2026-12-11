// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import test from "node:test";
import { loadWorkerImportProviders } from "../src/worker-imports.ts";

test("Worker import providers are opt-in, module-scoped, and expose validated signatures", async () => {
  let emitted: unknown;
  const unloaded = await loadWorkerImportProviders(undefined, () => {
    throw new Error("an absent provider must not emit");
  });
  assert.deepEqual(unloaded, []);

  const source = `
    export const workerImportFunctions = [
      { module: "example_v1", name: "run", parameters: [127], results: [127] },
    ];
    export function createWorkerImportProvider(_options, emit) {
      return {
        createInstance() { return {}; },
        close() { emit({ type: "closed" }); },
      };
    }
  `;
  const providers = await loadWorkerImportProviders(
    [{ id: "example", module: `data:text/javascript,${encodeURIComponent(source)}` }],
    (provider, message) => {
      assert.equal(provider, "example");
      emitted = message;
    },
  );
  assert.equal(providers.length, 1);
  assert.equal(providers[0]!.functionImports[0]!.module, "example_v1");
  assert.deepEqual(
    providers[0]!.provider.createInstance({
      module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
      memory: new WebAssembly.Memory({ initial: 1 }),
      address: "i64",
      getMainInstance: () =>
        new WebAssembly.Instance(
          new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        ),
      emit() {},
    }),
    {},
  );
  providers[0]!.provider.close?.();
  assert.deepEqual(emitted, { type: "closed" });
});
