// SPDX-License-Identifier: MIT

import type { FbdevPresenterLike } from "./fbdev-presenter-bridge.js";

export interface VirtioGpuFlushEvent {
  resourceId: number;
  rect: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
  pixels: Uint8Array;
}

export interface VirtioGpuPresenterBridgeOptions {
  presenter: FbdevPresenterLike;
  surfaceHandleBase?: number;
}

export interface VirtioGpuPresenterBridgeStats {
  flushes: number;
  surfaceCount: number;
  lastResourceId: number;
  destroyed: boolean;
}

export interface VirtioGpuPresenterBridge {
  onFlush(event: VirtioGpuFlushEvent): boolean;
  releaseResource(resourceId: number): boolean;
  getStats(): VirtioGpuPresenterBridgeStats;
  destroy(): void;
}

export declare function createVirtioGpuPresenterBridge(
  options: VirtioGpuPresenterBridgeOptions,
): VirtioGpuPresenterBridge;
