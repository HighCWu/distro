// SPDX-License-Identifier: MIT
// Pure-JS SPIR-V 1.0-1.5 binary decoder & WGSL translator for wasm_gpu.

const SPIRV_MAGIC = 0x07230203;
const FNV_OFFSET_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const MAX_WGSL_LRU_ENTRIES = 256;

const wgslLruCache = new Map();
let wgslCacheHits = 0;
let wgslCacheMisses = 0;
let lastCacheKey = -1;
let lastCacheEntry = null;
let mruTailKey = -1;

function readU32LE(bytes, byteOffset) {
  return (
    (bytes[byteOffset] |
      (bytes[byteOffset + 1] << 8) |
      (bytes[byteOffset + 2] << 16) |
      (bytes[byteOffset + 3] << 24)) >>>
    0
  );
}

function hashSpirv53BitKey(bytes, wordCount) {
  let h1 = FNV_OFFSET_32;
  let h2 = (FNV_OFFSET_32 ^ wordCount) >>> 0;
  for (let i = 0, off = 0; i < wordCount; i++, off += 4) {
    const w = readU32LE(bytes, off);
    h1 = Math.imul(h1 ^ w, FNV_PRIME_32) >>> 0;
    h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x85ebca6b) >>> 0;
  }
  return (h1 & 0x1fffff) * 0x100000000 + h2;
}

function spirvMatchesEntry(entry, bytes) {
  const cachedWords = entry.words;
  const wordCount = cachedWords.length;
  if (bytes.byteLength !== wordCount * 4) return false;
  for (let i = 0, off = 0; i < wordCount; i++, off += 4) {
    if (cachedWords[i] !== readU32LE(bytes, off)) return false;
  }
  return true;
}

export function getCacheStats() {
  return { hits: wgslCacheHits, misses: wgslCacheMisses, size: wgslLruCache.size };
}

const OP = {
  NOP: 0,
  NAME: 5,
  MEMBER_NAME: 6,
  EXT_INST_IMPORT: 11,
  EXT_INST: 12,
  MEMORY_MODEL: 14,
  ENTRY_POINT: 15,
  EXECUTION_MODE: 16,
  CAPABILITY: 17,
  TYPE_VOID: 19,
  TYPE_BOOL: 20,
  TYPE_INT: 21,
  TYPE_FLOAT: 22,
  TYPE_VECTOR: 23,
  TYPE_MATRIX: 24,
  TYPE_IMAGE: 25,
  TYPE_SAMPLER: 26,
  TYPE_SAMPLED_IMAGE: 27,
  TYPE_ARRAY: 28,
  TYPE_RUNTIME_ARRAY: 29,
  TYPE_STRUCT: 30,
  TYPE_POINTER: 32,
  TYPE_FUNCTION: 33,
  CONSTANT_TRUE: 41,
  CONSTANT_FALSE: 42,
  CONSTANT: 43,
  CONSTANT_COMPOSITE: 44,
  SPEC_CONSTANT_TRUE: 48,
  SPEC_CONSTANT_FALSE: 49,
  SPEC_CONSTANT: 50,
  SPEC_CONSTANT_COMPOSITE: 51,
  FUNCTION: 54,
  FUNCTION_PARAMETER: 55,
  FUNCTION_END: 56,
  VARIABLE: 59,
  LOAD: 61,
  STORE: 62,
  COPY_MEMORY: 63,
  ACCESS_CHAIN: 65,
  IN_BOUNDS_ACCESS_CHAIN: 66,
  DECORATE: 71,
  MEMBER_DECORATE: 72,
  VECTOR_EXTRACT_DYNAMIC: 77,
  VECTOR_INSERT_DYNAMIC: 78,
  VECTOR_SHUFFLE: 79,
  COMPOSITE_CONSTRUCT: 80,
  COMPOSITE_EXTRACT: 81,
  COMPOSITE_INSERT: 82,
  COPY_OBJECT: 83,
  TRANSPOSE: 84,
  SAMPLED_IMAGE: 86,
  IMAGE_SAMPLE_IMPLICIT_LOD: 87,
  IMAGE_SAMPLE_EXPLICIT_LOD: 88,
  IMAGE_SAMPLE_DREF_IMPLICIT_LOD: 89,
  IMAGE_SAMPLE_DREF_EXPLICIT_LOD: 90,
  IMAGE_SAMPLE_PROJ_IMPLICIT_LOD: 91,
  IMAGE_SAMPLE_PROJ_EXPLICIT_LOD: 92,
  IMAGE_FETCH: 95,
  IMAGE_WRITE: 99,
  IMAGE: 100,
  IMAGE_QUERY_SIZE_LOD: 103,
  IMAGE_QUERY_SIZE: 104,
  IMAGE_QUERY_LEVELS: 106,
  IMAGE_QUERY_SAMPLES: 107,
  CONVERT_F_TO_U: 109,
  CONVERT_F_TO_S: 110,
  CONVERT_S_TO_F: 111,
  CONVERT_U_TO_F: 112,
  QUANTIZE_TO_F16: 116,
  BITCAST: 124,
  S_NEGATE: 126,
  F_NEGATE: 127,
  I_ADD: 128,
  F_ADD: 129,
  I_SUB: 130,
  F_SUB: 131,
  I_MUL: 132,
  F_MUL: 133,
  U_DIV: 134,
  S_DIV: 135,
  F_DIV: 136,
  U_MOD: 137,
  S_REM: 138,
  S_MOD: 139,
  F_REM: 140,
  F_MOD: 141,
  VECTOR_TIMES_SCALAR: 142,
  MATRIX_TIMES_SCALAR: 143,
  VECTOR_TIMES_MATRIX: 144,
  MATRIX_TIMES_VECTOR: 145,
  MATRIX_TIMES_MATRIX: 146,
  OUTER_PRODUCT: 147,
  DOT: 148,
  ANY: 154,
  ALL: 155,
  IS_NAN: 156,
  IS_INF: 157,
  LOGICAL_EQUAL: 164,
  LOGICAL_NOT_EQUAL: 165,
  LOGICAL_OR: 166,
  LOGICAL_AND: 167,
  LOGICAL_NOT: 168,
  SELECT: 169,
  I_EQUAL: 170,
  I_NOT_EQUAL: 171,
  U_GREATER_THAN: 172,
  S_GREATER_THAN: 173,
  U_GREATER_THAN_EQUAL: 174,
  S_GREATER_THAN_EQUAL: 175,
  U_LESS_THAN: 176,
  S_LESS_THAN: 177,
  U_LESS_THAN_EQUAL: 178,
  S_LESS_THAN_EQUAL: 179,
  F_ORD_EQUAL: 180,
  F_UNORD_EQUAL: 181,
  F_ORD_NOT_EQUAL: 182,
  F_UNORD_NOT_EQUAL: 183,
  F_ORD_LESS_THAN: 184,
  F_UNORD_LESS_THAN: 185,
  F_ORD_GREATER_THAN: 186,
  F_UNORD_GREATER_THAN: 187,
  F_ORD_LESS_THAN_EQUAL: 188,
  F_UNORD_LESS_THAN_EQUAL: 189,
  F_ORD_GREATER_THAN_EQUAL: 190,
  F_UNORD_GREATER_THAN_EQUAL: 191,
  SHIFT_RIGHT_LOGICAL: 194,
  SHIFT_RIGHT_ARITHMETIC: 195,
  SHIFT_LEFT_LOGICAL: 196,
  BITWISE_OR: 197,
  BITWISE_XOR: 198,
  BITWISE_AND: 199,
  NOT: 200,
  BIT_FIELD_INSERT: 202,
  BIT_FIELD_S_EXTRACT: 203,
  BIT_FIELD_U_EXTRACT: 204,
  BIT_REVERSE: 205,
  BIT_COUNT: 206,
  DPDX: 207,
  DPDY: 208,
  FWIDTH: 209,
  DPDX_FINE: 210,
  DPDY_FINE: 211,
  FWIDTH_FINE: 212,
  DPDX_COARSE: 213,
  DPDY_COARSE: 214,
  FWIDTH_COARSE: 215,
  CONTROL_BARRIER: 224,
  ATOMIC_LOAD: 227,
  ATOMIC_STORE: 228,
  ATOMIC_EXCHANGE: 229,
  ATOMIC_COMPARE_EXCHANGE: 230,
  ATOMIC_I_INCREMENT: 232,
  ATOMIC_I_DECREMENT: 233,
  ATOMIC_I_ADD: 234,
  ATOMIC_I_SUB: 235,
  ATOMIC_S_MIN: 236,
  ATOMIC_U_MIN: 237,
  ATOMIC_S_MAX: 238,
  ATOMIC_U_MAX: 239,
  ATOMIC_AND: 240,
  ATOMIC_OR: 241,
  ATOMIC_XOR: 242,
  LABEL: 248,
  BRANCH: 249,
  BRANCH_CONDITIONAL: 250,
  KILL: 252,
  RETURN: 253,
  RETURN_VALUE: 254,
  ARRAY_LENGTH: 268,
  DEMOTE_TO_HELPER_INVOCATION: 5380,
};

const STORAGE_CLASS = {
  UNIFORM_CONSTANT: 0,
  INPUT: 1,
  UNIFORM: 2,
  OUTPUT: 3,
  WORKGROUP: 4,
  FUNCTION: 7,
  PUSH_CONSTANT: 9,
  STORAGE_BUFFER: 12,
};

const DECORATION = {
  SPEC_ID: 1,
  BLOCK: 2,
  BUFFER_BLOCK: 3,
  BUILTIN: 11,
  NO_PERSPECTIVE: 13,
  FLAT: 14,
  NON_WRITABLE: 24,
  LOCATION: 30,
  BINDING: 33,
  DESCRIPTOR_SET: 34,
  OFFSET: 35,
};

const BUILTIN_TO_WGSL = {
  0: "position",
  15: "frag_coord",
  17: "front_facing",
  18: "sample_index",
  22: "frag_depth",
  26: "workgroup_id",
  27: "local_invocation_id",
  28: "global_invocation_id",
  42: "vertex_index",
  43: "instance_index",
};

