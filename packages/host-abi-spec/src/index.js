// SPDX-License-Identifier: MIT

export const HOST_ABI_NAMESPACES = Object.freeze({
  userPoll: "linux_user_poll",
  signalV1: "linux_signal_v1",
  signalSyscall: "linux_signal_syscall",
  signalCancelV1: "linux_signal_cancel_v1",
  fork: "linux_fork",
  dlopen: "linux_dlopen",
  mmapInitV1: "linux_mmap_init_v1",
  vfsSeq: "linux_vfs_seq",
  codeArena: "wasm_code_arena",
  display: "wasm_display",
  audio: "wasm_audio",
  gpu: "wasm_gpu",
  wayland: "wasm_wayland",
  execMem: "wasm_exec_mem",
});

export const HOST_ABI_VERSIONS = Object.freeze({
  userPoll: 1,
  userPollNeeded: 1,
  signalV1: 1,
  signalSyscall: 1,
  signalCancelV1: 1,
  vfsSeq: 1,
  vfsInoDirty: 1,
  codeArena: 1,
  display: 1,
  audio: 1,
  gpu: 1,
  wayland: 1,
  execMem: 1,
});

export const HOST_ABI_FALLBACKS = Object.freeze({
  eopnotsupp: -95,
  userPollNeededAlways: 1,
  signalSyscallAbiUnavailable: 0,
  vfsSeqUnavailable: 0n,
  vfsInoSeqUnavailable: -1n,
  vfsInoDirtyFullRefresh: -1n,
});

export function createHostAbiFallbacks() {
  return {
    linux_user_poll: {
      checkpoint: () => HOST_ABI_FALLBACKS.eopnotsupp,
      poll_needed: () => HOST_ABI_FALLBACKS.userPollNeededAlways,
    },
    linux_signal_v1: {
      frame: () => HOST_ABI_FALLBACKS.eopnotsupp,
      finish: () => HOST_ABI_FALLBACKS.eopnotsupp,
    },
    linux_signal_syscall: {
      abi: () => HOST_ABI_FALLBACKS.signalSyscallAbiUnavailable,
      frame: () => HOST_ABI_FALLBACKS.eopnotsupp,
      finish: () => HOST_ABI_FALLBACKS.eopnotsupp,
    },
    linux_vfs_seq: {
      read: () => HOST_ABI_FALLBACKS.vfsSeqUnavailable,
      ino_seq: () => HOST_ABI_FALLBACKS.vfsInoSeqUnavailable,
      ino_dirty: () => HOST_ABI_FALLBACKS.vfsInoDirtyFullRefresh,
    },
  };
}
