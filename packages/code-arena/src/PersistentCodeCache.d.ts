// SPDX-License-Identifier: MIT

export interface WasmModuleGcNudgerStats {
  released: number;
  collected: number;
  uncollected: number;
  nudges: number;
  lastNudgeBytes: number;
}

export interface WasmModuleGcNudgerOptions {
  nudgeThreshold?: number;
  initialNudgeBytes?: number;
  maxNudgeBytes?: number;
  patienceMs?: number;
  now?: () => number;
  nudgeFn?: ((bytes: number) => void) | null;
}

export interface WasmModuleGcNudger {
  track(module: unknown): void;
  onCompile(module: unknown): void;
  onRelease(): void;
  maybeNudge(): boolean;
  getStats(): WasmModuleGcNudgerStats;
}

export interface PersistentCodeCacheGcStats extends WasmModuleGcNudgerStats {
  idleModuleDrops: number;
}

export interface PersistentCodeCacheStats {
  hits: number;
  misses: number;
  stores: number;
  hitRate: number;
  entries: number;
  maxEntries: number;
  totalBytes: number;
  retainedBytes: number;
  maxTotalBytes: number | null;
  bytesSaved: number;
  evictions: number;
  compileCount: number;
  compileErrors: number;
  hydratedEntries: number;
  sharedModuleHits: number;
  hydratedMs: number;
  lazyMaterializations: number;
  lazyMaterializeMs: number;
  totalCompileMs: number;
  avgCompileMs: number;
  lastCompileMs: number;
  idbErrors: number;
  idbTransactions: number;
  idbCommittedTransactions: number;
  idbPendingOps: number;
  idbDroppedPendingOps: number;
  idbDeduplicatedPuts: number;
  gcStats: PersistentCodeCacheGcStats;
  backend: "indexeddb" | "memory";
  closed: boolean;
}

export interface PersistentCodeCachePersistBatch {
  dbName: string;
  clear?: boolean;
  ops?: Array<{
    op: "put" | "delete";
    hash: string;
    abiKey?: string;
    bytes?: Uint8Array | null;
  }>;
}

export interface PersistentCodeCacheHostHydrateResult {
  sharedBuffer?: SharedArrayBuffer;
  count?: number;
  deltaRows?: Array<{ hash: string; abiKey?: string; bytes: Uint8Array | ArrayBuffer }>;
  compiledModules?:
    | Map<string, WebAssembly.Module>
    | Array<[string, WebAssembly.Module]>
    | Record<string, WebAssembly.Module>;
}

export interface PersistentCodeCacheOptions {
  dbName?: string;
  abiKey?: string;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxPendingWrites?: number;
  maxPendingBytes?: number;
  batchFlushMs?: number;
  onPersist?: ((batch: PersistentCodeCachePersistBatch) => void) | null;
  onModuleCompiled?: ((hashKey: string, module: WebAssembly.Module) => void) | null;
  hydrateFromHost?:
    | (() => Promise<
        | PersistentCodeCacheHostHydrateResult
        | Array<{ hash: string; abiKey?: string; bytes: Uint8Array | ArrayBuffer }>
        | null
      >)
    | null;
  compileModule?: (bytes: Uint8Array) => WebAssembly.Module;
  gcNudger?: WasmModuleGcNudger | null;
  idleModuleEvictMs?: number;
  now?: (() => number) | null;
}

export interface PersistentCodeCacheGetOrCompileOptions {
  takeOwnership?: boolean;
  beforeCompile?: ((bytes: Uint8Array) => void) | null;
}

export interface PrecompileCandidateEntry {
  hash?: string;
  module?: WebAssembly.Module | null;
  bytes?: Uint8Array | null;
  byteLength?: number;
  hits?: number;
  hitCount?: number;
  [key: string]: unknown;
}

export interface PersistentCodeCache {
  readonly backend: "indexeddb" | "memory";
  readonly ready: Promise<void>;
  getOrCompile(
    bytes: Uint8Array,
    options?: PersistentCodeCacheGetOrCompileOptions,
  ): WebAssembly.Module;
  get(hash: string): WebAssembly.Module | undefined;
  set(hash: string, module: WebAssembly.Module | null, bytes?: Uint8Array | null): void;
  clear(): void;
  evictIdleModules(nowTime?: number, idleMs?: number): number;
  hydrateCompiledModules(
    compiledModules:
      | Map<string, WebAssembly.Module>
      | Iterable<[string, WebAssembly.Module]>
      | Record<string, WebAssembly.Module>
      | null
      | undefined,
  ): number;
  precompileTopCandidates(
    compileFn?:
      | ((
          bytes: Uint8Array,
          candidate: unknown,
        ) => WebAssembly.Module | Promise<WebAssembly.Module>)
      | null,
    limit?: number,
    options?: number | { concurrency?: number },
  ): Promise<number>;
  flush(): Promise<void>;
  flushSync(): void;
  close(): Promise<void>;
  getStats(): PersistentCodeCacheStats;
}

export function hashWasmBytes(bytes: Uint8Array): string;

export function createWasmModuleGcNudger(options?: WasmModuleGcNudgerOptions): WasmModuleGcNudger;

export function createPersistentCodeCache(
  options?: PersistentCodeCacheOptions,
): PersistentCodeCache;

export function selectPrecompileCandidates(
  entries:
    | Map<string, PrecompileCandidateEntry>
    | Iterable<[string, PrecompileCandidateEntry] | PrecompileCandidateEntry>
    | null
    | undefined,
  limit?: number,
): PrecompileCandidateEntry[];
