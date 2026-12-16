// SPDX-License-Identifier: MIT
import { DEFAULT_FAST_CUTOFF } from "./exec-lookup-table.mjs";

export const INSTRUMENTED_CUSTOM_SECTION = "wasys.exec_mem_instrumented";

const WASM_MAGIC = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const VALTYPE_I32 = 0x7f;
const VALTYPE_I64 = 0x7e;
const FIB_MULT_SIGNED = -7046029254386353131n; // 0x9e3779b97f4a7c15 as i64

function encodeLebU32(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function encodeLebU64(value) {
  let v = BigInt(value);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) b |= 0x80;
    out.push(b);
  } while (v !== 0n);
  return out;
}

function encodeLebS64(value) {
  let v = BigInt(value);
  const out = [];
  while (true) {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    const done = (v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0);
    if (!done) b |= 0x80;
    out.push(b);
    if (done) break;
  }
  return out;
}

function readLebU32(bytes, pos) {
  let result = 0;
  let shift = 0;
  let p = pos;
  while (true) {
    const b = bytes[p++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result >>> 0, p];
    shift += 7;
  }
}

function skipLeb(bytes, pos) {
  let p = pos;
  while ((bytes[p++] & 0x80) !== 0) {}
  return p;
}

function skipLimits(bytes, pos) {
  const flags = bytes[pos++];
  pos = skipLeb(bytes, pos); // min
  if ((flags & 0x01) !== 0) pos = skipLeb(bytes, pos); // max
  return { flags, pos };
}

function skipName(bytes, pos) {
  const [len, next] = readLebU32(bytes, pos);
  return { name: new TextDecoder().decode(bytes.subarray(next, next + len)), pos: next + len };
}

function encodeSection(id, payload) {
  const lenLeb = encodeLebU32(payload.length);
  const out = new Uint8Array(1 + lenLeb.length + payload.length);
  out[0] = id;
  out.set(lenLeb, 1);
  out.set(payload, 1 + lenLeb.length);
  return out;
}

function skipMemArg(bytes, pos) {
  pos = skipLeb(bytes, pos); // align
  return skipLeb(bytes, pos); // offset
}

function findCallIndirectSites(body, startPos) {
  const sites = [];
  let pos = startPos;
  let depth = 1;

  while (pos < body.length && depth > 0) {
    const instrOff = pos;
    const op = body[pos++];

    if (op === 0x02 || op === 0x03 || op === 0x04 || op === 0x06) {
      const bt = body[pos];
      if (bt === 0x40 || bt === 0x7f || bt === 0x7e || bt === 0x7d || bt === 0x7c || bt === 0x7b || bt === 0x70 || bt === 0x6f) {
        pos++;
      } else {
        pos = skipLeb(body, pos);
      }
      depth++;
    } else if (op === 0x0b) {
      depth--;
    } else if (op === 0x05 || op === 0x07 || op === 0x19) {
      if (op === 0x07) {
        pos = skipLeb(body, pos);
      } else if (op === 0x19) {
        pos = skipLeb(body, pos);
        depth--;
      }
    } else if (op === 0x08 || op === 0x0c || op === 0x0d || op === 0x10 || op === 0x12 ||
               op === 0x20 || op === 0x21 || op === 0x22 || op === 0x23 || op === 0x24 ||
               op === 0x25 || op === 0x26 || op === 0xd0 || op === 0xd2) {
      pos = skipLeb(body, pos);
    } else if (op === 0x0e) {
      const [cnt, p1] = readLebU32(body, pos);
      pos = p1;
      for (let i = 0; i <= cnt; i++) pos = skipLeb(body, pos);
    } else if (op === 0x11 || op === 0x13) {
      pos = skipLeb(body, pos);
      const [tableIdx, p2] = readLebU32(body, pos);
      pos = p2;
      if (tableIdx === 0) {
        sites.push(instrOff);
      }
    } else if (op === 0x1c) {
      const [cnt, p1] = readLebU32(body, pos);
      pos = p1 + cnt;
    } else if (op >= 0x28 && op <= 0x3e) {
      pos = skipMemArg(body, pos);
    } else if (op === 0x3f || op === 0x40) {
      pos = skipLeb(body, pos);
    } else if (op === 0x41 || op === 0x42) {
      pos = skipLeb(body, pos);
    } else if (op === 0x43) {
      pos += 4;
    } else if (op === 0x44) {
      pos += 8;
    } else if (op === 0xfc) {
      const [sub, p1] = readLebU32(body, pos);
      pos = p1;
      if (sub === 8 || sub === 10 || sub === 12 || sub === 14) {
        pos = skipLeb(body, pos);
        pos = skipLeb(body, pos);
      } else if (sub === 9 || sub === 11 || sub === 13 || (sub >= 15 && sub <= 18)) {
        pos = skipLeb(body, pos);
      }
    } else if (op === 0xfd) {
      const [sub, p1] = readLebU32(body, pos);
      pos = p1;
      if ((sub >= 0 && sub <= 11) || sub === 92 || sub === 93) {
        pos = skipMemArg(body, pos);
      } else if (sub === 12 || sub === 13) {
        pos += 16;
      } else if (sub >= 21 && sub <= 34) {
        pos += 1;
      } else if (sub >= 84 && sub <= 91) {
        pos = skipMemArg(body, pos);
        pos += 1;
      }
    } else if (op === 0xfe) {
      const [sub, p1] = readLebU32(body, pos);
      pos = p1;
      if (sub === 0x03) {
        pos += 1;
      } else {
        pos = skipMemArg(body, pos);
      }
    }
  }
  return sites;
}

