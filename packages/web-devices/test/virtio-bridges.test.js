// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";

import {
  framebufferPlugin,
  gpuDevice,
  inputDevice,
  soundDevice,
  SoundRingReader,
  SOUND_FORMAT_S16_LE,
  SOUND_FORMAT_U8,
  VirtioInputConfigSelect,
} from "../../kernel/dist/index.js";
import { createFramebuffer } from "../../kernel/dist/framebuffer.js";
import {
  ABS_X,
  ABS_Y,
  BTN_LEFT,
  createFbdevPresenterBridge,
  createGpuDisplayPresenter,
  createVirtioGpuPresenterBridge,
  createVirtioInputBridge,
  createVirtioKeyboardConfig,
  createVirtioPointerConfig,
  createVirtioSoundBridge,
  createWebAudioPlayer,
  EV_ABS,
  EV_KEY,
  EV_REL,
  EV_SYN,
  REL_WHEEL,
  REL_X,
  REL_Y,
  SYN_REPORT,
} from "../src/index.js";

function makeMock2dCanvas() {
  const puts = [];
  const ctx2d = {
    createImageData(width, height) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData(img, x, y) {
      puts.push({ x, y, width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) });
    },
  };
  return {
    width: 0,
    height: 0,
    puts,
    getContext(type) {
      return type === "2d" ? ctx2d : null;
    },
  };
}

function makeMockEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of listeners.get(type) ?? []) {
        fn(ev);
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 400, height: 300 };
    },
  };
}

test("createFbdevPresenterBridge integrates with kernel createFramebuffer and GpuDisplayPresenter", () => {
  const canvas = makeMock2dCanvas();
  const presenter = createGpuDisplayPresenter({ canvas, preferWebGL2: false });
  const bridge = createFbdevPresenterBridge({ presenter, surfaceHandle: 3 });

  // Verify framebufferPlugin accepts bridge directly
  const plugin = framebufferPlugin(bridge);
  assert.equal(plugin.info, undefined);

  const memory = new WebAssembly.Memory({ initial: 2, maximum: 4 });
  const fb = createFramebuffer(memory, bridge);
  const fbAddr = 4096;
  const width = 4;
  const height = 2;
  const stride = width * 4;
  const view = new Uint8Array(memory.buffer, fbAddr, stride * height);

  // BGRA pixel at (x=1, y=0): B=10, G=20, R=30, A=0
  view[4] = 10;
  view[5] = 20;
  view[6] = 30;
  view[7] = 0;

  fb.imports.register(fbAddr, width, height, stride, 32);
  assert.equal(canvas.width, 4);
  assert.equal(canvas.height, 2);

  fb.imports.flush(1, 0, 2, 1);
  assert.equal(canvas.puts.length, 1);
  const put = canvas.puts[0];
  assert.equal(put.x, 1);
  assert.equal(put.y, 0);
  assert.equal(put.width, 2);
  assert.equal(put.height, 1);
  assert.deepEqual(Array.from(put.data.subarray(0, 4)), [30, 20, 10, 255]);

  // Re-register with resized dimensions
  fb.imports.register(fbAddr, 8, 4, 8 * 4, 32);
  assert.equal(canvas.width, 8);
  assert.equal(canvas.height, 4);
  assert.equal(bridge.getStats().registers, 2);

  // RGBA8888 with forceOpaqueAlpha: false preserves alpha
  const rgbaBridge = createFbdevPresenterBridge({
    presenter,
    surfaceHandle: 4,
    format: "rgba8888",
    forceOpaqueAlpha: false,
  });
  const fb2 = createFramebuffer(memory, rgbaBridge);
  view.fill(0);
  view[0] = 11;
  view[1] = 22;
  view[2] = 33;
  view[3] = 44;
  fb2.imports.register(fbAddr, 4, 2, 16, 32);
  fb2.imports.flush(0, 0, 4, 2);
  assert.deepEqual(Array.from(canvas.puts[1].data.subarray(0, 4)), [11, 22, 33, 44]);

  rgbaBridge.destroy();
  bridge.destroy();
  presenter.destroy();
});

