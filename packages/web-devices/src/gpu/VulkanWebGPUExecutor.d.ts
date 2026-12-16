// SPDX-License-Identifier: MIT

export const WasmGpuVulkanOpcode: Readonly<Record<string, number>>;
export const VK_VERTEX_FORMAT_TO_WEBGPU: Readonly<Record<number, string>>;
export const SPIRV_MAGIC: number;

export function vkVertexFormatToWebGpu(vkFormat: number): string | null;
export function hashSpirvWords(bytes: Uint8Array): string;

export function inspectSpirvHeader(bytes: Uint8Array): {
  valid: boolean;
  reason?: string;
  versionMajor?: number;
  versionMinor?: number;
  generator?: number;
  bound?: number;
  capabilities?: number[];
  executionModel?: number | null;
};

export function compileSpirvToWgsl(
  bytes: Uint8Array,
  options?: {
    stageHint?: number;
    cache?: Map<string, string>;
    precompiledWgsl?: Map<string, string>;
    persistentCache?: unknown;
    nagaCompile?: (bytes: Uint8Array, info: unknown) => string;
  },
): { hash: string; wgsl: string; cached: boolean; info?: unknown };

export function vkFormatToWebGpu(vkFormat: number, device?: unknown): string | null;
export function isWebGpuStorageTextureFormat(texFormat: string, device?: unknown): boolean;
export function isEmulatedPackedVkFormat(vkFormat: number): boolean;
export function unpackEmulatedVkFormatToRgba8(
  vkFormat: number,
  src: Uint8Array,
  srcOffset: number,
  srcBpr: number,
  width: number,
  height: number,
  dst: Uint8Array,
  dstOffset?: number,
): void;
export function isVulkanOpcode(type: number): boolean;
export function decodeVulkanCommand(
  view: DataView,
  offset: number,
  type: number,
  flags: number,
  sizeBytes: number,
  stagingView?: Uint8Array,
  copyStaging?: (offset: number, size: number) => Uint8Array,
): Record<string, unknown>;
export function unflipVertexPositionY(wgsl: string): string;
export function normalizeUnnormalizedSamplersWgsl(wgsl: string, unnormSetBindings?: Iterable<string>): string;

export interface VulkanWebGPUExecutorStats {
  pipelineCacheHits: number;
  bindGroupCacheHits: number;
  shaderModuleCacheHits: number;
  pipelineLayoutCacheHits: number;
  pipelineLayoutCacheMisses: number;
  mruPipelineHits: number;
  mruBufferHits: number;
  mruBindGroupHits: number;
  packetsProcessed: number;
  swapchainPresents: number;
  shaderModuleErrors: number;
  drawErrorCount: number;
  lastDrawError: string | null;
  lastClearColor: { r: number; g: number; b: number; a: number } | null;
  pipelineCacheSize: number;
  bindGroupCacheSize: number;
  pipelineLayoutCacheSize: number;
}

export function createVulkanWebGPUExecutor(options?: {
  device?: unknown;
  canvasContext?: unknown;
  canvas?: unknown;
  display?: unknown;
  format?: string;
  nagaCompile?: (bytes: Uint8Array, info: unknown) => string;
  precompiledWgsl?: Map<string, string>;
  persistentCache?: unknown;
  onPresent?: (ev: { swapchainId: number; imageIndex: number; dispHandle?: number; width?: number; height?: number }) => void;
  debugTrace?: boolean;
  onTrace?: (entry: unknown) => void;
}): {
  state: unknown;
  wgslCache: Map<string, string>;
  ready: Promise<number>;
  shaderCompiler: "naga" | "builtin";
  executeBatch(commands: Array<Record<string, unknown>>): void;
  readBuffer(bufferId: number, offset?: number | bigint, size?: number | bigint): Promise<Uint8Array | null>;
  /** Consume synchronously. The mapped view is valid only during this call. */
  readBuffer(
    bufferId: number,
    offset: number | bigint,
    size: number | bigint,
    consume: (bytes: Uint8Array) => number,
  ): Promise<number | null>;
  getStats(): VulkanWebGPUExecutorStats;
  destroy(): void;
};
