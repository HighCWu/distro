// SPDX-License-Identifier: MIT

export const WL_SHM_FORMAT_ARGB8888: number;
export const WL_SHM_FORMAT_XRGB8888: number;
export const WL_SHM_FORMAT_RGBA8888: number;
export const WL_SHM_FORMAT_ABGR8888: number;

export function createWaylandCompositor(options?: {
  memory?: WebAssembly.Memory;
  display?: {
    surface_create(w: number, h: number, fmt: number, ptr: bigint, stride: number): number;
    surface_destroy(handle: number): number;
    surface_present(handle: number, x: number, y: number, w: number, h: number, flags: number): number;
  };
  gpu?: unknown;
  onGpuPresent?: (ev: unknown) => void;
  onTitleChange?: (ev: { toplevelId: number; surfaceId: number; title: string }) => void;
  onXdgConfigure?: (ev: {
    toplevelId: number;
    xdgSurfaceId: number;
    surfaceId: number;
    serial: number;
    width: number;
    height: number;
    states: string[];
  }) => void;
  onXdgClose?: (ev: { toplevelId: number; surfaceId: number }) => void;
  onPopupConfigure?: (ev: {
    popupId: number;
    xdgSurfaceId: number;
    surfaceId: number;
    serial: number;
    x: number;
    y: number;
    width: number;
    height: number;
  }) => void;
  onPopupDone?: (ev: { popupId: number; xdgSurfaceId: number; surfaceId: number }) => void;
  onKeyboardEvent?: (ev: unknown) => void;
  onPointerEvent?: (ev: unknown) => void;
  onClipboardChange?: (ev: {
    sourceId: number;
    serial: number;
    offerId: number;
    mimeTypes: string[];
    text: string | null;
  }) => void;
}): Record<string, unknown>;

export const DOM_CODE_TO_EVDEV: Readonly<Record<string, number>>;

export function attachDisplayInput(
  canvas: {
    width?: number;
    height?: number;
    ownerDocument?: { defaultView?: unknown } | null;
    getBoundingClientRect?: () => { left?: number; top?: number; width: number; height: number };
    addEventListener?(type: string, listener: (ev?: unknown) => void, options?: unknown): void;
    removeEventListener?(type: string, listener: (ev?: unknown) => void): void;
    focus?(): void;
  } | null | undefined,
  options?: {
    compositor?: { dispatchInputEvent?(event: Record<string, unknown>): void } | null;
    pushToRing?: ((event: Record<string, unknown>) => void) | null;
    windowTarget?: {
      addEventListener?(type: string, listener: (ev?: unknown) => void): void;
      removeEventListener?(type: string, listener: (ev?: unknown) => void): void;
    } | null;
  },
): { detach(): void };