test("createVirtioGpuPresenterBridge presents full and partial rects and releases resources", () => {
  const presented = [];
  const destroyedHandles = [];
  const presenter = {
    disp_surface_create() {
      return true;
    },
    disp_surface_present(handle, x, y, width, height, pixels) {
      presented.push({ handle, x, y, width, height, pixels, copy: new Uint8Array(pixels) });
      return true;
    },
    disp_surface_destroy(handle) {
      destroyedHandles.push(handle);
      return true;
    },
  };

  const bridge = createVirtioGpuPresenterBridge({ presenter, surfaceHandleBase: 10 });
  const dev = gpuDevice({ onFlush: bridge.onFlush });
  assert.equal(dev.width, 1280);

  const pixels = new Uint8Array(4 * 3 * 4);
  // Pixel at (1, 1) -> offset (1*4 + 1)*4 = 20
  pixels[20] = 101;
  pixels[21] = 102;
  pixels[22] = 103;
  pixels[23] = 255;

  // Full-frame fast path passes pixels zero-copy
  assert.equal(
    bridge.onFlush({
      resourceId: 7,
      rect: { x: 0, y: 0, width: 4, height: 3 },
      width: 4,
      height: 3,
      pixels,
    }),
    true,
  );
  assert.equal(presented[0].pixels, pixels);
  assert.equal(presented[0].handle, 10);

  // Partial dirty rect (1, 1, 2, 1)
  assert.equal(
    bridge.onFlush({
      resourceId: 7,
      rect: { x: 1, y: 1, width: 2, height: 1 },
      width: 4,
      height: 3,
      pixels,
    }),
    true,
  );
  assert.equal(presented[1].x, 1);
  assert.equal(presented[1].y, 1);
  assert.equal(presented[1].width, 2);
  assert.equal(presented[1].height, 1);
  assert.deepEqual(Array.from(presented[1].copy.subarray(0, 4)), [101, 102, 103, 255]);

  // Multi-resource & release
  assert.equal(
    bridge.onFlush({
      resourceId: 8,
      rect: { x: 0, y: 0, width: 2, height: 2 },
      width: 2,
      height: 2,
      pixels: new Uint8Array(16),
    }),
    true,
  );
  assert.equal(bridge.getStats().surfaceCount, 2);
  assert.equal(bridge.releaseResource(7), true);
  assert.deepEqual(destroyedHandles, [10]);
  assert.equal(bridge.getStats().surfaceCount, 1);

  bridge.destroy();
  assert.deepEqual(destroyedHandles, [10, 11]);
});

test("createVirtioInputBridge translates DOM events into kernel inputDevice batches", () => {
  const kbd = inputDevice(createVirtioKeyboardConfig());
  const ptr = inputDevice(createVirtioPointerConfig({ width: 800, height: 600 }));

  const keyCfg = kbd.queryConfig(VirtioInputConfigSelect.EV_BITS, EV_KEY);
  assert.ok(keyCfg[2] > 0);
  const absXCfg = ptr.queryConfig(VirtioInputConfigSelect.ABS_INFO, ABS_X);
  assert.equal(new DataView(absXCfg.buffer, absXCfg.byteOffset).getInt32(12, true), 799);

  const kbdBatches = [];
  const ptrBatches = [];
  const kbdSink = { sendEvents: (b) => kbdBatches.push(b) };
  const ptrSink = { sendEvents: (b) => ptrBatches.push(b) };

  const el = makeMockEventTarget();
  const win = makeMockEventTarget();

  const bridge = createVirtioInputBridge({
    keyboard: kbdSink,
    pointer: ptrSink,
    element: el,
    windowTarget: win,
    width: 800,
    height: 600,
  });

  win.dispatch("keydown", { code: "KeyA", repeat: false, preventDefault() {} });
  win.dispatch("keydown", { code: "KeyA", repeat: true, preventDefault() {} });
  win.dispatch("keyup", { code: "KeyA", preventDefault() {} });

  assert.deepEqual(kbdBatches, [
    [{ type: EV_KEY, code: 30, value: 1 }, { type: EV_SYN, code: SYN_REPORT, value: 0 }],
    [{ type: EV_KEY, code: 30, value: 2 }, { type: EV_SYN, code: SYN_REPORT, value: 0 }],
    [{ type: EV_KEY, code: 30, value: 0 }, { type: EV_SYN, code: SYN_REPORT, value: 0 }],
  ]);

  // Pointer move: client (210, 170) inside rect (10, 20, 400x300) -> (400, 300) in 800x600
  el.dispatch("pointermove", { clientX: 210, clientY: 170 });
  el.dispatch("pointerdown", { clientX: 210, clientY: 170, button: 0, preventDefault() {} });
  el.dispatch("wheel", { deltaY: -120, deltaX: 0, preventDefault() {} });

  // Hold KeyA and verify blur releases held keys & buttons
  win.dispatch("keydown", { code: "KeyA", repeat: false, preventDefault() {} });
  win.dispatch("blur", {});

  assert.deepEqual(ptrBatches[0], [
    { type: EV_ABS, code: ABS_X, value: 400 },
    { type: EV_ABS, code: ABS_Y, value: 300 },
    { type: EV_SYN, code: SYN_REPORT, value: 0 },
  ]);
  assert.deepEqual(ptrBatches[2], [
    { type: EV_KEY, code: BTN_LEFT, value: 1 },
    { type: EV_SYN, code: SYN_REPORT, value: 0 },
  ]);
  assert.deepEqual(ptrBatches[3], [
    { type: EV_REL, code: REL_WHEEL, value: 1 },
    { type: EV_SYN, code: SYN_REPORT, value: 0 },
  ]);
  // Blur released BTN_LEFT & KeyA
  assert.deepEqual(ptrBatches[4], [
    { type: EV_KEY, code: BTN_LEFT, value: 0 },
    { type: EV_SYN, code: SYN_REPORT, value: 0 },
  ]);
  assert.deepEqual(kbdBatches[4], [
    { type: EV_KEY, code: 30, value: 0 },
    { type: EV_SYN, code: SYN_REPORT, value: 0 },
  ]);

  // Relative pointer mode
  const relBatches = [];
  const relBridge = createVirtioInputBridge({
    pointer: { sendEvents: (b) => relBatches.push(b) },
    pointerMode: "relative",
  });
  relBridge.sendPointerMove(0, 0, 5, -3);
  assert.deepEqual(relBatches[0], [
    { type: EV_REL, code: REL_X, value: 5 },
    { type: EV_REL, code: REL_Y, value: -3 },
    { type: EV_SYN, code: SYN_REPORT, value: 0 },
  ]);

  bridge.detach();
  assert.equal(win.listenerCount("keydown"), 0);
  assert.equal(el.listenerCount("pointermove"), 0);
});

