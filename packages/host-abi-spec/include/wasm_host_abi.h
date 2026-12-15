/* SPDX-License-Identifier: MIT */
#ifndef LOWLAND_WASM_HOST_ABI_H
#define LOWLAND_WASM_HOST_ABI_H

#include <stdint.h>

#if defined(__wasm__)

/* Kernel UAPI-backed execution ABI imports (see arch/wasm/include/uapi/asm/wasm_runtime.h) */
extern int32_t lowland_user_poll_checkpoint(void)
  __attribute__((import_module("linux_user_poll_v1"), import_name("checkpoint")));
extern int32_t lowland_user_poll_needed(void)
  __attribute__((import_module("linux_user_poll_v1"), import_name("poll_needed")));
extern int64_t lowland_vfs_write_seq_read(void)
  __attribute__((import_module("linux_vfs_seq_v1"), import_name("read")));
extern int64_t lowland_vfs_ino_seq(int64_t ino)
  __attribute__((import_module("linux_vfs_seq_v1"), import_name("ino_seq")));
extern int64_t lowland_vfs_ino_dirty(int64_t ino, int64_t since_seq)
  __attribute__((import_module("linux_vfs_seq_v1"), import_name("ino_dirty")));

/* MIT Host Platform ABI imports (@wasys-dev/code-arena) */
#if __SIZEOF_POINTER__ == 8
extern int32_t lowland_code_arena_create(void)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("create")));
extern int32_t lowland_code_arena_destroy(int32_t id)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("destroy")));
extern uint64_t lowland_code_arena_publish(
  int32_t id, uint32_t generation, uint64_t bytes, uint64_t size, uint32_t count)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("publish")));
extern int32_t lowland_code_arena_release(int32_t id, uint32_t generation)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("release")));
extern uint64_t lowland_code_arena_invoke(
  int32_t id, uint32_t generation, uint32_t ordinal, uint64_t frame)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("invoke")));

#endif /* memory64 */
#endif /* __wasm__ */

#endif /* LOWLAND_WASM_HOST_ABI_H */
