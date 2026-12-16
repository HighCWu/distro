// SPDX-License-Identifier: MIT

export interface LinuxUserPollV1Imports {
  checkpoint(): number;
  poll_needed(): number;
}

export interface LinuxUserPollV2Imports extends LinuxUserPollV1Imports {
  thread_pointer: WebAssembly.Global<"i64">;
}

export interface LinuxSignalV1Imports {
  frame(stack: number | bigint, mask: number | bigint): number;
  finish(stack: number | bigint, mask: number | bigint): number;
}

export interface LinuxSignalSyscallV1Imports {
  abi(): number;
  frame(address: number | bigint): number;
  finish(address: number | bigint): number;
}

export interface LinuxVfsSeqV1Imports {
  read(): bigint;
  ino_seq(ino: bigint): bigint;
  ino_dirty(ino: bigint, sinceSeq: bigint): bigint;
}

export interface WasmCodeArenaV1Imports {
  create(): number;
  destroy(id: number): number;
  publish(id: number, generation: number, bytes: bigint, size: bigint, count: number): bigint;
  release(id: number, generation: number): number;
  invoke(id: number, generation: number, ordinal: number, frame: bigint): bigint;
}

export declare const HOST_ABI_NAMESPACES: {
  readonly userPollV1: "linux_user_poll_v1";
  readonly userPollV2: "linux_user_poll_v2";
  readonly signalV1: "linux_signal_v1";
  readonly signalSyscallV1: "linux_signal_syscall_v1";
  readonly signalCancelV1: "linux_signal_cancel_v1";
  readonly forkV1: "linux_fork_v1";
  readonly dlopenV1: "linux_dlopen_v1";
  readonly mmapInitV1: "linux_mmap_init_v1";
  readonly vfsSeqV1: "linux_vfs_seq_v1";
  readonly codeArenaV1: "wasm_code_arena_v1";
  readonly displayV1: "wasm_display_v1";
  readonly audioV1: "wasm_audio_v1";
  readonly gpuV1: "wasm_gpu_v1";
  readonly waylandV1: "wasm_wayland_v1";
  readonly legacyCodeArenaV1: "fex_jit_v1";
  readonly legacyDisplayV1: "fex_disp_v1";
  readonly legacyAudioV1: "fex_audio_v1";
  readonly legacyGpuV1: "fex_gpu_v1";
  readonly legacyWaylandV1: "fex_wl_v1";
};

export declare const HOST_ABI_VERSIONS: {
  readonly userPollV1: 1;
  readonly userPollV2: 2;
  readonly userPollNeededV1: 1;
  readonly signalV1: 1;
  readonly signalSyscallV1: 1;
  readonly signalCancelV1: 1;
  readonly vfsSeqV1: 1;
  readonly vfsInoDirtyV1: 1;
  readonly codeArenaV1: 1;
  readonly displayV1: 1;
  readonly audioV1: 1;
  readonly gpuV1: 1;
  readonly waylandV1: 1;
};

export declare const HOST_ABI_FALLBACKS: {
  readonly eopnotsupp: -95;
  readonly userPollNeededAlways: 1;
  readonly signalSyscallAbiUnavailable: 0;
  readonly vfsSeqUnavailable: 0n;
  readonly vfsInoSeqUnavailable: -1n;
  readonly vfsInoDirtyFullRefresh: -1n;
};

export declare function createHostAbiFallbacks(): {
  linux_user_poll_v1: LinuxUserPollV1Imports;
  linux_signal_v1: LinuxSignalV1Imports;
  linux_signal_syscall_v1: LinuxSignalSyscallV1Imports;
  linux_vfs_seq_v1: LinuxVfsSeqV1Imports;
};
