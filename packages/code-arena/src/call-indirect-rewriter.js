// SPDX-License-Identifier: MIT
import { DEFAULT_FAST_CUTOFF } from "./exec-lookup-table.js";

export const INSTRUMENTED_CUSTOM_SECTION = "wasys.exec_mem_instrumented";
export const LOOKUP_MEMORY_IMPORT_MODULE = "env";
export const LOOKUP_MEMORY_IMPORT_NAME = "__wasys_exec_lookup_mem";
export const AUTO_EXPORTED_TABLE_NAME = "__wasys_exec_table";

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

function writeLebU32(buf, pos, n) {
  let v = n >>> 0;
  let p = pos;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    buf[p++] = b;
  } while (v !== 0);
  return p;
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

function encodeLebS32(value) {
  let v = Number(value) | 0;
  const out = [];
  while (true) {
    let b = v & 0x7f;
    v >>= 7;
    const done = (v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0);
    if (!done) b |= 0x80;
    out.push(b);
    if (done) break;
  }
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
  const pMinStart = pos;
  pos = skipLeb(bytes, pos); // min
  const min = pos - pMinStart <= 5 ? readLebU32(bytes, pMinStart)[0] : 0;
  if ((flags & 0x01) !== 0) pos = skipLeb(bytes, pos); // max
  return { flags, min, pos };
}

function skipName(bytes, pos) {
  const [len, next] = readLebU32(bytes, pos);
  return { name: new TextDecoder().decode(bytes.subarray(next, next + len)), pos: next + len };
}

function lebU32Len(n) {
  let v = n >>> 0;
  let len = 1;
  while ((v >>>= 7) !== 0) len++;
  return len;
}

function sectionOrder(id) {
  // Wasm DataCount (section 12) must appear strictly before Code (10) and after Element (9).
  return id === 12 ? 9.5 : id;
}

function findSectionInsertIndex(sections, targetId) {
  const targetOrd = sectionOrder(targetId);
  return sections.findIndex((s) => s.id !== 0 && sectionOrder(s.id) > targetOrd);
}

function skipMemArg(bytes, pos) {
  const [align, p1] = readLebU32(bytes, pos); // align (bit 0x40 => multi-memory index follows)
  let p = (align & 0x40) !== 0 ? skipLeb(bytes, p1) : p1;
  return skipLeb(bytes, p); // offset
}

function skipValType(bytes, pos) {
  const b = bytes[pos++];
  if (b === 0x63 || b === 0x64) {
    return skipLeb(bytes, pos); // (ref null ht) / (ref ht)
  }
  return pos;
}

function skipFieldType(bytes, pos) {
  const b = bytes[pos];
  const pNext = b === 0x78 || b === 0x77 ? pos + 1 : skipValType(bytes, pos);
  return pNext + 1; // mutability byte
}

function skipSubType(bytes, pos) {
  let p = pos;
  let tag = bytes[p];
  if (tag === 0x50 || tag === 0x4f) {
    p++;
    const [superCnt, p1] = readLebU32(bytes, p);
    p = p1;
    for (let i = 0; i < superCnt; i++) p = skipLeb(bytes, p);
    tag = bytes[p];
  }
  p++;
  if (tag === 0x60) {
    const [pCnt, p1] = readLebU32(bytes, p);
    p = p1;
    for (let i = 0; i < pCnt; i++) p = skipValType(bytes, p);
    const [rCnt, p2] = readLebU32(bytes, p);
    p = p2;
    for (let i = 0; i < rCnt; i++) p = skipValType(bytes, p);
    return { pos: p, paramCount: pCnt };
  }
  if (tag === 0x5f) {
    const [fCnt, p1] = readLebU32(bytes, p);
    p = p1;
    for (let i = 0; i < fCnt; i++) p = skipFieldType(bytes, p);
    return { pos: p, paramCount: 0 };
  }
  if (tag === 0x5e) {
    return { pos: skipFieldType(bytes, p), paramCount: 0 };
  }
  throw new Error(`unsupported Wasm type constructor 0x${tag.toString(16)}`);
}

function countDefinedTypes(payload) {
  const [groupCount, p0] = readLebU32(payload, 0);
  let p = p0;
  let totalTypes = 0;
  const paramCounts = [];
  for (let i = 0; i < groupCount; i++) {
    if (payload[p] === 0x4e) {
      p++;
      const [recLen, p1] = readLebU32(payload, p);
      p = p1;
      for (let j = 0; j < recLen; j++) {
        const sub = skipSubType(payload, p);
        p = sub.pos;
        paramCounts.push(sub.paramCount);
        totalTypes++;
      }
    } else {
      const sub = skipSubType(payload, p);
      p = sub.pos;
      paramCounts.push(sub.paramCount);
      totalTypes++;
    }
  }
  return { groupCount, totalTypes, bodyOffset: p0, paramCounts };
}

