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
  assert.deepEqual(providers, [
    { id: POSIX_EXEC_WORKER_SPECIFIER, module: POSIX_EXEC_WORKER_SPECIFIER },
    { id: "@wasys-dev/web-devices/worker", module: "@wasys-dev/web-devices/worker" },
  ]);
});

test("createOptionalHeadlessPlugins instantiates requested kernel plugins cleanly", () => {
  assert.deepEqual(createOptionalHeadlessPlugins({}), []);
  const plugins = createOptionalHeadlessPlugins({ fbdev: true, gpu: true, sound: true });
  assert.equal(plugins.length, 3);
  assert.ok(plugins[0]);
  assert.ok(plugins[1]);
  assert.ok(plugins[2]);
});
