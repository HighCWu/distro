<!-- SPDX-License-Identifier: MIT -->

# `@lowland/host-abi-spec`

Versioned interface specifications separating the two platform boundaries of
Linux-on-WebAssembly:

1. **Linux Kernel UAPI (`GPL-2.0 WITH Linux-syscall-note`, in `sources/linux`)**
   - Standard Linux syscalls (`mmap`, `vfork`, `clock_gettime`, `futex`, `epoll`, ...).
   - Minimal Wasm-architecture execution ABI queries (`arch/wasm/include/uapi/asm/wasm_runtime.h`):
     - `linux_user_poll_v1` / `linux_user_poll_v2`: `checkpoint() -> i32`, `poll_needed() -> i32`
     - `linux_vfs_seq_v1`: `read() -> i64`
   - Userspace runtimes consume these through host-bound Wasm imports or standard
     syscalls and never link GPL kernel internals.

2. **MIT Host Platform ABI (`@lowland/*`, in `sources/distro/packages/`)**
   - Browser / Wasm-engine capabilities that have no dependency on the Linux
     kernel and live entirely in MIT-licensed host packages:
     - `@lowland/code-arena` (`fex_jit_v1` / `wasm_code_arena_v1`): private and
       cross-Worker shared `WebAssembly.Module` JIT code arena.
     - Display / Audio / WebGPU host bridges (`fex_disp_v1`, `fex_audio_v1`,
       `fex_gpu_v1`).
