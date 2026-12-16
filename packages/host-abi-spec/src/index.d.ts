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

export interface WasmCodeArenaImports {
  create(): number;
  destroy(id: number): number;
  publish(id: number, generation: number, bytes: bigint, size: bigint, count: number): bigint;
  release(id: number, generation: number): number;
  invoke(id: number, generation: number, ordinal: number, frame: bigint): bigint;
}

export declare const HOST_ABI_NAMESPACES: {
  readonly userPoll: "linux_user_poll";
  readonly signalV1: "linux_signal_v1";
  readonly signalSyscall: "linux_signal_syscall";
  readonly signalCancelV1: "linux_signal_cancel_v1";
  readonly fork: "linux_fork";
  readonly dlopen: "linux_dlopen";
  readonly mmapInitV1: "linux_mmap_init_v1";
  readonly vfsSeq: "linux_vfs_seq";
  readonly codeArena: "wasm_code_arena";
  readonly display: "wasm_display";
  readonly audio: "wasm_audio";
  readonly gpu: "wasm_gpu";
  readonly wayland: "wasm_wayland";
  readonly execMem: "wasm_exec_mem";
};

export declare const HOST_ABI_VERSIONS: {
  readonly userPoll: 1;
  readonly userPollNeeded: 1;
  readonly signalV1: 1;
  readonly signalSyscall: 1;
  readonly signalCancelV1: 1;
  readonly vfsSeq: 1;
  readonly vfsInoDirty: 1;
  readonly codeArena: 1;
  readonly display: 1;
  readonly audio: 1;
  readonly gpu: 1;
  readonly wayland: 1;
  readonly execMem: 1;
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
  linux_user_poll: LinuxUserPollV1Imports;
  linux_signal_v1: LinuxSignalV1Imports;
  linux_signal_syscall: LinuxSignalSyscallV1Imports;
  linux_vfs_seq: LinuxVfsSeqV1Imports;
};
