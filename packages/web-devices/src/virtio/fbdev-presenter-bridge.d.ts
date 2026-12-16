// SPDX-License-Identifier: MIT

export interface FbdevPresenterLike {
  disp_surface_create(handle: number, width: number, height: number): boolean;
  disp_surface_present(
    handle: number,
    x: number,
    y: number,
    width: number,
    height: number,
    pixels: Uint8Array,
  ): boolean;
  disp_surface_destroy?(handle: number): boolean;
}

export interface FbdevBridgeInfo {
  width: number;
  height: number;
  stride?: number;
  bpp?: number;
}

export interface FbdevBridgeRect {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface FbdevBridgeState {
  getPixelView?(): Uint8Array | undefined;
  readPixels(): Uint8Array | undefined;
}

export interface FbdevPresenterBridgeOptions {
  presenter: FbdevPresenterLike;
  surfaceHandle?: number;
  format?: "bgra8888" | "rgba8888";
  forceOpaqueAlpha?: boolean;
}

export interface FbdevPresenterBridgeStats {
  registers: number;
  flushes: number;
  width: number;
  height: number;
  lastRect: { x: number; y: number; width: number; height: number } | null;
  destroyed: boolean;
}

export interface FbdevPresenterBridge {
  onRegister(info: FbdevBridgeInfo, state?: FbdevBridgeState): boolean;
  onFlush(rect: FbdevBridgeRect, state: FbdevBridgeState): boolean;
  getStats(): FbdevPresenterBridgeStats;
  destroy(): void;
}

export declare function createFbdevPresenterBridge(
  options: FbdevPresenterBridgeOptions,
): FbdevPresenterBridge;
