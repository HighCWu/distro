// SPDX-License-Identifier: MIT

import { decodeGpuCommandBytes } from "../gpu/gpu-imports.js";

export const VIRTIO_GPU_CAPSET_WFGP = 0x57464750; // "WFGP"
export const LINUX_DRM_RING_PACKET_MAGIC = 0x57464750; // "WFGP"
export const LINUX_DRM_RING_PACKET_HEADER_BYTES = 24;

const VIRTIO_GPU_FLAG_FENCE = 1;
const CTRL_HDR_BYTES = 24;
const HAS_SAB = typeof SharedArrayBuffer !== "undefined";

const GPU_CMD = {
  RESOURCE_UNREF: 0x0102,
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
};

const GPU_RESP = {
  OK_NODATA: 0x1100,
  OK_CAPSET_INFO: 0x1102,
  OK_CAPSET: 0x1103,
  ERR_UNSPEC: 0x1200,
  ERR_OUT_OF_MEMORY: 0x1201,
  ERR_INVALID_RESOURCE_ID: 0x1203,
  ERR_INVALID_CONTEXT_ID: 0x1204,
  ERR_INVALID_PARAMETER: 0x1205,
};

const EMPTY_U8 = new Uint8Array(0);

function refreshMemory(memory, endBytes) {
  let buffer = memory.buffer;
  if (HAS_SAB && buffer instanceof SharedArrayBuffer && endBytes > buffer.byteLength) {
    try {
      memory.grow(0n);
    } catch {
      try {
        memory.grow(0);
      } catch {
        // ignore if grow(0) is unavailable
      }
    }
    buffer = memory.buffer;
  }
  return buffer;
}

function readBackingSpan(memory, backing, offset, dst) {
  if (!Number.isSafeInteger(offset) || offset < 0) return false;
  let cursor = 0;
  let dstOff = 0;
  for (let i = 0; i < backing.length; i++) {
    if (dstOff >= dst.byteLength) break;
    const entry = backing[i];
    const entryEnd = cursor + entry.length;
    if (offset + dstOff < entryEnd) {
      const within = Math.max(0, offset + dstOff - cursor);
      const take = Math.min(entry.length - within, dst.byteLength - dstOff);
      const addr = entry.addr + within;
      const raw = refreshMemory(memory, addr + take);
      if (!Number.isSafeInteger(addr) || addr < 0 || take < 0 || addr + take > raw.byteLength) {
        return false;
      }
      dst.set(new Uint8Array(raw, addr, take), dstOff);
      dstOff += take;
    }
    cursor = entryEnd;
  }
  return true;
}

function writeBackingSpan(memory, backing, offset, src) {
  if (!Number.isSafeInteger(offset) || offset < 0) return false;
  let cursor = 0;
  let srcOff = 0;
  for (let i = 0; i < backing.length; i++) {
    if (srcOff >= src.byteLength) break;
    const entry = backing[i];
    const entryEnd = cursor + entry.length;
    if (offset + srcOff < entryEnd) {
      const within = Math.max(0, offset + srcOff - cursor);
      const take = Math.min(entry.length - within, src.byteLength - srcOff);
      const addr = entry.addr + within;
      const raw = refreshMemory(memory, addr + take);
      if (!Number.isSafeInteger(addr) || addr < 0 || take < 0 || addr + take > raw.byteLength) {
        return false;
      }
      new Uint8Array(raw, addr, take).set(src.subarray(srcOff, srcOff + take));
      srcOff += take;
    }
    cursor = entryEnd;
  }
  return true;
}

