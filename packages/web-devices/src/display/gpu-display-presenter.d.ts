// SPDX-License-Identifier: MIT

import type {
  DisplayPresentEvent,
  DisplaySurfaceCreateEvent,
  DisplaySurfaceDestroyEvent,
} from "./display-imports.js";

export type DisplayPresenterBackend = "webgl2" | "canvas2d" | "none";

export interface GpuDisplayPresenterStats {
  backend: DisplayPresenterBackend;
  surfaceCount: number;
  presentCount: number;
  lastRect: { x: number; y: number; width: number; height: number } | null;
  contextLost: boolean;
  destroyed: boolean;
}

export interface GpuDisplayPresenter {
  readonly backend: DisplayPresenterBackend;
  disp_surface_create(handle: number, width: number, height: number): boolean;
  disp_surface_present(
    handle: number,
    x: number,
    y: number,
    width: number,
    height: number,
    pixels: Uint8Array | Uint8ClampedArray | ArrayBufferView,
  ): boolean;
  disp_surface_destroy(handle: number): boolean;
  onSurfaceCreate(ev?: Pick<DisplaySurfaceCreateEvent, "handle" | "width" | "height"> | null): boolean;
  onPresent(ev?: Pick<DisplayPresentEvent, "handle" | "x" | "y" | "width" | "height" | "pixels"> | null): boolean;
  onSurfaceDestroy(ev?: DisplaySurfaceDestroyEvent | null): boolean;
  getStats(): GpuDisplayPresenterStats;
  destroy(): void;
}

export function createGpuDisplayPresenter(options: {
  canvas: {
    width: number;
    height: number;
    getContext(contextId: string, options?: Record<string, unknown>): unknown;
    addEventListener?(type: string, listener: (ev?: unknown) => void): void;
    removeEventListener?(type: string, listener: (ev?: unknown) => void): void;
  };
  preferWebGL2?: boolean;
  onError?: (err: unknown) => void;
}): GpuDisplayPresenter;