const GLSL_STD_450 = {
  1: { fn: "round", args: 1 },
  2: { fn: "round", args: 1 },
  3: { fn: "trunc", args: 1 },
  4: { fn: "abs", args: 1 },
  5: { fn: "abs", args: 1 },
  6: { fn: "sign", args: 1 },
  8: { fn: "floor", args: 1 },
  9: { fn: "ceil", args: 1 },
  10: { fn: "fract", args: 1 },
  11: { fn: "radians", args: 1 },
  12: { fn: "degrees", args: 1 },
  13: { fn: "sin", args: 1 },
  14: { fn: "cos", args: 1 },
  15: { fn: "tan", args: 1 },
  16: { fn: "asin", args: 1 },
  17: { fn: "acos", args: 1 },
  18: { fn: "atan", args: 1 },
  25: { fn: "atan2", args: 2 },
  26: { fn: "pow", args: 2 },
  27: { fn: "exp", args: 1 },
  28: { fn: "log", args: 1 },
  29: { fn: "exp2", args: 1 },
  30: { fn: "log2", args: 1 },
  31: { fn: "sqrt", args: 1 },
  32: { fn: "inverseSqrt", args: 1 },
  37: { fn: "min", args: 2 },
  38: { fn: "min", args: 2 },
  39: { fn: "min", args: 2 },
  40: { fn: "max", args: 2 },
  41: { fn: "max", args: 2 },
  42: { fn: "max", args: 2 },
  43: { fn: "clamp", args: 3 },
  44: { fn: "clamp", args: 3 },
  45: { fn: "clamp", args: 3 },
  46: { fn: "mix", args: 3 },
  48: { fn: "step", args: 2 },
  49: { fn: "smoothstep", args: 3 },
  50: { fn: "fma", args: 3 },
  66: { fn: "length", args: 1 },
  67: { fn: "distance", args: 2 },
  68: { fn: "cross", args: 2 },
  69: { fn: "normalize", args: 1 },
  70: { fn: "faceforward", args: 3 },
  71: { fn: "reflect", args: 2 },
  72: { fn: "refract", args: 3 },
  73: { fn: "firstTrailingBit", args: 1 },
  74: { fn: "firstLeadingBit", args: 1 },
  75: { fn: "firstLeadingBit", args: 1 },
};

const UTF8_DECODER = new TextDecoder();
let stringDecodeScratch = new Uint8Array(256);
const FLOAT_SCRATCH_BUF = new ArrayBuffer(4);
const FLOAT_SCRATCH_U32 = new Uint32Array(FLOAT_SCRATCH_BUF);
const FLOAT_SCRATCH_F32 = new Float32Array(FLOAT_SCRATCH_BUF);

function decodeSpirvString(words, startIdx, endIdx) {
  const maxBytes = (endIdx - startIdx) << 2;
  if (maxBytes <= 0) return "";
  if (stringDecodeScratch.byteLength < maxBytes) {
    stringDecodeScratch = new Uint8Array(Math.max(256, maxBytes));
  }
  let len = 0;
  outer: for (let i = startIdx; i < endIdx; i++) {
    const w = words[i];
    for (let b = 0; b < 4; b++) {
      const ch = (w >>> (b * 8)) & 0xff;
      if (ch === 0) break outer;
      stringDecodeScratch[len++] = ch;
    }
  }
  if (len === 0) return "";
  return UTF8_DECODER.decode(stringDecodeScratch.subarray(0, len));
}

function sanitizeIdent(raw, fallback) {
  if (!raw) return fallback;
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
  if (!cleaned || /^[0-9]/.test(cleaned)) return `${fallback}_${cleaned}`;
  return cleaned;
}

/**
 * Translates a SPIR-V 1.0-1.5 binary into WGSL source code.
 * Compatible with compileSpirvToWgsl's `nagaCompile(bytes, info)` hook.
 */
