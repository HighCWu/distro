// SPDX-License-Identifier: MIT

import { clearRgbaBuffer, drawTrianglesToRgbaBuffer } from "./software-rasterizer.js";
import {
  createVulkanWebGPUExecutor,
  decodeVulkanCommand,
  isVulkanOpcode,
} from "./vulkan-webgpu-executor.js";

export const WASM_GPU_ABI_VERSION = 1;
export const WASM_GPU_RING_MAGIC = 0x46475055; // 'FGPU'
export const WASM_GPU_RING_HEADER_BYTES = 32;
export const WASM_GPU_CMD_HEADER_BYTES = 8;
export const WASM_GPU_CMD_ALIGN = 8;

export const WasmGpuSubmitFlags = Object.freeze({
  NONE: 0,
  PRESENT: 1 << 0,
  SYNC: 1 << 1,
});

export const WasmGpuOpcode = Object.freeze({
  NOP: 0,
  VIEWPORT: 1,
  CLEAR_COLOR: 2,
  CLEAR: 3,
  CREATE_SHADER: 4,
  CREATE_PROGRAM: 5,
  LINK_PROGRAM: 6,
  USE_PROGRAM: 7,
  CREATE_BUFFER: 8,
  BUFFER_DATA_STAGING: 9,
  VERTEX_ATTRIB_PTR: 10,
  CREATE_TEXTURE_2D: 11,
  TEX_IMAGE_STAGING: 12,
  DRAW_ARRAYS: 13,
  DRAW_ELEMENTS: 14,
  SWAP_BUFFERS: 15,
  ENABLE: 0x20,
  DISABLE: 0x21,
  DEPTH_FUNC: 0x22,
  BLEND_FUNC: 0x23,
  SCISSOR: 0x24,
  UNIFORM_MAT4FV: 0x25,
  UNIFORM_4FV: 0x26,
  UNIFORM_1I: 0x27,
  ACTIVE_TEXTURE: 0x28,
  TEX_PARAMETERI: 0x29,
  GEN_VERTEX_ARRAYS: 0x2a,
  BIND_VERTEX_ARRAY: 0x2b,
  REGISTER_UNIFORM: 0x2c,
  BIND_ATTRIB_LOCATION: 0x2d,
  ENABLE_VERTEX_ATTRIB: 0x2e,
  GEN_FRAMEBUFFERS: 0x2f,
  BIND_FRAMEBUFFER: 0x30,
  FRAMEBUFFER_TEXTURE_2D: 0x31,
  TEX_SUB_IMAGE_STAGING: 0x32,
  DELETE_RESOURCE: 0x33,
  CULL_FRONT_FACE: 0x34,
  UNIFORM_1F_2F_3F: 0x35,
  DRAW_ARRAYS_INSTANCED: 0x36,
  DRAW_ELEMENTS_INSTANCED: 0x37,
  VERTEX_ATTRIB_DIVISOR: 0x38,
  GENERATE_MIPMAP: 0x39,
});

const EINVAL = 22;
const ENOMEM = 12;
const EBADF = 9;
const ENOSYS = 38;
const MAX_CTX_HANDLE = 0x7fffffff;

function refreshSharedMemory(memory, endBytes) {
  let buffer = memory.buffer;
  if (
    typeof SharedArrayBuffer !== "undefined" &&
    buffer instanceof SharedArrayBuffer &&
    endBytes > buffer.byteLength
  ) {
    try {
      memory.grow(0n);
    } catch {
      try {
        memory.grow(0);
      } catch {
        // Ignore if growth/refresh is unavailable in this environment.
      }
    }
    buffer = memory.buffer;
  }
  return buffer;
}

function alignUp(value, align) {
  return (value + (align - 1)) & ~(align - 1);
}

const HAS_SAB = typeof SharedArrayBuffer !== "undefined";
const EMPTY_COMMANDS = Object.freeze([]);
const EMPTY_U8 = new Uint8Array(0);

function advanceRingHeader(ringView, ringU32, wOff, updateRead) {
  if (ringU32) {
    if (updateRead) ringU32[4] = wOff;
    ringU32[5] = wOff;
    ringU32[6] = (ringU32[6] + 1) >>> 0;
  } else {
    if (updateRead) ringView.setUint32(16, wOff, true);
    ringView.setUint32(20, wOff, true);
    ringView.setUint32(24, (ringView.getUint32(24, true) + 1) >>> 0, true);
  }
}

/**
 * Reusable non-shared staging transfer slab. Reset once per submit() so
 * multiple commands in a single batch never alias, while avoiding per-command
 * Uint8Array allocations.
 */
export function createStagingSlab(initialBytes = 65536) {
  const buffer = new Uint8Array(initialBytes);
  return {
    buffer,
    empty: buffer.subarray(0, 0),
    dv: new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength),
    stagingDv: null,
    stagingDvBuffer: null,
    cursor: 0,
  };
}

function checkStagingRange(stagingView, offset, bytes) {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    offset < 0 ||
    offset > stagingView.byteLength ||
    bytes > stagingView.byteLength - offset
  ) {
    throw new RangeError(
      `copyStagingRange out of bounds: offset=${offset} bytes=${bytes} stagingLen=${stagingView.byteLength}`,
    );
  }
}

export function copyStagingRange(
  slab,
  stagingView,
  offset,
  bytes,
  isShared = HAS_SAB && stagingView.buffer instanceof SharedArrayBuffer,
) {
  checkStagingRange(stagingView, offset, bytes);
  if (bytes === 0) return slab.empty ?? (slab.empty = slab.buffer.subarray(0, 0));
  if (!isShared) {
    return stagingView.subarray(offset, offset + bytes);
  }
  const aligned = alignUp(bytes, WASM_GPU_CMD_ALIGN);
  const needed = slab.cursor + aligned;
  if (needed > slab.buffer.byteLength) {
    let nextCap = slab.buffer.byteLength || 65536;
    while (nextCap < needed) nextCap *= 2;
    const grown = new Uint8Array(nextCap);
    grown.set(slab.buffer.subarray(0, slab.cursor));
    slab.buffer = grown;
    slab.empty = grown.subarray(0, 0);
    slab.dv = new DataView(grown.buffer, grown.byteOffset, grown.byteLength);
  }
  const start = slab.cursor;
  slab.buffer.set(stagingView.subarray(offset, offset + bytes), start);
  slab.cursor = start + aligned;
  return slab.buffer.subarray(start, start + bytes);
}

