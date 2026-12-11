// SPDX-License-Identifier: MIT

import { createGeneratedCodeImports } from "./GeneratedCodeImports.mjs";
import { createPersistentCodeCache } from "./PersistentCodeCache.mjs";

const DEFAULT_NAMESPACE = "wasm_code_arena_v1";
const METHODS = ["create", "destroy", "publish", "release", "invoke"];
const functionType = (parameters, results) => ({ parameters, results });

/** The declarations are used by the kernel's inert, type-checked import probe. */
const functionsForNamespaces = (namespaces) =>
  namespaces.flatMap((module) => [
    { module, name: "create", ...functionType([], [0x7f]) },
    { module, name: "destroy", ...functionType([0x7f], [0x7f]) },
    { module, name: "publish", ...functionType([0x7f, 0x7f, 0x7e, 0x7e, 0x7f], [0x7e]) },
    { module, name: "release", ...functionType([0x7f, 0x7f], [0x7f]) },
    { module, name: "invoke", ...functionType([0x7f, 0x7f, 0x7f, 0x7e], [0x7e]) },
  ]);
export const workerImportFunctions = functionsForNamespaces([DEFAULT_NAMESPACE]);

function providerNamespaces(options) {
  const namespaces = options?.namespaces ?? [DEFAULT_NAMESPACE];
  if (
    !Array.isArray(namespaces) ||
    namespaces.length === 0 ||
    !namespaces.every((name) => typeof name === "string" && name.trim()) ||
    new Set(namespaces).size !== namespaces.length
  )
    throw new TypeError("code-arena Worker import namespaces must be unique non-empty strings");
  return [...namespaces];
}

function now() {
  return typeof performance?.now === "function" ? performance.now() : Date.now();
}

function createCacheHost(options, emit) {
  const hasWorkerHost = typeof globalThis.postMessage === "function";
  const compiledHashes = new Set();
  let moduleShareQueue = [];
  let moduleShareTimer;
  let publishCount = 0;
  let totalPublishMs = 0;
  let rehydratedOnce = false;

  const flushCompiledModules = () => {
    if (moduleShareTimer !== undefined) {
      clearTimeout(moduleShareTimer);
      moduleShareTimer = undefined;
    }
    if (moduleShareQueue.length === 0) return;
    const modules = moduleShareQueue;
    moduleShareQueue = [];
    try {
      emit({ type: "code_cache_module_share", dbName: options.dbName, modules });
    } catch {}
  };

  const emitStats = (cache) => {
    if (!cache) return;
    try {
      const stats = cache.getStats();
      emit({
        type: "code_cache_stats",
        stats:
          stats && typeof stats === "object"
            ? {
                ...stats,
                totalPublishMs: stats.totalPublishMs ?? totalPublishMs,
                totalHashMs: stats.totalHashMs ?? 0,
                totalInstantiateMs: stats.totalInstantiateMs ?? 0,
                rehydrateAttempts: stats.rehydrateAttempts ?? 0,
                rehydrateHits: stats.rehydrateHits ?? 0,
              }
            : stats,
      });
    } catch {}
  };

  let cache;
  try {
    cache = createPersistentCodeCache({
      ...options,
      onPersist(batch) {
        try {
          const transfer = [];
          const seen = new Set();
          for (const op of batch?.ops ?? []) {
            const buffer = op?.bytes?.buffer;
            if (buffer instanceof ArrayBuffer && !seen.has(buffer)) {
              seen.add(buffer);
              transfer.push(buffer);
            }
          }
          emit({ type: "code_cache_put", batch }, transfer);
        } catch {}
      },
      hydrateFromHost:
        hasWorkerHost && typeof MessageChannel === "function"
          ? (info) =>
              new Promise((resolve) => {
                let channel;
                let timer;
                let settled = false;
                const finish = (rows) => {
                  if (settled) return;
                  settled = true;
                  if (timer !== undefined) clearTimeout(timer);
                  try {
                    if (channel) {
                      channel.port1.onmessage = null;
                      channel.port1.close();
                    }
                  } catch {}
                  resolve(rows);
                };
                try {
                  channel = new MessageChannel();
                  timer = setTimeout(() => finish(null), 30000);
                  channel.port1.onmessage = ({ data }) => {
                    const compiledModules = data?.compiledModules ?? null;
                    if (data?.sharedBuffer) {
                      finish({
                        sharedBuffer: data.sharedBuffer,
                        count: data.count,
                        deltaRows: data.deltaRows,
                        compiledModules,
                      });
                    } else if (Array.isArray(data?.rows)) {
                      finish(compiledModules ? { rows: data.rows, compiledModules } : data.rows);
                    } else {
                      finish(compiledModules ? { compiledModules } : null);
                    }
                  };
                  emit(
                    {
                      type: "code_cache_hydrate_req",
                      dbName: options.dbName,
                      supportsPacked: typeof SharedArrayBuffer === "function",
                      supportsCompiledModules: true,
                      rehydrate: Boolean(info?.rehydrate),
                      knownCount: Number.isFinite(info?.hydratedEntries) ? info.hydratedEntries : 0,
                      port: channel.port2,
                    },
                    [channel.port2],
                  );
                } catch {
                  finish(null);
                }
              })
          : null,
      onModuleCompiled(hash, module) {
        try {
          if (!hash || !module || compiledHashes.has(hash)) return;
          if (compiledHashes.size >= 6144) {
            const oldest = compiledHashes.values().next().value;
            if (oldest !== undefined) compiledHashes.delete(oldest);
          }
          compiledHashes.add(hash);
          moduleShareQueue.push([hash, module]);
          if (moduleShareQueue.length >= 64) flushCompiledModules();
          else if (moduleShareTimer === undefined && typeof setTimeout === "function") {
            moduleShareTimer = setTimeout(flushCompiledModules, 32);
            moduleShareTimer?.unref?.();
          }
        } catch {}
      },
    });
  } catch {
    cache = null;
  }

  const maybeRehydrate = () => {
    if (
      rehydratedOnce ||
      !cache ||
      !hasWorkerHost ||
      typeof cache.hydrateIncremental !== "function" ||
      typeof MessageChannel !== "function"
    )
      return;
    const stats = cache.getStats?.();
    const debug = stats?.hydrateDebug;
    if (
      !debug ||
      (debug.sharedBufferBytes > 0 &&
        debug.skipReason !== "all_early_keys" &&
        (debug.rowCount || 0) >= 1024 &&
        (debug.modCount || 0) >= 1024)
    )
      return;
    rehydratedOnce = true;
    const hasPacked =
      debug.sharedBufferBytes > 0 &&
      debug.skipReason !== "all_early_keys" &&
      (debug.rowCount || 0) >= 1024;
    try {
      const channel = new MessageChannel();
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        try {
          channel.port1.onmessage = null;
          channel.port1.close();
        } catch {}
      };
      const timer = setTimeout(cleanup, 35000);
      channel.port1.onmessage = ({ data }) => {
        clearTimeout(timer);
        cleanup();
        if (!data || cache === null) return;
        try {
          cache.hydrateIncremental({
            sharedBuffer: hasPacked ? null : (data.sharedBuffer ?? null),
            count: hasPacked ? undefined : data.count,
            deltaRows: Array.isArray(data.deltaRows) ? data.deltaRows : null,
            compiledModules: data.compiledModules ?? null,
          });
        } catch {}
      };
      emit(
        {
          type: "code_cache_hydrate_req",
          dbName: options.dbName,
          supportsPacked: typeof SharedArrayBuffer === "function",
          supportsCompiledModules: true,
          rehydrate: true,
          knownCount: Number.isFinite(stats?.hydratedEntries) ? stats.hydratedEntries : 0,
          port: channel.port2,
        },
        [channel.port2],
      );
    } catch {}
  };

  void cache?.ready?.then(() => {}).catch(() => {});
  return {
    get cache() {
      return cache;
    },
    publish(operation) {
      const started = now();
      const result = operation();
      totalPublishMs += Math.max(0, now() - started);
      if ((++publishCount & 63) === 0 && cache) {
        if (publishCount >= 128) maybeRehydrate();
        emitStats(cache);
      }
      return result;
    },
    close() {
      flushCompiledModules();
      compiledHashes.clear();
      rehydratedOnce = false;
      publishCount = 0;
      totalPublishMs = 0;
      const current = cache;
      cache = null;
      if (current) {
        current.flushSync?.();
        emitStats(current);
        void current.close().catch(() => {});
      }
    },
  };
}

