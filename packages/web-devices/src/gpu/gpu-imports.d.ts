// SPDX-License-Identifier: MIT

export const WASM_GPU_ABI_VERSION: number;
export const WASM_GPU_RING_MAGIC: number;
export const WASM_GPU_RING_HEADER_BYTES: number;
export const WASM_GPU_CMD_HEADER_BYTES: number;
export const WASM_GPU_CMD_ALIGN: number;

export const WasmGpuSubmitFlags: Readonly<{
  NONE: 0;
  PRESENT: 1;
  SYNC: 2;
}>;

export const WasmGpuOpcode: Readonly<Record<string, number>>;

export interface GpuBatchEvent {
  ctxHandle: number;
  flags: number;
  commands: Array<Record<string, unknown>>;
}

export interface GpuSwapBuffersEvent {
  ctxHandle: number;
  dispHandle: number;
  swapInterval: number;
  backend?: string;
  detail?: string;
  width?: number;
  height?: number;
}

export interface GpuBackendInfo {
  kind: "webgpu" | "webgl2" | "software" | "trace" | string;
  detail: string;
  shaderCompiler?: "naga" | "builtin";
  wgslCache?: string;
  wgslCacheEntries?: number;
}

export function createStagingSlab(initialBytes?: number): {
  buffer: Uint8Array;
  empty: Uint8Array;
  cursor: number;
  dv: DataView | null;
  stagingDv: DataView | null;
  stagingDvBuffer: ArrayBufferLike | null;
};

export function copyStagingRange(
  stagingView: Uint8Array,
  offset: number,
  size: number,
  slab?: ReturnType<typeof createStagingSlab> | null,
): Uint8Array;

export function createSoftwareRasterBackend(options?: {
  display?: unknown;
  nagaCompile?: (bytes: Uint8Array, info: unknown) => string;
  persistentCache?: unknown;
  onBatch?: (event: GpuBatchEvent) => void;
  onSwapBuffers?: (event: GpuSwapBuffersEvent) => void;
}): unknown;

export function createTraceBackend(options?: {
  onBatch?: (event: GpuBatchEvent) => void;
  onSwapBuffers?: (event: GpuSwapBuffersEvent) => void;
}): unknown;

export function createWebGPUBackend(options?: Record<string, unknown>): unknown;

export function normalizeGlslTo300Es(source: string, shaderType?: number): string;

export function createWebGL2Backend(options?: {
  gl?: unknown;
  canvas?: unknown;
  detail?: string;
  onResize?: (width: number, height: number) => void;
  onSwapBuffers?: (event: GpuSwapBuffersEvent) => void;
}): unknown;

export function createGpuImports(options?: {
  memory?: WebAssembly.Memory;
  allowPerContextMemory?: boolean;
  display?: unknown;
  backend?: unknown;
  gpuDevice?: unknown;
  canvasContext?: unknown;
  canvas?: unknown;
  gl?: unknown;
  glCanvas?: unknown;
  glDetail?: string;
  format?: string;
  detail?: string;
  nagaCompile?: (bytes: Uint8Array, info: unknown) => string;
  persistentCache?: unknown;
  onResize?: (width: number, height: number) => void;
  onBatch?: (event: GpuBatchEvent) => void;
  onSwapBuffers?: (event: GpuSwapBuffersEvent) => void;
  maxContexts?: number;
}): {
  imports: {
    wasm_gpu: {
      context_create(
        dispHandle: number,
        cmdRingPtr: bigint,
        cmdRingBytes: number,
        stagingPtr: bigint,
        stagingBytes: number,
      ): number;
      context_destroy(ctxHandle: number): number;
      submit(ctxHandle: number, writeOffset: number, flags: number): number;
      buffer_readback(
        ctxHandle: number,
        bufferId: number,
        offset: bigint,
        dstPtr: bigint,
        sizeBytes: number,
      ): number;
    };
  };
  backend: unknown;
  backendInfo: GpuBackendInfo;
  retire(): void;
  close(): void;
};

export declare function decodeGpuCommandBytes(
  commandBytes: Uint8Array,
  stagingBytes?: Uint8Array,
  outCommands?: unknown[],
  stagingSlab?: unknown,
): unknown[];