function decodeCommand(view, offset, type, flags, sizeBytes, stagingView, slab, sliceStaging) {
  switch (type) {
    case WasmGpuOpcode.NOP:
      return { type, flags };
    case WasmGpuOpcode.VIEWPORT:
      if (sizeBytes < 24) throw new RangeError("truncated VIEWPORT packet");
      return {
        type,
        flags,
        x: view.getInt32(offset + 8, true),
        y: view.getInt32(offset + 12, true),
        width: view.getUint32(offset + 16, true),
        height: view.getUint32(offset + 20, true),
      };
    case WasmGpuOpcode.CLEAR_COLOR:
      if (sizeBytes < 24) throw new RangeError("truncated CLEAR_COLOR packet");
      return {
        type,
        flags,
        r: view.getFloat32(offset + 8, true),
        g: view.getFloat32(offset + 12, true),
        b: view.getFloat32(offset + 16, true),
        a: view.getFloat32(offset + 20, true),
      };
    case WasmGpuOpcode.CLEAR:
      if (sizeBytes < 16) throw new RangeError("truncated CLEAR packet");
      return {
        type,
        flags,
        mask: view.getUint32(offset + 8, true),
      };
    case WasmGpuOpcode.CREATE_SHADER: {
      if (sizeBytes < 24) throw new RangeError("truncated CREATE_SHADER packet");
      const stagingOffset = view.getUint32(offset + 16, true);
      const srcBytes = view.getUint32(offset + 20, true);
      if (stagingOffset + srcBytes > stagingView.byteLength) {
        throw new RangeError("CREATE_SHADER staging out of bounds");
      }
      return {
        type,
        flags,
        shaderId: view.getUint32(offset + 8, true),
        shaderType: view.getUint32(offset + 12, true),
        stagingOffset,
        srcBytes,
        sourceBytes: sliceStaging(stagingOffset, srcBytes),
      };
    }
    case WasmGpuOpcode.CREATE_PROGRAM:
      if (sizeBytes < 16) throw new RangeError("truncated CREATE_PROGRAM packet");
      return {
        type,
        flags,
        programId: view.getUint32(offset + 8, true),
      };
    case WasmGpuOpcode.LINK_PROGRAM:
      if (sizeBytes < 24) throw new RangeError("truncated LINK_PROGRAM packet");
      return {
        type,
        flags,
        programId: view.getUint32(offset + 8, true),
        vsId: view.getUint32(offset + 12, true),
        fsId: view.getUint32(offset + 16, true),
      };
    case WasmGpuOpcode.USE_PROGRAM:
      if (sizeBytes < 16) throw new RangeError("truncated USE_PROGRAM packet");
      return {
        type,
        flags,
        programId: view.getUint32(offset + 8, true),
      };
    case WasmGpuOpcode.CREATE_BUFFER:
      if (sizeBytes < 16) throw new RangeError("truncated CREATE_BUFFER packet");
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        target: view.getUint32(offset + 12, true),
      };
    case WasmGpuOpcode.BUFFER_DATA_STAGING: {
      if (sizeBytes < 32) throw new RangeError("truncated BUFFER_DATA_STAGING packet");
      const stagingOffset = view.getUint32(offset + 16, true);
      const dataBytes = view.getUint32(offset + 20, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("BUFFER_DATA_STAGING staging out of bounds");
      }
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        target: view.getUint32(offset + 12, true),
        stagingOffset,
        dataBytes,
        usage: view.getUint32(offset + 24, true),
        data: sliceStaging(stagingOffset, dataBytes),
      };
    }
    case WasmGpuOpcode.VERTEX_ATTRIB_PTR:
      if (sizeBytes < 32) throw new RangeError("truncated VERTEX_ATTRIB_PTR packet");
      return {
        type,
        flags,
        index: view.getUint32(offset + 8, true),
        size: view.getInt32(offset + 12, true),
        attribType: view.getUint32(offset + 16, true),
        normalized: view.getUint8(offset + 20) !== 0,
        stride: view.getUint32(offset + 24, true),
        offset: view.getUint32(offset + 28, true),
        bufferId: sizeBytes >= 36 ? view.getUint32(offset + 32, true) : 0,
      };
    case WasmGpuOpcode.CREATE_TEXTURE_2D:
      if (sizeBytes < 16) throw new RangeError("truncated CREATE_TEXTURE_2D packet");
      return {
        type,
        flags,
        textureId: view.getUint32(offset + 8, true),
        target: view.getUint32(offset + 12, true),
      };
    case WasmGpuOpcode.TEX_IMAGE_STAGING: {
      if (sizeBytes < 48) throw new RangeError("truncated TEX_IMAGE_STAGING packet");
      const stagingOffset = view.getUint32(offset + 40, true);
      const dataBytes = view.getUint32(offset + 44, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("TEX_IMAGE_STAGING staging out of bounds");
      }
      return {
        type,
        flags,
        textureId: view.getUint32(offset + 8, true),
        target: view.getUint32(offset + 12, true),
        level: view.getInt32(offset + 16, true),
        internalFormat: view.getUint32(offset + 20, true),
        width: view.getUint32(offset + 24, true),
        height: view.getUint32(offset + 28, true),
        format: view.getUint32(offset + 32, true),
        texType: view.getUint32(offset + 36, true),
        stagingOffset,
        dataBytes,
        data: sliceStaging(stagingOffset, dataBytes),
      };
    }
    case WasmGpuOpcode.DRAW_ARRAYS:
      if (sizeBytes < 24) throw new RangeError("truncated DRAW_ARRAYS packet");
      return {
        type,
        flags,
        mode: view.getUint32(offset + 8, true),
        first: view.getInt32(offset + 12, true),
        count: view.getUint32(offset + 16, true),
      };
    case WasmGpuOpcode.DRAW_ELEMENTS:
      if (sizeBytes < 24) throw new RangeError("truncated DRAW_ELEMENTS packet");
      return {
        type,
        flags,
        mode: view.getUint32(offset + 8, true),
        count: view.getUint32(offset + 12, true),
        indexType: view.getUint32(offset + 16, true),
        indexOffset: view.getUint32(offset + 20, true),
      };
    case WasmGpuOpcode.SWAP_BUFFERS:
      if (sizeBytes < 16) throw new RangeError("truncated SWAP_BUFFERS packet");
      return {
        type,
        flags,
        dispHandle: view.getInt32(offset + 8, true),
        swapInterval: view.getUint32(offset + 12, true),
      };
    case WasmGpuOpcode.ENABLE:
    case WasmGpuOpcode.DISABLE:
      if (sizeBytes < 16) throw new RangeError("truncated ENABLE/DISABLE packet");
      return {
        type,
        flags,
        cap: view.getUint32(offset + 8, true),
      };
    case WasmGpuOpcode.DEPTH_FUNC:
      if (sizeBytes < 16) throw new RangeError("truncated DEPTH_FUNC packet");
      return {
        type,
        flags,
        func: view.getUint32(offset + 8, true),
      };
    case WasmGpuOpcode.BLEND_FUNC:
      if (sizeBytes < 16) throw new RangeError("truncated BLEND_FUNC packet");
      return {
        type,
        flags,
        sfactor: view.getUint32(offset + 8, true),
        dfactor: view.getUint32(offset + 12, true),
      };
    case WasmGpuOpcode.SCISSOR:
      if (sizeBytes < 24) throw new RangeError("truncated SCISSOR packet");
      return {
        type,
        flags,
        x: view.getInt32(offset + 8, true),
        y: view.getInt32(offset + 12, true),
        width: view.getUint32(offset + 16, true),
        height: view.getUint32(offset + 20, true),
      };
    case WasmGpuOpcode.UNIFORM_MAT4FV: {
      if (sizeBytes < 24) throw new RangeError("truncated UNIFORM_MAT4FV packet");
      const count = view.getUint32(offset + 12, true);
      const stagingOffset = view.getUint32(offset + 20, true);
      const byteLen = count * 16 * 4;
      if (stagingOffset + byteLen > stagingView.byteLength) {
        throw new RangeError("UNIFORM_MAT4FV staging out of bounds");
      }
      const bytes = sliceStaging(stagingOffset, byteLen);
      const n = count * 16;
      const floats = new Float32Array(n);
      if (bytes.buffer === slab?.buffer?.buffer && slab.dv) {
        const base = bytes.byteOffset - slab.buffer.byteOffset;
        for (let i = 0; i < n; i++) floats[i] = slab.dv.getFloat32(base + i * 4, true);
      } else if (slab) {
        if (slab.stagingDvBuffer !== bytes.buffer) {
          slab.stagingDvBuffer = bytes.buffer;
          slab.stagingDv = new DataView(bytes.buffer);
        }
        const base = bytes.byteOffset;
        for (let i = 0; i < n; i++) floats[i] = slab.stagingDv.getFloat32(base + i * 4, true);
      } else {
        const fv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let i = 0; i < n; i++) floats[i] = fv.getFloat32(i * 4, true);
      }
      return {
        type,
        flags,
        location: view.getInt32(offset + 8, true),
        count,
        transpose: view.getUint8(offset + 16) !== 0,
        stagingOffset,
        floats,
      };
    }
    case WasmGpuOpcode.UNIFORM_4FV:
      if (sizeBytes < 32) throw new RangeError("truncated UNIFORM_4FV packet");
      return {
        type,
        flags,
        location: view.getInt32(offset + 8, true),
        count: view.getUint32(offset + 12, true),
        values: new Float32Array([
          view.getFloat32(offset + 16, true),
          view.getFloat32(offset + 20, true),
          view.getFloat32(offset + 24, true),
          view.getFloat32(offset + 28, true),
        ]),
      };
    case WasmGpuOpcode.UNIFORM_1I:
      if (sizeBytes < 16) throw new RangeError("truncated UNIFORM_1I packet");
      return {
        type,
        flags,
        location: view.getInt32(offset + 8, true),
        v0: view.getInt32(offset + 12, true),
      };
    case WasmGpuOpcode.ACTIVE_TEXTURE:
      if (sizeBytes < 16) throw new RangeError("truncated ACTIVE_TEXTURE packet");
      return {
        type,
        flags,
        textureUnit: view.getUint32(offset + 8, true),
      };
    case WasmGpuOpcode.TEX_PARAMETERI:
      if (sizeBytes < 24) throw new RangeError("truncated TEX_PARAMETERI packet");
      return {
        type,
        flags,
        target: view.getUint32(offset + 8, true),
        pname: view.getUint32(offset + 12, true),
        param: view.getInt32(offset + 16, true),
      };
    case WasmGpuOpcode.GEN_VERTEX_ARRAYS:
    case WasmGpuOpcode.BIND_VERTEX_ARRAY:
      if (sizeBytes < 16) throw new RangeError("truncated VERTEX_ARRAY packet");
      return {
        type,
        flags,
        vaoId: view.getUint32(offset + 8, true),
      };
    case WasmGpuOpcode.REGISTER_UNIFORM: {
      if (sizeBytes < 24) throw new RangeError("truncated REGISTER_UNIFORM packet");
      const stagingOffset = view.getUint32(offset + 16, true);
      const nameLen = view.getUint32(offset + 20, true);
      if (stagingOffset + nameLen > stagingView.byteLength) {
        throw new RangeError("REGISTER_UNIFORM staging out of bounds");
      }
      return {
        type,
        flags,
        programId: view.getUint32(offset + 8, true),
        location: view.getInt32(offset + 12, true),
        stagingOffset,
        nameLen,
        nameBytes: sliceStaging(stagingOffset, nameLen),
      };
    }
    case WasmGpuOpcode.BIND_ATTRIB_LOCATION: {
      if (sizeBytes < 24) throw new RangeError("truncated BIND_ATTRIB_LOCATION packet");
      const stagingOffset = view.getUint32(offset + 16, true);
      const nameLen = view.getUint32(offset + 20, true);
      if (stagingOffset + nameLen > stagingView.byteLength) {
        throw new RangeError("BIND_ATTRIB_LOCATION staging out of bounds");
      }
      return {
        type,
        flags,
        programId: view.getUint32(offset + 8, true),
        index: view.getUint32(offset + 12, true),
        stagingOffset,
        nameLen,
        nameBytes: sliceStaging(stagingOffset, nameLen),
      };
    }
    case WasmGpuOpcode.ENABLE_VERTEX_ATTRIB:
      if (sizeBytes < 16) throw new RangeError("truncated ENABLE_VERTEX_ATTRIB packet");
      return {
        type,
        flags,
        index: view.getUint32(offset + 8, true),
        enable: view.getUint32(offset + 12, true) !== 0,
      };
    case WasmGpuOpcode.GEN_FRAMEBUFFERS:
      if (sizeBytes < 16) throw new RangeError("truncated GEN_FRAMEBUFFERS packet");
      return {
        type,
        flags,
        fboId: view.getUint32(offset + 8, true),
      };
    case WasmGpuOpcode.BIND_FRAMEBUFFER:
      if (sizeBytes < 16) throw new RangeError("truncated BIND_FRAMEBUFFER packet");
      return {
        type,
        flags,
        target: view.getUint32(offset + 8, true),
        fboId: view.getUint32(offset + 12, true),
      };
    case WasmGpuOpcode.FRAMEBUFFER_TEXTURE_2D:
      if (sizeBytes < 32) throw new RangeError("truncated FRAMEBUFFER_TEXTURE_2D packet");
      return {
        type,
        flags,
        target: view.getUint32(offset + 8, true),
        attachment: view.getUint32(offset + 12, true),
        textarget: view.getUint32(offset + 16, true),
        textureId: view.getUint32(offset + 20, true),
        level: view.getInt32(offset + 24, true),
      };
    case WasmGpuOpcode.TEX_SUB_IMAGE_STAGING: {
      if (sizeBytes < 56) throw new RangeError("truncated TEX_SUB_IMAGE_STAGING packet");
      const stagingOffset = view.getUint32(offset + 44, true);
      const dataBytes = view.getUint32(offset + 48, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("TEX_SUB_IMAGE_STAGING staging out of bounds");
      }
      return {
        type,
        flags,
        textureId: view.getUint32(offset + 8, true),
        target: view.getUint32(offset + 12, true),
        level: view.getInt32(offset + 16, true),
        xoffset: view.getInt32(offset + 20, true),
        yoffset: view.getInt32(offset + 24, true),
        width: view.getUint32(offset + 28, true),
        height: view.getUint32(offset + 32, true),
        format: view.getUint32(offset + 36, true),
        texType: view.getUint32(offset + 40, true),
        stagingOffset,
        dataBytes,
        data: sliceStaging(stagingOffset, dataBytes),
      };
    }
    case WasmGpuOpcode.DELETE_RESOURCE:
      if (sizeBytes < 16) throw new RangeError("truncated DELETE_RESOURCE packet");
      return {
        type,
        flags,
        kind: view.getUint32(offset + 8, true),
        id: view.getUint32(offset + 12, true),
      };
    case WasmGpuOpcode.CULL_FRONT_FACE:
      if (sizeBytes < 16) throw new RangeError("truncated CULL_FRONT_FACE packet");
      return {
        type,
        flags,
        op: view.getUint32(offset + 8, true),
        mode: view.getUint32(offset + 12, true),
      };
    case WasmGpuOpcode.UNIFORM_1F_2F_3F:
      if (sizeBytes < 32) throw new RangeError("truncated UNIFORM_1F_2F_3F packet");
      return {
        type,
        flags,
        location: view.getInt32(offset + 8, true),
        count: view.getUint32(offset + 12, true),
        v0: view.getFloat32(offset + 16, true),
        v1: view.getFloat32(offset + 20, true),
        v2: view.getFloat32(offset + 24, true),
        componentCount: view.getUint32(offset + 28, true),
      };
    case WasmGpuOpcode.DRAW_ARRAYS_INSTANCED:
      if (sizeBytes < 24) throw new RangeError("truncated DRAW_ARRAYS_INSTANCED packet");
      return {
        type,
        flags,
        mode: view.getUint32(offset + 8, true),
        first: view.getInt32(offset + 12, true),
        count: view.getUint32(offset + 16, true),
        instanceCount: view.getUint32(offset + 20, true),
      };
    case WasmGpuOpcode.DRAW_ELEMENTS_INSTANCED:
      if (sizeBytes < 32) throw new RangeError("truncated DRAW_ELEMENTS_INSTANCED packet");
      return {
        type,
        flags,
        mode: view.getUint32(offset + 8, true),
        count: view.getUint32(offset + 12, true),
        indexType: view.getUint32(offset + 16, true),
        indexOffset: view.getUint32(offset + 20, true),
        instanceCount: view.getUint32(offset + 24, true),
      };
    case WasmGpuOpcode.VERTEX_ATTRIB_DIVISOR:
      if (sizeBytes < 16) throw new RangeError("truncated VERTEX_ATTRIB_DIVISOR packet");
      return {
        type,
        flags,
        index: view.getUint32(offset + 8, true),
        divisor: view.getUint32(offset + 12, true),
      };
    case WasmGpuOpcode.GENERATE_MIPMAP:
      if (sizeBytes < 16) throw new RangeError("truncated GENERATE_MIPMAP packet");
      return {
        type,
        flags,
        target: view.getUint32(offset + 8, true),
      };
    default:
      if (isVulkanOpcode(type)) {
        return decodeVulkanCommand(view, offset, type, flags, sizeBytes, stagingView, sliceStaging);
      }
      throw new RangeError(`unknown wasm_gpu opcode: ${type}`);
  }
}

