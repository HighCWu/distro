// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import test from "node:test";
import { close_virtio_device, virtio_device_description, virtio_imports } from "../src/virtio/core.ts";
import {
  createSoundRing,
  SOUND_FORMAT_S16_LE,
  SoundRingReader,
  SoundRingWriter,
  soundDevice,
  VIRTIO_ID_SOUND,
  VirtioSndRequest,
  VirtioSndStatus,
} from "../src/index.ts";

test("SoundRingWriter and SoundRingReader preserve PCM chunks and state events across wrap-around", () => {
  const sab = createSoundRing(1024);
  const writer = new SoundRingWriter(sab);
  const reader = new SoundRingReader(sab);
  const fmt = { rate: 48000, channels: 2, format: SOUND_FORMAT_S16_LE, frameBytes: 4 };

  assert.equal(writer.writeEvent("prepare"), true);
  assert.equal(writer.writeEvent("start"), true);

  const payload = new Uint8Array(240);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  assert.equal(writer.writePcm(fmt, payload), true);
  assert.equal(writer.writePcm(fmt, payload), true);
  const records: string[] = [];
  reader.drain((r) => {
    records.push(r.event ?? `pcm:${r.data.byteLength}:${r.format.rate}:${r.format.channels}`);
  });
  assert.deepEqual(records, ["prepare", "start", "pcm:240:48000:2", "pcm:240:48000:2"]);

  // Wrap-around write
  assert.equal(writer.writePcm(fmt, payload), true);
  assert.equal(writer.writePcm(fmt, payload), true);
  assert.equal(writer.writeEvent("stop"), true);
  const wrapped: Uint8Array[] = [];
  let stopSeen = false;
  reader.drain((r) => {
    if (r.event === "stop") stopSeen = true;
    else wrapped.push(r.data);
  });
  assert.equal(stopSeen, true);
  assert.equal(wrapped.length, 2);
  assert.deepEqual(wrapped[0], payload);
  assert.deepEqual(wrapped[1], payload);

  writer.addReadFrames(120);
  reader.setQueuedFrames(48);
  assert.equal(writer.readFrames(), 120);
  assert.equal(writer.queuedFrames(), 48);
});

