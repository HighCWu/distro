// SPDX-License-Identifier: MIT

const header = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];

const invalid = message => {
  throw new TypeError(`invalid generated code module: ${message}`);
};

class Reader {
  constructor(bytes, offset = 0, end = bytes.byteLength) {
    this.bytes = bytes;
    this.offset = offset;
    this.end = end;
  }

  get remaining() {
    return this.end - this.offset;
  }

  byte() {
    if (this.offset >= this.end) invalid("unexpected end");
    return this.bytes[this.offset++];
  }

  skip(length) {
    if (length > this.end - this.offset) invalid("truncated payload");
    this.offset += length;
  }

  matchAsciiAt(base, len, expected) {
    if (len !== expected.length) return false;
    const bytes = this.bytes;
    for (let i = 0; i < len; i++) {
      if (bytes[base + i] !== expected.charCodeAt(i)) return false;
    }
    return true;
  }

  matchAscii(expected) {
    const len = this.u32();
    if (len > this.remaining) invalid("truncated payload");
    if (!this.matchAsciiAt(this.offset, len, expected)) return false;
    this.offset += len;
    return true;
  }

  matchBlockExportName(index) {
    const len = this.u32();
    if (len > this.remaining) invalid("truncated payload");
    const base = this.offset;
    const bytes = this.bytes;
    if (len < 2 || len > 11 || bytes[base] !== 0x62) return false; // 'b' + up to 10 digits
    if (index < 10) {
      if (len !== 2 || bytes[base + 1] !== 48 + index) return false;
      this.offset = base + 2;
      return true;
    }
    if (bytes[base + 1] === 48) return false; // no leading zero
    let val = 0;
    for (let i = 1; i < len; i++) {
      const ch = bytes[base + i] - 48;
      if (ch < 0 || ch > 9) return false;
      val = val * 10 + ch;
    }
    if (val !== index) return false;
    this.offset = base + len;
    return true;
  }

  u32() {
    if (this.offset < this.end) {
      const first = this.bytes[this.offset];
      if (first < 0x80) {
        this.offset++;
        return first;
      }
    }
    let result = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      if (shift === 28 && byte > 15) invalid("u32 overflow");
      result = (result | ((byte & 127) << shift)) >>> 0;
      if (!(byte & 128)) return result;
    }
    invalid("u32 overflow");
  }

  u64NonZero() {
    if (this.offset < this.end) {
      const first = this.bytes[this.offset];
      if (first < 0x80) {
        this.offset++;
        return first !== 0;
      }
    }
    let nonZero = false;
    for (let i = 0; i < 10; i++) {
      const byte = this.byte();
      if (i === 9 && byte > 1) invalid("u64 overflow");
      if ((byte & 127) !== 0) nonZero = true;
      if (!(byte & 128)) return nonZero;
    }
    invalid("u64 overflow");
  }

  count() {
    const count = this.u32();
    if (count > this.end - this.offset) invalid("truncated vector");
    return count;
  }
}

function readTypes(section) {
  const count = section.count();
  let blockTypeMask = 0;
  let extraBlockTypes = null;
  for (let i = 0; i < count; i++) {
    if (section.byte() !== 0x60) invalid("expected a function type");
    const paramCount = section.count();
    let isI64Unary = paramCount === 1;
    if (isI64Unary) {
      isI64Unary = section.byte() === 0x7e;
    } else {
      section.skip(paramCount);
    }
    const resultCount = section.count();
    if (isI64Unary && resultCount === 1) {
      if (section.byte() === 0x7e) {
        if (i < 31) {
          blockTypeMask |= 1 << i;
        } else {
          (extraBlockTypes ??= new Set()).add(i);
        }
      }
    } else {
      section.skip(resultCount);
    }
  }
  return extraBlockTypes ? { blockTypeMask, extraBlockTypes } : blockTypeMask;
}