function skipLocals(body) {
  const [groupCount, p0] = readLebU32(body, 0);
  let pos = p0;
  for (let i = 0; i < groupCount; i++) {
    pos = skipLeb(body, pos);
    pos += 1;
  }
  return pos;
}

/**
 * Peak-performance `$__wasys_resolve_fn_ptr(p: ptrType) -> ptrType`:
 *  1. Fast path: `if (p < fastCutoff) return p;`
 *  2. Fibonacci multiplicative hash: `idx = (u64(p) * FIB_MULT_64) >> (64 - log2Cap)`
 *  3. Folded memarg.offset + peeled Probe #0 outside loop (zero loop/step init on hit!)
 *  4. Cold linear probe loop (1..63) + optional `missHandlerSlot` fallback via `call_indirect`
 */
function buildResolverBody({
  isMemory64,
  lookupTableBase,
  lookupTableCapacity,
  fastCutoff,
  missHandlerSlot,
  resolveTypeIdx,
}) {
  const log2Cap = Math.log2(lookupTableCapacity) | 0;
  const shift = 64 - log2Cap;
  const mask = BigInt(lookupTableCapacity - 1);
  const baseBig = BigInt(lookupTableBase);
  const baseOffKey = encodeLebU64(baseBig);
  const baseOffVal = encodeLebU64(baseBig + 8n);

  const ptrConst = (val) => (isMemory64 ? [0x42, ...encodeLebS64(val)] : [0x41, ...encodeLebS64(val)]);
  const ptrLtU = isMemory64 ? 0x53 : 0x49;
  const ptrFromI64 = isMemory64 ? [] : [0xa7];
  const i64FromPtr = isMemory64 ? [] : [0xad];
  const ptrType = isMemory64 ? VALTYPE_I64 : VALTYPE_I32;

  const missReturn = missHandlerSlot > 0
    ? [
        0x20, 0x00,
        ...ptrConst(missHandlerSlot),
        0x11, ...encodeLebU32(resolveTypeIdx), 0x00,
        0x0f,
      ]
    : [0x20, 0x00, 0x0f];

  // Locals:
  //   0: param $p (ptrType)
  //   1: $p64 (i64)
  //   2: $idx (i64)
  //   3: $off (ptrType)
  //   4: $k (i64)
  //   5: $step (i32)
  const out = [
    0x04,
    0x02, VALTYPE_I64,
    0x01, ptrType,
    0x01, VALTYPE_I64,
    0x01, VALTYPE_I32,

    // 1. Fast path: if (p < fastCutoff) return p;
    0x20, 0x00,
    ...ptrConst(fastCutoff),
    ptrLtU,
    0x04, 0x40,
      0x20, 0x00,
      0x0f,
    0x0b,

    // 2. Fibonacci hash + peeled Probe #0
    0x20, 0x00,
    ...i64FromPtr,
    0x22, 0x01, // tee $p64
    0x42, ...encodeLebS64(FIB_MULT_SIGNED),
    0x7e, // i64.mul
    0x42, ...encodeLebS64(shift),
    0x88, // i64.shr_u
    0x22, 0x02, // tee $idx

    // $off = ptr($idx << 4)
    0x42, 0x04,
    0x86, // i64.shl
    ...ptrFromI64,
    0x22, 0x03, // tee $off

    // $k = i64.load offset=BASE ($off)
    0x29, 0x03, ...baseOffKey,
    0x22, 0x04, // tee $k

    // Probe #0 hit: if ($k == $p64) return ptr(i64.load offset=BASE+8 ($off))
    0x20, 0x01,
    0x51, // i64.eq
    0x04, 0x40,
      0x20, 0x03,
      0x29, 0x03, ...baseOffVal,
      ...ptrFromI64,
      0x0f,
    0x0b,

    // Probe #0 empty: if ($k == 0) miss!
    0x20, 0x04,
    0x50, // i64.eqz
    0x04, 0x40,
      ...missReturn,
    0x0b,

    // 3. Cold linear probe loop (probes 1..63)
    0x41, 0x01,
    0x21, 0x05, // $step = 1
    0x03, 0x40,
      // $idx = ($idx + 1) & mask
      0x20, 0x02,
      0x42, 0x01,
      0x7c,
      0x42, ...encodeLebS64(mask),
      0x83,
      0x22, 0x02,

      // $off = ptr($idx << 4)
      0x42, 0x04,
      0x86,
      ...ptrFromI64,
      0x22, 0x03,

      // $k = i64.load offset=BASE ($off)
      0x29, 0x03, ...baseOffKey,
      0x22, 0x04,

      // if ($k == 0) miss
      0x50,
      0x04, 0x40,
        ...missReturn,
      0x0b,

      // if ($k == $p64) hit
      0x20, 0x04,
      0x20, 0x01,
      0x51,
      0x04, 0x40,
        0x20, 0x03,
        0x29, 0x03, ...baseOffVal,
        ...ptrFromI64,
        0x0f,
      0x0b,

      // $step += 1; br_if ($step < 64)
      0x20, 0x05,
      0x41, 0x01,
      0x6a,
      0x22, 0x05,
      0x41, 0x40,
      0x49,
      0x0d, 0x00,
    0x0b,

    // Exhausted 64 probes -> miss
    ...missReturn,
    0x0b,
  ];
  return new Uint8Array(out);
}

