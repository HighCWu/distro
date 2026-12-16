// SPDX-License-Identifier: MIT

import type {
  PersistentCodeCache,
  PersistentCodeCacheGcStats,
  PersistentCodeCacheStats,
  WasmModuleGcNudger,
  WasmModuleGcNudgerStats,
} from "./persistent-code-cache.js";

export interface GeneratedCodeLease {
  readonly firstSlot: number;
  readonly functionCount: number;
}

export interface GeneratedCodeArenaOptions {
  memory: WebAssembly.Memory;
  helpers?: Record<string, Function>;
  maxSlots: number;
  maxBytes: number;
  codeCache?: PersistentCodeCache | null;
  gcNudger?: WasmModuleGcNudger | null;
}

export interface GeneratedCodeArenaStats {
  liveLeases: number;
  liveBytes: number;
  maxBytes: number;
  nextSlot: number;
  maxSlots: number;
  freeRanges: number;
  tableLength: number;
  active: number;
  retired: boolean;
  closed: boolean;
  publishCount: number;
  publishFailures: number;
  releaseCount: number;
  totalPublishMs: number;
  avgPublishMs: number;
  codeCacheStats: PersistentCodeCacheStats | null;
  gcStats: PersistentCodeCacheGcStats | WasmModuleGcNudgerStats | null;
}

export class GeneratedCodeArena {
  constructor(options: GeneratedCodeArenaOptions);
  publish(bytes: Uint8Array, functionCount: number): GeneratedCodeLease;
  invoke(lease: GeneratedCodeLease, ordinal: number, frame: bigint): bigint;
  release(lease: GeneratedCodeLease): boolean;
  getStats(): GeneratedCodeArenaStats;
  retire(): void;
  close(): void;
}