function skipBlockType(bytes, pos) {
  const bt = bytes[pos];
  if (bt === 0x40) return pos + 1;
  if (bt === 0x63 || bt === 0x64) return skipLeb(bytes, pos + 1);
  if (
    bt === 0x7f || bt === 0x7e || bt === 0x7d || bt === 0x7c || bt === 0x7b ||
    bt === 0x70 || bt === 0x6f || bt === 0x6e || bt === 0x6d || bt === 0x6c ||
    bt === 0x6b || bt === 0x6a || bt === 0x69 || bt === 0x73 || bt === 0x72 ||
    bt === 0x71
  ) {
    return pos + 1;
  }
  return skipLeb(bytes, pos);
}

export function findCallIndirectSites(body, startPos, targetTables = null) {
  const tableSet =
    targetTables instanceof Set
      ? targetTables
      : Array.isArray(targetTables)
        ? new Set(targetTables)
        : null;
  const sites = [];
  let pos = startPos;
  let depth = 1;

  while (pos < body.length && depth > 0) {
    const instrOff = pos;
    const op = body[pos++];

    if (op === 0x02 || op === 0x03 || op === 0x04 || op === 0x06) {
      pos = skipBlockType(body, pos);
      depth++;
    } else if (op === 0x1f) {
      // try_table: blocktype, vec(catch_clause)
      pos = skipBlockType(body, pos);
      const [catchCount, p1] = readLebU32(body, pos);
      pos = p1;
      for (let i = 0; i < catchCount; i++) {
        const kind = body[pos++];
        if (kind === 0x00 || kind === 0x01) {
          pos = skipLeb(body, pos); // tagIdx
        }
        pos = skipLeb(body, pos); // labelIdx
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
               op === 0x14 || op === 0x15 || op === 0x20 || op === 0x21 || op === 0x22 ||
               op === 0x23 || op === 0x24 || op === 0x25 || op === 0x26 || op === 0xd0 ||
               op === 0xd2 || op === 0xd5 || op === 0xd6) {
      pos = skipLeb(body, pos);
    } else if (op === 0x0e) {
      const [cnt, p1] = readLebU32(body, pos);
      pos = p1;
      for (let i = 0; i <= cnt; i++) pos = skipLeb(body, pos);
    } else if (op === 0x11 || op === 0x13) {
      pos = skipLeb(body, pos);
      const [tableIdx, p2] = readLebU32(body, pos);
      pos = p2;
      if (tableSet ? tableSet.has(tableIdx) : tableIdx === 0) {
        sites.push(instrOff);
      }
    } else if (op === 0x1c) {
      const [cnt, p1] = readLebU32(body, pos);
      pos = p1;
      for (let i = 0; i < cnt; i++) pos = skipValType(body, pos);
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
    } else if (op === 0xfb) {
      // WasmGC instructions
      const [sub, p1] = readLebU32(body, pos);
      pos = p1;
      if (
        sub === 0x00 || sub === 0x01 || sub === 0x06 || sub === 0x07 ||
        sub === 0x0b || sub === 0x0c || sub === 0x0d || sub === 0x0e ||
        sub === 0x10 || (sub >= 0x14 && sub <= 0x17)
      ) {
        pos = skipLeb(body, pos);
      } else if (
        (sub >= 0x02 && sub <= 0x05) || sub === 0x08 || sub === 0x09 ||
        sub === 0x0a || (sub >= 0x11 && sub <= 0x13)
      ) {
        pos = skipLeb(body, pos);
        pos = skipLeb(body, pos);
      } else if (sub === 0x18 || sub === 0x19) {
        pos += 1; // cast flags
        pos = skipLeb(body, pos); // labelIdx
        pos = skipLeb(body, pos); // heapType 1
        pos = skipLeb(body, pos); // heapType 2
      }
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

function parseLocals(body) {
  const [groupCount, p0] = readLebU32(body, 0);
  let pos = p0;
  let bodyLocalCount = 0;
  for (let i = 0; i < groupCount; i++) {
    const [cnt, p1] = readLebU32(body, pos);
    bodyLocalCount += cnt;
    pos = skipValType(body, p1);
  }
  return { groupCount, bodyLocalCount, bodyHeaderLen: pos, groupsStart: p0 };
}

function skipLocals(body) {
  return parseLocals(body).bodyHeaderLen;
}

function makeCutoffOperand({
  isTable64,
  isLookupMem64,
  lookupMemIdx,
  lookupTableBase,
  lookupTableCapacity,
  fastCutoff,
  dynamicFastCutoff,
}) {
  const tablePtrConst = (val) => (isTable64 ? [0x42, ...encodeLebS64(val)] : [0x41, ...encodeLebS32(val)]);
  const tablePtrFromI64 = isTable64 ? [] : [0xa7];
  if (!dynamicFastCutoff) return tablePtrConst(fastCutoff);
  const cutoffOffBig = BigInt(lookupTableBase) + BigInt(lookupTableCapacity) * 16n;
  return lookupMemIdx > 0
    ? [0x41, 0x00, 0x29, 0x43, ...encodeLebU32(lookupMemIdx), ...encodeLebU32(Number(cutoffOffBig)), ...tablePtrFromI64]
    : [...(isLookupMem64 ? [0x42, 0x00] : [0x41, 0x00]), 0x29, 0x03, ...encodeLebU64(cutoffOffBig), ...tablePtrFromI64];
}

function buildFastStubBody({
  isTable64,
  isLookupMem64,
  lookupMemIdx,
  lookupTableBase,
  lookupTableCapacity,
  fastCutoff,
  dynamicFastCutoff = false,
  resolveSlowIdx,
}) {
  const tablePtrLtU = isTable64 ? 0x54 : 0x49;
  const cutoffOperand = makeCutoffOperand({
    isTable64,
    isLookupMem64,
    lookupMemIdx,
    lookupTableBase,
    lookupTableCapacity,
    fastCutoff,
    dynamicFastCutoff,
  });
  return new Uint8Array([
    0x00, // 0 locals
    0x20, 0x00,
    ...cutoffOperand,
    tablePtrLtU,
    0x04, 0x40,
      0x20, 0x00,
      0x0f,
    0x0b,
    0x20, 0x00,
    0x12, ...encodeLebU32(resolveSlowIdx), // return_call $resolve_slow
    0x0b,
  ]);
}

/**
 * Peak-performance `$__wasys_resolve_fn_ptr(p: ptrType) -> ptrType`:
 *  1. Optional fast path: `if (p < fastCutoff) return p;` (omitted when split into resolve_fast)
 *  2. Fibonacci multiplicative hash: `idx = (u64(p) * FIB_MULT_64) >> (64 - log2Cap)`
 *  3. Folded memarg.offset + peeled Probe #0 outside loop (zero loop/step init on hit!)
 *  4. Cold linear probe loop (1..63) + optional `missHandlerSlot` fallback via `call_indirect`
 */
function buildResolverBody({
  isTable64,
  isLookupMem64,
  lookupMemIdx,
  lookupTableBase,
  lookupTableCapacity,
  fastCutoff,
  dynamicFastCutoff = false,
  skipFastPath = false,
  missHandlerSlot,
  resolveTypeIdx,
}) {
  const log2Cap = Math.log2(lookupTableCapacity) | 0;
  const shift = 64 - log2Cap;
  const mask = BigInt(lookupTableCapacity - 1);
  const baseBig = BigInt(lookupTableBase);

  const loadKeyInstr = lookupMemIdx > 0
    ? [0x29, 0x43, ...encodeLebU32(lookupMemIdx), ...encodeLebU32(Number(baseBig))]
    : [0x29, 0x03, ...encodeLebU64(baseBig)];
  const loadValInstr = lookupMemIdx > 0
    ? [0x29, 0x43, ...encodeLebU32(lookupMemIdx), ...encodeLebU32(Number(baseBig + 8n))]
    : [0x29, 0x03, ...encodeLebU64(baseBig + 8n)];

  const tablePtrConst = (val) => (isTable64 ? [0x42, ...encodeLebS64(val)] : [0x41, ...encodeLebS32(val)]);
  const tablePtrLtU = isTable64 ? 0x54 : 0x49;
  const tablePtrFromI64 = isTable64 ? [] : [0xa7];
  const i64FromTablePtr = isTable64 ? [] : [0xad];
  const tablePtrType = isTable64 ? VALTYPE_I64 : VALTYPE_I32;

  const lookupPtrFromI64 = isLookupMem64 ? [] : [0xa7];
  const lookupPtrType = isLookupMem64 ? VALTYPE_I64 : VALTYPE_I32;

  const fastPathBlock = skipFastPath
    ? []
    : [
        0x20, 0x00,
        ...makeCutoffOperand({
          isTable64,
          isLookupMem64,
          lookupMemIdx,
          lookupTableBase,
          lookupTableCapacity,
          fastCutoff,
          dynamicFastCutoff,
        }),
        tablePtrLtU,
        0x04, 0x40,
          0x20, 0x00,
          0x0f,
        0x0b,
      ];

  const missReturn = missHandlerSlot > 0
    ? [
        0x20, 0x00,
        ...tablePtrConst(missHandlerSlot),
        0x11, ...encodeLebU32(resolveTypeIdx), 0x00,
        0x0f,
      ]
    : [0x20, 0x00, 0x0f];

  // Locals:
  //   0: param $p (tablePtrType)
  //   1: $p64 (i64)
  //   2: $idx (i64)
  //   3: $off (lookupPtrType)
  //   4: $k (i64)
  //   5: $step (i32)
  const out = [
    0x04,
    0x02, VALTYPE_I64,
    0x01, lookupPtrType,
    0x01, VALTYPE_I64,
    0x01, VALTYPE_I32,

    // 1. Fast path (when not split)
    ...fastPathBlock,

    // 2. Fibonacci hash + peeled Probe #0
    0x20, 0x00,
    ...i64FromTablePtr,
    0x22, 0x01, // tee $p64
    0x42, ...encodeLebS64(FIB_MULT_SIGNED),
    0x7e, // i64.mul
    0x42, ...encodeLebS64(shift),
    0x88, // i64.shr_u
    0x22, 0x02, // tee $idx

    // $off = lookupPtr($idx << 4)
    0x42, 0x04,
    0x86, // i64.shl
    ...lookupPtrFromI64,
    0x22, 0x03, // tee $off

    // $k = i64.load mem=lookupMemIdx offset=BASE ($off)
    ...loadKeyInstr,
    0x22, 0x04, // tee $k

    // Probe #0 hit: if ($k == $p64) return tablePtr(i64.load mem=lookupMemIdx offset=BASE+8 ($off))
    0x20, 0x01,
    0x51, // i64.eq
    0x04, 0x40,
      0x20, 0x03,
      ...loadValInstr,
      ...tablePtrFromI64,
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

      // $off = lookupPtr($idx << 4)
      0x42, 0x04,
      0x86,
      ...lookupPtrFromI64,
      0x22, 0x03,

      // $k = i64.load mem=lookupMemIdx offset=BASE ($off)
      ...loadKeyInstr,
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
        ...loadValInstr,
        ...tablePtrFromI64,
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
      miss: (addr) => {
        const unsignedAddr = is64 ? BigInt.asUintN(64, addr) : BigInt(addr >>> 0);
        const resolved = resolveMissFn(unsignedAddr);
        return is64 ? BigInt.asUintN(64, BigInt(resolved)) : Number(resolved) | 0;
      },
    },
  });
  return inst.exports.t;
}

export function rewriteCallIndirect(
  wasmBytes,
  {
    lookupTableBase = 0,
    lookupTableCapacity = 4096,
    fastCutoff = DEFAULT_FAST_CUTOFF,
    dynamicFastCutoff = false,
    splitSlowPath = true,
    inlineFastCheck = false,
    targetTables = [0],
    missHandlerSlot = 0,
    lookupMemoryMode = "mem0",
    lookupMemoryImportModule = LOOKUP_MEMORY_IMPORT_MODULE,
    prepareTableForExec = false,
    addressType,
    tableAddressType,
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
  if (lookupMemoryMode !== "mem0" && lookupMemoryMode !== "multi-memory") {
    throw new RangeError(`invalid lookupMemoryMode: ${lookupMemoryMode}`);
  }
  if (lookupMemoryMode === "mem0") {
    if (!Number.isSafeInteger(Number(lookupTableBase)) || Number(lookupTableBase) < 0) {
      throw new RangeError(`invalid lookupTableBase: ${lookupTableBase}`);
    }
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
      resolveSlowFuncIdx: -1,
      deltaMap: [],
      lookupMemoryMode,
      lookupMemIdx: lookupMemoryMode === "multi-memory" ? 1 : 0,
      isMemory64: addressType === "i64",
      isTable64: tableAddressType ? tableAddressType === "i64" : addressType === "i64",
      exportedTableName: null,
      tableUnlocked: false,
      dynamicFastCutoff: Boolean(dynamicFastCutoff),
      splitSlowPath: Boolean(splitSlowPath),
      inlineFastCheck: Boolean(inlineFastCheck),
      missHandlerSlot: 0,
      table0InitialSize: 0,
      lookupMemoryImportModule,
    };
  }

  let numImportedFuncs = 0;
  let importedTableCount = 0;
  let definedTableCount = 0;
  let importedMemoryCount = 0;
  let definedMemoryCount = 0;
  let detectedMemory64 = null;
  let detectedTable64 = null;
  let table0InitialSize = null;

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
          importedTableCount++;
          p = skipValType(sec.payload, p); // elemType
          const lim = skipLimits(sec.payload, p);
          if (detectedTable64 === null) {
            detectedTable64 = (lim.flags & 0x04) !== 0;
          }
          if (table0InitialSize === null) {
            table0InitialSize = lim.min;
          }
          p = lim.pos;
        } else if (kind === 0x02) {
          importedMemoryCount++;
          const lim = skipLimits(sec.payload, p);
          if (detectedMemory64 === null) {
            detectedMemory64 = (lim.flags & 0x04) !== 0;
          }
          p = lim.pos;
        } else if (kind === 0x03) {
          p = skipValType(sec.payload, p);
          p++; // mutability
        } else if (kind === 0x04) {
          p++;
          p = skipLeb(sec.payload, p);
        }
      }
    } else if (sec.id === 4) {
      const [cnt, p0] = readLebU32(sec.payload, 0);
      definedTableCount = cnt;
      if (cnt > 0 && (detectedTable64 === null || table0InitialSize === null)) {
        let p = p0;
        if (sec.payload[p] === 0x40 && sec.payload[p + 1] === 0x00) {
          p = skipValType(sec.payload, p + 2);
        } else {
          p = skipValType(sec.payload, p);
        }
        const lim = skipLimits(sec.payload, p);
        if (detectedTable64 === null) detectedTable64 = (lim.flags & 0x04) !== 0;
        if (table0InitialSize === null) table0InitialSize = lim.min;
      }
    } else if (sec.id === 5) {
      const [cnt, p0] = readLebU32(sec.payload, 0);
      definedMemoryCount = cnt;
      if (cnt > 0 && detectedMemory64 === null) {
        const lim = skipLimits(sec.payload, p0);
        detectedMemory64 = (lim.flags & 0x04) !== 0;
      }
    }
  }

  let exportedTableName = null;
  let tableUnlocked = false;
  if (prepareTableForExec) {
    const exportSec = sections.find((s) => s.id === 7);
    if (exportSec) {
      const [cnt, p0] = readLebU32(exportSec.payload, 0);
      let p = p0;
      for (let i = 0; i < cnt; i++) {
        const n = skipName(exportSec.payload, p);
        p = n.pos;
        const kind = exportSec.payload[p++];
        const [idx, pNext] = readLebU32(exportSec.payload, p);
        p = pNext;
        if (kind === 0x01 && idx === 0 && exportedTableName === null) {
          exportedTableName = n.name;
        }
      }
    }

    if (importedTableCount === 0) {
      const tableSec = sections.find((s) => s.id === 4);
      if (tableSec) {
        const [cnt, p0] = readLebU32(tableSec.payload, 0);
        if (cnt > 0) {
          const pElem =
            tableSec.payload[p0] === 0x40 && tableSec.payload[p0 + 1] === 0x00
              ? skipValType(tableSec.payload, p0 + 2)
              : skipValType(tableSec.payload, p0);
          const lim = skipLimits(tableSec.payload, pElem);
          if ((lim.flags & 0x01) !== 0) {
            const pMinStart = pElem + 1;
            const pMinEnd = skipLeb(tableSec.payload, pMinStart);
            const before = tableSec.payload.subarray(0, pElem);
            const minSlice = tableSec.payload.subarray(pMinStart, pMinEnd);
            const after = tableSec.payload.subarray(lim.pos);
            const nextPayload = new Uint8Array(before.length + 1 + minSlice.length + after.length);
            nextPayload.set(before, 0);
            nextPayload[before.length] = lim.flags & ~0x01;
            nextPayload.set(minSlice, before.length + 1);
            nextPayload.set(after, before.length + 1 + minSlice.length);
            tableSec.payload = nextPayload;
            tableUnlocked = true;
          }
        }
      }

      if (!exportedTableName && tableSec) {
        const tNameBytes = new TextEncoder().encode(AUTO_EXPORTED_TABLE_NAME);
        const exportEntry = new Uint8Array([
          ...encodeLebU32(tNameBytes.length),
          ...tNameBytes,
          0x01,
          0x00,
        ]);
        if (exportSec) {
          const [oldCount, pRest] = readLebU32(exportSec.payload, 0);
          const newCountLeb = encodeLebU32(oldCount + 1);
          const rest = exportSec.payload.subarray(pRest);
          const nextPayload = new Uint8Array(newCountLeb.length + rest.length + exportEntry.length);
          nextPayload.set(newCountLeb, 0);
          nextPayload.set(rest, newCountLeb.length);
          nextPayload.set(exportEntry, newCountLeb.length + rest.length);
          exportSec.payload = nextPayload;
        } else {
          const nextPayload = new Uint8Array(1 + exportEntry.length);
          nextPayload[0] = 1;
          nextPayload.set(exportEntry, 1);
          const insertAt = findSectionInsertIndex(sections, 7);
          sections.splice(insertAt === -1 ? sections.length : insertAt, 0, { id: 7, payload: nextPayload });
        }
        exportedTableName = AUTO_EXPORTED_TABLE_NAME;
      }
    }
  }

  const isMemory64 =
    addressType === "i64" ? true : addressType === "i32" ? false : Boolean(detectedMemory64);
  const isTable64 =
    tableAddressType === "i64"
      ? true
      : tableAddressType === "i32"
        ? false
        : addressType === "i64"
          ? true
          : addressType === "i32"
            ? false
            : detectedTable64 !== null
              ? detectedTable64
              : isMemory64;
  const tablePtrType = isTable64 ? VALTYPE_I64 : VALTYPE_I32;

  let lookupMemIdx = 0;
  let isLookupMem64 = isMemory64;
  let effectiveLookupBase = Number(lookupTableBase);

  if (lookupMemoryMode === "multi-memory") {
    if (definedMemoryCount > 0) {
      throw new Error(
        "multi-memory mode cannot append a memory import when the module defines memories in Memory section",
      );
    }
    lookupMemIdx = importedMemoryCount; // typically 1
    isLookupMem64 = false; // private 32-bit WebAssembly.Memory
    effectiveLookupBase = 0;

    const modNameBytes = new TextEncoder().encode(lookupMemoryImportModule);
    const fldNameBytes = new TextEncoder().encode(LOOKUP_MEMORY_IMPORT_NAME);
    const minPages = Math.max(1, Math.ceil((lookupTableCapacity * 16 + 8) / 65536));
    const memImportEntry = new Uint8Array([
      ...encodeLebU32(modNameBytes.length),
      ...modNameBytes,
      ...encodeLebU32(fldNameBytes.length),
      ...fldNameBytes,
      0x02,
      0x00,
      ...encodeLebU32(minPages),
    ]);

    const importSec = sections.find((s) => s.id === 2);
    if (importSec) {
      const [oldCount, pRest] = readLebU32(importSec.payload, 0);
      const newCountLeb = encodeLebU32(oldCount + 1);
      const rest = importSec.payload.subarray(pRest);
      const newPayload = new Uint8Array(newCountLeb.length + rest.length + memImportEntry.length);
      newPayload.set(newCountLeb, 0);
      newPayload.set(rest, newCountLeb.length);
      newPayload.set(memImportEntry, newCountLeb.length + rest.length);
      importSec.payload = newPayload;
    } else {
      const newPayload = new Uint8Array(1 + memImportEntry.length);
      newPayload[0] = 1;
      newPayload.set(memImportEntry, 1);
      const insertAt = findSectionInsertIndex(sections, 2);
      sections.splice(insertAt === -1 ? sections.length : insertAt, 0, { id: 2, payload: newPayload });
    }
  }

  let typeSec = sections.find((s) => s.id === 1);
  let resolveTypeIdx;
  let typeParamCounts = [];
  if (typeSec) {
    const { groupCount, totalTypes, bodyOffset, paramCounts } = countDefinedTypes(typeSec.payload);
    typeParamCounts = paramCounts;
    resolveTypeIdx = totalTypes;
    const newCountLeb = encodeLebU32(groupCount + 1);
    const bodyRest = typeSec.payload.subarray(bodyOffset);
    const addedType = [0x60, 0x01, tablePtrType, 0x01, tablePtrType];
    const newPayload = new Uint8Array(newCountLeb.length + bodyRest.length + addedType.length);
    newPayload.set(newCountLeb, 0);
    newPayload.set(bodyRest, newCountLeb.length);
    newPayload.set(addedType, newCountLeb.length + bodyRest.length);
    typeSec.payload = newPayload;
  } else {
    resolveTypeIdx = 0;
    sections.unshift({
      id: 1,
      payload: new Uint8Array([0x01, 0x60, 0x01, tablePtrType, 0x01, tablePtrType]),
    });
  }

  const useInlineFastCheck = Boolean(inlineFastCheck);
  const useSplitSlowPath = !useInlineFastCheck && Boolean(splitSlowPath);
  const addedFuncCount = useSplitSlowPath ? 2 : 1;
  let funcSec = sections.find((s) => s.id === 3);
  let numDefinedFuncs = 0;
  const funcTypeIndices = [];
  if (funcSec) {
    const [oldCount, pRest] = readLebU32(funcSec.payload, 0);
    numDefinedFuncs = oldCount;
    if (useInlineFastCheck) {
      let fp = pRest;
      for (let i = 0; i < oldCount; i++) {
        const [tIdx, fpNext] = readLebU32(funcSec.payload, fp);
        funcTypeIndices.push(tIdx);
        fp = fpNext;
      }
    }
    const newCountLeb = encodeLebU32(oldCount + addedFuncCount);
    const rest = funcSec.payload.subarray(pRest);
    const typeLeb = encodeLebU32(resolveTypeIdx);
    const newPayload = new Uint8Array(newCountLeb.length + rest.length + typeLeb.length * addedFuncCount);
    newPayload.set(newCountLeb, 0);
    newPayload.set(rest, newCountLeb.length);
    let tOff = newCountLeb.length + rest.length;
    for (let k = 0; k < addedFuncCount; k++) {
      newPayload.set(typeLeb, tOff);
      tOff += typeLeb.length;
    }
    funcSec.payload = newPayload;
  } else {
    const typeLeb = encodeLebU32(resolveTypeIdx);
    const newPayload = new Uint8Array(1 + typeLeb.length * addedFuncCount);
    newPayload[0] = addedFuncCount;
    let tOff = 1;
    for (let k = 0; k < addedFuncCount; k++) {
      newPayload.set(typeLeb, tOff);
      tOff += typeLeb.length;
    }
    const insertAt = findSectionInsertIndex(sections, 3);
    sections.splice(insertAt === -1 ? sections.length : insertAt, 0, { id: 3, payload: newPayload });
  }

  const resolveFuncIdx = numImportedFuncs + numDefinedFuncs;
  const resolveSlowFuncIdx = useSplitSlowPath
    ? resolveFuncIdx + 1
    : useInlineFastCheck
      ? resolveFuncIdx
      : -1;
  const callResolveInstr = new Uint8Array([0x10, ...encodeLebU32(resolveFuncIdx)]);
  const targetTableSet = new Set(Array.isArray(targetTables) ? targetTables : [0]);

  const deltaMap = [];
  let rewrittenSites = 0;
  let rewrittenFunctions = 0;

  const hasTable = importedTableCount > 0 || definedTableCount > 0;
  const effectiveMissHandlerSlot = !hasTable
    ? 0
    : missHandlerSlot === "auto"
      ? Math.max(1, table0InitialSize ?? 1)
      : Number(missHandlerSlot) || 0;

  const fastStubBody = useSplitSlowPath
    ? buildFastStubBody({
        isTable64,
        isLookupMem64,
        lookupMemIdx,
        lookupTableBase: effectiveLookupBase,
        lookupTableCapacity,
        fastCutoff,
        dynamicFastCutoff: Boolean(dynamicFastCutoff),
        resolveSlowIdx: resolveSlowFuncIdx,
      })
    : null;
  const resolverBody = buildResolverBody({
    isTable64,
    isLookupMem64,
    lookupMemIdx,
    lookupTableBase: effectiveLookupBase,
    lookupTableCapacity,
    fastCutoff,
    dynamicFastCutoff: Boolean(dynamicFastCutoff),
    skipFastPath: useSplitSlowPath || useInlineFastCheck,
    missHandlerSlot: effectiveMissHandlerSlot,
    resolveTypeIdx,
  });

  const inlineCutoffOperand = useInlineFastCheck
    ? makeCutoffOperand({
        isTable64,
        isLookupMem64,
        lookupMemIdx,
        lookupTableBase: effectiveLookupBase,
        lookupTableCapacity,
        fastCutoff,
        dynamicFastCutoff: Boolean(dynamicFastCutoff),
      })
    : null;
  const inlineTablePtrGeU = isTable64 ? 0x5a : 0x4f; // i64.ge_u / i32.ge_u

  const codeSec = sections.find((s) => s.id === 10);
  const origCodeLen = codeSec ? codeSec.payload.length : 0;
  const extraCodeLen = (fastStubBody ? fastStubBody.length + 5 : 0) + resolverBody.length + 1024;
  let codeBuf = new Uint8Array(Math.max(4096, Math.ceil(origCodeLen * 1.08) + extraCodeLen));
  let codePos = writeLebU32(codeBuf, 0, numDefinedFuncs + addedFuncCount);

  const ensureCodeCap = (extra) => {
    if (codePos + extra <= codeBuf.length) return;
    let nextLen = codeBuf.length * 2;
    while (nextLen < codePos + extra) nextLen *= 2;
    const next = new Uint8Array(nextLen);
    next.set(codeBuf.subarray(0, codePos), 0);
    codeBuf = next;
  };

  if (codeSec) {
    const payload = codeSec.payload;
    const [bodyCount, p0] = readLebU32(payload, 0);
    let p = p0;
    let runStart = p0;
    let runEnd = p0;

    for (let f = 0; f < bodyCount; f++) {
      const funcStart = p;
      const [bodyLen, pBody] = readLebU32(payload, p);
      const body = payload.subarray(pBody, pBody + bodyLen);
      p = pBody + bodyLen;

      const localsInfo = parseLocals(body);
      const instrStart = localsInfo.bodyHeaderLen;
      if (body.indexOf(0x11, instrStart) === -1 && body.indexOf(0x13, instrStart) === -1) {
        runEnd = p;
        continue;
      }

      const sites = findCallIndirectSites(body, instrStart, targetTableSet);
      if (sites.length === 0) {
        runEnd = p;
        continue;
      }

      if (runEnd > runStart) {
        const runLen = runEnd - runStart;
        ensureCodeCap(runLen);
        codeBuf.set(payload.subarray(runStart, runEnd), codePos);
        codePos += runLen;
      }

      rewrittenFunctions++;
      rewrittenSites += sites.length;

      if (useInlineFastCheck) {
        const numParams = typeParamCounts[funcTypeIndices[f]] ?? 0;
        const tmpLocalIdx = numParams + localsInfo.bodyLocalCount;
        const tmpLeb = encodeLebU32(tmpLocalIdx);
        const inlineSeq = new Uint8Array([
          0x22, ...tmpLeb,
          ...inlineCutoffOperand,
          inlineTablePtrGeU,
          0x04, 0x40,
            0x20, ...tmpLeb,
            ...callResolveInstr,
            0x21, ...tmpLeb,
          0x0b,
          0x20, ...tmpLeb,
        ]);
        const newGroupCntLeb = encodeLebU32(localsInfo.groupCount + 1);
        const existingGroups = body.subarray(localsInfo.groupsStart, localsInfo.bodyHeaderLen);
        const newHeaderLen = newGroupCntLeb.length + existingGroups.length + 2;
        const headerDelta = newHeaderLen - localsInfo.bodyHeaderLen;
        const newBodyLen = body.length + headerDelta + sites.length * inlineSeq.length;
        ensureCodeCap(5 + newBodyLen);
        codePos = writeLebU32(codeBuf, codePos, newBodyLen);

        codeBuf.set(newGroupCntLeb, codePos);
        codePos += newGroupCntLeb.length;
        if (existingGroups.length > 0) {
          codeBuf.set(existingGroups, codePos);
          codePos += existingGroups.length;
        }
        codeBuf[codePos++] = 0x01;
        codeBuf[codePos++] = tablePtrType;

        if (headerDelta !== 0) {
          deltaMap.push({
            funcIndex: numImportedFuncs + f,
            origCodeOffset: localsInfo.bodyHeaderLen,
            newCodeOffset: newHeaderLen,
            delta: headerDelta,
          });
        }

        let srcOff = localsInfo.bodyHeaderLen;
        let dstOff = newHeaderLen;
        let cumulativeDelta = headerDelta;
        for (const siteOff of sites) {
          const span = siteOff - srcOff;
          if (span > 0) {
            codeBuf.set(body.subarray(srcOff, siteOff), codePos);
            codePos += span;
            dstOff += span;
          }
          codeBuf.set(inlineSeq, codePos);
          codePos += inlineSeq.length;
          dstOff += inlineSeq.length;
          cumulativeDelta += inlineSeq.length;
          deltaMap.push({
            funcIndex: numImportedFuncs + f,
            origCodeOffset: siteOff,
            newCodeOffset: dstOff,
            delta: cumulativeDelta,
          });
          srcOff = siteOff;
        }
        if (srcOff < body.length) {
          const tailLen = body.length - srcOff;
          codeBuf.set(body.subarray(srcOff), codePos);
          codePos += tailLen;
        }
      } else {
        const newBodyLen = body.length + sites.length * callResolveInstr.length;
        ensureCodeCap(5 + newBodyLen);
        codePos = writeLebU32(codeBuf, codePos, newBodyLen);

        let srcOff = 0;
        let dstOff = 0;
        let cumulativeDelta = 0;
        for (const siteOff of sites) {
          const span = siteOff - srcOff;
          if (span > 0) {
            codeBuf.set(body.subarray(srcOff, siteOff), codePos);
            codePos += span;
            dstOff += span;
          }
          codeBuf.set(callResolveInstr, codePos);
          codePos += callResolveInstr.length;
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
          const tailLen = body.length - srcOff;
          codeBuf.set(body.subarray(srcOff), codePos);
          codePos += tailLen;
        }
      }

      runStart = p;
      runEnd = p;
    }

    if (runEnd > runStart) {
      const runLen = runEnd - runStart;
      ensureCodeCap(runLen);
      codeBuf.set(payload.subarray(runStart, runEnd), codePos);
      codePos += runLen;
    }
  }

  if (fastStubBody) {
    ensureCodeCap(5 + fastStubBody.length);
    codePos = writeLebU32(codeBuf, codePos, fastStubBody.length);
    codeBuf.set(fastStubBody, codePos);
    codePos += fastStubBody.length;
  }
  ensureCodeCap(5 + resolverBody.length);
  codePos = writeLebU32(codeBuf, codePos, resolverBody.length);
  codeBuf.set(resolverBody, codePos);
  codePos += resolverBody.length;
  const newCodePayload = codeBuf.subarray(0, codePos);

  if (codeSec) {
    codeSec.payload = newCodePayload;
  } else {
    const insertAt = findSectionInsertIndex(sections, 10);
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
  customPayload[nameLenLeb.length + nameRaw.length] = 4; // version 4 (split resolve_fast/slow + datacount order)
  sections.push({ id: 0, payload: customPayload });

  // Zero-double-copy final assembly directly into output Uint8Array
  let totalSize = WASM_MAGIC.length;
  for (const s of sections) {
    totalSize += 1 + lebU32Len(s.payload.length) + s.payload.length;
  }
  const out = new Uint8Array(totalSize);
  out.set(WASM_MAGIC, 0);
  let outPos = WASM_MAGIC.length;
  for (const s of sections) {
    out[outPos++] = s.id;
    outPos = writeLebU32(out, outPos, s.payload.length);
    out.set(s.payload, outPos);
    outPos += s.payload.length;
  }

  return {
    wasmBytes: out,
    alreadyInstrumented: false,
    rewrittenSites,
    rewrittenFunctions,
    totalFunctions: numDefinedFuncs + addedFuncCount,
    resolveFuncIdx,
    resolveSlowFuncIdx,
    deltaMap,
    lookupMemoryMode,
    lookupMemIdx,
    isMemory64,
    isTable64,
    exportedTableName,
    tableUnlocked,
    dynamicFastCutoff: Boolean(dynamicFastCutoff),
    splitSlowPath: useSplitSlowPath,
    inlineFastCheck: useInlineFastCheck,
    missHandlerSlot: effectiveMissHandlerSlot,
    table0InitialSize: table0InitialSize ?? 0,
    lookupMemoryImportModule,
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