/**
 * Builds a tiny standard Wasm trampoline module wrapping a JS miss handler
 * `resolveMissFn(addr) -> slot` so it can be stored directly in `table[missHandlerSlot]`.
 */
export function createMissTrampoline(resolveMissFn, { addressType = "i64" } = {}) {
  const is64 = addressType === "i64";
  const pt = is64 ? VALTYPE_I64 : VALTYPE_I32;
  const sec = (id, b) => [id, ...encodeLebU32(b.length), ...b];
  const str = (s) => [s.length, ...new TextEncoder().encode(s)];
  const modBytes = new Uint8Array([
    ...WASM_MAGIC,
    ...sec(1, [1, 0x60, 1, pt, 1, pt]),
    ...sec(2, [1, ...str("env"), ...str("miss"), 0x00, 0]),
    ...sec(7, [1, ...str("t"), 0x00, 0]),
  ]);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(modBytes), {
    env: {
      miss: (addr) => (is64 ? BigInt(resolveMissFn(addr)) : Number(resolveMissFn(addr)) | 0),
    },
  });
  return inst.exports.t;
}

export function rewriteCallIndirect(
  wasmBytes,
  {
    lookupTableBase,
    lookupTableCapacity = 4096,
    fastCutoff = DEFAULT_FAST_CUTOFF,
    missHandlerSlot = 0,
    addressType,
  } = {},
) {
  if (!(wasmBytes instanceof Uint8Array) || wasmBytes.byteLength < 8) {
    throw new RangeError("invalid wasmBytes");
  }
  for (let i = 0; i < 8; i++) {
    if (wasmBytes[i] !== WASM_MAGIC[i]) {
      throw new Error("invalid Wasm magic/version header");
    }
  }
  if (!Number.isSafeInteger(Number(lookupTableBase)) || Number(lookupTableBase) < 0) {
    throw new RangeError(`invalid lookupTableBase: ${lookupTableBase}`);
  }
  if ((lookupTableCapacity & (lookupTableCapacity - 1)) !== 0 || lookupTableCapacity < 2) {
    throw new RangeError(`lookupTableCapacity must be a power of 2 >= 2 (got ${lookupTableCapacity})`);
  }

  const sections = [];
  let pos = 8;
  let alreadyInstrumented = false;
  while (pos < wasmBytes.length) {
    const id = wasmBytes[pos++];
    const [len, pPayload] = readLebU32(wasmBytes, pos);
    const payload = wasmBytes.subarray(pPayload, pPayload + len);
    pos = pPayload + len;
    if (id === 0) {
      const { name } = skipName(payload, 0);
      if (name === INSTRUMENTED_CUSTOM_SECTION) {
        alreadyInstrumented = true;
      }
    }
    sections.push({ id, payload });
  }

  if (alreadyInstrumented) {
    return {
      wasmBytes,
      alreadyInstrumented: true,
      rewrittenSites: 0,
      rewrittenFunctions: 0,
      totalFunctions: 0,
      resolveFuncIdx: -1,
      deltaMap: [],
    };
  }

  let numImportedFuncs = 0;
  let detectedMemory64 = null;

  for (const sec of sections) {
    if (sec.id === 2) {
      const [cnt, p0] = readLebU32(sec.payload, 0);
      let p = p0;
      for (let i = 0; i < cnt; i++) {
        p = skipName(sec.payload, p).pos;
        p = skipName(sec.payload, p).pos;
        const kind = sec.payload[p++];
        if (kind === 0x00) {
          numImportedFuncs++;
          p = skipLeb(sec.payload, p);
        } else if (kind === 0x01) {
          p++;
          p = skipLimits(sec.payload, p).pos;
        } else if (kind === 0x02) {
          const lim = skipLimits(sec.payload, p);
          detectedMemory64 = (lim.flags & 0x04) !== 0;
          p = lim.pos;
        } else if (kind === 0x03) {
          p += 2;
        } else if (kind === 0x04) {
          p++;
          p = skipLeb(sec.payload, p);
        }
      }
    } else if (sec.id === 5 && detectedMemory64 === null) {
      const [cnt, p0] = readLebU32(sec.payload, 0);
      if (cnt > 0) {
        const lim = skipLimits(sec.payload, p0);
        detectedMemory64 = (lim.flags & 0x04) !== 0;
      }
    }
  }

  const isMemory64 =
    addressType === "i64" ? true : addressType === "i32" ? false : Boolean(detectedMemory64);
  const ptrType = isMemory64 ? VALTYPE_I64 : VALTYPE_I32;

  let typeSec = sections.find((s) => s.id === 1);
  let resolveTypeIdx;
  if (typeSec) {
    const [oldCount, pRest] = readLebU32(typeSec.payload, 0);
    resolveTypeIdx = oldCount;
    const newCountLeb = encodeLebU32(oldCount + 1);
    const bodyRest = typeSec.payload.subarray(pRest);
    const addedType = [0x60, 0x01, ptrType, 0x01, ptrType];
    const newPayload = new Uint8Array(newCountLeb.length + bodyRest.length + addedType.length);
    newPayload.set(newCountLeb, 0);
    newPayload.set(bodyRest, newCountLeb.length);
    newPayload.set(addedType, newCountLeb.length + bodyRest.length);
    typeSec.payload = newPayload;
  } else {
    resolveTypeIdx = 0;
    sections.unshift({
      id: 1,
      payload: new Uint8Array([0x01, 0x60, 0x01, ptrType, 0x01, ptrType]),
    });
  }

  let funcSec = sections.find((s) => s.id === 3);
  let numDefinedFuncs = 0;
  if (funcSec) {
    const [oldCount, pRest] = readLebU32(funcSec.payload, 0);
    numDefinedFuncs = oldCount;
    const newCountLeb = encodeLebU32(oldCount + 1);
    const rest = funcSec.payload.subarray(pRest);
    const typeLeb = encodeLebU32(resolveTypeIdx);
    const newPayload = new Uint8Array(newCountLeb.length + rest.length + typeLeb.length);
    newPayload.set(newCountLeb, 0);
    newPayload.set(rest, newCountLeb.length);
    newPayload.set(typeLeb, newCountLeb.length + rest.length);
    funcSec.payload = newPayload;
  } else {
    const typeLeb = encodeLebU32(resolveTypeIdx);
    const newPayload = new Uint8Array([0x01, ...typeLeb]);
    const insertAt = sections.findIndex((s) => s.id > 3);
    sections.splice(insertAt === -1 ? sections.length : insertAt, 0, { id: 3, payload: newPayload });
  }

  const resolveFuncIdx = numImportedFuncs + numDefinedFuncs;
  const callResolveInstr = new Uint8Array([0x10, ...encodeLebU32(resolveFuncIdx)]);

  const deltaMap = [];
  let rewrittenSites = 0;
  let rewrittenFunctions = 0;
  const codeChunks = [];

  const codeSec = sections.find((s) => s.id === 10);
  if (codeSec) {
    const [bodyCount, p0] = readLebU32(codeSec.payload, 0);
    let p = p0;
    for (let f = 0; f < bodyCount; f++) {
      const [bodyLen, pBody] = readLebU32(codeSec.payload, p);
      const body = codeSec.payload.subarray(pBody, pBody + bodyLen);
      p = pBody + bodyLen;

      const instrStart = skipLocals(body);
      // Fast SIMD indexOf pre-filter: skip decoding functions that contain neither 0x11 nor 0x13!
      if (body.indexOf(0x11, instrStart) === -1 && body.indexOf(0x13, instrStart) === -1) {
        codeChunks.push(new Uint8Array(encodeLebU32(body.length)));
        codeChunks.push(body);
        continue;
      }

      const sites = findCallIndirectSites(body, instrStart);
      if (sites.length === 0) {
        codeChunks.push(new Uint8Array(encodeLebU32(body.length)));
        codeChunks.push(body);
      } else {
        rewrittenFunctions++;
        rewrittenSites += sites.length;
        const newBodyLen = body.length + sites.length * callResolveInstr.length;
        const newBody = new Uint8Array(newBodyLen);
        let srcOff = 0;
        let dstOff = 0;
        let cumulativeDelta = 0;
        for (const siteOff of sites) {
          const span = siteOff - srcOff;
          if (span > 0) {
            newBody.set(body.subarray(srcOff, siteOff), dstOff);
            dstOff += span;
          }
          newBody.set(callResolveInstr, dstOff);
          dstOff += callResolveInstr.length;
          cumulativeDelta += callResolveInstr.length;
          deltaMap.push({
            funcIndex: numImportedFuncs + f,
            origCodeOffset: siteOff,
            newCodeOffset: dstOff,
            delta: cumulativeDelta,
          });
          srcOff = siteOff;
        }
        if (srcOff < body.length) {
          newBody.set(body.subarray(srcOff), dstOff);
        }
        codeChunks.push(new Uint8Array(encodeLebU32(newBody.length)));
        codeChunks.push(newBody);
      }
    }
  }

  const resolverBody = buildResolverBody({
    isMemory64,
    lookupTableBase,
    lookupTableCapacity,
    fastCutoff,
    missHandlerSlot,
    resolveTypeIdx,
  });
  codeChunks.push(new Uint8Array(encodeLebU32(resolverBody.length)));
  codeChunks.push(resolverBody);

  const newBodyCountLeb = new Uint8Array(encodeLebU32(numDefinedFuncs + 1));
  let totalCodePayload = newBodyCountLeb.length;
  for (const ch of codeChunks) totalCodePayload += ch.length;
  const newCodePayload = new Uint8Array(totalCodePayload);
  let cOff = 0;
  newCodePayload.set(newBodyCountLeb, cOff);
  cOff += newBodyCountLeb.length;
  for (const ch of codeChunks) {
    newCodePayload.set(ch, cOff);
    cOff += ch.length;
  }

  if (codeSec) {
    codeSec.payload = newCodePayload;
  } else {
    const insertAt = sections.findIndex((s) => s.id > 10);
    sections.splice(insertAt === -1 ? sections.length : insertAt, 0, {
      id: 10,
      payload: newCodePayload,
    });
  }

  const nameRaw = new TextEncoder().encode(INSTRUMENTED_CUSTOM_SECTION);
  const nameLenLeb = encodeLebU32(nameRaw.length);
  const customPayload = new Uint8Array(nameLenLeb.length + nameRaw.length + 1);
  customPayload.set(nameLenLeb, 0);
  customPayload.set(nameRaw, nameLenLeb.length);
  customPayload[nameLenLeb.length + nameRaw.length] = 2; // version 2 (fib + peeled probe0)
  sections.push({ id: 0, payload: customPayload });

  const encodedSections = sections.map((s) => encodeSection(s.id, s.payload));
  let totalSize = WASM_MAGIC.length;
  for (const es of encodedSections) totalSize += es.length;
  const out = new Uint8Array(totalSize);
  out.set(WASM_MAGIC, 0);
  let outPos = WASM_MAGIC.length;
  for (const es of encodedSections) {
    out.set(es, outPos);
    outPos += es.length;
  }

  return {
    wasmBytes: out,
    alreadyInstrumented: false,
    rewrittenSites,
    rewrittenFunctions,
    totalFunctions: numDefinedFuncs + 1,
    resolveFuncIdx,
    deltaMap,
  };
}

export function remapCodeOffset(deltaMap, funcIndex, newCodeOffset) {
  let delta = 0;
  let lo = 0;
  let hi = deltaMap.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = deltaMap[mid];
    if (entry.funcIndex < funcIndex) {
      lo = mid + 1;
    } else if (entry.funcIndex > funcIndex) {
      hi = mid - 1;
    } else if (entry.newCodeOffset <= newCodeOffset) {
      delta = entry.delta;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return newCodeOffset - delta;
}
