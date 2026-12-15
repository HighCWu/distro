<!-- SPDX-License-Identifier: MIT -->

# `@wasys-dev/host-abi-spec`

The C header and TypeScript types describe the Linux on Wasm execution ABI.
JavaScript hosts can import `HOST_ABI_NAMESPACES` from the package root.

## Kernel queries

The kernel defines the execution queries in
`arch/wasm/include/uapi/asm/wasm_runtime.h`. The host adapter binds them
alongside the standard Linux syscall interface.

- The user-poll namespaces expose `checkpoint` and `poll_needed`.
- `linux_vfs_seq_v1` exposes the global write generation, an inode bucket
  generation and a dirty-page summary. A positive packed summary contains
  the page count in the upper 32 bits and the first 4 KiB page in the lower
  32 bits. Zero means unchanged. A full-refresh result or an unavailable
  query requires the consumer to check the backing file.

## Host code arenas

A host that opts into generated code uses `createGeneratedCodeImports`
from `@wasys-dev/code-arena`. The returned adapter exposes
`wasm_code_arena_v1` for memory64 modules. It owns the arena handles,
published generations and entry slots. Call `close()` when tearing down
the execution environment. The legacy import namespace shares the same
handles and lifetime.
