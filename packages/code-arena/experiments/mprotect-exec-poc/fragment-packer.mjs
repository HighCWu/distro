// SPDX-License-Identifier: MIT

export const WFRG_MAGIC = 0x47524657; // "WFRG" little-endian
export const WFRG_VERSION = 1;
export const WFRG_BUNDLE_VERSION = 2;

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const VALID_VALTYPES = new Set([0x7f, 0x7e, 0x7d, 0x7c, 0x7b]);

function lebU32(n) {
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

function section(id, body) {
  return [id, ...lebU32(body.length), ...body];
}

function nameBytes(s) {
  const b = new TextEncoder().encode(s);
  return [...lebU32(b.length), ...b];
}

function encodeImports(options) {
  const imports = [];
  const importMemory = options.importMemory !== false;
  const isMemory64 = options.memory64 !== false;
  if (importMemory) {
    const memoryFlags = isMemory64 ? 0x07 : 0x03; // shared (+ memory64)
    const initialPages = options.initialPages ?? 1;
    const maxPages = options.maxPages ?? 262144;
    imports.push([
      ...nameBytes("env"),
      ...nameBytes("memory"),
      0x02,
      memoryFlags,
      ...lebU32(initialPages),
      ...lebU32(maxPages),
    ]);
  }
  if (options.importTable) {
    const tableFlags = isMemory64 ? 0x04 : 0x00;
    const minTable = options.minTable ?? 1;
    imports.push([
      ...nameBytes("env"),
      ...nameBytes("__indirect_function_table"),
      0x01,
      0x70,
      tableFlags,
      ...lebU32(minTable),
    ]);
  }
  if (options.importStackPointer) {
    imports.push([
      ...nameBytes("env"),
      ...nameBytes("__stack_pointer"),
      0x03,
      isMemory64 ? 0x7e : 0x7f,
      0x01, // mutable
    ]);
  }
  if (imports.length === 0) return [];
  return section(2, [...lebU32(imports.length), ...imports.flat()]);
}

function buildWasmFromEntries(entries, options = {}) {
  const typeList = [];
  const typeIndexBySig = new Map();
  const funcTypeIndices = [];
  const exportPayloads = [];
  const codePayloads = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const sigKey = `${e.params.join(",")}=>${e.results.join(",")}`;
    let typeIdx = typeIndexBySig.get(sigKey);
    if (typeIdx === undefined) {
      typeIdx = typeList.length;
      typeIndexBySig.set(sigKey, typeIdx);
      typeList.push([
        0x60,
        ...lebU32(e.params.length),
        ...e.params,
        ...lebU32(e.results.length),
        ...e.results,
      ]);
    }
    funcTypeIndices.push(...lebU32(typeIdx));
    exportPayloads.push(...nameBytes(e.exportName), 0x00, ...lebU32(i));
    codePayloads.push(...lebU32(e.body.length), ...e.body);
  }

  const typeSec = section(1, [...lebU32(typeList.length), ...typeList.flat()]);
  const importSec = encodeImports(options);
  const funcSec = section(3, [...lebU32(entries.length), ...funcTypeIndices]);
  const exportSec = section(7, [...lebU32(entries.length), ...exportPayloads]);
  const codeSec = section(10, [...lebU32(entries.length), ...codePayloads]);

  const total =
    WASM_MAGIC.length +
    typeSec.length +
    importSec.length +
    funcSec.length +
    exportSec.length +
    codeSec.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of [WASM_MAGIC, typeSec, importSec, funcSec, exportSec, codeSec]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

export function encodeWfrgBundle(entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 0xffff) {
    throw new RangeError("bundle entries must be non-empty and <= 65535");
  }
  let total = 8;
  for (const e of entries) {
    const params = e.params ?? [];
    const results = e.results ?? [];
    const body = e.body;
    total += 4 + 2 + params.length + results.length + 4 + body.length;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, WFRG_MAGIC, true);
  view.setUint16(4, WFRG_BUNDLE_VERSION, true);
  view.setUint16(6, entries.length, true);
  let off = 8;
  for (const e of entries) {
    const params = e.params ?? [];
    const results = e.results ?? [];
    const body = e.body;
    view.setUint32(off, e.offset >>> 0, true);
    off += 4;
    out[off++] = params.length;
    out[off++] = results.length;
    for (const p of params) out[off++] = p;
    for (const r of results) out[off++] = r;
    view.setUint32(off, body.length >>> 0, true);
    off += 4;
    out.set(body, off);
    off += body.length;
  }
  return out;
}

