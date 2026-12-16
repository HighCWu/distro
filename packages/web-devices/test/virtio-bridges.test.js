// SPDX-License-Identifier: MIT
import test from "node:test";
import assert from "node:assert/strict";

import {
  framebufferPlugin,
  GPU_CMD,
  GPU_RESP,
  gpuDevice,
  inputDevice,
  soundDevice,
  SoundRingReader,
  SOUND_FORMAT_S16_LE,
  SOUND_FORMAT_U8,
  VirtioInputConfigSelect,
} from "../../kernel/dist/index.js";
import { close_virtio_device, virtio_imports } from "../../kernel/dist/virtio/core.js";
import { createFramebuffer } from "../../kernel/dist/framebuffer.js";
import {
  ABS_X,
  ABS_Y,
  BTN_LEFT,
  createDisplayImports,
  createFbdevPresenterBridge,
  createGpuDisplayPresenter,
  createSoftwareRasterBackend,
  createStandardDeviceSuite,
  createTraceBackend,
  createVirtioGpu3dBackend,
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
  LINUX_DRM_RING_PACKET_MAGIC,
  REL_WHEEL,
  REL_X,
  REL_Y,
  SYN_REPORT,
  VIRTIO_GPU_CAPSET_WFGP,
  WasmGpuOpcode,
  WasmGpuSubmitFlags,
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

test("fbdev, virtio-gpu, input, and sound bridges handle SharedArrayBuffer, unaligned PCM, and destroy()", () => {
  // 1. SharedArrayBuffer-backed fbdev (32-bit BGRA swizzle + SAB-safe rgba8888 copy)
  const sabMem = new WebAssembly.Memory({ initial: 2, maximum: 4, shared: true });
  const sabCanvas = makeMock2dCanvas();
  const sabPresenter = createGpuDisplayPresenter({ canvas: sabCanvas, preferWebGL2: false });
  const sabFbBridge = createFbdevPresenterBridge({ presenter: sabPresenter, surfaceHandle: 1 });
  const fb = createFramebuffer(sabMem, sabFbBridge);
  const fbAddr = 4096;
  const view = new Uint8Array(sabMem.buffer, fbAddr, 4 * 2 * 4);
  view[0] = 5;  // B
  view[1] = 15; // G
  view[2] = 25; // R
  view[3] = 0;  // A
  fb.imports.register(fbAddr, 4, 2, 16, 32);
  fb.imports.flush(0, 0, 4, 2);
  assert.deepEqual(Array.from(sabCanvas.puts[0].data.subarray(0, 4)), [25, 15, 5, 255]);

  const sabRgbaBridge = createFbdevPresenterBridge({
    presenter: sabPresenter,
    surfaceHandle: 2,
    format: "rgba8888",
    forceOpaqueAlpha: false,
  });
  const fbRgba = createFramebuffer(sabMem, sabRgbaBridge);
  view[0] = 77;
  view[1] = 88;
  view[2] = 99;
  view[3] = 111;
  fbRgba.imports.register(fbAddr, 4, 2, 16, 32);
  fbRgba.imports.flush(0, 0, 4, 2);
  assert.deepEqual(Array.from(sabCanvas.puts[1].data.subarray(0, 4)), [77, 88, 99, 111]);

  // 2. SharedArrayBuffer-backed virtio-gpu full-frame copies out of SAB safely
  let presentedBuf = null;
  const gpuBridge = createVirtioGpuPresenterBridge({
    presenter: {
      disp_surface_create: () => true,
      disp_surface_present: (_h, _x, _y, _w, _h2, px) => {
        presentedBuf = px.buffer;
        return true;
      },
    },
  });
  const sabPixels = new Uint8Array(new SharedArrayBuffer(2 * 2 * 4));
  gpuBridge.onFlush({ resourceId: 1, rect: { x: 0, y: 0, width: 2, height: 2 }, width: 2, height: 2, pixels: sabPixels });
  assert.notEqual(presentedBuf, sabPixels.buffer);
  assert.equal(presentedBuf instanceof SharedArrayBuffer, false);

  // 3. Input bridge destroy() releases held keys & buttons
  const released = [];
  const inp = createVirtioInputBridge({
    keyboard: { sendEvents: (b) => released.push(["k", b]) },
    pointer: { sendEvents: (b) => released.push(["p", b]) },
  });
  inp.sendKey("KeyW", 1);
  inp.sendPointerButton(0, true);
  released.length = 0;
  inp.destroy();
  assert.equal(released.length, 2);
  assert.equal(released[0][1][0].value, 0);
  assert.equal(released[1][1][0].value, 0);

  // 4. Sound bridge unaligned S16_LE byteOffset
  const unalignedBuf = new ArrayBuffer(7);
  const unalignedU8 = new Uint8Array(unalignedBuf, 1, 4); // byteOffset = 1 (odd)
  new DataView(unalignedBuf, 1, 4).setInt16(0, -16384, true);
  new DataView(unalignedBuf, 1, 4).setInt16(2, 16384, true);
  const gotF32 = [];
  const sndBridge = createVirtioSoundBridge({
    player: {
      enqueuePcm: ({ samples }) => {
        gotF32.push(Array.from(samples));
        return samples.length;
      },
    },
  });
  sndBridge.onPcm({ rate: 48000, channels: 1, format: SOUND_FORMAT_S16_LE }, unalignedU8);
  assert.ok(Math.abs(gotF32[0][0] + 0.5) < 1e-4);
  assert.ok(Math.abs(gotF32[0][1] - 0.5) < 1e-4);

  sabFbBridge.destroy();
  sabRgbaBridge.destroy();
  gpuBridge.destroy();
  sndBridge.destroy();
  sabPresenter.destroy();
});

test("createVirtioGpu3dBackend drives WFGP & raw FGPU SUBMIT_3D through kernel gpuDevice", () => {
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 8 });
  const display = createDisplayImports({ memory });
  display.imports.wasm_display.surface_create(1, 4, 4, 1);

  const swaps = [];
  const raster = createSoftwareRasterBackend({
    display,
    onSwapBuffers(ev) {
      swaps.push(ev);
    },
  });
  const backend3d = createVirtioGpu3dBackend({ backend: raster });
  const dev = gpuDevice({ backend: backend3d });
  assert.equal(dev.width, 1280);

  // Test direct handleCommand + trace backend + kernel gpuDevice integration
  const traceBatches = [];
  const trace = createTraceBackend({
    onBatch(ev) {
      traceBatches.push(ev);
    },
  });
  const traced3d = createVirtioGpu3dBackend({ backend: trace });
  assert.equal(traced3d.numCapsets, 1);

  // 1. GET_CAPSET_INFO
  const infoReq = new Uint8Array(32);
  new DataView(infoReq.buffer).setUint32(0, GPU_CMD.GET_CAPSET_INFO, true);
  new DataView(infoReq.buffer).setUint32(4, 1, true); // FENCE
  new DataView(infoReq.buffer).setBigUint64(8, 42n, true);
  const infoResp = traced3d.handleCommand(GPU_CMD.GET_CAPSET_INFO, infoReq, 40);
  const irv = new DataView(infoResp.buffer);
  assert.equal(irv.getUint32(0, true), GPU_RESP.OK_CAPSET_INFO);
  assert.equal(irv.getBigUint64(8, true), 42n);
  assert.equal(irv.getUint32(24, true), VIRTIO_GPU_CAPSET_WFGP);

  // 2. GET_CAPSET
  const capReq = new Uint8Array(32);
  new DataView(capReq.buffer).setUint32(0, GPU_CMD.GET_CAPSET, true);
  new DataView(capReq.buffer).setUint32(24, VIRTIO_GPU_CAPSET_WFGP, true);
  new DataView(capReq.buffer).setUint32(28, 1, true);
  const capResp = traced3d.handleCommand(GPU_CMD.GET_CAPSET, capReq, 48);
  assert.equal(new DataView(capResp.buffer).getUint32(0, true), GPU_RESP.OK_CAPSET);

  // 3. CTX_CREATE (ctxId = 1)
  const ctxReq = new Uint8Array(24);
  new DataView(ctxReq.buffer).setUint32(0, GPU_CMD.CTX_CREATE, true);
  new DataView(ctxReq.buffer).setUint32(16, 1, true);
  assert.equal(new DataView(traced3d.handleCommand(GPU_CMD.CTX_CREATE, ctxReq).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 4. Build WFGP packet wrapping VIEWPORT(24) + CLEAR_COLOR(24) + CLEAR(16) + SWAP_BUFFERS(16) = 80B
  const cmdStream = new Uint8Array(80);
  const cv = new DataView(cmdStream.buffer);
  // VIEWPORT
  cv.setUint16(0, WasmGpuOpcode.VIEWPORT, true);
  cv.setUint32(4, 24, true);
  cv.setUint32(16, 4, true);
  cv.setUint32(20, 4, true);
  // CLEAR_COLOR (r=1, g=0, b=0, a=1)
  cv.setUint16(24, WasmGpuOpcode.CLEAR_COLOR, true);
  cv.setUint32(28, 24, true);
  cv.setFloat32(32, 1, true);
  cv.setFloat32(44, 1, true);
  // CLEAR (mask=COLOR)
  cv.setUint16(48, WasmGpuOpcode.CLEAR, true);
  cv.setUint32(52, 16, true);
  cv.setUint32(56, 0x4000, true);
  // SWAP_BUFFERS
  cv.setUint16(64, WasmGpuOpcode.SWAP_BUFFERS, true);
  cv.setUint32(68, 16, true);

  const wfgpSize = 24 + cmdStream.byteLength;
  const submitReq = new Uint8Array(32 + wfgpSize);
  const sv = new DataView(submitReq.buffer);
  sv.setUint32(0, GPU_CMD.SUBMIT_3D, true);
  sv.setUint32(4, 1, true); // FENCE
  sv.setBigUint64(8, 99n, true);
  sv.setUint32(16, 1, true); // ctxId = 1
  sv.setUint32(24, wfgpSize, true);
  // WFGP header @ 32
  sv.setUint32(32, LINUX_DRM_RING_PACKET_MAGIC, true);
  sv.setUint32(36, 1, true); // version
  sv.setUint32(40, 1, true); // pktCtxId
  sv.setUint32(44, WasmGpuSubmitFlags.PRESENT, true);
  sv.setUint32(48, cmdStream.byteLength, true);
  sv.setUint32(52, 1, true); // seq
  submitReq.set(cmdStream, 56);

  // Submit to software rasterizer via backend3d
  backend3d.handleCommand(GPU_CMD.CTX_CREATE, ctxReq);
  const submitResp = backend3d.handleCommand(GPU_CMD.SUBMIT_3D, submitReq);
  const srv = new DataView(submitResp.buffer);
  assert.equal(srv.getUint32(0, true), GPU_RESP.OK_NODATA);
  assert.equal(srv.getBigUint64(8, true), 99n);
  assert.equal(swaps.length, 1);
  assert.equal(backend3d.getStats().submits, 1);
  assert.equal(backend3d.getStats().commandsDecoded, 4);

  // Also verify raw FGPU (without WFGP header) through traced3d
  const rawSubmitReq = new Uint8Array(32 + cmdStream.byteLength);
  const rsv = new DataView(rawSubmitReq.buffer);
  rsv.setUint32(0, GPU_CMD.SUBMIT_3D, true);
  rsv.setUint32(16, 1, true);
  rsv.setUint32(24, cmdStream.byteLength, true);
  rawSubmitReq.set(cmdStream, 32);
  const rawResp = traced3d.handleCommand(GPU_CMD.SUBMIT_3D, rawSubmitReq);
  assert.equal(new DataView(rawResp.buffer).getUint32(0, true), GPU_RESP.OK_NODATA);
  assert.equal(traceBatches.length, 1);
  assert.equal(traceBatches[0].commands.length, 4);

  backend3d.destroy();
  traced3d.destroy();
  display.close();
});

test("createVirtioGpu3dBackend executes full packed-virtqueue 3D lifecycle with staging upload and readback", async () => {
  const memory = new WebAssembly.Memory({ initial: 4, maximum: 8, shared: true });
  const traceBatches = [];
  const trace = createTraceBackend({
    onBatch(ev) {
      traceBatches.push(ev);
    },
  });
  const backend3d = createVirtioGpu3dBackend({ backend: trace });
  const dev = gpuDevice({ backend: backend3d });

  const imports = virtio_imports({
    memory,
    devices: [dev],
    trigger_irq() {},
    on_error(err) {
      throw err;
    },
  });

  const ringAddr = 4096;
  const queueSize = 64;
  imports.enable_vring(0, 0, queueSize, ringAddr, 1);

  let nextAvail = 0;
  let availWrap = true;
  let nextId = 1;
  async function submitVq(req, respSize = 512) {
    const reqAddr = 16384;
    const respAddr = 24576;
    new Uint8Array(memory.buffer, reqAddr, req.byteLength).set(req);
    new Uint8Array(memory.buffer, respAddr, respSize).fill(0);

    const view = new DataView(memory.buffer);
    const id = nextId++;
    const idx0 = nextAvail % queueSize;
    const flags0 = (availWrap ? 1 << 7 : 0) | (1 << 0);
    const d0 = ringAddr + idx0 * 16;
    view.setBigUint64(d0, BigInt(reqAddr), true);
    view.setUint32(d0 + 8, req.byteLength, true);
    view.setUint16(d0 + 12, id, true);
    view.setUint16(d0 + 14, flags0, true);
    nextAvail++;
    if (nextAvail % queueSize === 0) availWrap = !availWrap;

    const idx1 = nextAvail % queueSize;
    const flags1 = (availWrap ? 1 << 7 : 0) | (1 << 1);
    const d1 = ringAddr + idx1 * 16;
    view.setBigUint64(d1, BigInt(respAddr), true);
    view.setUint32(d1 + 8, respSize, true);
    view.setUint16(d1 + 12, id, true);
    view.setUint16(d1 + 14, flags1, true);
    nextAvail++;
    if (nextAvail % queueSize === 0) availWrap = !availWrap;

    imports.notify(0, 0);
    await Promise.resolve();
    const written = view.getUint32(d0 + 8, true);
    return new Uint8Array(memory.buffer, respAddr, written).slice();
  }

  // Write shader source into guest linear memory at 32768
  const shaderSrc = "void main(){}";
  const shaderBytes = new TextEncoder().encode(shaderSrc);
  const backingAddr = 32768;
  new Uint8Array(memory.buffer, backingAddr, shaderBytes.byteLength).set(shaderBytes);

  // 1. GET_CAPSET_INFO & GET_CAPSET
  const capInfoReq = new Uint8Array(32);
  new DataView(capInfoReq.buffer).setUint32(0, GPU_CMD.GET_CAPSET_INFO, true);
  const capInfoResp = await submitVq(capInfoReq, 40);
  assert.equal(new DataView(capInfoResp.buffer).getUint32(0, true), GPU_RESP.OK_CAPSET_INFO);
  assert.equal(new DataView(capInfoResp.buffer).getUint32(24, true), VIRTIO_GPU_CAPSET_WFGP);

  // 2. CTX_CREATE (ctxId = 1)
  const ctxReq = new Uint8Array(24);
  new DataView(ctxReq.buffer).setUint32(0, GPU_CMD.CTX_CREATE, true);
  new DataView(ctxReq.buffer).setUint32(16, 1, true);
  assert.equal(new DataView((await submitVq(ctxReq)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 3. RESOURCE_CREATE_3D (resourceId = 5, target = 0, width = 256, height = 1, depth = 1)
  const resCreateReq = new Uint8Array(68);
  const rcv = new DataView(resCreateReq.buffer);
  rcv.setUint32(0, GPU_CMD.RESOURCE_CREATE_3D, true);
  rcv.setUint32(24, 5, true); // resource_id
  rcv.setUint32(28, 0, true); // target = PIPE_BUFFER
  rcv.setUint32(40, 256, true); // width
  rcv.setUint32(44, 1, true); // height
  rcv.setUint32(48, 1, true); // depth
  assert.equal(new DataView((await submitVq(resCreateReq)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 4. RESOURCE_ATTACH_BACKING (resourceId = 5, 1 entry @ 32768, len = 256)
  const attachReq = new Uint8Array(48);
  const av = new DataView(attachReq.buffer);
  av.setUint32(0, GPU_CMD.RESOURCE_ATTACH_BACKING, true);
  av.setUint32(24, 5, true);
  av.setUint32(28, 1, true);
  av.setBigUint64(32, BigInt(backingAddr), true);
  av.setUint32(40, 256, true);
  assert.equal(new DataView((await submitVq(attachReq)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 5. CTX_ATTACH_RESOURCE
  const ctxAttachReq = new Uint8Array(32);
  new DataView(ctxAttachReq.buffer).setUint32(0, GPU_CMD.CTX_ATTACH_RESOURCE, true);
  new DataView(ctxAttachReq.buffer).setUint32(16, 1, true);
  new DataView(ctxAttachReq.buffer).setUint32(24, 5, true);
  assert.equal(new DataView((await submitVq(ctxAttachReq)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 6. TRANSFER_TO_HOST_3D (exact 72-byte Linux UAPI struct: resource_id at offset 56!)
  const txToHost = new Uint8Array(72);
  const txv = new DataView(txToHost.buffer);
  txv.setUint32(0, GPU_CMD.TRANSFER_TO_HOST_3D, true);
  txv.setUint32(16, 1, true); // ctxId
  txv.setUint32(36, shaderBytes.byteLength, true); // box.w
  txv.setUint32(40, 1, true); // box.h
  txv.setUint32(44, 1, true); // box.d
  txv.setBigUint64(48, 0n, true); // offset
  txv.setUint32(56, 5, true); // resource_id
  assert.equal(new DataView((await submitVq(txToHost)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 7. SUBMIT_3D (WFGP wrapping CREATE_SHADER(24B) + VIEWPORT(24B) + CLEAR_COLOR(24B) + CLEAR(16B) + SWAP_BUFFERS(16B) = 104B)
  const cmdStream = new Uint8Array(104);
  const cv = new DataView(cmdStream.buffer);
  // CREATE_SHADER (id=1, type=0x8b31, stagingOffset=0, srcBytes=13)
  cv.setUint16(0, WasmGpuOpcode.CREATE_SHADER, true);
  cv.setUint32(4, 24, true);
  cv.setUint32(8, 1, true);
  cv.setUint32(12, 0x8b31, true);
  cv.setUint32(16, 0, true);
  cv.setUint32(20, shaderBytes.byteLength, true);
  // VIEWPORT
  cv.setUint16(24, WasmGpuOpcode.VIEWPORT, true);
  cv.setUint32(28, 24, true);
  cv.setUint32(40, 4, true);
  cv.setUint32(44, 4, true);
  // CLEAR_COLOR
  cv.setUint16(48, WasmGpuOpcode.CLEAR_COLOR, true);
  cv.setUint32(52, 24, true);
  cv.setFloat32(56, 1, true);
  cv.setFloat32(68, 1, true);
  // CLEAR
  cv.setUint16(72, WasmGpuOpcode.CLEAR, true);
  cv.setUint32(76, 16, true);
  cv.setUint32(80, 0x4000, true);
  // SWAP_BUFFERS
  cv.setUint16(88, WasmGpuOpcode.SWAP_BUFFERS, true);
  cv.setUint32(92, 16, true);

  const wfgpSize = 24 + cmdStream.byteLength;
  const submitReq = new Uint8Array(32 + wfgpSize);
  const sv = new DataView(submitReq.buffer);
  sv.setUint32(0, GPU_CMD.SUBMIT_3D, true);
  sv.setUint32(4, 1, true); // FENCE
  sv.setBigUint64(8, 777n, true);
  sv.setUint32(16, 1, true);
  sv.setUint32(24, wfgpSize, true);
  sv.setUint32(32, LINUX_DRM_RING_PACKET_MAGIC, true);
  sv.setUint32(36, 1, true);
  sv.setUint32(40, 1, true);
  sv.setUint32(44, WasmGpuSubmitFlags.PRESENT, true);
  sv.setUint32(48, cmdStream.byteLength, true);
  sv.setUint32(52, 1, true);
  submitReq.set(cmdStream, 56);

  const submitResp = await submitVq(submitReq);
  const srv = new DataView(submitResp.buffer);
  assert.equal(srv.getUint32(0, true), GPU_RESP.OK_NODATA);
  assert.equal(srv.getBigUint64(8, true), 777n);
  assert.equal(traceBatches.length, 1);
  assert.equal(traceBatches[0].commands.length, 5);
  assert.equal(new TextDecoder().decode(traceBatches[0].commands[0].sourceBytes), shaderSrc);

  // 8. TRANSFER_FROM_HOST_3D readback after host mutation
  const resObj = backend3d.getResource(5);
  resObj.data.set([0xde, 0xad, 0xbe, 0xef], 0);
  const txFromHost = new Uint8Array(72);
  const rxv = new DataView(txFromHost.buffer);
  rxv.setUint32(0, GPU_CMD.TRANSFER_FROM_HOST_3D, true);
  rxv.setUint32(36, 4, true); // box.w
  rxv.setUint32(40, 1, true);
  rxv.setUint32(44, 1, true);
  rxv.setBigUint64(48, 0n, true);
  rxv.setUint32(56, 5, true); // resource_id
  assert.equal(new DataView((await submitVq(txFromHost)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);
  assert.deepEqual(Array.from(new Uint8Array(memory.buffer, backingAddr, 4)), [0xde, 0xad, 0xbe, 0xef]);

  // 8b. Out-of-bounds backing address returns ERR_INVALID_PARAMETER cleanly
  const oobAttachReq = new Uint8Array(48);
  const oav = new DataView(oobAttachReq.buffer);
  oav.setUint32(0, GPU_CMD.RESOURCE_ATTACH_BACKING, true);
  oav.setUint32(24, 5, true);
  oav.setUint32(28, 1, true);
  oav.setBigUint64(32, BigInt(memory.buffer.byteLength + 4096), true);
  oav.setUint32(40, 64, true);
  assert.equal(new DataView((await submitVq(oobAttachReq)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);
  assert.equal(new DataView((await submitVq(txToHost)).buffer).getUint32(0, true), GPU_RESP.ERR_INVALID_PARAMETER);

  // 9. RESOURCE_DETACH_BACKING + RESOURCE_UNREF + CTX_DESTROY
  const detachReq = new Uint8Array(32);
  new DataView(detachReq.buffer).setUint32(0, GPU_CMD.RESOURCE_DETACH_BACKING, true);
  new DataView(detachReq.buffer).setUint32(24, 5, true);
  assert.equal(new DataView((await submitVq(detachReq)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  const unrefReq = new Uint8Array(32);
  new DataView(unrefReq.buffer).setUint32(0, GPU_CMD.RESOURCE_UNREF, true);
  new DataView(unrefReq.buffer).setUint32(24, 5, true);
  assert.equal(new DataView((await submitVq(unrefReq)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  const destroyCtxReq = new Uint8Array(24);
  new DataView(destroyCtxReq.buffer).setUint32(0, GPU_CMD.CTX_DESTROY, true);
  new DataView(destroyCtxReq.buffer).setUint32(16, 1, true);
  assert.equal(new DataView((await submitVq(destroyCtxReq)).buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  assert.equal(backend3d.getStats().contexts, 0);
  assert.equal(backend3d.getStats().resources, 0);

  await close_virtio_device(dev);
  backend3d.destroy();
});

test("createStandardDeviceSuite assembles kernel plugins and routes audio, display, and input", () => {
  const canvas = makeMock2dCanvas();
  const presenter = createGpuDisplayPresenter({ canvas, preferWebGL2: false });
  const player = createWebAudioPlayer();
  const trace = createTraceBackend();

  const suite = createStandardDeviceSuite({
    presenter,
    player,
    gpuBackend3d: trace,
    width: 640,
    height: 480,
    soundUseCallbacks: false,
  });

  const kit = suite.createKernelPlugins({
    framebufferPlugin,
    gpuDevice,
    inputDevice,
    soundDevice,
    SoundRingReader,
  });
  assert.equal(kit.plugins.length, 5);
  assert.ok(kit.fb && kit.gpu && kit.keyboard && kit.pointer && kit.sound);

  // Input routes through proxy sinks into the attached kernel inputDevice instances
  assert.equal(suite.input.sendKey("KeyA", 1), true);
  assert.equal(suite.input.sendPointerMove(100, 50), true);

  // Sound drains via SoundRingReader in cross-Worker polling mode
  kit.sound.writer.writeEvent("start");
  kit.sound.writer.writePcm(
    { rate: 48000, channels: 2, format: SOUND_FORMAT_S16_LE, frameBytes: 4 },
    new Uint8Array(8),
  );
  assert.equal(suite.drainAudio(), 2);
  assert.equal(player.getStats().pcmFramesReceived, 2);

  suite.resize(800, 600);
  assert.equal(suite.getStats().input.width, 800);

  suite.destroy();
  assert.equal(suite.getStats().destroyed, true);

  // Default callback mode does not create a SoundRingReader (drainAudio() is a safe 0 no-op)
  const cbSuite = createStandardDeviceSuite({ player });
  const cbKit = cbSuite.createKernelPlugins({ soundDevice, SoundRingReader });
  assert.ok(cbKit.sound);
  assert.equal(cbSuite.drainAudio(), 0);
  cbSuite.destroy();

  player.close();
  presenter.destroy();
});
