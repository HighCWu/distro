// SPDX-License-Identifier: MIT

const copyChunkSize = 0x10000;
const copyChunkWords64 = copyChunkSize >>> 3;

function containsNonzeroByteSlow(source: Uint8Array, start: number, end: number): boolean {
  for (let index = start; index < end; index++) {
    if (source[index] !== 0) return true;
  }
  return false;
}

/** Copy an immutable fork snapshot into a distinct, freshly zeroed target.
 * Both views must have equal lengths. The caller owns source immutability and
 * the fresh-zero target precondition for the duration of this synchronous copy.
 * All-zero chunks retain the target's existing zero backing without writes.
 */
export function copy_fork_memory_to_fresh_target(
  source: Uint8Array,
  destination: Uint8Array,
): void {
  const length = source.byteLength;
  if (length !== destination.byteLength)
    throw new RangeError("fork memory copy views must have equal lengths");
  const u64 =
    (source.byteOffset & 7) === 0
      ? new BigUint64Array(source.buffer, source.byteOffset, length >>> 3)
      : null;
  for (let offset = 0; offset < length; offset += copyChunkSize) {
    const end = Math.min(offset + copyChunkSize, length);
    let nonzero = false;
    if (u64 !== null && end - offset === copyChunkSize) {
      let word = offset >>> 3;
      const wordEnd = word + copyChunkWords64;
      for (; word + 4 <= wordEnd; word += 4) {
        if ((u64[word]! | u64[word + 1]! | u64[word + 2]! | u64[word + 3]!) !== 0n) {
          nonzero = true;
          break;
        }
      }
    } else {
      nonzero = containsNonzeroByteSlow(source, offset, end);
    }
    if (nonzero) destination.set(source.subarray(offset, end), offset);
  }
}
