// SPDX-License-Identifier: MIT

export interface SpirvToWgslCacheStats {
  hits: number;
  misses: number;
  size: number;
}

export interface WgslResourceBinding {
  readonly group: number;
  readonly binding: number;
  readonly addrSpace: string | null;
  readonly name: string;
  readonly type: string;
  readonly isPushConstant: boolean;
}

export function getCacheStats(): SpirvToWgslCacheStats;

export function translateSpirvToWgsl(bytes: Uint8Array, info?: unknown): string;

export function parseWgslResourceBindings(wgsl: string): readonly WgslResourceBinding[];
