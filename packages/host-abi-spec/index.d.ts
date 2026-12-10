// SPDX-License-Identifier: MIT

export interface LinuxUserPollV1Imports {
  checkpoint(): number;
  poll_needed(): number;
}

export interface LinuxVfsSeqV1Imports {
  read(): bigint;
}

export interface WasmCodeArenaV1Imports {
  create(): number;
  destroy(id: number): number;
  publish(id: number, generation: number, bytes: bigint, size: bigint, count: number): bigint;
  release(id: number, generation: number): number;
  invoke(id: number, generation: number, ordinal: number, frame: bigint): bigint;
}

export const HOST_ABI_NAMESPACES = {
  userPollV1: "linux_user_poll_v1",
  userPollV2: "linux_user_poll_v2",
  vfsSeqV1: "linux_vfs_seq_v1",
  codeArenaV1: "fex_jit_v1",
  displayV1: "fex_disp_v1",
  audioV1: "fex_audio_v1",
  gpuV1: "fex_gpu_v1",
} as const;
