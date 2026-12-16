// SPDX-License-Identifier: MIT

const SPIRV_MAGIC = 0x07230203;
const OP_NAME = 5;
const OP_EXTENSION = 10;
const OP_ENTRY_POINT = 15;
const OP_CAPABILITY = 17;
const OP_TYPE_BOOL = 20;
const OP_TYPE_IMAGE = 25;
const OP_TYPE_SAMPLER = 26;
const OP_TYPE_SAMPLED_IMAGE = 27;
const OP_TYPE_POINTER = 32;
const OP_CONSTANT_FALSE = 42;
const OP_FUNCTION = 54;
const OP_FUNCTION_END = 56;
const OP_VARIABLE = 59;
const OP_LOAD = 61;
const OP_ACCESS_CHAIN = 65;
const OP_IN_BOUNDS_ACCESS_CHAIN = 66;
const OP_DECORATE = 71;
const OP_MEMBER_DECORATE = 72;
const OP_COPY_OBJECT = 83;
const OP_SAMPLED_IMAGE = 86;
const OP_LABEL = 248;
const OP_KILL = 252;
const CAP_DRAW_PARAMETERS = 4427;
const CAP_SHADER_NON_UNIFORM = 5301;
const CAP_DEMOTE_TO_HELPER_INVOCATION = 5379;
const OP_DEMOTE_TO_HELPER_INVOCATION = 5380;
const OP_IS_HELPER_INVOCATION_EXT = 5381;
const DEC_BUILTIN = 11;
const UNSUPPORTED_WGSL_BUILTINS = new Set([1, 3, 4, 9, 10, 16, 23, 4424, 4425, 4426]); // PointSize, ClipDistance, CullDistance, Layer, ViewportIndex, PointCoord, HelperInvocation, BaseVertex, BaseInstance, DrawIndex
const SC_INPUT = 1;
const SC_OUTPUT = 3;
const SC_PRIVATE = 6;
const STORAGE_UNIFORM_CONSTANT = 0;
const DEC_INDEX = 32;
const DEC_BINDING = 33;
const DEC_DESCRIPTOR_SET = 34;
const DEC_INVARIANT = 18;
const DEC_NON_UNIFORM = 5300;

function encodeWord(opcode, wordCount) {
  return ((wordCount & 0xffff) << 16) | (opcode & 0xffff);
}

/**
 * Split UniformConstant OpTypeSampledImage variables into separate OpTypeImage
 * (Binding B) and OpTypeSampler (Binding B + 16) variables, rewriting OpLoad
 * into OpLoad(image) + OpLoad(sampler) + OpSampledImage so naga spv-in can
 * translate Vulkan combined-image-sampler shaders to WGSL.
 *
 * @param {Uint8Array | ArrayBufferView | ArrayBuffer} spvBytes
 * @returns {Uint8Array}
 */