function decodeRingRange(ringView, ringU32, dataOffset, start, end, stagingView, slab, outCommands, sliceStagingFn) {
  let cursor = start;
  while (cursor < end) {
    if (cursor + WASM_GPU_CMD_HEADER_BYTES > end) {
      throw new RangeError("truncated wasm_gpu packet header");
    }
    const off = dataOffset + cursor;
    let type;
    let flags;
    let sizeBytes;
    if (ringU32) {
      const u32Off = off >>> 2;
      const hdr0 = ringU32[u32Off];
      type = hdr0 & 0xffff;
      flags = hdr0 >>> 16;
      sizeBytes = ringU32[u32Off + 1];
    } else {
      type = ringView.getUint16(off + 0, true);
      flags = ringView.getUint16(off + 2, true);
      sizeBytes = ringView.getUint32(off + 4, true);
    }
    if (sizeBytes < WASM_GPU_CMD_HEADER_BYTES || (sizeBytes & (WASM_GPU_CMD_ALIGN - 1)) !== 0) {
      throw new RangeError(`invalid wasm_gpu packet size: ${sizeBytes}`);
    }
    if (cursor + sizeBytes > end) {
      throw new RangeError("wasm_gpu packet exceeds range");
    }
    if (type !== WasmGpuOpcode.NOP) {
      outCommands.push(decodeCommand(ringView, off, type, flags, sizeBytes, stagingView, slab, sliceStagingFn));
    }
    cursor += sizeBytes;
  }
}

const EMPTY_VIEW = new DataView(EMPTY_U8.buffer);

/**
 * Decodes a contiguous `wasm_gpu` / `WFGP` command byte stream into an array of
 * decoded command objects (reusing `outCommands` when provided).
 */
export function decodeGpuCommandBytes(
  commandBytes,
  stagingBytes = EMPTY_U8,
  outCommands = [],
  stagingSlab = null,
) {
  if (!commandBytes || commandBytes.byteLength === 0) {
    return outCommands;
  }
  const ringView = new DataView(
    commandBytes.buffer,
    commandBytes.byteOffset,
    commandBytes.byteLength,
  );
  const ringU32 =
    (commandBytes.byteOffset & 3) === 0 && (commandBytes.byteLength & 3) === 0
      ? new Uint32Array(
          commandBytes.buffer,
          commandBytes.byteOffset,
          commandBytes.byteLength >>> 2,
        )
      : null;
  const staging = stagingBytes && stagingBytes.byteLength > 0 ? stagingBytes : EMPTY_U8;
  const stagingView =
    staging.byteLength > 0
      ? new DataView(staging.buffer, staging.byteOffset, staging.byteLength)
      : EMPTY_VIEW;
  const isShared = HAS_SAB && staging.buffer instanceof SharedArrayBuffer;
  let sliceStagingFn;
  if (isShared && stagingSlab) {
    stagingSlab.cursor = 0;
    sliceStagingFn = (off, len) => copyStagingRange(stagingSlab, staging, off, len, true);
  } else if (isShared) {
    sliceStagingFn = (off, len) => {
      checkStagingRange(staging, off, len);
      return len === 0 ? EMPTY_U8 : staging.slice(off, off + len);
    };
  } else {
    sliceStagingFn = (off, len) => {
      checkStagingRange(staging, off, len);
      return len === 0 ? EMPTY_U8 : staging.subarray(off, off + len);
    };
  }
  try {
    decodeRingRange(
      ringView,
      ringU32,
      0,
      0,
      commandBytes.byteLength,
      stagingView,
      stagingSlab,
      outCommands,
      sliceStagingFn,
    );
  } finally {
    if (isShared && stagingSlab) {
      stagingSlab.cursor = 0;
    }
  }
  return outCommands;
}

/**
 * Deterministic software raster / clear / present backend for headless or
 * no-WebGPU environments, updating the bound `wasm_display` surface framebuffer.
 */
export function createSoftwareRasterBackend({ display, nagaCompile, persistentCache, onBatch, onSwapBuffers } = {}) {
  const contexts = new Map();
  const vulkanExecutor = display
    ? createVulkanWebGPUExecutor({
        display,
        nagaCompile,
        persistentCache,
        onPresent: onSwapBuffers,
      })
    : null;

  return {
    kind: "software",
    contexts,
    createContext(ctx) {
      const surf = display?.getSurface?.(ctx.dispHandle);
      const width = surf?.width ?? 64;
      const height = surf?.height ?? 64;
      contexts.set(ctx.handle, {
        dispHandle: ctx.dispHandle,
        width,
        height,
        pixels: new Uint8Array(width * height * 4),
        viewport: null,
        clearColor: [0, 0, 0, 1],
        shaders: new Map(),
        programs: new Map(),
        activeProgram: 0,
        buffers: new Map(),
        boundAttrib: null,
        textures: new Map(),
        batches: 0,
        draws: 0,
        swaps: 0,
      });
    },
    destroyContext(ctx) {
      const state = contexts.get(ctx.handle);
      if (state) {
        state.shaders.clear();
        state.programs.clear();
        state.buffers.clear();
        state.textures.clear();
        if (state.vkCommands) state.vkCommands.length = 0;
        contexts.delete(ctx.handle);
      }
    },
    destroy() {
      vulkanExecutor?.destroy?.();
      contexts.clear();
    },
    executeBatch(ctx, commands, flags) {
      const state = contexts.get(ctx.handle);
      if (!state) return;
      state.batches++;

      const vkCommands = state.vkCommands ?? (state.vkCommands = []);
      vkCommands.length = 0;
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (isVulkanOpcode(cmd.type)) {
          vkCommands.push(cmd);
          continue;
        }
        switch (cmd.type) {
          case WasmGpuOpcode.VIEWPORT:
            if (state.viewport) {
              state.viewport.x = cmd.x;
              state.viewport.y = cmd.y;
              state.viewport.width = cmd.width;
              state.viewport.height = cmd.height;
            } else {
              state.viewport = { x: cmd.x, y: cmd.y, width: cmd.width, height: cmd.height };
            }
            break;
          case WasmGpuOpcode.CLEAR_COLOR:
            state.clearColor = [cmd.r, cmd.g, cmd.b, cmd.a];
            break;
          case WasmGpuOpcode.CLEAR:
            clearRgbaBuffer(
              state.pixels,
              state.width,
              state.height,
              state.viewport,
              state.clearColor[0],
              state.clearColor[1],
              state.clearColor[2],
              state.clearColor[3],
            );
            break;
          case WasmGpuOpcode.CREATE_SHADER:
            state.shaders.set(cmd.shaderId, { shaderType: cmd.shaderType, sourceBytes: cmd.sourceBytes });
            break;
          case WasmGpuOpcode.CREATE_PROGRAM:
            state.programs.set(cmd.programId, { vsId: 0, fsId: 0, linked: false });
            break;
          case WasmGpuOpcode.LINK_PROGRAM:
            state.programs.set(cmd.programId, { vsId: cmd.vsId, fsId: cmd.fsId, linked: true });
            break;
          case WasmGpuOpcode.USE_PROGRAM:
            state.activeProgram = cmd.programId;
            break;
          case WasmGpuOpcode.CREATE_BUFFER:
            if (!state.buffers.has(cmd.bufferId)) {
              state.buffers.set(cmd.bufferId, EMPTY_U8);
            }
            break;
          case WasmGpuOpcode.BUFFER_DATA_STAGING:
            state.buffers.set(cmd.bufferId, cmd.data.slice());
            break;
          case WasmGpuOpcode.VERTEX_ATTRIB_PTR:
            state.boundAttrib = {
              index: cmd.index,
              size: cmd.size,
              stride: cmd.stride,
              offset: cmd.offset,
              bufferId: cmd.bufferId,
            };
            break;
          case WasmGpuOpcode.CREATE_TEXTURE_2D:
            if (!state.textures.has(cmd.textureId)) {
              state.textures.set(cmd.textureId, null);
            }
            break;
          case WasmGpuOpcode.TEX_IMAGE_STAGING:
            state.textures.set(cmd.textureId, { width: cmd.width, height: cmd.height, data: cmd.data.slice() });
            break;
          case WasmGpuOpcode.DRAW_ARRAYS: {
            state.draws++;
            const vb = state.boundAttrib ? state.buffers.get(state.boundAttrib.bufferId) ?? null : null;
            drawTrianglesToRgbaBuffer(state.pixels, state.width, state.height, state.viewport, {
              vertexBytes: vb,
              stride: state.boundAttrib?.stride ?? 0,
              offset: state.boundAttrib?.offset ?? 0,
              first: cmd.first,
              count: cmd.count,
            });
            break;
          }
          case WasmGpuOpcode.DRAW_ELEMENTS: {
            state.draws++;
            const vb = state.boundAttrib ? state.buffers.get(state.boundAttrib.bufferId) ?? null : null;
            drawTrianglesToRgbaBuffer(state.pixels, state.width, state.height, state.viewport, {
              vertexBytes: vb,
              stride: state.boundAttrib?.stride ?? 0,
              offset: state.boundAttrib?.offset ?? 0,
              first: 0,
              count: cmd.count,
            });
            break;
          }
          case WasmGpuOpcode.SWAP_BUFFERS: {
            state.swaps++;
            const targetDisp = cmd.dispHandle > 0 ? cmd.dispHandle : state.dispHandle;
            if (display && targetDisp > 0) {
              display.writeSurfaceRgba(targetDisp, state.pixels, 0, 0, state.width, state.height);
              display.imports.wasm_display.surface_present(targetDisp, 0, 0, state.width, state.height, 1);
            }
            onSwapBuffers?.({ ctxHandle: ctx.handle, dispHandle: targetDisp, swapInterval: cmd.swapInterval });
            break;
          }
          default:
            break;
        }
      }

      if (vkCommands.length > 0 && vulkanExecutor) {
        vulkanExecutor.executeBatch(vkCommands);
      }
      onBatch?.({ ctxHandle: ctx.handle, flags, commands });
    },
  };
}

