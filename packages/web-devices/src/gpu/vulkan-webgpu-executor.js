// SPDX-License-Identifier: MIT

import { lowerPushConstantsWgsl, remapPushConstantGroupWgsl } from "./naga-spirv-bridge.js";
import { clearRgbaBuffer, drawTrianglesToRgbaBuffer } from "./software-rasterizer.js";
import { translateSpirvToWgsl } from "./spirv-to-wgsl.js";

const MAX_BIND_GROUP_CACHE = 4096;
const MAX_RENDER_PIPELINE_CACHE = 1024;
const MAX_SHADER_CACHE = 1024;
const NON_PUSH_GROUP_STRIP_RE = /\/\*\s*wasm_push_const\s*\*\/\s*@group\(\s*\d+\s*\)\s*@binding\(\s*0\s*\)/g;
const AT_GROUP_RE = /@group\s*\(/;
const MAX_REMAPPED_SHADER_CACHE = 512;
const MAX_SAMPLER_CACHE = 1024;
const MAX_LAYOUT_CACHE = 1024;
const MAX_PIPELINE_VARIANTS = 256;
const mapSamplerAddressMode = (m) =>
  m === 0 ? "repeat" : m === 1 ? "mirror-repeat" : "clamp-to-edge";
const UINT_SINT_RE = /(?:uint|sint)$/;
const stripSrgbSuffix = (fmt) => (fmt.endsWith("-srgb") ? fmt.slice(0, -5) : fmt);

function cacheSetBounded(map, key, value, maxSize) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

const VK_COMPARE_OPS = Object.freeze([
  "never",
  "less",
  "equal",
  "less-equal",
  "greater",
  "not-equal",
  "greater-equal",
  "always",
]);

const VK_STENCIL_OPS = Object.freeze([
  "keep",
  "zero",
  "replace",
  "increment-clamp",
  "decrement-clamp",
  "invert",
  "increment-wrap",
  "decrement-wrap",
]);
const VK_TOPOLOGIES = Object.freeze([
  "point-list",
  "line-list",
  "line-strip",
  "triangle-list",
  "triangle-strip",
]);
const VK_BLEND_FACTORS = Object.freeze([
  "zero",
  "one",
  "src",
  "one-minus-src",
  "dst",
  "one-minus-dst",
  "src-alpha",
  "one-minus-src-alpha",
  "dst-alpha",
  "one-minus-dst-alpha",
  "constant",
  "one-minus-constant",
  "constant",
  "one-minus-constant",
  "src-alpha-saturated",
  "one",
  "zero",
  "src-alpha",
  "one-minus-src-alpha",
]);
const VK_BLEND_OPS = Object.freeze([
  "add",
  "subtract",
  "reverse-subtract",
  "min",
  "max",
]);
const DEFAULT_ALPHA_BLEND = Object.freeze({
  color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
});

export const WasmGpuVulkanOpcode = Object.freeze({
  VK_CREATE_INSTANCE: 0x100,
  VK_CREATE_DEVICE: 0x101,
  VK_CREATE_SWAPCHAIN: 0x102,
  VK_CREATE_SHADER_MODULE: 0x103,
  VK_CREATE_BUFFER: 0x104,
  VK_UPLOAD_STAGING: 0x105,
  VK_CREATE_IMAGE: 0x106,
  VK_CREATE_IMAGE_VIEW: 0x107,
  VK_CREATE_DESCRIPTOR_SET_LAYOUT: 0x108,
  VK_CREATE_PIPELINE_LAYOUT: 0x109,
  VK_CREATE_BIND_GROUP: 0x10a,
  VK_CREATE_GRAPHICS_PIPELINE: 0x10b,
  VK_CREATE_COMPUTE_PIPELINE: 0x10c,
  VK_CMD_BEGIN_RENDER_PASS: 0x10d,
  VK_CMD_BIND_PIPELINE: 0x10e,
  VK_CMD_BIND_BIND_GROUP: 0x10f,
  VK_CMD_BIND_VERTEX_BUFFERS: 0x110,
  VK_CMD_DRAW: 0x111,
  VK_CMD_DISPATCH: 0x112,
  VK_CMD_END_RENDER_PASS: 0x113,
  VK_QUEUE_SUBMIT: 0x114,
  VK_QUEUE_PRESENT: 0x115,
  VK_DESTROY_INSTANCE: 0x116,
  VK_DESTROY_DEVICE: 0x117,
  VK_DESTROY_SHADER_MODULE: 0x118,
  VK_CMD_BIND_INDEX_BUFFER: 0x119,
  VK_CMD_DRAW_INDEXED: 0x11a,
  VK_CREATE_SAMPLER: 0x11b,
  VK_CMD_COPY_BUFFER_TO_IMAGE: 0x11c,
  VK_CMD_SET_VIEWPORT: 0x11d,
  VK_CMD_SET_SCISSOR: 0x11e,
  VK_UPLOAD_IMAGE_STAGING: 0x11f,
  VK_CMD_PUSH_CONSTANTS: 0x120,
  VK_CMD_COPY_BUFFER: 0x121,
  VK_CMD_COPY_IMAGE: 0x122,
  VK_CMD_SET_VERTEX_LAYOUT: 0x123,
  VK_CMD_BLIT_IMAGE: 0x124,
  VK_CMD_BEGIN_RENDER_PASS_MRT: 0x125,
  VK_CMD_DRAW_INDIRECT: 0x126,
  VK_CMD_DRAW_INDEXED_INDIRECT: 0x127,
  VK_CMD_DISPATCH_INDIRECT: 0x128,
  VK_CMD_SET_BLEND_CONSTANTS: 0x129,
  VK_CMD_SET_STENCIL_REFERENCE: 0x12a,
  VK_CREATE_IMAGE_EXT: 0x12b,
  VK_CREATE_IMAGE_VIEW_EXT: 0x12c,
  VK_CMD_SET_EXTENDED_DYNAMIC_STATE: 0x12d,
  VK_CMD_COPY_IMAGE_TO_BUFFER: 0x12e,
  VK_CMD_CLEAR_COLOR_IMAGE: 0x12f,
  VK_CMD_CLEAR_DEPTH_STENCIL_IMAGE: 0x130,
  VK_CMD_CLEAR_ATTACHMENTS: 0x131,
  VK_CMD_RESOLVE_IMAGE: 0x132,
  VK_CMD_SET_DEPTH_BIAS: 0x133,
  VK_CMD_QUERY_OP: 0x134,
  VK_CMD_SET_SPEC_CONSTANTS: 0x135,
  VK_CMD_BEGIN_RENDERING: 0x136,
  VK_CMD_END_RENDERING: 0x137,
  VK_CMD_SET_VIEWPORT_WITH_COUNT: 0x138,
  VK_CMD_SET_SCISSOR_WITH_COUNT: 0x139,
  VK_CMD_PIPELINE_BARRIER2: 0x13a,
  VK_CMD_UPDATE_BUFFER: 0x13b,
  VK_CMD_FILL_BUFFER: 0x13c,
  VK_CMD_SET_DEPTH_BOUNDS: 0x13d,
  VK_CMD_SET_PRIMITIVE_TOPOLOGY: 0x13e,
  VK_CMD_SET_CULL_MODE: 0x13f,
  VK_CMD_SET_FRONT_FACE: 0x140,
  VK_CMD_RESET_QUERY_POOL: 0x141,
  VK_CMD_BEGIN_QUERY: 0x142,
  VK_CMD_END_QUERY: 0x143,
  VK_CMD_WRITE_TIMESTAMP: 0x144,
  VK_CMD_COPY_QUERY_POOL_RESULTS: 0x145,
  VK_CMD_NEXT_SUBPASS: 0x146,
  VK_DESTROY_BUFFER: 0x147,
  VK_DESTROY_IMAGE: 0x148,
  VK_DESTROY_IMAGE_VIEW: 0x149,
});

// Vulkan VkFormat -> WebGPU GPUTextureFormat mappings (standard Vulkan/WebGPU tables,
// cross-checked against MIT pithings/unkernel js/core/vk-formats.ts & MIT/Apache-2.0
// tidemarksh/tidemark; see THIRD_PARTY_NOTICES.md).
const VK_FORMAT_TO_WEBGPU = Object.freeze({
  9: "r8unorm",
  10: "r8snorm",
  13: "r8uint",
  14: "r8sint",
  16: "rg8unorm",
  17: "rg8snorm",
  20: "rg8uint",
  21: "rg8sint",
  37: "rgba8unorm",
  38: "rgba8snorm",
  41: "rgba8uint",
  42: "rgba8sint",
  43: "rgba8unorm-srgb",
  44: "bgra8unorm",
  50: "bgra8unorm-srgb",
  64: "rgb10a2unorm",
  68: "rgb10a2uint",
  74: "r16uint",
  75: "r16sint",
  76: "r16float",
  81: "rg16uint",
  82: "rg16sint",
  83: "rg16float",
  95: "rgba16uint",
  96: "rgba16sint",
  97: "rgba16float",
  98: "r32uint",
  99: "r32sint",
  100: "r32float",
  101: "rg32uint",
  102: "rg32sint",
  103: "rg32float",
  107: "rgba32uint",
  108: "rgba32sint",
  109: "rgba32float",
  122: "rg11b10ufloat",
  123: "rgb9e5ufloat",
  124: "depth16unorm",
  125: "depth24plus",
  126: "depth32float",
  127: "stencil8",
  129: "depth24plus-stencil8",
  130: "depth32float-stencil8",
});

const WEBGPU_UNCOMPRESSED_TEXEL_BYTES = Object.freeze({
  r8unorm: 1,
  r8snorm: 1,
  r8uint: 1,
  r8sint: 1,
  stencil8: 1,
  rg8unorm: 2,
  rg8snorm: 2,
  rg8uint: 2,
  rg8sint: 2,
  r16uint: 2,
  r16sint: 2,
  r16float: 2,
  depth16unorm: 2,
  rgba8unorm: 4,
  rgba8snorm: 4,
  "rgba8unorm-srgb": 4,
  rgba8uint: 4,
  rgba8sint: 4,
  bgra8unorm: 4,
  "bgra8unorm-srgb": 4,
  rgb10a2unorm: 4,
  rgb10a2uint: 4,
  rg16uint: 4,
  rg16sint: 4,
  rg16float: 4,
  r32uint: 4,
  r32sint: 4,
  r32float: 4,
  rg11b10ufloat: 4,
  rgb9e5ufloat: 4,
  depth24plus: 4,
  "depth24plus-stencil8": 4,
  depth32float: 4,
  rgba16uint: 8,
  rgba16sint: 8,
  rgba16float: 8,
  rg32uint: 8,
  rg32sint: 8,
  rg32float: 8,
  "depth32float-stencil8": 8,
  rgba32uint: 16,
  rgba32sint: 16,
  rgba32float: 16,
});

function webGpuTexelBytes(texFormat) {
  return WEBGPU_UNCOMPRESSED_TEXEL_BYTES[texFormat] || 4;
}

const VK_BC_FORMAT_TO_WEBGPU = Object.freeze({
  131: "bc1-rgba-unorm",
  132: "bc1-rgba-unorm-srgb",
  133: "bc1-rgba-unorm",
  134: "bc1-rgba-unorm-srgb",
  135: "bc2-rgba-unorm",
  136: "bc2-rgba-unorm-srgb",
  137: "bc3-rgba-unorm",
  138: "bc3-rgba-unorm-srgb",
  139: "bc4-r-unorm",
  140: "bc4-r-snorm",
  141: "bc5-rg-unorm",
  142: "bc5-rg-snorm",
  143: "bc6h-rgb-ufloat",
  144: "bc6h-rgb-float",
  145: "bc7-rgba-unorm",
  146: "bc7-rgba-unorm-srgb",
});

export const VK_VERTEX_FORMAT_TO_WEBGPU = {
  16: "unorm8x2",
  17: "snorm8x2",
  20: "uint8x2",
  21: "sint8x2",
  37: "unorm8x4",
  38: "snorm8x4",
  41: "uint8x4",
  42: "sint8x4",
  43: "unorm8x4",
  44: "unorm8x4-bgra",
  50: "unorm8x4-bgra",
  58: "unorm10-10-10-2",
  64: "unorm10-10-10-2",
  77: "unorm16x2",
  78: "snorm16x2",
  81: "uint16x2",
  82: "sint16x2",
  83: "float16x2",
  91: "unorm16x4",
  92: "snorm16x4",
  95: "uint16x4",
  96: "sint16x4",
  97: "float16x4",
  98: "uint32",
  99: "sint32",
  100: "float32",
  101: "uint32x2",
  102: "sint32x2",
  103: "float32x2",
  104: "uint32x3",
  105: "sint32x3",
  106: "float32x3",
  107: "uint32x4",
  108: "sint32x4",
  109: "float32x4",
};

export function vkVertexFormatToWebGpu(vkFormat) {
  return VK_VERTEX_FORMAT_TO_WEBGPU[vkFormat] || "float32x4";
}

const WEBGPU_STORAGE_TEXTURE_FORMATS = new Set([
  "rgba8unorm",
  "rgba8snorm",
  "rgba8uint",
  "rgba8sint",
  "rgba16uint",
  "rgba16sint",
  "rgba16float",
  "r32uint",
  "r32sint",
  "r32float",
  "rg32uint",
  "rg32sint",
  "rg32float",
  "rgba32uint",
  "rgba32sint",
  "rgba32float",
]);

export function isWebGpuStorageTextureFormat(texFormat, device = null) {
  if (WEBGPU_STORAGE_TEXTURE_FORMATS.has(texFormat)) {
    return true;
  }
  if (texFormat === "bgra8unorm") {
    return Boolean(device?.features?.has?.("bgra8unorm-storage"));
  }
  return false;
}

const VK_EMULATED_PACKED_TEXEL_BYTES = Object.freeze({
  2: 2,
  3: 2,
  4: 2,
  5: 2,
  6: 2,
  7: 2,
  8: 2,
  1000340000: 2,
  1000340001: 2,
  1000470000: 2,
  1000470001: 1,
});

export function isEmulatedPackedVkFormat(vkFormat) {
  return Boolean(VK_EMULATED_PACKED_TEXEL_BYTES[vkFormat]);
}

const PACK16_LUT_CACHE = new Map();

function getPack16Lut(vkFormat) {
  let lut = PACK16_LUT_CACHE.get(vkFormat);
  if (lut) return lut;
  lut = new Uint32Array(65536);
  const expand4 = (v) => (v << 4) | v;
  const expand5 = (v) => (v << 3) | (v >>> 2);
  const expand6 = (v) => (v << 2) | (v >>> 4);
  for (let p = 0; p < 65536; p++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 255;
    switch (vkFormat) {
      case 2: // R4G4B4A4_UNORM_PACK16
        r = expand4((p >>> 12) & 0xf);
        g = expand4((p >>> 8) & 0xf);
        b = expand4((p >>> 4) & 0xf);
        a = expand4(p & 0xf);
        break;
      case 3: // B4G4R4A4_UNORM_PACK16
        b = expand4((p >>> 12) & 0xf);
        g = expand4((p >>> 8) & 0xf);
        r = expand4((p >>> 4) & 0xf);
        a = expand4(p & 0xf);
        break;
      case 1000340000: // A4R4G4B4_UNORM_PACK16
        a = expand4((p >>> 12) & 0xf);
        r = expand4((p >>> 8) & 0xf);
        g = expand4((p >>> 4) & 0xf);
        b = expand4(p & 0xf);
        break;
      case 1000340001: // A4B4G4R4_UNORM_PACK16
        a = expand4((p >>> 12) & 0xf);
        b = expand4((p >>> 8) & 0xf);
        g = expand4((p >>> 4) & 0xf);
        r = expand4(p & 0xf);
        break;
      case 4: // R5G6B5_UNORM_PACK16
        r = expand5((p >>> 11) & 0x1f);
        g = expand6((p >>> 5) & 0x3f);
        b = expand5(p & 0x1f);
        break;
      case 5: // B5G6R5_UNORM_PACK16
        b = expand5((p >>> 11) & 0x1f);
        g = expand6((p >>> 5) & 0x3f);
        r = expand5(p & 0x1f);
        break;
      case 6: // R5G5B5A1_UNORM_PACK16
        r = expand5((p >>> 11) & 0x1f);
        g = expand5((p >>> 6) & 0x1f);
        b = expand5((p >>> 1) & 0x1f);
        a = (p & 1) !== 0 ? 255 : 0;
        break;
      case 7: // B5G5R5A1_UNORM_PACK16
        b = expand5((p >>> 11) & 0x1f);
        g = expand5((p >>> 6) & 0x1f);
        r = expand5((p >>> 1) & 0x1f);
        a = (p & 1) !== 0 ? 255 : 0;
        break;
      case 8: // A1R5G5B5_UNORM_PACK16
        a = (p & 0x8000) !== 0 ? 255 : 0;
        r = expand5((p >>> 10) & 0x1f);
        g = expand5((p >>> 5) & 0x1f);
        b = expand5(p & 0x1f);
        break;
      case 1000470000: // A1B5G5R5_UNORM_PACK16_KHR
        a = (p & 0x8000) !== 0 ? 255 : 0;
        b = expand5((p >>> 10) & 0x1f);
        g = expand5((p >>> 5) & 0x1f);
        r = expand5(p & 0x1f);
        break;
      default:
        break;
    }
    lut[p] = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
  }
  PACK16_LUT_CACHE.set(vkFormat, lut);
  return lut;
}

export function unpackEmulatedVkFormatToRgba8(
  vkFormat,
  src,
  srcOffset,
  srcBpr,
  width,
  height,
  dst,
  dstOffset = 0,
) {
  const srcLen = src.byteLength;
  if (vkFormat === 1000470001) {
    for (let y = 0; y < height; y++) {
      const rowSrc = srcOffset + y * srcBpr;
      let rowDst = dstOffset + y * width * 4;
      for (let x = 0; x < width; x++) {
        const s = rowSrc + x;
        dst[rowDst] = 0;
        dst[rowDst + 1] = 0;
        dst[rowDst + 2] = 0;
        dst[rowDst + 3] = s >= 0 && s < srcLen ? src[s] : 0;
        rowDst += 4;
      }
    }
    return;
  }
  const lut = getPack16Lut(vkFormat);
  const totalPixels = height * width;
  const alignedDst =
    ((dst.byteOffset + dstOffset) & 3) === 0 &&
    dst.byteLength - dstOffset >= totalPixels * 4;
  if (alignedDst) {
    const dstU32 = new Uint32Array(dst.buffer, dst.byteOffset + dstOffset, totalPixels);
    let dstIdx = 0;
    for (let y = 0; y < height; y++) {
      const rowSrc = srcOffset + y * srcBpr;
      if (rowSrc >= 0 && rowSrc + width * 2 <= srcLen) {
        let s = rowSrc;
        for (let x = 0; x < width; x++) {
          dstU32[dstIdx++] = lut[src[s] | (src[s + 1] << 8)];
          s += 2;
        }
      } else {
        for (let x = 0; x < width; x++) {
          const s = rowSrc + x * 2;
          const p = s >= 0 && s + 1 < srcLen ? (src[s] | (src[s + 1] << 8)) : 0;
          dstU32[dstIdx++] = lut[p];
        }
      }
    }
    return;
  }
  for (let y = 0; y < height; y++) {
    const rowSrc = srcOffset + y * srcBpr;
    let rowDst = dstOffset + y * width * 4;
    for (let x = 0; x < width; x++) {
      const s = rowSrc + x * 2;
      const p = s >= 0 && s + 1 < srcLen ? (src[s] | (src[s + 1] << 8)) : 0;
      const packed = lut[p];
      dst[rowDst] = packed & 0xff;
      dst[rowDst + 1] = (packed >>> 8) & 0xff;
      dst[rowDst + 2] = (packed >>> 16) & 0xff;
      dst[rowDst + 3] = (packed >>> 24) & 0xff;
      rowDst += 4;
    }
  }
}

export function vkFormatToWebGpu(vkFormat, device = null) {
  if (VK_FORMAT_TO_WEBGPU[vkFormat]) {
    return VK_FORMAT_TO_WEBGPU[vkFormat];
  }
  if (VK_EMULATED_PACKED_TEXEL_BYTES[vkFormat]) {
    return "rgba8unorm";
  }
  const bc = VK_BC_FORMAT_TO_WEBGPU[vkFormat];
  if (bc) {
    return device?.features?.has?.("texture-compression-bc") ? bc : "rgba8unorm";
  }
  return null;
}

export const SPIRV_MAGIC = 0x07230203;
const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

export function hashSpirvWords(bytes) {
  let h = FNV_OFFSET_64;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]);
    h = (h * FNV_PRIME_64) & MASK_64;
  }
  return h.toString(16).padStart(16, "0");
}

/**
 * Inspect a SPIR-V binary header and extract basic metadata (magic, version,
 * bound, capabilities, and execution model).
 */
export function inspectSpirvHeader(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 20 || (bytes.byteLength & 3) !== 0) {
    return { valid: false, reason: "invalid length" };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== SPIRV_MAGIC) {
    return { valid: false, reason: "bad magic" };
  }
  const version = view.getUint32(4, true);
  const generator = view.getUint32(8, true);
  const bound = view.getUint32(12, true);
  const capabilities = [];
  let executionModel = null;
  let offset = 20;
  while (offset + 4 <= bytes.byteLength) {
    const word = view.getUint32(offset, true);
    const wordCount = word >>> 16;
    const opcode = word & 0xffff;
    if (wordCount === 0 || offset + wordCount * 4 > bytes.byteLength) break;
    if (opcode === 17 && wordCount >= 2) {
      capabilities.push(view.getUint32(offset + 4, true));
    } else if (opcode === 15 && wordCount >= 2) {
      executionModel = view.getUint32(offset + 4, true);
      break;
    }
    offset += wordCount * 4;
  }
  return {
    valid: true,
    versionMajor: (version >>> 16) & 0xff,
    versionMinor: (version >>> 8) & 0xff,
    generator,
    bound,
    capabilities,
    executionModel,
  };
}

/**
 * Modular SPIR-V -> WGSL translator/cache hook. Plugs in `nagaCompile` when
 * available, supports precompiled WGSL fast-path or `// WGSL` inline source,
 * and falls back to deterministic bringup WGSL shaders for valid SPIR-V.
 */
export function compileSpirvToWgsl(
  bytes,
  { stageHint = 0, cache = new Map(), precompiledWgsl = new Map(), persistentCache, nagaCompile } = {},
) {
  const hash = hashSpirvWords(bytes);
  const cached = cache.get(hash);
  if (cached) {
    const lowered = lowerPushConstantsWgsl(cached);
    return {
      hash,
      wgsl: lowered.wgsl,
      pushConstantGroup: lowered.pushConstantGroup,
      cached: true,
    };
  }

  const precompiled = precompiledWgsl.get(hash);
  if (typeof precompiled === "string") {
    const lowered = lowerPushConstantsWgsl(precompiled);
    cache.set(hash, lowered.wgsl);
    return {
      hash,
      wgsl: lowered.wgsl,
      pushConstantGroup: lowered.pushConstantGroup,
      cached: false,
    };
  }

  // Fast-path: allow direct "// WGSL" UTF-8 text modules during bringup.
  if (
    bytes.byteLength >= 7 &&
    bytes[0] === 0x2f &&
    bytes[1] === 0x2f &&
    bytes[2] === 0x20 &&
    bytes[3] === 0x57
  ) {
    const lowered = lowerPushConstantsWgsl(new TextDecoder().decode(bytes));
    cache.set(hash, lowered.wgsl);
    return {
      hash,
      wgsl: lowered.wgsl,
      pushConstantGroup: lowered.pushConstantGroup,
      cached: false,
    };
  }

  const info = inspectSpirvHeader(bytes);
  if (!info.valid) {
    throw new RangeError(`invalid SPIR-V module: ${info.reason}`);
  }

  let wgsl;
  if (typeof nagaCompile === "function") {
    wgsl = nagaCompile(bytes, info);
  } else if (bytes.byteLength > 48) {
    wgsl = translateSpirvToWgsl(bytes, info);
  } else if (stageHint === 5 || info.executionModel === 5) {
    // Compute bringup passthrough
    wgsl = `@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {}`;
  } else if (stageHint === 4 || info.executionModel === 4) {
    // Fragment bringup passthrough
    wgsl = `@fragment fn main() -> @location(0) vec4<f32> { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }`;
  } else {
    // Vertex bringup passthrough
    wgsl = `@vertex fn main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }`;
  }

  const lowered = lowerPushConstantsWgsl(wgsl);
  wgsl = lowered.wgsl;
  cache.set(hash, wgsl);
  if (persistentCache && typeof persistentCache.set === "function") {
    Promise.resolve(persistentCache.set(hash, wgsl)).catch(() => {});
  }
  return {
    hash,
    wgsl,
    pushConstantGroup: lowered.pushConstantGroup,
    cached: false,
    info,
  };
}

export function isVulkanOpcode(type) {
  return type >= 0x100 && type <= WasmGpuVulkanOpcode.VK_DESTROY_IMAGE_VIEW;
}

export function decodeVulkanCommand(view, offset, type, flags, sizeBytes, stagingView, copyStaging) {
  const sliceStaging =
    typeof copyStaging === "function"
      ? copyStaging
      : (off, len) => stagingView.slice(off, off + len);
  switch (type) {
    case WasmGpuVulkanOpcode.VK_CREATE_INSTANCE:
      return { type, flags, instanceId: view.getUint32(offset + 8, true) };
    case WasmGpuVulkanOpcode.VK_CREATE_DEVICE:
      return {
        type,
        flags,
        deviceId: view.getUint32(offset + 8, true),
        instanceId: view.getUint32(offset + 12, true),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_SWAPCHAIN:
      return {
        type,
        flags,
        swapchainId: view.getUint32(offset + 8, true),
        dispHandle: view.getInt32(offset + 12, true),
        width: view.getUint32(offset + 16, true),
        height: view.getUint32(offset + 20, true),
        format: view.getUint32(offset + 24, true),
        ...(sizeBytes >= 32 ? { minImageCount: view.getUint32(offset + 28, true) } : {}),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_SHADER_MODULE: {
      const stagingOffset = view.getUint32(offset + 16, true);
      const codeBytes = view.getUint32(offset + 20, true);
      if (stagingOffset + codeBytes > stagingView.byteLength) {
        throw new RangeError("VK_CREATE_SHADER_MODULE staging out of bounds");
      }
      return {
        type,
        flags,
        moduleId: view.getUint32(offset + 8, true),
        stageHint: view.getUint32(offset + 12, true),
        stagingOffset,
        codeBytes,
        code: sliceStaging(stagingOffset, codeBytes),
      };
    }
    case WasmGpuVulkanOpcode.VK_CREATE_BUFFER: {
      const is32 = sizeBytes >= 32;
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        deviceId: view.getUint32(offset + 12, true),
        sizeBytes: is32 ? Number(view.getBigUint64(offset + 16, true)) : view.getUint32(offset + 12, true),
        usage: is32 ? view.getUint32(offset + 24, true) : view.getUint32(offset + 16, true),
      };
    }
    case WasmGpuVulkanOpcode.VK_DESTROY_BUFFER:
      if (sizeBytes < 16) throw new RangeError("truncated VK_DESTROY_BUFFER packet");
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        deviceId: view.getUint32(offset + 12, true),
      };
    case WasmGpuVulkanOpcode.VK_DESTROY_IMAGE:
      if (sizeBytes < 16) throw new RangeError("truncated VK_DESTROY_IMAGE packet");
      return {
        type,
        flags,
        imageId: view.getUint32(offset + 8, true),
        deviceId: view.getUint32(offset + 12, true),
      };
    case WasmGpuVulkanOpcode.VK_DESTROY_IMAGE_VIEW:
      if (sizeBytes < 16) throw new RangeError("truncated VK_DESTROY_IMAGE_VIEW packet");
      return {
        type,
        flags,
        viewId: view.getUint32(offset + 8, true),
        deviceId: view.getUint32(offset + 12, true),
      };
    case WasmGpuVulkanOpcode.VK_UPLOAD_STAGING: {
      const is32 = sizeBytes >= 32;
      const stagingOffset = is32 ? view.getUint32(offset + 12, true) : view.getUint32(offset + 16, true);
      const dstOffset = is32 ? Number(view.getBigUint64(offset + 16, true)) : view.getUint32(offset + 12, true);
      const dataBytes = is32 ? Number(view.getBigUint64(offset + 24, true)) : view.getUint32(offset + 20, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("VK_UPLOAD_STAGING out of bounds");
      }
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        dstOffset,
        stagingOffset,
        dataBytes,
        data: sliceStaging(stagingOffset, dataBytes),
      };
    }
    case WasmGpuVulkanOpcode.VK_CREATE_IMAGE:
      if (sizeBytes >= 32) {
        return {
          type,
          flags,
          imageId: view.getUint32(offset + 8, true),
          deviceId: view.getUint32(offset + 12, true),
          width: view.getUint32(offset + 16, true),
          height: view.getUint32(offset + 20, true),
          format: view.getUint32(offset + 24, true),
          usage: view.getUint32(offset + 28, true),
          mipLevels: (flags & 0xff) || 1,
          samples: ((flags >> 8) & 0xff) || 1,
        };
      }
      return {
        type,
        flags,
        imageId: view.getUint32(offset + 8, true),
        deviceId: 0,
        width: view.getUint32(offset + 12, true),
        height: view.getUint32(offset + 16, true),
        format: view.getUint32(offset + 20, true),
        usage: view.getUint32(offset + 24, true),
        mipLevels: (flags & 0xff) || 1,
        samples: ((flags >> 8) & 0xff) || 1,
      };
    case WasmGpuVulkanOpcode.VK_CREATE_IMAGE_VIEW:
      return {
        type,
        flags,
        viewId: view.getUint32(offset + 8, true),
        imageId: view.getUint32(offset + 12, true),
        format: view.getUint32(offset + 16, true),
        aspectMask: view.getUint32(offset + 20, true),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_DESCRIPTOR_SET_LAYOUT:
      return {
        type,
        flags,
        layoutId: view.getUint32(offset + 8, true),
        bindingCount: view.getUint32(offset + 12, true),
        stagingOffset: view.getUint32(offset + 16, true),
        bytes: view.getUint32(offset + 20, true),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_PIPELINE_LAYOUT:
      return {
        type,
        flags,
        layoutId: view.getUint32(offset + 8, true),
        setLayoutId: view.getUint32(offset + 12, true),
        pushConstBytes: view.getUint32(offset + 16, true),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_BIND_GROUP:
      if (sizeBytes >= 40) {
        return {
          type,
          flags,
          groupId: view.getUint32(offset + 8, true),
          layoutId: view.getUint32(offset + 12, true),
          binding: view.getUint32(offset + 16, true),
          bufferId: view.getUint32(offset + 20, true),
          bufferOffset: Number(view.getBigUint64(offset + 24, true)),
          range: Number(view.getBigUint64(offset + 32, true)),
        };
      }
      return {
        type,
        flags,
        groupId: view.getUint32(offset + 8, true),
        layoutId: view.getUint32(offset + 12, true),
        stagingOffset: view.getUint32(offset + 16, true),
        entriesBytes: view.getUint32(offset + 20, true),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_GRAPHICS_PIPELINE:
      if (sizeBytes >= 40) {
        const cmd = {
          type,
          flags,
          pipelineId: view.getUint32(offset + 8, true),
          layoutId: view.getUint32(offset + 12, true),
          vsModuleId: view.getUint32(offset + 16, true),
          fsModuleId: view.getUint32(offset + 20, true),
          vertexStride: view.getUint32(offset + 24, true),
          attribMask: view.getUint32(offset + 28, true),
          depthEnable: view.getUint32(offset + 32, true),
          cullMode: view.getUint32(offset + 36, true),
        };
        if (sizeBytes >= 64) {
          const blendState = view.getUint32(offset + 40, true);
          if ((blendState & (1 << 30)) !== 0) {
            cmd.blendEnable = (blendState >>> 31) & 1;
            cmd.srcColorBlendFactor = blendState & 0x1f;
            cmd.dstColorBlendFactor = (blendState >>> 5) & 0x1f;
            cmd.colorBlendOp = (blendState >>> 10) & 0x7;
            cmd.srcAlphaBlendFactor = (blendState >>> 13) & 0x1f;
            cmd.dstAlphaBlendFactor = (blendState >>> 18) & 0x1f;
            cmd.alphaBlendOp = (blendState >>> 23) & 0x7;
            cmd.colorWriteMask = (blendState >>> 26) & 0xf;
          }
          const dsState = view.getUint32(offset + 44, true);
          if ((dsState & (1 << 5)) !== 0) {
            cmd.depthWriteEnable = dsState & 1;
            cmd.depthCompareOp = (dsState >>> 1) & 0x7;
            cmd.stencilTestEnable = (dsState >>> 4) & 1;
            cmd.stencilReadMask = (dsState >>> 8) & 0xff;
            cmd.stencilWriteMask = (dsState >>> 16) & 0xff;
            const unpackStencilFace = (w) => ({
              failOp: w & 0xf,
              passOp: (w >>> 4) & 0xf,
              depthFailOp: (w >>> 8) & 0xf,
              compareOp: (w >>> 12) & 0xf,
            });
            cmd.stencilFront = unpackStencilFace(view.getUint32(offset + 48, true));
            cmd.stencilBack = unpackStencilFace(view.getUint32(offset + 52, true));
          }
          const rms = view.getUint32(offset + 56, true);
          if ((rms & (1 << 17)) !== 0) {
            cmd.topology = rms & 0xff;
          }
          const sc = (rms >>> 8) & 0xff;
          if (sc > 1) {
            cmd.sampleCount = sc;
          }
          if ((rms & (1 << 16)) !== 0) {
            cmd.alphaToCoverageEnable = true;
          }
        }
        return cmd;
      }
      return {
        type,
        flags,
        pipelineId: view.getUint32(offset + 8, true),
        layoutId: view.getUint32(offset + 12, true),
        vsModuleId: view.getUint32(offset + 16, true),
        fsModuleId: view.getUint32(offset + 20, true),
        colorFormat: sizeBytes >= 28 ? view.getUint32(offset + 24, true) : 0,
        topology: sizeBytes >= 32 ? view.getUint32(offset + 28, true) : 0,
        vertexStride: 0,
        attribMask: 0,
        depthEnable: 0,
        cullMode: 0,
      };
    case WasmGpuVulkanOpcode.VK_CREATE_COMPUTE_PIPELINE:
      return {
        type,
        flags,
        pipelineId: view.getUint32(offset + 8, true),
        layoutId: view.getUint32(offset + 12, true),
        csModuleId: view.getUint32(offset + 16, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS:
      if (sizeBytes >= 40) {
        return {
          type,
          flags,
          swapchainId: 0,
          renderPassId: view.getUint32(offset + 8, true),
          framebufferId: view.getUint32(offset + 12, true),
          width: view.getUint32(offset + 16, true),
          height: view.getUint32(offset + 20, true),
          loadOp: 1,
          r: view.getFloat32(offset + 24, true),
          g: view.getFloat32(offset + 28, true),
          b: view.getFloat32(offset + 32, true),
          a: view.getFloat32(offset + 36, true),
        };
      }
      return {
        type,
        flags,
        swapchainId: view.getUint32(offset + 8, true),
        loadOp: view.getUint32(offset + 12, true),
        r: view.getFloat32(offset + 16, true),
        g: view.getFloat32(offset + 20, true),
        b: view.getFloat32(offset + 24, true),
        a: view.getFloat32(offset + 28, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_BIND_PIPELINE:
      return {
        type,
        flags,
        bindPoint: view.getUint32(offset + 8, true),
        pipelineId: view.getUint32(offset + 12, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_BIND_BIND_GROUP:
      return {
        type,
        flags,
        bindPoint: view.getUint32(offset + 8, true),
        setIndex: view.getUint32(offset + 12, true),
        groupId: view.getUint32(offset + 16, true),
        dynamicOffset: (flags & 2) !== 0 && sizeBytes >= 24 ? view.getUint32(offset + 20, true) : 0,
      };
    case WasmGpuVulkanOpcode.VK_CMD_BIND_VERTEX_BUFFERS:
      if (sizeBytes >= 32) {
        return {
          type,
          flags,
          firstBinding: view.getUint32(offset + 8, true),
          bindingCount: view.getUint32(offset + 12, true),
          bufferId: view.getUint32(offset + 16, true),
          offsetBytes: Number(view.getBigUint64(offset + 24, true)),
        };
      }
      return {
        type,
        flags,
        firstBinding: view.getUint32(offset + 8, true),
        bufferId: view.getUint32(offset + 12, true),
        offsetBytes: view.getUint32(offset + 16, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_DRAW:
      return {
        type,
        flags,
        vertexCount: view.getUint32(offset + 8, true),
        instanceCount: view.getUint32(offset + 12, true),
        firstVertex: view.getUint32(offset + 16, true),
        firstInstance: view.getUint32(offset + 20, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_DISPATCH:
      return {
        type,
        flags,
        groupX: view.getUint32(offset + 8, true),
        groupY: view.getUint32(offset + 12, true),
        groupZ: view.getUint32(offset + 16, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_END_RENDER_PASS:
    case WasmGpuVulkanOpcode.VK_QUEUE_SUBMIT:
      return {
        type,
        flags,
        ...(sizeBytes >= 16
          ? { queueId: view.getUint32(offset + 8, true), cmdCount: view.getUint32(offset + 12, true) }
          : {}),
      };
    case WasmGpuVulkanOpcode.VK_QUEUE_PRESENT:
      return {
        type,
        flags,
        swapchainId: view.getUint32(offset + 8, true),
        imageIndex: view.getUint32(offset + 12, true),
        dispHandle: sizeBytes >= 24 ? view.getInt32(offset + 16, true) : 0,
      };
    case WasmGpuVulkanOpcode.VK_DESTROY_INSTANCE:
      return { type, flags, instanceId: view.getUint32(offset + 8, true) };
    case WasmGpuVulkanOpcode.VK_DESTROY_DEVICE:
      return { type, flags, deviceId: view.getUint32(offset + 8, true) };
    case WasmGpuVulkanOpcode.VK_DESTROY_SHADER_MODULE:
      return {
        type,
        flags,
        moduleId: view.getUint32(offset + 8, true),
        deviceId: view.getUint32(offset + 12, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_BIND_INDEX_BUFFER:
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        indexType: view.getUint32(offset + 12, true),
        offsetBytes: Number(view.getBigUint64(offset + 16, true)),
      };
    case WasmGpuVulkanOpcode.VK_CMD_DRAW_INDEXED:
      return {
        type,
        flags,
        indexCount: view.getUint32(offset + 8, true),
        instanceCount: view.getUint32(offset + 12, true),
        firstIndex: view.getUint32(offset + 16, true),
        vertexOffset: view.getInt32(offset + 20, true),
        firstInstance: view.getUint32(offset + 24, true),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_SAMPLER:
      if (sizeBytes >= 32) {
        return {
          type,
          flags,
          samplerId: view.getUint32(offset + 8, true),
          magFilter: view.getUint32(offset + 12, true),
          minFilter: view.getUint32(offset + 16, true),
          mipmapMode: view.getUint32(offset + 20, true),
          addressModeU: view.getUint32(offset + 24, true),
          addressModeV: view.getUint32(offset + 28, true),
        };
      }
      return {
        type,
        flags,
        samplerId: view.getUint32(offset + 8, true),
        magFilter: sizeBytes >= 16 ? view.getUint32(offset + 12, true) : 1,
        minFilter: sizeBytes >= 16 ? view.getUint32(offset + 12, true) : 1,
        mipmapMode: 0,
        addressModeU: sizeBytes >= 20 ? view.getUint32(offset + 16, true) : 2,
        addressModeV: sizeBytes >= 20 ? view.getUint32(offset + 16, true) : 2,
      };
    case WasmGpuVulkanOpcode.VK_CMD_COPY_BUFFER_TO_IMAGE:
      if (sizeBytes >= 40) {
        return {
          type,
          flags,
          bufferId: view.getUint32(offset + 8, true),
          imageId: view.getUint32(offset + 12, true),
          bufferOffset: view.getUint32(offset + 16, true),
          bytesPerRow: view.getUint32(offset + 20, true),
          width: view.getUint32(offset + 24, true),
          height: view.getUint32(offset + 28, true),
          mipLevel: view.getUint32(offset + 32, true),
          arrayLayer: view.getUint32(offset + 36, true),
          depth: sizeBytes >= 44 ? view.getUint32(offset + 40, true) : 1,
          rowsPerImage: sizeBytes >= 48 ? view.getUint32(offset + 44, true) : 0,
        };
      }
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        imageId: view.getUint32(offset + 12, true),
        bufferOffset: Number(view.getBigUint64(offset + 16, true)),
        bytesPerRow: 0,
        width: view.getUint32(offset + 24, true),
        height: view.getUint32(offset + 28, true),
        mipLevel: 0,
        arrayLayer: 0,
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_VIEWPORT:
      return {
        type,
        flags,
        x: view.getFloat32(offset + 8, true),
        y: view.getFloat32(offset + 12, true),
        width: view.getFloat32(offset + 16, true),
        height: view.getFloat32(offset + 20, true),
        minDepth: sizeBytes >= 28 ? view.getFloat32(offset + 24, true) : 0,
        maxDepth: sizeBytes >= 32 ? view.getFloat32(offset + 28, true) : 1,
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_SCISSOR:
      return {
        type,
        flags,
        x: view.getInt32(offset + 8, true),
        y: view.getInt32(offset + 12, true),
        width: view.getUint32(offset + 16, true),
        height: view.getUint32(offset + 20, true),
      };
    case WasmGpuVulkanOpcode.VK_UPLOAD_IMAGE_STAGING: {
      const stagingOffset = view.getUint32(offset + 12, true);
      const dataBytes = view.getUint32(offset + 16, true);
      const width = view.getUint32(offset + 20, true);
      const height = view.getUint32(offset + 24, true);
      const bytesPerRow = view.getUint32(offset + 28, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("VK_UPLOAD_IMAGE_STAGING out of bounds");
      }
      return {
        type,
        flags,
        imageId: view.getUint32(offset + 8, true),
        stagingOffset,
        width,
        height,
        bytesPerRow,
        dataBytes,
        mipLevel: sizeBytes >= 40 ? view.getUint32(offset + 32, true) : 0,
        arrayLayer: sizeBytes >= 40 ? view.getUint32(offset + 36, true) : 0,
        data: sliceStaging(stagingOffset, dataBytes),
      };
    }
    case WasmGpuVulkanOpcode.VK_CMD_PUSH_CONSTANTS: {
      const is32 = sizeBytes >= 32;
      const layoutId = view.getUint32(offset + 8, true);
      const stageFlags = is32 ? view.getUint32(offset + 12, true) : 0;
      const dstOffset = is32 ? view.getUint32(offset + 16, true) : view.getUint32(offset + 12, true);
      const dataBytes = is32 ? view.getUint32(offset + 20, true) : view.getUint32(offset + 16, true);
      const stagingOffset = is32 ? view.getUint32(offset + 24, true) : view.getUint32(offset + 20, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("VK_CMD_PUSH_CONSTANTS staging out of bounds");
      }
      return {
        type,
        flags,
        layoutId,
        stageFlags,
        dstOffset,
        dataBytes,
        stagingOffset,
        data: sliceStaging(stagingOffset, dataBytes),
      };
    }
    case WasmGpuVulkanOpcode.VK_CMD_COPY_BUFFER:
      return {
        type,
        flags,
        srcBufferId: view.getUint32(offset + 8, true),
        dstBufferId: view.getUint32(offset + 12, true),
        srcOffset: Number(view.getBigUint64(offset + 16, true)),
        dstOffset: Number(view.getBigUint64(offset + 24, true)),
        sizeBytes: Number(view.getBigUint64(offset + 32, true)),
      };
    case WasmGpuVulkanOpcode.VK_CMD_COPY_IMAGE:
      return {
        type,
        flags,
        srcImageId: view.getUint32(offset + 8, true),
        dstImageId: view.getUint32(offset + 12, true),
        width: view.getUint32(offset + 16, true),
        height: view.getUint32(offset + 20, true),
        srcX: view.getUint32(offset + 24, true),
        srcY: view.getUint32(offset + 28, true),
        dstX: view.getUint32(offset + 32, true),
        dstY: view.getUint32(offset + 36, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_VERTEX_LAYOUT: {
      const pipelineId = view.getUint32(offset + 8, true);
      const stagingOffset = view.getUint32(offset + 12, true);
      const bindingCount = view.getUint16(offset + 16, true);
      const attribCount = view.getUint16(offset + 18, true);
      const dataBytes = view.getUint32(offset + 20, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("VK_CMD_SET_VERTEX_LAYOUT staging out of bounds");
      }
      const payload = sliceStaging(stagingOffset, dataBytes);
      const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const bindings = [];
      let p = 0;
      for (let i = 0; i < bindingCount && p + 12 <= pv.byteLength; i++, p += 12) {
        bindings.push({
          binding: pv.getUint32(p + 0, true),
          stride: pv.getUint32(p + 4, true),
          inputRate: pv.getUint32(p + 8, true),
        });
      }
      const attributes = [];
      for (let i = 0; i < attribCount && p + 16 <= pv.byteLength; i++, p += 16) {
        attributes.push({
          location: pv.getUint32(p + 0, true),
          binding: pv.getUint32(p + 4, true),
          vkFormat: pv.getUint32(p + 8, true),
          offset: pv.getUint32(p + 12, true),
        });
      }
      return {
        type,
        flags,
        pipelineId,
        stagingOffset,
        bindingCount,
        attribCount,
        dataBytes,
        bindings,
        attributes,
      };
    }
    case WasmGpuVulkanOpcode.VK_CMD_BLIT_IMAGE:
      return {
        type,
        flags,
        srcImageId: view.getUint32(offset + 8, true),
        dstImageId: view.getUint32(offset + 12, true),
        srcX0: view.getInt32(offset + 16, true),
        srcY0: view.getInt32(offset + 20, true),
        srcX1: view.getInt32(offset + 24, true),
        srcY1: view.getInt32(offset + 28, true),
        dstX0: view.getInt32(offset + 32, true),
        dstY0: view.getInt32(offset + 36, true),
        dstX1: view.getInt32(offset + 40, true),
        dstY1: view.getInt32(offset + 44, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDERING:
    case WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS_MRT: {
      const colorCount = Math.min(4, view.getUint32(offset + 8, true));
      const colorImageIds = [
        view.getUint32(offset + 12, true),
        view.getUint32(offset + 16, true),
        view.getUint32(offset + 20, true),
        view.getUint32(offset + 24, true),
      ].slice(0, colorCount);
      return {
        type,
        flags,
        colorCount,
        colorImageIds,
        depthImageId: view.getUint32(offset + 28, true),
        width: view.getUint32(offset + 32, true),
        height: view.getUint32(offset + 36, true),
        r: view.getFloat32(offset + 40, true),
        g: view.getFloat32(offset + 44, true),
        b: view.getFloat32(offset + 48, true),
        a: view.getFloat32(offset + 52, true),
        depthClear: sizeBytes >= 60 ? view.getFloat32(offset + 56, true) : 1.0,
      };
    }
    case WasmGpuVulkanOpcode.VK_CMD_DRAW_INDIRECT:
    case WasmGpuVulkanOpcode.VK_CMD_DRAW_INDEXED_INDIRECT:
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        offset: Number(view.getBigUint64(offset + 16, true)),
        drawCount: view.getUint32(offset + 24, true),
        stride: view.getUint32(offset + 28, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_DISPATCH_INDIRECT:
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        offset: Number(view.getBigUint64(offset + 16, true)),
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_BLEND_CONSTANTS:
      return {
        type,
        flags,
        r: view.getFloat32(offset + 8, true),
        g: view.getFloat32(offset + 12, true),
        b: view.getFloat32(offset + 16, true),
        a: view.getFloat32(offset + 20, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_STENCIL_REFERENCE:
      return {
        type,
        flags,
        faceMask: view.getUint32(offset + 8, true),
        reference: view.getUint32(offset + 12, true),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_IMAGE_EXT:
      return {
        type,
        flags,
        imageId: view.getUint32(offset + 8, true),
        deviceId: view.getUint32(offset + 12, true),
        width: view.getUint32(offset + 16, true),
        height: view.getUint32(offset + 20, true),
        depthOrLayers: view.getUint32(offset + 24, true),
        vkFormat: view.getUint32(offset + 28, true),
        usage: view.getUint32(offset + 32, true),
        mipLevels: view.getUint32(offset + 36, true),
        imageType: view.getUint32(offset + 40, true),
        samples: view.getUint32(offset + 44, true),
      };
    case WasmGpuVulkanOpcode.VK_CREATE_IMAGE_VIEW_EXT:
      return {
        type,
        flags,
        viewId: view.getUint32(offset + 8, true),
        imageId: view.getUint32(offset + 12, true),
        vkFormat: view.getUint32(offset + 16, true),
        aspectMask: view.getUint32(offset + 20, true),
        viewType: view.getUint32(offset + 24, true),
        baseMipLevel: view.getUint32(offset + 28, true),
        levelCount: view.getUint32(offset + 32, true),
        baseArrayLayer: view.getUint32(offset + 36, true),
        layerCount: view.getUint32(offset + 40, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_EXTENDED_DYNAMIC_STATE:
      return {
        type,
        flags,
        stateKind: view.getUint32(offset + 8, true),
        value0: view.getUint32(offset + 12, true),
        value1: view.getUint32(offset + 16, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_COPY_IMAGE_TO_BUFFER:
      return {
        type,
        flags,
        srcImageId: view.getUint32(offset + 8, true),
        dstBufferId: view.getUint32(offset + 12, true),
        dstOffset: view.getUint32(offset + 16, true),
        bytesPerRow: view.getUint32(offset + 20, true),
        width: view.getUint32(offset + 24, true),
        height: view.getUint32(offset + 28, true),
        mipLevel: view.getUint32(offset + 32, true),
        arrayLayer: view.getUint32(offset + 36, true),
        depth: sizeBytes >= 44 ? view.getUint32(offset + 40, true) : 1,
        rowsPerImage: sizeBytes >= 48 ? view.getUint32(offset + 44, true) : 0,
      };
    case WasmGpuVulkanOpcode.VK_CMD_CLEAR_COLOR_IMAGE:
      return {
        type,
        flags,
        imageId: view.getUint32(offset + 8, true),
        baseMipLevel: view.getUint32(offset + 12, true),
        levelCount: view.getUint32(offset + 16, true),
        baseArrayLayer: view.getUint32(offset + 20, true),
        layerCount: flags || 1,
        r: view.getFloat32(offset + 24, true),
        g: view.getFloat32(offset + 28, true),
        b: view.getFloat32(offset + 32, true),
        a: view.getFloat32(offset + 36, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_CLEAR_DEPTH_STENCIL_IMAGE:
      return {
        type,
        flags,
        imageId: view.getUint32(offset + 8, true),
        aspectMask: view.getUint32(offset + 12, true),
        depth: view.getFloat32(offset + 16, true),
        stencil: view.getUint32(offset + 20, true),
        baseMipLevel: view.getUint32(offset + 24, true),
        baseArrayLayer: view.getUint32(offset + 28, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_CLEAR_ATTACHMENTS:
      return {
        type,
        flags,
        aspectMask: view.getUint32(offset + 8, true),
        colorAttachment: view.getUint32(offset + 12, true),
        r: view.getFloat32(offset + 16, true),
        g: view.getFloat32(offset + 20, true),
        b: view.getFloat32(offset + 24, true),
        a: view.getFloat32(offset + 28, true),
        depth: view.getFloat32(offset + 32, true),
        stencil: view.getUint32(offset + 36, true),
        rectX: view.getInt32(offset + 40, true),
        rectY: view.getInt32(offset + 44, true),
        rectW: view.getUint32(offset + 48, true),
        rectH: view.getUint32(offset + 52, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_RESOLVE_IMAGE: {
      const srcMipLayer = view.getUint32(offset + 40, true);
      const dstMipLayer = view.getUint32(offset + 44, true);
      return {
        type,
        flags,
        srcImageId: view.getUint32(offset + 8, true),
        dstImageId: view.getUint32(offset + 12, true),
        width: view.getUint32(offset + 16, true),
        height: view.getUint32(offset + 20, true),
        srcX: view.getUint32(offset + 24, true),
        srcY: view.getUint32(offset + 28, true),
        dstX: view.getUint32(offset + 32, true),
        dstY: view.getUint32(offset + 36, true),
        srcMip: srcMipLayer & 0xffff,
        srcLayer: srcMipLayer >>> 16,
        dstMip: dstMipLayer & 0xffff,
        dstLayer: dstMipLayer >>> 16,
      };
    }
    case WasmGpuVulkanOpcode.VK_CMD_SET_DEPTH_BIAS:
      return {
        type,
        flags,
        constantFactor: view.getFloat32(offset + 8, true),
        clamp: view.getFloat32(offset + 12, true),
        slopeFactor: view.getFloat32(offset + 16, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_QUERY_OP:
      return {
        type,
        flags,
        opKind: view.getUint32(offset + 8, true),
        poolId: view.getUint32(offset + 12, true),
        queryType: view.getUint32(offset + 16, true),
        firstQuery: view.getUint32(offset + 20, true),
        queryCount: view.getUint32(offset + 24, true),
        queryFlags: view.getUint32(offset + 28, true),
        dstBufferId: sizeBytes >= 36 ? view.getUint32(offset + 32, true) : 0,
        dstOffset: sizeBytes >= 40 ? view.getUint32(offset + 36, true) : 0,
        stride: sizeBytes >= 44 ? view.getUint32(offset + 40, true) : 8,
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_SPEC_CONSTANTS: {
      const pipelineId = view.getUint32(offset + 8, true);
      const stagingOffset = view.getUint32(offset + 12, true);
      const entryCount = view.getUint32(offset + 16, true);
      const dataBytes = view.getUint32(offset + 20, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("VK_CMD_SET_SPEC_CONSTANTS staging out of bounds");
      }
      const payload = sliceStaging(stagingOffset, dataBytes);
      const pv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const entries = [];
      for (let i = 0, p = 0; i < entryCount && p + 16 <= pv.byteLength; i++, p += 16) {
        entries.push({
          stageBits: pv.getUint32(p + 0, true),
          constantId: pv.getUint32(p + 4, true),
          sizeBytes: pv.getUint32(p + 8, true),
          valueU32: pv.getUint32(p + 12, true),
        });
      }
      return { type, flags, pipelineId, stagingOffset, entryCount, dataBytes, entries };
    }
    case WasmGpuVulkanOpcode.VK_CMD_END_RENDERING:
      return { type, flags };
    case WasmGpuVulkanOpcode.VK_CMD_SET_VIEWPORT_WITH_COUNT: {
      const count = view.getUint32(offset + 8, true);
      const hasFirst = count > 0 && sizeBytes >= 28;
      return {
        type,
        flags,
        count,
        x: hasFirst ? view.getFloat32(offset + 12, true) : 0,
        y: hasFirst ? view.getFloat32(offset + 16, true) : 0,
        width: hasFirst ? view.getFloat32(offset + 20, true) : 0,
        height: hasFirst ? view.getFloat32(offset + 24, true) : 0,
        minDepth: count > 0 && sizeBytes >= 32 ? view.getFloat32(offset + 28, true) : 0,
        maxDepth: count > 0 && sizeBytes >= 36 ? view.getFloat32(offset + 32, true) : 1,
      };
    }
    case WasmGpuVulkanOpcode.VK_CMD_SET_SCISSOR_WITH_COUNT: {
      const count = view.getUint32(offset + 8, true);
      const hasFirst = count > 0 && sizeBytes >= 28;
      return {
        type,
        flags,
        count,
        x: hasFirst ? view.getInt32(offset + 12, true) : 0,
        y: hasFirst ? view.getInt32(offset + 16, true) : 0,
        width: hasFirst ? view.getUint32(offset + 20, true) : 0,
        height: hasFirst ? view.getUint32(offset + 24, true) : 0,
      };
    }
    case WasmGpuVulkanOpcode.VK_CMD_PIPELINE_BARRIER2:
      return {
        type,
        flags,
        dependencyFlags: sizeBytes >= 12 ? view.getUint32(offset + 8, true) : 0,
        memoryBarrierCount: sizeBytes >= 16 ? view.getUint32(offset + 12, true) : 0,
        bufferBarrierCount: sizeBytes >= 20 ? view.getUint32(offset + 16, true) : 0,
        imageBarrierCount: sizeBytes >= 24 ? view.getUint32(offset + 20, true) : 0,
      };
    case WasmGpuVulkanOpcode.VK_CMD_UPDATE_BUFFER: {
      if (sizeBytes < 32) throw new RangeError("truncated VK_CMD_UPDATE_BUFFER packet");
      const bufferId = view.getUint32(offset + 8, true);
      const dstOffset = Number(view.getBigUint64(offset + 16, true));
      const stagingOffset = view.getUint32(offset + 24, true);
      const dataBytes = view.getUint32(offset + 28, true);
      if (stagingOffset + dataBytes > stagingView.byteLength) {
        throw new RangeError("VK_CMD_UPDATE_BUFFER staging out of bounds");
      }
      return {
        type,
        flags,
        bufferId,
        dstOffset,
        data: sliceStaging(stagingOffset, dataBytes),
      };
    }
    case WasmGpuVulkanOpcode.VK_CMD_FILL_BUFFER:
      return {
        type,
        flags,
        bufferId: view.getUint32(offset + 8, true),
        dstOffset: Number(view.getBigUint64(offset + 16, true)),
        sizeBytes: Number(view.getBigUint64(offset + 24, true)),
        data: view.getUint32(offset + 32, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_DEPTH_BOUNDS:
      return {
        type,
        flags,
        minDepthBounds: view.getFloat32(offset + 8, true),
        maxDepthBounds: view.getFloat32(offset + 12, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_SET_PRIMITIVE_TOPOLOGY:
    case WasmGpuVulkanOpcode.VK_CMD_SET_CULL_MODE:
    case WasmGpuVulkanOpcode.VK_CMD_SET_FRONT_FACE:
      return {
        type,
        flags,
        value: view.getUint32(offset + 8, true),
      };
    case WasmGpuVulkanOpcode.VK_CMD_RESET_QUERY_POOL:
    case WasmGpuVulkanOpcode.VK_CMD_BEGIN_QUERY:
    case WasmGpuVulkanOpcode.VK_CMD_END_QUERY:
    case WasmGpuVulkanOpcode.VK_CMD_WRITE_TIMESTAMP:
      return {
        type,
        flags,
        poolId: view.getUint32(offset + 8, true),
        firstQuery: view.getUint32(offset + 12, true),
        queryCount: sizeBytes >= 20 ? view.getUint32(offset + 16, true) : 1,
      };
    case WasmGpuVulkanOpcode.VK_CMD_COPY_QUERY_POOL_RESULTS:
      return {
        type,
        flags,
        poolId: view.getUint32(offset + 8, true),
        firstQuery: view.getUint32(offset + 12, true),
        queryCount: view.getUint32(offset + 16, true),
        dstBufferId: view.getUint32(offset + 20, true),
        dstOffset: Number(view.getBigUint64(offset + 24, true)),
        stride: sizeBytes >= 40 ? Number(view.getBigUint64(offset + 32, true)) : 8,
      };
    case WasmGpuVulkanOpcode.VK_CMD_NEXT_SUBPASS:
      return {
        type,
        flags,
        contents: sizeBytes >= 12 ? view.getUint32(offset + 8, true) : 0,
      };
    default:
      throw new RangeError(`unknown wasm_gpu Vulkan opcode: 0x${type.toString(16)}`);
  }
}

export function unflipVertexPositionY(wgsl) {
  if (typeof wgsl !== "string" || !wgsl) return null;
  const vIdx = wgsl.search(/@vertex\b/);
  if (vIdx < 0) return null;
  const head = wgsl.slice(0, vIdx);
  const tail = wgsl.slice(vIdx);
  const re = /(\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\.y\s*=\s*)-\s*\(([^;\n]+)\)\s*;/g;
  let lastMatch = null;
  let m;
  while ((m = re.exec(tail)) !== null) {
    lastMatch = m;
  }
  if (!lastMatch) return null;
  const replaced =
    tail.slice(0, lastMatch.index) +
    `${lastMatch[1]}(${lastMatch[2]});` +
    tail.slice(lastMatch.index + lastMatch[0].length);
  return head + replaced;
}

export function normalizeUnnormalizedSamplersWgsl(wgsl, unnormSetBindings) {
  if (typeof wgsl !== "string" || !wgsl || !unnormSetBindings) return null;
  const unnormSet =
    unnormSetBindings instanceof Set ? unnormSetBindings : new Set(unnormSetBindings);
  if (unnormSet.size === 0) return null;

  const unnormSmpNames = new Set();
  const smpRe =
    /@group\s*\(\s*(\d+)\s*\)\s*@binding\s*\(\s*(\d+)\s*\)\s*var\s+(\w+)\s*:\s*sampler\b|@binding\s*\(\s*(\d+)\s*\)\s*@group\s*\(\s*(\d+)\s*\)\s*var\s+(\w+)\s*:\s*sampler\b/g;
  let m;
  while ((m = smpRe.exec(wgsl)) !== null) {
    const g = m[1] !== undefined ? m[1] : m[5];
    const b = m[2] !== undefined ? m[2] : m[4];
    const name = m[3] !== undefined ? m[3] : m[6];
    if (unnormSet.has(`${g}:${b}`)) {
      unnormSmpNames.add(name);
    }
  }
  if (unnormSmpNames.size === 0) return null;

  const texDims = new Map();
  const texRe = /var\s+(\w+)\s*:\s*texture_(1d|2d|3d|2d_array|depth_2d)\b/g;
  while ((m = texRe.exec(wgsl)) !== null) {
    texDims.set(m[1], m[2]);
  }

  const callRe = /\b(textureSample(?:Level|Bias|Grad)?)\s*\(/g;
  let out = "";
  let cursor = 0;
  let changed = false;
  while ((m = callRe.exec(wgsl)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    let depth = 1;
    let i = openIdx + 1;
    const commas = [];
    while (i < wgsl.length && depth > 0) {
      const ch = wgsl[i];
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 1) commas.push(i);
      i++;
    }
    if (depth !== 0) continue;
    const closeIdx = i - 1;
    const bounds = [openIdx + 1, ...commas, closeIdx];
    const args = [];
    for (let k = 0; k + 1 < bounds.length; k++) {
      const start = k === 0 ? bounds[k] : bounds[k] + 1;
      args.push(wgsl.slice(start, bounds[k + 1]));
    }
    if (args.length >= 3) {
      const texName = args[0].trim();
      const smpName = args[1].trim();
      if (unnormSmpNames.has(smpName)) {
        const coord = args[2].trim();
        const dim = texDims.get(texName) || "2d";
        const scaleExpr =
          dim === "1d"
            ? `f32(textureDimensions(${texName}))`
            : dim === "3d"
              ? `vec3<f32>(textureDimensions(${texName}))`
              : `vec2<f32>(textureDimensions(${texName}))`;
        args[2] = ` ((${coord}) / ${scaleExpr})`;
        out += wgsl.slice(cursor, m.index) + `${m[1]}(${args.join(",")})`;
        cursor = closeIdx + 1;
        changed = true;
        callRe.lastIndex = cursor;
      }
    }
  }
  if (!changed) return null;
  out += wgsl.slice(cursor);
  return out;
}

/**
 * Direct VkCommandBuffer -> WebGPU executor (with deterministic software
 * raster/clear/present fallback onto `display` when `device` is absent).
 */
export function createVulkanWebGPUExecutor({
  device,
  canvasContext,
  canvas,
  display,
  format = "bgra8unorm",
  nagaCompile,
  precompiledWgsl = new Map(),
  persistentCache,
  onPresent,
  debugTrace = false,
  onTrace,
} = {}) {
  if (!device && !display) {
    throw new TypeError("createVulkanWebGPUExecutor requires a GPUDevice or display");
  }
  device?.addEventListener?.("uncapturederror", (e) => {
    console.error("[fex-webgpu] uncapturederror:", e?.error?.message || e);
  });

  const wgslCache = new Map();
  const ready =
    persistentCache && typeof persistentCache.loadAll === "function"
      ? Promise.resolve(persistentCache.loadAll(wgslCache)).catch(() => 0)
      : Promise.resolve(0);
  const EMPTY_U8 = new Uint8Array(0);
  const EMPTY_U32 = new Uint32Array(0);
  let transferBuffer = new Uint8Array(4096);
  let transferBufferU32 = new Uint32Array(transferBuffer.buffer);
  const ensureTransferBuffer = (minBytes) => {
    if (transferBuffer.byteLength < minBytes) {
      let cap = transferBuffer.byteLength || 4096;
      while (cap < minBytes) cap *= 2;
      transferBuffer = new Uint8Array(cap);
      transferBufferU32 = new Uint32Array(transferBuffer.buffer);
    }
    return transferBuffer;
  };
  const copyNonShared = (bytes) => {
    if (
      typeof SharedArrayBuffer !== "undefined" &&
      bytes.buffer instanceof SharedArrayBuffer
    ) {
      const buf = ensureTransferBuffer(bytes.byteLength);
      buf.set(bytes, 0);
      return buf.subarray(0, bytes.byteLength);
    }
    return bytes;
  };
  const state = {
    instances: new Set(),
    devices: new Set(),
    swapchains: new Map(),
    shaders: new Map(),
    buffers: new Map(),
    bufferSizes: new Map(),
    bufferVkUsage: new Map(),
    bufferShadow: new Map(),
    encoderReadBuffers: new Set(),
    images: new Map(),
    imageMeta: new Map(),
    imageViews: new Map(),
    imageViewMeta: new Map(),
    samplers: new Map(),
    samplerCache: new Map(),
    unnormalizedSamplers: new Set(),
    comparisonSamplers: new Set(),
    setLayouts: new Map(),
    bindGroupLayoutCache: new Map(),
    vertexLayouts: new Map(),
    specConstants: new Map(),
    pipelineLayouts: new Map(),
    pipelineLayoutCache: new Map(),
    bindGroups: new Map(),
    bindGroupCache: new Map(),
    shaderModuleCache: new Map(),
    remappedShaderModules: new Map(),
    pipelineObjIds: new WeakMap(),
    bglObjIds: new WeakMap(),
    nextPipelineObjId: 1,
    pipelines: new Map(),
    renderPipelineCache: new Map(),
    targetsCache: new Map(),
    encoderDesc: {},
    blitBindGroupLayouts: new Map(),
    blitBindGroups: new Map(),
    specF32View: new DataView(new ArrayBuffer(4)),
    queryPools: new Map(),
    depthBias: null,
    readbackScratch: null,
    readbackScratchSize: 0,
    mapReadScratch: null,
    mapReadScratchSize: 0,
    depthTexture: null,
    depthTextureView: null,
    depthWidth: 0,
    depthHeight: 0,
    frameSwapchainTex: null,
    frameSwapchainView: null,
    pushConstantBuffer: null,
    pushConstantSize: 0,
    pushConstantSlots: [],
    pushConstantBindGroups: new WeakMap(),
    shadowPushData: new Uint8Array(256),
    stats: {
      pipelineCacheHits: 0,
      bindGroupCacheHits: 0,
      shaderModuleCacheHits: 0,
      pipelineLayoutCacheHits: 0,
      pipelineLayoutCacheMisses: 0,
      mruPipelineHits: 0,
      mruBufferHits: 0,
      mruBindGroupHits: 0,
      packetsProcessed: 0,
      swapchainPresents: 0,
      shaderModuleErrors: 0,
      drawErrorCount: 0,
    traceLines: 0,
      lastDrawError: null,
      lastClearColor: null,
    },
    drawErrorCount: 0,
    traceLines: 0,
    lastDrawError: null,
    didDrawSincePush: false,
    activeSwapchainId: 0,
    boundVertexBufferId: 0,
    boundVertexOffset: 0,
    boundIndexBufferId: 0,
    boundIndexType: 0,
    boundIndexOffset: 0,
    inRenderPass: false,
    softBuffers: new Map(),
    softFramebuffers: new Map(),
    mruBufferId: -1,
    mruBuffer: null,
    mruPipelineId: -1,
    mruPipeline: null,
    mruBindGroupId: -1,
    mruBindGroup: null,
    mruImageId: -1,
    mruImage: null,
    mruImageViewId: -1,
    mruImageView: null,
    mruSwapchainId: -1,
    mruSwapchain: null,
  };

  // Reusable per-batch scratch state so executeBatch() does not allocate 7 Maps + state objects per submit.
  const passLastBindGroups = new Map();
  const computeLastBindGroups = new Map();
  const passBoundDescriptorSets = new Map();
  const cmdBoundDescriptorSets = new Map();
  const passLastVertexBuffers = new Map();
  const cmdBoundVertexBuffers = new Map();
  const computeBoundDescriptorSets = new Map();
  const passLastIndexBuffer = { buf: null, indexFormat: null, offset: 0 };
  const cmdBoundIndexBuffer = { buf: null, bufferId: 0, indexFormat: null, offset: 0 };
  const dynOffsetScratch = [0];
  const savedSetsScratch = new Map();
  const passVbPool = [];
  const passBgPool = [];
  const computeBgPool = [];
  const getPassVbRec = (slot, buf, offset, bufferId) => {
    let rec = passVbPool[slot];
    if (!rec) {
      rec = { buf, offset, bufferId };
      passVbPool[slot] = rec;
    } else {
      rec.buf = buf;
      rec.offset = offset;
      rec.bufferId = bufferId;
    }
    return rec;
  };
  const getPassBgRec = (pool, setIndex, obj, dynOff) => {
    let rec = pool[setIndex];
    if (!rec) {
      rec = { obj, dynOff };
      pool[setIndex] = rec;
    } else {
      rec.obj = obj;
      rec.dynOff = dynOff;
    }
    return rec;
  };
  const unnormSetBindingsScratch = new Set();
  const cmdViewportScratch = { x: 0, y: 0, width: 0, height: 0, minDepth: 0, maxDepth: 1 };
  const cmdScissorScratch = { x: 0, y: 0, width: 0, height: 0 };
  const dynamicState = {
    cullMode: null,
    frontFace: null,
    topology: null,
    depthTestEnable: null,
    depthWriteEnable: null,
    depthCompare: null,
    stencilTestEnable: null,
    depthBounds: null,
    blendEnable: null,
    colorWriteMask: null,
    vertexStrides: null,
  };
  let dynamicStateEpoch = 1;
  const resetDynamicState = () => {
    dynamicState.cullMode = null;
    dynamicState.frontFace = null;
    dynamicState.topology = null;
    dynamicState.depthTestEnable = null;
    dynamicState.depthWriteEnable = null;
    dynamicState.depthCompare = null;
    dynamicState.stencilTestEnable = null;
    dynamicState.depthBounds = null;
    dynamicState.blendEnable = null;
    dynamicState.colorWriteMask = null;
    dynamicState.vertexStrides?.clear();
    dynamicStateEpoch++;
    return dynamicState;
  };
  const resetBatchScratch = () => {
    passLastBindGroups.clear();
    computeLastBindGroups.clear();
    passBoundDescriptorSets.clear();
    cmdBoundDescriptorSets.clear();
    passLastVertexBuffers.clear();
    cmdBoundVertexBuffers.clear();
    computeBoundDescriptorSets.clear();
    passLastIndexBuffer.buf = null;
    passLastIndexBuffer.indexFormat = null;
    passLastIndexBuffer.offset = 0;
    cmdBoundIndexBuffer.buf = null;
    cmdBoundIndexBuffer.bufferId = 0;
    savedSetsScratch.clear();
    for (let i = 0; i < passVbPool.length; i++) if (passVbPool[i]) passVbPool[i].buf = null;
    for (let i = 0; i < passBgPool.length; i++) if (passBgPool[i]) passBgPool[i].obj = null;
    for (let i = 0; i < computeBgPool.length; i++) if (computeBgPool[i]) computeBgPool[i].obj = null;
    cmdBoundIndexBuffer.indexFormat = null;
    cmdBoundIndexBuffer.offset = 0;
    resetDynamicState();
  };

  function getBufferFast(id) {
    if (id === state.mruBufferId && state.mruBuffer !== null) {
      state.stats.mruBufferHits++;
      return state.mruBuffer;
    }
    const v = state.buffers.get(id);
    if (v !== undefined) {
      state.mruBufferId = id;
      state.mruBuffer = v;
    }
    return v;
  }
  function destroyBufferState(bufferId) {
    const buffer = state.buffers.get(bufferId);
    try { buffer?.destroy?.(); } catch {}
    state.buffers.delete(bufferId);
    state.bufferSizes.delete(bufferId);
    state.bufferVkUsage.delete(bufferId);
    state.bufferShadow.delete(bufferId);
    state.softBuffers.delete(bufferId);
    state.encoderReadBuffers.delete(bufferId);
    if (state.mruBufferId === bufferId) {
      state.mruBufferId = -1;
      state.mruBuffer = null;
    }
    if (state.boundVertexBufferId === bufferId) state.boundVertexBufferId = 0;
    if (state.boundIndexBufferId === bufferId) {
      state.boundIndexBufferId = 0;
      state.boundIndexType = 0;
      state.boundIndexOffset = 0;
    }

    let invalidateBindGroups = Boolean(buffer);
    for (const bg of state.bindGroups.values()) {
      let changed = false;
      for (const [binding, entry] of bg?.entriesByBinding || []) {
        if (entry?.kind === "buffer" && entry.bufferId === bufferId) {
          bg.entriesByBinding.delete(binding);
          changed = true;
        }
      }
      if (changed) {
        bg.gpuBindGroups = new WeakMap();
        bg.lastPipeline = null;
        bg.lastSetIndex = -1;
        bg.lastGpuBindGroup = null;
        invalidateBindGroups = true;
      }
    }
    if (invalidateBindGroups) {
      const resourceMarker = `:b:${bufferId}:`;
      for (const key of state.bindGroupCache.keys()) {
        if (typeof key === "string" && key.includes(resourceMarker)) {
          state.bindGroupCache.delete(key);
        }
      }
    }
  }
  function invalidateImageViewBindings(viewId) {
    for (const bg of state.bindGroups.values()) {
      let changed = false;
      for (const [binding, entry] of bg?.entriesByBinding || []) {
        if (
          (entry?.kind === "textureView" || entry?.kind === "storageTextureView") &&
          entry.viewId === viewId
        ) {
          bg.entriesByBinding.delete(binding);
          changed = true;
        }
      }
      if (!changed) continue;
      bg.gpuBindGroups = new WeakMap();
      bg.lastPipeline = null;
      bg.lastSetIndex = -1;
      bg.lastGpuBindGroup = null;
      const imageIds = [];
      for (const entry of bg.entriesByBinding.values()) {
        if (entry?.kind !== "textureView" && entry?.kind !== "storageTextureView") continue;
        imageIds.push(state.imageViewMeta.get(entry.viewId)?.imageId ?? entry.viewId);
      }
      bg.texImageIds = imageIds.length > 0 ? imageIds : null;
    }

    const marker = `:v:${viewId}`;
    for (const key of state.bindGroupCache.keys()) {
      if (typeof key !== "string") continue;
      const signature = key.split("@", 1)[0];
      if (signature.split("|").some((part) => part.endsWith(marker))) {
        state.bindGroupCache.delete(key);
      }
    }
    for (const [key, cached] of state.blitBindGroups) {
      if (cached?.viewId === viewId) state.blitBindGroups.delete(key);
    }
  }
  function destroyImageViewState(viewId) {
    invalidateImageViewBindings(viewId);
    state.imageViews.delete(viewId);
    state.imageViewMeta.delete(viewId);
    if (state.mruImageViewId === viewId) {
      state.mruImageViewId = -1;
      state.mruImageView = null;
    }
  }
  function destroyImageState(imageId) {
    const meta = state.imageMeta.get(imageId);
    if (
      meta?.isSwapchainImage ||
      [...state.swapchains.values()].some((swapchain) => swapchain?.imageIds?.includes(imageId))
    ) {
      return;
    }

    // Descriptor code may use the image ID itself for the texture's default view.
    invalidateImageViewBindings(imageId);
    for (const [viewId, viewMeta] of [...state.imageViewMeta]) {
      if (viewMeta?.imageId === imageId) destroyImageViewState(viewId);
    }
    const image = state.images.get(imageId);
    try { image?.destroy?.(); } catch {}
    state.images.delete(imageId);
    state.imageMeta.delete(imageId);
    if (state.mruImageId === imageId) {
      state.mruImageId = -1;
      state.mruImage = null;
    }
    for (const [key, cached] of state.blitBindGroups) {
      if (cached?.imageId === imageId) state.blitBindGroups.delete(key);
    }
  }
  function getPipelineFast(id) {
    if (id === state.mruPipelineId && state.mruPipeline !== null) {
      state.stats.mruPipelineHits++;
      return state.mruPipeline;
    }
    const v = state.pipelines.get(id);
    if (v !== undefined) {
      state.mruPipelineId = id;
      state.mruPipeline = v;
    }
    return v;
  }
  function getBindGroupFast(id) {
    if (id === state.mruBindGroupId && state.mruBindGroup !== null) {
      state.stats.mruBindGroupHits++;
      return state.mruBindGroup;
    }
    const v = state.bindGroups.get(id);
    if (v !== undefined) {
      state.mruBindGroupId = id;
      state.mruBindGroup = v;
    }
    return v;
  }
  function getImageFast(id) {
    if (id === state.mruImageId && state.mruImage !== null) return state.mruImage;
    const v = state.images.get(id);
    if (v !== undefined) {
      state.mruImageId = id;
      state.mruImage = v;
    }
    return v;
  }
  function getImageViewFast(id) {
    if (id === state.mruImageViewId && state.mruImageView !== null) return state.mruImageView;
    const v = state.imageViews.get(id);
    if (v !== undefined) {
      state.mruImageViewId = id;
      state.mruImageView = v;
    }
    return v;
  }
  function getSwapchainFast(id) {
    if (id === state.mruSwapchainId && state.mruSwapchain !== null) return state.mruSwapchain;
    const v = state.swapchains.get(id);
    if (v !== undefined) {
      state.mruSwapchainId = id;
      state.mruSwapchain = v;
    }
    return v;
  }

  function getOrCreateSoftFramebuffer(swapchainId) {
    const sc = state.swapchains.get(swapchainId);
    const surf = display?.getSurface?.(sc?.dispHandle ?? 0);
    const width = sc?.width || surf?.width || 64;
    const height = sc?.height || surf?.height || 64;
    let entry = state.softFramebuffers.get(swapchainId);
    if (!entry || entry.width !== width || entry.height !== height) {
      entry = { width, height, pixels: new Uint8Array(width * height * 4) };
      state.softFramebuffers.set(swapchainId, entry);
    }
    return { entry, dispHandle: sc?.dispHandle ?? surf?.handle ?? 0 };
  }

  function executeBatchSoftware(commands) {
    const ensureDepthTexture = (width, height, sampleCount = 1) => {
      const w = Math.max(1, width | 0);
      const h = Math.max(1, height | 0);
      const sc = sampleCount > 1 ? sampleCount : 1;
      if (
        !state.depthTexture ||
        state.depthWidth !== w ||
        state.depthHeight !== h ||
        (state.depthSampleCount || 1) !== sc
      ) {
        state.depthTexture?.destroy?.();
        state.depthTextureView = null;
        state.depthTexture = device.createTexture({
          size: [w, h, 1],
          format: "depth24plus",
          usage: 0x0010, // GPUTextureUsage.RENDER_ATTACHMENT
          ...(sc > 1 ? { sampleCount: sc } : {}),
        });
        state.depthWidth = w;
        state.depthHeight = h;
        state.depthSampleCount = sc;
      }
      return state.depthTexture;
    };
    const ensureDepthView = (width, height, sampleCount = 1) => {
      const tex = ensureDepthTexture(width, height, sampleCount);
      if (!state.depthTextureView) {
        state.depthTextureView = tex.createView();
      }
      return state.depthTextureView;
    };

    const renderPassUsesDepth = (startIndex) => {
      for (let j = startIndex + 1; j < commands.length; j++) {
        const next = commands[j];
        if (
          next.type === WasmGpuVulkanOpcode.VK_CMD_END_RENDER_PASS ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_END_RENDERING ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS_MRT ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDERING ||
          next.type === WasmGpuVulkanOpcode.VK_QUEUE_SUBMIT ||
          next.type === WasmGpuVulkanOpcode.VK_QUEUE_PRESENT
        ) {
          break;
        }
        if (next.type === WasmGpuVulkanOpcode.VK_CMD_BIND_PIPELINE && next.bindPoint !== 1) {
          if (getPipelineFast(next.pipelineId)?.depthEnable) return true;
        }
      }
      return false;
    };

    for (let cmdIndex = 0; cmdIndex < commands.length; cmdIndex++) {
      const cmd = commands[cmdIndex];
      state.stats.packetsProcessed++;
      switch (cmd.type) {
        case WasmGpuVulkanOpcode.VK_CREATE_INSTANCE:
          state.instances.add(cmd.instanceId);
          break;
        case WasmGpuVulkanOpcode.VK_CREATE_DEVICE:
          state.devices.add(cmd.deviceId);
          break;
        case WasmGpuVulkanOpcode.VK_CREATE_SWAPCHAIN:
          state.swapchains.set(cmd.swapchainId, {
            dispHandle: cmd.dispHandle,
            width: cmd.width,
            height: cmd.height,
            format: cmd.format,
          });
          if (state.mruSwapchainId === cmd.swapchainId) state.mruSwapchainId = -1;
          state.activeSwapchainId = cmd.swapchainId;
          break;
        case WasmGpuVulkanOpcode.VK_CREATE_SHADER_MODULE: {
          const compiled = compileSpirvToWgsl(cmd.code, {
            stageHint: cmd.stageHint,
            cache: wgslCache,
            precompiledWgsl,
            persistentCache,
            nagaCompile,
          });
          state.shaders.set(cmd.moduleId, { wgsl: compiled.wgsl, hash: compiled.hash });
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_BUFFER:
          state.softBuffers.set(cmd.bufferId, new Uint8Array(Math.max(4, cmd.sizeBytes)));
          break;
        case WasmGpuVulkanOpcode.VK_DESTROY_BUFFER:
          destroyBufferState(cmd.bufferId);
          break;
        case WasmGpuVulkanOpcode.VK_DESTROY_IMAGE_VIEW:
          destroyImageViewState(cmd.viewId);
          break;
        case WasmGpuVulkanOpcode.VK_DESTROY_IMAGE:
          destroyImageState(cmd.imageId);
          break;
        case WasmGpuVulkanOpcode.VK_UPLOAD_STAGING: {
          let buf = state.softBuffers.get(cmd.bufferId);
          if (!buf) {
            buf = new Uint8Array(cmd.dstOffset + cmd.dataBytes);
            state.softBuffers.set(cmd.bufferId, buf);
          }
          if (cmd.dstOffset + cmd.data.byteLength <= buf.byteLength) {
            buf.set(cmd.data, cmd.dstOffset);
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_GRAPHICS_PIPELINE:
          state.pipelines.set(cmd.pipelineId, { kind: "graphics" });
          break;
        case WasmGpuVulkanOpcode.VK_CREATE_COMPUTE_PIPELINE:
          state.pipelines.set(cmd.pipelineId, { kind: "compute" });
          break;
        case WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS: {
          state.activeSwapchainId = cmd.swapchainId || state.activeSwapchainId;
          state.inRenderPass = true;
          const { entry } = getOrCreateSoftFramebuffer(state.activeSwapchainId);
          if ((cmd.flags & 2) === 0 && cmd.loadOp !== 0) {
            const r = Number.isFinite(cmd.r) ? cmd.r : 0;
            const g = Number.isFinite(cmd.g) ? cmd.g : 0;
            const b = Number.isFinite(cmd.b) ? cmd.b : 0;
            const a = Number.isFinite(cmd.a) ? cmd.a : 1;
            state.stats.lastClearColor = { r, g, b, a };
            clearRgbaBuffer(entry.pixels, entry.width, entry.height, null, r, g, b, a);
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_BIND_VERTEX_BUFFERS:
          state.boundVertexBufferId = cmd.bufferId;
          state.boundVertexOffset = cmd.offsetBytes;
          break;
        case WasmGpuVulkanOpcode.VK_CMD_BIND_INDEX_BUFFER:
          state.boundIndexBufferId = cmd.bufferId;
          state.boundIndexType = cmd.indexType;
          state.boundIndexOffset = cmd.offsetBytes;
          break;
        case WasmGpuVulkanOpcode.VK_CMD_DRAW: {
          if (state.inRenderPass) {
            const { entry } = getOrCreateSoftFramebuffer(state.activeSwapchainId);
            const vb = state.softBuffers.get(state.boundVertexBufferId) ?? null;
            drawTrianglesToRgbaBuffer(entry.pixels, entry.width, entry.height, null, {
              vertexBytes: vb,
              stride: 8,
              offset: state.boundVertexOffset,
              first: cmd.firstVertex,
              count: cmd.vertexCount,
            });
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_DRAW_INDEXED: {
          if (state.inRenderPass) {
            const { entry } = getOrCreateSoftFramebuffer(state.activeSwapchainId);
            const vb = state.softBuffers.get(state.boundVertexBufferId) ?? null;
            drawTrianglesToRgbaBuffer(entry.pixels, entry.width, entry.height, null, {
              vertexBytes: vb,
              stride: 8,
              offset: state.boundVertexOffset,
              first: 0,
              count: cmd.indexCount,
            });
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_END_RENDER_PASS:
        case WasmGpuVulkanOpcode.VK_CMD_END_RENDERING:
          state.inRenderPass = false;
          break;
        case WasmGpuVulkanOpcode.VK_QUEUE_PRESENT: {
          const scId = cmd.swapchainId || state.activeSwapchainId;
          const sc = state.swapchains.get(scId);
          state.stats.swapchainPresents++;
          if (sc) {
            const imgCount = sc.minImageCount || 2;
            const slot = (cmd.imageIndex >>> 0) % imgCount;
            if (!sc.imageLayouts) sc.imageLayouts = new Array(imgCount).fill(0);
            sc.imageLayouts[slot] = 1000001002; // VK_IMAGE_LAYOUT_PRESENT_SRC_KHR
            sc.lastPresentedImageIndex = cmd.imageIndex >>> 0;
          }
          const { entry, dispHandle } = getOrCreateSoftFramebuffer(scId);
          if (display && dispHandle > 0) {
            display.writeSurfaceRgba(dispHandle, entry.pixels, 0, 0, entry.width, entry.height);
            display.imports.wasm_display.surface_present(dispHandle, 0, 0, entry.width, entry.height, 1);
          }
          onPresent?.({
            swapchainId: scId,
            imageIndex: cmd.imageIndex,
            dispHandle,
            clearColor: state.stats.lastClearColor ? { ...state.stats.lastClearColor } : null,
          });
          break;
        }
        default:
          break;
      }
    }
  }

  function executeBatch(commands) {
    if (!device) {
      executeBatchSoftware(commands);
      return;
    }
    resetBatchScratch();
    let encoder = null;
    let renderPass = null;
    let activeRenderPassDesc = null;
    let activeRenderPassFormat = format;
    let activeRenderPassFormats = null;
    let activeRenderPassSampleCount = 1;
    let activeRenderPassDepthFormat = null;
    let computePass = null;
    let activeGraphicsPipeline = null;
    let activeGraphicsPipelineEntry = null;
    let cmdActiveGraphicsPipelineEntry = null;
    let passLastPipeline = null;
    let cmdViewport = null;
    let cmdScissor = null;
    let cmdBlendConstant = null;
    let cmdStencilReference = null;
    let activeRenderPassImageIds = [];
    let activeComputePipeline = null;
    let activeComputePipelineEntry = null;
    let pushSlotIndex = 0;
    let pushSlotDirty = false;
    let didDrawSincePush = false;
    let didRecordEncoderWork = false;
    let shadowPushData = state.shadowPushData;
    let shadowPushLen = 0;

    const ensureEncoder = () => {
      if (!encoder) {
        encoder = device.createCommandEncoder(state.encoderDesc);
      }
      return encoder;
    };
    const getFrameSwapchainTex = () => {
      if (!state.frameSwapchainTex) {
        try {
          state.frameSwapchainTex = canvasContext?.getCurrentTexture?.() ?? null;
        } catch {
          state.frameSwapchainTex = null;
        }
      }
      return state.frameSwapchainTex;
    };
    const getFrameSwapchainView = () => {
      if (!state.frameSwapchainView) {
        state.frameSwapchainView = getFrameSwapchainTex()?.createView?.() ?? {};
      }
      return state.frameSwapchainView;
    };
    const resolveImageView = (imageId) => {
      if (!imageId) return null;
      const explicit = getImageViewFast(imageId);
      if (explicit) return explicit;
      const img = getImageFast(imageId);
      if (!img) return null;
      if (!img.__defaultView && typeof img.createView === "function") {
        img.__defaultView = img.createView();
      }
      return img.__defaultView ?? null;
    };
    const sanitizeClearColor = (cmd) => ({
      r: Number.isFinite(cmd.r) ? cmd.r : 0,
      g: Number.isFinite(cmd.g) ? cmd.g : 0,
      b: Number.isFinite(cmd.b) ? cmd.b : 0,
      a: Number.isFinite(cmd.a) ? cmd.a : 1,
    });
    const invalidateFrameSwapchain = () => {
      state.frameSwapchainTex = null;
      state.frameSwapchainView = null;
    };
    const getCachedTargets = (fmt) => {
      let t = state.targetsCache.get(fmt);
      if (!t) {
        t = [{ format: fmt }];
        state.targetsCache.set(fmt, t);
      }
      return t;
    };
    const flushEncoder = () => {
      try {
        endCompute();
        endRender();
        if (didRecordEncoderWork && encoder) {
          device.queue.submit([encoder.finish()]);
        }
      } catch {} finally {
        encoder = null;
        didRecordEncoderWork = false;
        activeRenderPassFormat = format;
        activeRenderPassFormats = null;
        activeRenderPassSampleCount = 1;
        activeRenderPassDepthFormat = null;
        invalidateFrameSwapchain();
        pushSlotIndex = 0;
        pushSlotDirty = false;
        didDrawSincePush = false;
        state.didDrawSincePush = false;
        shadowPushLen = 0;
        cmdActiveGraphicsPipelineEntry = null;
        activeComputePipeline = null;
        activeComputePipelineEntry = null;
        cmdBoundDescriptorSets.clear();
        computeBoundDescriptorSets.clear();
        cmdBoundVertexBuffers.clear();
        cmdBoundIndexBuffer.buf = null;
        cmdBoundIndexBuffer.bufferId = 0;
        cmdBoundIndexBuffer.indexFormat = null;
        cmdBoundIndexBuffer.offset = 0;
        cmdViewport = null;
        cmdScissor = null;
        cmdBlendConstant = null;
        cmdStencilReference = null;
        state.depthBias = null;
        activeRenderPassImageIds = [];
        state.encoderReadBuffers.clear();
        resetDynamicState();
      }
    };
    const markBindGroupReadBuffers = (bg) => {
      const entries = bg?.entriesByBinding;
      if (!(entries instanceof Map)) return;
      for (const e of entries.values()) {
        if (e?.kind === "buffer" && e.bufferId) {
          state.encoderReadBuffers.add(e.bufferId);
        }
      }
    };
    const logGpuTrace = (msg) => {
      if (!(debugTrace || globalThis.__fexGpuTrace)) return;
      if (state.stats.swapchainPresents < 5 && state.traceLines < 200) {
        state.traceLines++;
        console.warn(`[fex-gpu-trace] ${msg}`);
        try {
          onTrace?.(msg);
          globalThis.__fexGpuTraceCallback?.(msg);
        } catch {}
      }
    };
    const passLastViewport = { active: false, x: 0, y: 0, w: 0, h: 0, minD: 0, maxD: 0 };
    const passLastScissor = { active: false, x: 0, y: 0, w: 0, h: 0 };
    const applyViewportToPass = (pass, vp) => {
      if (!pass || !vp || typeof pass.setViewport !== "function") return;
      const maxW = Math.max(1, activeRenderPassWidth);
      const maxH = Math.max(1, activeRenderPassHeight);
      let vx = Number.isFinite(vp.x) ? vp.x : 0;
      let vy = Number.isFinite(vp.y) ? vp.y : 0;
      let vw = Number.isFinite(vp.width) ? vp.width : maxW;
      let vh = Number.isFinite(vp.height) ? vp.height : maxH;
      if (vw < 0) {
        vx += vw;
        vw = -vw;
      }
      if (vh < 0) {
        vy += vh;
        vh = -vh;
      }
      vx = Math.max(0, Math.min(vx, maxW - 1));
      vy = Math.max(0, Math.min(vy, maxH - 1));
      vw = Math.max(1, Math.min(vw, maxW - vx));
      vh = Math.max(1, Math.min(vh, maxH - vy));
      const minD = Math.max(0, Math.min(1, Number.isFinite(vp.minDepth) ? vp.minDepth : 0));
      const maxD = Math.max(minD, Math.min(1, Number.isFinite(vp.maxDepth) ? vp.maxDepth : 1));
      if (
        pass === renderPass &&
        passLastViewport.active &&
        passLastViewport.x === vx &&
        passLastViewport.y === vy &&
        passLastViewport.w === vw &&
        passLastViewport.h === vh &&
        passLastViewport.minD === minD &&
        passLastViewport.maxD === maxD
      ) {
        return;
      }
      if (pass === renderPass) {
        passLastViewport.active = true;
        passLastViewport.x = vx;
        passLastViewport.y = vy;
        passLastViewport.w = vw;
        passLastViewport.h = vh;
        passLastViewport.minD = minD;
        passLastViewport.maxD = maxD;
      }
      pass.setViewport(vx, vy, vw, vh, minD, maxD);
    };
    const applyScissorToPass = (pass, sc) => {
      if (!pass || !sc || typeof pass.setScissorRect !== "function") return;
      const maxW = Math.max(1, activeRenderPassWidth);
      const maxH = Math.max(1, activeRenderPassHeight);
      const rawX = Number.isFinite(sc.x) ? (sc.x | 0) : 0;
      const rawY = Number.isFinite(sc.y) ? (sc.y | 0) : 0;
      const rawW = Number.isFinite(sc.width) ? Math.max(0, Math.trunc(sc.width)) : maxW;
      const rawH = Number.isFinite(sc.height) ? Math.max(0, Math.trunc(sc.height)) : maxH;
      const sx = Math.max(0, Math.min(rawX, maxW - 1));
      const sy = Math.max(0, Math.min(rawY, maxH - 1));
      const adjW = rawX < 0 ? Math.max(0, rawW + rawX) : rawW;
      const adjH = rawY < 0 ? Math.max(0, rawH + rawY) : rawH;
      const sw = Math.max(1, Math.min(adjW, maxW - sx));
      const sh = Math.max(1, Math.min(adjH, maxH - sy));
      if (
        pass === renderPass &&
        passLastScissor.active &&
        passLastScissor.x === sx &&
        passLastScissor.y === sy &&
        passLastScissor.w === sw &&
        passLastScissor.h === sh
      ) {
        return;
      }
      if (pass === renderPass) {
        passLastScissor.active = true;
        passLastScissor.x = sx;
        passLastScissor.y = sy;
        passLastScissor.w = sw;
        passLastScissor.h = sh;
      }
      pass.setScissorRect(sx, sy, sw, sh);
    };
    const resetRenderPassCache = () => {
      passLastPipeline = null;
      passLastBindGroups.clear();
      passBoundDescriptorSets.clear();
      passLastVertexBuffers.clear();
      passLastIndexBuffer.buf = null;
      passLastViewport.active = false;
      passLastScissor.active = false;
    };
    const getPipelineObjId = (obj) => {
      if (!obj || typeof obj !== "object") return 0;
      let id = state.pipelineObjIds.get(obj);
      if (!id) {
        id = state.nextPipelineObjId++;
        state.pipelineObjIds.set(obj, id);
      }
      return id;
    };
    const getBglObjId = (obj) => {
      if (!obj || typeof obj !== "object") return 0;
      let id = state.bglObjIds.get(obj);
      if (!id) {
        id = state.nextPipelineObjId++;
        state.bglObjIds.set(obj, id);
      }
      return id;
    };
    const beginRenderPassSafe = (rpDesc) => {
      resetRenderPassCache();
      activeRenderPassDesc = rpDesc;
      dynamicStateEpoch++;
      try {
        renderPass = ensureEncoder().beginRenderPass(rpDesc);
        didRecordEncoderWork = true;
        if (renderPass && cmdBoundDescriptorSets.size > 0) {
          for (const [setIdx, rec] of cmdBoundDescriptorSets.entries()) {
            passBoundDescriptorSets.set(setIdx, rec);
          }
        }
        if (renderPass && !activeGraphicsPipelineEntry && cmdActiveGraphicsPipelineEntry) {
          activeGraphicsPipelineEntry = cmdActiveGraphicsPipelineEntry;
        }
        if (renderPass && cmdBoundVertexBuffers.size > 0 && typeof renderPass.setVertexBuffer === "function") {
          for (const [slot, rec] of cmdBoundVertexBuffers.entries()) {
            passLastVertexBuffers.set(slot, getPassVbRec(slot, rec.buf, rec.offset, rec.bufferId ?? 0));
            renderPass.setVertexBuffer(slot, rec.buf, rec.offset);
          }
        }
        if (renderPass && cmdBoundIndexBuffer.buf && typeof renderPass.setIndexBuffer === "function") {
          passLastIndexBuffer.buf = cmdBoundIndexBuffer.buf;
          passLastIndexBuffer.indexFormat = cmdBoundIndexBuffer.indexFormat;
          passLastIndexBuffer.offset = cmdBoundIndexBuffer.offset;
          renderPass.setIndexBuffer(
            cmdBoundIndexBuffer.buf,
            cmdBoundIndexBuffer.indexFormat,
            cmdBoundIndexBuffer.offset,
          );
        }
        if (renderPass && cmdViewport) applyViewportToPass(renderPass, cmdViewport);
        if (renderPass && cmdScissor) applyScissorToPass(renderPass, cmdScissor);
        if (renderPass && cmdBlendConstant && typeof renderPass.setBlendConstant === "function") {
          renderPass.setBlendConstant(cmdBlendConstant);
        }
        if (renderPass && cmdStencilReference !== null && typeof renderPass.setStencilReference === "function") {
          renderPass.setStencilReference(cmdStencilReference);
        }
      } catch {
        renderPass = null;
        activeRenderPassDesc = null;
      }
    };
    const syncPassIndexBuffer = (pass) => {
      if (
        cmdBoundIndexBuffer.buf &&
        typeof pass.setIndexBuffer === "function" &&
        (passLastIndexBuffer.buf !== cmdBoundIndexBuffer.buf ||
          passLastIndexBuffer.indexFormat !== cmdBoundIndexBuffer.indexFormat ||
          passLastIndexBuffer.offset !== cmdBoundIndexBuffer.offset)
      ) {
        passLastIndexBuffer.buf = cmdBoundIndexBuffer.buf;
        passLastIndexBuffer.indexFormat = cmdBoundIndexBuffer.indexFormat;
        passLastIndexBuffer.offset = cmdBoundIndexBuffer.offset;
        pass.setIndexBuffer(
          cmdBoundIndexBuffer.buf,
          cmdBoundIndexBuffer.indexFormat,
          cmdBoundIndexBuffer.offset,
        );
      }
    };
    const clearColorViewSafe = (enc, view, clearValue, depthSlice) => {
      if (!view) return;
      try {
        const pass = enc.beginRenderPass({
          colorAttachments: [
            {
              view,
              clearValue,
              loadOp: "clear",
              storeOp: "store",
              ...(depthSlice !== undefined ? { depthSlice } : {}),
            },
          ],
        });
        pass.end();
        didRecordEncoderWork = true;
      } catch {}
    };
    const recordDrawError = (err) => {
      state.stats.drawErrorCount++;
      state.drawErrorCount = state.stats.drawErrorCount;
      const msg = err && err.message ? String(err.message) : String(err);
      state.stats.lastDrawError = msg;
      state.lastDrawError = msg;
      console.error("[vulkan-webgpu] draw failed:", err);
    };
    const flushPendingPushConstants = () => {
      if (!pushSlotDirty) return;
      pushSlotDirty = false;
      const alignedWriteLen = (shadowPushLen + 3) & ~3;
      if (alignedWriteLen > 0) {
        const buf = getPushBuffer(pushSlotIndex, alignedWriteLen);
        if (buf) {
          device.queue.writeBuffer(buf, 0, shadowPushData.subarray(0, alignedWriteLen));
        }
      }
    };
    const prepareDraw = () => {
      flushPendingPushConstants();
      resolveDynamicGraphicsPipeline(renderPass, activeGraphicsPipelineEntry);
      const reqSlots = activeGraphicsPipelineEntry?.requiredVertexSlots;
      if (reqSlots && reqSlots.length > 0 && typeof renderPass.setVertexBuffer === "function") {
        for (const slot of reqSlots) {
          if (!passLastVertexBuffers.has(slot)) {
            const bound = cmdBoundVertexBuffers.get(slot);
            if (bound) {
              passLastVertexBuffers.set(slot, getPassVbRec(slot, bound.buf, bound.offset, bound.bufferId ?? 0));
              renderPass.setVertexBuffer(slot, bound.buf, bound.offset);
            } else {
              const dummyBuf = getDummyBuffer();
              if (dummyBuf) {
                passLastVertexBuffers.set(slot, getPassVbRec(slot, dummyBuf, 0, 0));
                renderPass.setVertexBuffer(slot, dummyBuf, 0);
              }
            }
          }
        }
      }
      for (const rec of passLastVertexBuffers.values()) {
        if (rec?.bufferId) state.encoderReadBuffers.add(rec.bufferId);
      }
      for (const rec of cmdBoundDescriptorSets.values()) {
        markBindGroupReadBuffers(rec?.bg);
      }
    };
    const finishDraw = () => {
      if ((debugTrace || globalThis.__fexGpuTrace) && state.stats.swapchainPresents < 5 && state.traceLines < 200) {
        logGpuTrace(
          `draw pipe=${activeGraphicsPipelineEntry?.pipelineId ?? "?"} pushLen=${shadowPushLen} sets=${[...passBoundDescriptorSets.keys()].join(",")} vbs=${[...passLastVertexBuffers.keys()].join(",")} vp=${cmdViewport ? `${Math.round(cmdViewport.x)},${Math.round(cmdViewport.y)},${Math.round(cmdViewport.width)},${Math.round(cmdViewport.height)}` : "none"} negY=${Boolean(cmdViewport && cmdViewport.height < 0)}`,
        );
      }
      if (
        (debugTrace || globalThis.__fexGpuTrace) &&
        state.stats.swapchainPresents < 1 &&
        !state.dumpedW115Vbo &&
        activeGraphicsPipelineEntry?.requiredVertexSlots?.length > 0
      ) {
        state.dumpedW115Vbo = true;
        const maxW = Math.max(1, activeRenderPassWidth);
        const maxH = Math.max(1, activeRenderPassHeight);
        let vx = cmdViewport && Number.isFinite(cmdViewport.x) ? cmdViewport.x : 0;
        let vy = cmdViewport && Number.isFinite(cmdViewport.y) ? cmdViewport.y : 0;
        let vw = cmdViewport && Number.isFinite(cmdViewport.width) ? cmdViewport.width : maxW;
        let vh = cmdViewport && Number.isFinite(cmdViewport.height) ? cmdViewport.height : maxH;
        if (vw < 0) { vx += vw; vw = -vw; }
        if (vh < 0) { vy += vh; vh = -vh; }
        vx = Math.max(0, Math.min(vx, maxW - 1));
        vy = Math.max(0, Math.min(vy, maxH - 1));
        vw = Math.max(1, Math.min(vw, maxW - vx));
        vh = Math.max(1, Math.min(vh, maxH - vy));
        logGpuTrace(
          `w115-draw rp=${maxW}x${maxH} appliedVp=[${vx},${vy},${vw},${vh}] sc=${JSON.stringify(cmdScissor)} cull=${dynamicState.cullMode ?? activeGraphicsPipelineEntry.pipelineDesc?.primitive?.cullMode ?? "none"} ff=${dynamicState.frontFace ?? activeGraphicsPipelineEntry.pipelineDesc?.primitive?.frontFace ?? "ccw"} topo=${dynamicState.topology ?? activeGraphicsPipelineEntry.pipelineDesc?.primitive?.topology ?? "triangle-list"} stride0=${dynamicState.vertexStrides?.get(0) ?? activeGraphicsPipelineEntry.pipelineDesc?.vertex?.buffers?.[0]?.arrayStride ?? "?"}`,
        );
        const set2 = passBoundDescriptorSets.get(2);
        const b0 = set2?.bg?.entriesByBinding?.get(0);
        const shadow = b0?.bufferId ? state.bufferShadow.get(b0.bufferId) : null;
        const readF32 = (byteOff, count) => {
          if (!shadow || byteOff + count * 4 > shadow.byteLength) return "oob";
          const dv = new DataView(shadow.buffer, shadow.byteOffset, shadow.byteLength);
          const arr = [];
          for (let k = 0; k < count; k++) arr.push(Number(dv.getFloat32(byteOff + k * 4, true).toPrecision(5)));
          return arr;
        };
        const baseOff = b0?.offset || 0;
        logGpuTrace(
          `w115-consts buf=${b0?.bufferId ?? 0} off=${baseOff} shadowLen=${shadow?.byteLength ?? 0} wv0=${JSON.stringify(readF32(baseOff, 4))} vpInfo=${JSON.stringify(readF32(baseOff + 768, 8))}`,
        );
      }
      didDrawSincePush = true;
      state.didDrawSincePush = true;
    };
    const runDrawSafe = (fn) => {
      if (!renderPass) return;
      try {
        prepareDraw();
        fn();
        finishDraw();
      } catch (err) {
        recordDrawError(err);
      }
    };
    const endCompute = () => {
      if (computePass) {
        computePass.end();
        computePass = null;
        computeLastBindGroups.clear();
        resolvePendingQueries();
      }
    };
    const resolvePendingQueries = () => {
      for (const pool of state.queryPools.values()) {
        if (!pool.pendingResolve || !pool.querySet) continue;
        const qFirst = pool.pendingResolve.firstQuery >>> 0;
        const qEnd = Math.min(pool.count, pool.pendingResolve.endQuery ?? (qFirst + (pool.pendingResolve.queryCount || 1)));
        const qCount = qFirst < qEnd ? qEnd - qFirst : 0;
        const enc = qCount > 0 ? ensureEncoder() : null;
        if (enc && typeof enc.resolveQuerySet === "function") {
          const needed = Math.max(8, pool.count * 8);
          if (!pool.resolveBuffer || pool.resolveBufferBytes < needed) {
            pool.resolveBuffer?.destroy?.();
            pool.resolveBuffer = device.createBuffer({
              size: needed,
              usage: 0x0200 | 0x0004,
            });
            pool.resolveBufferBytes = needed;
          }
          enc.resolveQuerySet(
            pool.querySet,
            qFirst,
            qCount,
            pool.resolveBuffer,
            0,
          );
          pool.resolvedFirstQuery = qFirst;
          didRecordEncoderWork = true;
        }
        pool.pendingResolve = null;
      }
    };
    const endRender = () => {
      if (renderPass) {
        for (const pool of state.queryPools.values()) {
          if (pool.active) {
            pool.active = false;
            if (pool.querySet && pool.type === 0 && typeof renderPass.endOcclusionQuery === "function") {
              renderPass.endOcclusionQuery();
            }
          }
        }
        renderPass.end();
        renderPass = null;
      }
      resetRenderPassCache();
      activeRenderPassDesc = null;
      activeRenderPassFormat = format;
      activeRenderPassFormats = null;
      activeRenderPassSampleCount = 1;
      activeRenderPassDepthFormat = null;
      activeGraphicsPipeline = null;
      activeGraphicsPipelineEntry = null;
      dynamicStateEpoch++;
      resolvePendingQueries();
    };
    const getPushBuffer = (slotIdx, minBytes = 256) => {
      const needed = Math.max(256, ((minBytes + 255) & ~255));
      let slot = state.pushConstantSlots[slotIdx];
      if (!slot || slot.size < needed) {
        const hadExistingSlot = Boolean(slot);
        slot?.buffer?.destroy?.();
        const buffer = device.createBuffer({
          size: needed,
          usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
        });
        slot = { buffer, size: needed };
        state.pushConstantSlots[slotIdx] = slot;
        if (hadExistingSlot) {
          state.pushConstantBindGroups = new WeakMap();
        }
        if (slotIdx === 0) {
          state.pushConstantBuffer = buffer;
          state.pushConstantSize = needed;
        }
      }
      return slot.buffer;
    };
    const collectReachableWgslCode = (wgsl) => {
      const fnBodies = new Map();
      const entryNames = [];
      const fnHeaderRe = /(?:@(?:vertex|fragment|compute)\b[\s\S]{0,200}?)?\bfn\s+([A-Za-z_]\w*)\s*\(/g;
      let m;
      while ((m = fnHeaderRe.exec(wgsl)) !== null) {
        const headerText = m[0];
        const fnName = m[1];
        const braceStart = wgsl.indexOf("{", m.index + m[0].length - 1);
        if (braceStart < 0) continue;
        let depth = 0;
        let i = braceStart;
        for (; i < wgsl.length; i++) {
          const ch = wgsl.charCodeAt(i);
          if (ch === 123) depth++;
          else if (ch === 125) {
            depth--;
            if (depth === 0) {
              i++;
              break;
            }
          }
        }
        const body = wgsl.slice(braceStart, i);
        fnBodies.set(fnName, (fnBodies.get(fnName) || "") + "\n" + body);
        if (/@(?:vertex|fragment|compute)\b/.test(headerText)) {
          entryNames.push(fnName);
        }
        fnHeaderRe.lastIndex = i;
      }
      if (entryNames.length === 0) {
        return wgsl.replace(/@group\s*\(\s*\d+\s*\)[^;]*;/g, "");
      }
      const visited = new Set();
      const queue = [...entryNames];
      const chunks = [];
      const callRe = /\b([A-Za-z_]\w*)\s*\(/g;
      while (queue.length > 0) {
        const name = queue.shift();
        if (visited.has(name)) continue;
        visited.add(name);
        const body = fnBodies.get(name);
        if (!body) continue;
        chunks.push(body);
        callRe.lastIndex = 0;
        let cm;
        while ((cm = callRe.exec(body)) !== null) {
          const callee = cm[1];
          if (!visited.has(callee) && fnBodies.has(callee)) {
            queue.push(callee);
          }
        }
      }
      return chunks.join("\n");
    };
    const parseWgslBindGroups = (wgslList, { excludeGroup = null } = {}) => {
      const groups = new Map();
      const addBinding = (g, b, varName, typeStr, reachableCode) => {
        if (excludeGroup !== null && g === excludeGroup) return;
        if (!new RegExp(`\\b${varName}\\b`).test(reachableCode)) return;
        let map = groups.get(g);
        if (!map) {
          map = new Map();
          groups.set(g, map);
        }
        const t = typeStr.trim();
        let spec;
        if (t.startsWith("sampler_comparison")) {
          spec = { kind: "comparisonSampler" };
        } else if (t.startsWith("sampler")) {
          spec = { kind: "sampler" };
        } else if (t.startsWith("texture_storage_1d")) {
          spec = { kind: "storageTexture", dim: "1d" };
        } else if (t.startsWith("texture_storage_2d_array")) {
          spec = { kind: "storageTexture", dim: "2d-array" };
        } else if (t.startsWith("texture_storage_2d")) {
          spec = { kind: "storageTexture", dim: "2d" };
        } else if (t.startsWith("texture_storage_3d")) {
          spec = { kind: "storageTexture", dim: "3d" };
        } else if (t.startsWith("texture_1d")) {
          spec = { kind: "texture", dim: "1d" };
        } else if (t.startsWith("texture_cube_array")) {
          spec = { kind: "texture", dim: "cube-array" };
        } else if (t.startsWith("texture_cube")) {
          spec = { kind: "texture", dim: "cube" };
        } else if (t.startsWith("texture_2d_array") || t.startsWith("texture_depth_2d_array")) {
          spec = { kind: "texture", dim: "2d-array" };
        } else if (t.startsWith("texture_3d")) {
          spec = { kind: "texture", dim: "3d" };
        } else if (t.startsWith("texture_")) {
          spec = { kind: "texture", dim: "2d" };
        } else {
          spec = { kind: "buffer" };
        }
        map.set(b, spec);
      };
      const reGB = /@group\s*\(\s*(\d+)\s*\)\s*@binding\s*\(\s*(\d+)\s*\)\s*var(?:<[^>]*>)?\s+([A-Za-z_]\w*)\s*:\s*([^;=]+)/g;
      const reBG = /@binding\s*\(\s*(\d+)\s*\)\s*@group\s*\(\s*(\d+)\s*\)\s*var(?:<[^>]*>)?\s+([A-Za-z_]\w*)\s*:\s*([^;=]+)/g;
      for (const wgsl of wgslList) {
        if (typeof wgsl !== "string" || !wgsl) continue;
        const reachableCode = collectReachableWgslCode(wgsl);
        reGB.lastIndex = 0;
        reBG.lastIndex = 0;
        let m;
        while ((m = reGB.exec(wgsl)) !== null) addBinding(Number(m[1]), Number(m[2]), m[3], m[4], reachableCode);
        while ((m = reBG.exec(wgsl)) !== null) addBinding(Number(m[2]), Number(m[1]), m[3], m[4], reachableCode);
      }
      return groups;
    };

    const getDummyTextureView = (dim = "2d", isStorage = false) => {
      if (!state.dummyTexViews) state.dummyTexViews = new Map();
      if (!state.dummyTextures) state.dummyTextures = [];
      const key = `${dim}:${isStorage ? 1 : 0}`;
      let view = state.dummyTexViews.get(key);
      if (view) return view;
      if (typeof device.createTexture !== "function") return null;
      const texDim = dim === "1d" ? "1d" : dim === "3d" ? "3d" : "2d";
      const layers = dim === "cube" ? 6 : 1;
      const isIdentity1d = dim === "1d" && !isStorage;
      const texW = isIdentity1d ? 256 : 1;
      const tex = device.createTexture({
        size: [texW, 1, layers],
        dimension: texDim,
        format: "rgba8unorm",
        usage: 0x04 | (isStorage ? 0x08 : 0) | (isIdentity1d ? 0x02 : 0),
      });
      if (isIdentity1d && typeof device.queue?.writeTexture === "function") {
        const ramp = new Uint8Array(256 * 4);
        for (let i = 0; i < 256; i++) {
          ramp[i * 4 + 0] = i;
          ramp[i * 4 + 1] = i;
          ramp[i * 4 + 2] = i;
          ramp[i * 4 + 3] = 255;
        }
        try {
          device.queue.writeTexture({ texture: tex }, ramp, { bytesPerRow: 256 * 4, rowsPerImage: 1 }, [256, 1, 1]);
        } catch {}
      }
      state.dummyTextures.push(tex);
      try {
        view = tex.createView({ dimension: dim });
      } catch {
        view = tex.createView?.() ?? null;
      }
      if (view) state.dummyTexViews.set(key, view);
      return view;
    };

    const getDummySampler = () => {
      if (!state.dummySampler && typeof device.createSampler === "function") {
        state.dummySampler = device.createSampler({});
      }
      return state.dummySampler ?? null;
    };

    const getDummyComparisonSampler = () => {
      if (!state.dummyComparisonSampler && typeof device.createSampler === "function") {
        state.dummyComparisonSampler = device.createSampler({ compare: "less" });
      }
      return state.dummyComparisonSampler ?? null;
    };

    const getDummyBuffer = () => {
      if (!state.dummyBuffer && typeof device.createBuffer === "function") {
        state.dummyBuffer = device.createBuffer({
          size: 4096,
          usage: 0x20 | 0x40 | 0x80 | 0x08, // VERTEX | UNIFORM | STORAGE | COPY_DST
        });
      }
      return state.dummyBuffer ?? null;
    };

    const getCachedBindGroupLayout = (pipeline, groupIndex) => {
      if (typeof pipeline?.getBindGroupLayout !== "function") return null;
      let layout = pipeline.__fexBglCache?.get(groupIndex) ?? null;
      if (!layout) {
        try {
          layout = pipeline.getBindGroupLayout(groupIndex);
          if (layout) {
            if (!pipeline.__fexBglCache) {
              pipeline.__fexBglCache = new Map();
            }
            pipeline.__fexBglCache.set(groupIndex, layout);
          }
        } catch {
          layout = null;
        }
      }
      return layout;
    };
    const bindPushConstantsIfNeeded = (pass, pipelineEntry) => {
      const pushGroup = pipelineEntry?.pushConstantGroup;
      const activePipe =
        pass === renderPass && activeGraphicsPipeline ? activeGraphicsPipeline : pipelineEntry?.pipeline;
      if (
        !pass ||
        pushGroup === null ||
        pushGroup === undefined ||
        typeof device.createBindGroup !== "function" ||
        typeof activePipe?.getBindGroupLayout !== "function"
      ) {
        return;
      }
      const buf = getPushBuffer(pushSlotIndex);
      let perSlot = state.pushConstantBindGroups.get(activePipe);
      if (!perSlot) {
        perSlot = new Map();
        state.pushConstantBindGroups.set(activePipe, perSlot);
      }
      const key = (pushSlotIndex << 4) | (pushGroup & 0xf);
      let bg = perSlot.get(key);
      if (bg) {
        state.stats.bindGroupCacheHits++;
      } else {
        const layout = getCachedBindGroupLayout(activePipe, pushGroup);
        if (!layout) return;
        bg = device.createBindGroup({
          layout,
          entries: [{ binding: 0, resource: { buffer: buf } }],
        });
        perSlot.set(key, bg);
      }
      if (pass === renderPass || pass === computePass) {
        const bgMap = pass === renderPass ? passLastBindGroups : computeLastBindGroups;
        const cached = bgMap.get(pushGroup);
        if (cached) {
          if (cached.obj === bg && cached.dynOff === null) {
            return;
          }
          cached.obj = bg;
          cached.dynOff = null;
        } else {
          bgMap.set(pushGroup, { obj: bg, dynOff: null });
        }
      }
      pass.setBindGroup(pushGroup, bg);
    };
    const buildBufferResource = (gpuBuf, e) => {
      let offset = Math.max(0, e.offset || 0);
      const rawRange = e.range;
      const hasSizedBuf = typeof gpuBuf.size === "number" && gpuBuf.size > 0;
      if (e.isStorage) {
        offset = offset & ~3;
        if (hasSizedBuf && offset >= gpuBuf.size) {
          offset = Math.max(0, (gpuBuf.size - 4) & ~3);
        }
      }
      if (rawRange > 0 && rawRange !== 0xffffffff && Number.isSafeInteger(rawRange)) {
        let size = hasSizedBuf ? Math.max(0, Math.min(rawRange, gpuBuf.size - offset)) : rawRange;
        if (e.isStorage) {
          size = size & ~3;
          if (size === 0 && (!hasSizedBuf || gpuBuf.size - offset >= 4)) size = 4;
        }
        if (size > 0) return { buffer: gpuBuf, offset, size };
      } else if (e.isStorage && hasSizedBuf) {
        const avail = Math.max(0, (gpuBuf.size - offset) & ~3);
        if (avail > 0) return { buffer: gpuBuf, offset, size: avail };
      }
      return { buffer: gpuBuf, offset };
    };
    const applyDescriptorSetToPass = (
      targetPass,
      targetPipeline,
      activeEntry,
      isCompute,
      setIndex,
      bg,
      flags,
      dynamicOffset,
    ) => {
      if (!targetPass || !bg) return;
      if (
        !isCompute &&
        activeEntry?.pushConstantGroup !== null &&
        activeEntry?.pushConstantGroup !== undefined &&
        setIndex === activeEntry.pushConstantGroup
      ) {
        return;
      }
      let boundObj = bg;
      if (typeof device.createBindGroup === "function") {
        if (typeof targetPipeline?.getBindGroupLayout !== "function") {
          return;
        }
        const bgHasRttConflict = () => {
          if (activeRenderPassImageIds.length === 0 || !bg.texImageIds) {
            return false;
          }
          for (let i = 0; i < bg.texImageIds.length; i++) {
            if (activeRenderPassImageIds.includes(bg.texImageIds[i])) {
              return true;
            }
          }
          return false;
        };
        const canUseFastBgCache = isCompute || !bgHasRttConflict();
        if (
          canUseFastBgCache &&
          bg.lastPipeline === targetPipeline &&
          bg.lastSetIndex === setIndex &&
          bg.lastGpuBindGroup
        ) {
          boundObj = bg.lastGpuBindGroup;
          state.stats.bindGroupCacheHits++;
        } else {
          let perSet = bg.gpuBindGroups.get(targetPipeline);
          if (!perSet) {
            perSet = new Map();
            bg.gpuBindGroups.set(targetPipeline, perSet);
          }
          let hadRttConflict = false;
          boundObj = canUseFastBgCache ? perSet.get(setIndex) : null;
          if (boundObj) {
            state.stats.bindGroupCacheHits++;
          } else {
            const layout = getCachedBindGroupLayout(targetPipeline, setIndex);
            if (!layout) {
              return;
            }
            const entries = [];
            const sigParts = [`${setIndex}:${isCompute ? "c" : "g"}`];
            const expectedSet = activeEntry?.expectedBindGroups?.get(setIndex);
            if (expectedSet && expectedSet.size > 0) {
              let sortedBindings = expectedSet.__sortedBindings;
              if (!sortedBindings) {
                sortedBindings = [...expectedSet.keys()].sort((a, b) => a - b);
                expectedSet.__sortedBindings = sortedBindings;
              }
              sigParts.push("exp:" + sortedBindings.join(","));
              for (const binding of sortedBindings) {
                const spec = expectedSet.get(binding);
                const e = bg.entriesByBinding?.get(binding);
                if (spec.kind === "sampler" || spec.kind === "comparisonSampler") {
                  const isCmp = spec.kind === "comparisonSampler";
                  const hasSmp = e?.kind === "sampler" && state.samplers.has(e.samplerId);
                  const cmpMatches = hasSmp && isCmp === state.comparisonSamplers.has(e.samplerId);
                  const smp =
                    (cmpMatches ? state.samplers.get(e.samplerId) : null) ??
                    (isCmp ? getDummyComparisonSampler() : getDummySampler());
                  if (smp) {
                    entries.push({ binding, resource: smp });
                    sigParts.push(`${binding}:${isCmp ? "sc" : "s"}:${cmpMatches ? e.samplerId : "dummy"}`);
                  }
                } else if (spec.kind === "texture" || spec.kind === "storageTexture") {
                  const isStorage = spec.kind === "storageTexture";
                  const rawViewId =
                    e && (e.kind === "textureView" || e.kind === "storageTextureView") ? e.viewId : 0;
                  const viewImgId = rawViewId ? state.imageViewMeta.get(rawViewId)?.imageId : 0;
                  const rttConflict =
                    !isCompute &&
                    rawViewId &&
                    activeRenderPassImageIds.length > 0 &&
                    (activeRenderPassImageIds.includes(rawViewId) ||
                      (viewImgId && activeRenderPassImageIds.includes(viewImgId)));
                  if (rttConflict) hadRttConflict = true;
                  const realView = !rttConflict && rawViewId ? resolveImageView(rawViewId) : null;
                  const view = realView ?? getDummyTextureView(spec.dim, isStorage);
                  if (view) {
                    entries.push({ binding, resource: view });
                    sigParts.push(`${binding}:v:${realView ? e.viewId : `dummy-${spec.dim}`}`);
                  }
                } else {
                  const gpuBuf = e && e.kind === "buffer" ? state.buffers.get(e.bufferId) : null;
                  if (gpuBuf) {
                    const resource = buildBufferResource(gpuBuf, e);
                    entries.push({ binding, resource });
                    sigParts.push(`${binding}:b:${e.bufferId}:${resource.offset}:${resource.size ?? 0}`);
                  } else {
                    const dummyBuf = getDummyBuffer();
                    if (dummyBuf) {
                      entries.push({ binding, resource: { buffer: dummyBuf, offset: 0, size: 256 } });
                      sigParts.push(`${binding}:b:dummy`);
                    }
                  }
                }
              }
            } else if (activeEntry?.hasWgslBindGroupInfo) {
              sigParts.push("exp:empty");
            } else if (bg.entriesByBinding?.size > 0) {
              for (const e of bg.entriesByBinding.values()) {
                if (e.kind === "textureView" || e.kind === "storageTextureView") {
                  const view = resolveImageView(e.viewId);
                  if (view) {
                    entries.push({ binding: e.binding, resource: view });
                    sigParts.push(`${e.binding}:v:${e.viewId}`);
                  }
                } else if (e.kind === "sampler") {
                  const smp = state.samplers.get(e.samplerId) ?? getDummySampler();
                  if (smp) {
                    entries.push({ binding: e.binding, resource: smp });
                    sigParts.push(`${e.binding}:s:${state.samplers.has(e.samplerId) ? e.samplerId : "dummy"}`);
                  }
                } else {
                  const gpuBuf = state.buffers.get(e.bufferId);
                  if (gpuBuf) {
                    const resource = buildBufferResource(gpuBuf, e);
                    entries.push({ binding: e.binding, resource });
                    sigParts.push(`${e.binding}:b:${e.bufferId}:${resource.offset}:${resource.size ?? 0}`);
                  }
                }
              }
            }
            const layoutKey =
              layout && typeof layout === "object"
                ? `l${getBglObjId(layout)}`
                : `p${getPipelineObjId(targetPipeline)}:${layout?.__id ?? ""}`;
            const bgSig = `${sigParts.join("|")}@${layoutKey}`;
            boundObj = state.bindGroupCache.get(bgSig);
            if (boundObj) {
              state.stats.bindGroupCacheHits++;
            } else {
              try {
                boundObj = device.createBindGroup({ layout, entries });
                cacheSetBounded(state.bindGroupCache, bgSig, boundObj, MAX_BIND_GROUP_CACHE);
              } catch (err) {
                console.warn("[fex-webgpu] createBindGroup failed:", err?.message || String(err));
                return;
              }
            }
            if (!hadRttConflict) {
              perSet.set(setIndex, boundObj);
            }
            if ((debugTrace || globalThis.__fexGpuTrace) && state.stats.swapchainPresents < 1) {
              logGpuTrace(`bg pipe=${activeEntry?.pipelineId ?? 0} set=${setIndex} sig=${sigParts.join("|")}`);
            }
          }
          if (!hadRttConflict) {
            bg.lastPipeline = targetPipeline;
            bg.lastSetIndex = setIndex;
            bg.lastGpuBindGroup = boundObj;
          }
        }
      } else if ((bg.entriesByBinding?.size ?? 0) === 0 && typeof device.createBindGroup === "function") {
        return;
      }
      const hasDyn = (flags & 2) !== 0;
      let dynOff = null;
      if (hasDyn) {
        const rawDyn =
          Number.isFinite(dynamicOffset) && dynamicOffset >= 0
            ? (Math.floor(dynamicOffset) >>> 0)
            : 0;
        let align = bg.dynAlign ?? 4;
        let maxDyn = bg.dynMaxOffset ?? Infinity;
        if (bg.dynAlign === undefined && bg.entriesByBinding instanceof Map) {
          for (const e of bg.entriesByBinding.values()) {
            if (e?.kind !== "buffer") continue;
            const limitAlign = e.isStorage
              ? device.limits?.minStorageBufferOffsetAlignment
              : device.limits?.minUniformBufferOffsetAlignment;
            if (Number.isFinite(limitAlign) && limitAlign > align) align = limitAlign;
            const bufSize = state.bufferSizes.get(e.bufferId) || 0;
            if (bufSize > 0) {
              const baseOff = Math.max(0, e.offset || 0);
              const reqSize = e.range > 0 && e.range !== 0xffffffff ? e.range : 4;
              const avail = Math.max(0, bufSize - baseOff - reqSize);
              if (avail < maxDyn) maxDyn = avail;
            }
          }
        }
        const clamped = Number.isFinite(maxDyn) ? Math.min(rawDyn, maxDyn) : rawDyn;
        dynOff = Math.floor(clamped / align) * align;
      }
      if (targetPass === renderPass || targetPass === computePass) {
        const isRender = targetPass === renderPass;
        const bgMap = isRender ? passLastBindGroups : computeLastBindGroups;
        const cached = bgMap.get(setIndex);
        if (cached) {
          if (cached.obj === boundObj && cached.dynOff === dynOff) {
            return;
          }
          cached.obj = boundObj;
          cached.dynOff = dynOff;
        } else {
          bgMap.set(setIndex, getPassBgRec(isRender ? passBgPool : computeBgPool, setIndex, boundObj, dynOff));
        }
      }
      if (hasDyn) {
        dynOffsetScratch[0] = dynOff;
        targetPass.setBindGroup(setIndex, boundObj, dynOffsetScratch);
      } else {
        targetPass.setBindGroup(setIndex, boundObj);
      }
    };
    const onGraphicsPipelineChanged = (pass, entry, nextPipe) => {
      pass.setPipeline(nextPipe);
      activeGraphicsPipeline = nextPipe;
      if (pass === renderPass) {
        passLastPipeline = nextPipe;
        passLastBindGroups.clear();
      }
      bindPushConstantsIfNeeded(pass, entry);
      if (pass === renderPass && passBoundDescriptorSets.size > 0) {
        for (const [setIndex, rec] of passBoundDescriptorSets.entries()) {
          applyDescriptorSetToPass(
            pass,
            nextPipe,
            entry,
            false,
            setIndex,
            rec.bg,
            rec.flags,
            rec.dynamicOffset,
          );
        }
      }
    };
    const buildStageConstants = (wgsl, specEntries, stageMask) => {
      if (typeof wgsl !== "string" || !Array.isArray(specEntries) || specEntries.length === 0) {
        return undefined;
      }
      const declared = new Map();
      const re = /@id\s*\(\s*(\d+)\s*\)\s*override\s+\w+\s*:\s*(u32|i32|f32|bool)\b/g;
      let m;
      while ((m = re.exec(wgsl)) !== null) {
        declared.set(Number(m[1]), m[2]);
      }
      if (declared.size === 0) return undefined;
      const out = {};
      const f32View = state.specF32View;
      let count = 0;
      for (const e of specEntries) {
        if ((e.stageBits & stageMask) === 0) continue;
        const ty = declared.get(e.constantId);
        if (!ty) continue;
        if (ty === "f32") {
          f32View.setUint32(0, e.valueU32 >>> 0, true);
          const f = f32View.getFloat32(0, true);
          if (!Number.isFinite(f)) continue;
          out[e.constantId] = f;
        } else if (ty === "i32") {
          out[e.constantId] = e.valueU32 | 0;
        } else if (ty === "bool") {
          out[e.constantId] = (e.valueU32 >>> 0) !== 0 ? 1 : 0;
        } else {
          out[e.constantId] = e.valueU32 >>> 0;
        }
        count++;
      }
      return count > 0 ? out : undefined;
    };
    const resolveDynamicGraphicsPipeline = (pass, entry) => {
      if (!pass || !entry || !entry.pipelineDesc) return entry?.pipeline;
      if (entry._dynEpoch === dynamicStateEpoch && entry._dynPipeline) {
        const cached = entry._dynPipeline;
        if (cached !== entry.pipeline) state.stats.pipelineCacheHits++;
        if (activeGraphicsPipeline !== cached || (pass === renderPass && passLastPipeline !== cached)) {
          onGraphicsPipelineChanged(pass, entry, cached);
        }
        return cached;
      }
      const needsFormatOverride = Boolean(
        activeRenderPassFormat && entry.colorFormat && activeRenderPassFormat !== entry.colorFormat,
      );
      const baseTargets = entry.pipelineDesc.fragment?.targets;
      const mrtTargetsMismatch = Boolean(
        activeRenderPassFormats !== null &&
          baseTargets &&
          (baseTargets.length !== activeRenderPassFormats.length ||
            baseTargets.some((t, i) => t && activeRenderPassFormats[i] && t.format !== activeRenderPassFormats[i])),
      );
      const baseSampleCount = entry.pipelineDesc.multisample?.count || 1;
      const needsSampleCountOverride = activeRenderPassSampleCount !== baseSampleCount;
      const hasDynamicStrides = Boolean(
        dynamicState.vertexStrides &&
          dynamicState.vertexStrides.size > 0 &&
          entry.pipelineDesc.vertex?.buffers?.length > 0,
      );
      const negViewportY = Boolean(cmdViewport && cmdViewport.height < 0 && entry.vsWgsl);
      let unnormKey = "";
      if (state.unnormalizedSamplers.size > 0 && passBoundDescriptorSets.size > 0) {
        unnormSetBindingsScratch.clear();
        for (const [setIndex, rec] of passBoundDescriptorSets.entries()) {
          const entries = rec.bg?.entriesByBinding;
          if (!entries) continue;
          for (const e of entries.values()) {
            if (e.kind === "sampler" && state.unnormalizedSamplers.has(e.samplerId)) {
              unnormSetBindingsScratch.add(`${setIndex}:${e.binding}`);
            }
          }
        }
        if (unnormSetBindingsScratch.size > 0) {
          unnormKey = [...unnormSetBindingsScratch].sort().join(",");
        }
      }
      const passHasDepth = !activeRenderPassDesc || Boolean(activeRenderPassDesc.depthStencilAttachment);
      const stripDepthForColorPass = !passHasDepth && Boolean(entry.pipelineDesc.depthStencil);
      const needsDepthAddForPass = Boolean(
        activeRenderPassDesc?.depthStencilAttachment && !entry.pipelineDesc.depthStencil,
      );
      const needsDepthFormatOverride = Boolean(
        passHasDepth &&
          activeRenderPassDepthFormat &&
          entry.pipelineDesc.depthStencil &&
          entry.pipelineDesc.depthStencil.format !== activeRenderPassDepthFormat,
      );
      const activeTopology = dynamicState.topology ?? entry.pipelineDesc.primitive?.topology ?? "triangle-list";
      const isStripTopo = activeTopology === "triangle-strip" || activeTopology === "line-strip";
      const stripIndexFmt =
        isStripTopo && cmdBoundIndexBuffer.buf && cmdBoundIndexBuffer.indexFormat
          ? cmdBoundIndexBuffer.indexFormat
          : "";
      const needsStripIndexOverride = Boolean(
        stripIndexFmt && entry.pipelineDesc.primitive?.stripIndexFormat !== stripIndexFmt,
      );
      const hasOverride =
        needsFormatOverride ||
        mrtTargetsMismatch ||
        needsSampleCountOverride ||
        needsDepthFormatOverride ||
        needsDepthAddForPass ||
        needsStripIndexOverride ||
        hasDynamicStrides ||
        negViewportY ||
        stripDepthForColorPass ||
        unnormKey !== "" ||
        dynamicState.cullMode !== null ||
        dynamicState.frontFace !== null ||
        dynamicState.topology !== null ||
        dynamicState.depthTestEnable !== null ||
        dynamicState.depthWriteEnable !== null ||
        dynamicState.depthCompare !== null ||
        dynamicState.stencilTestEnable !== null ||
        dynamicState.blendEnable !== null ||
        dynamicState.colorWriteMask !== null ||
        Boolean(state.depthBias && entry.pipelineDesc.depthStencil);
      if (!hasOverride) {
        entry._dynEpoch = dynamicStateEpoch;
        entry._dynPipeline = entry.pipeline;
        if (activeGraphicsPipeline !== entry.pipeline || (pass === renderPass && passLastPipeline !== entry.pipeline)) {
          onGraphicsPipelineChanged(pass, entry, entry.pipeline);
        }
        return entry.pipeline;
      }
      let strideKey = "";
      if (hasDynamicStrides) {
        if (dynamicState.vertexStrides.size === 1) {
          const only = dynamicState.vertexStrides.entries().next().value;
          strideKey = only && entry.pipelineDesc.vertex.buffers[only[0]] ? `${only[0]}:${only[1]}` : "";
        } else {
          const parts = [];
          for (const [slot, stride] of [...dynamicState.vertexStrides.entries()].sort((a, b) => a[0] - b[0])) {
            if (entry.pipelineDesc.vertex.buffers[slot]) {
              parts.push(`${slot}:${stride}`);
            }
          }
          strideKey = parts.join(",");
        }
      }
      const mrtKey = mrtTargetsMismatch ? activeRenderPassFormats.join(",") : "";
      const scKey = needsSampleCountOverride ? String(activeRenderPassSampleCount) : "";
      const dbKey = state.depthBias
        ? `${state.depthBias.constant}:${state.depthBias.clamp}:${state.depthBias.slope}`
        : "";
      const key = `${needsFormatOverride ? activeRenderPassFormat : ""}|${mrtKey}|${scKey}|${needsDepthFormatOverride || needsDepthAddForPass ? (activeRenderPassDepthFormat || "depth24plus") : ""}|da:${needsDepthAddForPass ? 1 : 0}|${dynamicState.cullMode}|${dynamicState.frontFace}|${dynamicState.topology}|${stripIndexFmt}|${passHasDepth ? dynamicState.depthTestEnable : "nodepth"}|${dynamicState.depthWriteEnable}|${dynamicState.depthCompare}|${dynamicState.stencilTestEnable}|be:${dynamicState.blendEnable}|wm:${dynamicState.colorWriteMask}|db:${dbKey}|vs:${strideKey}|ny:${negViewportY ? 1 : 0}|un:${unnormKey}`;
      let variant = entry.variants.get(key);
      if (variant) {
        state.stats.pipelineCacheHits++;
      } else {
        const base = entry.pipelineDesc;
        const prim = { ...(base.primitive || {}) };
        if (dynamicState.cullMode !== null) prim.cullMode = dynamicState.cullMode;
        if (dynamicState.frontFace !== null) prim.frontFace = dynamicState.frontFace;
        if (dynamicState.topology !== null) prim.topology = dynamicState.topology;
        if (stripIndexFmt) {
          prim.stripIndexFormat = stripIndexFmt;
        } else {
          delete prim.stripIndexFormat;
        }
        let depthStencil = base.depthStencil ? { ...base.depthStencil } : undefined;
        if (!passHasDepth) {
          depthStencil = undefined;
        } else {
          const effDepthTest =
            dynamicState.depthTestEnable !== null ? dynamicState.depthTestEnable : Boolean(entry.depthEnable);
          if (!effDepthTest) {
            const fmt = activeRenderPassDepthFormat || base.depthStencil?.format || "depth24plus";
            const hasStencilFmt = fmt.endsWith("-stencil8") || fmt === "stencil8";
            const stencilFields =
              hasStencilFmt && base.depthStencil && (base.depthStencil.stencilFront || base.depthStencil.stencilBack)
                ? {
                    ...(base.depthStencil.stencilFront ? { stencilFront: base.depthStencil.stencilFront } : {}),
                    ...(base.depthStencil.stencilBack ? { stencilBack: base.depthStencil.stencilBack } : {}),
                    ...(base.depthStencil.stencilReadMask !== undefined
                      ? { stencilReadMask: base.depthStencil.stencilReadMask }
                      : {}),
                    ...(base.depthStencil.stencilWriteMask !== undefined
                      ? { stencilWriteMask: base.depthStencil.stencilWriteMask }
                      : {}),
                  }
                : {};
            depthStencil = {
              format: fmt,
              depthWriteEnabled: false,
              depthCompare: "always",
              ...stencilFields,
            };
          } else {
            depthStencil = depthStencil || {
              format: activeRenderPassDepthFormat || "depth24plus",
              depthWriteEnabled: true,
              depthCompare: "less-equal",
            };
            if (needsDepthFormatOverride) {
              depthStencil.format = activeRenderPassDepthFormat;
              if (!depthStencil.format.endsWith("-stencil8") && depthStencil.format !== "stencil8") {
                delete depthStencil.stencilFront;
                delete depthStencil.stencilBack;
                delete depthStencil.stencilReadMask;
                delete depthStencil.stencilWriteMask;
              }
            }
            if (dynamicState.depthWriteEnable !== null) {
              depthStencil.depthWriteEnabled = dynamicState.depthWriteEnable;
            }
            if (dynamicState.depthCompare !== null) {
              depthStencil.depthCompare = dynamicState.depthCompare;
            }
          }
        }
        const primTopo = prim.topology || "triangle-list";
        const isTriTopo = primTopo === "triangle-list" || primTopo === "triangle-strip";
        if (depthStencil && state.depthBias && isTriTopo) {
          depthStencil.depthBias = Math.round(state.depthBias.constant);
          depthStencil.depthBiasClamp = state.depthBias.clamp;
          depthStencil.depthBiasSlopeScale = state.depthBias.slope;
        } else if (depthStencil && !isTriTopo) {
          delete depthStencil.depthBias;
          delete depthStencil.depthBiasClamp;
          delete depthStencil.depthBiasSlopeScale;
        }
        const isIntTarget = Boolean(activeRenderPassFormat && /(?:uint|sint)$/.test(activeRenderPassFormat));
        const applyTargetDynOverrides = (t, targetFmt) => {
          if (!t) return null;
          let next = { ...t, ...(targetFmt ? { format: targetFmt } : {}) };
          const fmtToCheck = next.format || activeRenderPassFormat || "";
          const isInt = /(?:uint|sint)$/.test(fmtToCheck);
          const isUnblendableFloat =
            /^(?:r|rg|rgba)32float$/.test(fmtToCheck) &&
            !device.features?.has?.("float32-blendable");
          if (isInt || isUnblendableFloat || dynamicState.blendEnable === false) {
            delete next.blend;
          } else if (dynamicState.blendEnable === true && !next.blend) {
            next.blend = DEFAULT_ALPHA_BLEND;
          }
          if (dynamicState.colorWriteMask !== null) {
            if (dynamicState.colorWriteMask === 0xf) delete next.writeMask;
            else next.writeMask = dynamicState.colorWriteMask;
          }
          return next;
        };
        let fragment = base.fragment;
        if (mrtTargetsMismatch && base.fragment?.targets) {
          if (activeRenderPassFormats.length === 0) {
            fragment = undefined;
          } else {
            fragment = {
              ...base.fragment,
              targets: activeRenderPassFormats.map((fmt, i) => {
                if (!fmt) return null;
                const tpl = base.fragment.targets[i] ?? base.fragment.targets[0] ?? { format: fmt };
                return applyTargetDynOverrides(tpl, fmt);
              }),
            };
          }
        } else if (
          (needsFormatOverride ||
            dynamicState.blendEnable !== null ||
            dynamicState.colorWriteMask !== null) &&
          base.fragment?.targets
        ) {
          fragment = {
            ...base.fragment,
            targets: base.fragment.targets.map((t) =>
              applyTargetDynOverrides(t, needsFormatOverride ? activeRenderPassFormat : null),
            ),
          };
        }
        let vertex =
          hasDynamicStrides && base.vertex?.buffers
            ? {
                ...base.vertex,
                buffers: base.vertex.buffers.map((b, slot) =>
                  b && dynamicState.vertexStrides.has(slot)
                    ? { ...b, arrayStride: dynamicState.vertexStrides.get(slot) }
                    : b,
                ),
              }
            : base.vertex;
        let activeVsWgsl = entry.vsWgsl;
        if (negViewportY && vertex) {
          const unflipped = unflipVertexPositionY(entry.vsWgsl);
          if (unflipped && typeof device.createShaderModule === "function") {
            activeVsWgsl = unflipped;
            let unflippedMod = state.remappedShaderModules.get(unflipped);
            if (!unflippedMod) {
              unflippedMod = device.createShaderModule({ code: unflipped });
              cacheSetBounded(state.remappedShaderModules, unflipped, unflippedMod, MAX_REMAPPED_SHADER_CACHE);
            }
            vertex = { ...vertex, module: unflippedMod };
          }
        }
        if (unnormKey !== "" && typeof device.createShaderModule === "function") {
          if (fragment && entry.fsWgsl) {
            const patchedFs = normalizeUnnormalizedSamplersWgsl(entry.fsWgsl, unnormSetBindingsScratch);
            if (patchedFs) {
              let patchedFsMod = state.remappedShaderModules.get(patchedFs);
              if (!patchedFsMod) {
                patchedFsMod = device.createShaderModule({ code: patchedFs });
                cacheSetBounded(state.remappedShaderModules, patchedFs, patchedFsMod, MAX_REMAPPED_SHADER_CACHE);
              }
              fragment = { ...fragment, module: patchedFsMod };
            }
          }
          if (vertex && activeVsWgsl) {
            const patchedVs = normalizeUnnormalizedSamplersWgsl(activeVsWgsl, unnormSetBindingsScratch);
            if (patchedVs) {
              let patchedVsMod = state.remappedShaderModules.get(patchedVs);
              if (!patchedVsMod) {
                patchedVsMod = device.createShaderModule({ code: patchedVs });
                cacheSetBounded(state.remappedShaderModules, patchedVs, patchedVsMod, MAX_REMAPPED_SHADER_CACHE);
              }
              vertex = { ...vertex, module: patchedVsMod };
            }
          }
        }
        const variantDesc = {
          ...base,
          vertex,
          ...(fragment ? { fragment } : {}),
          primitive: prim,
          ...(depthStencil ? { depthStencil } : {}),
          ...(needsSampleCountOverride
            ? {
                multisample: {
                  ...(base.multisample || {}),
                  count: activeRenderPassSampleCount,
                  ...(activeRenderPassSampleCount <= 1 ? { alphaToCoverageEnabled: false } : {}),
                },
              }
            : {}),
        };
        if (!fragment) delete variantDesc.fragment;
        if (!depthStencil) delete variantDesc.depthStencil;
        variant = device.createRenderPipeline(variantDesc);
        cacheSetBounded(entry.variants, key, variant, MAX_PIPELINE_VARIANTS);
      }
      entry._dynEpoch = dynamicStateEpoch;
      entry._dynPipeline = variant;
      if (activeGraphicsPipeline !== variant || (pass === renderPass && passLastPipeline !== variant)) {
        onGraphicsPipelineChanged(pass, entry, variant);
      }
      return variant;
    };
    const syncComputePassState = (pass) => {
      if (!pass || !activeComputePipeline || !activeComputePipelineEntry) return;
      pass.setPipeline(activeComputePipeline);
      bindPushConstantsIfNeeded(pass, activeComputePipelineEntry);
      if (computeBoundDescriptorSets.size > 0) {
        for (const [setIndex, rec] of computeBoundDescriptorSets.entries()) {
          applyDescriptorSetToPass(
            pass,
            activeComputePipeline,
            activeComputePipelineEntry,
            true,
            setIndex,
            rec.bg,
            rec.flags,
            rec.dynamicOffset,
          );
        }
      }
    };
    const invalidateComputeStorageShadows = () => {
      if (state.bufferShadow.size === 0 || computeBoundDescriptorSets.size === 0) return;
      for (const rec of computeBoundDescriptorSets.values()) {
        const entries = rec?.bg?.entriesByBinding;
        if (!(entries instanceof Map)) continue;
        for (const e of entries.values()) {
          if (e?.isStorage && e.bufferId) state.bufferShadow.delete(e.bufferId);
        }
      }
    };
    const ensureCompute = () => {
      endRender();
      if (!computePass) {
        computePass = ensureEncoder().beginComputePass();
        didRecordEncoderWork = true;
        syncComputePassState(computePass);
      }
      return computePass;
    };

    const ensureDepthTexture = (width, height, sampleCount = 1) => {
      const w = Math.max(1, width | 0);
      const h = Math.max(1, height | 0);
      const sc = sampleCount > 1 ? sampleCount : 1;
      if (
        !state.depthTexture ||
        state.depthWidth !== w ||
        state.depthHeight !== h ||
        (state.depthSampleCount || 1) !== sc
      ) {
        state.depthTexture?.destroy?.();
        state.depthTextureView = null;
        state.depthTexture = device.createTexture({
          size: [w, h, 1],
          format: "depth24plus",
          usage: 0x0010, // GPUTextureUsage.RENDER_ATTACHMENT
          ...(sc > 1 ? { sampleCount: sc } : {}),
        });
        state.depthWidth = w;
        state.depthHeight = h;
        state.depthSampleCount = sc;
      }
      return state.depthTexture;
    };
    const ensureDepthView = (width, height, sampleCount = 1) => {
      const tex = ensureDepthTexture(width, height, sampleCount);
      if (!state.depthTextureView) {
        state.depthTextureView = tex.createView();
      }
      return state.depthTextureView;
    };

    const renderPassUsesDepth = (startIndex) => {
      for (let j = startIndex + 1; j < commands.length; j++) {
        const next = commands[j];
        if (
          next.type === WasmGpuVulkanOpcode.VK_CMD_END_RENDER_PASS ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_END_RENDERING ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS_MRT ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDERING ||
          next.type === WasmGpuVulkanOpcode.VK_QUEUE_SUBMIT ||
          next.type === WasmGpuVulkanOpcode.VK_QUEUE_PRESENT
        ) {
          break;
        }
        if (next.type === WasmGpuVulkanOpcode.VK_CMD_BIND_PIPELINE && next.bindPoint !== 1) {
          if (getPipelineFast(next.pipelineId)?.depthEnable) return true;
        }
      }
      return false;
    };

    const renderPassOcclusionQuerySet = (startIndex) => {
      if (state.queryPools.size === 0) return null;
      for (let j = startIndex + 1; j < commands.length; j++) {
        const next = commands[j];
        if (
          next.type === WasmGpuVulkanOpcode.VK_CMD_END_RENDER_PASS ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_END_RENDERING ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS_MRT ||
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDERING ||
          next.type === WasmGpuVulkanOpcode.VK_QUEUE_SUBMIT ||
          next.type === WasmGpuVulkanOpcode.VK_QUEUE_PRESENT
        ) {
          break;
        }
        if (
          next.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_QUERY ||
          (next.type === WasmGpuVulkanOpcode.VK_CMD_QUERY_OP && next.opKind === 4)
        ) {
          const p = state.queryPools.get(next.poolId);
          if (p && p.type === 0 && p.querySet) return p.querySet;
        }
      }
      return null;
    };

    let activeRenderPassWidth = canvas?.width || 256;
    let activeRenderPassHeight = canvas?.height || 256;

    const compatibleViewFormats = (texFormat) => {
      if (texFormat === "bgra8unorm") return ["bgra8unorm-srgb"];
      if (texFormat === "bgra8unorm-srgb") return ["bgra8unorm"];
      if (texFormat === "rgba8unorm") return ["rgba8unorm-srgb"];
      if (texFormat === "rgba8unorm-srgb") return ["rgba8unorm"];
      if (texFormat === "bc1-rgba-unorm") return ["bc1-rgba-unorm-srgb"];
      if (texFormat === "bc1-rgba-unorm-srgb") return ["bc1-rgba-unorm"];
      if (texFormat === "bc2-rgba-unorm") return ["bc2-rgba-unorm-srgb"];
      if (texFormat === "bc2-rgba-unorm-srgb") return ["bc2-rgba-unorm"];
      if (texFormat === "bc3-rgba-unorm") return ["bc3-rgba-unorm-srgb"];
      if (texFormat === "bc3-rgba-unorm-srgb") return ["bc3-rgba-unorm"];
      if (texFormat === "bc7-rgba-unorm") return ["bc7-rgba-unorm-srgb"];
      if (texFormat === "bc7-rgba-unorm-srgb") return ["bc7-rgba-unorm"];
      return undefined;
    };

    const createTextureWithViewFormats = (desc) => {
      const vf = compatibleViewFormats(desc.format);
      if (vf) {
        try {
          return device.createTexture({ ...desc, viewFormats: vf });
        } catch {}
      }
      return device.createTexture(desc);
    };

    const markImageWritten = (imgId) => {
      if (!imgId) return;
      const meta = state.imageMeta.get(imgId);
      if (meta?.isSwapchainImage) {
        meta.dirty = true;
      }
    };

    const blitTextureToTarget = (
      srcImageId,
      srcTex,
      dstView,
      dstFmt,
      dstX,
      dstY,
      dstW,
      dstH,
      linear,
      uvRect = null,
    ) => {
      const srcFmt = state.imageMeta.get(srcImageId)?.format;
      if (
        !dstView ||
        (dstFmt && dstFmt.startsWith("depth")) ||
        (srcFmt && srcFmt.startsWith("depth")) ||
        typeof device.createShaderModule !== "function" ||
        typeof device.createSampler !== "function" ||
        typeof device.createBindGroup !== "function" ||
        typeof srcTex.createView !== "function"
      ) {
        return false;
      }
      const u0 = uvRect ? uvRect.u0 : 0.0;
      const v0 = uvRect ? uvRect.v0 : 0.0;
      const u1 = uvRect ? uvRect.u1 : 1.0;
      const v1 = uvRect ? uvRect.v1 : 1.0;
      const isDefaultUv = u0 === 0.0 && v0 === 0.0 && u1 === 1.0 && v1 === 1.0;
      const uvKey = isDefaultUv ? "" : `|${u0.toFixed(6)},${v0.toFixed(6)},${u1.toFixed(6)},${v1.toFixed(6)}`;
      const pipeKey = `${dstFmt}${uvKey}`;
      if (!state.blitPipelines) state.blitPipelines = new Map();
      if (!state.blitShaderModules) state.blitShaderModules = new Map();
      let blitPipeline = state.blitPipelines.get(pipeKey);
      if (!blitPipeline) {
        let blitShaderMod = isDefaultUv ? state.blitShaderModule : state.blitShaderModules.get(uvKey);
        if (!blitShaderMod) {
          const u2x = isDefaultUv ? "2.0" : (u0 + 2.0 * (u1 - u0)).toFixed(6);
          const v2y = isDefaultUv ? "-1.0" : (v1 - 2.0 * (v1 - v0)).toFixed(6);
          const u0s = isDefaultUv ? "0.0" : u0.toFixed(6);
          const v1s = isDefaultUv ? "1.0" : v1.toFixed(6);
          const blitWgsl = `
@group(0) @binding(0) var blitTex: texture_2d<f32>;
@group(0) @binding(1) var blitSmp: sampler;
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  var u = array<vec2<f32>, 3>(vec2<f32>(${u0s}, ${v1s}), vec2<f32>(${u2x}, ${v1s}), vec2<f32>(${u0s}, ${v2y}));
  var out: VsOut;
  out.pos = vec4<f32>(p[vid], 0.0, 1.0);
  out.uv = u[vid];
  return out;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return textureSample(blitTex, blitSmp, in.uv);
}`;
          blitShaderMod = device.createShaderModule({ code: blitWgsl });
          if (isDefaultUv) state.blitShaderModule = blitShaderMod;
          else state.blitShaderModules.set(uvKey, blitShaderMod);
        }
        blitPipeline = device.createRenderPipeline({
          layout: "auto",
          vertex: { module: blitShaderMod, entryPoint: "vs_main" },
          fragment: {
            module: blitShaderMod,
            entryPoint: "fs_main",
            targets: getCachedTargets(dstFmt),
          },
        });
        state.blitPipelines.set(pipeKey, blitPipeline);
      }
      const smpKey = linear ? "linear" : "nearest";
      if (!state.blitSamplers) state.blitSamplers = new Map();
      let smp = state.blitSamplers.get(smpKey);
      if (!smp) {
        smp = device.createSampler({ magFilter: smpKey, minFilter: smpKey });
        state.blitSamplers.set(smpKey, smp);
      }
      let blitBgl = state.blitBindGroupLayouts.get(dstFmt);
      if (!blitBgl) {
        blitBgl = blitPipeline.getBindGroupLayout(0);
        state.blitBindGroupLayouts.set(dstFmt, blitBgl);
      }
      const srcView = resolveImageView(srcImageId) ?? srcTex.createView();
      const srcViewId = state.imageViews.has(srcImageId) ? srcImageId : 0;
      const blitBgKey = `${dstFmt}|${getBglObjId(srcView)}|${smpKey}`;
      const cachedBlitBg = state.blitBindGroups.get(blitBgKey);
      let bg = cachedBlitBg?.bindGroup ?? cachedBlitBg;
      if (!bg) {
        bg = device.createBindGroup({
          layout: blitBgl,
          entries: [
            { binding: 0, resource: srcView },
            { binding: 1, resource: smp },
          ],
        });
        cacheSetBounded(
          state.blitBindGroups,
          blitBgKey,
          { bindGroup: bg, imageId: srcImageId, viewId: srcViewId },
          MAX_BIND_GROUP_CACHE,
        );
      } else {
        state.stats.bindGroupCacheHits++;
      }
      if (!dstView || !(dstW >= 1) || !(dstH >= 1)) return false;
      try {
        const pass = ensureEncoder().beginRenderPass({
          colorAttachments: [{ view: dstView, loadOp: "load", storeOp: "store" }],
        });
        pass.setPipeline(blitPipeline);
        pass.setViewport?.(dstX, dstY, dstW, dstH, 0, 1);
        pass.setScissorRect?.(dstX, dstY, dstW, dstH);
        pass.setBindGroup(0, bg);
        pass.draw(3, 1, 0, 0);
        pass.end();
        didRecordEncoderWork = true;
        return true;
      } catch {
        return false;
      }
    };

    for (let cmdIndex = 0; cmdIndex < commands.length; cmdIndex++) {
      const cmd = commands[cmdIndex];
      state.stats.packetsProcessed++;
      switch (cmd.type) {
        case WasmGpuVulkanOpcode.VK_CREATE_INSTANCE:
          state.instances.add(cmd.instanceId);
          break;
        case WasmGpuVulkanOpcode.VK_CREATE_DEVICE:
          state.devices.add(cmd.deviceId);
          break;
        case WasmGpuVulkanOpcode.VK_CREATE_SWAPCHAIN: {
          const prevSc = state.swapchains.get(cmd.swapchainId);
          if (prevSc) {
            prevSc.offscreenTex?.destroy?.();
            prevSc.presentCopyTex?.destroy?.();
            prevSc.depthTex?.destroy?.();
          }
          if (prevSc?.imageIds) {
            for (const oldId of prevSc.imageIds) {
              state.images.get(oldId)?.destroy?.();
              state.images.delete(oldId);
              state.imageMeta.delete(oldId);
              state.imageViews.delete(oldId);
              state.imageViewMeta.delete(oldId);
              if (state.mruImageId === oldId) {
                state.mruImageId = -1;
                state.mruImage = null;
              }
              if (state.mruImageViewId === oldId) {
                state.mruImageViewId = -1;
                state.mruImageView = null;
              }
            }
          }
          const scFormat = vkFormatToWebGpu(cmd.format, device) ?? format;
          const minImageCount = Math.max(2, Math.min(8, (cmd.minImageCount | 0) || 2));
          let configuredFormat = scFormat;
          let supportsCopyDst = true;
          const scEntry = {
            dispHandle: cmd.dispHandle,
            width: cmd.width,
            height: cmd.height,
            format: cmd.format,
            wgpuFormat: configuredFormat,
            supportsCopyDst,
            minImageCount,
            imageLayouts: new Array(minImageCount).fill(0),
            imageIds: [],
            lastPresentedImageIndex: -1,
          };
          state.swapchains.set(cmd.swapchainId, scEntry);
          if (state.mruSwapchainId === cmd.swapchainId) {
            state.mruSwapchainId = -1;
            state.mruSwapchain = null;
          }
          invalidateFrameSwapchain();
          state.activeSwapchainId = cmd.swapchainId;
          if (cmd.width > 0 && cmd.height > 0 && canvas) {
            if (canvas.width !== cmd.width || canvas.height !== cmd.height) {
              canvas.width = cmd.width;
              canvas.height = cmd.height;
            }
          }
          if (typeof canvasContext?.configure === "function") {
            const attempts = [
              { fmt: scFormat, usage: 0x10 | 0x01 | 0x02, copyDst: true },
              { fmt: scFormat, usage: null, copyDst: false },
            ];
            if (scFormat !== format) {
              attempts.push(
                { fmt: format, usage: 0x10 | 0x01 | 0x02, copyDst: true },
                { fmt: format, usage: null, copyDst: false },
              );
            }
            for (const attempt of attempts) {
              try {
                const desc =
                  attempt.usage !== null
                    ? { device, format: attempt.fmt, usage: attempt.usage, alphaMode: "opaque" }
                    : { device, format: attempt.fmt, alphaMode: "opaque" };
                canvasContext.configure(desc);
                configuredFormat = attempt.fmt;
                supportsCopyDst = attempt.copyDst;
                break;
              } catch {}
            }
            scEntry.wgpuFormat = configuredFormat;
            scEntry.supportsCopyDst = supportsCopyDst;
          }
          if (typeof device?.createTexture === "function") {
            const texW = Math.max(1, cmd.width || 256);
            const texH = Math.max(1, cmd.height || 256);
            for (let i = 0; i < minImageCount; i++) {
              const imgId = cmd.swapchainId + 1 + i;
              state.images.get(imgId)?.destroy?.();
              state.imageViews.delete(imgId);
              let scTex = null;
              for (const usage of [0x10 | 0x01 | 0x02 | 0x04, 0x10 | 0x01 | 0x02]) {
                try {
                  scTex = createTextureWithViewFormats({
                    size: [texW, texH, 1],
                    format: configuredFormat,
                    usage,
                  });
                  if (scTex) break;
                } catch {}
              }
              if (scTex) {
                state.images.set(imgId, scTex);
                state.imageMeta.set(imgId, {
                  width: texW,
                  height: texH,
                  format: configuredFormat,
                  vkFormat: cmd.format,
                  mipLevels: 1,
                  arrayLayers: 1,
                  isSwapchainImage: true,
                  dirty: false,
                });
                scEntry.imageIds.push(imgId);
              }
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_SHADER_MODULE: {
          try {
            const hash = hashSpirvWords(cmd.code);
            const cachedShader = state.shaderModuleCache.get(hash);
            if (cachedShader) {
              state.stats.shaderModuleCacheHits++;
              state.shaders.set(cmd.moduleId, cachedShader);
              break;
            }
            const compiled = compileSpirvToWgsl(cmd.code, {
              stageHint: cmd.stageHint,
              cache: wgslCache,
              precompiledWgsl,
              persistentCache,
              nagaCompile,
            });
            const module = device.createShaderModule({ code: compiled.wgsl });
            const shaderEntry = {
              module,
              wgsl: compiled.wgsl,
              hash: compiled.hash,
              pushConstantGroup: compiled.pushConstantGroup ?? null,
            };
            cacheSetBounded(state.shaderModuleCache, compiled.hash, shaderEntry, MAX_SHADER_CACHE);
            state.shaders.set(cmd.moduleId, shaderEntry);
          } catch (err) {
            state.shaders.delete(cmd.moduleId);
            state.stats.shaderModuleErrors++;
            console.warn(
              "[fex-webgpu] shader module compile failed:",
              cmd.moduleId,
              cmd.code?.byteLength ?? 0,
              err?.message || String(err),
            );
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_BUFFER: {
          const prev = state.buffers.get(cmd.bufferId);
          prev?.destroy?.();
          let usage = 0x0008 | 0x0004; // GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
          const vkUsage = cmd.usage | 0;
          if (vkUsage & 0x10) usage |= 0x0040; // UNIFORM
          if (vkUsage & 0x20) usage |= 0x0080; // STORAGE
          if (vkUsage & 0x40) usage |= 0x0010; // INDEX
          if (vkUsage & 0x80) usage |= 0x0020; // VERTEX
          if (vkUsage & 0x100) usage |= 0x0100; // INDIRECT
          if (usage === (0x0008 | 0x0004)) {
            usage = 0x0100 | 0x0080 | 0x0040 | 0x0020 | 0x0010 | 0x0008 | 0x0004;
          }
          const rawSize = Math.max(0, Number(cmd.sizeBytes) || 0);
          const alignedSize = Math.max(4, Math.ceil(rawSize / 4) * 4);
          const buf = device.createBuffer({
            size: alignedSize,
            usage,
          });
          state.buffers.set(cmd.bufferId, buf);
          state.mruBufferId = cmd.bufferId;
          state.mruBuffer = buf;
          state.bufferSizes.set(cmd.bufferId, alignedSize);
          state.bufferVkUsage.set(cmd.bufferId, vkUsage);
          state.bufferShadow.delete(cmd.bufferId);
          break;
        }
        case WasmGpuVulkanOpcode.VK_DESTROY_BUFFER:
          flushEncoder();
          destroyBufferState(cmd.bufferId);
          break;
        case WasmGpuVulkanOpcode.VK_DESTROY_IMAGE_VIEW:
          flushEncoder();
          destroyImageViewState(cmd.viewId);
          break;
        case WasmGpuVulkanOpcode.VK_DESTROY_IMAGE:
          flushEncoder();
          destroyImageState(cmd.imageId);
          break;
        case WasmGpuVulkanOpcode.VK_CMD_UPDATE_BUFFER:
        case WasmGpuVulkanOpcode.VK_UPLOAD_STAGING: {
          const buf = getBufferFast(cmd.bufferId);
          const dataLen = cmd.data?.byteLength || 0;
          const dstOff = Number.isFinite(cmd.dstOffset) ? Math.max(0, Math.trunc(cmd.dstOffset)) : 0;
          const bufLimit = state.bufferSizes.get(cmd.bufferId) || 0;
          const bufSize = Math.max(bufLimit, dstOff + dataLen);
          const vkUsage = state.bufferVkUsage.get(cmd.bufferId) ?? 0;
          const skipShadow =
            !debugTrace &&
            !globalThis.__fexGpuTrace &&
            (vkUsage & 0x01) === 0 &&
            (vkUsage & (0x10 | 0x20 | 0x40 | 0x80)) !== 0;
          let shadow = skipShadow ? undefined : state.bufferShadow.get(cmd.bufferId);
          if (dataLen > 0 && !skipShadow) {
            if (bufSize <= 64 * 1024 * 1024) {
              if (!shadow || shadow.byteLength < bufSize) {
                const grown = new Uint8Array(bufSize);
                if (shadow) grown.set(shadow);
                shadow = grown;
                state.bufferShadow.set(cmd.bufferId, shadow);
              }
              shadow.set(cmd.data, dstOff);
            } else {
              state.bufferShadow.delete(cmd.bufferId);
              shadow = null;
            }
          }
          if (buf && dataLen > 0 && (bufLimit <= 0 || dstOff < bufLimit)) {
            if (didRecordEncoderWork && state.encoderReadBuffers.has(cmd.bufferId)) {
              flushEncoder();
            }
            const uploadBytes = bufLimit > 0 ? Math.min(dataLen, bufLimit - dstOff) : dataLen;
            if ((dstOff & 3) === 0 && (uploadBytes & 3) === 0) {
              const slice = uploadBytes === dataLen ? cmd.data : cmd.data.subarray(0, uploadBytes);
              device.queue.writeBuffer(buf, dstOff, copyNonShared(slice));
            } else {
              const alignedOff = dstOff - (dstOff % 4);
              const leadPad = dstOff - alignedOff;
              let alignedEnd = Math.ceil((dstOff + uploadBytes) / 4) * 4;
              if (bufLimit > 0) alignedEnd = Math.min(alignedEnd, bufLimit - (bufLimit % 4));
              const alignedLen = alignedEnd - alignedOff;
              if (alignedLen > 0) {
                const padded = ensureTransferBuffer(alignedLen).subarray(0, alignedLen);
                padded.fill(0);
                if (shadow && shadow.byteLength > alignedOff) {
                  const sEnd = Math.min(shadow.byteLength, alignedEnd);
                  if (sEnd > alignedOff) padded.set(shadow.subarray(alignedOff, sEnd), 0);
                }
                const copyCount = Math.min(uploadBytes, alignedLen - leadPad);
                if (copyCount > 0) {
                  padded.set(copyCount === dataLen ? cmd.data : cmd.data.subarray(0, copyCount), leadPad);
                }
                device.queue.writeBuffer(buf, alignedOff, padded);
              }
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_FILL_BUFFER: {
          const buf = getBufferFast(cmd.bufferId);
          const bufLimit = state.bufferSizes.get(cmd.bufferId) || buf?.size || 0;
          const rawOff = Number.isFinite(cmd.dstOffset) ? Math.max(0, Math.trunc(cmd.dstOffset)) : 0;
          const dstOff = rawOff - (rawOff % 4);
          const rawSize = cmd.sizeBytes;
          const isWhole = rawSize === 0xffffffff || rawSize >= 0xffffffffffff;
          const avail = Math.max(0, bufLimit - dstOff);
          const alignedAvail = avail - (avail % 4);
          const truncSize = Number.isFinite(rawSize) ? Math.max(0, Math.trunc(rawSize)) : 0;
          let fillSize = isWhole ? alignedAvail : (truncSize - (truncSize % 4));
          if (bufLimit > 0) {
            fillSize = Math.min(fillSize, alignedAvail);
          }
          if (fillSize > 0) {
            const fillVal = cmd.data >>> 0;
            const bufSize = Math.max(bufLimit, dstOff + fillSize);
            let shadow = state.bufferShadow.get(cmd.bufferId);
            if (shadow) {
              if (bufSize <= 64 * 1024 * 1024) {
                if (shadow.byteLength < bufSize) {
                  const grown = new Uint8Array(bufSize);
                  grown.set(shadow);
                  shadow = grown;
                  state.bufferShadow.set(cmd.bufferId, shadow);
                }
                const b0 = fillVal & 0xff;
                const b1 = (fillVal >>> 8) & 0xff;
                const b2 = (fillVal >>> 16) & 0xff;
                const b3 = (fillVal >>> 24) & 0xff;
                if (b0 === b1 && b1 === b2 && b2 === b3) {
                  shadow.fill(b0, dstOff, dstOff + fillSize);
                } else {
                  const sv = new DataView(shadow.buffer, shadow.byteOffset, shadow.byteLength);
                  for (let off = dstOff; off + 4 <= dstOff + fillSize; off += 4) {
                    sv.setUint32(off, fillVal, true);
                  }
                }
              } else {
                state.bufferShadow.delete(cmd.bufferId);
              }
            }
            if (buf) {
              endCompute();
              endRender();
              const enc = ensureEncoder();
              if (fillVal === 0 && typeof enc?.clearBuffer === "function") {
                enc.clearBuffer(buf, dstOff, fillSize);
                didRecordEncoderWork = true;
              } else {
                if (didRecordEncoderWork) {
                  flushEncoder();
                }
                const chunkBytes = Math.min(fillSize, 1024 * 1024);
                const tb = ensureTransferBuffer(chunkBytes);
                transferBufferU32.fill(fillVal, 0, chunkBytes >>> 2);
                for (let written = 0; written < fillSize; written += chunkBytes) {
                  const len = Math.min(chunkBytes, fillSize - written);
                  device.queue.writeBuffer(buf, dstOff + written, tb.subarray(0, len));
                }
              }
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_IMAGE: {
          const prev = state.images.get(cmd.imageId);
          prev?.destroy?.();
          const hasStorageUsage = (cmd.usage & 0x08) !== 0;
          const mapped = vkFormatToWebGpu(cmd.format, device);
          let texFormat =
            hasStorageUsage && (cmd.format === 0 || !mapped || mapped.endsWith("-srgb"))
              ? "rgba8unorm"
              : mapped ?? format;
          const isBc = texFormat.startsWith("bc");
          const isDepth = texFormat.startsWith("depth");
          let texUsage = 0x0004 | 0x0002 | 0x0001; // TEXTURE_BINDING | COPY_DST | COPY_SRC
          if (isDepth || !isBc) {
            texUsage |= 0x0010; // RENDER_ATTACHMENT
          }
          if (
            !isDepth &&
            !isBc &&
            (texFormat === "rgba8unorm" ||
              (hasStorageUsage && isWebGpuStorageTextureFormat(texFormat, device)))
          ) {
            texUsage |= 0x0008; // STORAGE_BINDING
          }
          const imgW = isBc ? Math.max(4, (Math.max(1, cmd.width) + 3) & ~3) : Math.max(1, cmd.width);
          const imgH = isBc ? Math.max(4, (Math.max(1, cmd.height) + 3) & ~3) : Math.max(1, cmd.height);
          const sampleCount = !isBc && cmd.samples > 1 ? 4 : 1;
          const maxMips = Math.floor(Math.log2(Math.max(imgW, imgH))) + 1;
          const mipLevels = Math.min(maxMips, Math.max(1, cmd.mipLevels || 1));
          state.imageViews.delete(cmd.imageId);
          state.imageViewMeta.delete(cmd.imageId);
          const tex = createTextureWithViewFormats({
            size: [imgW, imgH, 1],
            format: texFormat,
            usage: texUsage,
            ...(mipLevels > 1 ? { mipLevelCount: mipLevels } : {}),
            ...(sampleCount > 1 ? { sampleCount } : {}),
          });
          state.images.set(cmd.imageId, tex);
          if (state.mruImageId === cmd.imageId) {
            state.mruImageId = -1;
            state.mruImage = null;
          }
          if (state.mruImageViewId === cmd.imageId) {
            state.mruImageViewId = -1;
            state.mruImageView = null;
          }
          state.imageMeta.set(cmd.imageId, {
            format: texFormat,
            vkFormat: cmd.format,
            width: imgW,
            height: imgH,
            depthOrLayers: 1,
            mipLevels,
            samples: sampleCount,
            isCompressed: isBc,
            emulatedPacked: isEmulatedPackedVkFormat(cmd.format),
          });
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_IMAGE_EXT: {
          const prev = state.images.get(cmd.imageId);
          prev?.destroy?.();
          state.imageViews.delete(cmd.imageId);
          state.imageViewMeta.delete(cmd.imageId);
          const dimension = cmd.imageType === 0 ? "1d" : cmd.imageType === 2 ? "3d" : "2d";
          const hasStorageUsage = (cmd.usage & 0x08) !== 0;
          const mapped = vkFormatToWebGpu(cmd.vkFormat, device);
          const texFormat =
            hasStorageUsage && (cmd.vkFormat === 0 || !mapped || mapped.endsWith("-srgb"))
              ? "rgba8unorm"
              : mapped ?? format;
          const isDepth = texFormat.startsWith("depth");
          const isCompressed = texFormat.startsWith("bc");
          let texUsage = 0x0004 | 0x0002 | 0x0001;
          if (dimension !== "1d" && (isDepth || !isCompressed)) {
            texUsage |= 0x0010; // RENDER_ATTACHMENT
          }
          if (
            !isDepth &&
            !isCompressed &&
            (texFormat === "rgba8unorm" ||
              (hasStorageUsage && isWebGpuStorageTextureFormat(texFormat, device)))
          ) {
            texUsage |= 0x0008; // STORAGE_BINDING
          }
          const rawSamples = cmd.samples > 1 ? cmd.samples : (((cmd.flags >> 8) & 0xff) > 1 ? ((cmd.flags >> 8) & 0xff) : 1);
          const sampleCount = dimension === "2d" && !isCompressed && rawSamples > 1 ? 4 : 1;
          const rawW = Math.max(1, cmd.width || 1);
          const rawH = dimension === "1d" ? 1 : Math.max(1, cmd.height || 1);
          const width = isCompressed ? Math.max(4, (rawW + 3) & ~3) : rawW;
          const height = isCompressed && dimension !== "1d" ? Math.max(4, (rawH + 3) & ~3) : rawH;
          const depthOrLayers = dimension === "1d" || sampleCount > 1 ? 1 : Math.max(1, cmd.depthOrLayers || 1);
          const maxPossibleMips = Math.floor(
            Math.log2(Math.max(width, height, dimension === "3d" ? depthOrLayers : 1)),
          ) + 1;
          const mipLevels =
            dimension === "1d" || sampleCount > 1
              ? 1
              : Math.min(maxPossibleMips, Math.max(1, cmd.mipLevels || 1));
          const isCube = dimension === "2d" && (cmd.flags & 1) !== 0 && depthOrLayers >= 6;
          const tex = createTextureWithViewFormats({
            size: [width, height, depthOrLayers],
            dimension,
            format: texFormat,
            usage: texUsage,
            ...(mipLevels > 1 ? { mipLevelCount: mipLevels } : {}),
            ...(sampleCount > 1 ? { sampleCount } : {}),
            ...(isCube ? { textureBindingViewDimensions: "cube" } : {}),
          });
          state.images.set(cmd.imageId, tex);
          if (state.mruImageId === cmd.imageId) {
            state.mruImageId = -1;
            state.mruImage = null;
          }
          if (state.mruImageViewId === cmd.imageId) {
            state.mruImageViewId = -1;
            state.mruImageView = null;
          }
          state.imageMeta.set(cmd.imageId, {
            format: texFormat,
            vkFormat: cmd.vkFormat,
            width,
            height,
            depthOrLayers,
            mipLevels,
            samples: sampleCount,
            isCompressed,
            emulatedPacked: isEmulatedPackedVkFormat(cmd.vkFormat),
          });
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_IMAGE_VIEW: {
          const tex = getImageFast(cmd.imageId);
          const texMeta = state.imageMeta.get(cmd.imageId);
          state.imageViews.set(cmd.viewId, tex?.createView ? tex.createView() : {});
          if (cmd.imageId) {
            state.imageViewMeta.set(cmd.viewId, {
              imageId: cmd.imageId,
              format: texMeta?.format,
              width: texMeta?.width,
              height: texMeta?.height,
            });
          }
          if (state.mruImageViewId === cmd.viewId) state.mruImageViewId = -1;
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_IMAGE_VIEW_EXT: {
          const tex = getImageFast(cmd.imageId);
          const VIEW_TYPES = ["1d", "2d", "3d", "cube", "1d-array", "2d-array", "cube-array"];
          let dimension = VIEW_TYPES[cmd.viewType] || "2d";
          if (dimension === "1d-array") dimension = "1d";
          const texMeta = state.imageMeta.get(cmd.imageId);
          if (texMeta?.dimension === "3d" || tex?.dimension === "3d") {
            dimension = "3d";
          } else if (texMeta?.dimension === "1d" || tex?.dimension === "1d") {
            dimension = "1d";
          } else if ((texMeta?.samples || 1) > 1) {
            dimension = "2d";
          }
          const texFmt = texMeta?.format;
          const texIsDepth = Boolean(texFmt?.startsWith("depth"));
          const texIsStencilOnly = texFmt === "stencil8";
          const texHasStencil = texIsStencilOnly || texFmt === "depth24plus-stencil8" || texFmt === "depth32float-stencil8";
          let aspect =
            cmd.aspectMask === 2 ? "depth-only" : cmd.aspectMask === 4 ? "stencil-only" : "all";
          if (aspect === "stencil-only" && texIsDepth && !texHasStencil) {
            aspect = "depth-only";
          } else if (aspect === "depth-only" && texIsStencilOnly) {
            aspect = "stencil-only";
          }
          const mappedFmt = vkFormatToWebGpu(cmd.vkFormat, device);
          const formatAllowed =
            Boolean(mappedFmt) &&
            (!texFmt ||
              mappedFmt === texFmt ||
              Boolean(compatibleViewFormats(texFmt)?.includes(mappedFmt)));
          let viewFormat = formatAllowed ? mappedFmt : undefined;
          if (aspect === "depth-only" && viewFormat?.endsWith("-stencil8")) {
            viewFormat = viewFormat.replace("-stencil8", "");
          } else if (aspect === "stencil-only" && viewFormat?.startsWith("depth")) {
            viewFormat = undefined;
          }
          const maxMips = Math.max(1, texMeta?.mipLevels || 1);
          const reqBaseMip = Number.isFinite(cmd.baseMipLevel) ? Math.max(0, Math.floor(cmd.baseMipLevel)) : 0;
          const baseMipLevel = Math.min(reqBaseMip, maxMips - 1);
          const rawLevelCount =
            cmd.levelCount !== 0xffffffff && Number.isFinite(cmd.levelCount) && cmd.levelCount > 0
              ? Math.min(Math.floor(cmd.levelCount), maxMips - baseMipLevel)
              : null;
          const isLayeredDim = dimension !== "3d";
          const maxLayers = isLayeredDim ? Math.max(1, texMeta?.depthOrLayers || 1) : 1;
          const baseArrayLayer = isLayeredDim
            ? Math.min(Math.max(0, cmd.baseArrayLayer || 0), maxLayers - 1)
            : 0;
          let rawLayerCount =
            isLayeredDim && cmd.layerCount > 0 && cmd.layerCount !== 0xffffffff
              ? Math.min(cmd.layerCount, maxLayers - baseArrayLayer)
              : null;
          if (dimension === "cube") {
            const avail = maxLayers - baseArrayLayer;
            if (avail < 6 || (rawLayerCount !== null && rawLayerCount < 6)) {
              const rem = rawLayerCount !== null ? rawLayerCount : avail;
              dimension = rem > 1 ? "2d-array" : "2d";
            } else {
              rawLayerCount = 6;
            }
          } else if (dimension === "cube-array") {
            const avail = maxLayers - baseArrayLayer;
            const aligned = rawLayerCount !== null ? Math.floor(rawLayerCount / 6) * 6 : Math.floor(avail / 6) * 6;
            if (aligned < 6) {
              dimension = avail > 1 ? "2d-array" : "2d";
            } else if (rawLayerCount !== null) {
              rawLayerCount = aligned;
            }
          }
          if ((dimension === "2d" || dimension === "1d") && rawLayerCount !== null && rawLayerCount > 1) {
            rawLayerCount = 1;
          }
          const viewDesc = {
            dimension,
            aspect,
            ...(viewFormat ? { format: viewFormat } : {}),
            baseMipLevel,
            ...(rawLevelCount && rawLevelCount > 0 ? { mipLevelCount: rawLevelCount } : {}),
            ...(isLayeredDim ? { baseArrayLayer } : {}),
            ...(rawLayerCount && rawLayerCount > 0 ? { arrayLayerCount: rawLayerCount } : {}),
          };
          let view = {};
          let usedFallbackView = false;
          if (tex?.createView) {
            try {
              view = tex.createView(viewDesc);
            } catch {
              usedFallbackView = true;
              try {
                view = tex.createView();
              } catch {
                view = {};
              }
            }
          }
          state.imageViews.set(cmd.viewId, view);
          state.imageViewMeta.set(cmd.viewId, {
            imageId: cmd.imageId,
            format: usedFallbackView ? texFmt : (viewFormat || texFmt),
            aspect,
            dimension,
            samples: texMeta?.samples || 1,
            width: texMeta?.width ? Math.max(1, texMeta.width >> baseMipLevel) : texMeta?.width,
            height: texMeta?.height ? Math.max(1, texMeta.height >> baseMipLevel) : texMeta?.height,
          });
          if (state.mruImageViewId === cmd.viewId) state.mruImageViewId = -1;
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_SAMPLER: {
          const unnormalized = Boolean(cmd.unnormalizedCoordinates) || (cmd.flags & 1) !== 0;
          const unfilterable = Boolean(cmd.unfilterable) || (cmd.flags & 4) !== 0;
          const compareEnable = Boolean(cmd.compareEnable) || (cmd.flags & 2) !== 0;
          const magFilter = unfilterable || cmd.magFilter === 0 ? "nearest" : "linear";
          const minFilter = unfilterable || cmd.minFilter === 0 ? "nearest" : "linear";
          const mipmapFilter = unfilterable || cmd.mipmapMode === 0 ? "nearest" : "linear";
          const addressModeU = mapSamplerAddressMode(cmd.addressModeU ?? 2);
          const addressModeV = mapSamplerAddressMode(cmd.addressModeV ?? cmd.addressModeU ?? 2);
          const addressModeW = mapSamplerAddressMode(cmd.addressModeW ?? cmd.addressModeU ?? 2);
          const allLinear = magFilter === "linear" && minFilter === "linear" && mipmapFilter === "linear";
          const rawAniso = Number.isFinite(cmd.maxAnisotropy) ? cmd.maxAnisotropy : 1;
          const maxAnisotropy =
            !compareEnable && !unfilterable && !unnormalized && allLinear && rawAniso > 1
              ? Math.min(16, Math.max(1, Math.round(rawAniso)))
              : 1;
          const compareOp = compareEnable ? (VK_COMPARE_OPS[cmd.compareOp] || "less-equal") : null;
          const hasLodClamp = cmd.minLod !== undefined || cmd.maxLod !== undefined;
          const lodMinClamp = Number.isFinite(cmd.minLod) ? Math.min(32, Math.max(0, cmd.minLod)) : 0;
          const lodMaxClamp = Number.isFinite(cmd.maxLod)
            ? Math.min(32, Math.max(lodMinClamp, cmd.maxLod))
            : 32;
          const samplerKey = `${magFilter}|${minFilter}|${mipmapFilter}|${addressModeU}|${addressModeV}|${addressModeW}|${hasLodClamp ? `${lodMinClamp}:${lodMaxClamp}` : ""}|${compareOp || ""}|${maxAnisotropy}`;
          let sampler = state.samplerCache.get(samplerKey);
          if (!sampler) {
            sampler = device.createSampler?.({
              magFilter,
              minFilter,
              mipmapFilter,
              addressModeU,
              addressModeV,
              addressModeW,
              ...(hasLodClamp ? { lodMinClamp, lodMaxClamp } : {}),
              ...(compareOp ? { compare: compareOp } : {}),
              ...(maxAnisotropy > 1 ? { maxAnisotropy } : {}),
            }) ?? {};
            cacheSetBounded(state.samplerCache, samplerKey, sampler, MAX_SAMPLER_CACHE);
          }
          state.samplers.set(cmd.samplerId, sampler);
          if (compareOp) {
            state.comparisonSamplers.add(cmd.samplerId);
          } else {
            state.comparisonSamplers.delete(cmd.samplerId);
          }
          if (unnormalized) {
            state.unnormalizedSamplers.add(cmd.samplerId);
          } else {
            state.unnormalizedSamplers.delete(cmd.samplerId);
          }
          dynamicStateEpoch++;
          break;
        }
        case WasmGpuVulkanOpcode.VK_UPLOAD_IMAGE_STAGING: {
          const tex = state.images.get(cmd.imageId);
          if (tex && cmd.width > 0 && cmd.height > 0 && cmd.data?.byteLength > 0 && typeof device.queue?.writeTexture === "function") {
            const meta = state.imageMeta.get(cmd.imageId);
            const isCompressed = meta ? meta.isCompressed : (cmd.flags & 1) !== 0;
            const mipLevel = Math.min(cmd.mipLevel || 0, Math.max(0, (meta?.mipLevels || 1) - 1));
            const mipW = meta?.width ? Math.max(1, meta.width >> mipLevel) : cmd.width;
            const mipH = meta?.height ? Math.max(1, meta.height >> mipLevel) : cmd.height;
            const copyW = Math.max(1, Math.min(cmd.width, mipW));
            const copyH = Math.max(1, Math.min(cmd.height, mipH));
            const arrayLayer = Math.min(cmd.arrayLayer || 0, Math.max(0, (meta?.depthOrLayers || 1) - 1));
            const rowsPerImage = isCompressed
              ? Math.max(1, Math.ceil(copyH / 4))
              : copyH;
            const copySize = isCompressed
              ? [Math.max(4, (copyW + 3) & ~3), Math.max(4, (copyH + 3) & ~3), 1]
              : [copyW, copyH, 1];
            const dst = {
              texture: tex,
              mipLevel,
              origin: { x: 0, y: 0, z: arrayLayer },
            };
            const rawData = copyNonShared(cmd.data);
            if (meta?.emulatedPacked) {
              const srcTexelBytes = VK_EMULATED_PACKED_TEXEL_BYTES[meta.vkFormat] || 2;
              const srcMinRowBytes = copyW * srcTexelBytes;
              const srcBpr = Math.max(srcMinRowBytes, cmd.bytesPerRow || srcMinRowBytes);
              const neededRgba = copyW * copyH * 4;
              const out = ensureTransferBuffer(neededRgba).subarray(0, neededRgba);
              unpackEmulatedVkFormatToRgba8(meta.vkFormat, rawData, 0, srcBpr, copyW, copyH, out, 0);
              device.queue.writeTexture(
                dst,
                out,
                { bytesPerRow: copyW * 4, rowsPerImage: copyH },
                [copyW, copyH, 1],
              );
              markImageWritten(cmd.imageId);
              break;
            }
            const blockBytes =
              meta?.format?.startsWith("bc1") || meta?.format?.startsWith("bc4") ? 8 : 16;
            const texelBytes = webGpuTexelBytes(meta?.format);
            const minRowBytes = isCompressed
              ? Math.max(1, Math.ceil(copyW / 4)) * blockBytes
              : copyW * texelBytes;
            const bytesPerRow = isCompressed
              ? minRowBytes
              : Math.max(minRowBytes, cmd.bytesPerRow || minRowBytes);
            const neededBytes = bytesPerRow * rowsPerImage;
            let uploadData = rawData;
            if (rawData.byteLength < neededBytes) {
              const scratch = ensureTransferBuffer(neededBytes);
              const view = scratch.subarray(0, neededBytes);
              if (isCompressed) {
                if (rawData.buffer !== scratch.buffer) {
                  view.set(rawData);
                }
                view.fill(0, rawData.byteLength);
              } else {
                view.fill(0);
              }
              uploadData = view;
            }
            device.queue.writeTexture(
              dst,
              uploadData,
              { bytesPerRow, rowsPerImage },
              copySize,
            );
            markImageWritten(cmd.imageId);
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_COPY_BUFFER_TO_IMAGE: {
          const buf = getBufferFast(cmd.bufferId);
          const tex = getImageFast(cmd.imageId);
          if (buf && tex && cmd.width > 0 && cmd.height > 0) {
            const meta = state.imageMeta.get(cmd.imageId);
            const fmt = meta?.format;
            if (fmt === "depth16unorm" || fmt === "depth24plus" || fmt === "depth32float") {
              break;
            }
            let copyAspect;
            if (fmt === "depth24plus-stencil8" || fmt === "depth32float-stencil8") {
              if (cmd.aspectMask !== 4) break;
              copyAspect = "stencil-only";
            } else if (fmt === "stencil8") {
              copyAspect = "stencil-only";
            }
            const is3d = tex.dimension === "3d";
            const mipLevel = Math.min(
              Number.isFinite(cmd.mipLevel) ? Math.max(0, Math.trunc(cmd.mipLevel)) : 0,
              Math.max(0, (meta?.mipLevels || 1) - 1),
            );
            const mipW = meta?.width ? Math.max(1, meta.width >> mipLevel) : cmd.width;
            const mipH = meta?.height ? Math.max(1, meta.height >> mipLevel) : cmd.height;
            const rawD = meta?.depthOrLayers || 1;
            const mipD = is3d ? Math.max(1, rawD >> mipLevel) : rawD;
            const copyW = Math.max(1, Math.min(Math.trunc(cmd.width), mipW));
            const copyH = Math.max(1, Math.min(Math.trunc(cmd.height), mipH));
            const rawSlice = cmd.z ?? cmd.originZ ?? cmd.arrayLayer ?? 0;
            const arrayLayer = Math.min(
              Number.isFinite(rawSlice) ? Math.max(0, Math.trunc(rawSlice)) : 0,
              Math.max(0, mipD - 1),
            );
            const reqD = Number.isFinite(cmd.depth) ? Math.max(1, Math.trunc(cmd.depth)) : 1;
            const copyD = Math.max(1, Math.min(reqD, mipD - arrayLayer));
            const isCompressed = meta ? meta.isCompressed : (cmd.flags & 1) !== 0;
            const blockBytes =
              meta?.format?.startsWith("bc1") || meta?.format?.startsWith("bc4") ? 8 : 16;
            const texelBytes = webGpuTexelBytes(meta?.format);
            const minRowBytes = isCompressed
              ? Math.max(1, Math.ceil(copyW / 4)) * blockBytes
              : copyW * texelBytes;
            const reqBpr = Number.isFinite(cmd.bytesPerRow) ? Math.max(0, Math.trunc(cmd.bytesPerRow)) : 0;
            const rawBpr = Math.max(minRowBytes, reqBpr || minRowBytes);
            const minRows = isCompressed
              ? Math.max(1, Math.ceil(copyH / 4))
              : copyH;
            const reqRows = Number.isFinite(cmd.rowsPerImage) ? Math.max(0, Math.trunc(cmd.rowsPerImage)) : 0;
            const rowsPerImage = Math.max(minRows, reqRows || minRows);
            const copySize = isCompressed
              ? [Math.max(4, (copyW + 3) & ~3), Math.max(4, (copyH + 3) & ~3), copyD]
              : [copyW, copyH, copyD];
            const dst = {
              texture: tex,
              mipLevel,
              origin: { x: 0, y: 0, z: arrayLayer },
              ...(copyAspect ? { aspect: copyAspect } : {}),
            };
            const shadow = state.bufferShadow.get(cmd.bufferId);
            const bufOff = Number.isFinite(cmd.bufferOffset) ? Math.max(0, Math.trunc(cmd.bufferOffset)) : 0;
            if (meta?.emulatedPacked) {
              const srcTexelBytes = VK_EMULATED_PACKED_TEXEL_BYTES[meta.vkFormat] || 2;
              const srcMinRowBytes = copyW * srcTexelBytes;
              const srcBpr = Math.max(srcMinRowBytes, reqBpr || srcMinRowBytes);
              const srcRowsPerImage = Math.max(copyH, reqRows || copyH);
              const srcTotalRows = copyD > 1 ? srcRowsPerImage * (copyD - 1) + copyH : copyH;
              const srcMinShadowBytes = srcTotalRows > 1 ? srcBpr * (srcTotalRows - 1) + srcMinRowBytes : srcMinRowBytes;
              if (
                shadow &&
                bufOff + srcMinShadowBytes <= shadow.byteLength &&
                typeof device.queue?.writeTexture === "function"
              ) {
                if (didRecordEncoderWork) {
                  flushEncoder();
                }
                const neededRgba = copyW * copyH * copyD * 4;
                const out = ensureTransferBuffer(neededRgba).subarray(0, neededRgba);
                for (let z = 0; z < copyD; z++) {
                  unpackEmulatedVkFormatToRgba8(
                    meta.vkFormat,
                    shadow,
                    bufOff + z * srcRowsPerImage * srcBpr,
                    srcBpr,
                    copyW,
                    copyH,
                    out,
                    z * copyW * copyH * 4,
                  );
                }
                device.queue.writeTexture(
                  dst,
                  out,
                  { bytesPerRow: copyW * 4, rowsPerImage: copyH },
                  [copyW, copyH, copyD],
                );
                markImageWritten(cmd.imageId);
              }
              break;
            }
            const totalRows = copyD > 1 ? rowsPerImage * (copyD - 1) + minRows : minRows;
            const minShadowBytes = totalRows > 1 ? rawBpr * (totalRows - 1) + minRowBytes : minRowBytes;
            if (
              rawBpr % 256 !== 0 &&
              shadow &&
              bufOff + minShadowBytes <= shadow.byteLength &&
              typeof device.queue?.writeTexture === "function"
            ) {
              if (didRecordEncoderWork) {
                flushEncoder();
              }
              const shadowEnd = Math.min(shadow.byteLength, bufOff + rawBpr * totalRows);
              device.queue.writeTexture(
                dst,
                copyNonShared(
                  bufOff === 0 && shadowEnd === shadow.byteLength
                    ? shadow
                    : shadow.subarray(bufOff, shadowEnd),
                ),
                { bytesPerRow: rawBpr, rowsPerImage },
                copySize,
              );
              markImageWritten(cmd.imageId);
            } else {
              endCompute();
              endRender();
              const enc = ensureEncoder();
              if (typeof enc.copyBufferToTexture === "function") {
                const srcBufSize = state.bufferSizes.get(cmd.bufferId) || 0;
                const alignedBpr = (rawBpr + 255) & ~255;
                const alignedOff = bufOff & ~3;
                const minDirectBytes =
                  totalRows > 1 ? alignedBpr * (totalRows - 1) + minRowBytes : minRowBytes;
                const directOob = srcBufSize > 0 && alignedOff + minDirectBytes > srcBufSize;
                if (
                  (directOob || rawBpr % 256 !== 0) &&
                  typeof enc.copyBufferToBuffer === "function"
                ) {
                  const scratchNeeded = alignedBpr * totalRows;
                  if (!state.uploadScratch || state.uploadScratchSize < scratchNeeded) {
                    state.uploadScratch?.destroy?.();
                    state.uploadScratch = device.createBuffer({
                      size: Math.max(256, scratchNeeded),
                      usage: 0x0008 | 0x0004,
                    });
                    state.uploadScratchSize = Math.max(256, scratchNeeded);
                  }
                  const rowCopyBytes = (rawBpr + 3) & ~3;
                  for (let z = 0; z < copyD; z++) {
                    for (let row = 0; row < minRows; row++) {
                      const linearRow = z * rowsPerImage + row;
                      const srcOff = (bufOff + linearRow * rawBpr) & ~3;
                      if (srcBufSize > 0 && srcOff >= srcBufSize) continue;
                      const copyLen =
                        srcBufSize > 0
                          ? Math.max(0, Math.min(rowCopyBytes, (srcBufSize - srcOff) & ~3))
                          : rowCopyBytes;
                      if (copyLen > 0) {
                        const dstOff = linearRow * alignedBpr;
                        enc.copyBufferToBuffer(buf, srcOff, state.uploadScratch, dstOff, copyLen);
                      }
                    }
                  }
                  enc.copyBufferToTexture(
                    {
                      buffer: state.uploadScratch,
                      offset: 0,
                      bytesPerRow: alignedBpr,
                      rowsPerImage,
                    },
                    dst,
                    copySize,
                  );
                } else {
                  enc.copyBufferToTexture(
                    {
                      buffer: buf,
                      offset: alignedOff,
                      bytesPerRow: alignedBpr,
                      rowsPerImage,
                    },
                    dst,
                    copySize,
                  );
                }
                didRecordEncoderWork = true;
                if (cmd.bufferId) state.encoderReadBuffers.add(cmd.bufferId);
                markImageWritten(cmd.imageId);
              }
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_DESCRIPTOR_SET_LAYOUT: {
          const bglKey = `bgl:${cmd.bindingCount}:${cmd.flags}:${cmd.bytes ?? 0}`;
          let entry = state.bindGroupLayoutCache.get(bglKey);
          if (!entry) {
            let gpuLayout = null;
            if (typeof device.createBindGroupLayout === "function" && cmd.bindingCount > 0) {
              const entries = [];
              for (let b = 0; b < cmd.bindingCount; b++) {
                entries.push({ binding: b, visibility: 0x7, buffer: { type: "uniform" } });
              }
              gpuLayout = device.createBindGroupLayout({ entries });
            }
            entry = { bindingCount: cmd.bindingCount, key: bglKey, gpuLayout };
            cacheSetBounded(state.bindGroupLayoutCache, bglKey, entry, MAX_LAYOUT_CACHE);
          }
          state.setLayouts.set(cmd.layoutId, entry);
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_PIPELINE_LAYOUT: {
          const setLayout = state.setLayouts.get(cmd.setLayoutId);
          const plKey = `pl:${setLayout?.key ?? cmd.setLayoutId}:${cmd.pushConstBytes ?? 0}:${cmd.flags}`;
          let cachedPl = state.pipelineLayoutCache.get(plKey);
          if (cachedPl) {
            state.stats.pipelineLayoutCacheHits++;
          } else {
            state.stats.pipelineLayoutCacheMisses++;
            const gpuPipelineLayout =
              typeof device.createPipelineLayout === "function" && setLayout?.gpuLayout
                ? device.createPipelineLayout({ bindGroupLayouts: [setLayout.gpuLayout] })
                : null;
            cachedPl = {
              setLayoutId: cmd.setLayoutId,
              pushConstBytes: cmd.pushConstBytes ?? 0,
              key: plKey,
              gpuPipelineLayout,
            };
            cacheSetBounded(state.pipelineLayoutCache, plKey, cachedPl, MAX_LAYOUT_CACHE);
          }
          state.pipelineLayouts.set(cmd.layoutId, cachedPl);
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_BIND_GROUP: {
          let bg = state.bindGroups.get(cmd.groupId);
          const isNew = !bg || !(bg.entriesByBinding instanceof Map);
          if (isNew) {
            bg = {
              layoutId: cmd.layoutId,
              entriesByBinding: new Map(),
              gpuBindGroups: new WeakMap(),
            };
            state.bindGroups.set(cmd.groupId, bg);
          }
          const binding = cmd.binding ?? 0;
          const entriesEqual = (a, b) =>
            Boolean(a && b) &&
            a.kind === b.kind &&
            a.isStorage === b.isStorage &&
            a.bufferId === b.bufferId &&
            a.offset === b.offset &&
            a.range === b.range &&
            a.viewId === b.viewId &&
            a.samplerId === b.samplerId;
          let changed = isNew || bg.layoutId !== cmd.layoutId;
          const setEntry = (bIdx, nextEntry) => {
            if (!changed && !entriesEqual(bg.entriesByBinding.get(bIdx), nextEntry)) {
              changed = true;
            }
            bg.entriesByBinding.set(bIdx, nextEntry);
          };
          if ((cmd.flags & 1) !== 0) {
            setEntry(binding, {
              kind: "textureView",
              binding,
              viewId: cmd.bufferId,
            });
            setEntry(binding + 16, {
              kind: "sampler",
              binding: binding + 16,
              samplerId: cmd.bufferOffset ?? 0,
            });
          } else if ((cmd.flags & 8) !== 0) {
            setEntry(binding, {
              kind: "sampler",
              binding,
              samplerId: cmd.bufferOffset ?? 0,
            });
          } else if ((cmd.flags & 16) !== 0) {
            setEntry(binding, {
              kind: "textureView",
              binding,
              viewId: cmd.bufferId,
            });
          } else if ((cmd.flags & 32) !== 0) {
            setEntry(binding, {
              kind: "storageTextureView",
              binding,
              viewId: cmd.bufferId,
            });
          } else if (typeof cmd.bufferId === "number") {
            setEntry(binding, {
              kind: "buffer",
              isStorage: (cmd.flags & 4) !== 0,
              binding,
              bufferId: cmd.bufferId,
              offset: cmd.bufferOffset ?? 0,
              range: cmd.range ?? 0,
            });
          }
          if (changed) {
            if (!isNew) {
              bg.layoutId = cmd.layoutId;
              bg.gpuBindGroups = new WeakMap();
              bg.lastPipeline = null;
              bg.lastSetIndex = -1;
              bg.lastGpuBindGroup = null;
            }
            let texIds = null;
            let align = 4;
            let maxDyn = Infinity;
            for (const e of bg.entriesByBinding.values()) {
              if (e?.kind === "textureView") {
                const imgId = state.imageViewMeta.get(e.viewId)?.imageId ?? e.viewId;
                if (!texIds) texIds = [imgId];
                else texIds.push(imgId);
              } else if (e?.kind === "buffer") {
                const limitAlign = e.isStorage
                  ? device.limits?.minStorageBufferOffsetAlignment
                  : device.limits?.minUniformBufferOffsetAlignment;
                if (Number.isFinite(limitAlign) && limitAlign > align) align = limitAlign;
                const bufSize = state.bufferSizes.get(e.bufferId) || 0;
                if (bufSize > 0) {
                  const baseOff = Math.max(0, e.offset || 0);
                  const reqSize = e.range > 0 && e.range !== 0xffffffff ? e.range : 4;
                  const avail = Math.max(0, bufSize - baseOff - reqSize);
                  if (avail < maxDyn) maxDyn = avail;
                }
              }
            }
            bg.texImageIds = texIds;
            bg.dynAlign = align;
            bg.dynMaxOffset = maxDyn;
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_SET_VERTEX_LAYOUT: {
          state.vertexLayouts.set(cmd.pipelineId, {
            bindings: cmd.bindings || [],
            attributes: cmd.attributes || [],
          });
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_SET_SPEC_CONSTANTS: {
          state.specConstants.set(cmd.pipelineId, cmd.entries || []);
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_GRAPHICS_PIPELINE: {
          const vsId = cmd.vsModuleId ?? cmd.vertModuleId;
          const fsId = cmd.fsModuleId ?? cmd.fragModuleId;
          const vs = state.shaders.get(vsId);
          const fs = state.shaders.get(fsId);
          const mask = cmd.attribMask | 0;
          const pFlags = cmd.flags | 0;
          const separateLoc1 = (pFlags & 0x10) !== 0;
          const loc1SameStride = (pFlags & 0x20) !== 0;
          const customLayout = state.vertexLayouts.get(cmd.pipelineId);
          const parseVsInputLocations = (wgsl) => {
            const locs = new Set();
            if (typeof wgsl !== "string" || !wgsl) return locs;
            const m = wgsl.match(/@vertex[\s\S]*?fn\s+\w+\s*\(([\s\S]*?)\)\s*(?:->|\{)/);
            if (!m) return locs;
            const paramText = m[1];
            for (const lm of paramText.matchAll(/@location\s*\(\s*(\d+)\s*\)/g)) {
              locs.add(Number(lm[1]));
            }
            for (const pm of paramText.matchAll(/:\s*([A-Za-z_]\w*)/g)) {
              const typeName = pm[1];
              const sm = wgsl.match(new RegExp(`struct\\s+${typeName}\\s*\\{([\\s\\S]*?)\\}`));
              if (sm) {
                for (const lm of sm[1].matchAll(/@location\s*\(\s*(\d+)\s*\)/g)) {
                  locs.add(Number(lm[1]));
                }
              }
            }
            return locs;
          };
          let vertexBuffers;
          const maxStride = device.limits?.maxVertexBufferArrayStride || 2048;
          if (customLayout && customLayout.bindings.length > 0) {
            const vsLocs = parseVsInputLocations(vs?.wgsl);
            const maxVb = device.limits?.maxVertexBuffers || 8;
            const slots = [];
            for (const b of customLayout.bindings) {
              if ((b.binding >>> 0) >= maxVb) continue;
              const stride = Math.min(maxStride, (b.stride >>> 0) & ~3);
              const attrs = customLayout.attributes.filter(
                (a) => {
                  if (a.binding !== b.binding) return false;
                  if (vsLocs.size > 0 && !vsLocs.has(a.location)) return false;
                  const off = a.offset >>> 0;
                  if (off >= maxStride) return false;
                  if (stride > 0 && off >= stride) return false;
                  return true;
                },
              );
              if (attrs.length === 0) continue;
              slots[b.binding] = {
                arrayStride: stride,
                stepMode: b.inputRate === 1 ? "instance" : "vertex",
                attributes: attrs.map((a) => ({
                  shaderLocation: a.location,
                  format: vkVertexFormatToWebGpu(a.vkFormat),
                  offset: a.offset >>> 0,
                })),
              };
            }
            for (let s = 0; s < slots.length; s++) {
              if (!slots[s]) slots[s] = null;
            }
            vertexBuffers = slots.some(Boolean) ? slots : undefined;
          } else if (separateLoc1 && (mask & 0x1) && (mask & (0x2 | 0x4 | 0x8))) {
            const loc1Fmt = (mask & 0x8) ? "float32x4" : (mask & 0x4) ? "float32x2" : "float32x3";
            const defaultLoc1Stride = (mask & 0x8) ? 16 : (mask & 0x4) ? 8 : 12;
            const baseStride = Math.min(maxStride, ((cmd.vertexStride || 12) >>> 0) & ~3);
            const loc1Stride = loc1SameStride
              ? Math.min(maxStride, ((cmd.vertexStride || defaultLoc1Stride) >>> 0) & ~3)
              : defaultLoc1Stride;
            vertexBuffers = [
              {
                arrayStride: baseStride,
                stepMode: "vertex",
                attributes: [{ shaderLocation: 0, format: "float32x3", offset: 0 }],
              },
              {
                arrayStride: loc1Stride,
                stepMode: "vertex",
                attributes: [{ shaderLocation: 1, format: loc1Fmt, offset: 0 }],
              },
            ];
          } else {
            const attributes = [];
            if (mask & 0x1) {
              attributes.push({ shaderLocation: 0, format: "float32x3", offset: 0 });
            }
            if (mask & 0x2) {
              attributes.push({ shaderLocation: 1, format: "float32x3", offset: 12 });
            } else if (mask & 0x4) {
              attributes.push({ shaderLocation: 1, format: "float32x2", offset: 12 });
            } else if (mask & 0x8) {
              attributes.push({ shaderLocation: 1, format: "float32x4", offset: 12 });
            }
            if (mask & 0x10) {
              const loc2Off = (mask & 0x8) ? 28 : (mask & 0x2) ? 24 : (mask & 0x4) ? 20 : 12;
              attributes.push({ shaderLocation: 2, format: "float32x2", offset: loc2Off });
            }
            const clampedStride = Math.min(maxStride, ((cmd.vertexStride || 12) >>> 0) & ~3);
            vertexBuffers =
              attributes.length > 0
                ? [
                    {
                      arrayStride: clampedStride,
                      stepMode: "vertex",
                      attributes,
                    },
                  ]
                : undefined;
          }
          const depthEnable = Boolean(cmd.depthEnable);
          const cullMode =
            cmd.cullMode === 1 ? "front" : cmd.cullMode === 2 ? "back" : "none";
          const alphaBlend = (pFlags & 1) !== 0;
          const topoBits = (pFlags >>> 1) & 3;
          const topology =
            cmd.topology !== undefined
              ? (VK_TOPOLOGIES[cmd.topology] || "triangle-list")
              : (topoBits === 1 ? "triangle-strip" : topoBits === 2 ? "line-list" : "triangle-list");
          const frontFaceCw = (pFlags & 8) !== 0;
          const targetFormat = getSwapchainFast(state.activeSwapchainId)?.wgpuFormat ?? format;
          const blendOn = Boolean(cmd.blendEnable) || alphaBlend;
          const isIntColorFmt = /(?:uint|sint)$/.test(targetFormat);
          const isUnblendableFloat =
            /^(?:r|rg|rgba)32float$/.test(targetFormat) &&
            !device.features?.has?.("float32-blendable");
          let blendDesc;
          if (blendOn && !isIntColorFmt && !isUnblendableFloat) {
            const colorOp = VK_BLEND_OPS[cmd.colorBlendOp] ?? "add";
            const alphaOp = VK_BLEND_OPS[cmd.alphaBlendOp] ?? "add";
            const colorMinMax = colorOp === "min" || colorOp === "max";
            const alphaMinMax = alphaOp === "min" || alphaOp === "max";
            blendDesc = {
              color: {
                srcFactor: colorMinMax
                  ? "one"
                  : (VK_BLEND_FACTORS[cmd.srcColorBlendFactor] ?? "src-alpha"),
                dstFactor: colorMinMax
                  ? "one"
                  : (VK_BLEND_FACTORS[cmd.dstColorBlendFactor] ?? "one-minus-src-alpha"),
                operation: colorOp,
              },
              alpha: {
                srcFactor: alphaMinMax
                  ? "one"
                  : (VK_BLEND_FACTORS[cmd.srcAlphaBlendFactor] ?? "one"),
                dstFactor: alphaMinMax
                  ? "one"
                  : (VK_BLEND_FACTORS[cmd.dstAlphaBlendFactor] ?? "one-minus-src-alpha"),
                operation: alphaOp,
              },
            };
          }
          const writeMask =
            cmd.colorWriteMask !== undefined ? (cmd.colorWriteMask & 0xf) : 0xf;
          const colorTarget = {
            format: targetFormat,
            ...(blendDesc ? { blend: blendDesc } : {}),
            ...(writeMask !== 0xf ? { writeMask } : {}),
          };
          const hasPrimitiveOverrides = Boolean(
            cmd.cullMode || topoBits !== 0 || cmd.topology !== undefined || frontFaceCw,
          );
          let targetCount = 1;
          if (typeof fs?.wgsl === "string") {
            const retMatch = fs.wgsl.match(/@fragment[\s\S]*?fn\s+\w+\s*\([\s\S]*?\)\s*->\s*([A-Za-z_]\w*)\s*\{/);
            if (retMatch) {
              const structMatch = fs.wgsl.match(new RegExp(`struct\\s+${retMatch[1]}\\s*\\{([\\s\\S]*?)\\}`));
              if (structMatch) {
                let maxLoc = 0;
                for (const m of structMatch[1].matchAll(/@location\s*\(\s*([0-3])\s*\)/g)) {
                  const loc = Number(m[1]);
                  if (loc > maxLoc) maxLoc = loc;
                }
                targetCount = maxLoc + 1;
              }
            }
          }
          const targets = Array.from({ length: targetCount }, () => ({ ...colorTarget }));
          const vsNonPushGroups = parseWgslBindGroups([vs?.wgsl], {
            excludeGroup: vs?.pushConstantGroup ?? null,
          });
          const fsNonPushGroups = parseWgslBindGroups([fs?.wgsl], {
            excludeGroup: fs?.pushConstantGroup ?? null,
          });
          const usedNonPushGroups = new Set([...vsNonPushGroups.keys(), ...fsNonPushGroups.keys()]);
          const vsPush = vs?.pushConstantGroup ?? null;
          const fsPush = fs?.pushConstantGroup ?? null;
          let finalVsModule = vs?.module;
          let finalVsWgsl = vs?.wgsl;
          let finalFsModule = fs?.module;
          let finalFsWgsl = fs?.wgsl;
          let resolvedPushGroup = vsPush ?? fsPush;
          if (vsPush !== null || fsPush !== null) {
            const collision =
              (vsPush !== null && usedNonPushGroups.has(vsPush)) ||
              (fsPush !== null && usedNonPushGroups.has(fsPush)) ||
              (vsPush !== null && fsPush !== null && vsPush !== fsPush);
            if (collision) {
              let targetGroup = 3;
              for (const candidate of [3, 2, 1, 0]) {
                if (!usedNonPushGroups.has(candidate)) {
                  targetGroup = candidate;
                  break;
                }
              }
              const getRemappedModule = (wgsl, oldG, newG) => {
                const patched = remapPushConstantGroupWgsl(wgsl, oldG, newG);
                let mod = state.remappedShaderModules.get(patched);
                if (!mod && typeof device.createShaderModule === "function") {
                  try {
                    mod = device.createShaderModule({ code: patched });
                    state.remappedShaderModules.set(patched, mod);
                  } catch {
                    mod = undefined;
                  }
                }
                return { wgsl: patched, module: mod };
              };
              if (vsPush !== null && vsPush !== targetGroup && typeof vs?.wgsl === "string") {
                const remapped = getRemappedModule(vs.wgsl, vsPush, targetGroup);
                finalVsWgsl = remapped.wgsl;
                if (remapped.module) finalVsModule = remapped.module;
              }
              if (fsPush !== null && fsPush !== targetGroup && typeof fs?.wgsl === "string") {
                const remapped = getRemappedModule(fs.wgsl, fsPush, targetGroup);
                finalFsWgsl = remapped.wgsl;
                if (remapped.module) finalFsModule = remapped.module;
              }
              resolvedPushGroup = targetGroup;
            }
          }
          const specEntries = state.specConstants.get(cmd.pipelineId);
          const vsConstants = buildStageConstants(finalVsWgsl, specEntries, 0x01);
          const fsConstants = buildStageConstants(finalFsWgsl, specEntries, 0x10);
          const pipelineDesc = {
            layout: "auto",
            vertex: {
              module: finalVsModule,
              entryPoint: "main",
              ...(vsConstants ? { constants: vsConstants } : {}),
              ...(vertexBuffers ? { buffers: vertexBuffers } : {}),
            },
            ...(finalFsModule || !fsId
              ? {
                  fragment: {
                    module: finalFsModule,
                    entryPoint: "main",
                    ...(fsConstants ? { constants: fsConstants } : {}),
                    targets,
                  },
                }
              : {}),
            ...(hasPrimitiveOverrides
              ? {
                  primitive: {
                    topology,
                    cullMode,
                    ...(frontFaceCw ? { frontFace: "cw" } : {}),
                  },
                }
              : {}),
            ...(depthEnable || cmd.stencilTestEnable || cmd.stencilFront || cmd.stencilBack
              ? {
                  depthStencil: (() => {
                    const hasStencil = Boolean(cmd.stencilTestEnable || cmd.stencilFront || cmd.stencilBack);
                    const mapStencilFace = (face) => ({
                      compare: VK_COMPARE_OPS[face?.compareOp] || "always",
                      failOp: VK_STENCIL_OPS[face?.failOp] || "keep",
                      depthFailOp: VK_STENCIL_OPS[face?.depthFailOp] || "keep",
                      passOp: VK_STENCIL_OPS[face?.passOp] || "keep",
                    });
                    return {
                      format: hasStencil ? "depth24plus-stencil8" : "depth24plus",
                      depthWriteEnabled: depthEnable
                        ? (cmd.depthWriteEnable !== undefined ? Boolean(cmd.depthWriteEnable) : true)
                        : false,
                      depthCompare: depthEnable
                        ? (VK_COMPARE_OPS[cmd.depthCompareOp] || "less-equal")
                        : "always",
                      ...(hasStencil
                        ? {
                            stencilFront: mapStencilFace(cmd.stencilFront),
                            stencilBack: mapStencilFace(cmd.stencilBack || cmd.stencilFront),
                            ...(cmd.stencilReadMask !== undefined
                              ? { stencilReadMask: cmd.stencilReadMask & 0xff }
                              : {}),
                            ...(cmd.stencilWriteMask !== undefined
                              ? { stencilWriteMask: cmd.stencilWriteMask & 0xff }
                              : {}),
                          }
                        : {}),
                      ...(state.depthBias && (topology === "triangle-list" || topology === "triangle-strip")
                        ? {
                            depthBias: Math.round(state.depthBias.constant),
                            depthBiasClamp: state.depthBias.clamp,
                            depthBiasSlopeScale: state.depthBias.slope,
                          }
                        : {}),
                    };
                  })(),
                }
              : {}),
            ...(() => {
              const rawMs = cmd.sampleCount || cmd.samples || 1;
              const msCount = rawMs > 1 ? 4 : 1;
              const msMask = cmd.sampleMask !== undefined ? (cmd.sampleMask >>> 0) : 0xffffffff;
              const alphaToCov = msCount > 1 && Boolean(cmd.alphaToCoverageEnable || cmd.alphaToCoverageEnabled);
              if (msCount > 1 || msMask !== 0xffffffff || alphaToCov) {
                return {
                  multisample: {
                    count: msCount,
                    ...(msMask !== 0xffffffff ? { mask: msMask } : {}),
                    ...(alphaToCov ? { alphaToCoverageEnabled: true } : {}),
                  },
                };
              }
              return {};
            })(),
          };
          if (typeof device.createRenderPipeline !== "function") {
            break;
          }
          const pipeCacheKey = JSON.stringify({
            vsHash: vs?.hash ?? vsId,
            fsHash: fs?.hash ?? fsId,
            layoutId: cmd.layoutId,
            resolvedPushGroup,
            vsConstants: vsConstants ?? null,
            fsConstants: fsConstants ?? null,
            vertexBuffers: pipelineDesc.vertex.buffers ?? null,
            targets,
            blendEnable: Boolean(cmd.blendEnable),
            cullMode,
            frontFace: frontFaceCw ? "cw" : "ccw",
            depthEnable: Boolean(depthEnable),
            depthCompare: pipelineDesc.depthStencil?.depthCompare ?? null,
            primitive: pipelineDesc.primitive ?? null,
            depthStencil: pipelineDesc.depthStencil ?? null,
            multisample: pipelineDesc.multisample ?? null,
          });
          let pipeline = state.renderPipelineCache.get(pipeCacheKey);
          if (pipeline) {
            state.stats.pipelineCacheHits++;
          } else {
            try {
              pipeline = device.createRenderPipeline(pipelineDesc);
              cacheSetBounded(state.renderPipelineCache, pipeCacheKey, pipeline, MAX_RENDER_PIPELINE_CACHE);
            } catch (err) {
              console.warn("[fex-webgpu] createRenderPipeline failed:", cmd.pipelineId, err?.message || String(err));
              break;
            }
          }
          const expectedBindGroups = parseWgslBindGroups([finalVsWgsl, finalFsWgsl], {
            excludeGroup: resolvedPushGroup,
          });
          const hasNonPushGroup = (w) =>
            typeof w === "string" &&
            AT_GROUP_RE.test(w.replace(NON_PUSH_GROUP_STRIP_RE, ""));
          const requiredVertexSlots = [];
          if (Array.isArray(pipelineDesc.vertex?.buffers)) {
            for (let slot = 0; slot < pipelineDesc.vertex.buffers.length; slot++) {
              if (pipelineDesc.vertex.buffers[slot]) requiredVertexSlots.push(slot);
            }
          }
          state.pipelines.set(cmd.pipelineId, {
            kind: "graphics",
            pipelineId: cmd.pipelineId,
            pipeline,
            pipelineDesc,
            colorFormat: targetFormat,
            variants: new Map(),
            depthEnable,
            pushConstantGroup: resolvedPushGroup,
            expectedBindGroups,
            requiredVertexSlots,
            hasWgslBindGroupInfo: hasNonPushGroup(finalVsWgsl) || hasNonPushGroup(finalFsWgsl),
            vsWgsl: finalVsWgsl,
            fsWgsl: finalFsWgsl,
          });
          if (debugTrace || globalThis.__fexGpuTrace) {
            logGpuTrace(
              `pipe=${cmd.pipelineId} vs=${vsId} fs=${fsId} pushG=${resolvedPushGroup} expGroups=${[...expectedBindGroups.keys()].join(",")} vboSlots=${requiredVertexSlots.join(",")} specVs=${JSON.stringify(vsConstants ?? null)} specFs=${JSON.stringify(fsConstants ?? null)}`,
            );
          }
          if (state.mruPipelineId === cmd.pipelineId) state.mruPipelineId = -1;
          break;
        }
        case WasmGpuVulkanOpcode.VK_CREATE_COMPUTE_PIPELINE: {
          const cs = state.shaders.get(cmd.csModuleId);
          if (!cs?.module || typeof device.createComputePipeline !== "function") {
            break;
          }
          const csConstants = buildStageConstants(cs?.wgsl, state.specConstants.get(cmd.pipelineId), 0x20);
          let pipeline;
          try {
            pipeline = device.createComputePipeline({
              layout: "auto",
              compute: {
                module: cs.module,
                entryPoint: "main",
                ...(csConstants ? { constants: csConstants } : {}),
              },
            });
          } catch (err) {
            console.warn("[fex-webgpu] createComputePipeline failed:", cmd.pipelineId, err?.message || String(err));
            break;
          }
          const hasNonPushComputeGroup =
            typeof cs?.wgsl === "string" &&
            /@group\s*\(/.test(
              cs.wgsl.replace(/\/\*\s*wasm_push_const\s*\*\/\s*@group\(\s*\d+\s*\)\s*@binding\(\s*0\s*\)/g, ""),
            );
          state.pipelines.set(cmd.pipelineId, {
            pipelineId: cmd.pipelineId,
            kind: "compute",
            pipeline,
            pushConstantGroup: cs?.pushConstantGroup ?? null,
            expectedBindGroups: parseWgslBindGroups([cs?.wgsl], {
              excludeGroup: cs?.pushConstantGroup ?? null,
            }),
            hasWgslBindGroupInfo: hasNonPushComputeGroup,
          });
          if (state.mruPipelineId === cmd.pipelineId) state.mruPipelineId = -1;
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS: {
          endCompute();
          endRender();
          if (cmd.swapchainId && (state.swapchains.has(cmd.swapchainId) || !state.activeSwapchainId)) {
            state.activeSwapchainId = cmd.swapchainId;
          }
          const isOffscreen = (cmd.flags & 1) !== 0 && cmd.framebufferId;
          const offscreenView = isOffscreen ? resolveImageView(cmd.framebufferId) : null;
          const view = offscreenView ?? getFrameSwapchainView();
          if (!view) break;
          const sc = getSwapchainFast(state.activeSwapchainId);
          const offscreenMeta = offscreenView
            ? (state.imageMeta.get(cmd.framebufferId) ?? state.imageViewMeta.get(cmd.framebufferId))
            : null;
          const scTex = !offscreenView ? getFrameSwapchainTex() : null;
          activeRenderPassFormat = offscreenMeta?.format ?? sc?.wgpuFormat ?? format;
          activeRenderPassFormats = [activeRenderPassFormat];
          const passSampleCount = offscreenMeta?.samples > 1 ? offscreenMeta.samples : 1;
          activeRenderPassSampleCount = passSampleCount;
          const rpWidth = cmd.width > 0 ? cmd.width : (sc?.width || canvas?.width || 256);
          const rpHeight = cmd.height > 0 ? cmd.height : (sc?.height || canvas?.height || 256);
          activeRenderPassWidth = Math.max(
            1,
            offscreenMeta?.width
              ? Math.min(offscreenMeta.width, cmd.width > 0 ? cmd.width : offscreenMeta.width)
              : (scTex?.width > 0 ? Math.min(rpWidth, scTex.width) : rpWidth),
          );
          activeRenderPassHeight = Math.max(
            1,
            offscreenMeta?.height
              ? Math.min(offscreenMeta.height, cmd.height > 0 ? cmd.height : offscreenMeta.height)
              : (scTex?.height > 0 ? Math.min(rpHeight, scTex.height) : rpHeight),
          );
          const useDepth = renderPassUsesDepth(cmdIndex);
          activeRenderPassDepthFormat = useDepth ? "depth24plus" : null;
          const depthStencilAttachment = useDepth
            ? {
                view: ensureDepthView(activeRenderPassWidth, activeRenderPassHeight, passSampleCount),
                depthClearValue: 1.0,
                depthLoadOp: "clear",
                depthStoreOp: "store",
              }
            : undefined;
          const clearValue = sanitizeClearColor(cmd);
          const loadOp = (cmd.flags & 2) !== 0 || cmd.loadOp === 0 ? "load" : "clear";
          if (loadOp === "clear") {
            state.stats.lastClearColor = clearValue;
          }
          const occlusionQuerySet = renderPassOcclusionQuerySet(cmdIndex);
          const rpDesc = {
            colorAttachments: [
              {
                view,
                clearValue,
                loadOp,
                storeOp: "store",
              },
            ],
            ...(depthStencilAttachment ? { depthStencilAttachment } : {}),
            ...(occlusionQuerySet ? { occlusionQuerySet } : {}),
          };
          beginRenderPassSafe(rpDesc);
          if (isOffscreen && offscreenView) {
            const fbBaseId = state.imageViewMeta.get(cmd.framebufferId)?.imageId;
            activeRenderPassImageIds =
              fbBaseId && fbBaseId !== cmd.framebufferId ? [cmd.framebufferId, fbBaseId] : [cmd.framebufferId];
            markImageWritten(fbBaseId || cmd.framebufferId);
          } else {
            activeRenderPassImageIds = [];
          }
          if (debugTrace || globalThis.__fexGpuTrace) {
            logGpuTrace(
              `rp fb=${cmd.framebufferId} off=${isOffscreen ? 1 : 0} view=${Boolean(offscreenView)} ${rpWidth}x${rpHeight} load=${loadOp} clr=${clearValue.r.toFixed(2)},${clearValue.g.toFixed(2)},${clearValue.b.toFixed(2)}`,
            );
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDERING:
        case WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDER_PASS_MRT: {
          endCompute();
          endRender();
          const isDynamicRendering = cmd.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_RENDERING;
          const loadOp = (cmd.flags & 1) !== 0 ? "load" : "clear";
          const storeOp = isDynamicRendering && (cmd.flags & 8) !== 0 ? "discard" : "store";
          const hasDepth = (cmd.flags & 2) !== 0 || renderPassUsesDepth(cmdIndex);
          const depthLoadOp = isDynamicRendering && (cmd.flags & 4) !== 0 ? "load" : "clear";
          const depthStoreOp = isDynamicRendering && (cmd.flags & 16) !== 0 ? "discard" : "store";
          const depthClearValue =
            isDynamicRendering && Number.isFinite(cmd.depthClear)
              ? Math.max(0, Math.min(1, cmd.depthClear))
              : 1.0;
          const sc = state.swapchains.get(state.activeSwapchainId);
          const rawColorIds = cmd.colorImageIds || [];
          const depthViewMeta = cmd.depthImageId ? state.imageViewMeta.get(cmd.depthImageId) : null;
          const depthViewIsStencilOnly = depthViewMeta?.aspect === "stencil-only";
          const resolvedDepthView =
            cmd.depthImageId && !depthViewIsStencilOnly ? resolveImageView(cmd.depthImageId) : null;
          const depthMeta =
            hasDepth && resolvedDepthView
              ? ((state.imageViews.has(cmd.depthImageId) ? depthViewMeta : null) ??
                  state.imageMeta.get(cmd.depthImageId) ??
                  depthViewMeta)
              : null;
          let firstValidMeta = null;
          for (const imgId of rawColorIds) {
            if (!imgId) continue;
            if (resolveImageView(imgId)) {
              firstValidMeta =
                (state.imageViews.has(imgId) ? state.imageViewMeta.get(imgId) : null) ??
                state.imageMeta.get(imgId) ??
                state.imageViewMeta.get(imgId) ??
                null;
              if (firstValidMeta) break;
            }
          }
          const refMeta = firstValidMeta ?? (rawColorIds.length === 0 ? depthMeta : null);
          const rpWidth = cmd.width > 0 ? cmd.width : (sc?.width || canvas?.width || 256);
          const rpHeight = cmd.height > 0 ? cmd.height : (sc?.height || canvas?.height || 256);
          activeRenderPassWidth = Math.max(
            1,
            refMeta?.width ? Math.min(refMeta.width, cmd.width > 0 ? cmd.width : refMeta.width) : rpWidth,
          );
          activeRenderPassHeight = Math.max(
            1,
            refMeta?.height ? Math.min(refMeta.height, cmd.height > 0 ? cmd.height : refMeta.height) : rpHeight,
          );
          let passSampleCount = Math.max(1, refMeta?.samples || 1);
          const clearValue = sanitizeClearColor(cmd);
          if (loadOp === "clear") {
            state.stats.lastClearColor = clearValue;
          }
          const colorFormats = [];
          const colorAttachments = [];
          const activeIds = [];
          const resolveIds = isDynamicRendering && cmd.resolveMode !== 0
            ? (cmd.resolveImageIds || (cmd.resolveImageId ? [cmd.resolveImageId] : null))
            : null;
          for (let ci = 0; ci < rawColorIds.length; ci++) {
            const imgId = rawColorIds[ci];
            const resolved = imgId ? resolveImageView(imgId) : null;
            if (!resolved) {
              if (rawColorIds.length === 1 && !hasDepth) {
                const scView = getFrameSwapchainView();
                if (scView && passSampleCount === 1) {
                  colorAttachments.push({
                    view: scView,
                    clearValue,
                    loadOp,
                    storeOp,
                  });
                  colorFormats.push(sc?.wgpuFormat ?? format);
                  continue;
                }
              }
              colorAttachments.push(null);
              colorFormats.push(null);
              continue;
            }
            const meta =
              (state.imageViews.has(imgId) ? state.imageViewMeta.get(imgId) : null) ??
              state.imageMeta.get(imgId) ??
              state.imageViewMeta.get(imgId);
            const dimMismatch =
              Boolean(meta?.width && meta?.height) &&
              (meta.width !== activeRenderPassWidth || meta.height !== activeRenderPassHeight);
            const sampleMismatch = (meta?.samples || 1) !== passSampleCount;
            if (dimMismatch || sampleMismatch) {
              colorAttachments.push(null);
              colorFormats.push(null);
              continue;
            }
            markImageWritten(meta?.imageId || imgId);
            activeIds.push(imgId);
            if (meta?.imageId && meta.imageId !== imgId) {
              activeIds.push(meta.imageId);
            }
            const viewIs3d =
              state.imageViewMeta.get(imgId)?.dimension === "3d" ||
              (!state.imageViews.has(imgId) && getImageFast(imgId)?.dimension === "3d");
            let resolveTarget;
            const resolveId = resolveIds?.[ci];
            if (resolveId && (meta?.samples || 1) > 1) {
              const rView = resolveImageView(resolveId);
              const rMeta = state.imageMeta.get(resolveId) ?? state.imageViewMeta.get(resolveId);
              const rDimOk =
                !rMeta?.width ||
                (rMeta.width === activeRenderPassWidth && rMeta.height === activeRenderPassHeight);
              const rSampleOk = (rMeta?.samples || 1) === 1;
              const rFmtOk = !rMeta?.format || !meta?.format || rMeta.format === meta.format;
              if (rView && rDimOk && rSampleOk && rFmtOk) {
                resolveTarget = rView;
                markImageWritten(resolveId);
                activeIds.push(resolveId);
              }
            }
            colorAttachments.push({
              view: resolved,
              clearValue,
              loadOp,
              storeOp,
              ...(resolveTarget ? { resolveTarget } : {}),
              ...(viewIs3d ? { depthSlice: 0 } : {}),
            });
            colorFormats.push(meta?.format ?? sc?.wgpuFormat ?? format);
          }
          if (colorAttachments.length === 0 && !hasDepth) {
            const scView = getFrameSwapchainView();
            if (!scView) break;
            colorAttachments.push({
              view: scView,
              clearValue,
              loadOp,
              storeOp,
            });
            colorFormats.push(sc?.wgpuFormat ?? format);
            passSampleCount = 1;
          } else if (colorAttachments.length > 0 && colorAttachments.every((a) => a === null) && !hasDepth) {
            const scView = getFrameSwapchainView();
            if (!scView) break;
            colorAttachments.length = 0;
            colorFormats.length = 0;
            colorAttachments.push({
              view: scView,
              clearValue,
              loadOp,
              storeOp,
            });
            colorFormats.push(sc?.wgpuFormat ?? format);
            passSampleCount = 1;
          }
          const depthMatchesPass =
            Boolean(resolvedDepthView) &&
            (!depthMeta?.width ||
              (depthMeta.width === activeRenderPassWidth && depthMeta.height === activeRenderPassHeight)) &&
            (depthMeta?.samples || 1) === passSampleCount;
          const depthView = hasDepth
            ? (depthMatchesPass
                ? resolvedDepthView
                : ensureDepthView(activeRenderPassWidth, activeRenderPassHeight, passSampleCount))
            : null;
          const effectiveDepthMeta = depthMatchesPass ? depthMeta : null;
          const depthHasDepth = effectiveDepthMeta?.format !== "stencil8";
          const depthHasStencil =
            depthViewMeta?.aspect === "depth-only"
              ? false
              : Boolean(effectiveDepthMeta?.format?.includes("stencil"));
          activeRenderPassFormat = colorFormats.find((f) => Boolean(f)) ?? null;
          activeRenderPassFormats = colorFormats;
          activeRenderPassSampleCount = passSampleCount;
          activeRenderPassDepthFormat = depthView ? (effectiveDepthMeta?.format ?? "depth24plus") : null;
          const depthReadOnly = isDynamicRendering && (cmd.flags & 32) !== 0;
          const stencilReadOnly = isDynamicRendering && (cmd.flags & 64) !== 0;
          const depthStencilAttachment = depthView
            ? {
                view: depthView,
                ...(depthHasDepth
                  ? (depthReadOnly
                      ? { depthReadOnly: true }
                      : {
                          depthClearValue,
                          depthLoadOp,
                          depthStoreOp,
                        })
                  : {}),
                ...(depthHasStencil
                  ? (stencilReadOnly
                      ? { stencilReadOnly: true }
                      : {
                          stencilClearValue: 0,
                          stencilLoadOp: depthLoadOp,
                          stencilStoreOp: depthStoreOp,
                        })
                  : {}),
              }
            : undefined;
          if (!depthStencilAttachment && colorAttachments.every((a) => a === null)) {
            break;
          }
          const occlusionQuerySet = renderPassOcclusionQuerySet(cmdIndex);
          const mrtDesc = {
            colorAttachments,
            ...(depthStencilAttachment ? { depthStencilAttachment } : {}),
            ...(occlusionQuerySet ? { occlusionQuerySet } : {}),
          };
          beginRenderPassSafe(mrtDesc);
          if (depthView && cmd.depthImageId > 0 && (!depthReadOnly || (depthHasStencil && !stencilReadOnly))) {
            activeIds.push(cmd.depthImageId);
            const depthBaseId = state.imageViewMeta.get(cmd.depthImageId)?.imageId;
            if (depthBaseId && depthBaseId !== cmd.depthImageId) {
              activeIds.push(depthBaseId);
            }
          }
          activeRenderPassImageIds = activeIds;
          if (debugTrace || globalThis.__fexGpuTrace) {
            logGpuTrace(
              `beginRendering rp=${activeRenderPassWidth}x${activeRenderPassHeight} load=${loadOp} depth=${Boolean(depthStencilAttachment)} clr=${clearValue.r.toFixed(2)},${clearValue.g.toFixed(2)},${clearValue.b.toFixed(2)}`,
            );
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_BIND_PIPELINE: {
          const entry = getPipelineFast(cmd.pipelineId);
          if (!entry) break;
          if (cmd.bindPoint === 1) {
            activeComputePipeline = entry.pipeline;
            activeComputePipelineEntry = entry;
            const hadPass = Boolean(computePass);
            const pass = ensureCompute();
            if (hadPass) {
              syncComputePassState(pass);
            }
          } else {
            cmdActiveGraphicsPipelineEntry = entry;
            if (renderPass) {
              activeGraphicsPipelineEntry = entry;
              resolveDynamicGraphicsPipeline(renderPass, entry);
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_BIND_BIND_GROUP: {
          const bg = getBindGroupFast(cmd.groupId);
          if (!bg) break;
          const isCompute = cmd.bindPoint === 1;
          const targetMap = isCompute ? computeBoundDescriptorSets : cmdBoundDescriptorSets;
          let rec = targetMap.get(cmd.setIndex);
          if (rec) {
            rec.bg = bg;
            rec.flags = cmd.flags;
            rec.dynamicOffset = cmd.dynamicOffset;
          } else {
            rec = {
              bg,
              flags: cmd.flags,
              dynamicOffset: cmd.dynamicOffset,
            };
            targetMap.set(cmd.setIndex, rec);
          }
          if (!isCompute && renderPass) {
            passBoundDescriptorSets.set(cmd.setIndex, rec);
            if (state.unnormalizedSamplers.size > 0) {
              dynamicStateEpoch++;
            }
          }
          const targetPass = isCompute ? computePass : renderPass;
          const targetPipeline = isCompute ? activeComputePipeline : activeGraphicsPipeline;
          const activeEntry = isCompute ? activeComputePipelineEntry : activeGraphicsPipelineEntry;
          if (!targetPass || !targetPipeline) break;
          applyDescriptorSetToPass(
            targetPass,
            targetPipeline,
            activeEntry,
            isCompute,
            cmd.setIndex,
            bg,
            cmd.flags,
            cmd.dynamicOffset,
          );
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_BIND_VERTEX_BUFFERS: {
          const slot = cmd.firstBinding >>> 0;
          const maxVb = device.limits?.maxVertexBuffers || 8;
          if (slot >= maxVb) break;
          const buf = getBufferFast(cmd.bufferId);
          if (buf) {
            let offset = Number.isFinite(cmd.offsetBytes) ? Math.max(0, Math.trunc(cmd.offsetBytes)) : 0;
            offset = offset - (offset % 4);
            const prevCmdVb = cmdBoundVertexBuffers.get(slot);
            if (prevCmdVb) {
              prevCmdVb.buf = buf;
              prevCmdVb.offset = offset;
              prevCmdVb.bufferId = cmd.bufferId;
            } else {
              cmdBoundVertexBuffers.set(slot, { buf, offset, bufferId: cmd.bufferId });
            }
            if (renderPass) {
              const cached = passLastVertexBuffers.get(slot);
              if (cached) {
                if (cached.buf !== buf || cached.offset !== offset) {
                  cached.buf = buf;
                  cached.offset = offset;
                  cached.bufferId = cmd.bufferId;
                  renderPass.setVertexBuffer(slot, buf, offset);
                }
              } else {
                passLastVertexBuffers.set(slot, getPassVbRec(slot, buf, offset, cmd.bufferId));
                renderPass.setVertexBuffer(slot, buf, offset);
              }
            }
          } else {
            cmdBoundVertexBuffers.delete(slot);
            passLastVertexBuffers.delete(slot);
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_BIND_INDEX_BUFFER: {
          const buf = getBufferFast(cmd.bufferId);
          if (buf) {
            const indexFormat = cmd.indexType === 1 ? "uint32" : "uint16";
            const align = cmd.indexType === 1 ? 4 : 2;
            let offset = Number.isFinite(cmd.offsetBytes) ? Math.max(0, Math.trunc(cmd.offsetBytes)) : 0;
            offset = offset - (offset % align);
            if (cmdBoundIndexBuffer.indexFormat !== indexFormat) {
              dynamicStateEpoch++;
            }
            cmdBoundIndexBuffer.buf = buf;
            cmdBoundIndexBuffer.bufferId = cmd.bufferId;
            cmdBoundIndexBuffer.indexFormat = indexFormat;
            cmdBoundIndexBuffer.offset = offset;
            if (renderPass && typeof renderPass.setIndexBuffer === "function") {
              if (
                passLastIndexBuffer.buf !== buf ||
                passLastIndexBuffer.indexFormat !== indexFormat ||
                passLastIndexBuffer.offset !== offset
              ) {
                passLastIndexBuffer.buf = buf;
                passLastIndexBuffer.indexFormat = indexFormat;
                passLastIndexBuffer.offset = offset;
                renderPass.setIndexBuffer(buf, indexFormat, offset);
              }
            }
          } else {
            if (cmdBoundIndexBuffer.buf !== null) dynamicStateEpoch++;
            cmdBoundIndexBuffer.buf = null;
            cmdBoundIndexBuffer.bufferId = 0;
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_DRAW:
          if (renderPass && cmd.vertexCount > 0 && cmd.instanceCount > 0) {
            const firstVertex = Number.isFinite(cmd.firstVertex)
              ? (cmd.firstVertex < 0 ? 0 : Math.trunc(cmd.firstVertex))
              : 0;
            const firstInstance = Number.isFinite(cmd.firstInstance)
              ? (cmd.firstInstance < 0 ? 0 : Math.trunc(cmd.firstInstance))
              : 0;
            try {
              prepareDraw();
              renderPass.draw(
                cmd.vertexCount >>> 0,
                cmd.instanceCount >>> 0,
                firstVertex,
                firstInstance,
              );
              finishDraw();
            } catch (err) {
              recordDrawError(err);
            }
          }
          break;
        case WasmGpuVulkanOpcode.VK_CMD_DRAW_INDEXED:
          if (
            renderPass &&
            cmd.indexCount > 0 &&
            cmd.instanceCount > 0 &&
            cmdBoundIndexBuffer.buf &&
            typeof renderPass.drawIndexed === "function"
          ) {
            const firstIndex = Number.isFinite(cmd.firstIndex)
              ? (cmd.firstIndex < 0 ? 0 : Math.trunc(cmd.firstIndex))
              : 0;
            const firstInstance = Number.isFinite(cmd.firstInstance)
              ? (cmd.firstInstance < 0 ? 0 : Math.trunc(cmd.firstInstance))
              : 0;
            const vertexOffset = Number.isFinite(cmd.vertexOffset) ? (cmd.vertexOffset | 0) : 0;
            try {
              prepareDraw();
              syncPassIndexBuffer(renderPass);
              if (cmdBoundIndexBuffer.bufferId) {
                state.encoderReadBuffers.add(cmdBoundIndexBuffer.bufferId);
              }
              renderPass.drawIndexed(
                cmd.indexCount >>> 0,
                cmd.instanceCount >>> 0,
                firstIndex,
                vertexOffset,
                firstInstance,
              );
              finishDraw();
            } catch (err) {
              recordDrawError(err);
            }
          }
          break;
        case WasmGpuVulkanOpcode.VK_CMD_SET_VIEWPORT:
        case WasmGpuVulkanOpcode.VK_CMD_SET_VIEWPORT_WITH_COUNT: {
          if (cmd.type === WasmGpuVulkanOpcode.VK_CMD_SET_VIEWPORT_WITH_COUNT && cmd.count === 0) {
            break;
          }
          const prevNegY = Boolean(cmdViewport && cmdViewport.height < 0);
          cmdViewportScratch.x = cmd.x;
          cmdViewportScratch.y = cmd.y;
          cmdViewportScratch.width = cmd.width;
          cmdViewportScratch.height = cmd.height;
          cmdViewportScratch.minDepth = cmd.minDepth;
          cmdViewportScratch.maxDepth = cmd.maxDepth;
          cmdViewport = cmdViewportScratch;
          if (prevNegY !== (cmd.height < 0)) dynamicStateEpoch++;
          if (renderPass) applyViewportToPass(renderPass, cmdViewport);
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_SET_SCISSOR:
        case WasmGpuVulkanOpcode.VK_CMD_SET_SCISSOR_WITH_COUNT:
          if (cmd.type === WasmGpuVulkanOpcode.VK_CMD_SET_SCISSOR_WITH_COUNT && cmd.count === 0) {
            break;
          }
          cmdScissorScratch.x = cmd.x;
          cmdScissorScratch.y = cmd.y;
          cmdScissorScratch.width = cmd.width;
          cmdScissorScratch.height = cmd.height;
          cmdScissor = cmdScissorScratch;
          if (renderPass) applyScissorToPass(renderPass, cmdScissor);
          break;
        case WasmGpuVulkanOpcode.VK_CMD_DISPATCH:
          if (
            activeComputePipeline &&
            Number.isFinite(cmd.groupX) &&
            Number.isFinite(cmd.groupY) &&
            Number.isFinite(cmd.groupZ) &&
            cmd.groupX > 0 &&
            cmd.groupY > 0 &&
            cmd.groupZ > 0
          ) {
            const maxWg = device.limits?.maxComputeWorkgroupsPerDimension || 65535;
            const gx = Math.min(maxWg, Math.trunc(cmd.groupX));
            const gy = Math.min(maxWg, Math.trunc(cmd.groupY));
            const gz = Math.min(maxWg, Math.trunc(cmd.groupZ));
            if (gx > 0 && gy > 0 && gz > 0) {
              const pass = ensureCompute();
              flushPendingPushConstants();
              for (const rec of computeBoundDescriptorSets.values()) {
                markBindGroupReadBuffers(rec?.bg);
              }
              if (typeof pass.dispatchWorkgroups === "function") {
                pass.dispatchWorkgroups(gx, gy, gz);
              }
              invalidateComputeStorageShadows();
              didDrawSincePush = true;
            }
          }
          break;
        case WasmGpuVulkanOpcode.VK_CMD_DRAW_INDIRECT: {
          const buf = getBufferFast(cmd.bufferId);
          if (buf && Number.isFinite(cmd.drawCount) && cmd.drawCount > 0 && typeof renderPass?.drawIndirect === "function") {
            const rawStride = Number.isFinite(cmd.stride) && cmd.stride > 0 ? Math.trunc(cmd.stride) : 16;
            const stride = Math.max(16, rawStride - (rawStride % 4));
            const rawOff = Number.isFinite(cmd.offset) ? Math.max(0, Math.trunc(cmd.offset)) : 0;
            const baseOff = rawOff - (rawOff % 4);
            const bufSize = state.bufferSizes.get(cmd.bufferId) || buf.size || 0;
            const reqCount = Math.min(65536, Math.trunc(cmd.drawCount));
            const maxDraws =
              bufSize > 0
                ? (bufSize >= baseOff + 16 ? Math.floor((bufSize - baseOff - 16) / stride) + 1 : 0)
                : reqCount;
            const count = Math.min(reqCount, maxDraws);
            if (count > 0) {
              runDrawSafe(() => {
                state.encoderReadBuffers.add(cmd.bufferId);
                for (let i = 0; i < count; i++) {
                  renderPass.drawIndirect(buf, baseOff + i * stride);
                }
              });
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_DRAW_INDEXED_INDIRECT: {
          const buf = getBufferFast(cmd.bufferId);
          if (
            buf &&
            Number.isFinite(cmd.drawCount) &&
            cmd.drawCount > 0 &&
            cmdBoundIndexBuffer.buf &&
            typeof renderPass?.drawIndexedIndirect === "function"
          ) {
            const rawStride = Number.isFinite(cmd.stride) && cmd.stride > 0 ? Math.trunc(cmd.stride) : 20;
            const stride = Math.max(20, rawStride - (rawStride % 4));
            const rawOff = Number.isFinite(cmd.offset) ? Math.max(0, Math.trunc(cmd.offset)) : 0;
            const baseOff = rawOff - (rawOff % 4);
            const bufSize = state.bufferSizes.get(cmd.bufferId) || buf.size || 0;
            const reqCount = Math.min(65536, Math.trunc(cmd.drawCount));
            const maxDraws =
              bufSize > 0
                ? (bufSize >= baseOff + 20 ? Math.floor((bufSize - baseOff - 20) / stride) + 1 : 0)
                : reqCount;
            const count = Math.min(reqCount, maxDraws);
            if (count > 0) {
              runDrawSafe(() => {
                syncPassIndexBuffer(renderPass);
                if (cmdBoundIndexBuffer.bufferId) {
                  state.encoderReadBuffers.add(cmdBoundIndexBuffer.bufferId);
                }
                state.encoderReadBuffers.add(cmd.bufferId);
                for (let i = 0; i < count; i++) {
                  renderPass.drawIndexedIndirect(buf, baseOff + i * stride);
                }
              });
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_DISPATCH_INDIRECT: {
          const buf = getBufferFast(cmd.bufferId);
          if (buf && activeComputePipeline) {
            const rawOff = Number.isFinite(cmd.offset) ? Math.max(0, Math.trunc(cmd.offset)) : 0;
            const baseOff = rawOff - (rawOff % 4);
            const bufSize = state.bufferSizes.get(cmd.bufferId) || buf.size || 0;
            if (bufSize === 0 || bufSize >= baseOff + 12) {
              const pass = ensureCompute();
              flushPendingPushConstants();
              state.encoderReadBuffers.add(cmd.bufferId);
              for (const rec of computeBoundDescriptorSets.values()) {
                markBindGroupReadBuffers(rec?.bg);
              }
              if (typeof pass.dispatchWorkgroupsIndirect === "function") {
                pass.dispatchWorkgroupsIndirect(buf, baseOff);
              }
              invalidateComputeStorageShadows();
              didDrawSincePush = true;
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_SET_BLEND_CONSTANTS:
          cmdBlendConstant = {
            r: Number.isFinite(cmd.r) ? cmd.r : 0,
            g: Number.isFinite(cmd.g) ? cmd.g : 0,
            b: Number.isFinite(cmd.b) ? cmd.b : 0,
            a: Number.isFinite(cmd.a) ? cmd.a : 0,
          };
          if (renderPass && typeof renderPass.setBlendConstant === "function") {
            renderPass.setBlendConstant(cmdBlendConstant);
          }
          break;
        case WasmGpuVulkanOpcode.VK_CMD_SET_STENCIL_REFERENCE:
          cmdStencilReference = cmd.reference >>> 0;
          if (renderPass && typeof renderPass.setStencilReference === "function") {
            renderPass.setStencilReference(cmdStencilReference);
          }
          break;
        case WasmGpuVulkanOpcode.VK_CMD_SET_PRIMITIVE_TOPOLOGY:
        case WasmGpuVulkanOpcode.VK_CMD_SET_CULL_MODE:
        case WasmGpuVulkanOpcode.VK_CMD_SET_FRONT_FACE:
        case WasmGpuVulkanOpcode.VK_CMD_SET_EXTENDED_DYNAMIC_STATE: {
          const COMPARE_OPS = VK_COMPARE_OPS;
          const TOPOLOGIES = VK_TOPOLOGIES;
          const stateKind =
            cmd.type === WasmGpuVulkanOpcode.VK_CMD_SET_CULL_MODE
              ? 0
              : cmd.type === WasmGpuVulkanOpcode.VK_CMD_SET_FRONT_FACE
                ? 1
                : cmd.type === WasmGpuVulkanOpcode.VK_CMD_SET_PRIMITIVE_TOPOLOGY
                  ? 2
                  : cmd.stateKind;
          const val0 =
            cmd.type === WasmGpuVulkanOpcode.VK_CMD_SET_EXTENDED_DYNAMIC_STATE
              ? cmd.value0
              : (cmd.value ?? cmd.value0 ?? 0);
          let dynChanged = false;
          switch (stateKind) {
            case 0: {
              const nextVal = val0 === 1 ? "front" : val0 === 2 ? "back" : "none";
              if (dynamicState.cullMode !== nextVal) {
                dynamicState.cullMode = nextVal;
                dynChanged = true;
              }
              break;
            }
            case 1: {
              const nextVal = val0 === 1 ? "cw" : "ccw";
              if (dynamicState.frontFace !== nextVal) {
                dynamicState.frontFace = nextVal;
                dynChanged = true;
              }
              break;
            }
            case 2: {
              const nextVal = TOPOLOGIES[val0] || "triangle-list";
              if (dynamicState.topology !== nextVal) {
                dynamicState.topology = nextVal;
                dynChanged = true;
              }
              break;
            }
            case 3: {
              const nextVal = Boolean(val0);
              if (dynamicState.depthTestEnable !== nextVal) {
                dynamicState.depthTestEnable = nextVal;
                dynChanged = true;
              }
              break;
            }
            case 4: {
              const nextVal = Boolean(val0);
              if (dynamicState.depthWriteEnable !== nextVal) {
                dynamicState.depthWriteEnable = nextVal;
                dynChanged = true;
              }
              break;
            }
            case 5: {
              const nextVal = COMPARE_OPS[val0] || "less-equal";
              if (dynamicState.depthCompare !== nextVal) {
                dynamicState.depthCompare = nextVal;
                dynChanged = true;
              }
              break;
            }
            case 6: {
              const nextVal = Boolean(val0);
              if (dynamicState.stencilTestEnable !== nextVal) {
                dynamicState.stencilTestEnable = nextVal;
                dynChanged = true;
              }
              break;
            }
            case 7:
              if (Number.isFinite(val0) && val0 >= 0 && val0 < 8) {
                if (!dynamicState.vertexStrides) dynamicState.vertexStrides = new Map();
                const maxStride = device.limits?.maxVertexBufferArrayStride || 2048;
                const rawStride = Number.isFinite(cmd.value1) ? ((cmd.value1 >>> 0) & ~3) : 0;
                const nextSlot = Math.floor(val0);
                const nextStride = Math.min(maxStride, rawStride);
                if (dynamicState.vertexStrides.get(nextSlot) !== nextStride) {
                  dynamicState.vertexStrides.set(nextSlot, nextStride);
                  dynChanged = true;
                }
              }
              break;
            case 8: {
              const nextVal = Boolean(val0);
              if (dynamicState.blendEnable !== nextVal) {
                dynamicState.blendEnable = nextVal;
                dynChanged = true;
              }
              break;
            }
            case 9: {
              const nextVal = val0 & 0xf;
              if (dynamicState.colorWriteMask !== nextVal) {
                dynamicState.colorWriteMask = nextVal;
                dynChanged = true;
              }
              break;
            }
            default:
              break;
          }
          if (dynChanged) {
            dynamicStateEpoch++;
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_COPY_IMAGE_TO_BUFFER: {
          endCompute();
          endRender();
          const srcIsSwapchain =
            cmd.srcImageId === state.activeSwapchainId || state.swapchains.has(cmd.srcImageId);
          const srcTex = srcIsSwapchain ? getFrameSwapchainTex() : getImageFast(cmd.srcImageId);
          const dstBuf = getBufferFast(cmd.dstBufferId);
          if (srcTex && dstBuf && cmd.width > 0 && cmd.height > 0) {
            const scMeta = srcIsSwapchain ? getSwapchainFast(cmd.srcImageId || state.activeSwapchainId) : null;
            const srcMeta = srcIsSwapchain
              ? {
                  width: scMeta?.width || srcTex.width || cmd.width,
                  height: scMeta?.height || srcTex.height || cmd.height,
                  format: scMeta?.wgpuFormat ?? format,
                  mipLevels: 1,
                  depthOrLayers: 1,
                  samples: 1,
                  isCompressed: false,
                }
              : state.imageMeta.get(cmd.srcImageId);
            const srcFmt = srcMeta?.format;
            if ((srcMeta?.samples || 1) > 1 || srcFmt === "depth24plus") {
              break;
            }
            let srcAspect;
            if (srcFmt === "depth24plus-stencil8") {
              if (cmd.aspectMask !== 4) break;
              srcAspect = "stencil-only";
            } else if (srcFmt === "depth32float-stencil8") {
              srcAspect = cmd.aspectMask === 4 ? "stencil-only" : "depth-only";
            } else if (srcFmt?.startsWith("depth")) {
              srcAspect = "depth-only";
            } else if (srcFmt === "stencil8") {
              srcAspect = "stencil-only";
            }
            const is3d = srcTex.dimension === "3d";
            const isCompressed = srcMeta ? srcMeta.isCompressed : (cmd.flags & 1) !== 0;
            const mipLevel = Math.min(
              Number.isFinite(cmd.mipLevel) ? Math.max(0, Math.trunc(cmd.mipLevel)) : 0,
              Math.max(0, (srcMeta?.mipLevels || 1) - 1),
            );
            const mipW = srcMeta?.width ? Math.max(1, srcMeta.width >> mipLevel) : cmd.width;
            const mipH = srcMeta?.height ? Math.max(1, srcMeta.height >> mipLevel) : cmd.height;
            const rawD = srcMeta?.depthOrLayers || 1;
            const mipD = is3d ? Math.max(1, rawD >> mipLevel) : rawD;
            const w = Math.max(1, Math.min(Math.trunc(cmd.width), mipW));
            const h = Math.max(1, Math.min(Math.trunc(cmd.height), mipH));
            const rawSlice = cmd.z ?? cmd.originZ ?? cmd.arrayLayer ?? 0;
            const arrayLayer = Math.min(
              Number.isFinite(rawSlice) ? Math.max(0, Math.trunc(rawSlice)) : 0,
              Math.max(0, mipD - 1),
            );
            const reqD = Number.isFinite(cmd.depth) ? Math.max(1, Math.trunc(cmd.depth)) : 1;
            const copyD = Math.max(1, Math.min(reqD, mipD - arrayLayer));
            const blockBytes =
              srcMeta?.format?.startsWith("bc1") || srcMeta?.format?.startsWith("bc4") ? 8 : 16;
            const texelBytes = webGpuTexelBytes(srcMeta?.format);
            const minRowBytes = isCompressed
              ? Math.max(1, Math.ceil(w / 4)) * blockBytes
              : w * texelBytes;
            const reqBpr = Number.isFinite(cmd.bytesPerRow) ? Math.max(0, Math.trunc(cmd.bytesPerRow)) : 0;
            const rawBpr = Math.max(minRowBytes, reqBpr || minRowBytes);
            const alignedBpr = (rawBpr + 255) & ~255;
            const minRows = isCompressed ? Math.max(1, Math.ceil(h / 4)) : h;
            const reqRows = Number.isFinite(cmd.rowsPerImage) ? Math.max(0, Math.trunc(cmd.rowsPerImage)) : 0;
            const rowsPerImage = Math.max(minRows, reqRows || minRows);
            const copySize = isCompressed
              ? [Math.max(4, (w + 3) & ~3), Math.max(4, (h + 3) & ~3), copyD]
              : [w, h, copyD];
            const dstOffset = Number.isFinite(cmd.dstOffset) ? Math.max(0, Math.trunc(cmd.dstOffset)) : 0;
            const totalRows = copyD > 1 ? rowsPerImage * (copyD - 1) + minRows : minRows;
            const dstBufSize = state.bufferSizes.get(cmd.dstBufferId) || 0;
            const minDirectBytes =
              totalRows > 1 ? alignedBpr * (totalRows - 1) + minRowBytes : minRowBytes;
            const directOob = dstBufSize > 0 && dstOffset + minDirectBytes > dstBufSize;
            const enc = ensureEncoder();
            const srcCopy = {
              texture: srcTex,
              mipLevel,
              origin: { x: 0, y: 0, z: arrayLayer },
              ...(srcAspect ? { aspect: srcAspect } : {}),
            };
            if (rawBpr % 256 === 0 && dstOffset % 4 === 0 && !directOob) {
              enc.copyTextureToBuffer?.(
                srcCopy,
                {
                  buffer: dstBuf,
                  offset: dstOffset,
                  bytesPerRow: alignedBpr,
                  rowsPerImage,
                },
                copySize,
              );
              didRecordEncoderWork = true;
              state.bufferShadow.delete(cmd.dstBufferId);
            } else {
              const needed = alignedBpr * totalRows;
              if (!state.readbackScratch || state.readbackScratchSize < needed) {
                state.readbackScratch?.destroy?.();
                state.readbackScratch = device.createBuffer({
                  size: Math.max(256, needed),
                  usage: 0x0008 | 0x0004,
                });
                state.readbackScratchSize = Math.max(256, needed);
              }
              enc.copyTextureToBuffer?.(
                srcCopy,
                {
                  buffer: state.readbackScratch,
                  offset: 0,
                  bytesPerRow: alignedBpr,
                  rowsPerImage,
                },
                copySize,
              );
              const dstBufSize = state.bufferSizes.get(cmd.dstBufferId) || Infinity;
              const rowCopyBytes = (rawBpr + 3) & ~3;
              for (let z = 0; z < copyD; z++) {
                for (let row = 0; row < minRows; row++) {
                  const linearRow = z * rowsPerImage + row;
                  const rawDstOff = dstOffset + linearRow * rawBpr;
                  const dstOff = rawDstOff - (rawDstOff % 4);
                  const maxAvail = Number.isFinite(dstBufSize)
                    ? Math.max(0, dstBufSize - dstOff - ((dstBufSize - dstOff) % 4))
                    : rowCopyBytes;
                  const copyLen = Math.min(rowCopyBytes, maxAvail);
                  if (copyLen > 0) {
                    enc.copyBufferToBuffer?.(
                      state.readbackScratch,
                      linearRow * alignedBpr,
                      dstBuf,
                      dstOff,
                      copyLen,
                    );
                  }
                }
              }
              didRecordEncoderWork = true;
              state.bufferShadow.delete(cmd.dstBufferId);
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_CLEAR_COLOR_IMAGE: {
          endCompute();
          endRender();
          const isSwapchainTarget =
            cmd.imageId === state.activeSwapchainId || state.swapchains.has(cmd.imageId);
          const tex = isSwapchainTarget ? null : getImageFast(cmd.imageId);
          if (!isSwapchainTarget && !tex) break;
          const meta = tex ? state.imageMeta.get(cmd.imageId) : null;
          if (
            meta?.isCompressed ||
            meta?.format?.startsWith("depth") ||
            meta?.format === "stencil8" ||
            meta?.format?.endsWith("snorm") ||
            meta?.format === "rgb9e5ufloat"
          ) {
            break;
          }
          const is3d = tex?.dimension === "3d";
          const maxMips = tex ? Math.max(1, meta?.mipLevels || 1) : 1;
          const maxLayers = tex && !is3d ? Math.max(1, meta?.depthOrLayers || 1) : 1;
          const baseMip = Math.min(Math.max(0, cmd.baseMipLevel || 0), maxMips - 1);
          const baseLayer = is3d ? 0 : Math.min(Math.max(0, cmd.baseArrayLayer || 0), maxLayers - 1);
          const rawLevels =
            cmd.levelCount === 0xffffffff ? maxMips - baseMip : Math.max(1, cmd.levelCount || 1);
          const rawLayers = is3d
            ? 1
            : (cmd.layerCount === 0xffffffff ? maxLayers - baseLayer : Math.max(1, cmd.layerCount || 1));
          const levels = tex ? Math.max(1, Math.min(rawLevels, maxMips - baseMip)) : 1;
          const layers = tex && !is3d ? Math.max(1, Math.min(rawLayers, maxLayers - baseLayer)) : 1;
          const clearValue = sanitizeClearColor(cmd);
          state.stats.lastClearColor = clearValue;
          const enc = ensureEncoder();
          if (levels === 1 && layers === 1) {
            const view = tex?.createView
              ? (baseMip === 0 && baseLayer === 0 && maxLayers === 1 && !is3d
                  ? (resolveImageView(cmd.imageId) ?? tex.createView())
                  : tex.createView({
                      dimension: is3d ? "3d" : "2d",
                      baseMipLevel: baseMip,
                      mipLevelCount: 1,
                      ...(is3d ? {} : { baseArrayLayer: baseLayer, arrayLayerCount: 1 }),
                    }))
              : getFrameSwapchainView();
            if (is3d) {
              const mipDepth = Math.max(1, (meta?.depthOrLayers || tex?.depthOrArrayLayers || 1) >> baseMip);
              for (let z = 0; z < mipDepth; z++) {
                clearColorViewSafe(enc, view, clearValue, z);
              }
            } else {
              clearColorViewSafe(enc, view, clearValue);
            }
          } else {
            for (let m = 0; m < levels; m++) {
              const curMip = baseMip + m;
              if (is3d) {
                const view = tex?.createView
                  ? tex.createView({
                      dimension: "3d",
                      baseMipLevel: curMip,
                      mipLevelCount: 1,
                    })
                  : getFrameSwapchainView();
                const mipDepth = Math.max(1, (meta?.depthOrLayers || tex?.depthOrArrayLayers || 1) >> curMip);
                for (let z = 0; z < mipDepth; z++) {
                  clearColorViewSafe(enc, view, clearValue, z);
                }
              } else {
                for (let l = 0; l < layers; l++) {
                  const view = tex?.createView
                    ? tex.createView({
                        dimension: "2d",
                        baseMipLevel: curMip,
                        mipLevelCount: 1,
                        baseArrayLayer: baseLayer + l,
                        arrayLayerCount: 1,
                      })
                    : getFrameSwapchainView();
                  clearColorViewSafe(enc, view, clearValue);
                }
              }
            }
          }
          if (tex) markImageWritten(cmd.imageId);
          if (debugTrace || globalThis.__fexGpuTrace) {
            logGpuTrace(`clear img=${cmd.imageId} rgba=${clearValue.r.toFixed(2)},${clearValue.g.toFixed(2)},${clearValue.b.toFixed(2)},${clearValue.a.toFixed(2)}`);
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_CLEAR_DEPTH_STENCIL_IMAGE: {
          endCompute();
          endRender();
          const tex = getImageFast(cmd.imageId);
          if (cmd.imageId && !tex) break;
          const meta = tex ? state.imageMeta.get(cmd.imageId) : null;
          if (meta?.format && !meta.format.startsWith("depth") && meta.format !== "stencil8") break;
          const fmt = meta?.format || "depth24plus";
          const hasDepth = fmt !== "stencil8";
          const hasStencil = fmt.includes("stencil");
          const maxMips = tex ? Math.max(1, meta?.mipLevels || 1) : 1;
          const maxLayers = tex ? Math.max(1, meta?.depthOrLayers || 1) : 1;
          const baseMip = Math.min(Math.max(0, cmd.baseMipLevel || 0), maxMips - 1);
          const baseLayer = Math.min(Math.max(0, cmd.baseArrayLayer || 0), maxLayers - 1);
          const rawLevels =
            cmd.levelCount === 0xffffffff ? maxMips - baseMip : Math.max(1, cmd.levelCount || 1);
          const rawLayers =
            cmd.layerCount === 0xffffffff ? maxLayers - baseLayer : Math.max(1, cmd.layerCount || 1);
          const levels = tex ? Math.max(1, Math.min(rawLevels, maxMips - baseMip)) : 1;
          const layers = tex ? Math.max(1, Math.min(rawLayers, maxLayers - baseLayer)) : 1;
          const depthVal = Number.isFinite(cmd.depth) ? Math.max(0.0, Math.min(1.0, cmd.depth)) : 1.0;
          const viewMeta = state.imageViewMeta.get(cmd.imageId);
          const enc = ensureEncoder();
          for (let m = 0; m < levels; m++) {
            for (let l = 0; l < layers; l++) {
              const curMip = baseMip + m;
              const curLayer = baseLayer + l;
              const view = tex?.createView
                ? (curMip === 0 && curLayer === 0 && maxLayers === 1 && !viewMeta?.aspect
                    ? (resolveImageView(cmd.imageId) ?? tex.createView())
                    : tex.createView({
                        dimension: "2d",
                        baseMipLevel: curMip,
                        mipLevelCount: 1,
                        baseArrayLayer: curLayer,
                        arrayLayerCount: 1,
                      }))
                : ensureDepthView(256, 256);
              try {
                const pass = enc.beginRenderPass({
                  colorAttachments: [],
                  depthStencilAttachment: {
                    view,
                    ...(hasDepth
                      ? {
                          depthClearValue: depthVal,
                          depthLoadOp: "clear",
                          depthStoreOp: "store",
                        }
                      : {}),
                    ...(hasStencil
                      ? {
                          stencilClearValue: cmd.stencil >>> 0,
                          stencilLoadOp: "clear",
                          stencilStoreOp: "store",
                        }
                      : {}),
                  },
                });
                pass.end();
                didRecordEncoderWork = true;
              } catch {
                // Ignore invalid depth clear pass.
              }
            }
          }
          if (tex) markImageWritten(cmd.imageId);
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_CLEAR_ATTACHMENTS: {
          const clearColor = (cmd.aspectMask & 1) !== 0;
          const clearDepth = (cmd.aspectMask & 2) !== 0;
          const clearStencil = (cmd.aspectMask & 4) !== 0;
          if (!clearColor && !clearDepth && !clearStencil) break;
          if (cmd.rect && (cmd.rect.width <= 0 || cmd.rect.height <= 0)) break;
          const colorAttIdx = Number.isFinite(cmd.colorAttachment)
            ? Math.max(0, Math.floor(cmd.colorAttachment))
            : 0;
          const savedDesc = activeRenderPassDesc;
          if (savedDesc) {
            const hasTargetColor = clearColor && Boolean(savedDesc.colorAttachments?.[colorAttIdx]);
            const savedDs = savedDesc.depthStencilAttachment;
            const canClearDepth = clearDepth && Boolean(savedDs && !savedDs.depthReadOnly && savedDs.depthLoadOp);
            const canClearStencil = clearStencil && Boolean(savedDs && !savedDs.stencilReadOnly && savedDs.stencilLoadOp);
            if (!hasTargetColor && !canClearDepth && !canClearStencil) break;
          }
          const savedPipeEntry = activeGraphicsPipelineEntry;
          savedSetsScratch.clear();
          for (const [sIdx, rec] of passBoundDescriptorSets.entries()) {
            savedSetsScratch.set(sIdx, rec);
          }
          const savedRpImages = activeRenderPassImageIds;
          const savedRpFormat = activeRenderPassFormat;
          const savedRpFormats = activeRenderPassFormats;
          const savedRpSampleCount = activeRenderPassSampleCount;
          const savedRpDepthFormat = activeRenderPassDepthFormat;
          endCompute();
          endRender();
          const sanitizedClear = sanitizeClearColor(cmd);
          const depthVal = Number.isFinite(cmd.depth) ? Math.max(0.0, Math.min(1.0, cmd.depth)) : 1.0;
          const stencilVal = Number.isFinite(cmd.stencil) ? (cmd.stencil >>> 0) & 0xff : 0;
          if (clearColor && colorAttIdx === 0) {
            state.stats.lastClearColor = sanitizedClear;
          }
          const enc = ensureEncoder();
          if (savedDesc) {
            const colorAttachments = (savedDesc.colorAttachments || []).map((att, idx) =>
              !att
                ? null
                : clearColor && idx === colorAttIdx
                  ? {
                      ...att,
                      loadOp: "clear",
                      clearValue: sanitizedClear,
                    }
                  : { ...att, loadOp: "load" },
            );
            const depthStencilAttachment = savedDesc.depthStencilAttachment
              ? {
                  ...savedDesc.depthStencilAttachment,
                  ...(savedDesc.depthStencilAttachment.depthLoadOp && !savedDesc.depthStencilAttachment.depthReadOnly
                    ? {
                        depthLoadOp: clearDepth ? "clear" : "load",
                        ...(clearDepth ? { depthClearValue: depthVal } : {}),
                      }
                    : {}),
                  ...(savedDesc.depthStencilAttachment.stencilLoadOp && !savedDesc.depthStencilAttachment.stencilReadOnly
                    ? {
                        stencilLoadOp: clearStencil ? "clear" : "load",
                        ...(clearStencil && cmd.stencil !== undefined
                          ? { stencilClearValue: stencilVal }
                          : {}),
                      }
                    : {}),
                }
              : undefined;
            const clearPass = enc.beginRenderPass({
              colorAttachments,
              ...(depthStencilAttachment ? { depthStencilAttachment } : {}),
            });
            clearPass.end();
            const reopenDesc = {
              colorAttachments: (savedDesc.colorAttachments || []).map((att) =>
                att ? { ...att, loadOp: "load" } : null,
              ),
              ...(savedDesc.depthStencilAttachment
                ? {
                    depthStencilAttachment: {
                      ...savedDesc.depthStencilAttachment,
                      ...(savedDesc.depthStencilAttachment.depthLoadOp && !savedDesc.depthStencilAttachment.depthReadOnly
                        ? { depthLoadOp: "load" }
                        : {}),
                      ...(savedDesc.depthStencilAttachment.stencilLoadOp && !savedDesc.depthStencilAttachment.stencilReadOnly
                        ? { stencilLoadOp: "load" }
                        : {}),
                    },
                  }
                : {}),
              ...(savedDesc.occlusionQuerySet ? { occlusionQuerySet: savedDesc.occlusionQuerySet } : {}),
            };
            beginRenderPassSafe(reopenDesc);
            activeRenderPassFormat = savedRpFormat;
            activeRenderPassFormats = savedRpFormats;
            activeRenderPassSampleCount = savedRpSampleCount;
            activeRenderPassDepthFormat = savedRpDepthFormat;
            activeRenderPassImageIds = savedRpImages;
            for (const imgId of savedRpImages) markImageWritten(imgId);
            for (const [sIdx, rec] of savedSetsScratch.entries()) {
              passBoundDescriptorSets.set(sIdx, rec);
            }
            savedSetsScratch.clear();
            activeGraphicsPipelineEntry = savedPipeEntry;
            if (renderPass && savedPipeEntry) {
              resolveDynamicGraphicsPipeline(renderPass, savedPipeEntry);
            }
          } else {
            const colorAttachments = clearColor
              ? [
                  {
                    view: getFrameSwapchainView(),
                    loadOp: "clear",
                    clearValue: sanitizedClear,
                    storeOp: "store",
                  },
                ]
              : [];
            const depthStencilAttachment = clearDepth
              ? {
                  view: ensureDepthView(canvas?.width || 256, canvas?.height || 256),
                  depthLoadOp: "clear",
                  depthClearValue: depthVal,
                  depthStoreOp: "store",
                }
              : undefined;
            if (colorAttachments.length > 0 || depthStencilAttachment) {
              const clearPass = enc.beginRenderPass({
                colorAttachments,
                ...(depthStencilAttachment ? { depthStencilAttachment } : {}),
              });
              clearPass.end();
              didRecordEncoderWork = true;
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_RESOLVE_IMAGE: {
          endCompute();
          endRender();
          const srcTex = getImageFast(cmd.srcImageId);
          const dstIsSwapchain =
            cmd.dstImageId === state.activeSwapchainId || state.swapchains.has(cmd.dstImageId);
          const dstTex = dstIsSwapchain ? getFrameSwapchainTex() : getImageFast(cmd.dstImageId);
          if (srcTex && dstTex && cmd.width > 0 && cmd.height > 0) {
            const srcMeta = state.imageMeta.get(cmd.srcImageId);
            const dstMeta = state.imageMeta.get(cmd.dstImageId);
            if (
              srcMeta?.format?.startsWith("depth") ||
              dstMeta?.format?.startsWith("depth") ||
              srcMeta?.format === "stencil8" ||
              dstMeta?.format === "stencil8" ||
              srcTex.dimension === "3d" ||
              (!dstIsSwapchain && dstTex.dimension === "3d")
            ) {
              break;
            }
            const srcMip = Math.min(Number.isFinite(cmd.srcMip) ? Math.max(0, Math.trunc(cmd.srcMip)) : 0, Math.max(0, (srcMeta?.mipLevels || 1) - 1));
            const dstMip = Math.min(Number.isFinite(cmd.dstMip) ? Math.max(0, Math.trunc(cmd.dstMip)) : 0, Math.max(0, (dstMeta?.mipLevels || 1) - 1));
            const srcLayer = Math.min(Number.isFinite(cmd.srcLayer) ? Math.max(0, Math.trunc(cmd.srcLayer)) : 0, Math.max(0, (srcMeta?.depthOrLayers || 1) - 1));
            const dstLayer = Math.min(Number.isFinite(cmd.dstLayer) ? Math.max(0, Math.trunc(cmd.dstLayer)) : 0, Math.max(0, (dstMeta?.depthOrLayers || 1) - 1));
            const sc = getSwapchainFast(state.activeSwapchainId);
            const srcFmt = srcMeta?.format;
            const scFmt = sc?.wgpuFormat;
            const dstFmt = dstIsSwapchain ? (scFmt ?? format) : (dstMeta?.format ?? scFmt ?? format);
            const srcBaseW = srcMeta?.width || srcTex.width || 0;
            const srcBaseH = srcMeta?.height || srcTex.height || 0;
            const dstBaseW = dstIsSwapchain ? (sc?.width || dstTex.width || 0) : (dstMeta?.width || dstTex.width || 0);
            const dstBaseH = dstIsSwapchain ? (sc?.height || dstTex.height || 0) : (dstMeta?.height || dstTex.height || 0);
            const srcMipW = srcBaseW > 0 ? Math.max(1, srcBaseW >> srcMip) : 0;
            const srcMipH = srcBaseH > 0 ? Math.max(1, srcBaseH >> srcMip) : 0;
            const dstMipW = dstBaseW > 0 ? Math.max(1, dstBaseW >> dstMip) : 0;
            const dstMipH = dstBaseH > 0 ? Math.max(1, dstBaseH >> dstMip) : 0;
            if ((srcMeta?.samples || 1) > 1) {
              const dstSamplesOk = (dstMeta?.samples || 1) === 1;
              const srgbPairOk =
                Boolean(srcFmt && dstFmt) &&
                srcFmt.replace(/-srgb$/, "") === dstFmt.replace(/-srgb$/, "");
              const formatOk = !srcFmt || !dstFmt || srcFmt === dstFmt || srgbPairOk;
              const isResolvableFmt =
                !/(?:uint|sint)$/.test(srcFmt || "") &&
                !/^(?:r|rg|rgba)32float$/.test(srcFmt || "");
              const sizeOk = !(srcMipW > 0 && dstMipW > 0) || (srcMipW === dstMipW && srcMipH === dstMipH);
              if (
                dstSamplesOk &&
                formatOk &&
                isResolvableFmt &&
                sizeOk &&
                typeof srcTex.createView === "function" &&
                (dstIsSwapchain || typeof dstTex.createView === "function")
              ) {
                try {
                  const srcView = srcTex.createView({
                    dimension: "2d",
                    baseMipLevel: srcMip,
                    mipLevelCount: 1,
                    baseArrayLayer: srcLayer,
                    arrayLayerCount: 1,
                  });
                  const needDstViewFmt = Boolean(srcFmt && dstFmt && srcFmt !== dstFmt && srgbPairOk);
                  const dstView = dstIsSwapchain
                    ? (needDstViewFmt && typeof dstTex.createView === "function"
                        ? dstTex.createView({ format: srcFmt })
                        : getFrameSwapchainView())
                    : dstTex.createView({
                        dimension: "2d",
                        ...(needDstViewFmt ? { format: srcFmt } : {}),
                        baseMipLevel: dstMip,
                        mipLevelCount: 1,
                        baseArrayLayer: dstLayer,
                        arrayLayerCount: 1,
                      });
                  if (dstView) {
                    const pass = ensureEncoder().beginRenderPass({
                      colorAttachments: [
                        { view: srcView, resolveTarget: dstView, loadOp: "load", storeOp: "store" },
                      ],
                    });
                    pass.end();
                    didRecordEncoderWork = true;
                    if (!dstIsSwapchain) markImageWritten(cmd.dstImageId);
                  }
                } catch {
                  // Ignore invalid MSAA resolve views.
                }
              }
            } else {
              const formatMismatch = Boolean(srcFmt && dstFmt) && srcFmt !== dstFmt;
              let resolved = false;
              let copyW = cmd.width;
              let copyH = cmd.height;
              const sx = Math.max(0, cmd.srcX || 0);
              const sy = Math.max(0, cmd.srcY || 0);
              const dx = Math.max(0, cmd.dstX || 0);
              const dy = Math.max(0, cmd.dstY || 0);
              if (srcMipW > 0 && srcMipH > 0) {
                copyW = Math.min(copyW, srcMipW - sx);
                copyH = Math.min(copyH, srcMipH - sy);
              }
              if (dstMipW > 0 && dstMipH > 0) {
                copyW = Math.min(copyW, dstMipW - dx);
                copyH = Math.min(copyH, dstMipH - dy);
              }
              if (copyW > 0 && copyH > 0) {
                if (formatMismatch) {
                  const dstView = dstIsSwapchain
                    ? getFrameSwapchainView()
                    : (resolveImageView(cmd.dstImageId) ?? dstTex.createView?.());
                  resolved = blitTextureToTarget(
                    cmd.srcImageId,
                    srcTex,
                    dstView,
                    dstFmt,
                    dx,
                    dy,
                    copyW,
                    copyH,
                    false,
                  );
                }
                if (!resolved && !formatMismatch) {
                  ensureEncoder().copyTextureToTexture?.(
                    {
                      texture: srcTex,
                      mipLevel: srcMip,
                      origin: { x: sx, y: sy, z: srcLayer },
                    },
                    {
                      texture: dstTex,
                      mipLevel: dstMip,
                      origin: { x: dx, y: dy, z: dstLayer },
                    },
                    {
                      width: copyW,
                      height: copyH,
                      depthOrArrayLayers: 1,
                    },
                  );
                  didRecordEncoderWork = true;
                  resolved = true;
                }
                if (resolved && !dstIsSwapchain) markImageWritten(cmd.dstImageId);
              }
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_SET_DEPTH_BIAS: {
          const constant = Number.isFinite(cmd.constantFactor)
            ? (Math.max(-2147483648, Math.min(2147483647, Math.round(cmd.constantFactor))) | 0)
            : 0;
          const clamp = Number.isFinite(cmd.clamp) ? cmd.clamp : 0;
          const slope = Number.isFinite(cmd.slopeFactor) ? cmd.slopeFactor : 0;
          state.depthBias = { constant, clamp, slope };
          dynamicStateEpoch++;
          if (renderPass && activeGraphicsPipelineEntry) {
            resolveDynamicGraphicsPipeline(renderPass, activeGraphicsPipelineEntry);
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_SET_DEPTH_BOUNDS: {
          const rawMin = Number.isFinite(cmd.minDepthBounds) ? cmd.minDepthBounds : 0;
          const rawMax = Number.isFinite(cmd.maxDepthBounds) ? cmd.maxDepthBounds : 1;
          const min = Math.max(0, Math.min(1, rawMin));
          const max = Math.max(min, Math.min(1, rawMax));
          dynamicState.depthBounds = { min, max };
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_RESET_QUERY_POOL:
        case WasmGpuVulkanOpcode.VK_CMD_BEGIN_QUERY:
        case WasmGpuVulkanOpcode.VK_CMD_END_QUERY:
        case WasmGpuVulkanOpcode.VK_CMD_WRITE_TIMESTAMP:
        case WasmGpuVulkanOpcode.VK_CMD_COPY_QUERY_POOL_RESULTS:
        case WasmGpuVulkanOpcode.VK_CMD_QUERY_OP: {
          const opKind =
            cmd.type === WasmGpuVulkanOpcode.VK_CMD_RESET_QUERY_POOL
              ? 3
              : cmd.type === WasmGpuVulkanOpcode.VK_CMD_BEGIN_QUERY
                ? 4
                : cmd.type === WasmGpuVulkanOpcode.VK_CMD_END_QUERY
                  ? 5
                  : cmd.type === WasmGpuVulkanOpcode.VK_CMD_WRITE_TIMESTAMP
                    ? 6
                    : cmd.type === WasmGpuVulkanOpcode.VK_CMD_COPY_QUERY_POOL_RESULTS
                      ? 7
                      : cmd.opKind;
          const pool = state.queryPools.get(cmd.poolId);
          const ensureQueryResolveBuffer = (p) => {
            const needed = Math.max(8, p.count * 8);
            if (!p.resolveBuffer || p.resolveBufferBytes < needed) {
              p.resolveBuffer?.destroy?.();
              p.resolveBuffer = device.createBuffer({
                size: needed,
                usage: 0x0200 | 0x0004, // QUERY_RESOLVE | COPY_SRC
              });
              p.resolveBufferBytes = needed;
            }
            return p.resolveBuffer;
          };
          const mergePendingResolve = (p, qFirst, qCount) => {
            const qEnd = Math.min(p.count, qFirst + qCount);
            if (p.pendingResolve) {
              p.pendingResolve.firstQuery = Math.min(p.pendingResolve.firstQuery, qFirst);
              p.pendingResolve.endQuery = Math.max(p.pendingResolve.endQuery, qEnd);
            } else {
              p.pendingResolve = { firstQuery: qFirst, endQuery: qEnd };
            }
          };
          if (opKind === 1) {
            pool?.querySet?.destroy?.();
            pool?.resolveBuffer?.destroy?.();
            const rawCount = (cmd.queryCount >>> 0) || 1;
            const count = Math.min(4096, Math.max(1, rawCount));
            const canTs =
              cmd.queryType === 1 && Boolean(device.features?.has?.("timestamp-query"));
            let querySet = null;
            if ((canTs || cmd.queryType === 0) && typeof device.createQuerySet === "function") {
              try {
                querySet = device.createQuerySet({
                  type: cmd.queryType === 1 ? "timestamp" : "occlusion",
                  count,
                });
              } catch {
                querySet = null;
              }
            }
            state.queryPools.set(cmd.poolId, {
              querySet,
              resolveBuffer: null,
              resolveBufferBytes: 0,
              resolvedFirstQuery: 0,
              pendingResolve: null,
              lastBeginQuery: 0,
              type: cmd.queryType,
              count,
              values: new BigUint64Array(count),
              active: false,
            });
          } else if (opKind === 2 && pool) {
            pool.querySet?.destroy?.();
            pool.resolveBuffer?.destroy?.();
            state.queryPools.delete(cmd.poolId);
          } else if (opKind === 3 && pool) {
            const first = Number.isFinite(cmd.firstQuery) ? Math.max(0, Math.trunc(cmd.firstQuery)) : 0;
            const qCount = Number.isFinite(cmd.queryCount) ? Math.max(0, Math.trunc(cmd.queryCount)) : 0;
            if (first < pool.count && qCount > 0) {
              const end = Math.min(pool.count, first + qCount);
              pool.values.fill(0n, first, end);
              if (pool.pendingResolve && first < pool.pendingResolve.endQuery && end > pool.pendingResolve.firstQuery) {
                pool.pendingResolve = null;
              }
            }
          } else if (opKind === 4 && pool) {
            const rawIdx = cmd.firstQuery ?? 0;
            if (!Number.isFinite(rawIdx) || rawIdx < 0) break;
            const qIdx = Math.floor(rawIdx) >>> 0;
            if (qIdx < pool.count && !pool.active) {
              pool.active = true;
              pool.lastBeginQuery = qIdx;
              if (
                renderPass &&
                pool.querySet &&
                pool.type === 0 &&
                typeof renderPass.beginOcclusionQuery === "function"
              ) {
                renderPass.beginOcclusionQuery(qIdx);
              }
            }
          } else if (opKind === 5 && pool) {
            const wasActive = pool.active;
            pool.active = false;
            if (
              wasActive &&
              renderPass &&
              pool.querySet &&
              pool.type === 0 &&
              typeof renderPass.endOcclusionQuery === "function"
            ) {
              renderPass.endOcclusionQuery();
            }
            if (pool.querySet) {
              const rawFirst = cmd.firstQuery ?? pool.lastBeginQuery ?? 0;
              if (!Number.isFinite(rawFirst) || rawFirst < 0) break;
              const qFirst = Math.floor(rawFirst) >>> 0;
              if (qFirst < pool.count) {
                const qCount = Math.min(Math.max(1, cmd.queryCount || 1), pool.count - qFirst);
                if (!renderPass && !computePass) {
                  const enc = ensureEncoder();
                  if (typeof enc.resolveQuerySet === "function") {
                    enc.resolveQuerySet(
                      pool.querySet,
                      qFirst,
                      qCount,
                      ensureQueryResolveBuffer(pool),
                      0,
                    );
                    pool.resolvedFirstQuery = qFirst;
                    didRecordEncoderWork = true;
                  }
                } else {
                  mergePendingResolve(pool, qFirst, qCount);
                }
              }
            }
          } else if (opKind === 6 && pool) {
            const rawFirst = cmd.firstQuery ?? 0;
            if (!Number.isFinite(rawFirst) || rawFirst < 0) break;
            const qFirst = Math.floor(rawFirst) >>> 0;
            if (qFirst < pool.count) {
              pool.values[qFirst] = BigInt(Date.now()) * 1000000n;
              if (pool.querySet) {
                const qCount = Math.min(Math.max(1, cmd.queryCount || 1), pool.count - qFirst);
                if (!renderPass && !computePass) {
                  const enc = ensureEncoder();
                  if (pool.type === 1 && typeof enc.writeTimestamp === "function") {
                    enc.writeTimestamp(pool.querySet, qFirst);
                    didRecordEncoderWork = true;
                  }
                  if (typeof enc.resolveQuerySet === "function") {
                    enc.resolveQuerySet(
                      pool.querySet,
                      qFirst,
                      qCount,
                      ensureQueryResolveBuffer(pool),
                      0,
                    );
                    pool.resolvedFirstQuery = qFirst;
                    didRecordEncoderWork = true;
                  }
                } else {
                  mergePendingResolve(pool, qFirst, qCount);
                }
              }
            }
          } else if (opKind === 7 && pool) {
            const dstBuf = getBufferFast(cmd.dstBufferId);
            const rawFirst = cmd.firstQuery ?? 0;
            const rawCount = cmd.queryCount ?? 1;
            if (
              dstBuf &&
              Number.isFinite(rawFirst) &&
              rawFirst >= 0 &&
              Number.isFinite(rawCount) &&
              rawCount > 0
            ) {
              const qFirst = Math.floor(rawFirst) >>> 0;
              if (qFirst < pool.count) {
                const qCount = Math.min(Math.floor(rawCount) >>> 0, pool.count - qFirst);
                const rawOff = Number.isFinite(cmd.dstOffset) ? Math.max(0, Math.trunc(cmd.dstOffset)) : 0;
                const dstOff = rawOff - (rawOff % 4);
                const dstLimit = state.bufferSizes.get(cmd.dstBufferId) || dstBuf?.size || 0;
                const rawStride = Number.isFinite(cmd.stride) ? Math.max(0, Math.trunc(cmd.stride)) : 8;
                const stride = rawStride === 0 ? 8 : Math.max(8, rawStride - (rawStride % 4));
                endCompute();
                endRender();
                if (dstLimit > 0 && dstOff >= dstLimit) break;
                const availDst = dstLimit > 0 ? Math.max(0, (dstLimit - dstOff) - ((dstLimit - dstOff) % 4)) : 0;
                if (pool.querySet && pool.resolveBuffer && typeof ensureEncoder().copyBufferToBuffer === "function") {
                  const srcBase = Math.max(0, (qFirst - (pool.resolvedFirstQuery || 0)) * 8);
                  const enc = ensureEncoder();
                  if (stride === 8) {
                    const copyBytes = dstLimit > 0
                      ? Math.min(qCount * 8, availDst)
                      : qCount * 8;
                    if (copyBytes > 0 && srcBase + copyBytes <= pool.resolveBufferBytes) {
                      enc.copyBufferToBuffer(pool.resolveBuffer, srcBase, dstBuf, dstOff, copyBytes);
                      didRecordEncoderWork = true;
                    }
                  } else {
                    for (let qi = 0; qi < qCount; qi++) {
                      const sOff = srcBase + qi * 8;
                      const dOff = dstOff + qi * stride;
                      if (sOff + 8 > pool.resolveBufferBytes) break;
                      if (dstLimit > 0 && dOff + 8 > dstLimit) break;
                      enc.copyBufferToBuffer(pool.resolveBuffer, sOff, dstBuf, dOff, 8);
                      didRecordEncoderWork = true;
                    }
                  }
                } else if (typeof device.queue?.writeBuffer === "function") {
                  if (didRecordEncoderWork) flushEncoder();
                  const slice = pool.values.subarray(qFirst, qFirst + qCount);
                  if (stride === 8) {
                    const bytes = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
                    const writeLen = dstLimit > 0 ? Math.min(bytes.byteLength, availDst) : bytes.byteLength;
                    if (writeLen > 0) {
                      device.queue.writeBuffer(dstBuf, dstOff, copyNonShared(bytes.subarray(0, writeLen)));
                    }
                  } else {
                    for (let qi = 0; qi < qCount; qi++) {
                      const dOff = dstOff + qi * stride;
                      if (dstLimit > 0 && dOff + 8 > dstLimit) break;
                      const single = new BigUint64Array([slice[qi]]);
                      device.queue.writeBuffer(dstBuf, dOff, copyNonShared(single));
                    }
                  }
                }
                state.bufferShadow.delete(cmd.dstBufferId);
              }
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_END_RENDER_PASS:
        case WasmGpuVulkanOpcode.VK_CMD_END_RENDERING:
          endRender();
          break;
        case WasmGpuVulkanOpcode.VK_CMD_NEXT_SUBPASS: {
          if (!renderPass || !activeRenderPassDesc) break;
          const savedDesc = activeRenderPassDesc;
          const savedPipeEntry = activeGraphicsPipelineEntry;
          savedSetsScratch.clear();
          for (const [sIdx, rec] of passBoundDescriptorSets.entries()) {
            savedSetsScratch.set(sIdx, rec);
          }
          const savedRpImages = activeRenderPassImageIds;
          const savedRpFormat = activeRenderPassFormat;
          const savedRpFormats = activeRenderPassFormats;
          const savedRpSampleCount = activeRenderPassSampleCount;
          const savedRpDepthFormat = activeRenderPassDepthFormat;
          endRender();
          const reopenDesc = {
            colorAttachments: (savedDesc.colorAttachments || []).map((att) =>
              att ? { ...att, loadOp: "load" } : null,
            ),
            ...(savedDesc.depthStencilAttachment
              ? {
                  depthStencilAttachment: {
                    ...savedDesc.depthStencilAttachment,
                    ...(savedDesc.depthStencilAttachment.depthReadOnly ? {} : { depthLoadOp: "load" }),
                    ...(savedDesc.depthStencilAttachment.stencilLoadOp && !savedDesc.depthStencilAttachment.stencilReadOnly
                      ? { stencilLoadOp: "load" }
                      : {}),
                  },
                }
              : {}),
            ...(savedDesc.occlusionQuerySet ? { occlusionQuerySet: savedDesc.occlusionQuerySet } : {}),
          };
          beginRenderPassSafe(reopenDesc);
          activeRenderPassFormat = savedRpFormat;
          activeRenderPassFormats = savedRpFormats;
          activeRenderPassSampleCount = savedRpSampleCount;
          activeRenderPassDepthFormat = savedRpDepthFormat;
          activeRenderPassImageIds = savedRpImages;
          for (const imgId of savedRpImages) markImageWritten(imgId);
          for (const [sIdx, rec] of savedSetsScratch.entries()) {
            passBoundDescriptorSets.set(sIdx, rec);
          }
          savedSetsScratch.clear();
          activeGraphicsPipelineEntry = savedPipeEntry;
          if (renderPass && savedPipeEntry) {
            resolveDynamicGraphicsPipeline(renderPass, savedPipeEntry);
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_PIPELINE_BARRIER2:
          if (computePass) {
            endCompute();
          }
          if ((cmd.flags & 2) !== 0 && renderPass) {
            endRender();
          }
          break;
        case WasmGpuVulkanOpcode.VK_QUEUE_SUBMIT:
          flushEncoder();
          break;
        case WasmGpuVulkanOpcode.VK_QUEUE_PRESENT: {
          const scId = cmd.swapchainId || state.activeSwapchainId;
          const sc = getSwapchainFast(scId);
          if (cmd.swapchainId && !sc && state.swapchains.size > 0) {
            break;
          }
          const imgCount = sc?.minImageCount || 2;
          const slot = (cmd.imageIndex >>> 0) % imgCount;
          const scImageId = sc?.imageIds?.[slot] || 0;
          const explicitSrcId = cmd.srcImageId || cmd.imageId || 0;
          const dirtyBeforePresent = Boolean(state.imageMeta.get(scImageId)?.dirty);
          const srcImageId =
            explicitSrcId || (scImageId && dirtyBeforePresent ? scImageId : 0);
          let presentPath = "no-src";
          let srcTex = null;
          let dstTex = null;
          let srcMeta = null;
          const scFmt = sc?.wgpuFormat ?? format;
          let dstFmt = scFmt;
          if (srcImageId) {
            srcTex = getImageFast(srcImageId);
            dstTex = getFrameSwapchainTex();
            if (srcTex && dstTex) {
              endCompute();
              endRender();
              srcMeta = state.imageMeta.get(srcImageId);
              dstFmt = dstTex.format || scFmt;
              let w = Math.max(1, Math.min(sc?.width || canvas?.width || 256, srcMeta?.width || sc?.width || 256));
              let h = Math.max(1, Math.min(sc?.height || canvas?.height || 256, srcMeta?.height || sc?.height || 256));
              if (dstTex.width > 0) w = Math.max(1, Math.min(w, dstTex.width));
              if (dstTex.height > 0) h = Math.max(1, Math.min(h, dstTex.height));
              if (sc?.supportsCopyDst !== false && (!srcMeta?.format || srcMeta.format === dstFmt)) {
                let copied = false;
                try {
                  ensureEncoder().copyTextureToTexture?.(
                    { texture: srcTex, origin: { x: 0, y: 0, z: 0 } },
                    { texture: dstTex, origin: { x: 0, y: 0, z: 0 } },
                    { width: w, height: h, depthOrArrayLayers: 1 },
                  );
                  didRecordEncoderWork = true;
                  copied = true;
                  presentPath = "copyTextureToTexture";
                } catch {}
                if (!copied) {
                  blitTextureToTarget(srcImageId, srcTex, getFrameSwapchainView(), dstFmt, 0, 0, w, h, true);
                  presentPath = "blitTextureToTarget";
                }
              } else {
                blitTextureToTarget(srcImageId, srcTex, getFrameSwapchainView(), dstFmt, 0, 0, w, h, true);
                presentPath = "blitTextureToTarget";
              }
              if (srcMeta?.isSwapchainImage) srcMeta.dirty = false;
            } else {
              presentPath = !srcTex ? "no-src-tex" : "no-dst-tex";
            }
          }
          if (debugTrace || globalThis.__fexGpuTrace) {
            logGpuTrace(
              `present sc=${scId} presentNum=${state.stats.swapchainPresents + 1} slot=${slot} scImg=${scImageId} dirtyBeforePresent=${dirtyBeforePresent} dirty=${dirtyBeforePresent} src=${srcImageId} presentPath=${presentPath} srcFmt=${srcMeta?.format || "unknown"} srcSize=${srcTex ? `${srcTex.width}x${srcTex.height}` : "none"} srcUsage=${srcTex?.usage ?? 0} canvasFmt=${dstFmt} dstSize=${dstTex ? `${dstTex.width}x${dstTex.height}` : "none"} copyDst=${sc?.supportsCopyDst}`,
            );
          }
          flushEncoder();
          state.stats.swapchainPresents++;
          if (sc) {
            if (!sc.imageLayouts) sc.imageLayouts = new Array(imgCount).fill(0);
            sc.imageLayouts[slot] = 1000001002; // VK_IMAGE_LAYOUT_PRESENT_SRC_KHR
            sc.lastPresentedImageIndex = cmd.imageIndex >>> 0;
          }
          onPresent?.({
            swapchainId: scId,
            imageIndex: cmd.imageIndex,
            minImageCount: imgCount,
            layout: 1000001002,
            clearColor: state.stats.lastClearColor ? { ...state.stats.lastClearColor } : null,
            dispHandle: cmd.dispHandle || sc?.dispHandle || 0,
            width: sc?.width || canvas?.width || 0,
            height: sc?.height || canvas?.height || 0,
            format: sc?.wgpuFormat ?? format,
          });
          break;
        }
        case WasmGpuVulkanOpcode.VK_DESTROY_INSTANCE:
          state.instances.delete(cmd.instanceId);
          break;
        case WasmGpuVulkanOpcode.VK_DESTROY_DEVICE:
          state.devices.delete(cmd.deviceId);
          break;
        case WasmGpuVulkanOpcode.VK_DESTROY_SHADER_MODULE:
          state.shaders.delete(cmd.moduleId);
          break;
        case WasmGpuVulkanOpcode.VK_CMD_PUSH_CONSTANTS: {
          if (didDrawSincePush) {
            pushSlotIndex++;
            didDrawSincePush = false;
            state.didDrawSincePush = false;
          }
          const dstOffset = Number.isFinite(cmd.dstOffset) ? Math.max(0, Math.trunc(cmd.dstOffset)) : 0;
          if (dstOffset >= 65536) break;
          const rawDataLen = cmd.data?.byteLength ?? (Number.isFinite(cmd.dataBytes) ? Math.max(0, Math.trunc(cmd.dataBytes)) : 0);
          const endByte = Math.min(65536, dstOffset + rawDataLen);
          const copyLen = Math.max(0, endByte - dstOffset);
          const alignedEnd = (endByte + 3) & ~3;
          if (alignedEnd > shadowPushData.byteLength) {
            const grown = new Uint8Array(Math.max(alignedEnd, shadowPushData.byteLength * 2));
            grown.set(shadowPushData.subarray(0, shadowPushLen));
            shadowPushData = grown;
            state.shadowPushData = grown;
          }
          if (copyLen > 0 && cmd.data) {
            shadowPushData.set(
              copyLen === cmd.data.byteLength ? cmd.data : cmd.data.subarray(0, copyLen),
              dstOffset,
            );
          }
          if (endByte > shadowPushLen) {
            shadowPushLen = endByte;
          }
          const alignedWriteLen = (shadowPushLen + 3) & ~3;
          const buf = getPushBuffer(pushSlotIndex, alignedWriteLen || alignedEnd);
          if (buf && alignedWriteLen > 0) {
            pushSlotDirty = true;
          }
          if (renderPass && activeGraphicsPipelineEntry) {
            bindPushConstantsIfNeeded(renderPass, activeGraphicsPipelineEntry);
          }
          if (computePass && activeComputePipelineEntry) {
            bindPushConstantsIfNeeded(computePass, activeComputePipelineEntry);
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_COPY_BUFFER: {
          endCompute();
          endRender();
          const srcBuf = getBufferFast(cmd.srcBufferId);
          const dstBuf = getBufferFast(cmd.dstBufferId);
          if (srcBuf && dstBuf && Number.isFinite(cmd.sizeBytes) && cmd.sizeBytes > 0) {
            const rawSrcOff = Number.isFinite(cmd.srcOffset) ? Math.max(0, Math.trunc(cmd.srcOffset)) : 0;
            const rawDstOff = Number.isFinite(cmd.dstOffset) ? Math.max(0, Math.trunc(cmd.dstOffset)) : 0;
            const srcOff = rawSrcOff - (rawSrcOff % 4);
            const dstOff = rawDstOff - (rawDstOff % 4);
            const srcLimit = state.bufferSizes.get(cmd.srcBufferId);
            const dstLimit = state.bufferSizes.get(cmd.dstBufferId);
            let copySize = Math.ceil(cmd.sizeBytes / 4) * 4;
            if (srcLimit > 0) copySize = Math.min(copySize, Math.max(0, (srcLimit - srcOff) - ((srcLimit - srcOff) % 4)));
            if (dstLimit > 0) copySize = Math.min(copySize, Math.max(0, (dstLimit - dstOff) - ((dstLimit - dstOff) % 4)));
            if (srcBuf !== dstBuf && copySize > 0) {
              ensureEncoder().copyBufferToBuffer?.(
                srcBuf,
                srcOff,
                dstBuf,
                dstOff,
                copySize,
              );
              didRecordEncoderWork = true;
              state.encoderReadBuffers.add(cmd.srcBufferId);
              state.encoderReadBuffers.add(cmd.dstBufferId);
            }
            const srcShadow = state.bufferShadow.get(cmd.srcBufferId);
            if (srcShadow && rawSrcOff + cmd.sizeBytes <= srcShadow.byteLength) {
              const copyLen = dstLimit > 0
                ? Math.max(0, Math.min(cmd.sizeBytes, dstLimit - rawDstOff))
                : cmd.sizeBytes;
              const dstBufSize = Math.max(
                dstLimit || 0,
                rawDstOff + copyLen,
              );
              if (copyLen > 0 && dstBufSize <= 64 * 1024 * 1024) {
                let dstShadow = state.bufferShadow.get(cmd.dstBufferId);
                if (!dstShadow || dstShadow.byteLength < dstBufSize) {
                  const grown = new Uint8Array(dstBufSize);
                  if (dstShadow) grown.set(dstShadow);
                  dstShadow = grown;
                  state.bufferShadow.set(cmd.dstBufferId, dstShadow);
                }
                dstShadow.set(
                  srcShadow.subarray(rawSrcOff, rawSrcOff + copyLen),
                  rawDstOff,
                );
              } else if (dstBufSize > 64 * 1024 * 1024) {
                state.bufferShadow.delete(cmd.dstBufferId);
              }
            } else {
              state.bufferShadow.delete(cmd.dstBufferId);
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_BLIT_IMAGE: {
          endCompute();
          endRender();
          const srcTex = getImageFast(cmd.srcImageId);
          const dstIsSwapchain =
            cmd.dstImageId === state.activeSwapchainId || state.swapchains.has(cmd.dstImageId);
          const dstTex = dstIsSwapchain ? getFrameSwapchainTex() : getImageFast(cmd.dstImageId);
          if (
            srcTex &&
            dstTex &&
            cmd.srcX0 !== cmd.srcX1 &&
            cmd.srcY0 !== cmd.srcY1 &&
            cmd.dstX0 !== cmd.dstX1 &&
            cmd.dstY0 !== cmd.dstY1
          ) {
            const srcX = Math.max(0, Math.min(cmd.srcX0, cmd.srcX1));
            const srcY = Math.max(0, Math.min(cmd.srcY0, cmd.srcY1));
            const srcW = Math.max(1, Math.abs(cmd.srcX1 - cmd.srcX0));
            const srcH = Math.max(1, Math.abs(cmd.srcY1 - cmd.srcY0));
            const dstX = Math.max(0, Math.min(cmd.dstX0, cmd.dstX1));
            const dstY = Math.max(0, Math.min(cmd.dstY0, cmd.dstY1));
            let dstW = Math.max(1, Math.abs(cmd.dstX1 - cmd.dstX0));
            let dstH = Math.max(1, Math.abs(cmd.dstY1 - cmd.dstY0));
            const srcMeta = state.imageMeta.get(cmd.srcImageId);
            const dstMeta = state.imageMeta.get(cmd.dstImageId);
            if ((srcMeta?.samples || 1) > 1 || (dstMeta?.samples || 1) > 1) {
              break;
            }
            const srcFmt = srcMeta?.format;
            const sc = getSwapchainFast(state.activeSwapchainId);
            const scFmt = sc?.wgpuFormat;
            const dstFmt = dstIsSwapchain ? (scFmt ?? format) : (dstMeta?.format ?? scFmt ?? format);
            if (
              srcFmt?.includes("24plus") ||
              dstFmt?.includes("24plus") ||
              /(?:uint|sint)$/.test(srcFmt || "") ||
              /(?:uint|sint)$/.test(dstFmt || "")
            ) {
              break;
            }
            const srcIsDepth = Boolean(srcFmt?.startsWith("depth"));
            const dstIsDepth = Boolean(dstFmt?.startsWith("depth"));
            const srcIsStencil = Boolean(srcFmt === "stencil8" || srcFmt?.includes("stencil8"));
            const dstIsStencil = Boolean(dstFmt === "stencil8" || dstFmt?.includes("stencil8"));
            const srcIsDS = srcIsDepth || srcIsStencil;
            const dstIsDS = dstIsDepth || dstIsStencil;
            if (srcIsDS !== dstIsDS) {
              break;
            }
            const aspectMask = cmd.aspectMask >>> 0;
            if (aspectMask !== 0) {
              if ((aspectMask & 1) && (srcIsDS || dstIsDS)) break;
              if ((aspectMask & 2) && (!srcIsDepth || !dstIsDepth)) break;
              if ((aspectMask & 4) && (!srcIsStencil || !dstIsStencil)) break;
            }
            const srcMip = Math.min(Math.max(0, cmd.srcMip || 0), Math.max(0, (srcMeta?.mipLevels || 1) - 1));
            const dstMip = Math.min(Math.max(0, cmd.dstMip || 0), Math.max(0, (dstMeta?.mipLevels || 1) - 1));
            const srcIs3d = srcTex.dimension === "3d";
            const dstIs3d = !dstIsSwapchain && dstTex.dimension === "3d";
            const rawSrcD = srcMeta?.depthOrLayers || 1;
            const rawDstD = dstIsSwapchain ? 1 : (dstMeta?.depthOrLayers || 1);
            const maxSrcD = srcIs3d ? Math.max(1, rawSrcD >> srcMip) : rawSrcD;
            const maxDstD = dstIs3d ? Math.max(1, rawDstD >> dstMip) : rawDstD;
            const srcLayer = Math.min(Math.max(0, (cmd.srcZ ?? cmd.srcLayer ?? 0) | 0), Math.max(0, maxSrcD - 1));
            const dstLayer = dstIsSwapchain ? 0 : Math.min(Math.max(0, (cmd.dstZ ?? cmd.dstLayer ?? 0) | 0), Math.max(0, maxDstD - 1));
            const blitD = (srcIs3d || dstIs3d)
              ? Math.max(1, Math.min(Math.max(1, cmd.depth || 1), maxSrcD - srcLayer, maxDstD - dstLayer))
              : 1;
            const rawSrcW = srcMeta?.width || srcTex.width || 0;
            const rawSrcH = srcMeta?.height || srcTex.height || 0;
            const rawDstW = dstIsSwapchain ? (sc?.width || dstTex.width || 0) : (dstMeta?.width || dstTex.width || 0);
            const rawDstH = dstIsSwapchain ? (sc?.height || dstTex.height || 0) : (dstMeta?.height || dstTex.height || 0);
            const srcTexW = rawSrcW > 0 ? Math.max(1, rawSrcW >> srcMip) : 0;
            const srcTexH = rawSrcH > 0 ? Math.max(1, rawSrcH >> srcMip) : 0;
            const dstTexW = rawDstW > 0 ? Math.max(1, rawDstW >> dstMip) : 0;
            const dstTexH = rawDstH > 0 ? Math.max(1, rawDstH >> dstMip) : 0;
            if (
              (srcTexW > 0 && srcX >= srcTexW) ||
              (srcTexH > 0 && srcY >= srcTexH) ||
              (dstTexW > 0 && dstX >= dstTexW) ||
              (dstTexH > 0 && dstY >= dstTexH)
            ) {
              break;
            }
            const clampedSrcW = srcTexW > 0 ? Math.min(srcW, srcTexW - srcX) : srcW;
            const clampedSrcH = srcTexH > 0 ? Math.min(srcH, srcTexH - srcY) : srcH;
            if (dstTexW > 0) dstW = Math.min(dstW, dstTexW - dstX);
            if (dstTexH > 0) dstH = Math.min(dstH, dstTexH - dstY);
            if (clampedSrcW <= 0 || clampedSrcH <= 0 || dstW <= 0 || dstH <= 0) {
              break;
            }
            const formatMatches = !srcFmt || srcFmt === dstFmt;
            const flipX = (cmd.srcX0 > cmd.srcX1) !== (cmd.dstX0 > cmd.dstX1);
            const flipY = (cmd.srcY0 > cmd.srcY1) !== (cmd.dstY0 > cmd.dstY1);
            const sameSize =
              formatMatches &&
              !flipX &&
              !flipY &&
              clampedSrcW === dstW &&
              clampedSrcH === dstH;
            const linear = (cmd.flags & 1) !== 0;
            const isDepthBlit = srcIsDS || dstIsDS;
            const dstView = dstIsSwapchain
              ? getFrameSwapchainView()
              : (dstIs3d
                  ? null
                  : (dstMip === 0 && dstLayer === 0 && (dstMeta?.mipLevels || 1) === 1 && (dstMeta?.depthOrLayers || 1) === 1
                      ? (resolveImageView(cmd.dstImageId) ?? dstTex.createView?.())
                      : dstTex.createView?.({
                          dimension: "2d",
                          baseMipLevel: dstMip,
                          mipLevelCount: 1,
                          baseArrayLayer: dstLayer,
                          arrayLayerCount: 1,
                        })));
            let uvRect = null;
            if (!sameSize && !isDepthBlit && !srcIs3d && !dstIs3d) {
              const uvSrcW = Math.max(1, srcTexW || Math.max(cmd.srcX0, cmd.srcX1));
              const uvSrcH = Math.max(1, srcTexH || Math.max(cmd.srcY0, cmd.srcY1));
              let u0 = cmd.srcX0 / uvSrcW;
              let u1 = cmd.srcX1 / uvSrcW;
              let v0 = cmd.srcY0 / uvSrcH;
              let v1 = cmd.srcY1 / uvSrcH;
              if (cmd.dstX0 > cmd.dstX1) {
                const tmp = u0;
                u0 = u1;
                u1 = tmp;
              }
              if (cmd.dstY0 > cmd.dstY1) {
                const tmp = v0;
                v0 = v1;
                v1 = tmp;
              }
              uvRect = { u0, v0, u1, v1 };
            }
            if (!sameSize && !isDepthBlit && !srcIs3d && !dstIs3d && dstView && blitTextureToTarget(cmd.srcImageId, srcTex, dstView, dstFmt, dstX, dstY, dstW, dstH, linear, uvRect)) {
              if (!dstIsSwapchain) markImageWritten(cmd.dstImageId);
            } else if (formatMatches && !flipX && !flipY) {
              ensureEncoder().copyTextureToTexture?.(
                { texture: srcTex, mipLevel: srcMip, origin: { x: srcX, y: srcY, z: srcLayer } },
                { texture: dstTex, mipLevel: dstMip, origin: { x: dstX, y: dstY, z: dstLayer } },
                { width: Math.min(clampedSrcW, dstW), height: Math.min(clampedSrcH, dstH), depthOrArrayLayers: blitD },
              );
              didRecordEncoderWork = true;
              if (!dstIsSwapchain) markImageWritten(cmd.dstImageId);
            }
          }
          break;
        }
        case WasmGpuVulkanOpcode.VK_CMD_COPY_IMAGE: {
          endCompute();
          endRender();
          const srcIsSwapchain =
            cmd.srcImageId === state.activeSwapchainId || state.swapchains.has(cmd.srcImageId);
          const srcTex = srcIsSwapchain ? getFrameSwapchainTex() : getImageFast(cmd.srcImageId);
          const dstIsSwapchain =
            cmd.dstImageId === state.activeSwapchainId || state.swapchains.has(cmd.dstImageId);
          const dstTex = dstIsSwapchain ? getFrameSwapchainTex() : getImageFast(cmd.dstImageId);
          if (srcTex && dstTex && cmd.width > 0 && cmd.height > 0) {
            const scMeta = getSwapchainFast(state.activeSwapchainId);
            const srcMeta = srcIsSwapchain ? scMeta : state.imageMeta.get(cmd.srcImageId);
            const dstMeta = dstIsSwapchain ? scMeta : state.imageMeta.get(cmd.dstImageId);
            if ((srcMeta?.samples || 1) !== (dstMeta?.samples || 1)) break;
            const srcFmt = srcIsSwapchain ? (scMeta?.wgpuFormat ?? format) : srcMeta?.format;
            const scFmt = scMeta?.wgpuFormat;
            const dstFmt = dstIsSwapchain
              ? (scFmt ?? format)
              : (dstMeta?.format ?? scFmt ?? format);
            if (srcFmt?.includes("24plus") || dstFmt?.includes("24plus")) break;
            const srcIsDepth = Boolean(srcFmt?.startsWith("depth"));
            const dstIsDepth = Boolean(dstFmt?.startsWith("depth"));
            const srcIsStencil = Boolean(srcFmt === "stencil8" || srcFmt?.includes("stencil8"));
            const dstIsStencil = Boolean(dstFmt === "stencil8" || dstFmt?.includes("stencil8"));
            const srcIsDS = srcIsDepth || srcIsStencil;
            const dstIsDS = dstIsDepth || dstIsStencil;
            if (srcIsDS !== dstIsDS) break;
            const aspectMask = cmd.aspectMask >>> 0;
            if (aspectMask !== 0) {
              if ((aspectMask & 1) && (srcIsDS || dstIsDS)) break;
              if ((aspectMask & 2) && (!srcIsDepth || !dstIsDepth)) break;
              if ((aspectMask & 4) && (!srcIsStencil || !dstIsStencil)) break;
            }
            const sx = Math.max(0, cmd.srcX || 0);
            const sy = Math.max(0, cmd.srcY || 0);
            const dx = Math.max(0, cmd.dstX || 0);
            const dy = Math.max(0, cmd.dstY || 0);
            const srcMip = Math.min(Math.max(0, cmd.srcMip || 0), Math.max(0, (srcMeta?.mipLevels || 1) - 1));
            const dstMip = Math.min(Math.max(0, cmd.dstMip || 0), Math.max(0, (dstMeta?.mipLevels || 1) - 1));
            const srcIs3d = srcTex.dimension === "3d";
            const dstIs3d = !dstIsSwapchain && dstTex.dimension === "3d";
            const rawSrcW = srcMeta?.width || srcTex.width || 0;
            const rawSrcH = srcMeta?.height || srcTex.height || 0;
            const rawDstW = dstMeta?.width || dstTex.width || 0;
            const rawDstH = dstMeta?.height || dstTex.height || 0;
            const srcW = rawSrcW > 0 ? Math.max(1, rawSrcW >> srcMip) : 0;
            const srcH = rawSrcH > 0 ? Math.max(1, rawSrcH >> srcMip) : 0;
            const dstW = rawDstW > 0 ? Math.max(1, rawDstW >> dstMip) : 0;
            const dstH = rawDstH > 0 ? Math.max(1, rawDstH >> dstMip) : 0;
            const rawSrcD = srcMeta?.depthOrLayers || 1;
            const rawDstD = dstIsSwapchain ? 1 : (dstMeta?.depthOrLayers || 1);
            const srcD = srcIs3d ? Math.max(1, rawSrcD >> srcMip) : rawSrcD;
            const dstD = dstIs3d ? Math.max(1, rawDstD >> dstMip) : rawDstD;
            const sz = Math.min(Math.max(0, cmd.srcZ || 0), Math.max(0, srcD - 1));
            const dz = dstIsSwapchain ? 0 : Math.min(Math.max(0, cmd.dstZ || 0), Math.max(0, dstD - 1));
            const copyD = Math.max(1, Math.min(Math.max(1, cmd.depth || 1), srcD - sz, dstD - dz));
            let copyW = cmd.width;
            let copyH = cmd.height;
            if (srcW > 0 && srcH > 0) {
              copyW = Math.min(copyW, srcW - sx);
              copyH = Math.min(copyH, srcH - sy);
            }
            if (dstW > 0 && dstH > 0) {
              copyW = Math.min(copyW, dstW - dx);
              copyH = Math.min(copyH, dstH - dy);
            }
            if (copyW > 0 && copyH > 0) {
              const crossBaseFormat =
                Boolean(srcFmt && dstFmt) && stripSrgbSuffix(srcFmt) !== stripSrgbSuffix(dstFmt);
              let copied = false;
              if (
                crossBaseFormat &&
                !srcIs3d &&
                !dstIs3d &&
                !srcMeta?.isCompressed &&
                !dstMeta?.isCompressed &&
                (srcMeta?.samples || 1) === 1 &&
                !UINT_SINT_RE.test(srcFmt || "") &&
                !UINT_SINT_RE.test(dstFmt || "") &&
                !srcIsDS &&
                !dstIsDS
              ) {
                const dstView = dstIsSwapchain
                  ? getFrameSwapchainView()
                  : (dstMip === 0 && dz === 0 && (dstMeta?.mipLevels || 1) === 1 && (dstMeta?.depthOrLayers || 1) === 1
                      ? (resolveImageView(cmd.dstImageId) ?? dstTex.createView?.())
                      : dstTex.createView?.({
                          dimension: "2d",
                          baseMipLevel: dstMip,
                          mipLevelCount: 1,
                          baseArrayLayer: dz,
                          arrayLayerCount: 1,
                        }));
                copied = blitTextureToTarget(
                  cmd.srcImageId,
                  srcTex,
                  dstView,
                  dstFmt,
                  dx,
                  dy,
                  copyW,
                  copyH,
                  false,
                );
              }
              if (!copied && !crossBaseFormat && srcIs3d === dstIs3d) {
                ensureEncoder().copyTextureToTexture?.(
                  { texture: srcTex, mipLevel: srcMip, origin: { x: sx, y: sy, z: sz } },
                  { texture: dstTex, mipLevel: dstMip, origin: { x: dx, y: dy, z: dz } },
                  { width: copyW, height: copyH, depthOrArrayLayers: copyD },
                );
                didRecordEncoderWork = true;
                copied = true;
              }
              if (copied && !dstIsSwapchain) markImageWritten(cmd.dstImageId);
            }
          }
          break;
        }
        default:
          break;
      }
    }

    flushEncoder();
    resetBatchScratch();
  }

  function destroy() {
    for (const buf of state.buffers.values()) buf?.destroy?.();
    for (const tex of state.images.values()) tex?.destroy?.();
    for (const sc of state.swapchains.values()) {
      sc?.offscreenTex?.destroy?.();
      sc?.presentCopyTex?.destroy?.();
      sc?.depthTex?.destroy?.();
    }
    state.swapchains.clear();
    for (const pool of state.queryPools.values()) {
      pool?.querySet?.destroy?.();
      pool?.resolveBuffer?.destroy?.();
    }
    state.queryPools.clear();
    state.depthTexture?.destroy?.();
    state.depthTexture = null;
    state.depthTextureView = null;
    state.depthWidth = 0;
    state.depthHeight = 0;
    state.depthSampleCount = 1;
    if (state.dummyTextures) {
      for (const tex of state.dummyTextures) tex?.destroy?.();
      state.dummyTextures = [];
    }
    state.dummyTexViews?.clear?.();
    state.dummyBuffer?.destroy?.();
    state.dummyBuffer = null;
    state.dummySampler = null;
    state.dummyComparisonSampler = null;
    state.samplers.clear();
    state.samplerCache.clear();
    state.unnormalizedSamplers.clear();
    state.comparisonSamplers.clear();
    for (const slot of state.pushConstantSlots) slot?.buffer?.destroy?.();
    state.pushConstantSlots = [];
    state.pushConstantBuffer = null;
    state.pushConstantSize = 0;
    state.pushConstantBindGroups = new WeakMap();
    state.buffers.clear();
    state.bufferSizes.clear();
    state.bufferVkUsage.clear();
    state.bufferShadow.clear();
    state.uploadScratch?.destroy?.();
    state.uploadScratch = null;
    state.uploadScratchSize = 0;
    state.readbackScratch?.destroy?.();
    state.readbackScratch = null;
    state.readbackScratchSize = 0;
    state.mapReadScratch?.destroy?.();
    state.mapReadScratch = null;
    state.mapReadScratchSize = 0;
    state.images.clear();
    state.imageMeta.clear();
    state.imageViews.clear();
    state.imageViewMeta.clear();
    state.bindGroups.clear();
    state.bindGroupCache.clear();
    state.shaderModuleCache.clear();
    state.remappedShaderModules.clear();
    state.pipelines.clear();
    state.renderPipelineCache.clear();
    state.shaders.clear();
    state.vertexLayouts.clear();
    state.specConstants?.clear?.();
    state.setLayouts?.clear?.();
    state.bindGroupLayoutCache.clear();
    state.pipelineLayouts.clear();
    state.pipelineLayoutCache.clear();
    state.targetsCache.clear();
    state.softBuffers?.clear?.();
    state.softFramebuffers?.clear?.();
    state.frameSwapchainTex = null;
    state.frameSwapchainView = null;
    state.depthBias = null;
    resetBatchScratch();
    state.blitPipelines?.clear?.();
    state.blitShaderModules?.clear?.();
    state.blitShaderModule = null;
    state.blitSamplers?.clear?.();
    state.blitBindGroupLayouts?.clear?.();
    state.blitBindGroups?.clear?.();
    state.instances?.clear?.();
    state.devices?.clear?.();
    wgslCache.clear();
    transferBuffer = EMPTY_U8;
    transferBufferU32 = EMPTY_U32;
    state.shadowPushData = EMPTY_U8;
    state.lastDrawError = null;
    state.stats.lastDrawError = null;
    state.stats.lastClearColor = null;
    state.activeSwapchainId = 0;
    state.inRenderPass = false;
    state.encoderDesc = {};
    try {
      canvasContext?.unconfigure?.();
    } catch {
      // ignore canvasContext teardown errors
    }
    state.mruBufferId = -1;
    state.mruBuffer = null;
    state.mruPipelineId = -1;
    state.mruPipeline = null;
    state.mruBindGroupId = -1;
    state.mruBindGroup = null;
    state.mruImageId = -1;
    state.mruImage = null;
    state.mruImageViewId = -1;
    state.mruImageView = null;
    state.mruSwapchainId = -1;
    state.mruSwapchain = null;
  }

  function getStats() {
    return {
      pipelineCacheHits: state.stats.pipelineCacheHits,
      bindGroupCacheHits: state.stats.bindGroupCacheHits,
      shaderModuleCacheHits: state.stats.shaderModuleCacheHits,
      pipelineLayoutCacheHits: state.stats.pipelineLayoutCacheHits,
      pipelineLayoutCacheMisses: state.stats.pipelineLayoutCacheMisses,
      mruPipelineHits: state.stats.mruPipelineHits,
      mruBufferHits: state.stats.mruBufferHits,
      mruBindGroupHits: state.stats.mruBindGroupHits,
      packetsProcessed: state.stats.packetsProcessed,
      swapchainPresents: state.stats.swapchainPresents,
      shaderModuleErrors: state.stats.shaderModuleErrors,
      drawErrorCount: state.stats.drawErrorCount,
      lastDrawError: state.stats.lastDrawError,
      lastClearColor: state.stats.lastClearColor ? { ...state.stats.lastClearColor } : null,
      pipelineCacheSize: state.renderPipelineCache.size,
      bindGroupCacheSize: state.bindGroupCache.size,
      pipelineLayoutCacheSize: state.pipelineLayoutCache.size,
    };
  }

  async function readBuffer(bufferId, offset = 0, size = 0, consume) {
    if (!device || typeof device.createBuffer !== "function") return null;
    const srcBuf = state.buffers.get(bufferId);
    if (!srcBuf) return null;
    const rawOffset = typeof offset === "bigint" ? Number(offset) : Number(offset || 0);
    const rawSize = typeof size === "bigint" ? Number(size) : Number(size || 0);
    const readOffset = Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);
    const bufSize = Number(srcBuf.size) || state.bufferSizes.get(bufferId) || 0;
    const reqSize =
      rawSize > 0
        ? Math.min(rawSize, Math.max(0, bufSize - readOffset))
        : Math.max(0, bufSize - readOffset);
    if (reqSize <= 0) return consume ? consume(EMPTY_U8) : EMPTY_U8;
    const alignedOffset = Math.floor(readOffset / 4) * 4;
    const delta = readOffset - alignedOffset;
    const copySize = Math.min(bufSize - alignedOffset, Math.ceil((reqSize + delta) / 4) * 4);
    if (copySize <= 0) return consume ? consume(EMPTY_U8) : EMPTY_U8;
    const MAP_READ = typeof GPUBufferUsage !== "undefined" ? GPUBufferUsage.MAP_READ : 0x0001;
    const COPY_DST = typeof GPUBufferUsage !== "undefined" ? GPUBufferUsage.COPY_DST : 0x0008;
    const usePersistent = !state.readbackBusy;
    if (usePersistent) state.readbackBusy = true;
    let staging = null;
    try {
      if (usePersistent) {
        staging = state.mapReadScratch;
        if (!staging || (state.mapReadScratchSize || 0) < copySize) {
          const oldStaging = staging;
          staging = null;
          state.mapReadScratch = null;
          state.mapReadScratchSize = 0;
          try {
            oldStaging?.destroy?.();
          } catch {}
          const allocSize = Math.max(copySize, 4096);
          staging = device.createBuffer({
            size: allocSize,
            usage: MAP_READ | COPY_DST,
          });
          state.mapReadScratch = staging;
          state.mapReadScratchSize = allocSize;
        }
      } else {
        staging = device.createBuffer({
          size: copySize,
          usage: MAP_READ | COPY_DST,
        });
      }
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(srcBuf, alignedOffset, staging, 0, copySize);
      device.queue.submit([enc.finish()]);
      const READ_MODE = typeof GPUMapMode !== "undefined" ? GPUMapMode.READ : 1;
      await staging.mapAsync(READ_MODE);
      const mapped = staging.getMappedRange(0, copySize);
      const bytes = new Uint8Array(mapped, delta, reqSize);
      // The service can copy straight into shared memory while mapped.
      // Callers taking ownership still need storage that outlives unmap().
      return consume ? consume(bytes) : bytes.slice();
    } finally {
      try { staging?.unmap?.(); } catch {}
      if (usePersistent) {
        state.readbackBusy = false;
      } else {
        try { staging?.destroy?.(); } catch {}
      }
    }
  }

  return {
    state,
    wgslCache,
    ready,
    shaderCompiler: typeof nagaCompile === "function" ? "naga" : "builtin",
    executeBatch,
    readBuffer,
    getStats,
    destroy,
  };
}
