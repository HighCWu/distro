// SPDX-License-Identifier: MIT

export const FEX_DISP_ABI_VERSION: number;
export const FEX_DISP_EVENT_RING_HEADER_BYTES: number;
export const FEX_DISP_EVENT_BYTES: number;
export const FEX_DISP_EVENT_RING_CAPACITY: number;
export const FEX_DISP_CLIPBOARD_BUFFER_BYTES: number;
export function createSharedClipboardBuffer(byteLength?: number): SharedArrayBuffer | ArrayBuffer;
export function writeClipboardToSharedBuffer(sab: SharedArrayBuffer | ArrayBuffer, text: string): number;
export function readClipboardFromSharedBuffer(sab: SharedArrayBuffer | ArrayBuffer): string;

export const FexDispPixelFormat: Readonly<{
  ARGB8888: 1;
  RGBA8888: 2;
  ABGR8888: 3;
  XRGB8888: 4;
}>;

export const FexDispPresentFlags: Readonly<{
  NONE: 0;
  VSYNC: 1;
  FULL: 2;
}>;

export const FexDispEventType: Readonly<{
  NONE: 0;
  QUIT: 1;
  KEY_DOWN: 2;
  KEY_UP: 3;
  MOUSE_MOTION: 4;
  MOUSE_BUTTON_DOWN: 5;
  MOUSE_BUTTON_UP: 6;
  MOUSE_WHEEL: 7;
  WINDOW_RESIZE: 8;
}>;

export function createSharedInputRing(capacity?: number): SharedArrayBuffer | ArrayBuffer;
export function registerSharedInputRing(
  ringSet: Set<SharedArrayBuffer | ArrayBuffer>,
  ring: SharedArrayBuffer | ArrayBuffer | null | undefined,
  tagMap?: WeakMap<object, number> | null,
): boolean;
export function pushEventToSharedRing(sab: SharedArrayBuffer | ArrayBuffer, event: DisplayInputEvent): boolean;

export interface DisplaySurfaceCreateEvent {
  handle: number;
  width: number;
  height: number;
  format: number;
  strideBytes: number;
  sharedInputRing: SharedArrayBuffer | ArrayBuffer;
}

export interface DisplaySurfaceDestroyEvent {
  handle: number;
}

export interface DisplayPresentEvent {
  handle: number;
  x: number;
  y: number;
  width: number;
  height: number;
  flags: number;
  pixels: Uint8Array | Uint8ClampedArray;
}

export interface DisplayInputEvent {
  type: number;
  timestampMs?: number;
  keyOrButton?: number;
  modifiers?: number;
  x?: number;
  y?: number;
  dx?: number;
  dy?: number;
}

export function createDisplayImports(options: {
  memory: WebAssembly.Memory;
  onSurfaceCreate?: (event: DisplaySurfaceCreateEvent) => void;
  onSurfaceDestroy?: (event: DisplaySurfaceDestroyEvent) => void;
  onPresent?: (event: DisplayPresentEvent) => void;
  onClipboardSet?: (text: string) => void;
  sharedInputRing?: SharedArrayBuffer | ArrayBuffer;
  sharedClipboardBuffer?: SharedArrayBuffer | ArrayBuffer;
  maxSurfaces?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxQueuedEvents?: number;
}): {
  imports: {
    wasm_display_v1: {
      surface_create(
        width: number,
        height: number,
        format: number,
        shmGuestPtr: bigint | number,
        strideBytes: number,
      ): number;
      surface_destroy(handle: number): number;
      surface_present(
        handle: number,
        x: number,
        y: number,
        w: number,
        h: number,
        flags: number,
      ): number;
      poll_events(
        handle: number,
        ringPtr: bigint | number,
        maxEvents: number,
      ): number;
      clipboard_set(utf8Ptr: bigint | number, utf8Len: number): number;
      clipboard_get(outPtr: bigint | number, outCap: number): number;
    };
    fex_disp_v1: {
      surface_create(
        width: number,
        height: number,
        format: number,
        shmGuestPtr: bigint,
        strideBytes: number,
      ): number;
      surface_destroy(handle: number): number;
      surface_present(
        handle: number,
        x: number,
        y: number,
        w: number,
        h: number,
        flags: number,
      ): number;
      poll_events(handle: number, ringPtr: bigint, maxEvents: number): number;
      clipboard_set(utf8Ptr: bigint | number, utf8Len: number): number;
      clipboard_get(outPtr: bigint | number, outCap: number): number;
    };
  };
  sharedInputRing: SharedArrayBuffer | ArrayBuffer;
  sharedClipboardBuffer: SharedArrayBuffer | ArrayBuffer;
  getSurface(handle: number): {
    handle: number;
    width: number;
    height: number;
    format: number;
    strideBytes: number;
    byteLength: number;
  } | undefined;
  writeSurfaceRgba(
    handle: number,
    rgbaPixels: Uint8Array | Uint32Array,
    x?: number,
    y?: number,
    w?: number,
    h?: number,
  ): number;
  pushEvent(event: DisplayInputEvent): boolean;
  getInputStats(): {
    pollEventsCalls: number;
    sharedRingPopped: number;
    eventsDelivered: number;
    queuedEvents: number;
  };
  retire(): void;
  close(): void;
};
