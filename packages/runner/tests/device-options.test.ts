// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import {
  createOptionalHeadlessPlugins,
  POSIX_EXEC_WORKER_SPECIFIER,
  resolveWorkerImportProviders,
} from "../src/device-options.ts";

test("resolveWorkerImportProviders returns undefined when no providers are enabled", () => {
  assert.equal(resolveWorkerImportProviders({}), undefined);
  assert.equal(resolveWorkerImportProviders({ posixExec: false, workerImports: ["  "] }), undefined);
});

test("resolveWorkerImportProviders prepends posix-exec and deduplicates specifiers", () => {
  const providers = resolveWorkerImportProviders({
    posixExec: true,
    workerImports: [
      "@wasys-dev/web-devices/worker",
      "@wasys-dev/code-arena/posix-exec-worker",
      " @wasys-dev/web-devices/worker ",
    ],
  });
  assert.equal(providers?.length, 2);
  assert.equal(providers![0]!.id, POSIX_EXEC_WORKER_SPECIFIER);
  assert.match(providers![0]!.module, /^file:\/\//);
  assert.equal(providers![1]!.id, "@wasys-dev/web-devices/worker");
  assert.match(providers![1]!.module, /^file:\/\//);
});

test("resolved worker import URLs load and validate inside @wasys-dev/kernel", async () => {
  const providers = resolveWorkerImportProviders({
    posixExec: true,
    workerImports: ["@wasys-dev/web-devices/worker"],
  });
  assert.ok(providers && providers.length === 2);

  const workerImportsMod = (await import(
    new URL("../../kernel/dist/worker-imports.js", import.meta.url).href
  )) as {
    loadWorkerImportProviders(
      descriptors: unknown,
      emit?: (provider: string, msg: unknown) => void,
    ): Promise<Array<{ id: string; provider: { transformModule?: unknown; createInstance: unknown } }>>;
  };

  const loaded = await workerImportsMod.loadWorkerImportProviders(providers, () => {});
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0]!.id, POSIX_EXEC_WORKER_SPECIFIER);
  assert.equal(typeof loaded[0]!.provider.transformModule, "function");
  assert.equal(loaded[1]!.id, "@wasys-dev/web-devices/worker");
  assert.equal(typeof loaded[1]!.provider.createInstance, "function");
});

test("createOptionalHeadlessPlugins instantiates requested kernel plugins cleanly", () => {
  assert.deepEqual(createOptionalHeadlessPlugins({}), []);
  const plugins = createOptionalHeadlessPlugins({ fbdev: true, gpu: true, sound: true });
  assert.equal(plugins.length, 3);
  assert.ok(plugins[0]);
  assert.ok(plugins[1]);
  assert.ok(plugins[2]);
});