export function splitCombinedImageSamplers(spvBytes) {
  let spv;
  if (spvBytes instanceof Uint8Array) {
    spv = spvBytes;
  } else if (ArrayBuffer.isView(spvBytes)) {
    spv = new Uint8Array(spvBytes.buffer, spvBytes.byteOffset, spvBytes.byteLength);
  } else if (spvBytes instanceof ArrayBuffer) {
    spv = new Uint8Array(spvBytes);
  } else {
    throw new TypeError("splitCombinedImageSamplers: expected Uint8Array or ArrayBuffer");
  }

  if (spv.byteLength < 20 || (spv.byteLength & 3) !== 0) {
    return spv;
  }
  const wordCountTotal = spv.byteLength >>> 2;
  let words;
  if ((spv.byteOffset & 3) === 0) {
    words = new Uint32Array(spv.buffer, spv.byteOffset, wordCountTotal);
    if (words[0] !== SPIRV_MAGIC) {
      return spv;
    }
  } else {
    if ((readU32LE(spv, 0) >>> 0) !== SPIRV_MAGIC) {
      return spv;
    }
    words = new Uint32Array(wordCountTotal);
    for (let i = 0, off = 0; i < wordCountTotal; i++, off += 4) {
      words[i] = readU32LE(spv, off) >>> 0;
    }
  }

  let hasSampledImage = false;
  for (let scan = 5; scan < wordCountTotal; ) {
    const wc = words[scan] >>> 16;
    if (wc === 0 || scan + wc > wordCountTotal) {
      return spv;
    }
    if ((words[scan] & 0xffff) === OP_TYPE_SAMPLED_IMAGE) {
      hasSampledImage = true;
      break;
    }
    scan += wc;
  }
  if (!hasSampledImage) {
    return spv;
  }

  let samplerTypeId = 0;
  let samplerPtrTypeId = 0;
  const sampledImageTypes = new Map(); // sampledImageTypeId -> imageTypeId
  const ptrTypes = new Map(); // ptrTypeId -> { storageClass, pointeeTypeId }
  const uniformConstPtrByPointee = new Map(); // pointeeTypeId -> ptrTypeId
  const combinedVars = new Map(); // varId -> { imageTypeId, binding, descriptorSet, ... }
  const varDecorations = new Map(); // varId -> { binding, descriptorSet }

  let idx = 5;
  while (idx < wordCountTotal) {
    const wc = words[idx] >>> 16;
    const op = words[idx] & 0xffff;
    if (wc === 0 || idx + wc > wordCountTotal) {
      return spv;
    }
    if (op === OP_TYPE_SAMPLER && wc >= 2) {
      samplerTypeId = words[idx + 1];
    } else if (op === OP_TYPE_SAMPLED_IMAGE && wc >= 3) {
      sampledImageTypes.set(words[idx + 1], words[idx + 2]);
    } else if (op === OP_TYPE_POINTER && wc >= 4) {
      const id = words[idx + 1];
      const sc = words[idx + 2];
      const pointee = words[idx + 3];
      ptrTypes.set(id, { storageClass: sc, pointeeTypeId: pointee });
      if (sc === STORAGE_UNIFORM_CONSTANT && !uniformConstPtrByPointee.has(pointee)) {
        uniformConstPtrByPointee.set(pointee, id);
      }
    } else if (op === OP_DECORATE && wc >= 4) {
      const target = words[idx + 1];
      const dec = words[idx + 2];
      if (dec === DEC_BINDING || dec === DEC_DESCRIPTOR_SET) {
        let info = varDecorations.get(target);
        if (!info) {
          info = { binding: 0, descriptorSet: 0 };
          varDecorations.set(target, info);
        }
        if (dec === DEC_BINDING) info.binding = words[idx + 3];
        else info.descriptorSet = words[idx + 3];
      }
    } else if (op === OP_VARIABLE && wc >= 4) {
      const ptrTypeId = words[idx + 1];
      const varId = words[idx + 2];
      const sc = words[idx + 3];
      if (sc === STORAGE_UNIFORM_CONSTANT) {
        const ptrInfo = ptrTypes.get(ptrTypeId);
        const imageTypeId = ptrInfo ? sampledImageTypes.get(ptrInfo.pointeeTypeId) : undefined;
        if (imageTypeId !== undefined) {
          const dec = varDecorations.get(varId) ?? { binding: 0, descriptorSet: 0 };
          combinedVars.set(varId, {
            imageTypeId,
            binding: dec.binding,
            descriptorSet: dec.descriptorSet,
            imgPtrTypeId: 0,
            imgVarId: 0,
            smpVarId: 0,
          });
        }
      }
    } else if (op === OP_FUNCTION) {
      break;
    }
    idx += wc;
  }

  if (combinedVars.size === 0) {
    return spv;
  }

  let nextId = words[3];
  const needEmitSamplerType = samplerTypeId === 0;
  if (needEmitSamplerType) {
    samplerTypeId = nextId++;
  } else {
    samplerPtrTypeId = uniformConstPtrByPointee.get(samplerTypeId) ?? 0;
  }
  const needEmitSamplerPtrType = samplerPtrTypeId === 0;
  if (needEmitSamplerPtrType) {
    samplerPtrTypeId = nextId++;
  }

  const newImgPtrTypes = new Map(); // imageTypeId -> ptrTypeId
  for (const info of combinedVars.values()) {
    let imgPtr = uniformConstPtrByPointee.get(info.imageTypeId) ?? newImgPtrTypes.get(info.imageTypeId);
    if (!imgPtr) {
      imgPtr = nextId++;
      newImgPtrTypes.set(info.imageTypeId, imgPtr);
    }
    info.imgPtrTypeId = imgPtr;
    info.imgVarId = nextId++;
    info.smpVarId = nextId++;
  }

  const out = [words[0], words[1], words[2], 0, words[4]];
  let emittedSamplerType = !needEmitSamplerType;
  let emittedSamplerPtrType = !needEmitSamplerPtrType;
  const emittedImgPtrTypes = new Set();

  const emitSamplerTypeIfNeeded = () => {
    if (emittedSamplerType) return;
    emittedSamplerType = true;
    out.push(encodeWord(OP_TYPE_SAMPLER, 2), samplerTypeId);
  };

  const emitSamplerPtrTypeIfNeeded = () => {
    emitSamplerTypeIfNeeded();
    if (emittedSamplerPtrType) return;
    emittedSamplerPtrType = true;
    out.push(
      encodeWord(OP_TYPE_POINTER, 4),
      samplerPtrTypeId,
      STORAGE_UNIFORM_CONSTANT,
      samplerTypeId,
    );
  };

  idx = 5;
  while (idx < wordCountTotal) {
    const wc = words[idx] >>> 16;
    const op = words[idx] & 0xffff;

    if (op === OP_ENTRY_POINT && wc >= 4) {
      let nameEnd = idx + 3;
      while (nameEnd < idx + wc) {
        const w = words[nameEnd];
        nameEnd++;
        if (
          (w & 0xff) === 0 ||
          ((w >>> 8) & 0xff) === 0 ||
          ((w >>> 16) & 0xff) === 0 ||
          ((w >>> 24) & 0xff) === 0
        ) {
          break;
        }
      }
      const newWords = [];
      for (let k = idx + 1; k < nameEnd; k++) {
        newWords.push(words[k]);
      }
      for (let k = nameEnd; k < idx + wc; k++) {
        const ifaceId = words[k];
        const info = combinedVars.get(ifaceId);
        if (info) {
          newWords.push(info.imgVarId, info.smpVarId);
        } else {
          newWords.push(ifaceId);
        }
      }
      out.push(encodeWord(OP_ENTRY_POINT, newWords.length + 1));
      for (let k = 0; k < newWords.length; k++) {
        out.push(newWords[k]);
      }
      idx += wc;
      continue;
    }

    if (op === OP_NAME && wc >= 2 && combinedVars.has(words[idx + 1])) {
      const info = combinedVars.get(words[idx + 1]);
      out.push(words[idx], info.imgVarId);
      for (let k = 2; k < wc; k++) out.push(words[idx + k]);
      idx += wc;
      continue;
    }

    if (op === OP_DECORATE && wc >= 3 && combinedVars.has(words[idx + 1])) {
      const info = combinedVars.get(words[idx + 1]);
      const dec = words[idx + 2];
      if (dec === DEC_BINDING && wc >= 4) {
        out.push(encodeWord(OP_DECORATE, 4), info.imgVarId, DEC_BINDING, info.binding);
        out.push(encodeWord(OP_DECORATE, 4), info.smpVarId, DEC_BINDING, info.binding + 16);
      } else if (dec === DEC_DESCRIPTOR_SET && wc >= 4) {
        out.push(encodeWord(OP_DECORATE, 4), info.imgVarId, DEC_DESCRIPTOR_SET, info.descriptorSet);
        out.push(encodeWord(OP_DECORATE, 4), info.smpVarId, DEC_DESCRIPTOR_SET, info.descriptorSet);
      } else {
        out.push(words[idx], info.imgVarId);
        for (let k = 2; k < wc; k++) out.push(words[idx + k]);
      }
      idx += wc;
      continue;
    }

    if (op === OP_TYPE_SAMPLED_IMAGE) {
      emitSamplerTypeIfNeeded();
    } else if (op === OP_FUNCTION) {
      emitSamplerPtrTypeIfNeeded();
    }

    if (op === OP_VARIABLE && wc >= 4 && combinedVars.has(words[idx + 2])) {
      emitSamplerPtrTypeIfNeeded();
      const info = combinedVars.get(words[idx + 2]);
      if (newImgPtrTypes.has(info.imageTypeId) && !emittedImgPtrTypes.has(info.imageTypeId)) {
        emittedImgPtrTypes.add(info.imageTypeId);
        out.push(
          encodeWord(OP_TYPE_POINTER, 4),
          info.imgPtrTypeId,
          STORAGE_UNIFORM_CONSTANT,
          info.imageTypeId,
        );
      }
      out.push(encodeWord(OP_VARIABLE, 4), info.imgPtrTypeId, info.imgVarId, STORAGE_UNIFORM_CONSTANT);
      out.push(encodeWord(OP_VARIABLE, 4), samplerPtrTypeId, info.smpVarId, STORAGE_UNIFORM_CONSTANT);
      idx += wc;
      continue;
    }

    if (op === OP_LOAD && wc >= 4 && combinedVars.has(words[idx + 3])) {
      const resType = words[idx + 1];
      const resId = words[idx + 2];
      const info = combinedVars.get(words[idx + 3]);
      const loadedImgId = nextId++;
      const loadedSmpId = nextId++;
      out.push(encodeWord(OP_LOAD, 4), info.imageTypeId, loadedImgId, info.imgVarId);
      out.push(encodeWord(OP_LOAD, 4), samplerTypeId, loadedSmpId, info.smpVarId);
      out.push(encodeWord(OP_SAMPLED_IMAGE, 5), resType, resId, loadedImgId, loadedSmpId);
      idx += wc;
      continue;
    }

    for (let k = 0; k < wc; k++) {
      out.push(words[idx + k]);
    }
    idx += wc;
  }

  out[3] = nextId;
  const resultU32 = new Uint32Array(out.length);
  for (let i = 0; i < out.length; i++) {
    resultU32[i] = out[i];
  }
  return new Uint8Array(resultU32.buffer);
}

function decodeSpirvLiteralString(words, startIdx, endIdx) {
  let s = "";
  for (let i = startIdx; i < endIdx; i++) {
    const w = words[i];
    for (let b = 0; b < 4; b++) {
      const ch = (w >>> (b * 8)) & 0xff;
      if (ch === 0) return s;
      s += String.fromCharCode(ch);
    }
  }
  return s;
}

/**
 * Rewrite SPIR-V features unsupported by Naga/WebGPU into WebGPU-compatible equivalents:
 * - OpCapability DemoteToHelperInvocation / SPV_EXT_demote_to_helper_invocation + OpDemoteToHelperInvocation -> OpKill
 * - Standalone BuiltIn PointSize Output variable -> Private variable (removes BuiltIn PointSize + OpEntryPoint entry)
 */
