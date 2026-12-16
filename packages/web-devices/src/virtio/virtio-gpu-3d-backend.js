// SPDX-License-Identifier: MIT

import { decodeGpuCommandBytes } from "../gpu/gpu-imports.js";

export const VIRTIO_GPU_CAPSET_WFGP = 0x57464750; // "WFGP"
export const LINUX_DRM_RING_PACKET_MAGIC = 0x57464750; // "WFGP"
export const LINUX_DRM_RING_PACKET_HEADER_BYTES = 24;

const VIRTIO_GPU_FLAG_FENCE = 1;
const CTRL_HDR_BYTES = 24;

const GPU_CMD = {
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
  ERR_INVALID_RESOURCE_ID: 0x1203,
  ERR_INVALID_CONTEXT_ID: 0x1204,
  ERR_INVALID_PARAMETER: 0x1205,
};

const EMPTY_U8 = new Uint8Array(0);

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

  function handleCommand(type, reqBytes) {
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
      });
      return makeHeaderResponse(GPU_RESP.OK_NODATA, flags, fenceId, ctxId);
    }

    if (
      (type === GPU_CMD.TRANSFER_TO_HOST_3D || type === GPU_CMD.TRANSFER_FROM_HOST_3D) &&
      reqBytes.byteLength >= 60
    ) {
      const resourceId = view.getUint32(48, true);
      if (!resources.has(resourceId)) {
        return makeHeaderResponse(GPU_RESP.ERR_INVALID_RESOURCE_ID, flags, fenceId, ctxId);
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

      const targetCtx = ctx ?? { handle: 0, dispHandle: 0, surfaceHandle: 0, resources: new Set(), staging: EMPTY_U8, submits: 0 };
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
    getStats,
    destroy,
  };
}
