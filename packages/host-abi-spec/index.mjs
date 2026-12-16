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
  codeArenaV1: "wasm_code_arena_v1",
  displayV1: "wasm_display_v1",
  audioV1: "wasm_audio_v1",
  gpuV1: "wasm_gpu_v1",
  waylandV1: "wasm_wayland_v1",
  legacyCodeArenaV1: "fex_jit_v1",
  legacyDisplayV1: "fex_disp_v1",
  legacyAudioV1: "fex_audio_v1",
  legacyGpuV1: "fex_gpu_v1",
  legacyWaylandV1: "fex_wl_v1",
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
  codeArenaV1: 1,
  displayV1: 1,
  audioV1: 1,
  gpuV1: 1,
  waylandV1: 1,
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
