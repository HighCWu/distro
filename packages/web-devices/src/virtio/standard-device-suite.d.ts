// SPDX-License-Identifier: MIT

import type {
  FbdevPresenterBridge,
  FbdevPresenterBridgeStats,
  FbdevPresenterLike,
} from "./fbdev-presenter-bridge.js";
import type {
  VirtioGpu3dBackend,
  VirtioGpu3dBackendStats,
  VirtioGpu3dExecutionBackend,
} from "./virtio-gpu-3d-backend.js";
import type {
  VirtioGpuPresenterBridge,
  VirtioGpuPresenterBridgeStats,
} from "./virtio-gpu-presenter-bridge.js";
import type {
  VirtioInputBridge,
  VirtioInputBridgeStats,
  VirtioInputDeviceLike,
  VirtioKeyboardConfig,
  VirtioPointerConfig,
} from "./virtio-input-bridge.js";
import type {
  VirtioSoundBridge,
  VirtioSoundBridgeStats,
  VirtioSoundPlayerLike,
  VirtioSoundRingReaderLike,
} from "./virtio-sound-bridge.js";

export interface StandardDeviceSuiteOptions {
  presenter?: FbdevPresenterLike | null;
  player?: VirtioSoundPlayerLike | null;
  gpuBackend3d?: VirtioGpu3dExecutionBackend | null;
  element?: unknown;
  windowTarget?: unknown;
  width?: number;
  height?: number;
  fbdevFormat?: "bgra8888" | "rgba8888";
  fbdevForceOpaqueAlpha?: boolean;
  pointerMode?: "absolute" | "relative";
  soundStreamHandle?: number;
  soundRingCapacityBytes?: number;
  soundUseCallbacks?: boolean;
}

export interface StandardDeviceKernelLike {
  framebufferPlugin?(options?: unknown): unknown;
  gpuDevice?(options?: unknown): unknown;
  inputDevice?(options?: unknown): VirtioInputDeviceLike;
  soundDevice?(options?: unknown): { ring: SharedArrayBuffer };
  SoundRingReader?: new (ring: SharedArrayBuffer) => VirtioSoundRingReaderLike;
}

export interface StandardDeviceKernelPlugins {
  plugins: unknown[];
  fb: unknown;
  gpu: unknown;
  keyboard: VirtioInputDeviceLike | null;
  pointer: VirtioInputDeviceLike | null;
  sound: { ring: SharedArrayBuffer } | null;
}

export interface StandardDeviceSuiteStats {
  fbdev: FbdevPresenterBridgeStats | null;
  gpuPresenter: VirtioGpuPresenterBridgeStats | null;
  gpu3d: VirtioGpu3dBackendStats | null;
  input: VirtioInputBridgeStats;
  sound: VirtioSoundBridgeStats | null;
  destroyed: boolean;
}

export interface StandardDeviceSuite {
  readonly fbdev: FbdevPresenterBridge | null;
  readonly gpuPresenter: VirtioGpuPresenterBridge | null;
  readonly gpu3d: VirtioGpu3dBackend | null;
  readonly input: VirtioInputBridge;
  readonly sound: VirtioSoundBridge | null;
  readonly keyboardConfig: VirtioKeyboardConfig;
  readonly pointerConfig: VirtioPointerConfig;
  createKernelPlugins(kernel: StandardDeviceKernelLike): StandardDeviceKernelPlugins;
  drainAudio(reader?: VirtioSoundRingReaderLike | null): number;
  resize(nextWidth: number, nextHeight: number): void;
  getStats(): StandardDeviceSuiteStats;
  destroy(): void;
}

export declare function createStandardDeviceSuite(
  options?: StandardDeviceSuiteOptions,
): StandardDeviceSuite;