/**
 * Trace / mock backend for Node unit testing and headless command-ring validation.
 */
export function createTraceBackend({ onBatch, onSwapBuffers } = {}) {
  const contexts = new Map();
  return {
    kind: "trace",
    contexts,
    createContext(ctx) {
      contexts.set(ctx.handle, { dispHandle: ctx.dispHandle, batches: 0, draws: 0, swaps: 0 });
    },
    destroyContext(ctx) {
      contexts.delete(ctx.handle);
    },
    destroy() {
      contexts.clear();
    },
    executeBatch(ctx, commands, flags) {
      const state = contexts.get(ctx.handle);
      if (state) {
        state.batches++;
        for (const cmd of commands) {
          if (cmd.type === WasmGpuOpcode.DRAW_ARRAYS || cmd.type === WasmGpuOpcode.DRAW_ELEMENTS) {
            state.draws++;
          } else if (cmd.type === WasmGpuOpcode.SWAP_BUFFERS) {
            state.swaps++;
            onSwapBuffers?.({ ctxHandle: ctx.handle, dispHandle: cmd.dispHandle, swapInterval: cmd.swapInterval });
          }
        }
      }
      onBatch?.({ ctxHandle: ctx.handle, flags, commands });
    },
  };
}

/**
 * Hardware WebGPU executor using GPUDevice + GPUCanvasContext + cached pipelines.
 */
export function createWebGPUBackend({
  device,
  canvasContext,
  canvas,
  display,
  gl,
  glCanvas,
  glDetail,
  format = "bgra8unorm",
  detail = "webgpu",
  nagaCompile,
  persistentCache,
  onResize,
  onSwapBuffers,
} = {}) {
  if (!device) throw new TypeError("createWebGPUBackend requires a GPUDevice");
  const contexts = new Map();
  const decoder = new TextDecoder();
  const glFallback = gl
    ? createWebGL2Backend({
        gl,
        canvas: glCanvas ?? canvas,
        detail: glDetail ?? "webgl2",
        onResize,
        onSwapBuffers,
      })
    : null;
  const vulkanExecutor = createVulkanWebGPUExecutor({
    device,
    canvasContext,
    canvas,
    display,
    format,
    nagaCompile,
    persistentCache,
    onPresent: (ev) =>
      onSwapBuffers?.({
        ...ev,
        backend: "webgpu",
        detail,
        width: ev.width || canvas?.width || 0,
        height: ev.height || canvas?.height || 0,
      }),
  });

  function buildRenderPipeline(state, prog) {
    if (!prog?.vs || !prog?.fs || !device.createShaderModule || !device.createRenderPipeline) {
      return null;
    }
    const buffers = [];
    if (state.vertexAttribs.size > 0) {
      const attrs = [];
      let arrayStride = 0;
      for (const attr of state.vertexAttribs.values()) {
        const size = attr.size >= 1 && attr.size <= 4 ? attr.size : 4;
        attrs.push({
          shaderLocation: attr.index,
          format: `float32x${size}`,
          offset: attr.offset,
        });
        const minStride = attr.offset + size * 4;
        arrayStride = Math.max(arrayStride, attr.stride > 0 ? attr.stride : minStride);
      }
      buffers.push({ arrayStride, attributes: attrs });
    }
    return device.createRenderPipeline({
      layout: "auto",
      vertex: {
        module: prog.vsModule ?? (prog.vsModule = device.createShaderModule({ code: prog.vs })),
        entryPoint: "main",
        ...(buffers.length > 0 ? { buffers } : {}),
      },
      fragment: {
        module: prog.fsModule ?? (prog.fsModule = device.createShaderModule({ code: prog.fs })),
        entryPoint: "main",
        targets: [{ format }],
      },
    });
  }

  return {
    kind: "webgpu",
    detail: glFallback ? `${detail}+${glDetail ?? "webgl2"}` : detail,
    readBuffer(bufferId, offset = 0, size = 0, ctxHandleOrCtx, consume) {
      const handle =
        typeof ctxHandleOrCtx === "object" && ctxHandleOrCtx !== null
          ? ctxHandleOrCtx.handle
          : ctxHandleOrCtx;
      const ctxState = handle !== undefined ? contexts.get(handle) : null;
      const exec = ctxState?.vulkanExecutor ?? vulkanExecutor;
      if (!exec || typeof exec.readBuffer !== "function") return null;
      return exec.readBuffer(bufferId, offset, size, consume);
    },
    createContext(ctx) {
      glFallback?.createContext(ctx);
      contexts.set(ctx.handle, {
        clearColor: { r: 0, g: 0, b: 0, a: 1 },
        viewport: null,
        shaders: new Map(),
        programs: new Map(),
        activeProgram: 0,
        buffers: new Map(),
        textures: new Map(),
        vertexAttribs: new Map(),
        boundVertexBuffer: 0,
        hasWgslShader: false,
      });
    },
    destroyContext(ctx) {
      glFallback?.destroyContext(ctx);
      const state = contexts.get(ctx.handle);
      if (state) {
        for (const buf of state.buffers.values()) buf.destroy?.();
        for (const tex of state.textures.values()) tex.destroy?.();
        state.shaders.clear();
        state.programs.clear();
        state.buffers.clear();
        state.textures.clear();
        state.vertexAttribs.clear();
        if (state.vkCommands) state.vkCommands.length = 0;
        if (state.glCommands) state.glCommands.length = 0;
        contexts.delete(ctx.handle);
      }
    },
    destroy() {
      glFallback?.destroy?.();
      vulkanExecutor?.destroy?.();
      for (const state of contexts.values()) {
        for (const buf of state.buffers.values()) buf.destroy?.();
        for (const tex of state.textures.values()) tex.destroy?.();
        state.shaders.clear();
        state.programs.clear();
        state.buffers.clear();
        state.textures.clear();
        state.vertexAttribs.clear();
        if (state.vkCommands) state.vkCommands.length = 0;
        if (state.glCommands) state.glCommands.length = 0;
      }
      contexts.clear();
    },
    executeBatch(ctx, commands, flags) {
      const state = contexts.get(ctx.handle);
      if (!state) return;

      const vkCommands = state.vkCommands ?? (state.vkCommands = []);
      const glCommands = state.glCommands ?? (state.glCommands = []);
      vkCommands.length = 0;
      glCommands.length = 0;
      for (let i = 0; i < commands.length; i++) {
        const cmd = commands[i];
        if (isVulkanOpcode(cmd.type)) {
          vkCommands.push(cmd);
        } else {
          if (cmd.type === WasmGpuOpcode.CREATE_SHADER) {
            const src = decoder.decode(cmd.sourceBytes);
            cmd._decodedSource = src;
            if (/^\s*(?:\/\/\s*WGSL|@vertex|@fragment|@compute)/.test(src)) {
              state.hasWgslShader = true;
            }
          }
          glCommands.push(cmd);
        }
      }
      if (vkCommands.length > 0) {
        try {
          vulkanExecutor.executeBatch(vkCommands);
        } finally {
          vkCommands.length = 0;
        }
        if (glCommands.length === 0) return;
      }
      if (glCommands.length > 0 && glFallback && !state.hasWgslShader) {
        try {
          glFallback.executeBatch(ctx, glCommands, flags);
        } finally {
          glCommands.length = 0;
        }
        return;
      }

      const encoder = device.createCommandEncoder();
      let pass = null;
      const ensurePass = (loadOp = "load") => {
        if (pass) return pass;
        if (!canvasContext) return null;
        const view = canvasContext.getCurrentTexture().createView();
        pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              view,
              clearValue: state.clearColor,
              loadOp,
              storeOp: "store",
            },
          ],
        });
        if (state.viewport) {
          pass.setViewport(
            state.viewport.x,
            state.viewport.y,
            state.viewport.width,
            state.viewport.height,
            0,
            1,
          );
        }
        return pass;
      };
      const endPass = () => {
        if (pass) {
          pass.end();
          pass = null;
        }
      };

      for (const cmd of commands) {
        switch (cmd.type) {
          case WasmGpuOpcode.VIEWPORT:
            if (state.viewport) {
              state.viewport.x = cmd.x;
              state.viewport.y = cmd.y;
              state.viewport.width = cmd.width;
              state.viewport.height = cmd.height;
            } else {
              state.viewport = { x: cmd.x, y: cmd.y, width: cmd.width, height: cmd.height };
            }
            if (cmd.width > 0 && cmd.height > 0 && canvas && (canvas.width !== cmd.width || canvas.height !== cmd.height)) {
              canvas.width = cmd.width;
              canvas.height = cmd.height;
              onResize?.(cmd.width, cmd.height);
            }
            if (pass) pass.setViewport(cmd.x, cmd.y, cmd.width, cmd.height, 0, 1);
            break;
          case WasmGpuOpcode.CLEAR_COLOR:
            state.clearColor = { r: cmd.r, g: cmd.g, b: cmd.b, a: cmd.a };
            break;
          case WasmGpuOpcode.CLEAR:
            endPass();
            ensurePass("clear");
            break;
          case WasmGpuOpcode.CREATE_SHADER:
            state.shaders.set(cmd.shaderId, {
              shaderType: cmd.shaderType,
              code: cmd._decodedSource ?? decoder.decode(cmd.sourceBytes),
              module: null,
            });
            break;
          case WasmGpuOpcode.CREATE_PROGRAM:
            state.programs.set(cmd.programId, { vsId: 0, fsId: 0, vs: null, fs: null, vsModule: null, fsModule: null, pipeline: null, dirtyLayout: false });
            break;
          case WasmGpuOpcode.LINK_PROGRAM: {
            const prog = state.programs.get(cmd.programId) ?? {};
            prog.vsId = cmd.vsId;
            prog.fsId = cmd.fsId;
            const vs = state.shaders.get(cmd.vsId);
            const fs = state.shaders.get(cmd.fsId);
            prog.vs = vs?.code ?? null;
            prog.fs = fs?.code ?? null;
            if (vs && !vs.module && prog.vs && device.createShaderModule) {
              vs.module = device.createShaderModule({ code: prog.vs });
            }
            if (fs && !fs.module && prog.fs && device.createShaderModule) {
              fs.module = device.createShaderModule({ code: prog.fs });
            }
            prog.vsModule = vs?.module ?? null;
            prog.fsModule = fs?.module ?? null;
            prog.pipeline = buildRenderPipeline(state, prog);
            prog.dirtyLayout = false;
            state.programs.set(cmd.programId, prog);
            break;
          }
          case WasmGpuOpcode.USE_PROGRAM:
            state.activeProgram = cmd.programId;
            break;
          case WasmGpuOpcode.CREATE_BUFFER:
            if (!state.buffers.has(cmd.bufferId)) {
              state.buffers.set(cmd.bufferId, null);
            }
            break;
          case WasmGpuOpcode.BUFFER_DATA_STAGING: {
            const prev = state.buffers.get(cmd.bufferId);
            prev?.destroy?.();
            const usage = 0x0020 | 0x0010 | 0x0008; // VERTEX | INDEX | COPY_DST
            const buf = device.createBuffer({
              size: Math.max(4, (cmd.dataBytes + 3) & ~3),
              usage,
            });
            device.queue.writeBuffer(buf, 0, cmd.data);
            state.buffers.set(cmd.bufferId, buf);
            break;
          }
          case WasmGpuOpcode.VERTEX_ATTRIB_PTR:
            state.boundVertexBuffer = cmd.bufferId;
            state.vertexAttribs.set(cmd.index, {
              index: cmd.index,
              size: cmd.size,
              stride: cmd.stride,
              offset: cmd.offset,
              bufferId: cmd.bufferId,
            });
            for (const prog of state.programs.values()) {
              prog.dirtyLayout = true;
            }
            break;
          case WasmGpuOpcode.CREATE_TEXTURE_2D:
            if (!state.textures.has(cmd.textureId)) {
              state.textures.set(cmd.textureId, null);
            }
            break;
          case WasmGpuOpcode.TEX_IMAGE_STAGING: {
            const prev = state.textures.get(cmd.textureId);
            prev?.destroy?.();
            const tex = device.createTexture({
              size: [cmd.width, cmd.height, 1],
              format: "rgba8unorm",
              usage: 0x0004 | 0x0002, // TEXTURE_BINDING | COPY_DST
            });
            device.queue.writeTexture(
              { texture: tex },
              cmd.data,
              { bytesPerRow: cmd.width * 4 },
              [cmd.width, cmd.height, 1],
            );
            state.textures.set(cmd.textureId, tex);
            break;
          }
          case WasmGpuOpcode.DRAW_ARRAYS: {
            const rp = ensurePass("load");
            if (rp) {
              const prog = state.programs.get(state.activeProgram);
              if (prog) {
                if (prog.dirtyLayout) {
                  prog.pipeline = buildRenderPipeline(state, prog);
                  prog.dirtyLayout = false;
                }
                if (prog.pipeline) rp.setPipeline(prog.pipeline);
              }
              const vb = state.buffers.get(state.boundVertexBuffer);
              if (vb) rp.setVertexBuffer(0, vb);
              rp.draw(cmd.count, 1, cmd.first, 0);
            }
            break;
          }
          case WasmGpuOpcode.DRAW_ELEMENTS: {
            const rp = ensurePass("load");
            if (rp) {
              const prog = state.programs.get(state.activeProgram);
              if (prog) {
                if (prog.dirtyLayout) {
                  prog.pipeline = buildRenderPipeline(state, prog);
                  prog.dirtyLayout = false;
                }
                if (prog.pipeline) rp.setPipeline(prog.pipeline);
              }
              rp.drawIndexed(cmd.count, 1, cmd.indexOffset, 0, 0);
            }
            break;
          }
          case WasmGpuOpcode.SWAP_BUFFERS:
            endPass();
            onSwapBuffers?.({
              ctxHandle: ctx.handle,
              dispHandle: cmd.dispHandle,
              swapInterval: cmd.swapInterval,
              backend: "webgpu",
              detail,
              width: canvas?.width ?? state.viewport?.width ?? 0,
              height: canvas?.height ?? state.viewport?.height ?? 0,
            });
            break;
          default:
            break;
        }
      }
      endPass();
      device.queue.submit([encoder.finish()]);
    },
  };
}