export function translateSpirvToWgsl(bytes, _info) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error("SpirvToWgsl: expected Uint8Array SPIR-V input");
  }
  if (bytes.byteLength < 20 || (bytes.byteLength & 3) !== 0) {
    throw new Error(`SpirvToWgsl: invalid SPIR-V byte length ${bytes.byteLength}`);
  }
  const wordCountTotal = bytes.byteLength >>> 2;
  const magic = readU32LE(bytes, 0);
  if (magic !== SPIRV_MAGIC) {
    throw new Error(`SpirvToWgsl: bad SPIR-V magic 0x${magic.toString(16)}`);
  }
  const bound = readU32LE(bytes, 12);
  const schema = readU32LE(bytes, 16);
  if (bound === 0 || schema !== 0) {
    throw new Error("SpirvToWgsl: invalid SPIR-V header bound or schema");
  }

  const cacheKey = hashSpirv53BitKey(bytes, wordCountTotal);
  if (
    cacheKey === lastCacheKey &&
    lastCacheEntry !== null &&
    spirvMatchesEntry(lastCacheEntry, bytes)
  ) {
    wgslCacheHits++;
    return lastCacheEntry.wgsl;
  }
  const cachedEntry = wgslLruCache.get(cacheKey);
  if (cachedEntry && spirvMatchesEntry(cachedEntry, bytes)) {
    if (wgslLruCache.size > 1 && mruTailKey !== cacheKey) {
      wgslLruCache.delete(cacheKey);
      wgslLruCache.set(cacheKey, cachedEntry);
      mruTailKey = cacheKey;
    }
    lastCacheKey = cacheKey;
    lastCacheEntry = cachedEntry;
    wgslCacheHits++;
    return cachedEntry.wgsl;
  }
  wgslCacheMisses++;

  const words = new Uint32Array(wordCountTotal);
  const cachedBytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
  cachedBytes.set(bytes);

  const names = new Map();
  const memberNames = new Map();
  const decorations = new Map();
  const memberDecorations = new Map();
  const extImports = new Map();
  const types = new Map();
  const constants = new Map();
  const vars = new Map();
  const entryPoints = [];
  const localSizes = new Map();
  const functions = [];

  const getDeco = (id) => {
    let d = decorations.get(id);
    if (!d) {
      d = {};
      decorations.set(id, d);
    }
    return d;
  };
  const getMemberDeco = (structId, idx) => {
    let m = memberDecorations.get(structId);
    if (!m) {
      m = new Map();
      memberDecorations.set(structId, m);
    }
    let d = m.get(idx);
    if (!d) {
      d = {};
      m.set(idx, d);
    }
    return d;
  };

  let curFn = null;
  let hasAtomicOps = false;
  let pos = 5;
  while (pos < words.length) {
    const header = words[pos];
    const op = header & 0xffff;
    const wc = header >>> 16;
    if (wc === 0 || pos + wc > words.length) {
      throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
    }
    const nextPos = pos + wc;

    switch (op) {
      case OP.NAME:
        if (wc < 3) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        names.set(words[pos + 1], decodeSpirvString(words, pos + 2, nextPos));
        break;
      case OP.MEMBER_NAME: {
        if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        const sid = words[pos + 1];
        if (!memberNames.has(sid)) memberNames.set(sid, new Map());
        memberNames.get(sid).set(words[pos + 2], decodeSpirvString(words, pos + 3, nextPos));
        break;
      }
      case OP.EXT_INST_IMPORT:
        if (wc < 3) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        extImports.set(words[pos + 1], decodeSpirvString(words, pos + 2, nextPos));
        break;
      case OP.ENTRY_POINT: {
        if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        const execModel = words[pos + 1];
        const entryId = words[pos + 2];
        const name = decodeSpirvString(words, pos + 3, nextPos);
        entryPoints.push({ execModel, entryId, name });
        break;
      }
      case OP.EXECUTION_MODE:
        if (wc < 3) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        if (words[pos + 2] === 17 && wc >= 6) {
          localSizes.set(words[pos + 1], [words[pos + 3], words[pos + 4], words[pos + 5]]);
        }
        break;
      case OP.DECORATE: {
        if (wc < 3) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        const d = getDeco(words[pos + 1]);
        const kind = words[pos + 2];
        if (kind === DECORATION.SPEC_ID) {
          if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
          d.specId = words[pos + 3];
        } else if (kind === DECORATION.BLOCK) d.block = true;
        else if (kind === DECORATION.BUFFER_BLOCK) d.bufferBlock = true;
        else if (kind === DECORATION.NO_PERSPECTIVE) d.noPerspective = true;
        else if (kind === DECORATION.FLAT) d.flat = true;
        else if (kind === DECORATION.NON_WRITABLE) d.nonWritable = true;
        else if (kind === DECORATION.BUILTIN) {
          if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
          d.builtIn = words[pos + 3];
        } else if (kind === DECORATION.LOCATION) {
          if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
          d.location = words[pos + 3];
        } else if (kind === DECORATION.BINDING) {
          if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
          d.binding = words[pos + 3];
        } else if (kind === DECORATION.DESCRIPTOR_SET) {
          if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
          d.set = words[pos + 3];
        }
        break;
      }
      case OP.MEMBER_DECORATE: {
        if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        const d = getMemberDeco(words[pos + 1], words[pos + 2]);
        const kind = words[pos + 3];
        if (kind === DECORATION.NON_WRITABLE) d.nonWritable = true;
        else if (kind === DECORATION.NO_PERSPECTIVE) d.noPerspective = true;
        else if (kind === DECORATION.FLAT) d.flat = true;
        else if (kind === DECORATION.BUILTIN) {
          if (wc < 5) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
          d.builtIn = words[pos + 4];
        } else if (kind === DECORATION.LOCATION) {
          if (wc < 5) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
          d.location = words[pos + 4];
        } else if (kind === DECORATION.OFFSET) {
          if (wc < 5) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
          d.offset = words[pos + 4];
        }
        break;
      }
      case OP.TYPE_VOID:
        if (wc < 2) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "void" });
        break;
      case OP.TYPE_BOOL:
        if (wc < 2) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "bool" });
        break;
      case OP.TYPE_INT:
        if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "int", width: words[pos + 2], signed: words[pos + 3] !== 0 });
        break;
      case OP.TYPE_FLOAT:
        if (wc < 3) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "float", width: words[pos + 2] });
        break;
      case OP.TYPE_VECTOR:
        if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "vec", elem: words[pos + 2], count: words[pos + 3] });
        break;
      case OP.TYPE_MATRIX:
        if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "mat", col: words[pos + 2], cols: words[pos + 3] });
        break;
      case OP.TYPE_IMAGE:
        if (wc < 8) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], {
          kind: "image",
          sampledType: words[pos + 2],
          dim: words[pos + 3],
          depth: words[pos + 4],
          arrayed: words[pos + 5],
          ms: words[pos + 6],
          sampled: words[pos + 7],
          imageFormat: words[pos + 8] ?? 0,
        });
        break;
      case OP.TYPE_SAMPLER:
        if (wc < 2) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "sampler" });
        break;
      case OP.TYPE_SAMPLED_IMAGE:
        if (wc < 3) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "sampled_image", imageType: words[pos + 2] });
        break;
      case OP.TYPE_ARRAY:
        if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "array", elem: words[pos + 2], lenId: words[pos + 3] });
        break;
      case OP.TYPE_RUNTIME_ARRAY:
        if (wc < 3) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "rarray", elem: words[pos + 2] });
        break;
      case OP.TYPE_STRUCT: {
        if (wc < 2) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        const members = [];
        for (let i = pos + 2; i < nextPos; i++) members.push(words[i]);
        types.set(words[pos + 1], { kind: "struct", members });
        break;
      }
      case OP.TYPE_POINTER:
        if (wc < 4) throw new Error(`SpirvToWgsl: truncated instruction at word ${pos}`);
        types.set(words[pos + 1], { kind: "ptr", storageClass: words[pos + 2], pointee: words[pos + 3] });
        break;
      case OP.TYPE_FUNCTION:
        types.set(words[pos + 1], { kind: "fn", ret: words[pos + 2] });
        break;
      case OP.CONSTANT_TRUE:
      case OP.SPEC_CONSTANT_TRUE:
        constants.set(words[pos + 2], {
          typeId: words[pos + 1],
          value: true,
          isSpec: op === OP.SPEC_CONSTANT_TRUE,
        });
        break;
      case OP.CONSTANT_FALSE:
      case OP.SPEC_CONSTANT_FALSE:
        constants.set(words[pos + 2], {
          typeId: words[pos + 1],
          value: false,
          isSpec: op === OP.SPEC_CONSTANT_FALSE,
        });
        break;
      case OP.CONSTANT:
      case OP.SPEC_CONSTANT:
        constants.set(words[pos + 2], {
          typeId: words[pos + 1],
          rawWords: words.subarray(pos + 3, nextPos),
          isSpec: op === OP.SPEC_CONSTANT,
        });
        break;
      case OP.CONSTANT_COMPOSITE:
      case OP.SPEC_CONSTANT_COMPOSITE:
        constants.set(words[pos + 2], {
          typeId: words[pos + 1],
          composite: words.subarray(pos + 3, nextPos),
          isSpec: op === OP.SPEC_CONSTANT_COMPOSITE,
        });
        break;
      case OP.VARIABLE: {
        const v = { ptrTypeId: words[pos + 1], id: words[pos + 2], storageClass: words[pos + 3] };
        if (curFn && v.storageClass === STORAGE_CLASS.FUNCTION) {
          curFn.locals.push(v);
        } else {
          vars.set(v.id, v);
        }
        break;
      }
      case OP.FUNCTION:
        curFn = { retTypeId: words[pos + 1], id: words[pos + 2], locals: [], insts: [] };
        break;
      case OP.FUNCTION_END:
        if (curFn) functions.push(curFn);
        curFn = null;
        break;
      default:
        if (curFn) {
          if (op === OP.ATOMIC_STORE || (op >= OP.ATOMIC_LOAD && op <= OP.ATOMIC_XOR)) {
            hasAtomicOps = true;
          }
          curFn.insts.push({ op, words: words.subarray(pos + 1, nextPos) });
        }
        break;
    }
    pos = nextPos;
  }

  if (entryPoints.length === 0) {
    throw new Error("SpirvToWgsl: missing OpEntryPoint");
  }
  const ep = entryPoints[0];
  if (ep.execModel !== 0 && ep.execModel !== 4 && ep.execModel !== 5) {
    throw new Error(`SpirvToWgsl: unsupported execution model ${ep.execModel}`);
  }

  const structNames = new Map();
  let structSeq = 0;
  const getStructName = (tid) => {
    if (!structNames.has(tid)) {
      const raw = names.get(tid);
      structNames.set(tid, sanitizeIdent(raw, `Struct_${structSeq++}`));
    }
    return structNames.get(tid);
  };

  const formatType = (tid) => {
    const t = types.get(tid);
    if (!t) throw new Error(`SpirvToWgsl: unknown type id ${tid}`);
    switch (t.kind) {
      case "void": return "void";
      case "bool": return "bool";
      case "int": return t.signed ? `i${t.width}` : `u${t.width}`;
      case "float": return `f${t.width}`;
      case "vec": return `vec${t.count}<${formatType(t.elem)}>`;
      case "mat": {
        const colT = types.get(t.col);
        return `mat${t.cols}x${colT.count}<${formatType(colT.elem)}>`;
      }
      case "array": return `array<${formatType(t.elem)}, ${formatConst(t.lenId)}>`;
      case "rarray": return `array<${formatType(t.elem)}>`;
      case "struct": return getStructName(tid);
      case "ptr": return formatType(t.pointee);
      case "sampler": return "sampler";
      case "sampled_image": return formatType(t.imageType);
      case "image": {
        const elem = formatType(t.sampledType);
        if (t.sampled === 2) {
          const SPIRV_IMAGE_FORMAT_TO_WGSL = {
            1: "rgba32float",
            2: "rgba16float",
            3: "r32float",
            4: "rgba8unorm",
            5: "rgba8snorm",
            6: "rg32float",
            7: "rg16float",
            11: "rgba32sint",
            12: "rgba16sint",
            13: "rgba8sint",
            14: "r32sint",
            15: "rg32sint",
            16: "rg16sint",
            20: "rgba32uint",
            21: "rgba16uint",
            22: "rgba8uint",
            24: "r32uint",
            25: "rg32uint",
            26: "rg16uint",
          };
          const fmt = SPIRV_IMAGE_FORMAT_TO_WGSL[t.imageFormat] || "rgba8unorm";
          const access = t.nonWritable ? "read" : "write";
          if (t.dim === 0) return `texture_storage_1d<${fmt}, ${access}>`;
          if (t.dim === 2) return `texture_storage_3d<${fmt}, ${access}>`;
          return t.arrayed
            ? `texture_storage_2d_array<${fmt}, ${access}>`
            : `texture_storage_2d<${fmt}, ${access}>`;
        }
        if (t.depth === 1) {
          if (t.dim === 1) return t.arrayed ? "texture_depth_2d_array" : "texture_depth_2d";
          if (t.dim === 3) return t.arrayed ? "texture_depth_cube_array" : "texture_depth_cube";
        }
        if (t.dim === 0) return "texture_1d";
        if (t.dim === 1) {
          if (t.ms) return "texture_multisampled_2d<" + elem + ">";
          return t.arrayed ? `texture_2d_array<${elem}>` : `texture_2d<${elem}>`;
        }
        if (t.dim === 2) return `texture_3d<${elem}>`;
        if (t.dim === 3) return t.arrayed ? `texture_cube_array<${elem}>` : `texture_cube<${elem}>`;
        return `texture_2d<${elem}>`;
      }
      default: throw new Error(`SpirvToWgsl: unsupported type kind ${t.kind}`);
    }
  };

  const formatConst = (cid) => {
    const c = constants.get(cid);
    if (!c) throw new Error(`SpirvToWgsl: unknown constant id ${cid}`);
    if (typeof c.value === "boolean") return c.value ? "true" : "false";
    const t = types.get(c.typeId);
    if (c.composite) {
      const parts = new Array(c.composite.length);
      for (let i = 0; i < c.composite.length; i++) {
        parts[i] = formatConst(c.composite[i]);
      }
      return `${formatType(c.typeId)}(${parts.join(", ")})`;
    }
    const w0 = c.rawWords[0];
    if (t.kind === "int") {
      if (t.signed) {
        return `${w0 | 0}i`;
      }
      return `${w0 >>> 0}u`;
    }
    if (t.kind === "float") {
      FLOAT_SCRATCH_U32[0] = w0;
      const f = FLOAT_SCRATCH_F32[0];
      if (Number.isInteger(f)) return `${f}.0`;
      return `${f}`;
    }
    throw new Error(`SpirvToWgsl: unsupported constant type ${t.kind}`);
  };

  const lines = [];
  const emittedStructs = new Set();
  const interfaceInputFields = [];
  const interfaceOutputFields = [];
  const inputVarMap = new Map();
  const outputVarMap = new Map();
  const usedGroups = new Set();

  for (const v of vars.values()) {
    if (
      v.storageClass === STORAGE_CLASS.UNIFORM ||
      v.storageClass === STORAGE_CLASS.STORAGE_BUFFER ||
      v.storageClass === STORAGE_CLASS.UNIFORM_CONSTANT
    ) {
      usedGroups.add(getDeco(v.id).set ?? 0);
    }
  }

  const atomicAccessChainIds = new Set();
  const atomicVarIds = new Set();
  const atomicStructMembers = new Map();
  if (hasAtomicOps) {
    const visited = new Set();
    for (const fn of functions) {
      const fnChains = new Map();
      for (const inst of fn.insts) {
        const iw = inst.words;
        if (inst.op === OP.ACCESS_CHAIN || inst.op === OP.IN_BOUNDS_ACCESS_CHAIN) {
          fnChains.set(iw[1], { baseId: iw[2], idxId: iw[3] });
        } else if (
          inst.op === OP.ATOMIC_STORE ||
          (inst.op >= OP.ATOMIC_LOAD && inst.op <= OP.ATOMIC_XOR)
        ) {
          const ptrId = inst.op === OP.ATOMIC_STORE ? iw[0] : iw[2];
          atomicAccessChainIds.add(ptrId);
          let cur = ptrId;
          visited.clear();
          while (fnChains.has(cur) && !visited.has(cur)) {
            visited.add(cur);
            const ch = fnChains.get(cur);
            const v = vars.get(ch.baseId);
            if (v) {
              const pt = types.get(types.get(v.ptrTypeId)?.pointee);
              if (pt?.kind === "struct") {
                const idxConst = constants.get(ch.idxId);
                const mIdx = idxConst ? (idxConst.rawWords[0] >>> 0) : 0;
                const sid = types.get(v.ptrTypeId).pointee;
                if (!atomicStructMembers.has(sid)) atomicStructMembers.set(sid, new Set());
                atomicStructMembers.get(sid).add(mIdx);
              } else {
                atomicVarIds.add(v.id);
              }
            }
            cur = ch.baseId;
          }
          if (vars.has(cur)) atomicVarIds.add(cur);
        }
      }
    }
  }

  const formatStorageElem = (tid, isAtomic) => {
    const base = formatType(tid);
    if (!isAtomic) return base;
    if (base === "u32" || base === "i32") return `atomic<${base}>`;
    const t = types.get(tid);
    if (t?.kind === "array") return `array<atomic<${formatType(t.elem)}>, ${formatConst(t.lenId)}>`;
    if (t?.kind === "rarray") return `array<atomic<${formatType(t.elem)}>>`;
    return base;
  };

  const emitStructIfNeeded = (pointeeTid, pointeeT) => {
    if (pointeeT.kind === "struct" && !emittedStructs.has(pointeeTid)) {
      emittedStructs.add(pointeeTid);
      const sName = getStructName(pointeeTid);
      lines.push(`struct ${sName} {`);
      const mNames = memberNames.get(pointeeTid);
      const atomicSet = atomicStructMembers.get(pointeeTid);
      pointeeT.members.forEach((mTid, idx) => {
        const mName = sanitizeIdent(mNames?.get(idx), `m${idx}`);
        lines.push(`  ${mName}: ${formatStorageElem(mTid, Boolean(atomicSet?.has(idx)))},`);
      });
      lines.push(`};`);
    }
  };

  // Classify variables into WGSL bindings vs stage I/O structs.
  for (const v of vars.values()) {
    const ptrT = types.get(v.ptrTypeId);
    const pointeeTid = ptrT.pointee;
    const pointeeT = types.get(pointeeTid);
    const deco = getDeco(v.id);
    const pointeeDeco = getDeco(pointeeTid);

    if (v.storageClass === STORAGE_CLASS.UNIFORM || v.storageClass === STORAGE_CLASS.STORAGE_BUFFER) {
      const isStorage = v.storageClass === STORAGE_CLASS.STORAGE_BUFFER || pointeeDeco.bufferBlock;
      emitStructIfNeeded(pointeeTid, pointeeT);
      const set = deco.set ?? 0;
      const binding = deco.binding ?? 0;
      const varName = sanitizeIdent(names.get(v.id), `buf_${v.id}`);
      v.wgslName = varName;
      let isNonWritable = Boolean(deco.nonWritable);
      if (isStorage && !isNonWritable && pointeeT.kind === "struct" && pointeeT.members.length > 0) {
        isNonWritable = pointeeT.members.every((_, idx) => Boolean(getMemberDeco(pointeeTid, idx).nonWritable));
      }
      const addrSpace = isStorage ? (isNonWritable ? "storage, read" : "storage, read_write") : "uniform";
      lines.push(`@group(${set}) @binding(${binding}) var<${addrSpace}> ${varName}: ${formatType(pointeeTid)};`);
    } else if (v.storageClass === STORAGE_CLASS.UNIFORM_CONSTANT) {
      const set = deco.set ?? 0;
      const binding = deco.binding ?? 0;
      const varName = sanitizeIdent(names.get(v.id), `tex_${v.id}`);
      v.wgslName = varName;
      v.isUniformConstant = true;
      if (pointeeT.kind === "sampled_image") {
        const imgT = types.get(pointeeT.imageType);
        const sampType = imgT?.depth === 1 ? "sampler_comparison" : "sampler";
        lines.push(`@group(${set}) @binding(${binding}) var ${varName}: ${formatType(pointeeT.imageType)};`);
        lines.push(`@group(${set}) @binding(${binding}) var ${varName}_sampler: ${sampType};`);
        v.pairedSamplerName = `${varName}_sampler`;
      } else {
        lines.push(`@group(${set}) @binding(${binding}) var ${varName}: ${formatType(pointeeTid)};`);
      }
    } else if (v.storageClass === STORAGE_CLASS.WORKGROUP) {
      emitStructIfNeeded(pointeeTid, pointeeT);
      const varName = sanitizeIdent(names.get(v.id), `wg_${v.id}`);
      v.wgslName = varName;
      lines.push(`var<workgroup> ${varName}: ${formatStorageElem(pointeeTid, atomicVarIds.has(v.id))};`);
    } else if (v.storageClass === STORAGE_CLASS.PUSH_CONSTANT) {
      emitStructIfNeeded(pointeeTid, pointeeT);
      let pushGroup = 0;
      while (usedGroups.has(pushGroup)) {
        pushGroup++;
      }
      usedGroups.add(pushGroup);
      const varName = sanitizeIdent(names.get(v.id), `pc_${v.id}`);
      v.wgslName = varName;
      lines.push(
        `/* wasm_push_const */ @group(${pushGroup}) @binding(0) var<uniform> ${varName}: ${formatType(pointeeTid)};`
      );
    } else if (v.storageClass === STORAGE_CLASS.INPUT || v.storageClass === STORAGE_CLASS.OUTPUT) {
      const isInput = v.storageClass === STORAGE_CLASS.INPUT;
      const targetFields = isInput ? interfaceInputFields : interfaceOutputFields;
      const targetMap = isInput ? inputVarMap : outputVarMap;
      const isInterStage = (ep.execModel === 0 && !isInput) || (ep.execModel === 4 && isInput);
      const isIntWgslType = (ty) => /^(?:i32|u32|vec\d<(?:i32|u32)>)$/.test(ty);
      if (pointeeT.kind === "struct" && pointeeDeco.block) {
        const mNames = memberNames.get(pointeeTid);
        const memberFieldNames = [];
        pointeeT.members.forEach((mTid, idx) => {
          const mDeco = getMemberDeco(pointeeTid, idx);
          if (mDeco.builtIn !== undefined) {
            const bi = BUILTIN_TO_WGSL[mDeco.builtIn];
            if (!bi) return;
            const fName = sanitizeIdent(mNames?.get(idx), bi);
            targetFields.push(`  @builtin(${bi}) ${fName}: ${formatType(mTid)},`);
            memberFieldNames[idx] = fName;
          } else if (mDeco.location !== undefined) {
            const fName = sanitizeIdent(mNames?.get(idx), `loc_${mDeco.location}`);
            const fType = formatType(mTid);
            const interp =
              mDeco.flat || (isInterStage && isIntWgslType(fType))
                ? "@interpolate(flat) "
                : mDeco.noPerspective && !isIntWgslType(fType)
                  ? "@interpolate(linear) "
                  : "";
            targetFields.push(`  @location(${mDeco.location}) ${interp}${fName}: ${fType},`);
            memberFieldNames[idx] = fName;
          }
        });
        targetMap.set(v.id, { isStruct: true, memberFieldNames });
      } else {
        let attr = "";
        let u32BuiltIn = false;
        if (deco.builtIn !== undefined) {
          const bi = BUILTIN_TO_WGSL[deco.builtIn];
          if (!bi) throw new Error(`SpirvToWgsl: unsupported BuiltIn ${deco.builtIn}`);
          attr = `@builtin(${bi})`;
          if (deco.builtIn === 42 || deco.builtIn === 43 || deco.builtIn === 18) {
            u32BuiltIn = true;
          }
        } else {
          attr = `@location(${deco.location ?? 0})`;
        }
        const fName = sanitizeIdent(names.get(v.id), isInput ? `in_${v.id}` : `out_${v.id}`);
        const fieldType = isInput && u32BuiltIn ? "u32" : formatType(pointeeTid);
        const interp =
          deco.builtIn === undefined && (deco.flat || (isInterStage && isIntWgslType(fieldType)))
            ? " @interpolate(flat)"
            : deco.builtIn === undefined && deco.noPerspective && !isIntWgslType(fieldType)
              ? " @interpolate(linear)"
              : "";
        targetFields.push(`  ${attr}${interp} ${fName}: ${fieldType},`);
        targetMap.set(v.id, { isStruct: false, fieldName: fName, u32BuiltIn: isInput && u32BuiltIn });
      }
    }
  }

  if (interfaceInputFields.length > 0) {
    lines.push("struct StageIn {");
    lines.push(...interfaceInputFields);
    lines.push("};");
  }
  if (interfaceOutputFields.length > 0) {
    lines.push("struct StageOut {");
    lines.push(...interfaceOutputFields);
    lines.push("};");
  }

  const mainFn = functions.find((f) => f.id === ep.entryId) || functions[functions.length - 1];
  if (!mainFn) throw new Error("SpirvToWgsl: missing entry function body");

  const stageAttr =
    ep.execModel === 0 ? "@vertex"
      : ep.execModel === 4 ? "@fragment"
      : `@compute @workgroup_size(${(localSizes.get(ep.entryId) || [1, 1, 1]).join(", ")})`;
  const params = interfaceInputFields.length > 0 ? "in: StageIn" : "";
  const retSig = interfaceOutputFields.length > 0 ? " -> StageOut" : "";

  lines.push(`${stageAttr}`);
  lines.push(`fn main(${params})${retSig} {`);
  if (interfaceOutputFields.length > 0) {
    lines.push("  var out: StageOut;");
  }

  const usedLocalNames = new Set(["in", "out"]);
  for (const lv of mainFn.locals) {
    const ptrT = types.get(lv.ptrTypeId);
    let lName = sanitizeIdent(names.get(lv.id), `loc_${lv.id}`);
    if (usedLocalNames.has(lName)) {
      lName = `${lName}_${lv.id}`;
    }
    usedLocalNames.add(lName);
    lv.wgslName = lName;
    lines.push(`  var ${lName}: ${formatType(ptrT.pointee)};`);
  }

  const exprs = new Map();
  const sampledImageExprs = new Map();
  const ptrChains = new Map();
  for (const [cId, c] of constants) {
    const deco = getDeco(cId);
    if (c.isSpec && deco.specId !== undefined) {
      const sName = sanitizeIdent(names.get(cId), `spec_${deco.specId}_${cId}`);
      lines.unshift(`@id(${deco.specId}) override ${sName}: ${formatType(c.typeId)} = ${formatConst(cId)};`);
      exprs.set(cId, sName);
    } else {
      exprs.set(cId, formatConst(cId));
    }
  }
  for (const v of vars.values()) {
    if (v.wgslName) {
      ptrChains.set(v.id, {
        kind: "global",
        expr: v.wgslName,
        typeId: types.get(v.ptrTypeId).pointee,
        pairedSamplerName: v.pairedSamplerName,
      });
    }
  }
  for (const lv of mainFn.locals) {
    ptrChains.set(lv.id, { kind: "local", expr: lv.wgslName, typeId: types.get(lv.ptrTypeId).pointee });
  }

  const getVal = (id) => {
    const e = exprs.get(id);
    if (e === undefined) throw new Error(`SpirvToWgsl: missing SSA value %${id}`);
    return e;
  };

  const resolvePtrExpr = (ptrId) => {
    const ioIn = inputVarMap.get(ptrId);
    if (ioIn && !ioIn.isStruct) return `in.${ioIn.fieldName}`;
    const ioOut = outputVarMap.get(ptrId);
    if (ioOut && !ioOut.isStruct) return `out.${ioOut.fieldName}`;
    const chain = ptrChains.get(ptrId);
    if (chain) return chain.expr;
    throw new Error(`SpirvToWgsl: unknown pointer %${ptrId}`);
  };

  const swizzleChars = ["x", "y", "z", "w"];
  const exprTypes = new Map();
  let tempSeq = 0;
  const emitLet = (resId, resTypeId, rhs) => {
    const name = sanitizeIdent(names.get(resId), `t${tempSeq++}`);
    lines.push(`  let ${name}: ${formatType(resTypeId)} = ${rhs};`);
    exprs.set(resId, name);
    exprTypes.set(resId, resTypeId);
  };
  const getImageType = (id) => {
    let imgT = types.get(exprTypes.get(id));
    if (imgT?.kind === "sampled_image") imgT = types.get(imgT.imageType);
    return imgT;
  };
  const formatSampleCoordArgs = (imgT, coordExpr) => {
    if (!imgT?.arrayed) return coordExpr;
    if (imgT.dim === 3) return `(${coordExpr}).xyz, i32((${coordExpr}).w)`;
    if (imgT.dim === 0) return `(${coordExpr}).x, i32((${coordExpr}).y)`;
    return `(${coordExpr}).xy, i32((${coordExpr}).z)`;
  };
  const parseImageOperands = (w, maskIdx) => {
    let bias = null;
    let lod = null;
    let gradDx = null;
    let gradDy = null;
    let constOff = null;
    let sample = null;
    if (w.length > maskIdx) {
      const mask = w[maskIdx];
      let opIdx = maskIdx + 1;
      if (mask & 0x01) bias = getVal(w[opIdx++]);
      if (mask & 0x02) lod = getVal(w[opIdx++]);
      if (mask & 0x04) {
        gradDx = getVal(w[opIdx++]);
        gradDy = getVal(w[opIdx++]);
      }
      if (mask & 0x08) constOff = getVal(w[opIdx++]);
      if (mask & 0x10) opIdx++;
      if (mask & 0x20) opIdx++;
      if (mask & 0x40) sample = getVal(w[opIdx++]);
      if (mask & 0x80) opIdx++;
    }
    return { bias, lod, gradDx, gradDy, constOff, sample };
  };

  for (const inst of mainFn.insts) {
    const w = inst.words;
    switch (inst.op) {
      case OP.LABEL:
      case OP.NOP:
        break;
      case OP.ACCESS_CHAIN:
      case OP.IN_BOUNDS_ACCESS_CHAIN: {
        const resTypeId = w[0];
        const resId = w[1];
        const baseId = w[2];
        const ioIn = inputVarMap.get(baseId);
        const ioOut = outputVarMap.get(baseId);
        if ((ioIn || ioOut) && w.length >= 4) {
          const io = ioIn || ioOut;
          const prefix = ioIn ? "in" : "out";
          let expr;
          let startIdx;
          if (io.isStruct) {
            const idxConst = constants.get(w[3]);
            const memberIdx = idxConst ? (idxConst.rawWords[0] >>> 0) : 0;
            expr = `${prefix}.${io.memberFieldNames[memberIdx]}`;
            startIdx = 4;
          } else {
            expr = `${prefix}.${io.fieldName}`;
            startIdx = 3;
          }
          for (let i = startIdx; i < w.length; i++) {
            expr += `[${getVal(w[i])}]`;
          }
          ptrChains.set(resId, { kind: "io", expr, typeId: types.get(resTypeId).pointee });
          break;
        }
        const base = ptrChains.get(baseId);
        if (!base) throw new Error(`SpirvToWgsl: AccessChain on unknown base %${baseId}`);
        let curExpr = base.expr;
        let curTypeId = base.typeId;
        for (let i = 3; i < w.length; i++) {
          const curT = types.get(curTypeId);
          if (!curT) {
            throw new Error(`SpirvToWgsl: AccessChain on unknown type %${curTypeId}`);
          }
          if (curT.kind === "struct") {
            const idxConst = constants.get(w[i]);
            const mIdx = idxConst ? (idxConst.rawWords[0] >>> 0) : 0;
            const mName = sanitizeIdent(memberNames.get(curTypeId)?.get(mIdx), `m${mIdx}`);
            curExpr = `${curExpr}.${mName}`;
            curTypeId = curT.members[mIdx];
          } else if (curT.kind === "array" || curT.kind === "rarray" || curT.kind === "vec" || curT.kind === "mat") {
            curExpr = `${curExpr}[${getVal(w[i])}]`;
            curTypeId = curT.elem ?? curT.col;
          }
        }
        ptrChains.set(resId, { kind: base.kind, expr: curExpr, typeId: curTypeId });
        break;
      }
      case OP.LOAD: {
        const ptrChain = ptrChains.get(w[2]);
        const pt = ptrChain ? types.get(ptrChain.typeId) : null;
        if (pt && (pt.kind === "image" || pt.kind === "sampler" || pt.kind === "sampled_image")) {
          exprs.set(w[1], ptrChain.expr);
          exprTypes.set(w[1], w[0]);
          if (ptrChain.pairedSamplerName) {
            sampledImageExprs.set(w[1], { tex: ptrChain.expr, samp: ptrChain.pairedSamplerName });
          }
          break;
        }
        let loaded = resolvePtrExpr(w[2]);
        const ioIn = inputVarMap.get(w[2]);
        if (ioIn?.u32BuiltIn && formatType(w[0]) === "i32") {
          loaded = `i32(${loaded})`;
        }
        emitLet(w[1], w[0], loaded);
        break;
      }
      case OP.STORE:
        lines.push(`  ${resolvePtrExpr(w[0])} = ${getVal(w[1])};`);
        break;
      case OP.COPY_MEMORY:
        lines.push(`  ${resolvePtrExpr(w[0])} = ${resolvePtrExpr(w[1])};`);
        break;
      case OP.ARRAY_LENGTH: {
        const basePtr = ptrChains.get(w[2]);
        if (!basePtr) throw new Error(`SpirvToWgsl: ArrayLength on unknown pointer %${w[2]}`);
        const mIdx = w[3] >>> 0;
        const mName = sanitizeIdent(memberNames.get(basePtr.typeId)?.get(mIdx), `m${mIdx}`);
        const call = `arrayLength(&${basePtr.expr}.${mName})`;
        const resWgsl = formatType(w[0]);
        emitLet(w[1], w[0], resWgsl === "i32" ? `i32(${call})` : call);
        break;
      }
      case OP.COMPOSITE_CONSTRUCT: {
        let ctorArgs = "";
        for (let ai = 2; ai < w.length; ai++) {
          ctorArgs += (ai > 2 ? ", " : "") + getVal(w[ai]);
        }
        emitLet(w[1], w[0], `${formatType(w[0])}(${ctorArgs})`);
        break;
      }
      case OP.COMPOSITE_EXTRACT: {
        let base = getVal(w[2]);
        for (let i = 3; i < w.length; i++) {
          const idx = w[i];
          base = idx < 4 ? `${base}.${swizzleChars[idx]}` : `${base}[${idx}]`;
        }
        emitLet(w[1], w[0], base);
        break;
      }
      case OP.COMPOSITE_INSERT: {
        const tmpName = sanitizeIdent(names.get(w[1]), `t${tempSeq++}`);
        lines.push(`  var ${tmpName}: ${formatType(w[0])} = ${getVal(w[3])};`);
        let target = tmpName;
        let curTypeId = w[0];
        let curT = types.get(curTypeId);
        for (let i = 4; i < w.length; i++) {
          const idx = w[i];
          if (curT?.kind === "struct") {
            const mName = sanitizeIdent(memberNames.get(curTypeId)?.get(idx), `m${idx}`);
            target = `${target}.${mName}`;
            curTypeId = curT.members?.[idx];
            curT = curTypeId !== undefined ? types.get(curTypeId) : undefined;
          } else {
            target = idx < 4 && curT?.kind === "vec" ? `${target}.${swizzleChars[idx]}` : `${target}[${idx}]`;
            curTypeId = curT?.elem !== undefined ? curT.elem : curT?.col;
            curT = curTypeId !== undefined ? types.get(curTypeId) : undefined;
          }
        }
        lines.push(`  ${target} = ${getVal(w[2])};`);
        exprs.set(w[1], tmpName);
        exprTypes.set(w[1], w[0]);
        break;
      }
      case OP.COPY_OBJECT:
        emitLet(w[1], w[0], getVal(w[2]));
        break;
      case OP.VECTOR_EXTRACT_DYNAMIC:
        emitLet(w[1], w[0], `${getVal(w[2])}[${getVal(w[3])}]`);
        break;
      case OP.VECTOR_INSERT_DYNAMIC: {
        const tmpName = sanitizeIdent(names.get(w[1]), `t${tempSeq++}`);
        lines.push(`  var ${tmpName}: ${formatType(w[0])} = ${getVal(w[2])};`);
        lines.push(`  ${tmpName}[${getVal(w[4])}] = ${getVal(w[3])};`);
        exprs.set(w[1], tmpName);
        exprTypes.set(w[1], w[0]);
        break;
      }
      case OP.QUANTIZE_TO_F16: {
        const v = getVal(w[2]);
        const resT = types.get(w[0]);
        if (resT?.kind === "vec") {
          if (resT.count === 2) {
            emitLet(w[1], w[0], `unpack2x16float(pack2x16float(${v}))`);
          } else if (resT.count === 3) {
            emitLet(
              w[1],
              w[0],
              `vec3<f32>(unpack2x16float(pack2x16float(${v}.xy)), unpack2x16float(pack2x16float(vec2<f32>(${v}.z, 0.0))).x)`,
            );
          } else {
            emitLet(
              w[1],
              w[0],
              `vec4<f32>(unpack2x16float(pack2x16float(${v}.xy)), unpack2x16float(pack2x16float(${v}.zw)))`,
            );
          }
        } else {
          emitLet(w[1], w[0], `unpack2x16float(pack2x16float(vec2<f32>(${v}, 0.0))).x`);
        }
        break;
      }
      case OP.TRANSPOSE:
        emitLet(w[1], w[0], `transpose(${getVal(w[2])})`);
        break;
      case OP.SAMPLED_IMAGE:
        sampledImageExprs.set(w[1], { tex: getVal(w[2]), samp: getVal(w[3]) });
        exprs.set(w[1], getVal(w[2]));
        exprTypes.set(w[1], w[0]);
        break;
      case OP.IMAGE: {
        const si = sampledImageExprs.get(w[2]);
        exprs.set(w[1], si ? si.tex : getVal(w[2]));
        exprTypes.set(w[1], w[0]);
        break;
      }
      case OP.IMAGE_SAMPLE_IMPLICIT_LOD: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        const samp = si ? si.samp : `${tex}_sampler`;
        const coordArgs = formatSampleCoordArgs(getImageType(w[2]), getVal(w[3]));
        const { bias, constOff } = parseImageOperands(w, 4);
        const offArg = constOff ? `, ${constOff}` : "";
        if (bias !== null) {
          emitLet(w[1], w[0], `textureSampleBias(${tex}, ${samp}, ${coordArgs}, ${bias}${offArg})`);
        } else {
          emitLet(w[1], w[0], `textureSample(${tex}, ${samp}, ${coordArgs}${offArg})`);
        }
        break;
      }
      case OP.IMAGE_SAMPLE_EXPLICIT_LOD: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        const samp = si ? si.samp : `${tex}_sampler`;
        const coordArgs = formatSampleCoordArgs(getImageType(w[2]), getVal(w[3]));
        const { lod, gradDx, gradDy, constOff } = parseImageOperands(w, 4);
        const offArg = constOff ? `, ${constOff}` : "";
        if (gradDx !== null && gradDy !== null) {
          emitLet(w[1], w[0], `textureSampleGrad(${tex}, ${samp}, ${coordArgs}, ${gradDx}, ${gradDy}${offArg})`);
        } else {
          emitLet(w[1], w[0], `textureSampleLevel(${tex}, ${samp}, ${coordArgs}, ${lod ?? "0.0"}${offArg})`);
        }
        break;
      }
      case OP.IMAGE_SAMPLE_DREF_IMPLICIT_LOD: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        const samp = si ? si.samp : `${tex}_sampler`;
        const coordArgs = formatSampleCoordArgs(getImageType(w[2]), getVal(w[3]));
        const { constOff } = parseImageOperands(w, 5);
        const offArg = constOff ? `, ${constOff}` : "";
        emitLet(w[1], w[0], `textureSampleCompare(${tex}, ${samp}, ${coordArgs}, ${getVal(w[4])}${offArg})`);
        break;
      }
      case OP.IMAGE_SAMPLE_DREF_EXPLICIT_LOD: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        const samp = si ? si.samp : `${tex}_sampler`;
        const coordArgs = formatSampleCoordArgs(getImageType(w[2]), getVal(w[3]));
        const { constOff } = parseImageOperands(w, 5);
        const offArg = constOff ? `, ${constOff}` : "";
        emitLet(w[1], w[0], `textureSampleCompareLevel(${tex}, ${samp}, ${coordArgs}, ${getVal(w[4])}${offArg})`);
        break;
      }
      case OP.IMAGE_SAMPLE_PROJ_IMPLICIT_LOD:
      case OP.IMAGE_SAMPLE_PROJ_EXPLICIT_LOD: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        const samp = si ? si.samp : `${tex}_sampler`;
        const imgT = getImageType(w[2]);
        const cExpr = getVal(w[3]);
        const cTypeId = constants.get(w[3])?.typeId ?? exprTypes.get(w[3]);
        const cType = cTypeId !== undefined ? types.get(cTypeId) : null;
        let projCoord;
        if (imgT?.dim === 2) {
          projCoord = `(${cExpr}.xyz / ${cExpr}.w)`;
        } else if (imgT?.dim === 0 || cType?.count === 2) {
          projCoord = `(${cExpr}.x / ${cExpr}.y)`;
        } else {
          projCoord =
            cType?.count === 3
              ? `(${cExpr}.xy / ${cExpr}.z)`
              : `(${cExpr}.xy / ${cExpr}.w)`;
        }
        const { bias, lod, gradDx, gradDy, constOff } = parseImageOperands(w, 4);
        const offArg = constOff ? `, ${constOff}` : "";
        if (inst.op === OP.IMAGE_SAMPLE_PROJ_EXPLICIT_LOD) {
          if (gradDx !== null && gradDy !== null) {
            emitLet(w[1], w[0], `textureSampleGrad(${tex}, ${samp}, ${projCoord}, ${gradDx}, ${gradDy}${offArg})`);
          } else {
            emitLet(w[1], w[0], `textureSampleLevel(${tex}, ${samp}, ${projCoord}, ${lod ?? "0.0"}${offArg})`);
          }
        } else if (bias !== null) {
          emitLet(w[1], w[0], `textureSampleBias(${tex}, ${samp}, ${projCoord}, ${bias}${offArg})`);
        } else {
          emitLet(w[1], w[0], `textureSample(${tex}, ${samp}, ${projCoord}${offArg})`);
        }
        break;
      }
      case OP.IMAGE_FETCH: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        let imgT = types.get(exprTypes.get(w[2]));
        if (imgT?.kind === "sampled_image") imgT = types.get(imgT.imageType);
        const coord = getVal(w[3]);
        const { lod, sample } = parseImageOperands(w, 4);
        const lodOrSample = sample ?? lod ?? "0";
        if (imgT?.sampled === 2) {
          if (imgT.arrayed) {
            emitLet(w[1], w[0], `textureLoad(${tex}, (${coord}).xy, (${coord}).z)`);
          } else {
            emitLet(w[1], w[0], `textureLoad(${tex}, ${coord})`);
          }
        } else if (imgT?.arrayed) {
          emitLet(w[1], w[0], `textureLoad(${tex}, (${coord}).xy, (${coord}).z, ${lodOrSample})`);
        } else {
          emitLet(w[1], w[0], `textureLoad(${tex}, ${coord}, ${lodOrSample})`);
        }
        break;
      }
      case OP.IMAGE_WRITE:
        lines.push(`  textureStore(${getVal(w[0])}, ${getVal(w[1])}, ${getVal(w[2])});`);
        break;
      case OP.IMAGE_QUERY_SIZE_LOD: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        let imgT = types.get(exprTypes.get(w[2]));
        if (imgT?.kind === "sampled_image") imgT = types.get(imgT.imageType);
        const resT = types.get(w[0]);
        const resWgsl = formatType(w[0]);
        const call = `textureDimensions(${tex}, ${getVal(w[3])})`;
        if (resT?.kind === "vec" && resT.count === 3 && imgT?.dim !== 2) {
          const elemT = formatType(resT.elem);
          emitLet(w[1], w[0], `${resWgsl}(vec2<${elemT}>(${call}), ${elemT}(textureNumLayers(${tex})))`);
        } else {
          emitLet(w[1], w[0], resWgsl.includes("i32") ? `${resWgsl}(${call})` : call);
        }
        break;
      }
      case OP.IMAGE_QUERY_SIZE: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        let imgT = types.get(exprTypes.get(w[2]));
        if (imgT?.kind === "sampled_image") imgT = types.get(imgT.imageType);
        const resT = types.get(w[0]);
        const resWgsl = formatType(w[0]);
        const call = `textureDimensions(${tex})`;
        if (resT?.kind === "vec" && resT.count === 3 && imgT?.dim !== 2) {
          const elemT = formatType(resT.elem);
          emitLet(w[1], w[0], `${resWgsl}(vec2<${elemT}>(${call}), ${elemT}(textureNumLayers(${tex})))`);
        } else {
          emitLet(w[1], w[0], resWgsl.includes("i32") ? `${resWgsl}(${call})` : call);
        }
        break;
      }
      case OP.IMAGE_QUERY_LEVELS: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        const resWgsl = formatType(w[0]);
        const call = `textureNumLevels(${tex})`;
        emitLet(w[1], w[0], resWgsl === "i32" ? `i32(${call})` : call);
        break;
      }
      case OP.IMAGE_QUERY_SAMPLES: {
        const si = sampledImageExprs.get(w[2]);
        const tex = si ? si.tex : getVal(w[2]);
        const resWgsl = formatType(w[0]);
        const call = `textureNumSamples(${tex})`;
        emitLet(w[1], w[0], resWgsl === "i32" ? `i32(${call})` : call);
        break;
      }
      case OP.VECTOR_SHUFFLE: {
        const v1 = getVal(w[2]);
        const v2 = getVal(w[3]);
        const v1TypeId = constants.get(w[2])?.typeId ?? exprTypes.get(w[2]);
        const v1Type = v1TypeId !== undefined ? types.get(v1TypeId) : null;
        const n1 = v1Type?.kind === "vec" ? v1Type.count : 4;
        const outType = types.get(w[0]);
        const elemType = outType?.elem !== undefined ? types.get(outType.elem) : null;
        const undefLit =
          elemType?.kind === "int"
            ? (elemType.signed ? "0i" : "0u")
            : elemType?.kind === "bool"
              ? "false"
              : "0.0";
        const comps = [];
        for (let i = 4; i < w.length; i++) {
          const idx = w[i];
          if (idx === 0xffffffff) {
            comps.push(undefLit);
          } else if (idx < n1) {
            comps.push(`${v1}.${swizzleChars[idx]}`);
          } else {
            comps.push(`${v2}.${swizzleChars[idx - n1]}`);
          }
        }
        emitLet(w[1], w[0], `${formatType(w[0])}(${comps.join(", ")})`);
        break;
      }
      case OP.CONVERT_F_TO_U:
      case OP.CONVERT_F_TO_S:
      case OP.CONVERT_S_TO_F:
      case OP.CONVERT_U_TO_F:
        emitLet(w[1], w[0], `${formatType(w[0])}(${getVal(w[2])})`);
        break;
      case OP.BITCAST:
        emitLet(w[1], w[0], `bitcast<${formatType(w[0])}>(${getVal(w[2])})`);
        break;
      case OP.S_NEGATE:
      case OP.F_NEGATE:
        emitLet(w[1], w[0], `(-${getVal(w[2])})`);
        break;
      case OP.I_ADD:
      case OP.F_ADD:
        emitLet(w[1], w[0], `(${getVal(w[2])} + ${getVal(w[3])})`);
        break;
      case OP.I_SUB:
      case OP.F_SUB:
        emitLet(w[1], w[0], `(${getVal(w[2])} - ${getVal(w[3])})`);
        break;
      case OP.I_MUL:
      case OP.F_MUL:
      case OP.VECTOR_TIMES_SCALAR:
      case OP.MATRIX_TIMES_SCALAR:
      case OP.VECTOR_TIMES_MATRIX:
      case OP.MATRIX_TIMES_VECTOR:
      case OP.MATRIX_TIMES_MATRIX:
        emitLet(w[1], w[0], `(${getVal(w[2])} * ${getVal(w[3])})`);
        break;
      case OP.OUTER_PRODUCT: {
        const matT = types.get(w[0]);
        const v1 = getVal(w[2]);
        const v2 = getVal(w[3]);
        const cols = [];
        for (let c = 0; c < (matT?.cols || 4); c++) {
          cols.push(`(${v1} * ${v2}.${swizzleChars[c]})`);
        }
        emitLet(w[1], w[0], `${formatType(w[0])}(${cols.join(", ")})`);
        break;
      }
      case OP.U_DIV:
      case OP.S_DIV:
      case OP.F_DIV:
        emitLet(w[1], w[0], `(${getVal(w[2])} / ${getVal(w[3])})`);
        break;
      case OP.U_MOD:
      case OP.S_REM:
      case OP.S_MOD:
      case OP.F_REM:
      case OP.F_MOD:
        emitLet(w[1], w[0], `(${getVal(w[2])} % ${getVal(w[3])})`);
        break;
      case OP.DOT:
        emitLet(w[1], w[0], `dot(${getVal(w[2])}, ${getVal(w[3])})`);
        break;
      case OP.ANY:
        emitLet(w[1], w[0], `any(${getVal(w[2])})`);
        break;
      case OP.ALL:
        emitLet(w[1], w[0], `all(${getVal(w[2])})`);
        break;
      case OP.IS_NAN:
      case OP.IS_INF: {
        const resT = types.get(w[0]);
        const uTy = resT?.kind === "vec" ? `vec${resT.count}<u32>` : "u32";
        const cmpOp = inst.op === OP.IS_NAN ? ">" : "==";
        emitLet(
          w[1],
          w[0],
          `((bitcast<${uTy}>(${getVal(w[2])}) & ${uTy}(0x7fffffffu)) ${cmpOp} ${uTy}(0x7f800000u))`,
        );
        break;
      }
      case OP.LOGICAL_EQUAL:
        emitLet(w[1], w[0], `(${getVal(w[2])} == ${getVal(w[3])})`);
        break;
      case OP.LOGICAL_NOT_EQUAL:
        emitLet(w[1], w[0], `(${getVal(w[2])} != ${getVal(w[3])})`);
        break;
      case OP.LOGICAL_OR:
        emitLet(w[1], w[0], `(${getVal(w[2])} || ${getVal(w[3])})`);
        break;
      case OP.LOGICAL_AND:
        emitLet(w[1], w[0], `(${getVal(w[2])} && ${getVal(w[3])})`);
        break;
      case OP.LOGICAL_NOT:
        emitLet(w[1], w[0], `(!${getVal(w[2])})`);
        break;
      case OP.SHIFT_LEFT_LOGICAL:
      case OP.SHIFT_RIGHT_LOGICAL:
      case OP.SHIFT_RIGHT_ARITHMETIC: {
        const resT = types.get(w[0]);
        const sExpr = getVal(w[3]);
        const sT = types.get(constants.get(w[3])?.typeId ?? exprTypes.get(w[3]));
        let rhs;
        if (resT?.kind === "vec") {
          rhs = sT?.kind === "vec" && !sT.signed ? sExpr : `vec${resT.count}<u32>(${sExpr})`;
        } else {
          rhs = sT?.kind === "int" && !sT.signed ? sExpr : `u32(${sExpr})`;
        }
        const shiftOp = inst.op === OP.SHIFT_LEFT_LOGICAL ? "<<" : ">>";
        emitLet(w[1], w[0], `(${getVal(w[2])} ${shiftOp} ${rhs})`);
        break;
      }
      case OP.BITWISE_OR:
      case OP.BITWISE_XOR:
      case OP.BITWISE_AND: {
        const resT = types.get(w[0]);
        let lhs = getVal(w[2]);
        let rhs = getVal(w[3]);
        if (resT?.kind === "vec") {
          const resWgsl = formatType(w[0]);
          const lT = types.get(constants.get(w[2])?.typeId ?? exprTypes.get(w[2]));
          const rT = types.get(constants.get(w[3])?.typeId ?? exprTypes.get(w[3]));
          if (lT && lT.kind !== "vec") lhs = `${resWgsl}(${lhs})`;
          if (rT && rT.kind !== "vec") rhs = `${resWgsl}(${rhs})`;
        }
        const bitOp = inst.op === OP.BITWISE_OR ? "|" : inst.op === OP.BITWISE_XOR ? "^" : "&";
        emitLet(w[1], w[0], `(${lhs} ${bitOp} ${rhs})`);
        break;
      }
      case OP.NOT:
        emitLet(w[1], w[0], `(~${getVal(w[2])})`);
        break;
      case OP.BIT_FIELD_INSERT:
        emitLet(
          w[1],
          w[0],
          `insertBits(${getVal(w[2])}, ${getVal(w[3])}, u32(${getVal(w[4])}), u32(${getVal(w[5])}))`,
        );
        break;
      case OP.BIT_FIELD_S_EXTRACT:
      case OP.BIT_FIELD_U_EXTRACT:
        emitLet(
          w[1],
          w[0],
          `extractBits(${getVal(w[2])}, u32(${getVal(w[3])}), u32(${getVal(w[4])}))`,
        );
        break;
      case OP.BIT_REVERSE:
        emitLet(w[1], w[0], `reverseBits(${getVal(w[2])})`);
        break;
      case OP.BIT_COUNT: {
        const resWgsl = formatType(w[0]);
        emitLet(w[1], w[0], `${resWgsl}(countOneBits(${getVal(w[2])}))`);
        break;
      }
      case OP.DPDX:
        emitLet(w[1], w[0], `dpdx(${getVal(w[2])})`);
        break;
      case OP.DPDY:
        emitLet(w[1], w[0], `dpdy(${getVal(w[2])})`);
        break;
      case OP.FWIDTH:
        emitLet(w[1], w[0], `fwidth(${getVal(w[2])})`);
        break;
      case OP.DPDX_FINE:
        emitLet(w[1], w[0], `dpdxFine(${getVal(w[2])})`);
        break;
      case OP.DPDY_FINE:
        emitLet(w[1], w[0], `dpdyFine(${getVal(w[2])})`);
        break;
      case OP.FWIDTH_FINE:
        emitLet(w[1], w[0], `fwidthFine(${getVal(w[2])})`);
        break;
      case OP.DPDX_COARSE:
        emitLet(w[1], w[0], `dpdxCoarse(${getVal(w[2])})`);
        break;
      case OP.DPDY_COARSE:
        emitLet(w[1], w[0], `dpdyCoarse(${getVal(w[2])})`);
        break;
      case OP.FWIDTH_COARSE:
        emitLet(w[1], w[0], `fwidthCoarse(${getVal(w[2])})`);
        break;
      case OP.CONTROL_BARRIER:
        lines.push("  workgroupBarrier();");
        break;
      case OP.ATOMIC_LOAD:
        emitLet(w[1], w[0], `atomicLoad(&${resolvePtrExpr(w[2])})`);
        break;
      case OP.ATOMIC_STORE:
        lines.push(`  atomicStore(&${resolvePtrExpr(w[0])}, ${getVal(w[3])});`);
        break;
      case OP.ATOMIC_EXCHANGE:
        emitLet(w[1], w[0], `atomicExchange(&${resolvePtrExpr(w[2])}, ${getVal(w[5])})`);
        break;
      case OP.ATOMIC_COMPARE_EXCHANGE:
        emitLet(
          w[1],
          w[0],
          `atomicCompareExchangeWeak(&${resolvePtrExpr(w[2])}, ${getVal(w[6])}, ${getVal(w[5])}).old_value`,
        );
        break;
      case OP.ATOMIC_I_INCREMENT:
        emitLet(w[1], w[0], `atomicAdd(&${resolvePtrExpr(w[2])}, ${formatType(w[0])}(1))`);
        break;
      case OP.ATOMIC_I_DECREMENT:
        emitLet(w[1], w[0], `atomicSub(&${resolvePtrExpr(w[2])}, ${formatType(w[0])}(1))`);
        break;
      case OP.ATOMIC_I_ADD:
        emitLet(w[1], w[0], `atomicAdd(&${resolvePtrExpr(w[2])}, ${getVal(w[5])})`);
        break;
      case OP.ATOMIC_I_SUB:
        emitLet(w[1], w[0], `atomicSub(&${resolvePtrExpr(w[2])}, ${getVal(w[5])})`);
        break;
      case OP.ATOMIC_S_MIN:
      case OP.ATOMIC_U_MIN:
        emitLet(w[1], w[0], `atomicMin(&${resolvePtrExpr(w[2])}, ${getVal(w[5])})`);
        break;
      case OP.ATOMIC_S_MAX:
      case OP.ATOMIC_U_MAX:
        emitLet(w[1], w[0], `atomicMax(&${resolvePtrExpr(w[2])}, ${getVal(w[5])})`);
        break;
      case OP.ATOMIC_AND:
        emitLet(w[1], w[0], `atomicAnd(&${resolvePtrExpr(w[2])}, ${getVal(w[5])})`);
        break;
      case OP.ATOMIC_OR:
        emitLet(w[1], w[0], `atomicOr(&${resolvePtrExpr(w[2])}, ${getVal(w[5])})`);
        break;
      case OP.ATOMIC_XOR:
        emitLet(w[1], w[0], `atomicXor(&${resolvePtrExpr(w[2])}, ${getVal(w[5])})`);
        break;
      case OP.I_EQUAL:
      case OP.F_ORD_EQUAL:
      case OP.F_UNORD_EQUAL:
      case OP.I_NOT_EQUAL:
      case OP.F_ORD_NOT_EQUAL:
      case OP.F_UNORD_NOT_EQUAL:
      case OP.U_GREATER_THAN:
      case OP.S_GREATER_THAN:
      case OP.F_ORD_GREATER_THAN:
      case OP.F_UNORD_GREATER_THAN:
      case OP.U_GREATER_THAN_EQUAL:
      case OP.S_GREATER_THAN_EQUAL:
      case OP.F_ORD_GREATER_THAN_EQUAL:
      case OP.F_UNORD_GREATER_THAN_EQUAL:
      case OP.U_LESS_THAN:
      case OP.S_LESS_THAN:
      case OP.F_ORD_LESS_THAN:
      case OP.F_UNORD_LESS_THAN:
      case OP.U_LESS_THAN_EQUAL:
      case OP.S_LESS_THAN_EQUAL:
      case OP.F_ORD_LESS_THAN_EQUAL:
      case OP.F_UNORD_LESS_THAN_EQUAL: {
        const resT = types.get(w[0]);
        let lhs = getVal(w[2]);
        let rhs = getVal(w[3]);
        if (resT?.kind === "vec") {
          const lTid = constants.get(w[2])?.typeId ?? exprTypes.get(w[2]);
          const rTid = constants.get(w[3])?.typeId ?? exprTypes.get(w[3]);
          const lT = lTid !== undefined ? types.get(lTid) : null;
          const rT = rTid !== undefined ? types.get(rTid) : null;
          if (lT && lT.kind !== "vec" && rT?.kind === "vec") lhs = `${formatType(rTid)}(${lhs})`;
          if (rT && rT.kind !== "vec" && lT?.kind === "vec") rhs = `${formatType(lTid)}(${rhs})`;
        }
        let cmpOp = "==";
        if (inst.op === OP.I_NOT_EQUAL || inst.op === OP.F_ORD_NOT_EQUAL || inst.op === OP.F_UNORD_NOT_EQUAL) cmpOp = "!=";
        else if (inst.op >= OP.U_GREATER_THAN && inst.op <= OP.F_UNORD_GREATER_THAN && inst.op !== OP.U_GREATER_THAN_EQUAL && inst.op !== OP.S_GREATER_THAN_EQUAL) {
          if (inst.op === OP.U_GREATER_THAN || inst.op === OP.S_GREATER_THAN || inst.op === OP.F_ORD_GREATER_THAN || inst.op === OP.F_UNORD_GREATER_THAN) cmpOp = ">";
        }
        if (inst.op === OP.U_GREATER_THAN_EQUAL || inst.op === OP.S_GREATER_THAN_EQUAL || inst.op === OP.F_ORD_GREATER_THAN_EQUAL || inst.op === OP.F_UNORD_GREATER_THAN_EQUAL) cmpOp = ">=";
        else if (inst.op === OP.U_LESS_THAN || inst.op === OP.S_LESS_THAN || inst.op === OP.F_ORD_LESS_THAN || inst.op === OP.F_UNORD_LESS_THAN) cmpOp = "<";
        else if (inst.op === OP.U_LESS_THAN_EQUAL || inst.op === OP.S_LESS_THAN_EQUAL || inst.op === OP.F_ORD_LESS_THAN_EQUAL || inst.op === OP.F_UNORD_LESS_THAN_EQUAL) cmpOp = "<=";
        emitLet(w[1], w[0], `(${lhs} ${cmpOp} ${rhs})`);
        break;
      }
      case OP.SELECT:
        emitLet(w[1], w[0], `select(${getVal(w[4])}, ${getVal(w[3])}, ${getVal(w[2])})`);
        break;
      case OP.EXT_INST: {
        const extOp = w[3];
        const info = GLSL_STD_450[extOp];
        if (!info) throw new Error(`SpirvToWgsl: unsupported GLSL.std.450 op ${extOp}`);
        if (info.args === 1) {
          emitLet(w[1], w[0], `${info.fn}(${getVal(w[4])})`);
        } else if (info.args === 2) {
          emitLet(w[1], w[0], `${info.fn}(${getVal(w[4])}, ${getVal(w[5])})`);
        } else if (info.args === 3) {
          emitLet(w[1], w[0], `${info.fn}(${getVal(w[4])}, ${getVal(w[5])}, ${getVal(w[6])})`);
        } else {
          const args = [];
          for (let i = 0; i < info.args; i++) args.push(getVal(w[4 + i]));
          emitLet(w[1], w[0], `${info.fn}(${args.join(", ")})`);
        }
        break;
      }
      case OP.KILL:
      case OP.DEMOTE_TO_HELPER_INVOCATION:
        lines.push("  discard;");
        break;
      case OP.RETURN:
        if (interfaceOutputFields.length > 0) lines.push("  return out;");
        else lines.push("  return;");
        break;
      case OP.RETURN_VALUE:
        lines.push(`  return ${getVal(w[0])};`);
        break;
      default:
        throw new Error(`SpirvToWgsl: unsupported SPIR-V opcode ${inst.op}`);
    }
  }

  lines.push("}");
  const wgsl = lines.join("\n") + "\n";
  const newEntry = {
    wgsl,
    words,
  };
  if (wgslLruCache.has(cacheKey)) wgslLruCache.delete(cacheKey);
  wgslLruCache.set(cacheKey, newEntry);
  mruTailKey = cacheKey;
  lastCacheKey = cacheKey;
  lastCacheEntry = newEntry;
  if (wgslLruCache.size > MAX_WGSL_LRU_ENTRIES) {
    const oldestKey = wgslLruCache.keys().next().value;
    wgslLruCache.delete(oldestKey);
    if (oldestKey === lastCacheKey) {
      lastCacheKey = -1;
      lastCacheEntry = null;
    }
  }
  return wgsl;
}

