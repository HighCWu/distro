// SPDX-License-Identifier: MIT

export type SpirvBinaryInput = Uint8Array | ArrayBufferView | ArrayBuffer;

export interface NagaSpirvCacheStats {
  hits: number;
  misses: number;
  size: number;
}

export interface NagaSpirvCompileInfo {
  stageHint?: number;
  executionModel?: number;
}

export interface NagaSpirvCompilerOptions {
  maxCacheEntries?: number;
}

export interface NagaSpirvCompiler {
  (spvBytes: SpirvBinaryInput, info?: number | NagaSpirvCompileInfo): string;
  getCacheStats(): NagaSpirvCacheStats;
  clearCache(): void;
}

export interface LowerPushConstantsResult {
  wgsl: string;
  pushConstantGroup: number | null;
  lowered: boolean;
}

export interface IndexedDbWgslCacheOptions {
  maxEntries?: number;
}

export interface IndexedDbWgslCacheStats {
  backend: "memory" | "indexeddb";
  entries: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
  idbErrors: number;
}

export interface IndexedDbWgslCache {
  backend: "memory" | "indexeddb";
  get(hash: string): Promise<string | undefined>;
  set(hash: string, wgsl: string): Promise<void>;
  loadAll(targetMap?: Map<string, string>): Promise<number>;
  size(): number;
  getStats(): IndexedDbWgslCacheStats;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export function splitCombinedImageSamplers(spvBytes: SpirvBinaryInput): Uint8Array;

export function sanitizeSpirvForWebGpu(spvBytes: SpirvBinaryInput): Uint8Array;

export function lowerPushConstantsWgsl(wgsl: string): LowerPushConstantsResult;

export function remapPushConstantGroupWgsl(wgsl: string, oldGroup: number, newGroup: number): string;

export function sanitizeNonFiniteBitcastWgsl(wgsl: string): string;

export function getCacheStats(): NagaSpirvCacheStats;

export function createNagaSpirvCompiler(
  wasmBytes: SpirvBinaryInput,
  options?: NagaSpirvCompilerOptions,
): NagaSpirvCompiler;

export function createIndexedDbWgslCache(
  dbName?: string,
  options?: IndexedDbWgslCacheOptions,
): IndexedDbWgslCache;