export function sanitizeSpirvForWebGpu(spvBytes) {
  let spv;
  if (spvBytes instanceof Uint8Array) {
    spv = spvBytes;
  } else if (ArrayBuffer.isView(spvBytes)) {
    spv = new Uint8Array(spvBytes.buffer, spvBytes.byteOffset, spvBytes.byteLength);
  } else if (spvBytes instanceof ArrayBuffer) {
    spv = new Uint8Array(spvBytes);
  } else {
    return spvBytes;
  }

  if (spv.byteLength < 20 || (spv.byteLength & 3) !== 0) {
    return spv;
  }
  const wordCountTotal = spv.byteLength >>> 2;
  const isAligned = (spv.byteOffset & 3) === 0;
  let words = isAligned ? new Uint32Array(spv.buffer, spv.byteOffset, wordCountTotal) : null;
  const view = isAligned ? null : new DataView(spv.buffer, spv.byteOffset, spv.byteLength);
  if ((words ? words[0] : view.getUint32(0, true)) !== SPIRV_MAGIC) {
    return spv;
  }

  // Fast zero-allocation single-pass pre-scan: if no unsupported capability, extension,
  // decoration, builtin, or demote op exists, return the original bytes zero-copy.
  let needsRewrite = false;
  {
    let scanIdx = 5;
    while (scanIdx < wordCountTotal) {
      const header = words ? words[scanIdx] : view.getUint32(scanIdx * 4, true);
      const wc = header >>> 16;
      const op = header & 0xffff;
      if (wc === 0 || scanIdx + wc > wordCountTotal) return spv;
      if (op === OP_CAPABILITY && wc >= 2) {
        const cap = words ? words[scanIdx + 1] : view.getUint32((scanIdx + 1) * 4, true);
        if (
          cap === CAP_DEMOTE_TO_HELPER_INVOCATION ||
          cap === CAP_DRAW_PARAMETERS ||
          cap === CAP_SHADER_NON_UNIFORM
        ) {
          needsRewrite = true;
          break;
        }
      } else if (op === OP_EXTENSION && wc >= 2) {
        let extName;
        if (words) {
          extName = decodeSpirvLiteralString(words, scanIdx + 1, scanIdx + wc);
        } else {
          let s = "";
          for (let wi = scanIdx + 1; wi < scanIdx + wc; wi++) {
            const w = view.getUint32(wi * 4, true);
            for (let b = 0; b < 4; b++) {
              const ch = (w >>> (b * 8)) & 0xff;
              if (ch === 0) {
                wi = scanIdx + wc;
                break;
              }
              s += String.fromCharCode(ch);
            }
          }
          extName = s;
        }
        if (
          extName === "SPV_EXT_demote_to_helper_invocation" ||
          extName === "SPV_KHR_shader_draw_parameters" ||
          extName === "SPV_EXT_descriptor_indexing"
        ) {
          needsRewrite = true;
          break;
        }
      } else if (op === OP_DECORATE && wc >= 3) {
        const dec = words ? words[scanIdx + 2] : view.getUint32((scanIdx + 2) * 4, true);
        if (dec === DEC_INVARIANT || dec === DEC_NON_UNIFORM) {
          needsRewrite = true;
          break;
        }
        if (wc >= 4) {
          const arg = words ? words[scanIdx + 3] : view.getUint32((scanIdx + 3) * 4, true);
          if ((dec === DEC_INDEX && arg === 0) || (dec === DEC_BUILTIN && UNSUPPORTED_WGSL_BUILTINS.has(arg))) {
            needsRewrite = true;
            break;
          }
        }
      } else if (op === OP_MEMBER_DECORATE && wc >= 4) {
        const dec = words ? words[scanIdx + 3] : view.getUint32((scanIdx + 3) * 4, true);
        if (
          dec === DEC_INVARIANT ||
          dec === DEC_NON_UNIFORM ||
          (wc >= 5 && dec === DEC_INDEX && (words ? words[scanIdx + 4] : view.getUint32((scanIdx + 4) * 4, true)) === 0)
        ) {
          needsRewrite = true;
          break;
        }
      } else if (op === OP_DEMOTE_TO_HELPER_INVOCATION || op === OP_IS_HELPER_INVOCATION_EXT) {
        needsRewrite = true;
        break;
      }
      scanIdx += wc;
    }
  }
  if (!needsRewrite) {
    return spv;
  }

  if (!words) {
    words = new Uint32Array(wordCountTotal);
    for (let i = 0; i < wordCountTotal; i++) words[i] = view.getUint32(i * 4, true);
  }

  let hasDemote = false;
  let hasDrawParameters = false;
  let hasBlendSrcZero = false;
  let hasIsHelperInvocation = false;
  let boolTypeId = 0;
  let constFalseId = 0;
  let ptrTypes = null;
  let privatePtrByPointee = null;
  let unsupportedBuiltinDecorated = null;
  let demotedVars = null;
  let accessChainRewrites = null;

  let idx = 5;
  while (idx < wordCountTotal) {
    const wc = words[idx] >>> 16;
    const op = words[idx] & 0xffff;
    if (wc === 0 || idx + wc > wordCountTotal) return spv;
    if (op === OP_CAPABILITY && wc >= 2 && words[idx + 1] === CAP_DEMOTE_TO_HELPER_INVOCATION) {
      hasDemote = true;
    } else if (
      op === OP_CAPABILITY &&
      wc >= 2 &&
      (words[idx + 1] === CAP_DRAW_PARAMETERS || words[idx + 1] === CAP_SHADER_NON_UNIFORM)
    ) {
      hasDrawParameters = true;
    } else if (op === OP_EXTENSION && wc >= 2) {
      const extName = decodeSpirvLiteralString(words, idx + 1, idx + wc);
      if (extName === "SPV_EXT_demote_to_helper_invocation") {
        hasDemote = true;
      } else if (extName === "SPV_KHR_shader_draw_parameters" || extName === "SPV_EXT_descriptor_indexing") {
        hasDrawParameters = true;
      }
    } else if (
      op === OP_DECORATE &&
      wc >= 3 &&
      ((wc >= 4 && words[idx + 2] === DEC_INDEX && words[idx + 3] === 0) ||
        words[idx + 2] === DEC_INVARIANT ||
        words[idx + 2] === DEC_NON_UNIFORM)
    ) {
      hasBlendSrcZero = true;
    } else if (
      op === OP_MEMBER_DECORATE &&
      wc >= 4 &&
      ((wc >= 5 && words[idx + 3] === DEC_INDEX && words[idx + 4] === 0) ||
        words[idx + 3] === DEC_INVARIANT ||
        words[idx + 3] === DEC_NON_UNIFORM)
    ) {
      hasBlendSrcZero = true;
    } else if (op === OP_DEMOTE_TO_HELPER_INVOCATION) {
      hasDemote = true;
    } else if (op === OP_IS_HELPER_INVOCATION_EXT) {
      hasDemote = true;
      hasIsHelperInvocation = true;
    } else if (op === OP_TYPE_BOOL && wc >= 2) {
      boolTypeId = words[idx + 1];
    } else if (op === OP_CONSTANT_FALSE && wc >= 3 && boolTypeId && words[idx + 1] === boolTypeId) {
      constFalseId = words[idx + 2];
    } else if (op === OP_TYPE_POINTER && wc >= 4 && unsupportedBuiltinDecorated !== null) {
      const id = words[idx + 1];
      const sc = words[idx + 2];
      const pointee = words[idx + 3];
      (ptrTypes ??= new Map()).set(id, { sc, pointee });
      if (sc === SC_PRIVATE) {
        privatePtrByPointee ??= new Map();
        if (!privatePtrByPointee.has(pointee)) {
          privatePtrByPointee.set(pointee, id);
        }
      }
    } else if (
      op === OP_DECORATE &&
      wc >= 4 &&
      words[idx + 2] === DEC_BUILTIN &&
      UNSUPPORTED_WGSL_BUILTINS.has(words[idx + 3])
    ) {
      (unsupportedBuiltinDecorated ??= new Set()).add(words[idx + 1]);
    } else if (
      op === OP_VARIABLE &&
      wc >= 4 &&
      unsupportedBuiltinDecorated !== null &&
      (words[idx + 3] === SC_OUTPUT || words[idx + 3] === SC_INPUT) &&
      unsupportedBuiltinDecorated.has(words[idx + 2])
    ) {
      const ptrId = words[idx + 1];
      const varId = words[idx + 2];
      const pointee = ptrTypes?.get(ptrId)?.pointee;
      if (pointee !== undefined) {
        (demotedVars ??= new Map()).set(varId, { pointee, privatePtrId: 0, needsEmitPtr: false });
      }
    } else if (
      (op === OP_ACCESS_CHAIN || op === OP_IN_BOUNDS_ACCESS_CHAIN) &&
      wc >= 4 &&
      ((demotedVars !== null && demotedVars.has(words[idx + 3])) ||
        (accessChainRewrites !== null && accessChainRewrites.has(words[idx + 3])))
    ) {
      const elemPointee = ptrTypes?.get(words[idx + 1])?.pointee;
      if (elemPointee !== undefined) {
        (accessChainRewrites ??= new Map()).set(words[idx + 2], {
          pointee: elemPointee,
          privatePtrId: 0,
          needsEmitPtr: false,
        });
      }
    }
    idx += wc;
  }

  const hasDemotedVars = demotedVars !== null && demotedVars.size > 0;
  if (!hasDemote && !hasDrawParameters && !hasBlendSrcZero && !hasDemotedVars) {
    return spv;
  }

  let nextId = words[3];
  let needsEmitConstFalse = false;
  if (hasIsHelperInvocation && !constFalseId && boolTypeId) {
    constFalseId = nextId++;
    needsEmitConstFalse = true;
  }
  const pendingPrivPtrs = [];
  const assignPrivatePtr = (info) => {
    privatePtrByPointee ??= new Map();
    let privPtr = privatePtrByPointee.get(info.pointee);
    if (!privPtr) {
      privPtr = nextId++;
      privatePtrByPointee.set(info.pointee, privPtr);
      info.needsEmitPtr = true;
      pendingPrivPtrs.push({ pointee: info.pointee, privatePtrId: privPtr });
    }
    info.privatePtrId = privPtr;
  };
  if (demotedVars) for (const info of demotedVars.values()) assignPrivatePtr(info);
  if (accessChainRewrites) for (const info of accessChainRewrites.values()) assignPrivatePtr(info);

  const emittedPrivPtrs = new Set();
  let flushedPendingPrivPtrs = false;
  const out = [words[0], words[1], words[2], 0, words[4]];
  let skipUntilLabel = false;

  idx = 5;
  while (idx < wordCountTotal) {
    const wc = words[idx] >>> 16;
    const op = words[idx] & 0xffff;

    if (skipUntilLabel) {
      if (op === OP_LABEL || op === OP_FUNCTION_END) {
        skipUntilLabel = false;
      } else {
        idx += wc;
        continue;
      }
    }

    if (
      op === OP_CAPABILITY &&
      wc >= 2 &&
      (words[idx + 1] === CAP_DEMOTE_TO_HELPER_INVOCATION ||
        words[idx + 1] === CAP_DRAW_PARAMETERS ||
        words[idx + 1] === CAP_SHADER_NON_UNIFORM)
    ) {
      idx += wc;
      continue;
    }
    if (op === OP_EXTENSION && wc >= 2) {
      const extName = decodeSpirvLiteralString(words, idx + 1, idx + wc);
      if (
        extName === "SPV_EXT_demote_to_helper_invocation" ||
        extName === "SPV_KHR_shader_draw_parameters" ||
        extName === "SPV_EXT_descriptor_indexing"
      ) {
        idx += wc;
        continue;
      }
    }
    if (
      op === OP_DECORATE &&
      wc >= 3 &&
      ((wc >= 4 && words[idx + 2] === DEC_INDEX && words[idx + 3] === 0) ||
        words[idx + 2] === DEC_INVARIANT ||
        words[idx + 2] === DEC_NON_UNIFORM)
    ) {
      idx += wc;
      continue;
    }
    if (
      op === OP_MEMBER_DECORATE &&
      wc >= 4 &&
      ((wc >= 5 && words[idx + 3] === DEC_INDEX && words[idx + 4] === 0) ||
        words[idx + 3] === DEC_INVARIANT ||
        words[idx + 3] === DEC_NON_UNIFORM)
    ) {
      idx += wc;
      continue;
    }
    if (op === OP_DEMOTE_TO_HELPER_INVOCATION) {
      out.push(encodeWord(OP_KILL, 1));
      skipUntilLabel = true;
      idx += wc;
      continue;
    }
    if (op === OP_IS_HELPER_INVOCATION_EXT && wc >= 3 && constFalseId) {
      out.push(encodeWord(OP_COPY_OBJECT, 4), words[idx + 1], words[idx + 2], constFalseId);
      idx += wc;
      continue;
    }
    if (op === OP_TYPE_BOOL && wc >= 2 && needsEmitConstFalse) {
      for (let k = 0; k < wc; k++) out.push(words[idx + k]);
      out.push(encodeWord(OP_CONSTANT_FALSE, 3), boolTypeId, constFalseId);
      needsEmitConstFalse = false;
      idx += wc;
      continue;
    }

    if (op === OP_DECORATE && wc >= 2 && hasDemotedVars && demotedVars.has(words[idx + 1])) {
      idx += wc;
      continue;
    }

    if (op === OP_ENTRY_POINT && wc >= 4 && hasDemotedVars) {
      let nameEnd = idx + 3;
      while (nameEnd < idx + wc) {
        const w = words[nameEnd++];
        if (
          (w & 0xff) === 0 ||
          ((w >>> 8) & 0xff) === 0 ||
          ((w >>> 16) & 0xff) === 0 ||
          ((w >>> 24) & 0xff) === 0
        ) {
          break;
        }
      }
      const newWords = [];
      for (let k = idx + 1; k < nameEnd; k++) newWords.push(words[k]);
      for (let k = nameEnd; k < idx + wc; k++) {
        if (!demotedVars.has(words[k])) newWords.push(words[k]);
      }
      out.push(encodeWord(OP_ENTRY_POINT, newWords.length + 1));
      for (let k = 0; k < newWords.length; k++) out.push(newWords[k]);
      idx += wc;
      continue;
    }

    if (op === OP_VARIABLE && wc >= 4 && hasDemotedVars && demotedVars.has(words[idx + 2])) {
      const varId = words[idx + 2];
      const info = demotedVars.get(varId);
      if (info.needsEmitPtr && !emittedPrivPtrs.has(info.pointee)) {
        emittedPrivPtrs.add(info.pointee);
        out.push(encodeWord(OP_TYPE_POINTER, 4), info.privatePtrId, SC_PRIVATE, info.pointee);
      }
      out.push(encodeWord(OP_VARIABLE, 4), info.privatePtrId, varId, SC_PRIVATE);
      idx += wc;
      continue;
    }

    if (op === OP_FUNCTION && !flushedPendingPrivPtrs) {
      flushedPendingPrivPtrs = true;
      for (const p of pendingPrivPtrs) {
        if (!emittedPrivPtrs.has(p.pointee)) {
          emittedPrivPtrs.add(p.pointee);
          out.push(encodeWord(OP_TYPE_POINTER, 4), p.privatePtrId, SC_PRIVATE, p.pointee);
        }
      }
    }

    if (
      (op === OP_ACCESS_CHAIN || op === OP_IN_BOUNDS_ACCESS_CHAIN) &&
      wc >= 4 &&
      accessChainRewrites !== null &&
      accessChainRewrites.has(words[idx + 2])
    ) {
      const info = accessChainRewrites.get(words[idx + 2]);
      out.push(words[idx], info.privatePtrId);
      for (let k = 2; k < wc; k++) out.push(words[idx + k]);
      idx += wc;
      continue;
    }

    for (let k = 0; k < wc; k++) out.push(words[idx + k]);
    idx += wc;
  }

  out[3] = nextId;
  const resultU32 = new Uint32Array(out.length);
  for (let i = 0; i < out.length; i++) resultU32[i] = out[i];
  return new Uint8Array(resultU32.buffer);
}