/**
 * Normalize desktop GLSL (#version 330 core / #version 120) to WebGL2 GLSL ES 3.00.
 */
const GLSL_CRLF_RE = /\r\n/g;
const GLSL_VERSION_RE = /^#version\s+(\d+)(?:\s+(core|compatibility|es))?\s*\n/;
const GLSL_PRECISION_FLOAT_RE = /\bprecision\s+(?:lowp|mediump|highp)\s+float\b/;
const GLSL_ATTR_RE = /^\s*attribute\s+/gm;
const GLSL_VARYING_RE = /^\s*varying\s+/gm;
const GLSL_FRAG_COLOR_RE = /\bgl_FragColor\b/;
const GLSL_FRAG_COLOR_GLOBAL_RE = /\bgl_FragColor\b/g;
const GLSL_WASM_FRAG_COLOR_DECL_RE = /\bout\s+vec4\s+wasm_FragColor\b/;
const GLSL_LEADING_PRECISION_RE = /^(\s*precision\s+(?:lowp|mediump|highp)\s+float\s*;\s*\n)/;

export function normalizeGlslTo300Es(source, shaderType) {
  if (typeof source !== "string") return "";
  let out = (source.includes("\r") ? source.replace(GLSL_CRLF_RE, "\n") : source).trimStart();
  const isFragment = shaderType === 0x8b30; // GL_FRAGMENT_SHADER
  const versionMatch = out.match(GLSL_VERSION_RE);
  if (versionMatch) {
    const rest = out.slice(versionMatch[0].length);
    if (versionMatch[1] === "300" && versionMatch[2] === "es") {
      if (isFragment && !GLSL_PRECISION_FLOAT_RE.test(rest)) {
        return `#version 300 es\nprecision mediump float;\n${rest}`;
      }
      return out;
    }
    out = rest;
  }
  if (!isFragment) {
    out = out.replace(GLSL_ATTR_RE, "in ").replace(GLSL_VARYING_RE, "out ");
  } else {
    out = out.replace(GLSL_VARYING_RE, "in ");
    if (GLSL_FRAG_COLOR_RE.test(out) && !GLSL_WASM_FRAG_COLOR_DECL_RE.test(out)) {
      const replaced = out.replace(GLSL_FRAG_COLOR_GLOBAL_RE, "wasm_FragColor");
      const precMatch = replaced.match(GLSL_LEADING_PRECISION_RE);
      if (precMatch) {
        out = `${precMatch[1]}out vec4 wasm_FragColor;\n${replaced.slice(precMatch[0].length)}`;
      } else {
        out = `out vec4 wasm_FragColor;\n${replaced}`;
      }
    }
  }
  const precision = isFragment && !GLSL_PRECISION_FLOAT_RE.test(out)
    ? "precision mediump float;\n"
    : "";
  return `#version 300 es\n${precision}${out}`;
}

/**
 * WebGL2 fallback executor for OffscreenCanvas / GLES bringup.
 */
