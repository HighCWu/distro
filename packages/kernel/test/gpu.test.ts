// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { close_virtio_device, virtio_device_description, virtio_imports } from "../src/virtio/core.ts";
import { GPU_CMD, GPU_FMT, GPU_RESP, VIRTIO_ID_GPU, gpuDevice } from "../src/virtio/gpu.ts";
import { CAP_COLOR, CAP_DEPTH, CAP_SAMPLED, formatCaps, vkFormat } from "../src/virtio/vk-formats.ts";

function setupQueue(
  dev: ReturnType<typeof gpuDevice>,
  memory: WebAssembly.Memory,
  queueSize = 16,
) {
  const desc = virtio_device_description(dev);
  assert.equal(desc.device_id, VIRTIO_ID_GPU);
  assert.equal(desc.queues, 2);

  const imports = virtio_imports({
    memory,
    devices: [dev],
    trigger_irq() {},
    on_error(err) {
      throw err;
    },
  });

  const ringAddr = 4096;
  imports.enable_vring(0, 0, queueSize, ringAddr, 1);

  let nextAvail = 0;
  let availWrap = true;
  let nextId = 1;

  async function submit(req: Uint8Array, respSize = 512): Promise<{ written: number; resp: Uint8Array }> {
    const reqAddr = 16384;
    const respAddr = 24576;
    new Uint8Array(memory.buffer, reqAddr, req.byteLength).set(req);
    new Uint8Array(memory.buffer, respAddr, respSize).fill(0);

    const view = new DataView(memory.buffer);
    const id = nextId++;
    const idx0 = nextAvail % queueSize;
    const flags0 = (availWrap ? 1 << 7 : 0) | (1 << 0); // AVAIL | NEXT
    const d0 = ringAddr + idx0 * 16;
    view.setBigUint64(d0, BigInt(reqAddr), true);
    view.setUint32(d0 + 8, req.byteLength, true);
    view.setUint16(d0 + 12, id, true);
    view.setUint16(d0 + 14, flags0, true);
    nextAvail++;
    if (nextAvail % queueSize === 0) availWrap = !availWrap;

    const idx1 = nextAvail % queueSize;
    const flags1 = (availWrap ? 1 << 7 : 0) | (1 << 1); // AVAIL | WRITE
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
    const resp = new Uint8Array(memory.buffer, respAddr, written).slice();
    return { written, resp };
  }

  return { submit };
}