const PUSH_CONST_RE = /\bvar\s*<\s*(?:push_constant|immediate)\s*>\s*([A-Za-z0-9_]+)\s*:\s*([^;]+);/g;
const PUSH_GROUP_TAG_RE = /\/\/\s*wasm_push_group=(\d+)/;

/**
 * Rewrite Naga's `var<immediate>` / `var<push_constant>` declarations into
 * WebGPU-compatible `@group(N) @binding(0) var<uniform>` declarations, choosing
 * the lowest unused bind group index >= 1.
 *
 * @param {string} wgsl
 * @returns {{ wgsl: string, pushConstantGroup: number | null }}
 */
const INLINE_PUSH_CONST_RE =
  /\/\*\s*wasm_push_const\s*\*\/\s*(?:@group\s*\(\s*(\d+)\s*\)\s*@binding\s*\(\s*0\s*\)|@binding\s*\(\s*0\s*\)\s*@group\s*\(\s*(\d+)\s*\))/;
const GROUP_INDEX_RE = /@group\s*\(\s*(\d+)\s*\)/g;

export function lowerPushConstantsWgsl(wgsl) {
  if (typeof wgsl !== "string") {
    return { wgsl, pushConstantGroup: null };
  }
  if (wgsl.includes("wasm_push_group=")) {
    const tagMatch = wgsl.match(PUSH_GROUP_TAG_RE);
    if (tagMatch) {
      return { wgsl, pushConstantGroup: Number(tagMatch[1]) };
    }
  }
  if (wgsl.includes("wasm_push_const")) {
    const inlineTagMatch = wgsl.match(INLINE_PUSH_CONST_RE);
    if (inlineTagMatch) {
      return {
        wgsl,
        pushConstantGroup: Number(inlineTagMatch[1] !== undefined ? inlineTagMatch[1] : inlineTagMatch[2]),
      };
    }
  }
  if (!wgsl.includes("immediate") && !wgsl.includes("push_constant")) {
    return { wgsl, pushConstantGroup: null };
  }
  PUSH_CONST_RE.lastIndex = 0;
  if (!PUSH_CONST_RE.test(wgsl)) {
    return { wgsl, pushConstantGroup: null };
  }
  let usedGroupMask = 0;
  let usedGroupsHigh = null;
  if (wgsl.includes("@group")) {
    GROUP_INDEX_RE.lastIndex = 0;
    let gm;
    while ((gm = GROUP_INDEX_RE.exec(wgsl)) !== null) {
      const g = Number(gm[1]);
      if (g < 31) usedGroupMask |= 1 << g;
      else (usedGroupsHigh ??= new Set()).add(g);
    }
  }
  let pushGroup = 1;
  while (
    pushGroup < 31 ? (usedGroupMask & (1 << pushGroup)) !== 0 : Boolean(usedGroupsHigh?.has(pushGroup))
  ) {
    pushGroup++;
  }
  PUSH_CONST_RE.lastIndex = 0;
  const rewritten =
    wgsl.replace(
      PUSH_CONST_RE,
      `/* wasm_push_const */ @group(${pushGroup}) @binding(0)\nvar<uniform> $1: $2;`,
    ) + `\n// wasm_push_group=${pushGroup}\n`;
  return { wgsl: rewritten, pushConstantGroup: pushGroup };
}

