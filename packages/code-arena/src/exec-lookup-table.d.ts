// SPDX-License-Identifier: MIT

export declare const VM_MMAP_MIN_ADDR: number;
export declare const DEFAULT_FAST_CUTOFF: number;
export declare const ENTRY_BYTES: number;
export declare const FIB_MULT_64: bigint;

export interface CreateExecLookupTableOptions {
  memory: WebAssembly.Memory;
  baseOffset?: number;
  capacity?: number;
  fastCutoff?: number;
  maxLoadFactor?: number | null;
  onEvict?: ((key: bigint, slot: bigint) => void) | null;
  dynamicCutoff?: boolean;
}

export interface ExecLookupTableStats {
  baseOffset: number;
  capacity: number;
  byteLength: number;
  fastCutoff: number;
  currentFastCutoff: bigint;
  hasDynamicCutoff: boolean;
  cutoffOffset: number;
  maxLoadFactor: number | null;
  count: number;
  evictions: number;
  loadFactor: number;
  maxProbeDist: number;
}

export interface ExecLookupTable {
  readonly memory: WebAssembly.Memory;
  readonly baseOffset: number;
  readonly capacity: number;
  readonly byteLength: number;
  readonly fastCutoff: number;
  readonly hasDynamicCutoff: boolean;
  readonly cutoffOffset: number;
  getFastCutoff(): bigint;
  setFastCutoff(newCutoff: number | bigint): bigint;
  set(addr: number | bigint, slot: number | bigint): boolean;
  get(addr: number | bigint): bigint;
  delete(addr: number | bigint): boolean;
  registerStaticSlot(slot: number | bigint): boolean;
  registerStaticRange(startSlot: number | bigint, count: number): number;
  clear(): void;
  stats(): ExecLookupTableStats;
}

export declare function createPrivateLookupMemory(capacity?: number): WebAssembly.Memory;
export declare function createExecLookupTable(options?: CreateExecLookupTableOptions): ExecLookupTable;
