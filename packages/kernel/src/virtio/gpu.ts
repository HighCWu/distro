// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Adapted from pithings/unkernel (js/core/virtio-gpu.ts) for @wasys-dev/kernel.

import { ensure_memory_buffer } from "../wasm.ts";
import { VirtioController, type VirtioDevice, type Virtqueue } from "./core.ts";

/** Virtio device ID for `virtio-gpu` (`VIRTIO_ID_GPU`). */
export const VIRTIO_ID_GPU = 16;

export const VIRTIO_GPU_F_VIRGL = 1n << 0n;
export const VIRTIO_GPU_F_EDID = 1n << 1n;

export const GPU_CMD = {
  GET_DISPLAY_INFO: 0x0100,
  RESOURCE_CREATE_2D: 0x0101,
  RESOURCE_UNREF: 0x0102,
  SET_SCANOUT: 0x0103,
  RESOURCE_FLUSH: 0x0104,
  TRANSFER_TO_HOST_2D: 0x0105,
  RESOURCE_ATTACH_BACKING: 0x0106,
  RESOURCE_DETACH_BACKING: 0x0107,
  GET_CAPSET_INFO: 0x0108,
  GET_CAPSET: 0x0109,
  CTX_CREATE: 0x0200,
  CTX_DESTROY: 0x0201,
  CTX_ATTACH_RESOURCE: 0x0202,
  CTX_DETACH_RESOURCE: 0x0203,
  RESOURCE_CREATE_3D: 0x0204,
  TRANSFER_TO_HOST_3D: 0x0205,
  TRANSFER_FROM_HOST_3D: 0x0206,
  SUBMIT_3D: 0x0207,
} as const;

export const GPU_RESP = {
  OK_NODATA: 0x1100,
  OK_DISPLAY_INFO: 0x1101,
  OK_CAPSET_INFO: 0x1102,
  OK_CAPSET: 0x1103,
  ERR_UNSPEC: 0x1200,
  ERR_OUT_OF_MEMORY: 0x1201,
  ERR_INVALID_SCANOUT_ID: 0x1202,
  ERR_INVALID_RESOURCE_ID: 0x1203,
  ERR_INVALID_CONTEXT_ID: 0x1204,
  ERR_INVALID_PARAMETER: 0x1205,
} as const;

export const GPU_FMT = {
  B8G8R8A8_UNORM: 1,
  B8G8R8X8_UNORM: 2,
  R8G8B8A8_UNORM: 67,
  R8G8B8X8_UNORM: 68,
} as const;

const VIRTIO_GPU_FLAG_FENCE = 1;
const CTRL_HDR_BYTES = 24;

export interface GpuRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GpuFlushEvent {
  resourceId: number;
  rect: GpuRect;
  width: number;
  height: number;
  pixels: Uint8Array;
}

export interface GpuBackend {
  readonly numCapsets?: number;
  handleCommand(
    type: number,
    reqBytes: Uint8Array,
    respCapacity: number,
    memory?: WebAssembly.Memory,
  ): Uint8Array | null;
}

export interface GpuDeviceOptions {
  width?: number;
  height?: number;
  backend?: GpuBackend;
  onFlush?: (event: GpuFlushEvent) => void;
}

export interface GpuStats {
  flushes: number;
  commands: number;
  submits3d: number;
}

export interface GpuDevice extends VirtioDevice {
  readonly width: number;
  readonly height: number;
  readonly scanoutPixels: Uint8Array | null;
  readonly stats: Readonly<GpuStats>;
}

interface BackingEntry {
  addr: number;
  length: number;
}

interface Resource2D {
  id: number;
  format: number;
  width: number;
  height: number;
  backing: BackingEntry[];
  pixels: Uint8Array;
}

function concatReadable(chain: Iterable<{ writable: boolean; array: Uint8Array }>): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const desc of chain) {
    if (!desc.writable && desc.array.byteLength > 0) {
      parts.push(desc.array);
      total += desc.array.byteLength;
    }
  }
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}

function writableCapacity(chain: Iterable<{ writable: boolean; array: Uint8Array }>): number {
  let total = 0;
  for (const desc of chain) {
    if (desc.writable) total += desc.array.byteLength;
  }
  return total;
}

function writeResponse(
  chain: Iterable<{ writable: boolean; array: Uint8Array }>,
  payload: Uint8Array,
): number {
  let offset = 0;
  for (const desc of chain) {
    if (!desc.writable) continue;
    const take = Math.min(desc.array.byteLength, payload.byteLength - offset);
    if (take > 0) {
      desc.array.set(payload.subarray(offset, offset + take), 0);
      offset += take;
    }
    if (offset >= payload.byteLength) break;
  }
  return offset;
}

