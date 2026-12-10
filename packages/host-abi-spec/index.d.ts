// SPDX-License-Identifier: MIT

export interface LinuxUserPollV1Imports {
  checkpoint(): number;
  poll_needed(): number;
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
  readonly vfsSeqV1: "linux_vfs_seq_v1";
  readonly codeArenaV1: "wasm_code_arena_v1";
  readonly displayV1: "fex_disp_v1";
  readonly audioV1: "fex_audio_v1";
  readonly gpuV1: "fex_gpu_v1";
};
