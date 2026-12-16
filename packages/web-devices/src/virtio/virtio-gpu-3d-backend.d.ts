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
  handleCommand(type: number, reqBytes: Uint8Array, respCapacity?: number): Uint8Array | null;
  getContext(ctxId: number): VirtioGpu3dContext | undefined;
  getResource(resourceId: number): VirtioGpu3dResource | undefined;
  getStats(): VirtioGpu3dBackendStats;
  destroy(): void;
}

export declare function createVirtioGpu3dBackend(
  options: VirtioGpu3dBackendOptions,
): VirtioGpu3dBackend;
