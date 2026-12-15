/* SPDX-License-Identifier: MIT */
#ifndef WASYS_WASM_HOST_ABI_H
#define WASYS_WASM_HOST_ABI_H
#ifndef LOWLAND_WASM_HOST_ABI_H
#define LOWLAND_WASM_HOST_ABI_H
#endif

#include <stdint.h>

#define WASYS_ABI_EOPNOTSUPP 95
#define WASYS_USER_POLL_ABI_V1 1
#define WASYS_USER_POLL_ABI_V2 2
#define WASYS_USER_POLL_NEEDED_ABI_V1 1
#define WASYS_SIGNAL_ABI_V1 1
#define WASYS_SIGNAL_SYSCALL_ABI_V1 1
#define WASYS_SIGNAL_CANCEL_ABI_V1 1
#define WASYS_VFS_SEQ_ABI_V1 1
#define WASYS_VFS_INO_DIRTY_ABI_V1 1
#define WASYS_VFS_SEQ_UNAVAILABLE 0
#define WASYS_VFS_INO_DIRTY_FULL_REFRESH (-1)
#define WASYS_CODE_ARENA_ABI_V1 1

#ifdef __cplusplus
extern "C" {
#endif

#if defined(__wasm__)

/* Kernel UAPI-backed execution ABI imports (see arch/wasm/include/uapi/asm/wasm_runtime.h) */
extern int32_t wasys_user_poll_checkpoint(void)
  __attribute__((import_module("linux_user_poll_v1"), import_name("checkpoint")));
extern int32_t wasys_user_poll_needed(void)
  __attribute__((import_module("linux_user_poll_v1"), import_name("poll_needed")));

/* Opt-in ABI export for compute-bound loops using linux_user_poll_v1.
 * Callers must also link with -Wl,--export=__tls_base -Wl,--export=__stack_pointer. */
#define WASYS_DEFINE_USER_POLL_V1_EXPORTS() \
  __attribute__((export_name("__wasm_user_poll_abi"), no_sanitize("coverage"))) \
  int32_t __wasm_user_poll_abi(void) { return WASYS_USER_POLL_ABI_V1; }

extern int32_t wasys_signal_syscall_abi(void)
  __attribute__((import_module("linux_signal_syscall_v1"), import_name("abi")));
extern int32_t wasys_signal_syscall_frame(uintptr_t info)
  __attribute__((import_module("linux_signal_syscall_v1"), import_name("frame")));
extern int32_t wasys_signal_syscall_finish(uintptr_t info)
  __attribute__((import_module("linux_signal_syscall_v1"), import_name("finish")));

extern int64_t wasys_vfs_write_seq_read(void)
  __attribute__((import_module("linux_vfs_seq_v1"), import_name("read")));
extern int64_t wasys_vfs_ino_seq(int64_t ino)
  __attribute__((import_module("linux_vfs_seq_v1"), import_name("ino_seq")));
extern int64_t wasys_vfs_ino_dirty(int64_t ino, int64_t since_seq)
  __attribute__((import_module("linux_vfs_seq_v1"), import_name("ino_dirty")));

/* Legacy lowland_* aliases (same Wasm imports) */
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
extern int32_t wasys_code_arena_create(void)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("create")));
extern int32_t wasys_code_arena_destroy(int32_t id)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("destroy")));
extern uint64_t wasys_code_arena_publish(
  int32_t id, uint32_t generation, uint64_t bytes, uint64_t size, uint32_t count)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("publish")));
extern int32_t wasys_code_arena_release(int32_t id, uint32_t generation)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("release")));
extern uint64_t wasys_code_arena_invoke(
  int32_t id, uint32_t generation, uint32_t ordinal, uint64_t frame)
  __attribute__((import_module("wasm_code_arena_v1"), import_name("invoke")));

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

#else /* !__wasm__ graceful fallback stubs */

static inline int32_t wasys_user_poll_checkpoint(void) { return -WASYS_ABI_EOPNOTSUPP; }
static inline int32_t wasys_user_poll_needed(void) { return 0; }
#define WASYS_DEFINE_USER_POLL_V1_EXPORTS() /* no-op on non-wasm */
static inline int32_t wasys_signal_syscall_abi(void) { return 0; }
static inline int32_t wasys_signal_syscall_frame(uintptr_t info) {
  (void)info;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_signal_syscall_finish(uintptr_t info) {
  (void)info;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int64_t wasys_vfs_write_seq_read(void) { return WASYS_VFS_SEQ_UNAVAILABLE; }
static inline int64_t wasys_vfs_ino_seq(int64_t ino) {
  (void)ino;
  return -1;
}
static inline int64_t wasys_vfs_ino_dirty(int64_t ino, int64_t since_seq) {
  (void)ino;
  (void)since_seq;
  return WASYS_VFS_INO_DIRTY_FULL_REFRESH;
}

#define lowland_user_poll_checkpoint wasys_user_poll_checkpoint
#define lowland_user_poll_needed wasys_user_poll_needed
#define lowland_vfs_write_seq_read wasys_vfs_write_seq_read
#define lowland_vfs_ino_seq wasys_vfs_ino_seq
#define lowland_vfs_ino_dirty wasys_vfs_ino_dirty

#endif /* __wasm__ */

/* Portable negotiation helpers */
static inline int32_t wasys_user_poll_try_checkpoint(void) {
  if (!wasys_user_poll_needed()) return 0;
  return wasys_user_poll_checkpoint();
}

static inline int wasys_vfs_seq_available(void) {
  return wasys_vfs_write_seq_read() > 0;
}

static inline int wasys_signal_syscall_available(void) {
  return wasys_signal_syscall_abi() == WASYS_SIGNAL_SYSCALL_ABI_V1;
}

#ifdef __cplusplus
}
#endif

#endif /* WASYS_WASM_HOST_ABI_H */