function makeHeaderResponse(
  type: number,
  reqFlags: number,
  fenceId: bigint,
  ctxId: number,
  totalBytes = CTRL_HDR_BYTES,
): Uint8Array {
  const buf = new Uint8Array(totalBytes);
  const view = new DataView(buf.buffer);
  view.setUint32(0, type, true);
  if (reqFlags & VIRTIO_GPU_FLAG_FENCE) {
    view.setUint32(4, VIRTIO_GPU_FLAG_FENCE, true);
    view.setBigUint64(8, fenceId, true);
  }
  view.setUint32(16, ctxId, true);
  return buf;
}

function readBackingSpan(
  memory: WebAssembly.Memory,
  backing: readonly BackingEntry[],
  offset: number,
  dst: Uint8Array,
): void {
  let cursor = 0;
  let dstOff = 0;
  for (const entry of backing) {
    if (dstOff >= dst.byteLength) break;
    const entryEnd = cursor + entry.length;
    if (offset + dstOff < entryEnd) {
      const within = Math.max(0, offset + dstOff - cursor);
      const take = Math.min(entry.length - within, dst.byteLength - dstOff);
      const addr = entry.addr + within;
      const raw = ensure_memory_buffer(memory, addr + take);
      dst.set(new Uint8Array(raw, addr, take), dstOff);
      dstOff += take;
    }
    cursor = entryEnd;
  }
}

