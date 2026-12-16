// SPDX-License-Identifier: MIT
import type { ExecLookupTable } from "./exec-lookup-table.js";

export declare const PROT_NONE: number;
export declare const PROT_READ: number;
export declare const PROT_WRITE: number;
export declare const PROT_EXEC: number;
export declare const MAP_FIXED: number;
export declare const MAP_FIXED_NOREPLACE: number;
export declare const MREMAP_DONTUNMAP: number;
export declare const MADV_DONTNEED: number;
export declare const MADV_FREE: number;
export declare const F_SEAL_WRITE: number;
export declare const EPERM: number;
export declare const ENOMEM: number;
export declare const EACCES: number;
export declare const EEXIST: number;
export declare const EINVAL: number;
export declare const ENOSPC: number;

export interface SharedExecProcessState {
  registry: Map<bigint, unknown>;
  lazyVmas: Map<bigint, { start: bigint; end: bigint; sealed?: boolean }>;
  sealedRanges: Array<{ start: bigint; end: bigint }>;
  execAliases: Map<bigint, { rxStart: bigint; rxEnd: bigint; rwStart: bigint; rwEnd: bigint }>;
  epochView: Int32Array;
  invalidations: Array<{ epoch: number; start: bigint; end: bigint }>;
  workers: Set<PosixExecArena>;
}

export interface SharedExecSabState {
  buffer: SharedArrayBuffer;
  ringCapacity: number;
  sealCapacity: number;
}

export interface BoundedModuleCache {
  getOrCompile(wasmBytes: Uint8Array, abiKey?: string): WebAssembly.Module;
  clear(): void;
  stats(): { hits: number; misses: number; evictions: number; size: number; maxEntries: number };
}

export interface CreatePosixExecArenaOptions {
  memory: WebAssembly.Memory;
  table: WebAssembly.Table;
  shadowTable?: WebAssembly.Table | null;
  getShadowTable?: (() => WebAssembly.Table | null) | null;
  baseSlot?: number;
  maxSlots?: number;
  codeCache?: unknown;
  lookupTable?: ExecLookupTable | null;
  sharedRegistry?: Map<bigint, unknown> | null;
  sharedState?: SharedExecProcessState | null;
  sharedSab?: SharedArrayBuffer | SharedExecSabState | null;
  importTable?: boolean;
  rewriteJitModules?: boolean;
  missHandlerSlot?: number;
  allowWxe?: boolean;
  mdwe?: boolean;
  autoShootdown?: boolean;
  minExecAddr?: number | bigint;
  memory64?: boolean;
  memoryMaxPages?: number;
  abiKey?: string;
}

export interface PosixExecMapEntry {
  start: bigint;
  end: bigint;
  perms: string;
  active: boolean;
  sealed: boolean;
  entryCount: number;
  name: string | null;
}

export interface PosixExecArenaStats {
  activeRegions: number;
  activeEntries: number;
  lazyVmas: number;
  freeSlots: number;
  generation: number;
  totalCompiles: number;
  totalInstances: number;
  cacheHits: number;
  totalReleases: number;
  totalMissResolutions: number;
  tlbRefills: number;
  staticTlbRefills: number;
  mdweEnabled: boolean;
  localEpoch: number;
  minExecAddr: bigint;
}

export interface PosixExecArena {
  mprotect(addr: number | bigint, len: number | bigint, prot: number): number;
  mmapExec(addr: number | bigint, len: number | bigint, prot: number, flags?: number): number;
  clearCache(addr: number | bigint, len: number | bigint): number;
  icacheFlush(addr: number | bigint, len: number | bigint): number;
  sealRegion(addr: number | bigint, len: number | bigint, seals?: number): number;
  setVmaName(addr: number | bigint, len: number | bigint, name: string | null): number;
  pkeyAlloc(): number;
  pkeyMprotect(addr: number | bigint, len: number | bigint, prot: number, pkey?: number): number;
  procMaps(): PosixExecMapEntry[];
  mremap(
    oldAddr: number | bigint,
    oldLen: number | bigint,
    newAddr: number | bigint,
    newLen: number | bigint,
    flags?: number,
  ): number;
  madvise(addr: number | bigint, len: number | bigint, advice: number): number;
  munmap(addr: number | bigint, len: number | bigint): number;
  registerExecAlias(rxAddr: number | bigint, rwAddr: number | bigint, len: number | bigint): number;
  unregisterExecAlias(rxAddr: number | bigint, len: number | bigint): number;
  resolveMiss(addr: number | bigint): bigint;
  syncWorker(): number;
  membarrier(): number;
  setMdwe(enabled?: boolean): void;
  execEntry(addr: number | bigint): number;
  resolveFunction(fnPtr: number | bigint): Function | null;
  registerStaticSlot(slot: number | bigint): boolean;
  registerStaticRange(startSlot: number | bigint, count: number): number;
  cloneForForkChild(childOptions?: Partial<CreatePosixExecArenaOptions>): PosixExecArena;
  resetForExec(): void;
  resetForForkChild(): void;
  stats(): PosixExecArenaStats;
}

export declare function createSharedExecProcessState(): SharedExecProcessState;
export declare function createSharedExecSabState(
  ringCapacity?: number,
  sealCapacity?: number,
): SharedExecSabState;
export declare function createBoundedModuleCache(options?: { maxEntries?: number }): BoundedModuleCache;
export declare function createPosixExecArena(options: CreatePosixExecArenaOptions): PosixExecArena;
