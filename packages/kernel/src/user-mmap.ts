// SPDX-License-Identifier: MIT

import type { WasmAddress, WasmAddressType } from "./wasm.ts";

/** Query published allocator mappings through the internal execution ABI. */
export function user_mmap_query(
  exports: WebAssembly.Exports,
  addressType: WasmAddressType,
  address: WasmAddress,
  pages: WasmAddress,
): WasmAddress {
  const callback = exports.__wasm_mmap_query;
  if (typeof callback !== "function") return addressType === "i64" ? -95n : -95;
  return callback(address, pages) as WasmAddress;
}

/** Old resize allocators cannot atomically replace a chosen destination. */
export function user_mremap_fixed(
  exports: WebAssembly.Exports,
  addressType: WasmAddressType,
  addr: WasmAddress,
  oldLen: WasmAddress,
  newLen: WasmAddress,
  newAddr: WasmAddress,
): WasmAddress {
  const callback = exports.__wasm_mremap_fixed;
  if (typeof callback !== "function") return addressType === "i64" ? -38n : -38;
  return callback(addr, oldLen, newLen, newAddr) as WasmAddress;
}

/** Never send replacement requests to legacy allocators that ignore FIXED. */
export function user_mmap_fixed(
  exports: WebAssembly.Exports,
  addressType: WasmAddressType,
  addr: WasmAddress,
  len: WasmAddress,
): WasmAddress {
  const callback = exports.__wasm_mmap_fixed;
  if (typeof callback !== "function") return addressType === "i64" ? -38n : -38;
  return callback(addr, len) as WasmAddress;
}

/** Only the allocator can authorize discard without erasing unrelated bytes. */
export function user_madvise(
  exports: WebAssembly.Exports,
  addressType: WasmAddressType,
  addr: WasmAddress,
  len: WasmAddress,
  advice: number,
): WasmAddress {
  const callback = exports.__wasm_madvise;
  if (typeof callback !== "function") return addressType === "i64" ? -38n : -38;
  return callback(addr, len, advice) as WasmAddress;
}

/** Private mapping coverage is checked by the process allocator, not guessed
 * from linear-memory bounds. An older allocator must refuse, never fake sync. */
export function user_msync(
  exports: WebAssembly.Exports,
  addressType: WasmAddressType,
  addr: WasmAddress,
  len: WasmAddress,
  flags: number,
): WasmAddress {
  const callback = exports.__wasm_msync;
  if (typeof callback !== "function") return addressType === "i64" ? -38n : -38;
  return callback(addr, len, flags) as WasmAddress;
}

/** Standard mremap admission belongs to Linux; old allocators refuse explicitly. */
export function user_mremap(
  exports: WebAssembly.Exports,
  addressType: WasmAddressType,
  addr: WasmAddress,
  oldLen: WasmAddress,
  newLen: WasmAddress,
  flags: WasmAddress,
): WasmAddress {
  const callback = exports.__wasm_mremap;
  if (typeof callback !== "function") return addressType === "i64" ? -38n : -38;
  return callback(addr, oldLen, newLen, flags) as WasmAddress;
}

/** Only the private allocator export can authorize MREMAP_DONTUNMAP. */
export function user_mremap_dontunmap(
  exports: WebAssembly.Exports,
  addressType: WasmAddressType,
  addr: WasmAddress,
  oldLen: WasmAddress,
  newLen: WasmAddress,
  flags: WasmAddress,
  newAddr: WasmAddress,
): WasmAddress {
  const callback = exports.__wasm_mremap_dontunmap;
  if (typeof callback !== "function") return addressType === "i64" ? -95n : -95;
  return callback(addr, oldLen, newLen, flags, newAddr) as WasmAddress;
}

/** Forward the versioned request, limiting length-only modules to their original subset. */
export function user_mmap(
  exports: WebAssembly.Exports,
  address_type: WasmAddressType,
  addr: WasmAddress,
  len: WasmAddress,
  prot: number,
  flags: number,
  fd: number,
  pgoff: WasmAddress,
): WasmAddress {
  const callback = exports.__wasm_mmap;
  if (typeof callback === "function") {
    return callback(addr, len, prot, flags, fd, pgoff) as WasmAddress;
  }
  return address_type === "i64" ? -38n : -38;
}