const PUSH_CONST_TAGGED_RE =
  /\/\*\s*wasm_push_const\s*\*\/\s*(?:@group\s*\(\s*\d+\s*\)\s*@binding\s*\(\s*0\s*\)|@binding\s*\(\s*0\s*\)\s*@group\s*\(\s*\d+\s*\))/g;

/**
 * Remap a lowered push-constant uniform declaration from `oldGroup` to `newGroup`
 * so linked pipeline stages do not collide with descriptor-set bindings.
 *
 * @param {string} wgsl
 * @param {number} oldGroup
 * @param {number} newGroup
 * @returns {string}
 */
export function remapPushConstantGroupWgsl(wgsl, oldGroup, newGroup) {
  if (
    typeof wgsl !== "string" ||
    oldGroup === newGroup ||
    !Number.isInteger(newGroup) ||
    newGroup < 0 ||
    !Number.isInteger(oldGroup) ||
    oldGroup < 0
  ) {
    return wgsl;
  }
  PUSH_CONST_TAGGED_RE.lastIndex = 0;
  let patched;
  if (PUSH_CONST_TAGGED_RE.test(wgsl)) {
    PUSH_CONST_TAGGED_RE.lastIndex = 0;
    patched = wgsl.replace(
      PUSH_CONST_TAGGED_RE,
      `/* wasm_push_const */ @group(${newGroup}) @binding(0)`,
    );
  } else {
    patched = wgsl.replace(
      new RegExp(
        `(?:@group\\s*\\(\\s*${oldGroup}\\s*\\)\\s*@binding\\s*\\(\\s*0\\s*\\)|@binding\\s*\\(\\s*0\\s*\\)\\s*@group\\s*\\(\\s*${oldGroup}\\s*\\))\\s*var<uniform>`,
        "g",
      ),
      `/* wasm_push_const */ @group(${newGroup}) @binding(0)\nvar<uniform>`,
    );
    if (patched === wgsl) {
      return wgsl;
    }
  }
  if (PUSH_GROUP_TAG_RE.test(patched)) {
    patched = patched.replace(PUSH_GROUP_TAG_RE, `// wasm_push_group=${newGroup}`);
  } else {
    patched += `\n// wasm_push_group=${newGroup}\n`;
  }
  return patched;
}

