// SPDX-License-Identifier: MIT

import { createFbdevPresenterBridge } from "./fbdev-presenter-bridge.js";
import { createVirtioGpu3dBackend } from "./virtio-gpu-3d-backend.js";
import { createVirtioGpuPresenterBridge } from "./virtio-gpu-presenter-bridge.js";
import {
  createVirtioInputBridge,
  createVirtioKeyboardConfig,
  createVirtioPointerConfig,
} from "./virtio-input-bridge.js";
import { createVirtioSoundBridge } from "./virtio-sound-bridge.js";

/**
 * Creates a unified standard Linux device bridge suite (`fbdev`, `virtio-gpu`
 * 2D+3D, `virtio-input`, `virtio-snd`) with zero runtime dependency on
 * `@wasys-dev/kernel`.
 */
export function createStandardDeviceSuite(options = {}) {
  const {
    presenter = null,
    player = null,
    gpuBackend3d = null,
    element = null,
    windowTarget = null,
    width = 1280,
    height = 720,
    fbdevFormat = "bgra8888",
    fbdevForceOpaqueAlpha = true,
    pointerMode = "absolute",
    soundStreamHandle = 1,
    soundRingCapacityBytes,
    soundUseCallbacks = true,
  } = options;

  let destroyed = false;
  let activeKeyboard = null;
  let activePointer = null;
  let soundRingReader = null;

  const fbdev = presenter
    ? createFbdevPresenterBridge({
        presenter,
        surfaceHandle: 1,
        format: fbdevFormat,
        forceOpaqueAlpha: fbdevForceOpaqueAlpha,
      })
    : null;

  const gpuPresenter = presenter
    ? createVirtioGpuPresenterBridge({
        presenter,
        surfaceHandleBase: 2,
      })
    : null;

  const gpu3d = gpuBackend3d
    ? createVirtioGpu3dBackend({
        backend: gpuBackend3d,
      })
    : null;

  const sound = player
    ? createVirtioSoundBridge({
        player,
        streamHandle: soundStreamHandle,
      })
    : null;

  const keyboardConfig = createVirtioKeyboardConfig();
  const pointerConfig = createVirtioPointerConfig({
    width,
    height,
    absolute: pointerMode !== "relative",
  });

  const keyboardSink = {
    sendEvents(batch) {
      activeKeyboard?.sendEvents?.(batch);
    },
  };

  const pointerSink = {
    sendEvents(batch) {
      activePointer?.sendEvents?.(batch);
    },
  };

  const input = createVirtioInputBridge({
    keyboard: keyboardSink,
    pointer: pointerSink,
    element,
    windowTarget,
    pointerMode,
    width,
    height,
  });

  function createKernelPlugins(kernel = {}) {
    if (destroyed) {
      throw new Error("StandardDeviceSuite has been destroyed");
    }
    const fb =
      fbdev && typeof kernel.framebufferPlugin === "function"
        ? kernel.framebufferPlugin(fbdev)
        : null;
    const gpu =
      (gpuPresenter || gpu3d) && typeof kernel.gpuDevice === "function"
        ? kernel.gpuDevice({
            width,
            height,
            onFlush: gpuPresenter?.onFlush,
            backend: gpu3d ?? undefined,
          })
        : null;
    const keyboard =
      typeof kernel.inputDevice === "function" ? kernel.inputDevice(keyboardConfig) : null;
    const pointer =
      typeof kernel.inputDevice === "function" ? kernel.inputDevice(pointerConfig) : null;
    const soundDev =
      sound && typeof kernel.soundDevice === "function"
        ? kernel.soundDevice({
            ringCapacityBytes: soundRingCapacityBytes,
            onPcm: soundUseCallbacks ? sound.onPcm : undefined,
            onEvent: soundUseCallbacks ? sound.onEvent : undefined,
          })
        : null;

    activeKeyboard = keyboard;
    activePointer = pointer;
    if (!soundUseCallbacks && soundDev && typeof kernel.SoundRingReader === "function") {
      soundRingReader = new kernel.SoundRingReader(soundDev.ring);
    }

    const plugins = [fb, gpu, keyboard, pointer, soundDev].filter(Boolean);
    return {
      plugins,
      fb,
      gpu,
      keyboard,
      pointer,
      sound: soundDev,
    };
  }

  function drainAudio(reader = soundRingReader) {
    if (destroyed || !sound || !reader) return 0;
    return sound.drainRing(reader);
  }

  function resize(nextWidth, nextHeight) {
    if (destroyed) return;
    input.resize(nextWidth, nextHeight);
  }

  function getStats() {
    return {
      fbdev: fbdev?.getStats() ?? null,
      gpuPresenter: gpuPresenter?.getStats() ?? null,
      gpu3d: gpu3d?.getStats() ?? null,
      input: input.getStats(),
      sound: sound?.getStats() ?? null,
      destroyed,
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    input.destroy();
    fbdev?.destroy();
    gpuPresenter?.destroy();
    gpu3d?.destroy();
    sound?.destroy();
    activeKeyboard = null;
    activePointer = null;
    soundRingReader = null;
  }

  return {
    fbdev,
    gpuPresenter,
    gpu3d,
    input,
    sound,
    keyboardConfig,
    pointerConfig,
    createKernelPlugins,
    drainAudio,
    resize,
    getStats,
    destroy,
  };
}