function readImports(section) {
  let importedFunctions = 0;
  let memory = false;
  let table = false;
  const count = section.count();
  for (let i = 0; i < count; i++) {
    if (!section.matchAscii("env")) invalid("expected an env import");
    const nameLen = section.u32();
    if (nameLen > section.remaining) invalid("truncated payload");
    const nameBase = section.offset;
    section.offset = nameBase + nameLen;
    const isMemory = section.matchAsciiAt(nameBase, nameLen, "memory");
    const isTable = !isMemory && section.matchAsciiAt(nameBase, nameLen, "__indirect_function_table");
    const kind = section.byte();
    if (kind === 0 && !isMemory && !isTable) {
      section.u32(); // The engine validates the helper's declared type.
      importedFunctions++;
    } else if (kind === 1 && isTable && !table) {
      if (section.byte() !== 0x70 || section.byte() !== 4 || section.u64NonZero()) {
        invalid("expected the arena's zero-minimum funcref table64");
      }
      table = true;
    } else if (kind === 2 && isMemory && !memory) {
      if (section.byte() !== 7 || section.u64NonZero() || !section.u64NonZero()) {
        invalid("expected zero-minimum shared memory64 with a maximum");
      }
      memory = true;
    } else {
      invalid("unexpected import");
    }
  }
  if (!table || !memory) invalid("missing arena imports");
  return importedFunctions;
}

const sharedSourceReader = new Reader(null, 0, 0);
const sharedSectionReader = new Reader(null, 0, 0);

/**
 * Checks the structural contract of private CodeManager output. The engine
 * still validates function bodies and import matching. Only trusted emitter
 * output is eligible. Function bodies can access the memory and table.
 */
export function inspectGeneratedCode(bytes, functionCount) {
  if (!Number.isSafeInteger(functionCount) || functionCount <= 0) invalid("invalid block count");
  if (!(bytes instanceof Uint8Array)) invalid("expected Uint8Array");
  if (
    bytes.byteLength < 8 ||
    bytes[0] !== header[0] ||
    bytes[1] !== header[1] ||
    bytes[2] !== header[2] ||
    bytes[3] !== header[3] ||
    bytes[4] !== header[4] ||
    bytes[5] !== header[5] ||
    bytes[6] !== header[6] ||
    bytes[7] !== header[7]
  ) {
    invalid("wrong WebAssembly header");
  }
  const source = sharedSourceReader;
  const section = sharedSectionReader;
  source.bytes = bytes;
  source.offset = 8;
  source.end = bytes.byteLength;
  section.bytes = bytes;
  section.offset = 0;
  section.end = 0;
  let previousSection = 0;
  let importedFunctions;
  let blockTypes = 0;
  let hasTypes = false;
  let definitions = false;
  let exports = false;
  let code = false;
  try {
    while (source.remaining) {
      const id = source.byte();
      const sectionLen = source.u32();
      if (sectionLen > source.remaining) invalid("truncated payload");
      section.offset = source.offset;
      section.end = source.offset + sectionLen;
      source.offset = section.end;
      if (id === 0) continue;
      if (id <= previousSection) invalid("duplicate or out-of-order section");
      previousSection = id;
      switch (id) {
        case 1:
          blockTypes = readTypes(section);
          hasTypes = true;
          break;
        case 2:
          importedFunctions = readImports(section);
          break;
        case 3: {
          const defCount = section.count();
          if (defCount < functionCount) invalid("definition count mismatch");
          for (let i = 0; i < defCount; i++) {
            const typeIdx = section.u32();
            if (i < functionCount) {
              const isBlockType = hasTypes
                ? typeof blockTypes === "number"
                  ? typeIdx < 31 && (blockTypes & (1 << typeIdx)) !== 0
                  : typeIdx < 31
                    ? (blockTypes.blockTypeMask & (1 << typeIdx)) !== 0
                    : Boolean(blockTypes.extraBlockTypes?.has(typeIdx))
                : false;
              if (!isBlockType) invalid("expected the (i64) -> i64 block ABI");
            }
          }
          definitions = true;
          break;
        }
        case 7:
          if (importedFunctions === undefined || section.count() !== functionCount) {
            invalid("export count or imports mismatch");
          }
          for (let i = 0; i < functionCount; i++) {
            if (!section.matchBlockExportName(i) || section.byte() !== 0 || section.u32() !== importedFunctions + i) {
              invalid("unexpected block export");
            }
          }
          exports = true;
          break;
        case 10:
          // Compilation validates bodies. Admitting only these sections keeps
          // instantiation from running a start function or writing segments.
          code = true;
          continue;
        default:
          invalid(`unexpected section ${id}`);
      }
      if (section.remaining) invalid("unconsumed section payload");
    }
    if (!definitions || !exports || !code) invalid("missing definitions, exports, or code");
  } finally {
    source.bytes = null;
    section.bytes = null;
  }
}