export function createWebGL2Backend({ gl, canvas, detail = "webgl2", onResize, onSwapBuffers } = {}) {
  if (!gl) throw new TypeError("createWebGL2Backend requires a WebGL2RenderingContext");
  const contexts = new Map();
  const decoder = new TextDecoder();

  const getProg = (state, id) => {
    if (id === state.mruProgId && state.mruProg !== null) return state.mruProg;
    const v = state.programs.get(id);
    if (v !== undefined) { state.mruProgId = id; state.mruProg = v; }
    return v;
  };
  const getBuf = (state, id) => {
    if (id === state.mruBufId && state.mruBuf !== null) return state.mruBuf;
    const v = state.buffers.get(id);
    if (v !== undefined) { state.mruBufId = id; state.mruBuf = v; }
    return v;
  };
  const getTex = (state, id) => {
    if (id === state.mruTexId && state.mruTex !== null) return state.mruTex;
    const v = state.textures.get(id);
    if (v !== undefined) { state.mruTexId = id; state.mruTex = v; }
    return v;
  };
  const getVao = (state, id) => {
    if (id === state.mruVaoId && state.mruVao !== null) return state.mruVao;
    const v = state.vaos.get(id);
    if (v !== undefined) { state.mruVaoId = id; state.mruVao = v; }
    return v;
  };
  const getFbo = (state, id) => {
    if (id === state.mruFboId && state.mruFbo !== null) return state.mruFbo;
    const v = state.fbos.get(id);
    if (v !== undefined) { state.mruFboId = id; state.mruFbo = v; }
    return v;
  };

  return {
    kind: "webgl2",
    detail,
    createContext(ctx) {
      contexts.set(ctx.handle, {
        shaders: new Map(),
        programs: new Map(),
        attachedPrograms: new Set(),
        buffers: new Map(),
        textures: new Map(),
        vaos: new Map(),
        fbos: new Map(),
        uniformLocations: new Map(),
        activeProgramId: 0,
        viewport: { x: 0, y: 0, width: canvas?.width || 300, height: canvas?.height || 300 },
        boundArrayBuffer: 0,
        mruProgId: -1,
        mruProg: null,
        mruBufId: -1,
        mruBuf: null,
        mruTexId: -1,
        mruTex: null,
        mruVaoId: -1,
        mruVao: null,
        mruFboId: -1,
        mruFbo: null,
      });
    },
    destroyContext(ctx) {
      const state = contexts.get(ctx.handle);
      if (state) {
        for (const s of state.shaders.values()) gl.deleteShader?.(s);
        for (const p of state.programs.values()) gl.deleteProgram?.(p);
        for (const b of state.buffers.values()) gl.deleteBuffer?.(b);
        for (const t of state.textures.values()) gl.deleteTexture?.(t);
        for (const v of state.vaos.values()) gl.deleteVertexArray?.(v);
        for (const f of state.fbos.values()) gl.deleteFramebuffer?.(f);
        state.mruProgId = -1;
        state.mruProg = null;
        state.mruBufId = -1;
        state.mruBuf = null;
        state.mruTexId = -1;
        state.mruTex = null;
        state.mruVaoId = -1;
        state.mruVao = null;
        state.mruFboId = -1;
        state.mruFbo = null;
        state.shaders.clear();
        state.programs.clear();
        state.attachedPrograms.clear();
        state.buffers.clear();
        state.textures.clear();
        state.vaos.clear();
        state.fbos.clear();
        state.uniformLocations.clear();
        contexts.delete(ctx.handle);
      }
    },
    destroy() {
      for (const state of [...contexts.values()]) {
        for (const s of state.shaders.values()) gl.deleteShader?.(s);
        for (const p of state.programs.values()) gl.deleteProgram?.(p);
        for (const b of state.buffers.values()) gl.deleteBuffer?.(b);
        for (const t of state.textures.values()) gl.deleteTexture?.(t);
        for (const v of state.vaos.values()) gl.deleteVertexArray?.(v);
        for (const f of state.fbos.values()) gl.deleteFramebuffer?.(f);
        state.shaders.clear();
        state.programs.clear();
        state.attachedPrograms.clear();
        state.buffers.clear();
        state.textures.clear();
        state.vaos.clear();
        state.fbos.clear();
        state.uniformLocations.clear();
      }
      contexts.clear();
    },
    executeBatch(ctx, commands) {
      const state = contexts.get(ctx.handle);
      if (!state) return;
      for (const cmd of commands) {
        switch (cmd.type) {
          case WasmGpuOpcode.VIEWPORT:
            state.viewport.x = cmd.x;
            state.viewport.y = cmd.y;
            state.viewport.width = cmd.width;
            state.viewport.height = cmd.height;
            if (cmd.width > 0 && cmd.height > 0 && canvas && (canvas.width !== cmd.width || canvas.height !== cmd.height)) {
              canvas.width = cmd.width;
              canvas.height = cmd.height;
              onResize?.(cmd.width, cmd.height);
            }
            gl.viewport(cmd.x, cmd.y, cmd.width, cmd.height);
            break;
          case WasmGpuOpcode.CLEAR_COLOR:
            gl.clearColor(cmd.r, cmd.g, cmd.b, cmd.a);
            break;
          case WasmGpuOpcode.CLEAR:
            gl.clear(cmd.mask);
            break;
          case WasmGpuOpcode.CREATE_SHADER: {
            const s = gl.createShader(cmd.shaderType);
            if (!s) break;
            const normalized = normalizeGlslTo300Es(decoder.decode(cmd.sourceBytes), cmd.shaderType);
            gl.shaderSource(s, normalized);
            gl.compileShader(s);
            state.shaders.set(cmd.shaderId, s);
            break;
          }
          case WasmGpuOpcode.CREATE_PROGRAM: {
            const prog = gl.createProgram();
            if (!prog) break;
            state.programs.set(cmd.programId, prog);
            break;
          }
          case WasmGpuOpcode.LINK_PROGRAM: {
            const p = state.programs.get(cmd.programId);
            const vs = state.shaders.get(cmd.vsId);
            const fs = state.shaders.get(cmd.fsId);
            if (p && vs && fs) {
              const vsKey = `${cmd.programId}:${cmd.vsId}`;
              const fsKey = `${cmd.programId}:${cmd.fsId}`;
              if (!state.attachedPrograms.has(vsKey)) {
                gl.attachShader(p, vs);
                state.attachedPrograms.add(vsKey);
              }
              if (!state.attachedPrograms.has(fsKey)) {
                gl.attachShader(p, fs);
                state.attachedPrograms.add(fsKey);
              }
              gl.linkProgram(p);
              if (state.activeProgramId === cmd.programId) {
                gl.useProgram(p);
              }
            }
            break;
          }
          case WasmGpuOpcode.USE_PROGRAM:
            state.activeProgramId = cmd.programId;
            gl.useProgram(getProg(state, cmd.programId) ?? null);
            break;
          case WasmGpuOpcode.CREATE_BUFFER: {
            if (cmd.bufferId === 0) {
              gl.bindBuffer(cmd.target, null);
            } else {
              let b = getBuf(state, cmd.bufferId);
              if (!b) {
                b = gl.createBuffer();
                state.buffers.set(cmd.bufferId, b);
                state.mruBufId = cmd.bufferId;
                state.mruBuf = b;
              }
              if (cmd.target === 0x8892) state.boundArrayBuffer = cmd.bufferId;
              gl.bindBuffer(cmd.target, b);
            }
            break;
          }
          case WasmGpuOpcode.BUFFER_DATA_STAGING: {
            let b = getBuf(state, cmd.bufferId);
            if (!b) {
              b = gl.createBuffer();
              state.buffers.set(cmd.bufferId, b);
              state.mruBufId = cmd.bufferId;
              state.mruBuf = b;
            }
            if (cmd.target === 0x8892) state.boundArrayBuffer = cmd.bufferId;
            gl.bindBuffer(cmd.target, b);
            gl.bufferData(cmd.target, cmd.data, cmd.usage);
            break;
          }
          case WasmGpuOpcode.VERTEX_ATTRIB_PTR: {
            if (cmd.bufferId > 0) {
              const b = getBuf(state, cmd.bufferId);
              if (b) {
                state.boundArrayBuffer = cmd.bufferId;
                gl.bindBuffer(0x8892, b);
              }
            }
            gl.enableVertexAttribArray(cmd.index);
            gl.vertexAttribPointer(cmd.index, cmd.size, cmd.attribType, cmd.normalized, cmd.stride, cmd.offset);
            break;
          }
          case WasmGpuOpcode.CREATE_TEXTURE_2D: {
            if (cmd.textureId === 0) {
              gl.bindTexture(cmd.target, null);
            } else {
              let t = getTex(state, cmd.textureId);
              if (!t) {
                t = gl.createTexture();
                state.textures.set(cmd.textureId, t);
                state.mruTexId = cmd.textureId;
                state.mruTex = t;
              }
              gl.bindTexture(cmd.target, t);
            }
            break;
          }
          case WasmGpuOpcode.TEX_IMAGE_STAGING: {
            let t = getTex(state, cmd.textureId);
            if (!t) {
              t = gl.createTexture();
              state.textures.set(cmd.textureId, t);
              state.mruTexId = cmd.textureId;
              state.mruTex = t;
            }
            gl.bindTexture(cmd.target, t);
            gl.texImage2D(
              cmd.target,
              cmd.level,
              cmd.internalFormat,
              cmd.width,
              cmd.height,
              0,
              cmd.format,
              cmd.texType,
              cmd.data,
            );
            break;
          }
          case WasmGpuOpcode.DRAW_ARRAYS:
            gl.drawArrays(cmd.mode, cmd.first, cmd.count);
            break;
          case WasmGpuOpcode.DRAW_ELEMENTS:
            gl.drawElements(cmd.mode, cmd.count, cmd.indexType, cmd.indexOffset);
            break;
          case WasmGpuOpcode.SWAP_BUFFERS:
            gl.flush?.();
            onSwapBuffers?.({
              ctxHandle: ctx.handle,
              dispHandle: cmd.dispHandle,
              swapInterval: cmd.swapInterval,
              backend: "webgl2",
              detail,
              width: canvas?.width ?? state.viewport.width,
              height: canvas?.height ?? state.viewport.height,
            });
            break;
          case WasmGpuOpcode.ENABLE:
            gl.enable(cmd.cap);
            break;
          case WasmGpuOpcode.DISABLE:
            gl.disable(cmd.cap);
            break;
          case WasmGpuOpcode.DEPTH_FUNC:
            gl.depthFunc(cmd.func);
            break;
          case WasmGpuOpcode.BLEND_FUNC:
            gl.blendFunc(cmd.sfactor, cmd.dfactor);
            break;
          case WasmGpuOpcode.SCISSOR:
            gl.scissor(cmd.x, cmd.y, cmd.width, cmd.height);
            break;
          case WasmGpuOpcode.REGISTER_UNIFORM: {
            const p = getProg(state, cmd.programId);
            const name = decoder.decode(cmd.nameBytes);
            if (p && gl.getUniformLocation) {
              const loc = gl.getUniformLocation(p, name);
              if (loc !== null && loc !== undefined) {
                state.uniformLocations.set((cmd.programId >>> 0) * 0x100000000 + (cmd.location >>> 0), loc);
              }
            }
            break;
          }
          case WasmGpuOpcode.UNIFORM_MAT4FV: {
            const loc = state.uniformLocations.get((state.activeProgramId >>> 0) * 0x100000000 + (cmd.location >>> 0)) ?? null;
            if (loc !== null) gl.uniformMatrix4fv(loc, cmd.transpose, cmd.floats);
            break;
          }
          case WasmGpuOpcode.UNIFORM_4FV: {
            const loc = state.uniformLocations.get((state.activeProgramId >>> 0) * 0x100000000 + (cmd.location >>> 0)) ?? null;
            if (loc !== null) gl.uniform4fv(loc, cmd.values);
            break;
          }
          case WasmGpuOpcode.UNIFORM_1I: {
            const loc = state.uniformLocations.get((state.activeProgramId >>> 0) * 0x100000000 + (cmd.location >>> 0)) ?? null;
            if (loc !== null) gl.uniform1i(loc, cmd.v0);
            break;
          }
          case WasmGpuOpcode.ACTIVE_TEXTURE:
            gl.activeTexture(cmd.textureUnit);
            break;
          case WasmGpuOpcode.TEX_PARAMETERI:
            gl.texParameteri(cmd.target, cmd.pname, cmd.param);
            break;
          case WasmGpuOpcode.GEN_VERTEX_ARRAYS: {
            const vao = gl.createVertexArray();
            state.vaos.set(cmd.vaoId, vao);
            state.mruVaoId = cmd.vaoId;
            state.mruVao = vao;
            break;
          }
          case WasmGpuOpcode.BIND_VERTEX_ARRAY: {
            if (cmd.vaoId === 0) {
              gl.bindVertexArray(null);
            } else {
              let vao = getVao(state, cmd.vaoId);
              if (!vao) {
                vao = gl.createVertexArray();
                state.vaos.set(cmd.vaoId, vao);
                state.mruVaoId = cmd.vaoId;
                state.mruVao = vao;
              }
              gl.bindVertexArray(vao);
            }
            break;
          }
          case WasmGpuOpcode.BIND_ATTRIB_LOCATION: {
            const p = getProg(state, cmd.programId);
            const name = decoder.decode(cmd.nameBytes);
            if (p && gl.bindAttribLocation) {
              gl.bindAttribLocation(p, cmd.index, name);
            }
            break;
          }
          case WasmGpuOpcode.ENABLE_VERTEX_ATTRIB:
            if (cmd.enable) {
              gl.enableVertexAttribArray?.(cmd.index);
            } else {
              gl.disableVertexAttribArray?.(cmd.index);
            }
            break;
          case WasmGpuOpcode.GEN_FRAMEBUFFERS: {
            const fbo = gl.createFramebuffer?.();
            state.fbos.set(cmd.fboId, fbo);
            state.mruFboId = cmd.fboId;
            state.mruFbo = fbo;
            break;
          }
          case WasmGpuOpcode.BIND_FRAMEBUFFER: {
            if (cmd.fboId === 0) {
              gl.bindFramebuffer?.(cmd.target, null);
            } else {
              let fbo = getFbo(state, cmd.fboId);
              if (!fbo) {
                fbo = gl.createFramebuffer?.();
                state.fbos.set(cmd.fboId, fbo);
                state.mruFboId = cmd.fboId;
                state.mruFbo = fbo;
              }
              gl.bindFramebuffer?.(cmd.target, fbo);
            }
            break;
          }
          case WasmGpuOpcode.FRAMEBUFFER_TEXTURE_2D: {
            const t = getTex(state, cmd.textureId) ?? null;
            gl.framebufferTexture2D?.(cmd.target, cmd.attachment, cmd.textarget, t, cmd.level);
            break;
          }
          case WasmGpuOpcode.TEX_SUB_IMAGE_STAGING: {
            const t = getTex(state, cmd.textureId);
            if (t) gl.bindTexture?.(cmd.target, t);
            gl.texSubImage2D?.(
              cmd.target,
              cmd.level,
              cmd.xoffset,
              cmd.yoffset,
              cmd.width,
              cmd.height,
              cmd.format,
              cmd.texType,
              cmd.data,
            );
            break;
          }
          case WasmGpuOpcode.DELETE_RESOURCE: {
            if (cmd.kind === 1) {
              const b = getBuf(state, cmd.id);
              if (b) {
                gl.deleteBuffer?.(b);
                state.buffers.delete(cmd.id);
              }
              if (state.mruBufId === cmd.id) { state.mruBufId = -1; state.mruBuf = null; }
            } else if (cmd.kind === 2) {
              const t = getTex(state, cmd.id);
              if (t) {
                gl.deleteTexture?.(t);
                state.textures.delete(cmd.id);
              }
              if (state.mruTexId === cmd.id) { state.mruTexId = -1; state.mruTex = null; }
            } else if (cmd.kind === 3) {
              const s = state.shaders.get(cmd.id);
              if (s) {
                gl.deleteShader?.(s);
                state.shaders.delete(cmd.id);
              }
            } else if (cmd.kind === 4) {
              const p = getProg(state, cmd.id);
              if (p) {
                gl.deleteProgram?.(p);
                state.programs.delete(cmd.id);
              }
              if (state.mruProgId === cmd.id) { state.mruProgId = -1; state.mruProg = null; }
            } else if (cmd.kind === 5) {
              const v = getVao(state, cmd.id);
              if (v) {
                gl.deleteVertexArray?.(v);
                state.vaos.delete(cmd.id);
              }
              if (state.mruVaoId === cmd.id) { state.mruVaoId = -1; state.mruVao = null; }
            } else if (cmd.kind === 6) {
              const f = getFbo(state, cmd.id);
              if (f) {
                gl.deleteFramebuffer?.(f);
                state.fbos.delete(cmd.id);
              }
              if (state.mruFboId === cmd.id) { state.mruFboId = -1; state.mruFbo = null; }
            }
            break;
          }
          case WasmGpuOpcode.CULL_FRONT_FACE:
            if (cmd.op === 1) gl.cullFace?.(cmd.mode);
            else if (cmd.op === 2) gl.frontFace?.(cmd.mode);
            break;
          case WasmGpuOpcode.UNIFORM_1F_2F_3F: {
            const loc = state.uniformLocations.get((state.activeProgramId >>> 0) * 0x100000000 + (cmd.location >>> 0)) ?? null;
            if (loc !== null) {
              if (cmd.componentCount === 1) gl.uniform1f?.(loc, cmd.v0);
              else if (cmd.componentCount === 2) gl.uniform2f?.(loc, cmd.v0, cmd.v1);
              else if (cmd.componentCount === 3) gl.uniform3f?.(loc, cmd.v0, cmd.v1, cmd.v2);
            }
            break;
          }
          case WasmGpuOpcode.DRAW_ARRAYS_INSTANCED:
            gl.drawArraysInstanced?.(cmd.mode, cmd.first, cmd.count, cmd.instanceCount);
            break;
          case WasmGpuOpcode.DRAW_ELEMENTS_INSTANCED:
            gl.drawElementsInstanced?.(
              cmd.mode,
              cmd.count,
              cmd.indexType,
              cmd.indexOffset,
              cmd.instanceCount,
            );
            break;
          case WasmGpuOpcode.VERTEX_ATTRIB_DIVISOR:
            gl.vertexAttribDivisor?.(cmd.index, cmd.divisor);
            break;
          case WasmGpuOpcode.GENERATE_MIPMAP:
            gl.generateMipmap?.(cmd.target);
            break;
          default:
            break;
        }
      }
    },
  };
}