test("soundDevice handles VIRTIO_ID_SOUND controlq lifecycle and txq PCM streaming", async () => {
  const dev = soundDevice({ ringCapacityBytes: 4096 });
  const desc = virtio_device_description(dev);
  assert.equal(desc.device_id, VIRTIO_ID_SOUND);
  assert.equal(desc.queues, 4);
  const cfgView = new DataView(desc.config.buffer, desc.config.byteOffset, desc.config.byteLength);
  assert.equal(cfgView.getUint32(4, true), 1); // streams = 1

  const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared: true });
  const irqs: number[] = [];
  const errors: unknown[] = [];
  const imports = virtio_imports({
    memory,
    devices: [dev],
    trigger_irq(irq) {
      irqs.push(irq);
    },
    on_error(error) {
      errors.push(error);
    },
  });

  const view = new DataView(memory.buffer);
  const u8 = new Uint8Array(memory.buffer);

  // Queue 0 (controlq): vring at 0 (size 16), req buffer at 4096, resp buffer at 4352
  // Queue 2 (txq): vring at 1024 (size 4), req buffer at 8192, resp buffer at 8704
  imports.enable_vring(0, 0, 16, 0, 1);
  imports.enable_vring(0, 2, 4, 1024, 2);

  let ctrlIdx = 0;
  const runControl = async (reqBytes: Uint8Array, respLen: number) => {
    u8.set(reqBytes, 4096);
    u8.fill(0, 4352, 4352 + respLen);
    const d0 = ctrlIdx * 16;
    const d1 = (ctrlIdx + 1) * 16;
    ctrlIdx += 2;
    view.setBigUint64(d0, 4096n, true);
    view.setUint32(d0 + 8, reqBytes.byteLength, true);
    view.setUint16(d0 + 12, 1, true);
    view.setUint16(d0 + 14, 128 | 1, true);
    view.setBigUint64(d1, 4352n, true);
    view.setUint32(d1 + 8, respLen, true);
    view.setUint16(d1 + 12, 0, true);
    view.setUint16(d1 + 14, 128 | 2, true);
    imports.notify(0, 0);
    await Promise.resolve();
    return new Uint8Array(u8.slice(4352, 4352 + respLen));
  };

  const runTx = async (reqBytes: Uint8Array) => {
    u8.set(reqBytes, 8192);
    u8.fill(0, 8704, 8712);
    view.setBigUint64(1024, 8192n, true);
    view.setUint32(1032, reqBytes.byteLength, true);
    view.setUint16(1036, 1, true);
    view.setUint16(1038, 128 | 1, true);
    view.setBigUint64(1040, 8704n, true);
    view.setUint32(1048, 8, true);
    view.setUint16(1052, 0, true);
    view.setUint16(1054, 128 | 2, true);
    imports.notify(0, 2);
    await Promise.resolve();
    return new Uint8Array(u8.slice(8704, 8712));
  };

  try {
    // 1. PCM_INFO(startId=0, count=1)
    const infoReq = new Uint8Array(16);
    new DataView(infoReq.buffer).setUint32(0, VirtioSndRequest.R_PCM_INFO, true);
    new DataView(infoReq.buffer).setUint32(4, 0, true);
    new DataView(infoReq.buffer).setUint32(8, 1, true);
    const infoResp = await runControl(infoReq, 36);
    assert.equal(new DataView(infoResp.buffer).getUint32(0, true), VirtioSndStatus.S_OK);
    assert.equal(infoResp[29], 1);
    assert.equal(infoResp[30], 2);

    // 2. PCM_SET_PARAMS(stream=0, channels=2, fmt=S16(5), rate=48000(7))
    const setReq = new Uint8Array(24);
    new DataView(setReq.buffer).setUint32(0, VirtioSndRequest.R_PCM_SET_PARAMS, true);
    new DataView(setReq.buffer).setUint32(4, 0, true);
    setReq[16] = 2;
    setReq[17] = 5;
    setReq[18] = 7;
    const setResp = await runControl(setReq, 4);
    assert.equal(new DataView(setResp.buffer).getUint32(0, true), VirtioSndStatus.S_OK);
    assert.deepEqual(dev.activeFormat, {
      rate: 48000,
      channels: 2,
      format: SOUND_FORMAT_S16_LE,
      frameBytes: 4,
    });

    // 3. PREPARE -> START -> TX PCM -> STOP -> RELEASE
    for (const code of [VirtioSndRequest.R_PCM_PREPARE, VirtioSndRequest.R_PCM_START]) {
      const req = new Uint8Array(8);
      new DataView(req.buffer).setUint32(0, code, true);
      const resp = await runControl(req, 4);
      assert.equal(new DataView(resp.buffer).getUint32(0, true), VirtioSndStatus.S_OK);
    }

    const txReq = new Uint8Array(8 + 64);
    new DataView(txReq.buffer).setUint32(0, 0, true);
    txReq.fill(0x5a, 8);
    const txResp = await runTx(txReq);
    assert.equal(new DataView(txResp.buffer).getUint32(0, true), VirtioSndStatus.S_OK);

    for (const code of [VirtioSndRequest.R_PCM_STOP, VirtioSndRequest.R_PCM_RELEASE]) {
      const req = new Uint8Array(8);
      new DataView(req.buffer).setUint32(0, code, true);
      const resp = await runControl(req, 4);
      assert.equal(new DataView(resp.buffer).getUint32(0, true), VirtioSndStatus.S_OK);
    }

    assert.deepEqual(errors, []);
    const reader = new SoundRingReader(dev.ring);
    const seen: string[] = [];
    reader.drain((r) => {
      seen.push(r.event ?? `pcm:${r.data.byteLength}:${r.data[0]}`);
    });
    assert.deepEqual(seen, ["prepare", "start", `pcm:64:${0x5a}`, "stop", "close"]);
  } finally {
    await close_virtio_device(dev);
  }
});