const WGSL_DIAGNOSTIC_DERIV_DIRECTIVE = "diagnostic(off, derivative_uniformity);\n";
const WGSL_DIAGNOSTIC_DERIV_RE = /\bdiagnostic\s*\(\s*off\s*,\s*derivative_uniformity\s*\)/;
const WGSL_DERIVATIVE_CALL_RE =
  /\b(?:textureSample(?:Bias|Compare)?|dpdx(?:Coarse|Fine)?|dpdy(?:Coarse|Fine)?|fwidth(?:Coarse|Fine)?)\s*\(/;
const WGSL_F32_MAX = 3.4028234663852886e38;
const WGSL_LARGE_F32_LITERAL_DETECT_RE =
  /(?<![\w.])(?:\d{38,}(?:\.\d*)?f|\d{38,}\.\d*|\d+(?:\.\d*)?[eE][+]?(?:3[89]|[4-9]\d|\d{3,})f?|\.\d+[eE][+]?(?:3[89]|[4-9]\d|\d{3,})f?)(?![\w.])/;
const WGSL_LARGE_F32_LITERAL_RE = new RegExp(WGSL_LARGE_F32_LITERAL_DETECT_RE.source, "g");

const WGSL_TINT_HELPERS = [
  [
    "_fex_bitcast_u32_f32",
    "fn _fex_bitcast_u32_f32(v: u32) -> f32 { var t: u32 = v; return bitcast<f32>(t); }\n",
  ],
  [
    "_fex_bitcast_u32x2_f32x2",
    "fn _fex_bitcast_u32x2_f32x2(v: vec2<u32>) -> vec2<f32> { var t: vec2<u32> = v; return bitcast<vec2<f32>>(t); }\n",
  ],
  [
    "_fex_bitcast_u32x3_f32x3",
    "fn _fex_bitcast_u32x3_f32x3(v: vec3<u32>) -> vec3<f32> { var t: vec3<u32> = v; return bitcast<vec3<f32>>(t); }\n",
  ],
  [
    "_fex_bitcast_u32x4_f32x4",
    "fn _fex_bitcast_u32x4_f32x4(v: vec4<u32>) -> vec4<f32> { var t: vec4<u32> = v; return bitcast<vec4<f32>>(t); }\n",
  ],
  ["_fex_div_f32", "fn _fex_div_f32(a: f32, b: f32) -> f32 { var t: f32 = b; return a / t; }\n"],
  ["_fex_rem_f32", "fn _fex_rem_f32(a: f32, b: f32) -> f32 { var t: f32 = b; return a % t; }\n"],
  ["_fex_div_u32", "fn _fex_div_u32(a: u32, b: u32) -> u32 { var t: u32 = b; return a / t; }\n"],
  ["_fex_rem_u32", "fn _fex_rem_u32(a: u32, b: u32) -> u32 { var t: u32 = b; return a % t; }\n"],
  ["_fex_div_i32", "fn _fex_div_i32(a: i32, b: i32) -> i32 { var t: i32 = b; return a / t; }\n"],
  ["_fex_rem_i32", "fn _fex_rem_i32(a: i32, b: i32) -> i32 { var t: i32 = b; return a % t; }\n"],
];

function parseWgslIntLiteralToU32(lit) {
  const stripped = lit.endsWith("u") || lit.endsWith("i") ? lit.slice(0, -1) : lit;
  const num =
    stripped.startsWith("0x") || stripped.startsWith("0X")
      ? Number.parseInt(stripped.slice(2), 16)
      : Number.parseInt(stripped, 10);
  if (!Number.isFinite(num)) return null;
  return num >>> 0;
}

/**
 * Rewrite Tint/WGSL strict const-eval and uniformity traps into valid runtime
 * equivalents:
 * - Scalar/vector `bitcast<f32|vecN<f32>>(...)` with NaN/Inf bit patterns
 * - Constant division/modulo by zero (`0.0 / 0.0`, `0u / 0u`, `0 / 0`, etc.)
 * - Overflowed decimal `f32::MAX` literals (`34028235...f` / `3.4028235e+38f`)
 *   rewritten to exact WGSL hex-float `0x1.fffffep+127f` (or runtime
 *   `_fex_bitcast_u32_f32(0x7f800000u)` when past `f32` infinity threshold)
 * - `diagnostic(off, derivative_uniformity);` when `textureSample`/derivatives
 *   are used (e.g. DXVK pixel shaders with non-uniform control flow / discard).
 *
 * @param {string} wgsl
 * @returns {string}
 */
export function sanitizeNonFiniteBitcastWgsl(wgsl) {
  if (typeof wgsl !== "string") {
    return wgsl;
  }
  const hasBitcast = wgsl.includes("bitcast<");
  const hasDivOrRem = wgsl.includes("/") || wgsl.includes("%");
  const hasLargeF32Literal = WGSL_LARGE_F32_LITERAL_DETECT_RE.test(wgsl);
  const needsDerivDiag =
    WGSL_DERIVATIVE_CALL_RE.test(wgsl) && !WGSL_DIAGNOSTIC_DERIV_RE.test(wgsl);
  if (!hasBitcast && !hasDivOrRem && !hasLargeF32Literal && !needsDerivDiag) {
    return wgsl;
  }

  let rewritten = wgsl;
  let changed = false;

  if (hasLargeF32Literal) {
    rewritten = rewritten.replace(WGSL_LARGE_F32_LITERAL_RE, (full) => {
      const hasSuffix = full.endsWith("f");
      const raw = hasSuffix ? full.slice(0, -1) : full;
      const num = Number(raw);
      if (!(num >= WGSL_F32_MAX)) {
        return full;
      }
      changed = true;
      const rounded = Math.fround(num);
      if (Number.isFinite(rounded)) {
        return "0x1.fffffep+127f";
      }
      return "_fex_bitcast_u32_f32(0x7f800000u)";
    });
  }

  if (hasBitcast) {
    rewritten = rewritten.replace(
      /\bbitcast<f32>\(\s*(0x[0-9a-fA-F]+[ui]?|-?\d+[ui]?)\s*\)/g,
      (full, lit) => {
        const u32 = parseWgslIntLiteralToU32(lit);
        if (u32 === null || (u32 & 0x7f800000) !== 0x7f800000) {
          return full;
        }
        changed = true;
        return `_fex_bitcast_u32_f32(${u32}u)`;
      },
    );

    rewritten = rewritten.replace(
      /\bbitcast<vec([234])<f32>>\(\s*vec\1(?:<(?:u32|i32)>)?\(\s*([^()]+)\s*\)\s*\)/g,
      (full, dimsStr, argsStr) => {
        const dims = Number(dimsStr);
        const parts = argsStr.split(",").map((s) => s.trim());
        if (parts.length !== 1 && parts.length !== dims) {
          return full;
        }
        const u32s = [];
        let hasNonFinite = false;
        for (const p of parts) {
          if (!/^(?:0x[0-9a-fA-F]+[ui]?|-?\d+[ui]?)$/.test(p)) {
            return full;
          }
          const u32 = parseWgslIntLiteralToU32(p);
          if (u32 === null) return full;
          if ((u32 & 0x7f800000) === 0x7f800000) {
            hasNonFinite = true;
          }
          u32s.push(u32);
        }
        if (!hasNonFinite) {
          return full;
        }
        changed = true;
        return `_fex_bitcast_u32x${dims}_f32x${dims}(vec${dims}<u32>(${u32s.map((u) => `${u}u`).join(", ")}))`;
      },
    );
  }

  if (hasDivOrRem) {
    rewritten = rewritten.replace(
      /(?<![\w.])(0x[0-9a-fA-F]+[ui]?|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?[fui]?|\.\d+(?:[eE][+-]?\d+)?f?)\s*([/%])\s*(-?(?:0x0+|(?:0+(?:\.0*)?|\.0+)(?:[eE][+-]?\d+)?)[fui]?)(?![\w.])/g,
      (full, lhs, op, rhs) => {
        const isFloat =
          lhs.includes(".") ||
          rhs.includes(".") ||
          lhs.endsWith("f") ||
          rhs.endsWith("f") ||
          (!lhs.startsWith("0x") && !lhs.startsWith("0X") && /[eE]/.test(lhs)) ||
          (!rhs.startsWith("0x") && !rhs.startsWith("0X") && /[eE]/.test(rhs));
        const fnOp = op === "/" ? "div" : "rem";
        if (isFloat) {
          changed = true;
          return `_fex_${fnOp}_f32(${lhs}, ${rhs})`;
        }
        const isUnsigned = lhs.endsWith("u") || rhs.endsWith("u");
        const suffix = isUnsigned ? "u32" : "i32";
        const lhsArg = isUnsigned && !lhs.endsWith("u") ? `${lhs.replace(/i$/, "")}u` : lhs;
        const rhsArg = isUnsigned && !rhs.endsWith("u") ? `${rhs.replace(/i$/, "")}u` : rhs;
        changed = true;
        return `_fex_${fnOp}_${suffix}(${lhsArg}, ${rhsArg})`;
      },
    );
  }

  if (!changed && !needsDerivDiag) {
    return wgsl;
  }

  let helperPrefix = "";
  for (const [fnName, helperCode] of WGSL_TINT_HELPERS) {
    if (rewritten.includes(`${fnName}(`) && !rewritten.includes(`fn ${fnName}(`)) {
      helperPrefix += helperCode;
    }
  }
  const diagPrefix = needsDerivDiag ? WGSL_DIAGNOSTIC_DERIV_DIRECTIVE : "";
  if (helperPrefix) {
    const m = rewritten.match(
      /^(?:(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:diagnostic|enable|requires)\b[^;]*;\s*\n?)+/,
    );
    if (m) {
      const lead = m[0].endsWith("\n") ? m[0] : `${m[0]}\n`;
      return diagPrefix + lead + helperPrefix + rewritten.slice(m[0].length);
    }
    return diagPrefix + helperPrefix + rewritten;
  }
  return diagPrefix + rewritten;
}

/**
 * Instantiate the zero-dependency naga-spv-wgsl Wasm module and return a
 * synchronous `nagaCompile(spvBytes)` callback compatible with
 * `compileSpirvToWgsl({ nagaCompile })`.
 *
 * @param {Uint8Array | ArrayBuffer} wasmBytes
 * @returns {(spvBytes: Uint8Array | ArrayBufferView | ArrayBuffer, _info?: unknown) => string}
 */
const FNV_OFFSET_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;
const DEFAULT_NAGA_LRU_CAP = 256;

let lastNagaStats = { hits: 0, misses: 0, size: 0 };

export function getCacheStats() {
  return { ...lastNagaStats };
}

function readU32LE(bytes, byteOffset) {
  return (
    bytes[byteOffset] |
    (bytes[byteOffset + 1] << 8) |
    (bytes[byteOffset + 2] << 16) |
    (bytes[byteOffset + 3] << 24)
  );
}

function hashSpirv53BitKey(bytes, alignedU32, len, stageTag = -1) {
  const wordCount = len >>> 2;
  let h1 = (FNV_OFFSET_32 ^ stageTag) | 0;
  let h2 = (FNV_OFFSET_32 ^ len ^ Math.imul(stageTag, 0x9e3779b9)) | 0;
  if (alignedU32 !== null) {
    for (let i = 0; i < wordCount; i++) {
      const w = alignedU32[i];
      h1 = Math.imul(h1 ^ w, FNV_PRIME_32);
      h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x85ebca6b);
    }
  } else {
    for (let i = 0; i < wordCount; i++) {
      const w = readU32LE(bytes, i * 4);
      h1 = Math.imul(h1 ^ w, FNV_PRIME_32);
      h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x85ebca6b);
    }
  }
  for (let i = wordCount * 4; i < len; i++) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, FNV_PRIME_32);
    h2 = Math.imul(h2 ^ b, 0x85ebca6b);
  }
  return (h1 & 0x1fffff) * 0x100000000 + (h2 >>> 0);
}

