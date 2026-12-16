// SPDX-License-Identifier: MIT

export declare const WFRG_MAGIC: number;
export declare const WFRG_VERSION: number;
export declare const WFRG_BUNDLE_VERSION: number;

export interface WfrgBundleEntryInput {
  offset: number;
  params?: number[];
  results?: number[];
  body: Uint8Array;
}

export interface PackExecutableOptions {
  importMemory?: boolean;
  importTable?: boolean;
  importStackPointer?: boolean;
  memory64?: boolean;
  sharedMemory?: boolean;
  table64?: boolean;
  initialPages?: number;
  maxPages?: number;
  minTable?: number;
}

export interface PackedExecutableEntry {
  exportName: string;
  offset: number;
}

export interface PackExecutableResult {
  kind: "wasm" | "fragment" | "bundle";
  wasmBytes: Uint8Array;
  entries: PackedExecutableEntry[];
}

export declare function encodeWfrgBundle(entries: WfrgBundleEntryInput[]): Uint8Array;
export declare function packExecutablePayload(
  bytes: Uint8Array,
  options?: PackExecutableOptions,
): PackExecutableResult;
