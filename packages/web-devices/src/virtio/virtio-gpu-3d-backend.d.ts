// SPDX-License-Identifier: MIT

export declare const VIRTIO_GPU_CAPSET_WFGP: number;
export declare const LINUX_DRM_RING_PACKET_MAGIC: number;
export declare const LINUX_DRM_RING_PACKET_HEADER_BYTES: number;

export interface VirtioGpu3dContext {
  handle: number;
  dispHandle: number;
  surfaceHandle: number;
  resources: Set<number>;
  staging: Uint8Array;
  submits: number;
}

export interface VirtioGpu3dResource {
  id: number;
  target: number;
  format: number;
  bind: number;
  width: number;
  height: number;
  depth: number;
  arraySize: number;
  lastLevel: number;
  nrSamples: number;
  flags: number;
  backing: Array<{ addr: number; length: number }>;
  data: Uint8Array | null;
}

export interface VirtioGpu3dExecutionBackend {
  createContext?(ctx: VirtioGpu3dContext): void;
  destroyContext?(ctx: VirtioGpu3dContext): void;
  executeBatch(ctx: VirtioGpu3dContext, commands: unknown[], flags: number): void;
}

export interface VirtioGpu3dBackendOptions {
  backend: VirtioGpu3dExecutionBackend;
  capsetId?: number;
  maxCmdBytes?: number;
  maxResourceBytes?: number;
}

export interface VirtioGpu3dBackendStats {
  contexts: number;
  resources: number;
  submits: number;
  commandsDecoded: number;
  errors: number;
  destroyed: boolean;
}

export interface VirtioGpu3dBackend {
  readonly numCapsets: number;
  handleCommand(
    type: number,
    reqBytes: Uint8Array,
    respCapacity?: number,
    memory?: WebAssembly.Memory,
  ): Uint8Array | null;
  getContext(ctxId: number): VirtioGpu3dContext | undefined;
  getResource(resourceId: number): VirtioGpu3dResource | undefined;
  setContextStaging(ctxId: number, resourceIdOrBytes: number | Uint8Array): boolean;
  getStats(): VirtioGpu3dBackendStats;
  destroy(): void;
}

export declare function createVirtioGpu3dBackend(
  options: VirtioGpu3dBackendOptions,
): VirtioGpu3dBackend;