function spirvMatchesEntry(entry, bytes, alignedU32, byteLength, stageTag = -1) {
  if ((entry.stageTag ?? -1) !== stageTag) return false;
  if (entry.bytes.byteLength !== byteLength) return false;
  if (entry.words !== null) {
    const cachedWords = entry.words;
    const wordCount = byteLength >>> 2;
    if (alignedU32 !== null) {
      for (let i = 0; i < wordCount; i++) {
        if (cachedWords[i] !== alignedU32[i]) return false;
      }
    } else {
      for (let i = 0, off = 0; i < wordCount; i++, off += 4) {
        if (cachedWords[i] !== (readU32LE(bytes, off) >>> 0)) return false;
      }
    }
    if ((byteLength & 3) !== 0) {
      const cachedBytes = entry.bytes;
      for (let i = wordCount * 4; i < byteLength; i++) {
        if (cachedBytes[i] !== bytes[i]) return false;
      }
    }
    return true;
  }
  const cachedBytes = entry.bytes;
  for (let i = 0; i < byteLength; i++) {
    if (cachedBytes[i] !== bytes[i]) return false;
  }
  return true;
}

export function createNagaSpirvCompiler(wasmBytes, { maxCacheEntries = DEFAULT_NAGA_LRU_CAP } = {}) {
  const cap = Math.max(1, maxCacheEntries | 0);
  const lruCache = new Map();
  let hits = 0;
  let misses = 0;
  let lastKey = -1;
  let lastEntry = null;
  let mruTailKey = -1;
  const syncGlobalStats = () => {
    lastNagaStats.hits = hits;
    lastNagaStats.misses = misses;
    lastNagaStats.size = lruCache.size;
  };
  syncGlobalStats();
  let bytes;
  if (wasmBytes instanceof Uint8Array) {
    bytes = wasmBytes;
  } else if (wasmBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(wasmBytes);
  } else if (ArrayBuffer.isView(wasmBytes)) {
    bytes = new Uint8Array(wasmBytes.buffer, wasmBytes.byteOffset, wasmBytes.byteLength);
  } else {
    throw new TypeError("createNagaSpirvCompiler: expected Uint8Array or ArrayBuffer");
  }
  if (bytes.byteLength === 0) {
    throw new RangeError("createNagaSpirvCompiler: empty Wasm module");
  }
  const mod = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(mod, {});
  const { memory, alloc, dealloc, spv_to_wgsl } = instance.exports;

  if (
    !(memory instanceof WebAssembly.Memory) ||
    typeof alloc !== "function" ||
    typeof dealloc !== "function" ||
    typeof spv_to_wgsl !== "function"
  ) {
    throw new TypeError("NagaSpirvBridge: invalid naga-spv-wgsl Wasm exports");
  }

  const decoder = new TextDecoder("utf-8");
  let cachedMemBuffer = null;
  let cachedMemU8 = null;
  let cachedMemU32 = null;
  let cachedMemView = null;
  let persistentScratchPtr = 0;

  function ensureMemoryViews() {
    const buf = memory.buffer;
    if (cachedMemBuffer !== buf) {
      cachedMemBuffer = buf;
      cachedMemU8 = new Uint8Array(buf);
      cachedMemU32 = new Uint32Array(buf);
      cachedMemView = null;
    }
  }

  function nagaCompile(spvBytes, info) {
    let spv = null;
    let alignedU32 = null;
    let byteLength = 0;
    if (spvBytes instanceof Uint32Array) {
      alignedU32 = spvBytes;
      byteLength = spvBytes.byteLength;
    } else if (spvBytes instanceof Uint8Array) {
      spv = spvBytes;
      byteLength = spv.byteLength;
    } else if (spvBytes instanceof ArrayBuffer) {
      byteLength = spvBytes.byteLength;
      if (byteLength >= 4) {
        alignedU32 = new Uint32Array(spvBytes, 0, byteLength >>> 2);
      }
      if ((byteLength & 3) !== 0 || alignedU32 === null) {
        spv = new Uint8Array(spvBytes);
      }
    } else if (ArrayBuffer.isView(spvBytes)) {
      spv = new Uint8Array(spvBytes.buffer, spvBytes.byteOffset, spvBytes.byteLength);
      byteLength = spv.byteLength;
    } else {
      throw new TypeError("nagaCompile: expected Uint8Array or ArrayBuffer");
    }

    if (byteLength === 0) {
      throw new RangeError("nagaCompile: empty SPIR-V input");
    }

    const stageTag =
      typeof info === "number"
        ? info | 0
        : info && typeof info === "object"
          ? (info.stageHint ?? info.executionModel ?? -1) | 0
          : -1;

    const cacheKey = hashSpirv53BitKey(spv, alignedU32, byteLength, stageTag);
    if (
      cacheKey === lastKey &&
      lastEntry !== null &&
      spirvMatchesEntry(lastEntry, spv, alignedU32, byteLength, stageTag)
    ) {
      hits++;
      syncGlobalStats();
      return lastEntry.wgsl;
    }
    const cached = lruCache.get(cacheKey);
    if (cached && spirvMatchesEntry(cached, spv, alignedU32, byteLength, stageTag)) {
      if (lruCache.size > 1 && mruTailKey !== cacheKey) {
        lruCache.delete(cacheKey);
        lruCache.set(cacheKey, cached);
        mruTailKey = cacheKey;
      }
      lastKey = cacheKey;
      lastEntry = cached;
      hits++;
      syncGlobalStats();
      return cached.wgsl;
    }
    misses++;
    let spvCopied = false;
    if (spv === null) {
      if (alignedU32 !== null) {
        spv = new Uint8Array(alignedU32.buffer, alignedU32.byteOffset, byteLength);
      } else {
        spv = new Uint8Array(spvBytes);
        spvCopied = true;
      }
    } else if (spvBytes instanceof ArrayBuffer) {
      spvCopied = true;
    }
    const origBytes = spvCopied ? spv : new Uint8Array(spv);
    const origWords =
      origBytes.byteLength >= 4
        ? new Uint32Array(origBytes.buffer, origBytes.byteOffset, origBytes.byteLength >>> 2)
        : null;

    spv = splitCombinedImageSamplers(spv);
    spv = sanitizeSpirvForWebGpu(spv);

    const inPtr = alloc(spv.byteLength) >>> 0;
    if (persistentScratchPtr === 0) {
      persistentScratchPtr = alloc(8) >>> 0;
    }
    const scratchPtr = persistentScratchPtr;
    if (inPtr === 0 || scratchPtr === 0) {
      if (inPtr !== 0) dealloc(inPtr, spv.byteLength);
      throw new Error("nagaCompile: Wasm allocation failed");
    }

    let rc;
    let outPtr = 0;
    let outLen = 0;
    try {
      ensureMemoryViews();
      if (inPtr + spv.byteLength > cachedMemU8.byteLength) {
        throw new RangeError("nagaCompile: SPIR-V input exceeds Wasm memory bounds");
      }
      cachedMemU8.set(spv, inPtr);
      rc = spv_to_wgsl(inPtr, spv.byteLength, scratchPtr, (scratchPtr + 4) >>> 0);
      ensureMemoryViews();
      if ((scratchPtr & 3) === 0) {
        const idx = scratchPtr >>> 2;
        outPtr = cachedMemU32[idx];
        outLen = cachedMemU32[idx + 1];
      } else {
        if (!cachedMemView) cachedMemView = new DataView(cachedMemBuffer);
        outPtr = cachedMemView.getUint32(scratchPtr, true);
        outLen = cachedMemView.getUint32(scratchPtr + 4, true);
      }
    } catch (err) {
      syncGlobalStats();
      throw err;
    } finally {
      dealloc(inPtr, spv.byteLength);
    }

    let text = "";
    if (outPtr !== 0 && outLen > 0) {
      try {
        ensureMemoryViews();
        if (outPtr + outLen > cachedMemU8.byteLength) {
          throw new RangeError("nagaCompile: WGSL output exceeds Wasm memory bounds");
        }
        text = decoder.decode(cachedMemU8.subarray(outPtr, outPtr + outLen));
      } finally {
        dealloc(outPtr, outLen);
      }
    }

    if (rc !== 0) {
      syncGlobalStats();
      throw new Error(text || `naga spv_to_wgsl failed with code ${rc}`);
    }
    const wgsl = sanitizeNonFiniteBitcastWgsl(lowerPushConstantsWgsl(text).wgsl);
    const newEntry = { wgsl, bytes: origBytes, words: origWords, stageTag };
    if (lruCache.has(cacheKey)) lruCache.delete(cacheKey);
    lruCache.set(cacheKey, newEntry);
    mruTailKey = cacheKey;
    lastKey = cacheKey;
    lastEntry = newEntry;
    if (lruCache.size > cap) {
      const oldestKey = lruCache.keys().next().value;
      lruCache.delete(oldestKey);
      if (oldestKey === lastKey) {
        lastKey = -1;
        lastEntry = null;
      }
    }
    syncGlobalStats();
    return wgsl;
  }

  nagaCompile.getCacheStats = () => ({ hits, misses, size: lruCache.size });
  nagaCompile.clearCache = () => {
    lruCache.clear();
    lastKey = -1;
    lastEntry = null;
    mruTailKey = -1;
    syncGlobalStats();
  };
  return nagaCompile;
}

