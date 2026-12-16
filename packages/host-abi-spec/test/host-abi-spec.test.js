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
} from "../src/index.js";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HEADER_PATH = join(PKG_DIR, "include", "wasm_host_abi.h");

test("HOST_ABI_NAMESPACES, versions, and fallbacks are consistent", () => {
  assert.equal(HOST_ABI_NAMESPACES.userPollV1, "linux_user_poll_v1");
  assert.equal(HOST_ABI_NAMESPACES.userPollV2, "linux_user_poll_v2");
  assert.equal(HOST_ABI_NAMESPACES.signalV1, "linux_signal_v1");
  assert.equal(HOST_ABI_NAMESPACES.signalSyscallV1, "linux_signal_syscall_v1");
  assert.equal(HOST_ABI_NAMESPACES.signalCancelV1, "linux_signal_cancel_v1");
  assert.equal(HOST_ABI_NAMESPACES.vfsSeqV1, "linux_vfs_seq_v1");
  assert.equal(HOST_ABI_NAMESPACES.codeArena, "wasm_code_arena");
  assert.equal(HOST_ABI_NAMESPACES.display, "wasm_display");
  assert.equal(HOST_ABI_NAMESPACES.audio, "wasm_audio");
  assert.equal(HOST_ABI_NAMESPACES.gpu, "wasm_gpu");
  assert.equal(HOST_ABI_NAMESPACES.wayland, "wasm_wayland");
  assert.equal(HOST_ABI_NAMESPACES.execMem, "wasm_exec_mem");
  assert.equal("legacyCodeArenaV1" in HOST_ABI_NAMESPACES, false);

  assert.equal(HOST_ABI_VERSIONS.userPollV1, 1);
  assert.equal(HOST_ABI_VERSIONS.userPollV2, 2);
  assert.equal(HOST_ABI_VERSIONS.signalSyscallV1, 1);
  assert.equal(HOST_ABI_VERSIONS.vfsSeqV1, 1);
  assert.equal(HOST_ABI_VERSIONS.codeArena, 1);
  assert.equal(HOST_ABI_VERSIONS.display, 1);
  assert.equal(HOST_ABI_VERSIONS.audio, 1);
  assert.equal(HOST_ABI_VERSIONS.gpu, 1);
  assert.equal(HOST_ABI_VERSIONS.wayland, 1);
  assert.equal(HOST_ABI_VERSIONS.execMem, 1);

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
    HOST_ABI_NAMESPACES.codeArena,
    HOST_ABI_NAMESPACES.execMem,
    HOST_ABI_NAMESPACES.display,
    HOST_ABI_NAMESPACES.audio,
    HOST_ABI_NAMESPACES.gpu,
  ]) {
    assert.match(header, new RegExp(`import_module\\("${ns}"\\)`));
  }
  assert.match(header, /#define WASYS_USER_POLL_ABI_V1 1/);
  assert.match(header, /#define WASYS_SIGNAL_SYSCALL_ABI_V1 1/);
  assert.match(header, /#define WASYS_VFS_SEQ_ABI_V1 1/);
  assert.match(header, /#define WASYS_CODE_ARENA_ABI 1/);
  assert.match(header, /#define WASYS_DISPLAY_ABI 1/);
  assert.match(header, /#define WASYS_AUDIO_ABI 1/);
  assert.match(header, /#define WASYS_GPU_ABI 1/);
  assert.match(header, /#define WASYS_WAYLAND_ABI 1/);
  assert.match(header, /WASYS_DEFINE_USER_POLL_V1_EXPORTS/);
  assert.doesNotMatch(header, /lowland_/i);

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
