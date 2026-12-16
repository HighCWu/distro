// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  HOST_ABI_FALLBACKS,
  HOST_ABI_NAMESPACES,
  HOST_ABI_VERSIONS,
  createHostAbiFallbacks,
} from "../index.mjs";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HEADER_PATH = join(PKG_DIR, "include", "wasm_host_abi.h");

test("HOST_ABI_NAMESPACES, versions, and fallbacks are consistent", () => {
  assert.equal(HOST_ABI_NAMESPACES.userPollV1, "linux_user_poll_v1");
  assert.equal(HOST_ABI_NAMESPACES.userPollV2, "linux_user_poll_v2");
  assert.equal(HOST_ABI_NAMESPACES.signalV1, "linux_signal_v1");
  assert.equal(HOST_ABI_NAMESPACES.signalSyscallV1, "linux_signal_syscall_v1");
  assert.equal(HOST_ABI_NAMESPACES.signalCancelV1, "linux_signal_cancel_v1");
  assert.equal(HOST_ABI_NAMESPACES.vfsSeqV1, "linux_vfs_seq_v1");
  assert.equal(HOST_ABI_NAMESPACES.codeArenaV1, "wasm_code_arena_v1");
  assert.equal(HOST_ABI_NAMESPACES.displayV1, "wasm_display_v1");
  assert.equal(HOST_ABI_NAMESPACES.audioV1, "wasm_audio_v1");
  assert.equal(HOST_ABI_NAMESPACES.gpuV1, "wasm_gpu_v1");
  assert.equal(HOST_ABI_NAMESPACES.waylandV1, "wasm_wayland_v1");
  assert.equal(HOST_ABI_NAMESPACES.legacyCodeArenaV1, "fex_jit_v1");
  assert.equal(HOST_ABI_NAMESPACES.legacyDisplayV1, "fex_disp_v1");
  assert.equal(HOST_ABI_NAMESPACES.legacyAudioV1, "fex_audio_v1");
  assert.equal(HOST_ABI_NAMESPACES.legacyGpuV1, "fex_gpu_v1");
  assert.equal(HOST_ABI_NAMESPACES.legacyWaylandV1, "fex_wl_v1");

  assert.equal(HOST_ABI_VERSIONS.userPollV1, 1);
  assert.equal(HOST_ABI_VERSIONS.userPollV2, 2);
  assert.equal(HOST_ABI_VERSIONS.signalSyscallV1, 1);
  assert.equal(HOST_ABI_VERSIONS.vfsSeqV1, 1);
  assert.equal(HOST_ABI_VERSIONS.codeArenaV1, 1);
  assert.equal(HOST_ABI_VERSIONS.displayV1, 1);
  assert.equal(HOST_ABI_VERSIONS.audioV1, 1);
  assert.equal(HOST_ABI_VERSIONS.gpuV1, 1);
  assert.equal(HOST_ABI_VERSIONS.waylandV1, 1);

  const fallbacks = createHostAbiFallbacks();
  assert.equal(fallbacks.linux_user_poll_v1.checkpoint(), HOST_ABI_FALLBACKS.eopnotsupp);
  assert.equal(fallbacks.linux_user_poll_v1.poll_needed(), HOST_ABI_FALLBACKS.userPollNeededAlways);
  assert.equal(fallbacks.linux_signal_v1.frame(0, 0), HOST_ABI_FALLBACKS.eopnotsupp);
  assert.equal(fallbacks.linux_signal_syscall_v1.abi(), HOST_ABI_FALLBACKS.signalSyscallAbiUnavailable);
  assert.equal(fallbacks.linux_vfs_seq_v1.read(), HOST_ABI_FALLBACKS.vfsSeqUnavailable);
  assert.equal(fallbacks.linux_vfs_seq_v1.ino_seq(1n), HOST_ABI_FALLBACKS.vfsInoSeqUnavailable);
  assert.equal(fallbacks.linux_vfs_seq_v1.ino_dirty(1n, 0n), HOST_ABI_FALLBACKS.vfsInoDirtyFullRefresh);
});

test("wasm_host_abi.h matches import namespaces and compiles with non-wasm fallback stubs", () => {
  const header = readFileSync(HEADER_PATH, "utf8");
  for (const ns of [
    HOST_ABI_NAMESPACES.userPollV1,
    HOST_ABI_NAMESPACES.signalSyscallV1,
    HOST_ABI_NAMESPACES.vfsSeqV1,
    HOST_ABI_NAMESPACES.codeArenaV1,
    HOST_ABI_NAMESPACES.displayV1,
    HOST_ABI_NAMESPACES.audioV1,
    HOST_ABI_NAMESPACES.gpuV1,
  ]) {
    assert.match(header, new RegExp(`import_module\\("${ns}"\\)`));
  }
  assert.match(header, /#define WASYS_USER_POLL_ABI_V1 1/);
  assert.match(header, /#define WASYS_SIGNAL_SYSCALL_ABI_V1 1/);
  assert.match(header, /#define WASYS_VFS_SEQ_ABI_V1 1/);
  assert.match(header, /#define WASYS_CODE_ARENA_ABI_V1 1/);
  assert.match(header, /#define WASYS_DISPLAY_ABI_V1 1/);
  assert.match(header, /#define WASYS_AUDIO_ABI_V1 1/);
  assert.match(header, /#define WASYS_GPU_ABI_V1 1/);
  assert.match(header, /#define WASYS_WAYLAND_ABI_V1 1/);
  assert.match(header, /WASYS_DEFINE_USER_POLL_V1_EXPORTS/);

  const tempDir = mkdtempSync(join(tmpdir(), "host-abi-c-test-"));
  try {
    const src = join(tempDir, "test.c");
    const bin = join(tempDir, "test");
    writeFileSync(
      src,
      `#include <assert.h>
#include "wasm_host_abi.h"
int main(void) {
  assert(wasys_user_poll_checkpoint() == -95);
  assert(wasys_user_poll_needed() == 0);
  assert(wasys_user_poll_try_checkpoint() == 0);
  assert(wasys_signal_syscall_abi() == 0);
  assert(!wasys_signal_syscall_available());
  assert(wasys_vfs_write_seq_read() == 0);
  assert(!wasys_vfs_seq_available());
  assert(wasys_vfs_ino_dirty(1, 0) == -1);
  assert(lowland_vfs_write_seq_read() == 0);
  assert(wasys_display_surface_destroy(1) == -95);
  assert(wasys_audio_stream_close(1) == -95);
  assert(wasys_gpu_context_destroy(1) == -95);
  return 0;
}
`,
    );
    execFileSync("cc", ["-Wall", "-Wextra", "-Werror", `-I${join(PKG_DIR, "include")}`, src, "-o", bin]);
    execFileSync(bin);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