/**
 * Persistent WGSL cache backed by IndexedDB in browser contexts, with automatic
 * in-memory Map fallback when `indexedDB` is unavailable (e.g. Node/headless).
 *
 * @param {string} [dbName]
 */
export function createIndexedDbWgslCache(dbName = "fex-wgsl-cache-v1", { maxEntries = 1024 } = {}) {
  const cap = Math.max(1, maxEntries | 0);
  const mem = new Map();
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  let idbErrors = 0;
  let mruTailHash = null;

  function touchLru(hash, wgsl) {
    if (mruTailHash === hash && mem.get(hash) === wgsl) return;
    if (mem.has(hash)) mem.delete(hash);
    mem.set(hash, wgsl);
    mruTailHash = hash;
  }

  function evictMemoryIfNeeded() {
    if (mem.size <= cap) return [];
    const evicted = [];
    while (mem.size > cap) {
      const oldestKey = mem.keys().next().value;
      mem.delete(oldestKey);
      evictions++;
      evicted.push(oldestKey);
    }
    return evicted;
  }

  const idb = typeof globalThis !== "undefined" ? globalThis.indexedDB : undefined;
  if (!idb || typeof idb.open !== "function") {
    return {
      backend: "memory",
      async get(hash) {
        const val = mem.get(hash);
        if (val !== undefined) {
          hits++;
          touchLru(hash, val);
        } else {
          misses++;
        }
        return val;
      },
      async set(hash, wgsl) {
        if (typeof hash !== "string" || typeof wgsl !== "string") return;
        touchLru(hash, wgsl);
        evictMemoryIfNeeded();
      },
      async loadAll(targetMap) {
        let count = 0;
        if (targetMap && typeof targetMap.set === "function") {
          for (const [k, v] of mem.entries()) {
            targetMap.set(k, v);
            count++;
          }
        }
        return count;
      },
      size() {
        return mem.size;
      },
      getStats() {
        return {
          backend: "memory",
          entries: mem.size,
          maxEntries: cap,
          hits,
          misses,
          evictions,
          idbErrors,
        };
      },
      async flush() {},
      async close() {},
    };
  }

  let dbPromise = null;
  let openedDb = null;
  const pendingWrites = new Set();
  const openDb = () => {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        let req;
        try {
          req = idb.open(dbName, 1);
        } catch (err) {
          dbPromise = null;
          reject(err);
          return;
        }
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("wgsl")) {
            db.createObjectStore("wgsl", { keyPath: "hash" });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          openedDb = db;
          db.onclose = () => {
            if (openedDb === db) openedDb = null;
            dbPromise = null;
          };
          db.onversionchange = () => {
            try {
              db.close();
            } catch {
              // ignore
            }
            if (openedDb === db) openedDb = null;
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          reject(req.error || new Error("IndexedDB open failed"));
        };
      });
    }
    return dbPromise;
  };

  return {
    backend: "indexeddb",
    async get(hash) {
      if (typeof hash !== "string") {
        misses++;
        return undefined;
      }
      if (mem.has(hash)) {
        hits++;
        const rawVal = mem.get(hash);
        const val = typeof rawVal === "string" ? sanitizeNonFiniteBitcastWgsl(rawVal) : rawVal;
        touchLru(hash, val);
        return val;
      }
      try {
        const db = await openDb();
        return await new Promise((resolve) => {
          let settled = false;
          const finish = (val, isError = false) => {
            if (settled) return;
            settled = true;
            if (isError) idbErrors++;
            if (typeof val === "string") hits++;
            else misses++;
            resolve(val);
          };
          const tx = db.transaction("wgsl", "readonly");
          const req = tx.objectStore("wgsl").get(hash);
          req.onsuccess = () => {
            const rawVal = req.result?.wgsl;
            const val = typeof rawVal === "string" ? sanitizeNonFiniteBitcastWgsl(rawVal) : rawVal;
            if (typeof val === "string") {
              touchLru(hash, val);
              evictMemoryIfNeeded();
            }
            finish(val);
          };
          req.onerror = () => finish(undefined, true);
          tx.onerror = () => finish(undefined, true);
          tx.onabort = () => finish(undefined, true);
        });
      } catch {
        idbErrors++;
        const val = mem.get(hash);
        if (val !== undefined) hits++;
        else misses++;
        return val;
      }
    },
    async set(hash, wgsl) {
      if (typeof hash !== "string" || typeof wgsl !== "string") return;
      touchLru(hash, wgsl);
      const evicted = evictMemoryIfNeeded();
      const writePromise = (async () => {
        try {
          const db = await openDb();
          await new Promise((resolve) => {
            let settled = false;
            const finish = (isError = false) => {
              if (settled) return;
              settled = true;
              if (isError) idbErrors++;
              resolve();
            };
            const tx = db.transaction("wgsl", "readwrite");
            tx.oncomplete = () => finish(false);
            tx.onerror = () => finish(true);
            tx.onabort = () => finish(true);
            const store = tx.objectStore("wgsl");
            store.put({ hash, wgsl });
            for (let i = 0; i < evicted.length; i++) {
              store.delete?.(evicted[i]);
            }
          });
        } catch {
          idbErrors++;
        }
      })();
      pendingWrites.add(writePromise);
      try {
        await writePromise;
      } finally {
        pendingWrites.delete(writePromise);
      }
    },
    size() {
      return mem.size;
    },
    getStats() {
      return {
        backend: "indexeddb",
        entries: mem.size,
        maxEntries: cap,
        hits,
        misses,
        evictions,
        idbErrors,
      };
    },
    async flush() {
      while (pendingWrites.size > 0) {
        await Promise.allSettled([...pendingWrites]);
      }
    },
    async close() {
      while (pendingWrites.size > 0) {
        await Promise.allSettled([...pendingWrites]);
      }
      if (openedDb) {
        const db = openedDb;
        openedDb = null;
        dbPromise = null;
        try {
          db.close();
        } catch {
          // ignore
        }
      } else {
        dbPromise = null;
      }
    },
    async loadAll(targetMap) {
      let count = 0;
      try {
        const db = await openDb();
        await new Promise((resolve) => {
          let settled = false;
          const finish = (isError = false) => {
            if (settled) return;
            settled = true;
            if (isError) idbErrors++;
            resolve();
          };
          const tx = db.transaction("wgsl", "readonly");
          const req = tx.objectStore("wgsl").getAll();
          req.onsuccess = () => {
            const rows = Array.isArray(req.result) ? req.result : [];
            for (const row of rows) {
              if (row && typeof row.hash === "string" && typeof row.wgsl === "string") {
                const healed = sanitizeNonFiniteBitcastWgsl(row.wgsl);
                touchLru(row.hash, healed);
                if (targetMap && typeof targetMap.set === "function") {
                  targetMap.set(row.hash, healed);
                }
                count++;
              }
            }
            evictMemoryIfNeeded();
            finish(false);
          };
          req.onerror = () => finish(true);
          tx.onerror = () => finish(true);
          tx.onabort = () => finish(true);
        });
      } catch {
        idbErrors++;
        if (targetMap && typeof targetMap.set === "function") {
          for (const [k, v] of mem.entries()) {
            targetMap.set(k, v);
            count++;
          }
        }
      }
      return count;
    },
  };
}