/**
 * Private `wasm_gpu` Wasm64 host import adapter bound to one `WebAssembly.Memory`.
 */
export function createGpuImports({
  memory,
  allowPerContextMemory = false,
  display,
  backend,
  gpuDevice,
  canvasContext,
  canvas,
  gl,
  glCanvas,
  glDetail,
  format = "bgra8unorm",
  detail,
  nagaCompile,
  persistentCache,
  onResize,
  onBatch,
  onSwapBuffers,
  maxContexts = 8,
} = {}) {
  if (!allowPerContextMemory && (!memory || !(memory instanceof WebAssembly.Memory))) {
    throw new TypeError("createGpuImports requires a WebAssembly.Memory");
  }

  const activeBackend =
    backend ??
    (gpuDevice
      ? createWebGPUBackend({
          device: gpuDevice,
          canvasContext,
          canvas,
          display,
          gl,
          glCanvas,
          glDetail,
          format,
          detail: detail ?? "webgpu",
          nagaCompile,
          persistentCache,
          onResize,
          onSwapBuffers,
        })
      : gl
        ? createWebGL2Backend({
            gl,
            canvas: glCanvas ?? canvas,
            detail: glDetail ?? detail ?? "webgl2",
            onResize,
            onSwapBuffers,
          })
        : display
          ? createSoftwareRasterBackend({ display, nagaCompile, persistentCache, onBatch, onSwapBuffers })
          : createTraceBackend({ onBatch, onSwapBuffers }));

  const backendInfo = {
    kind: activeBackend.kind ?? "trace",
    detail:
      activeBackend.detail ??
      detail ??
      (activeBackend.kind === "software" ? "headless-software-rasterizer" : activeBackend.kind ?? "trace"),
    shaderCompiler: typeof nagaCompile === "function" ? "naga" : "builtin",
  };

  const capture = activeBackend.kind === "capture";
  const stagingSlab = createStagingSlab(capture ? 0 : undefined);
  const contexts = new Map();
  let nextHandle = 1;
  let retired = false;

  function context_create(dispHandle, cmdRingPtr, cmdRingBytes, stagingPtr, stagingBytes, overrideMemory) {
    if (retired) return -EINVAL;
    const ctxMemory = overrideMemory ?? memory;
    if (!ctxMemory || !(ctxMemory instanceof WebAssembly.Memory)) {
      return -EINVAL;
    }
    if (
      typeof cmdRingPtr !== "bigint" ||
      cmdRingPtr < 0n ||
      typeof stagingPtr !== "bigint" ||
      stagingPtr < 0n ||
      !Number.isSafeInteger(cmdRingBytes) ||
      cmdRingBytes <= WASM_GPU_RING_HEADER_BYTES ||
      cmdRingBytes > 0xffffffff ||
      !Number.isSafeInteger(stagingBytes) ||
      stagingBytes < 0 ||
      stagingBytes > 0xffffffff
    ) {
      return -EINVAL;
    }
    const ringBytes = cmdRingBytes >>> 0;
    const stgBytes = stagingBytes >>> 0;
    if (contexts.size >= maxContexts || nextHandle > MAX_CTX_HANDLE) {
      return -ENOMEM;
    }
    const ringAddr = Number(cmdRingPtr);
    const stgAddr = Number(stagingPtr);
    if (
      !Number.isSafeInteger(ringAddr) ||
      !Number.isSafeInteger(stgAddr) ||
      !Number.isSafeInteger(ringAddr + ringBytes) ||
      !Number.isSafeInteger(stgAddr + stgBytes)
    ) {
      return -EINVAL;
    }
    const maxEnd = Math.max(ringAddr + ringBytes, stgAddr + stgBytes);
    const buffer = refreshSharedMemory(ctxMemory, maxEnd);
    if (
      !buffer ||
      ringAddr > buffer.byteLength ||
      ringBytes > buffer.byteLength - ringAddr ||
      stgAddr > buffer.byteLength ||
      stgBytes > buffer.byteLength - stgAddr
    ) {
      return -EINVAL;
    }

    const ringView = new DataView(buffer, ringAddr, ringBytes);
    const magic = ringView.getUint32(0, true);
    const version = ringView.getUint32(4, true);
    const dataOffset = ringView.getUint32(8, true);
    const dataBytes = ringView.getUint32(12, true);
    if (
      magic !== WASM_GPU_RING_MAGIC ||
      version !== WASM_GPU_ABI_VERSION ||
      dataOffset < WASM_GPU_RING_HEADER_BYTES ||
      (dataOffset & 3) !== 0 ||
      dataBytes === 0 ||
      (dataBytes & 3) !== 0 ||
      dataOffset + dataBytes > ringBytes
    ) {
      return -EINVAL;
    }

    const handle = nextHandle++;
    const ctx = {
      handle,
      memory: ctxMemory,
      dispHandle: dispHandle | 0,
      ringAddr,
      ringBytes,
      dataOffset,
      dataBytes,
      stagingAddr: stgAddr,
      stagingBytes: stgBytes,
      maxEnd,
      cachedBuffer: buffer,
      isSharedBuffer: HAS_SAB && buffer instanceof SharedArrayBuffer,
      ringView,
      ringU32: (ringAddr & 3) === 0 ? new Uint32Array(buffer, ringAddr, ringBytes >>> 2) : null,
      stagingView: stgBytes > 0 ? new Uint8Array(buffer, stgAddr, stgBytes) : EMPTY_U8,
    };
    contexts.set(handle, ctx);
    try {
      activeBackend.createContext(ctx);
    } catch (err) {
      contexts.delete(handle);
      ctx.cachedBuffer = null;
      ctx.ringView = null;
      ctx.ringU32 = null;
      ctx.stagingView = null;
      ctx.memory = null;
      console.warn("[fex-gpu-imports] createContext failed:", err?.message || String(err));
      return -EINVAL;
    }
    return handle;
  }

  let lastCtxId = -1;
  let lastCtx = null;

  function getContextFast(id) {
    if (id === lastCtxId && lastCtx !== null) return lastCtx;
    const ctx = contexts.get(id);
    if (ctx !== undefined) {
      lastCtxId = id;
      lastCtx = ctx;
    }
    return ctx;
  }

  function context_destroy(ctxHandle) {
    if (retired) return -EBADF;
    const id = ctxHandle | 0;
    const ctx = getContextFast(id);
    if (!ctx) return -EBADF;
    try {
      activeBackend.destroyContext(ctx);
    } finally {
      contexts.delete(id);
      ctx.cachedBuffer = null;
      ctx.ringView = null;
      ctx.ringU32 = null;
      ctx.stagingView = null;
      ctx.memory = null;
      ctx.sliceStagingFn = null;
      if (id === lastCtxId) {
        lastCtxId = -1;
        lastCtx = null;
      }
    }
    return 0;
  }

  function submit(ctxHandle, writeOffset, flags) {
    if (retired) return -EBADF;
    const id = ctxHandle | 0;
    const ctx = getContextFast(id);
    if (!ctx) return -EBADF;

    if (!Number.isSafeInteger(writeOffset) || writeOffset < 0 || writeOffset > ctx.dataBytes || (writeOffset & 3) !== 0) {
      return -EINVAL;
    }
    const wOff = writeOffset >>> 0;
    const uFlags = flags >>> 0;

    const ctxMemory = ctx.memory ?? memory;
    if (!ctxMemory) return -EINVAL;
    let buffer = ctxMemory.buffer;
    if (ctx.cachedBuffer !== buffer) {
      const maxEnd = ctx.maxEnd ?? Math.max(ctx.ringAddr + ctx.ringBytes, ctx.stagingAddr + ctx.stagingBytes);
      buffer = refreshSharedMemory(ctxMemory, maxEnd);
      if (!buffer || maxEnd > buffer.byteLength) {
        return -EINVAL;
      }
      ctx.cachedBuffer = buffer;
      ctx.memoryU8 = new Uint8Array(buffer);
      ctx.isSharedBuffer = HAS_SAB && buffer instanceof SharedArrayBuffer;
      ctx.ringView = new DataView(buffer, ctx.ringAddr, ctx.ringBytes);
      ctx.ringU32 = (ctx.ringAddr & 3) === 0 ? new Uint32Array(buffer, ctx.ringAddr, ctx.ringBytes >>> 2) : null;
      ctx.stagingView = ctx.stagingBytes > 0 ? new Uint8Array(buffer, ctx.stagingAddr, ctx.stagingBytes) : EMPTY_U8;
    }
    const ringView = ctx.ringView;
    const ringU32 = ctx.ringU32;
    const stagingView = ctx.stagingView;
    const readOffset = ringU32 ? ringU32[4] : ringView.getUint32(16, true);
    if (readOffset > ctx.dataBytes || (readOffset & 3) !== 0) return -EINVAL;

    if (wOff === readOffset) {
      advanceRingHeader(ringView, ringU32, wOff, false);
      if (uFlags !== WasmGpuSubmitFlags.NONE) {
        try {
          activeBackend.executeBatch(ctx, EMPTY_COMMANDS, uFlags);
        } catch (err) {
          console.warn("[fex-gpu-imports] executeBatch failed:", err?.message || String(err));
          return -EINVAL;
        }
      }
      return 0;
    }

    const commands = [];
    // postMessage clones a typed array's entire backing store. Keep the reusable
    // slab local to synchronous backends and snapshot just the requested range
    // when a captured batch crosses the Worker boundary.
    const sliceStagingFn = ctx.sliceStagingFn ??= capture
      ? (off, len) => {
          checkStagingRange(ctx.stagingView, off, len);
          return ctx.stagingView.slice(off, off + len);
        }
      : (off, len) => copyStagingRange(stagingSlab, ctx.stagingView, off, len, ctx.isSharedBuffer);
    stagingSlab.cursor = 0;
    try {
      if (wOff >= readOffset) {
        decodeRingRange(ringView, ringU32, ctx.dataOffset, readOffset, wOff, stagingView, stagingSlab, commands, sliceStagingFn);
      } else {
        decodeRingRange(ringView, ringU32, ctx.dataOffset, readOffset, ctx.dataBytes, stagingView, stagingSlab, commands, sliceStagingFn);
        decodeRingRange(ringView, ringU32, ctx.dataOffset, 0, wOff, stagingView, stagingSlab, commands, sliceStagingFn);
      }
    } catch (err) {
      stagingSlab.cursor = 0;
      console.warn("[fex-gpu-imports] decodeRingRange failed:", err?.message || String(err));
      return -EINVAL;
    }

    advanceRingHeader(ringView, ringU32, wOff, true);

    if (commands.length > 0 || uFlags !== WasmGpuSubmitFlags.NONE) {
      try {
        activeBackend.executeBatch(ctx, commands, uFlags);
      } catch (err) {
        console.warn("[fex-gpu-imports] executeBatch failed:", err?.message || String(err));
        return -EINVAL;
      }
    }
    return 0;
  }

  function executeDecodedBatch(ctxHandle, commands, flags) {
    if (retired) return -EBADF;
    const id = ctxHandle | 0;
    const ctx = getContextFast(id);
    if (!ctx) return -EBADF;
    const uFlags = flags >>> 0;
    if ((commands && commands.length > 0) || uFlags !== WasmGpuSubmitFlags.NONE) {
      try {
        activeBackend.executeBatch(ctx, commands ?? EMPTY_COMMANDS, uFlags);
      } catch (err) {
        console.warn("[fex-gpu-imports] executeBatch failed:", err?.message || String(err));
        return -EINVAL;
      }
    }
    return 0;
  }

  function buffer_readback(ctxHandle, bufferId, offset, dstPtr, sizeBytes) {
    if (retired) return -EBADF;
    const id = ctxHandle | 0;
    const ctx = getContextFast(id);
    if (!ctx) return -EBADF;

    if (typeof activeBackend.readBuffer !== "function") {
      return -ENOSYS;
    }

    if (
      !Number.isSafeInteger(bufferId) ||
      bufferId <= 0 ||
      bufferId > 0xffffffff ||
      typeof offset !== "bigint" ||
      offset < 0n ||
      typeof dstPtr !== "bigint" ||
      dstPtr < 0n ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0 ||
      sizeBytes > 0xffffffff
    ) {
      return -EINVAL;
    }

    const offNum = Number(offset);
    const dstAddr = Number(dstPtr);
    const size = sizeBytes >>> 0;
    if (
      !Number.isSafeInteger(offNum) ||
      !Number.isSafeInteger(dstAddr) ||
      !Number.isSafeInteger(offNum + size) ||
      !Number.isSafeInteger(dstAddr + size)
    ) {
      return -EINVAL;
    }
    if (size === 0) {
      return 0;
    }

    const ctxMemory = ctx.memory ?? memory;
    if (!ctxMemory) return -EINVAL;
    const buffer = refreshSharedMemory(ctxMemory, dstAddr + size);
    if (!buffer || dstAddr > buffer.byteLength || size > buffer.byteLength - dstAddr) {
      return -EINVAL;
    }

    let readBytes;
    try {
      readBytes = activeBackend.readBuffer(bufferId >>> 0, offNum, size, ctx);
    } catch (err) {
      console.warn("[fex-gpu-imports] readBuffer failed:", err?.message || String(err));
      return -EINVAL;
    }
    if (!readBytes || typeof readBytes.then === "function") {
      return -ENOSYS;
    }
    const view =
      readBytes instanceof Uint8Array
        ? readBytes
        : ArrayBuffer.isView(readBytes)
          ? new Uint8Array(readBytes.buffer, readBytes.byteOffset, readBytes.byteLength)
          : readBytes instanceof ArrayBuffer
            ? new Uint8Array(readBytes)
            : null;
    if (!view) {
      return -ENOSYS;
    }
    const copyLen = Math.min(view.byteLength, size);
    if (copyLen > 0) {
      const src = copyLen === view.byteLength ? view : view.subarray(0, copyLen);
      if (ctx.cachedBuffer === buffer && ctx.memoryU8) {
        ctx.memoryU8.set(src, dstAddr);
      } else {
        new Uint8Array(buffer, dstAddr, copyLen).set(src);
      }
    }
    return 0;
  }

  function retire() {
    if (retired) return;
    retired = true;
    for (const ctx of contexts.values()) {
      try {
        activeBackend.destroyContext(ctx);
      } catch {
        // Ignore teardown errors during retire().
      } finally {
        ctx.cachedBuffer = null;
        ctx.ringView = null;
        ctx.ringU32 = null;
        ctx.stagingView = null;
        ctx.memory = null;
        ctx.sliceStagingFn = null;
      }
    }
    try {
      activeBackend.destroy?.();
    } catch {
      // Ignore backend destroy errors during retire().
    }
    contexts.clear();
    lastCtxId = -1;
    lastCtx = null;
    stagingSlab.buffer = EMPTY_U8;
    stagingSlab.empty = EMPTY_U8;
    stagingSlab.dv = null;
    stagingSlab.stagingDv = null;
    stagingSlab.stagingDvBuffer = null;
    stagingSlab.cursor = 0;
  }

  const gpuOps = {
    context_create,
    context_destroy,
    submit,
    buffer_readback,
  };

  return {
    imports: {
      wasm_gpu: gpuOps,
    },
    backend: activeBackend,
    backendInfo,
    executeDecodedBatch,
    retire,
    close: retire,
  };
}