test("gpuDevice 2D pipeline handles GET_DISPLAY_INFO, backing attach, BGRA->RGBA transfer, flush, and fence", async () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  const flushes: Array<{ resourceId: number; pixel0: number[] }> = [];
  const dev = gpuDevice({
    width: 640,
    height: 480,
    onFlush(ev) {
      flushes.push({
        resourceId: ev.resourceId,
        pixel0: [ev.pixels[0]!, ev.pixels[1]!, ev.pixels[2]!, ev.pixels[3]!],
      });
    },
  });
  const { submit } = setupQueue(dev, memory);

  // 1. GET_DISPLAY_INFO
  const infoReq = new Uint8Array(24);
  new DataView(infoReq.buffer).setUint32(0, GPU_CMD.GET_DISPLAY_INFO, true);
  const infoRes = await submit(infoReq, 512);
  const iv = new DataView(infoRes.resp.buffer);
  assert.equal(iv.getUint32(0, true), GPU_RESP.OK_DISPLAY_INFO);
  assert.equal(iv.getUint32(32, true), 640);
  assert.equal(iv.getUint32(36, true), 480);
  assert.equal(iv.getUint32(40, true), 1);

  // 2. RESOURCE_CREATE_2D (4x4 BGRA)
  const createReq = new Uint8Array(40);
  const cv = new DataView(createReq.buffer);
  cv.setUint32(0, GPU_CMD.RESOURCE_CREATE_2D, true);
  cv.setUint32(24, 7, true);
  cv.setUint32(28, GPU_FMT.B8G8R8A8_UNORM, true);
  cv.setUint32(32, 4, true);
  cv.setUint32(36, 4, true);
  assert.equal(new DataView((await submit(createReq)).resp.buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 3. Write BGRA pixel (0x33, 0x22, 0x11, 0xFF) at guest addr 32768 and ATTACH_BACKING
  const fbAddr = 32768;
  new Uint8Array(memory.buffer, fbAddr, 4).set([0x33, 0x22, 0x11, 0xff]);
  const attachReq = new Uint8Array(48);
  const av = new DataView(attachReq.buffer);
  av.setUint32(0, GPU_CMD.RESOURCE_ATTACH_BACKING, true);
  av.setUint32(24, 7, true);
  av.setUint32(28, 1, true);
  av.setBigUint64(32, BigInt(fbAddr), true);
  av.setUint32(40, 64, true);
  assert.equal(new DataView((await submit(attachReq)).resp.buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 4. SET_SCANOUT
  const scanReq = new Uint8Array(48);
  const sv = new DataView(scanReq.buffer);
  sv.setUint32(0, GPU_CMD.SET_SCANOUT, true);
  sv.setUint32(40, 0, true);
  sv.setUint32(44, 7, true);
  assert.equal(new DataView((await submit(scanReq)).resp.buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  // 5. TRANSFER_TO_HOST_2D (with fence propagation)
  const xferReq = new Uint8Array(56);
  const xv = new DataView(xferReq.buffer);
  xv.setUint32(0, GPU_CMD.TRANSFER_TO_HOST_2D, true);
  xv.setUint32(4, 1, true);
  xv.setBigUint64(8, 99n, true);
  xv.setUint32(24, 0, true);
  xv.setUint32(28, 0, true);
  xv.setUint32(32, 4, true);
  xv.setUint32(36, 4, true);
  xv.setUint32(48, 7, true);
  const xferResp = await submit(xferReq);
  const xrv = new DataView(xferResp.resp.buffer);
  assert.equal(xrv.getUint32(0, true), GPU_RESP.OK_NODATA);
  assert.equal(xrv.getUint32(4, true), 1);
  assert.equal(xrv.getBigUint64(8, true), 99n);

  // 6. RESOURCE_FLUSH -> RGBA [0x11, 0x22, 0x33, 0xff]
  const flushReq = new Uint8Array(48);
  const fv = new DataView(flushReq.buffer);
  fv.setUint32(0, GPU_CMD.RESOURCE_FLUSH, true);
  fv.setUint32(32, 4, true);
  fv.setUint32(36, 4, true);
  fv.setUint32(40, 7, true);
  await submit(flushReq);
  assert.equal(dev.stats.flushes, 1);
  assert.deepEqual(flushes, [{ resourceId: 7, pixel0: [0x11, 0x22, 0x33, 0xff] }]);
  assert.ok(dev.scanoutPixels);
  await close_virtio_device(dev);
});

test("gpuDevice 3D commands forward to GpuBackend or return ERR_UNSPEC", async () => {
  const memory = new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true });
  const devNoBackend = gpuDevice();
  const q0 = setupQueue(devNoBackend, memory);
  const submit3d = new Uint8Array(32);
  new DataView(submit3d.buffer).setUint32(0, GPU_CMD.SUBMIT_3D, true);
  const r0 = await q0.submit(submit3d);
  assert.equal(new DataView(r0.resp.buffer).getUint32(0, true), GPU_RESP.ERR_UNSPEC);
  await close_virtio_device(devNoBackend);

  const seen: Array<{ type: number; hasMemory: boolean }> = [];
  const devWithBackend = gpuDevice({
    backend: {
      numCapsets: 2,
      handleCommand(type, _req, _cap, mem) {
        seen.push({ type, hasMemory: mem === memory });
        const out = new Uint8Array(24);
        new DataView(out.buffer).setUint32(0, GPU_RESP.OK_NODATA, true);
        return out;
      },
    },
  });
  const q1 = setupQueue(devWithBackend, memory);
  const attach3d = new Uint8Array(32);
  new DataView(attach3d.buffer).setUint32(0, GPU_CMD.RESOURCE_ATTACH_BACKING, true);
  new DataView(attach3d.buffer).setUint32(24, 99, true); // unknown to 2D -> 3D backend
  const rAttach = await q1.submit(attach3d);
  assert.equal(new DataView(rAttach.resp.buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  const r1 = await q1.submit(submit3d);
  assert.equal(new DataView(r1.resp.buffer).getUint32(0, true), GPU_RESP.OK_NODATA);

  const detach3d = new Uint8Array(32);
  new DataView(detach3d.buffer).setUint32(0, GPU_CMD.RESOURCE_DETACH_BACKING, true);
  new DataView(detach3d.buffer).setUint32(24, 99, true);
  await q1.submit(detach3d);

  const unref3d = new Uint8Array(32);
  new DataView(unref3d.buffer).setUint32(0, GPU_CMD.RESOURCE_UNREF, true);
  new DataView(unref3d.buffer).setUint32(24, 99, true);
  await q1.submit(unref3d);

  assert.deepEqual(seen, [
    { type: GPU_CMD.RESOURCE_ATTACH_BACKING, hasMemory: true },
    { type: GPU_CMD.SUBMIT_3D, hasMemory: true },
    { type: GPU_CMD.RESOURCE_DETACH_BACKING, hasMemory: true },
    { type: GPU_CMD.RESOURCE_UNREF, hasMemory: true },
  ]);
  assert.equal(devWithBackend.stats.submits3d, 1);
  await close_virtio_device(devWithBackend);
});

test("vk-formats table maps RGBA8, BGRA8, and D32_SFLOAT formats cleanly", () => {
  const noFeatures = { has: () => false };
  const f37 = vkFormat(37)!;
  const f44 = vkFormat(44)!;
  const f126 = vkFormat(126)!;
  assert.equal(f37.tex, "rgba8unorm");
  assert.equal(f44.tex, "bgra8unorm");
  assert.equal(f126.tex, "depth32float");
  assert.ok((formatCaps(f37, noFeatures) & (CAP_SAMPLED | CAP_COLOR)) === (CAP_SAMPLED | CAP_COLOR));
  assert.ok((formatCaps(f126, noFeatures) & CAP_DEPTH) !== 0);
});