export function packExecutablePayload(bytes, options = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) {
    throw new RangeError("executable payload too short");
  }
  const isWasm = WASM_MAGIC.every((b, i) => bytes[i] === b);
  if (isWasm) {
    return {
      kind: "wasm",
      wasmBytes: bytes,
      entries: [{ exportName: "entry", offset: 0 }],
    };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== WFRG_MAGIC) {
    throw new Error(`unsupported executable magic 0x${magic.toString(16)}`);
  }
  const version = view.getUint16(4, true);

  if (version === WFRG_VERSION) {
    const numParams = bytes[6];
    const numResults = bytes[7];
    const headerLen = 8 + numParams + numResults + 4;
    if (bytes.byteLength < headerLen) {
      throw new RangeError("truncated WFRG header");
    }
    const params = [];
    for (let i = 0; i < numParams; i++) {
      const t = bytes[8 + i];
      if (!VALID_VALTYPES.has(t)) throw new Error(`invalid Wasm param type 0x${t.toString(16)}`);
      params.push(t);
    }
    const results = [];
    for (let i = 0; i < numResults; i++) {
      const t = bytes[8 + numParams + i];
      if (!VALID_VALTYPES.has(t)) throw new Error(`invalid Wasm result type 0x${t.toString(16)}`);
      results.push(t);
    }
    const bodyLen = view.getUint32(8 + numParams + numResults, true);
    if (bodyLen === 0 || bytes.byteLength < headerLen + bodyLen) {
      throw new RangeError("invalid WFRG body length");
    }
    const body = bytes.subarray(headerLen, headerLen + bodyLen);
    const wasmBytes = buildWasmFromEntries(
      [{ exportName: "entry", offset: 0, params, results, body }],
      options,
    );
    return {
      kind: "fragment",
      wasmBytes,
      entries: [{ exportName: "entry", offset: 0 }],
    };
  }

  if (version === WFRG_BUNDLE_VERSION) {
    const entryCount = view.getUint16(6, true);
    if (entryCount === 0) {
      throw new RangeError("WFRG bundle entryCount must be > 0");
    }
    let off = 8;
    const entries = [];
    for (let i = 0; i < entryCount; i++) {
      if (off + 6 > bytes.byteLength) {
        throw new RangeError("truncated WFRG v2 entry header");
      }
      const offset = view.getUint32(off, true);
      off += 4;
      const numParams = bytes[off++];
      const numResults = bytes[off++];
      if (off + numParams + numResults + 4 > bytes.byteLength) {
        throw new RangeError("truncated WFRG v2 signature");
      }
      const params = [];
      for (let p = 0; p < numParams; p++) {
        const t = bytes[off++];
        if (!VALID_VALTYPES.has(t)) throw new Error(`invalid Wasm param type 0x${t.toString(16)}`);
        params.push(t);
      }
      const results = [];
      for (let r = 0; r < numResults; r++) {
        const t = bytes[off++];
        if (!VALID_VALTYPES.has(t)) throw new Error(`invalid Wasm result type 0x${t.toString(16)}`);
        results.push(t);
      }
      const bodyLen = view.getUint32(off, true);
      off += 4;
      if (bodyLen === 0 || off + bodyLen > bytes.byteLength) {
        throw new RangeError("invalid WFRG v2 body length");
      }
      const body = bytes.subarray(off, off + bodyLen);
      off += bodyLen;
      entries.push({
        exportName: `e${i}`,
        offset,
        params,
        results,
        body,
      });
    }
    const wasmBytes = buildWasmFromEntries(entries, options);
    return {
      kind: "bundle",
      wasmBytes,
      entries: entries.map(({ exportName, offset }) => ({ exportName, offset })),
    };
  }

  throw new Error(`unsupported WFRG version ${version}`);
}