export function gpuDevice(options: GpuDeviceOptions = {}): GpuDevice {
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const resources = new Map<number, Resource2D>();
  let scanoutResourceId = 0;
  const stats: GpuStats = { flushes: 0, commands: 0, submits3d: 0 };

  const config = new Uint8Array(16);
  const cfgView = new DataView(config.buffer);
  cfgView.setUint32(0, 0, true); // events_read
  cfgView.setUint32(4, 0, true); // events_clear
  cfgView.setUint32(8, 1, true); // num_scanouts
  cfgView.setUint32(12, options.backend ? (options.backend.numCapsets ?? 1) : 0, true);

  function handleControl(queue: Virtqueue, controller: VirtioController) {
    for (const chain of queue) {
      const req = concatReadable(chain);
      const respCap = writableCapacity(chain);
      if (req.byteLength < CTRL_HDR_BYTES) {
        const resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, 0, 0n, 0);
        chain.release(writeResponse(chain, resp));
        continue;
      }

      stats.commands++;
      const view = new DataView(req.buffer, req.byteOffset, req.byteLength);
      const type = view.getUint32(0, true);
      const flags = view.getUint32(4, true);
      const fenceId = view.getBigUint64(8, true);
      const ctxId = view.getUint32(16, true);

      let resp: Uint8Array | null = null;

      if (type === GPU_CMD.GET_DISPLAY_INFO) {
        // hdr(24) + 16 * virtio_gpu_display_one(24) = 408
        resp = makeHeaderResponse(GPU_RESP.OK_DISPLAY_INFO, flags, fenceId, ctxId, 408);
        const rv = new DataView(resp.buffer);
        rv.setUint32(24, 0, true);
        rv.setUint32(28, 0, true);
        rv.setUint32(32, width, true);
        rv.setUint32(36, height, true);
        rv.setUint32(40, 1, true); // enabled
      } else if (type === GPU_CMD.RESOURCE_CREATE_2D && req.byteLength >= 40) {
        const resourceId = view.getUint32(24, true);
        const format = view.getUint32(28, true);
        const resW = view.getUint32(32, true);
        const resH = view.getUint32(36, true);
        if (resourceId === 0 || resW === 0 || resH === 0 || resW > 16384 || resH > 16384) {
          resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
        } else {
          resources.set(resourceId, {
            id: resourceId,
            format,
            width: resW,
            height: resH,
            backing: [],
            pixels: new Uint8Array(resW * resH * 4),
          });
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        }
      } else if (type === GPU_CMD.RESOURCE_UNREF && req.byteLength >= 32) {
        const resourceId = view.getUint32(24, true);
        if (resources.has(resourceId)) {
          if (scanoutResourceId === resourceId) scanoutResourceId = 0;
          resources.delete(resourceId);
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        } else if (options.backend) {
          resp =
            options.backend.handleCommand(type, req, respCap, controller.memory) ??
            makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        } else {
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        }
      } else if (type === GPU_CMD.RESOURCE_ATTACH_BACKING && req.byteLength >= 32) {
        const resourceId = view.getUint32(24, true);
        const nrEntries = view.getUint32(28, true);
        const res = resources.get(resourceId);
        if (!res) {
          resp = options.backend
            ? options.backend.handleCommand(type, req, respCap, controller.memory)
            : null;
          if (!resp) {
            resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
          }
        } else if (req.byteLength < 32 + nrEntries * 16) {
          resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
        } else {
          const backing: BackingEntry[] = [];
          for (let i = 0; i < nrEntries; i++) {
            const off = 32 + i * 16;
            const addr = Number(view.getBigUint64(off, true));
            const length = view.getUint32(off + 8, true);
            backing.push({ addr, length });
          }
          res.backing = backing;
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        }
      } else if (type === GPU_CMD.RESOURCE_DETACH_BACKING && req.byteLength >= 32) {
        const resourceId = view.getUint32(24, true);
        const res = resources.get(resourceId);
        if (res) {
          res.backing = [];
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        } else if (options.backend) {
          resp =
            options.backend.handleCommand(type, req, respCap, controller.memory) ??
            makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        } else {
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        }
      } else if (type === GPU_CMD.SET_SCANOUT && req.byteLength >= 48) {
        const scanoutId = view.getUint32(40, true);
        const resourceId = view.getUint32(44, true);
        if (scanoutId !== 0) {
          resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_SCANOUT_ID, flags, fenceId, ctxId);
        } else if (resourceId !== 0 && !resources.has(resourceId)) {
          resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
        } else {
          scanoutResourceId = resourceId;
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        }
      } else if (type === GPU_CMD.TRANSFER_TO_HOST_2D && req.byteLength >= 56) {
        const rx = view.getUint32(24, true);
        const ry = view.getUint32(28, true);
        const rw = view.getUint32(32, true);
        const rh = view.getUint32(36, true);
        const offset = Number(view.getBigUint64(40, true));
        const resourceId = view.getUint32(48, true);
        const res = resources.get(resourceId);
        const mem = controller.memory;
        if (!res) {
          resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
        } else if (
          !mem ||
          rx + rw > res.width ||
          ry + rh > res.height
        ) {
          resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
        } else {
          const isBgra =
            res.format === GPU_FMT.B8G8R8A8_UNORM || res.format === GPU_FMT.B8G8R8X8_UNORM;
          const isOpaque =
            res.format === GPU_FMT.B8G8R8X8_UNORM || res.format === GPU_FMT.R8G8B8X8_UNORM;
          const rowBuf = new Uint8Array(rw * 4);
          const stride = res.width * 4;
          for (let row = 0; row < rh; row++) {
            const srcOff = offset + row * stride;
            readBackingSpan(mem, res.backing, srcOff, rowBuf);
            const dstBase = ((ry + row) * res.width + rx) * 4;
            if (!isBgra && !isOpaque) {
              res.pixels.set(rowBuf, dstBase);
            } else {
              for (let col = 0; col < rw; col++) {
                const s = col * 4;
                const d = dstBase + s;
                if (isBgra) {
                  res.pixels[d] = rowBuf[s + 2]!;
                  res.pixels[d + 1] = rowBuf[s + 1]!;
                  res.pixels[d + 2] = rowBuf[s]!;
                } else {
                  res.pixels[d] = rowBuf[s]!;
                  res.pixels[d + 1] = rowBuf[s + 1]!;
                  res.pixels[d + 2] = rowBuf[s + 2]!;
                }
                res.pixels[d + 3] = isOpaque ? 0xff : rowBuf[s + 3]!;
              }
            }
          }
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        }
      } else if (type === GPU_CMD.RESOURCE_FLUSH && req.byteLength >= 48) {
        const rect: GpuRect = {
          x: view.getUint32(24, true),
          y: view.getUint32(28, true),
          width: view.getUint32(32, true),
          height: view.getUint32(36, true),
        };
        const resourceId = view.getUint32(40, true);
        const res = resources.get(resourceId);
        if (!res) {
          resp = makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
        } else {
          stats.flushes++;
          options.onFlush?.({
            resourceId,
            rect,
            width: res.width,
            height: res.height,
            pixels: res.pixels,
          });
          resp = makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
        }
      } else if (options.backend) {
        if (type === GPU_CMD.SUBMIT_3D) stats.submits3d++;
        resp = options.backend.handleCommand(type, req, respCap, controller.memory);
      }

      if (!resp) {
        resp = makeHeaderResponse(GPU_RESP.ERR_UNSPEC, flags, fenceId, ctxId);
      }
      chain.release(writeResponse(chain, resp));
    }
  }

  function handleCursor(queue: Virtqueue) {
    for (const chain of queue) {
      chain.release(0);
    }
  }

  const controller = new VirtioController(
    {
      deviceId: VIRTIO_ID_GPU,
      features: options.backend ? VIRTIO_GPU_F_VIRGL : 0n,
      config,
    },
    {
      queues: [handleControl, handleCursor],
      reset() {
        resources.clear();
        scanoutResourceId = 0;
      },
    },
  );

  return controller.expose({
    get width() {
      return width;
    },
    get height() {
      return height;
    },
    get scanoutPixels() {
      return resources.get(scanoutResourceId)?.pixels ?? null;
    },
    get stats(): Readonly<GpuStats> {
      return stats;
    },
  });
}
