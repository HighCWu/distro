// SPDX-License-Identifier: MIT

export declare const EV_SYN: number;
export declare const EV_KEY: number;
export declare const EV_REL: number;
export declare const EV_ABS: number;

export declare const SYN_REPORT: number;

export declare const REL_X: number;
export declare const REL_Y: number;
export declare const REL_HWHEEL: number;
export declare const REL_WHEEL: number;

export declare const ABS_X: number;
export declare const ABS_Y: number;

export declare const BTN_LEFT: number;
export declare const BTN_RIGHT: number;
export declare const BTN_MIDDLE: number;
export declare const BTN_SIDE: number;
export declare const BTN_EXTRA: number;

export declare const DOM_BUTTON_TO_EVDEV: Readonly<Record<number, number>>;
export declare const VIRTIO_DOM_CODE_TO_EVDEV: Readonly<Record<string, number>>;

export interface VirtioInputEventLike {
  type: number;
  code: number;
  value: number;
}

export interface VirtioInputDeviceLike {
  sendEvent?(event: VirtioInputEventLike): void;
  sendEvents?(events: readonly VirtioInputEventLike[]): void;
}

export interface VirtioKeyboardConfig {
  name: string;
  evBits: Record<number, number[]>;
  [key: string]: unknown;
}

export interface VirtioPointerConfigOptions {
  width?: number;
  height?: number;
  absolute?: boolean;
  name?: string;
  [key: string]: unknown;
}

export interface VirtioPointerConfig {
  name: string;
  evBits: Record<number, number[]>;
  absInfo?: Record<number, { min: number; max: number }>;
  [key: string]: unknown;
}

export interface VirtioInputBridgeOptions {
  keyboard?: VirtioInputDeviceLike | null;
  pointer?: VirtioInputDeviceLike | null;
  element?: unknown;
  windowTarget?: unknown;
  pointerMode?: "absolute" | "relative";
  width?: number;
  height?: number;
  preventDefault?: boolean;
}

export interface VirtioInputBridgeStats {
  keyEvents: number;
  pointerEvents: number;
  wheelEvents: number;
  pressedKeys: number;
  pressedButtons: number;
  width: number;
  height: number;
}

export interface VirtioInputBridge {
  sendKey(domCodeOrEvdev: string | number, value: number): boolean;
  sendPointerMove(x: number, y: number, dx?: number, dy?: number): boolean;
  sendPointerButton(domButtonOrEvdev: number, pressed: boolean): boolean;
  sendWheel(deltaY: number, deltaX?: number): boolean;
  releaseAll(): void;
  resize(nextWidth: number, nextHeight: number): void;
  attach(el: unknown, winTarget?: unknown): void;
  detach(): void;
  destroy(): void;
  getStats(): VirtioInputBridgeStats;
}

export declare function createVirtioKeyboardConfig(
  overrides?: Record<string, unknown>,
): VirtioKeyboardConfig;

export declare function createVirtioPointerConfig(
  options?: VirtioPointerConfigOptions,
): VirtioPointerConfig;

export declare function createVirtioInputBridge(
  options?: VirtioInputBridgeOptions,
): VirtioInputBridge;
