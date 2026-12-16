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
#define WASYS_DISPLAY_ABI_V1 1
#define WASYS_AUDIO_ABI_V1 1
#define WASYS_GPU_ABI_V1 1
#define WASYS_WAYLAND_ABI_V1 1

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

/* Web device host ABI imports (@wasys-dev/web-devices) */
extern int32_t wasys_display_surface_create(uint32_t width, uint32_t height, uint32_t format,
                                            uint64_t shm_guest_ptr, uint32_t stride_bytes)
  __attribute__((import_module("wasm_display_v1"), import_name("surface_create")));
extern int32_t wasys_display_surface_destroy(int32_t handle)
  __attribute__((import_module("wasm_display_v1"), import_name("surface_destroy")));
extern int32_t wasys_display_surface_present(int32_t handle, uint32_t x, uint32_t y,
                                             uint32_t w, uint32_t h, uint32_t flags)
  __attribute__((import_module("wasm_display_v1"), import_name("surface_present")));
extern int32_t wasys_display_poll_events(int32_t handle, uint64_t ring_ptr, uint32_t max_events)
  __attribute__((import_module("wasm_display_v1"), import_name("poll_events")));
extern int32_t wasys_display_clipboard_set(uint64_t utf8_ptr, uint32_t utf8_len)
  __attribute__((import_module("wasm_display_v1"), import_name("clipboard_set")));
extern int32_t wasys_display_clipboard_get(uint64_t out_ptr, uint32_t out_cap)
  __attribute__((import_module("wasm_display_v1"), import_name("clipboard_get")));

extern int32_t wasys_audio_stream_open(uint32_t sample_rate, uint32_t channels, uint32_t format,
                                       uint64_t ring_guest_ptr, uint32_t capacity_bytes)
  __attribute__((import_module("wasm_audio_v1"), import_name("stream_open")));
extern int32_t wasys_audio_stream_write_notify(int32_t handle, uint32_t bytes_written)
  __attribute__((import_module("wasm_audio_v1"), import_name("stream_write_notify")));
extern int32_t wasys_audio_stream_pause(int32_t handle, uint32_t paused)
  __attribute__((import_module("wasm_audio_v1"), import_name("stream_pause")));
extern int32_t wasys_audio_stream_close(int32_t handle)
  __attribute__((import_module("wasm_audio_v1"), import_name("stream_close")));

extern int32_t wasys_gpu_context_create(int32_t disp_handle, uint64_t cmd_ring_ptr,
                                        uint32_t cmd_ring_bytes, uint64_t staging_ptr,
                                        uint32_t staging_bytes)
  __attribute__((import_module("wasm_gpu_v1"), import_name("context_create")));
extern int32_t wasys_gpu_context_destroy(int32_t ctx_handle)
  __attribute__((import_module("wasm_gpu_v1"), import_name("context_destroy")));
extern int32_t wasys_gpu_submit(int32_t ctx_handle, uint32_t write_offset, uint32_t flags)
  __attribute__((import_module("wasm_gpu_v1"), import_name("submit")));
extern int32_t wasys_gpu_buffer_readback(int32_t ctx_handle, uint32_t buffer_id, uint64_t offset,
                                         uint64_t dst_ptr, uint32_t size_bytes)
  __attribute__((import_module("wasm_gpu_v1"), import_name("buffer_readback")));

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

static inline int32_t wasys_display_surface_create(uint32_t width, uint32_t height, uint32_t format,
                                                   uint64_t shm_guest_ptr, uint32_t stride_bytes) {
  (void)width; (void)height; (void)format; (void)shm_guest_ptr; (void)stride_bytes;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_display_surface_destroy(int32_t handle) {
  (void)handle;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_display_surface_present(int32_t handle, uint32_t x, uint32_t y,
                                                    uint32_t w, uint32_t h, uint32_t flags) {
  (void)handle; (void)x; (void)y; (void)w; (void)h; (void)flags;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_display_poll_events(int32_t handle, uint64_t ring_ptr, uint32_t max_events) {
  (void)handle; (void)ring_ptr; (void)max_events;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_display_clipboard_set(uint64_t utf8_ptr, uint32_t utf8_len) {
  (void)utf8_ptr; (void)utf8_len;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_display_clipboard_get(uint64_t out_ptr, uint32_t out_cap) {
  (void)out_ptr; (void)out_cap;
  return -WASYS_ABI_EOPNOTSUPP;
}

static inline int32_t wasys_audio_stream_open(uint32_t sample_rate, uint32_t channels, uint32_t format,
                                              uint64_t ring_guest_ptr, uint32_t capacity_bytes) {
  (void)sample_rate; (void)channels; (void)format; (void)ring_guest_ptr; (void)capacity_bytes;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_audio_stream_write_notify(int32_t handle, uint32_t bytes_written) {
  (void)handle; (void)bytes_written;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_audio_stream_pause(int32_t handle, uint32_t paused) {
  (void)handle; (void)paused;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_audio_stream_close(int32_t handle) {
  (void)handle;
  return -WASYS_ABI_EOPNOTSUPP;
}

static inline int32_t wasys_gpu_context_create(int32_t disp_handle, uint64_t cmd_ring_ptr,
                                               uint32_t cmd_ring_bytes, uint64_t staging_ptr,
                                               uint32_t staging_bytes) {
  (void)disp_handle; (void)cmd_ring_ptr; (void)cmd_ring_bytes; (void)staging_ptr; (void)staging_bytes;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_gpu_context_destroy(int32_t ctx_handle) {
  (void)ctx_handle;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_gpu_submit(int32_t ctx_handle, uint32_t write_offset, uint32_t flags) {
  (void)ctx_handle; (void)write_offset; (void)flags;
  return -WASYS_ABI_EOPNOTSUPP;
}
static inline int32_t wasys_gpu_buffer_readback(int32_t ctx_handle, uint32_t buffer_id, uint64_t offset,
                                                uint64_t dst_ptr, uint32_t size_bytes) {
  (void)ctx_handle; (void)buffer_id; (void)offset; (void)dst_ptr; (void)size_bytes;
  return -WASYS_ABI_EOPNOTSUPP;
}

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
