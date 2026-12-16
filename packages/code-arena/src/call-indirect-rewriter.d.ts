// SPDX-License-Identifier: MIT

export declare const INSTRUMENTED_CUSTOM_SECTION: string;
export declare const LOOKUP_MEMORY_IMPORT_MODULE: string;
export declare const LOOKUP_MEMORY_IMPORT_NAME: string;
export declare const AUTO_EXPORTED_TABLE_NAME: string;

export interface CallIndirectDeltaEntry {
  funcIndex: number;
  origCodeOffset: number;
  newCodeOffset: number;
  delta: number;
}

export interface RewriteCallIndirectOptions {
  lookupTableBase?: number;
  lookupTableCapacity?: number;
  fastCutoff?: number;
  dynamicFastCutoff?: boolean;
  splitSlowPath?: boolean;
  inlineFastCheck?: boolean;
  targetTables?: number[];
  missHandlerSlot?: number | "auto";
  lookupMemoryMode?: "mem0" | "multi-memory";
  lookupMemoryImportModule?: string;
  prepareTableForExec?: boolean;
  addressType?: "i32" | "i64";
  tableAddressType?: "i32" | "i64";
}

export interface RewriteCallIndirectResult {
  wasmBytes: Uint8Array;
  alreadyInstrumented: boolean;
  rewrittenSites: number;
  rewrittenFunctions: number;
  totalFunctions: number;
  resolveFuncIdx: number;
  resolveSlowFuncIdx: number;
  deltaMap: CallIndirectDeltaEntry[];
  lookupMemoryMode: "mem0" | "multi-memory";
  lookupMemIdx: number;
  isMemory64: boolean;
  isTable64: boolean;
  exportedTableName: string | null;
  tableUnlocked: boolean;
  dynamicFastCutoff: boolean;
  splitSlowPath: boolean;
  inlineFastCheck: boolean;
  missHandlerSlot: number;
  table0InitialSize: number;
  lookupMemoryImportModule: string;
}

export declare function findCallIndirectSites(
  body: Uint8Array,
  startPos: number,
  targetTables?: number[] | Set<number> | null,
): number[];
export declare function createMissTrampoline(
  resolveMissFn: (addr: number | bigint) => number | bigint,
  options?: { addressType?: "i32" | "i64" },
): WebAssembly.ExportValue;
export declare function rewriteCallIndirect(
  wasmBytes: Uint8Array,
  options?: RewriteCallIndirectOptions,
): RewriteCallIndirectResult;
export declare function remapCodeOffset(
  deltaMap: CallIndirectDeltaEntry[],
  funcIndex: number,
  newCodeOffset: number,
): number;