/** Create the public code-arena ABI as an opt-in kernel Worker provider. */
export function createWorkerImportProvider(options = {}, emit = () => {}) {
  const namespaces = providerNamespaces(options);
  const helperNames = Array.isArray(options?.helperNames) ? [...options.helperNames] : [];
  const codeCacheOptions = {
    dbName: "wasm-code-arena-cache-v1",
    maxEntries: 65536,
    maxTotalBytes: 512 * 1024 * 1024,
    ...(options?.codeCache ?? {}),
  };
  let cacheHost;
  const adapters = new Set();

  return {
    createInstance({ module, memory, address, getMainInstance }) {
      const requested = WebAssembly.Module.imports(module).some((entry) =>
        namespaces.includes(entry.module),
      );
      if (!requested) return {};
      if (address !== "i64") throw new TypeError("code-arena Worker imports require wasm64");
      cacheHost ??= createCacheHost(codeCacheOptions, emit);

      let generated;
      let retired = false;
      const generatedImports = () => {
        if (retired) throw new Error("code-arena Worker imports were retired");
        if (!generated) {
          const main = getMainInstance();
          const helpers = Object.create(null);
          for (const name of helperNames) {
            const helper = main.exports[name];
            if (typeof helper !== "function")
              throw new Error(`missing generated code helper: ${name}`);
            helpers[name] = helper;
          }
          generated = createGeneratedCodeImports({
            memory,
            helpers,
            maxSlots: options?.maxSlots ?? 32768,
            maxBytes: options?.maxBytes ?? 192 * 1024 * 1024,
            maxArenas: options?.maxArenas ?? 4,
            codeCache: cacheHost.cache,
          });
        }
        return generated.imports.wasm_code_arena_v1;
      };
      const functions = {
        create: () => generatedImports().create(),
        destroy: (arena) => generatedImports().destroy(arena),
        publish: (arena, generation, bytes, size, count) =>
          cacheHost.publish(() =>
            generatedImports().publish(arena, generation, bytes, size, count),
          ),
        release: (arena, generation) => generatedImports().release(arena, generation),
        invoke: (arena, generation, ordinal, frame) =>
          generatedImports().invoke(arena, generation, ordinal, frame),
      };
      const functionMap = new Map(METHODS.map((name) => [name, functions[name]]));
      const hostFunctions = new Map(namespaces.map((namespace) => [namespace, functionMap]));
      const retire = () => {
        if (retired) return;
        retired = true;
        adapters.delete(retire);
        generated?.retire();
      };
      adapters.add(retire);
      const imports = Object.fromEntries(namespaces.map((namespace) => [namespace, functions]));
      return {
        imports,
        hostFunctions,
        retire,
      };
    },
    close() {
      for (const retire of [...adapters]) retire();
      adapters.clear();
      cacheHost?.close();
    },
  };
}
