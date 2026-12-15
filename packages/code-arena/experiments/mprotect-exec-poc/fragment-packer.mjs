// SPDX-License-Identifier: MIT

export const WFRG_MAGIC = 0x47524657; // "WFRG" little-endian
export const WFRG_VERSION = 1;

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

/**
 * Accepts either a complete `.wasm` module (`\0asm\x01\0\0\0`) or a lightweight
 * `WFRG` fragment:
 *   [u32 magic = 0x47524657 ("WFRG")]
 *   [u16 version = 1]
 *   [u8 numParams][u8 numResults]
 *   [u8 paramTypes[numParams]]
 *   [u8 resultTypes[numResults]]
 *   [u32 bodyLen]
 *   [u8 bodyBytes[bodyLen]]  // locals + Wasm expr ending in 0x0b
 *
 * Returns `{ kind: "wasm" | "fragment", wasmBytes: Uint8Array }`.
 */
export function packExecutablePayload(bytes, options = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) {
    throw new RangeError("executable payload too short");
  }
  const isWasm = WASM_MAGIC.every((b, i) => bytes[i] === b);
  if (isWasm) {
    return { kind: "wasm", wasmBytes: bytes };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== WFRG_MAGIC) {
    throw new Error(`unsupported executable magic 0x${magic.toString(16)}`);
  }
  const version = view.getUint16(4, true);
  if (version !== WFRG_VERSION) {
    throw new Error(`unsupported WFRG version ${version}`);
  }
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

  const importMemory = options.importMemory !== false;
  const memoryFlags = options.memory64 === false ? 0x03 : 0x07; // shared (+ memory64)
  const initialPages = options.initialPages ?? 1;
  const maxPages = options.maxPages ?? 262144;

  const typeSec = section(1, [
    1,
    0x60,
    ...lebU32(params.length),
    ...params,
    ...lebU32(results.length),
    ...results,
  ]);
  const importSec = importMemory
    ? section(2, [
        1,
        ...nameBytes("env"),
        ...nameBytes("memory"),
        0x02,
        memoryFlags,
        ...lebU32(initialPages),
        ...lebU32(maxPages),
      ])
    : [];
  const funcSec = section(3, [1, 0]);
  const exportSec = section(7, [1, ...nameBytes("entry"), 0x00, 0]);
  const codeSec = section(10, [1, ...lebU32(body.length), ...body]);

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
  return { kind: "fragment", wasmBytes: out };
}