function makeHeaderResponse(type, reqFlags, fenceId, ctxId, totalBytes = CTRL_HDR_BYTES) {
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

/**
 * Adapts a `@wasys-dev/web-devices` GPU execution backend (`createTraceBackend`,
 * `createSoftwareRasterBackend`, `createWebGPUBackend`, `createWebGL2Backend`)
 * to `@wasys-dev/kernel` `gpuDevice({ backend })` 3D commands (`WFGP` & raw `FGPU`).
 */
export function createVirtioGpu3dBackend(options = {}) {
  const {
    backend,
    capsetId = VIRTIO_GPU_CAPSET_WFGP,
    maxCmdBytes = 4 * 1024 * 1024,
    maxResourceBytes = 64 * 1024 * 1024,
  } = options;

  if (!backend || typeof backend.executeBatch !== "function") {
    throw new TypeError("createVirtioGpu3dBackend requires a backend with executeBatch()");
  }

  const contexts = new Map();
  const resources = new Map();
  let destroyed = false;
  let submits = 0;
  let commandsDecoded = 0;
  let errors = 0;

  function getContext(ctxId) {
    return contexts.get(ctxId >>> 0);
  }

  function getResource(resourceId) {
    return resources.get(resourceId >>> 0);
  }

  function setContextStaging(ctxId, resourceIdOrBytes) {
    const ctx = contexts.get(ctxId >>> 0);
    if (!ctx) return false;
    if (resourceIdOrBytes instanceof Uint8Array) {
      ctx.staging = resourceIdOrBytes;
      return true;
    }
    const res = resources.get(resourceIdOrBytes >>> 0);
    if (!res || !res.data) return false;
    ctx.staging = res.data;
    return true;
  }

  function handleCommand(type, reqBytes, _respCapacity = 0, memory = null) {
    if (destroyed || !reqBytes || reqBytes.byteLength < CTRL_HDR_BYTES) {
      return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, 0, 0n, 0);
    }

    const view = new DataView(reqBytes.buffer, reqBytes.byteOffset, reqBytes.byteLength);
    const flags = view.getUint32(4, true);
    const fenceId = view.getBigUint64(8, true);
    const ctxId = view.getUint32(16, true);

    if (type === GPU_CMD.GET_CAPSET_INFO && reqBytes.byteLength >= 32) {
      const capsetIndex = view.getUint32(24, true);
      if (capsetIndex !== 0) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
      }
      const resp = makeHeaderResponse(GPU_RESP.OK_CAPSET_INFO, flags, fenceId, ctxId, 40);
      const rv = new DataView(resp.buffer);
      rv.setUint32(24, capsetId >>> 0, true);
      rv.setUint32(28, 1, true); // capset_max_version
      rv.setUint32(32, 24, true); // capset_max_size
      rv.setUint32(36, 0, true);
      return resp;
    }

    if (type === GPU_CMD.GET_CAPSET && reqBytes.byteLength >= 32) {
      const reqCapsetId = view.getUint32(24, true);
      const capsetVersion = view.getUint32(28, true);
      if (reqCapsetId !== (capsetId >>> 0) || capsetVersion > 1) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
      }
      const resp = makeHeaderResponse(GPU_RESP.OK_CAPSET, flags, fenceId, ctxId, 48);
      const rv = new DataView(resp.buffer);
      rv.setUint32(24, capsetId >>> 0, true);
      rv.setUint32(28, 1, true); // version
      rv.setUint32(32, 0, true); // flags
      rv.setUint32(36, maxCmdBytes >>> 0, true);
      rv.setUint32(40, 0, true);
      rv.setUint32(44, 0, true);
      return resp;
    }

    if (type === GPU_CMD.CTX_CREATE) {
      if (ctxId === 0) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_CONTEXT_ID, flags, fenceId, ctxId);
      }
      if (!contexts.has(ctxId)) {
        const ctx = {
          handle: ctxId,
          dispHandle: ctxId,
          surfaceHandle: ctxId,
          resources: new Set(),
          staging: EMPTY_U8,
          submits: 0,
        };
        contexts.set(ctxId, ctx);
        backend.createContext?.(ctx);
      }
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (type === GPU_CMD.CTX_DESTROY) {
      const ctx = contexts.get(ctxId);
      if (!ctx) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_CONTEXT_ID, flags, fenceId, ctxId);
      }
      contexts.delete(ctxId);
      backend.destroyContext?.(ctx);
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (type === GPU_CMD.CTX_ATTACH_RESOURCE && reqBytes.byteLength >= 32) {
      const ctx = contexts.get(ctxId);
      if (!ctx) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_CONTEXT_ID, flags, fenceId, ctxId);
      }
      const resourceId = view.getUint32(24, true);
      ctx.resources.add(resourceId);
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (type === GPU_CMD.CTX_DETACH_RESOURCE && reqBytes.byteLength >= 32) {
      const ctx = contexts.get(ctxId);
      if (!ctx) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_CONTEXT_ID, flags, fenceId, ctxId);
      }
      const resourceId = view.getUint32(24, true);
      ctx.resources.delete(resourceId);
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (type === GPU_CMD.RESOURCE_CREATE_3D && reqBytes.byteLength >= 68) {
      const resourceId = view.getUint32(24, true);
      if (resourceId === 0) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
      }
      resources.set(resourceId, {
        id: resourceId,
        target: view.getUint32(28, true),
        format: view.getUint32(32, true),
        bind: view.getUint32(36, true),
        width: view.getUint32(40, true),
        height: view.getUint32(44, true),
        depth: view.getUint32(48, true),
        arraySize: view.getUint32(52, true),
        lastLevel: view.getUint32(56, true),
        nrSamples: view.getUint32(60, true),
        flags: view.getUint32(64, true),
        backing: [],
        data: null,
      });
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (type === GPU_CMD.RESOURCE_ATTACH_BACKING && reqBytes.byteLength >= 32) {
      const resourceId = view.getUint32(24, true);
      const nrEntries = view.getUint32(28, true);
      const res = resources.get(resourceId);
      if (!res) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
      }
      if (reqBytes.byteLength < 32 + nrEntries * 16) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
      }
      const backing = [];
      for (let i = 0; i < nrEntries; i++) {
        const off = 32 + i * 16;
        backing.push({
          addr: Number(view.getBigUint64(off, true)),
          length: view.getUint32(off + 8, true),
        });
      }
      res.backing = backing;
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (type === GPU_CMD.RESOURCE_DETACH_BACKING && reqBytes.byteLength >= 32) {
      const resourceId = view.getUint32(24, true);
      const res = resources.get(resourceId);
      if (!res) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
      }
      res.backing = [];
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (type === GPU_CMD.RESOURCE_UNREF && reqBytes.byteLength >= 32) {
      const resourceId = view.getUint32(24, true);
      const res = resources.get(resourceId);
      if (res) {
        resources.delete(resourceId);
        for (const ctx of contexts.values()) {
          ctx.resources.delete(resourceId);
          if (ctx.staging === res.data) {
            ctx.staging = EMPTY_U8;
          }
        }
      }
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (
      (type === GPU_CMD.TRANSFER_TO_HOST_3D || type === GPU_CMD.TRANSFER_FROM_HOST_3D) &&
      reqBytes.byteLength >= 72
    ) {
      const boxX = view.getUint32(24, true);
      const boxY = view.getUint32(28, true);
      const boxW = view.getUint32(36, true);
      const boxH = view.getUint32(40, true);
      const boxD = view.getUint32(44, true);
      const offset = Number(view.getBigUint64(48, true));
      if (!Number.isSafeInteger(offset) || offset < 0) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
      }
      const resourceId = view.getUint32(56, true);
      const stride = view.getUint32(64, true);

      const res = resources.get(resourceId);
      if (!res) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
      }

      let dstOff;
      let byteLen;
      if (res.target === 0 || (boxH <= 1 && boxD <= 1)) {
        dstOff = boxX;
        byteLen = boxW;
      } else {
        const rowBytes = stride > 0 ? stride : boxW * 4;
        dstOff = boxY * rowBytes + boxX * 4;
        byteLen = rowBytes * Math.max(1, boxH) * Math.max(1, boxD);
      }

      const requiredLen = dstOff + byteLen;
      if (requiredLen > maxResourceBytes) {
        return makeHeaderResponse(GPU_RESP.ERR_OUT_OF_MEMORY, flags, fenceId, ctxId);
      }
      if (!res.data || res.data.byteLength < requiredLen) {
        const nextBuf = new Uint8Array(requiredLen);
        if (res.data) nextBuf.set(res.data);
        res.data = nextBuf;
      }

      if (memory && res.backing.length > 0 && byteLen > 0) {
        const span = res.data.subarray(dstOff, dstOff + byteLen);
        if (type === GPU_CMD.TRANSFER_TO_HOST_3D) {
          if (!readBackingSpan(memory, res.backing, offset, span)) {
            return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
          }
          const ctx = ctxId !== 0 ? contexts.get(ctxId) : null;
          if (ctx && (res.target === 0 || ctx.staging.byteLength === 0)) {
            ctx.staging = res.data;
          }
        } else {
          if (!writeBackingSpan(memory, res.backing, offset, span)) {
            return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
          }
        }
      }
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (type === GPU_CMD.SUBMIT_3D && reqBytes.byteLength >= 32) {
      const ctx = ctxId !== 0 ? contexts.get(ctxId) : null;
      if (ctxId !== 0 && !ctx) {
        errors += 1;
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_CONTEXT_ID, flags, fenceId, ctxId);
      }
      const size = view.getUint32(24, true);
      if (size > maxCmdBytes || reqBytes.byteLength < 32 + size) {
        errors += 1;
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
      }

      const payload = reqBytes.subarray(32, 32 + size);
      let cmdBytes = payload;
      let submitFlags = 0;

      if (size >= LINUX_DRM_RING_PACKET_HEADER_BYTES) {
        const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const magic = pv.getUint32(0, true);
        if (magic === LINUX_DRM_RING_PACKET_MAGIC) {
          const version = pv.getUint32(4, true);
          submitFlags = pv.getUint32(12, true);
          const payloadBytes = pv.getUint32(16, true);
          if (version !== 1 || LINUX_DRM_RING_PACKET_HEADER_BYTES + payloadBytes > size) {
            errors += 1;
            return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
          }
          cmdBytes = payload.subarray(
            LINUX_DRM_RING_PACKET_HEADER_BYTES,
            LINUX_DRM_RING_PACKET_HEADER_BYTES + payloadBytes,
          );
        }
      }

      const targetCtx = ctx ?? {
        handle: 0,
        dispHandle: 0,
        surfaceHandle: 0,
        resources: new Set(),
        staging: EMPTY_U8,
        submits: 0,
      };
      const commands = [];
      try {
        if (cmdBytes.byteLength > 0) {
          decodeGpuCommandBytes(cmdBytes, targetCtx.staging, commands);
        }
        if (commands.length > 0 || submitFlags !== 0) {
          backend.executeBatch(targetCtx, commands, submitFlags);
        }
      } catch {
        errors += 1;
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_PARAMETER, flags, fenceId, ctxId);
      }

      submits += 1;
      commandsDecoded += commands.length;
      targetCtx.submits += 1;
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    return makeHeaderResponse(GPU_RESP.ERR_UNSPEC, flags, fenceId, ctxId);
  }

  function getStats() {
    return {
      contexts: contexts.size,
      resources: resources.size,
      submits,
      commandsDecoded,
      errors,
      destroyed,
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const ctx of contexts.values()) {
      try {
        backend.destroyContext?.(ctx);
      } catch {
        // ignore backend teardown errors
      }
    }
    contexts.clear();
    resources.clear();
  }

  return {
    numCapsets: 1,
    handleCommand,
    getContext,
    getResource,
    setContextStaging,
    getStats,
    destroy,
  };
}