const EMPTY_WGSL_BINDINGS = Object.freeze([]);
const parsedBindingsCache = new Map();
let parsedBindingsMruKey = "";
let parsedBindingsMruVal = EMPTY_WGSL_BINDINGS;
const WGSL_RESOURCE_BINDING_RE =
  /(?:(\/\*\s*wasm_push_const\s*\*\/)\s*)?(?:@group\s*\(\s*(\d+)\s*\)\s*@binding\s*\(\s*(\d+)\s*\)|@binding\s*\(\s*(\d+)\s*\)\s*@group\s*\(\s*(\d+)\s*\))\s*var(?:\s*<\s*([^>]+?)\s*>)?\s+([A-Za-z_]\w*)\s*:\s*([^;=]+)\s*;/g;

/**
 * Parses WGSL resource declarations in either `@group(G) @binding(B)` or
 * `@binding(B) @group(G)` order, including multi-line declarations and
 * `var<storage, read_write>` / `wasm_push_const` tagged declarations.
 */
export function parseWgslResourceBindings(wgsl) {
  if (typeof wgsl !== "string" || wgsl.length === 0) return EMPTY_WGSL_BINDINGS;
  if (wgsl === parsedBindingsMruKey) return parsedBindingsMruVal;
  const cached = parsedBindingsCache.get(wgsl);
  if (cached) {
    if (parsedBindingsCache.size > 1 && parsedBindingsMruKey !== wgsl) {
      parsedBindingsCache.delete(wgsl);
      parsedBindingsCache.set(wgsl, cached);
    }
    parsedBindingsMruKey = wgsl;
    parsedBindingsMruVal = cached;
    return cached;
  }
  const results = [];
  WGSL_RESOURCE_BINDING_RE.lastIndex = 0;
  let m;
  while ((m = WGSL_RESOURCE_BINDING_RE.exec(wgsl)) !== null) {
    const isPushConstant = Boolean(m[1]);
    const group = Number(m[2] !== undefined ? m[2] : m[5]);
    const binding = Number(m[3] !== undefined ? m[3] : m[4]);
    const addrSpace = m[6] ? m[6].replace(/\s+/g, " ").trim() : null;
    const name = m[7];
    const type = m[8].replace(/\s+/g, " ").trim();
    results.push(Object.freeze({ group, binding, addrSpace, name, type, isPushConstant }));
  }
  const frozen = results.length === 0 ? EMPTY_WGSL_BINDINGS : Object.freeze(results);
  if (parsedBindingsCache.size >= MAX_WGSL_LRU_ENTRIES) {
    const oldest = parsedBindingsCache.keys().next().value;
    parsedBindingsCache.delete(oldest);
    if (oldest === parsedBindingsMruKey) {
      parsedBindingsMruKey = "";
      parsedBindingsMruVal = EMPTY_WGSL_BINDINGS;
    }
  }
  parsedBindingsCache.set(wgsl, frozen);
  parsedBindingsMruKey = wgsl;
  parsedBindingsMruVal = frozen;
  return frozen;
}