test("createVirtioSoundBridge drains kernel SoundRingReader into WebAudioPlayer", () => {
  const dev = soundDevice({ ringCapacityBytes: 4096 });
  const reader = new SoundRingReader(dev.ring);
  const recordedSamples = [];
  const player = createWebAudioPlayer();
  const wrappedPlayer = {
    enqueuePcm(args) {
      recordedSamples.push(new Float32Array(args.samples));
      return player.enqueuePcm(args);
    },
    resume: () => player.resume(),
    setPaused: (h, p) => player.setPaused(h, p),
    closeStream: (h) => player.closeStream(h),
    getStats: () => player.getStats(),
  };

  const bridge = createVirtioSoundBridge({ player: wrappedPlayer, streamHandle: 2 });

  const s16 = new Int16Array([0, 16384, -16384, 32767]);
  const s16Bytes = new Uint8Array(s16.buffer, s16.byteOffset, s16.byteLength);
  const u8Bytes = new Uint8Array([128, 255, 0]);

  dev.writer.writeEvent("start");
  dev.writer.writePcm({ rate: 48000, channels: 2, format: SOUND_FORMAT_S16_LE, frameBytes: 4 }, s16Bytes);
  dev.writer.writePcm({ rate: 44100, channels: 1, format: SOUND_FORMAT_U8, frameBytes: 1 }, u8Bytes);
  dev.writer.writeEvent("stop");
  dev.writer.writeEvent("close");

  const drained = bridge.drainRing(reader);
  assert.equal(drained, 5);
  assert.equal(bridge.getStats().chunks, 2);
  assert.equal(bridge.getStats().frames, 5); // 2 stereo + 3 mono frames
  assert.equal(bridge.getStats().events, 3);
  assert.equal(player.getStats().pcmFramesReceived, 5);

  // S16_LE conversion accuracy
  assert.ok(Math.abs(recordedSamples[0][0] - 0) < 1e-6);
  assert.ok(Math.abs(recordedSamples[0][1] - 0.5) < 1e-4);
  assert.ok(Math.abs(recordedSamples[0][2] + 0.5) < 1e-4);
  assert.ok(Math.abs(recordedSamples[0][3] - 32767 / 32768) < 1e-4);

  // U8 conversion accuracy
  assert.ok(Math.abs(recordedSamples[1][0] - 0) < 1e-6);
  assert.ok(Math.abs(recordedSamples[1][1] - 127 / 128) < 1e-4);
  assert.ok(Math.abs(recordedSamples[1][2] + 1) < 1e-6);

  bridge.destroy();
  player.close();
});
