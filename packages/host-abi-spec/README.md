<!-- SPDX-License-Identifier: MIT -->

# `@wasys-dev/host-abi-spec`

The C header (`include/wasm_host_abi.h`) and TypeScript types (`index.d.ts`)
describe the unified Linux-on-Wasm execution ABI. JavaScript hosts can import
`HOST_ABI_NAMESPACES`, `HOST_ABI_VERSIONS`, `HOST_ABI_FALLBACKS`, and
`createHostAbiFallbacks` from the package root.

## Kernel queries & UAPI parity

The kernel defines the execution ABI constants in
`arch/wasm/include/uapi/asm/wasm_runtime.h`. The host adapter binds them
alongside the standard Linux syscall interface:

- `linux_user_poll_v1` / `linux_user_poll_v2`: `checkpoint()` and
  `poll_needed()`. On unsupported kernels `checkpoint()` returns `-95`
  (`-EOPNOTSUPP`) and `poll_needed()` defaults conservatively to `1`.
- `linux_signal_v1`: `frame(stack, mask)` and `finish(stack, mask)` for
  synchronous signal frame delivery (`-95` fallback).
- `linux_signal_syscall_v1`: `abi()` (returns `1` when available, `0`
  fallback), `frame(info)`, and `finish(info)`.
- `linux_signal_cancel_v1`: `abi()` cooperative cancellation negotiation.
- `linux_vfs_seq_v1`: `read()`, `ino_seq(ino)`, and `ino_dirty(ino, since_seq)`.
  `0` means unavailable (`read`) or unchanged (`ino_dirty`); `-1` means
  unavailable (`ino_seq`) or full refresh required (`ino_dirty`).

## Host code arenas

A host that opts into generated code uses `createGeneratedCodeImports`
from `@wasys-dev/code-arena`. The returned adapter exposes
`wasm_code_arena_v1` for memory64 modules. It owns the arena handles,
published generations and entry slots. Call `close()` when tearing down
the execution environment. The legacy `fex_jit_v1` import namespace shares
the same handles and lifetime.
