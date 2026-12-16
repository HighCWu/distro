// SPDX-License-Identifier: MIT

export const WFRG_MAGIC = 0x47524657; // "WFRG" little-endian
export const WFRG_VERSION = 1;
export const WFRG_BUNDLE_VERSION = 2;

const WASM_MAGIC = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const VALID_VALTYPES = new Set([0x7f, 0x7e, 0x7d, 0x7c, 0x7b]);
const TEXT_ENCODER = new TextEncoder();

function lebU32Len(n) {
  let v = n >>> 0;
  let len = 1;
  while (v >= 0x80) {
    v >>>= 7;
    len++;
  }
  return len;
}

function writeLebU32(out, pos, n) {
  let v = n >>> 0;
  let p = pos;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out[p++] = b;
  } while (v !== 0);
  return p;
}

class ByteWriter {
  constructor(initialCap = 128) {
    this.buf = new Uint8Array(initialCap);
    this.len = 0;
  }
  ensure(extra) {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < need) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }
  pushByte(b) {
    this.ensure(1);
    this.buf[this.len++] = b;
  }
  pushLebU32(n) {
    this.ensure(5);
    this.len = writeLebU32(this.buf, this.len, n);
  }
  pushBytes(bytes) {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }
  pushName(s) {
    const b = TEXT_ENCODER.encode(s);
    this.pushLebU32(b.length);
    this.pushBytes(b);
  }
  toUint8Array() {
    return this.buf.subarray(0, this.len);
  }
}

function wrapSection(id, payload) {
  const payloadLenSize = lebU32Len(payload.length);
  const out = new Uint8Array(1 + payloadLenSize + payload.length);
  out[0] = id;
  const off = writeLebU32(out, 1, payload.length);
  out.set(payload, off);
  return out;
}

function encodeImports(options) {
  const importMemory = options.importMemory !== false;
  const isMemory64 = options.memory64 !== false;
  const isTable64 = options.table64 !== undefined ? Boolean(options.table64) : isMemory64;
  const count =
    (importMemory ? 1 : 0) + (options.importTable ? 1 : 0) + (options.importStackPointer ? 1 : 0);
  if (count === 0) return new Uint8Array(0);

  const w = new ByteWriter(128);
  w.pushLebU32(count);
  if (importMemory) {
    const isShared = options.sharedMemory !== false;
    const initialPages = options.initialPages ?? 1;
    const maxPages = options.maxPages ?? 262144;
    w.pushName("env");
    w.pushName("memory");
    w.pushByte(0x02);
    if (isShared) {
      w.pushByte(isMemory64 ? 0x07 : 0x03); // shared + has-max (+ memory64)
      w.pushLebU32(initialPages);
      w.pushLebU32(maxPages);
    } else {
      w.pushByte(isMemory64 ? 0x04 : 0x00); // non-shared, unbounded import links with both bounded & unbounded
      w.pushLebU32(initialPages);
    }
  }
  if (options.importTable) {
    const tableFlags = isTable64 ? 0x04 : 0x00;
    const minTable = options.minTable ?? 1;
    w.pushName("env");
    w.pushName("__indirect_function_table");
    w.pushByte(0x01);
    w.pushByte(0x70);
    w.pushByte(tableFlags);
    w.pushLebU32(minTable);
  }
  if (options.importStackPointer) {
    w.pushName("env");
    w.pushName("__stack_pointer");
    w.pushByte(0x03);
    w.pushByte(isMemory64 ? 0x7e : 0x7f);
    w.pushByte(0x01); // mutable
  }
  return wrapSection(2, w.toUint8Array());
}

function buildWasmFromEntries(entries, options = {}) {
  const typeWriter = new ByteWriter(64);
  const typeIndexBySig = new Map();
  let typeCount = 0;
  const typePayloads = [];

  const funcWriter = new ByteWriter(64);
  funcWriter.pushLebU32(entries.length);

  const exportWriter = new ByteWriter(128);
  exportWriter.pushLebU32(entries.length);

  let codeBodyLen = lebU32Len(entries.length);

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const sigKey = `${e.params.join(",")}=>${e.results.join(",")}`;
    let typeIdx = typeIndexBySig.get(sigKey);
    if (typeIdx === undefined) {
      typeIdx = typeCount++;
      typeIndexBySig.set(sigKey, typeIdx);
      const tw = new ByteWriter(16);
      tw.pushByte(0x60);
      tw.pushLebU32(e.params.length);
      for (let p = 0; p < e.params.length; p++) tw.pushByte(e.params[p]);
      tw.pushLebU32(e.results.length);
      for (let r = 0; r < e.results.length; r++) tw.pushByte(e.results[r]);
      typePayloads.push(tw.toUint8Array());
    }
    funcWriter.pushLebU32(typeIdx);
    exportWriter.pushName(e.exportName);
    exportWriter.pushByte(0x00);
    exportWriter.pushLebU32(i);
    codeBodyLen += lebU32Len(e.body.length) + e.body.length;
  }

  typeWriter.pushLebU32(typeCount);
  for (let i = 0; i < typePayloads.length; i++) {
    typeWriter.pushBytes(typePayloads[i]);
  }

  const typeSec = wrapSection(1, typeWriter.toUint8Array());
  const importSec = encodeImports(options);
  const funcSec = wrapSection(3, funcWriter.toUint8Array());
  const exportSec = wrapSection(7, exportWriter.toUint8Array());
  const codeSecHeaderLen = 1 + lebU32Len(codeBodyLen);

  const total =
    WASM_MAGIC.length +
    typeSec.length +
    importSec.length +
    funcSec.length +
    exportSec.length +
    codeSecHeaderLen +
    codeBodyLen;
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of [WASM_MAGIC, typeSec, importSec, funcSec, exportSec]) {
    if (part.length === 0) continue;
    out.set(part, off);
    off += part.length;
  }
  out[off++] = 10; // Code section id
  off = writeLebU32(out, off, codeBodyLen);
  off = writeLebU32(out, off, entries.length);
  for (let i = 0; i < entries.length; i++) {
    const body = entries[i].body;
    off = writeLebU32(out, off, body.length);
    out.set(body, off);
    off += body.length;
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
    const isShared =
      typeof SharedArrayBuffer !== "undefined" && bytes.buffer instanceof SharedArrayBuffer;
    return {
      kind: "wasm",
      wasmBytes: isShared ? bytes.slice() : bytes,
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
