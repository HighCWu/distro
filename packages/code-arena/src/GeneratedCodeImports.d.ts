// SPDX-License-Identifier: MIT

import type { PersistentCodeCache } from "./PersistentCodeCache.js";

export interface GeneratedCodePublishErrorInfo {
  id: number;
  generation: number;
  size: bigint;
  count: number;
}

export interface CreateGeneratedCodeImportsOptions {
  memory: WebAssembly.Memory;
  helpers: Record<string, Function>;
  maxSlots: number;
  maxBytes: number;
  maxArenas?: number;
  codeCache?: PersistentCodeCache | null;
  onPublishError?: ((err: unknown, info: GeneratedCodePublishErrorInfo) => void) | null;
}

export interface GeneratedCodeImportsAdapter {
  imports: {
    fex_jit_v1: GeneratedCodeImportsAdapter["imports"]["wasm_code_arena_v1"];
    wasm_code_arena_v1: {
      create(): number;
      destroy(id: number): number;
      publish(id: number, generation: number, bytes: bigint, size: bigint, count: number): bigint;
      release(id: number, generation: number): number;
      invoke(id: number, generation: number, ordinal: number, frame: bigint): bigint;
    };
  };
  close(): void;
  retire(): void;
}

export function createGeneratedCodeImports(
  options: CreateGeneratedCodeImportsOptions,
): GeneratedCodeImportsAdapter;
