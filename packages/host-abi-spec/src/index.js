// SPDX-License-Identifier: MIT

export const HOST_ABI_NAMESPACES = Object.freeze({
  userPollV1: "linux_user_poll_v1",
  userPollV2: "linux_user_poll_v2",
  signalV1: "linux_signal_v1",
  signalSyscallV1: "linux_signal_syscall_v1",
  signalCancelV1: "linux_signal_cancel_v1",
  forkV1: "linux_fork_v1",
  dlopenV1: "linux_dlopen_v1",
  mmapInitV1: "linux_mmap_init_v1",
  vfsSeqV1: "linux_vfs_seq_v1",
  codeArena: "wasm_code_arena",
  display: "wasm_display",
  audio: "wasm_audio",
  gpu: "wasm_gpu",
  wayland: "wasm_wayland",
  execMem: "wasm_exec_mem",
});

export const HOST_ABI_VERSIONS = Object.freeze({
  userPollV1: 1,
  userPollV2: 2,
  userPollNeededV1: 1,
  signalV1: 1,
  signalSyscallV1: 1,
  signalCancelV1: 1,
  vfsSeqV1: 1,
  vfsInoDirtyV1: 1,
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
    linux_user_poll_v1: {
      checkpoint: () => HOST_ABI_FALLBACKS.eopnotsupp,
      poll_needed: () => HOST_ABI_FALLBACKS.userPollNeededAlways,
    },
    linux_signal_v1: {
      frame: () => HOST_ABI_FALLBACKS.eopnotsupp,
      finish: () => HOST_ABI_FALLBACKS.eopnotsupp,
    },
    linux_signal_syscall_v1: {
      abi: () => HOST_ABI_FALLBACKS.signalSyscallAbiUnavailable,
      frame: () => HOST_ABI_FALLBACKS.eopnotsupp,
      finish: () => HOST_ABI_FALLBACKS.eopnotsupp,
    },
    linux_vfs_seq_v1: {
      read: () => HOST_ABI_FALLBACKS.vfsSeqUnavailable,
      ino_seq: () => HOST_ABI_FALLBACKS.vfsInoSeqUnavailable,
      ino_dirty: () => HOST_ABI_FALLBACKS.vfsInoDirtyFullRefresh,
    },
  };
}
