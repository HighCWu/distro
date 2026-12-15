<!-- SPDX-License-Identifier: MIT -->

# `pithings/unkernel` Open-Source License Audit

Audited against `pithings/unkernel` (`main`, 2026-12-15) to enforce strict
license hygiene across `wasys-dev`:

- **MIT (`SPDX-License-Identifier: MIT`)**: Safe to port/adapt with explicit
  copyright & permission notice preserved in `THIRD_PARTY_NOTICES.md`.
- **GPL-2.0-or-later (`SPDX-License-Identifier: GPL-2.0-or-later`)**: **NEVER**
  copy source code into MIT packages or `wafex`. May only be studied at an
  architectural/protocol level and cleanly re-implemented from standard Linux
  UAPI / Virtio specifications.

## Directory & Module Audit

| Path / Module | SPDX License | Copyright / Upstream | Reuse Policy |
|---|---|---|---|
| `LICENSE-MIT` | MIT | Pooya Parsa `<pooya@pi0.io>` | Notice template for MIT adaptations |
| `js/core/` (56 files: `9p.ts`, `block.ts`, `display.ts`, `input.ts`, `sound.ts`, `sound-ring.ts`, `sound-in-ring.ts`, `virtio-gpu.ts`, `vk.ts`, `vk-exec.ts`, `vk-host.ts`, `vk-formats.ts`, `vk-shader.ts`, `gl.ts`, `gl-gpu.ts`, `gl-stream.ts`, `va*.ts`, `net*.ts`, `vsock.ts`, `usb.ts`, `opfs-disk.ts`, `shm.ts`, `tty.ts`, etc.) | MIT | Pooya Parsa (plus `create-kernel.ts` Kotaro Chikuba, `simd.ts`/`zero-scan.ts` mizchi) | **Reusable** with `THIRD_PARTY_NOTICES.md` attribution |
| `js/web/` (19 files: `audio.ts`, `audio-in.ts`, `disk.ts`, `opfs.ts`, `serial.ts`, `usb.ts`, etc.) | MIT | Pooya Parsa | **Reusable** with `THIRD_PARTY_NOTICES.md` attribution |
| `js/node/` (18 files: `sound.ts`, `disk.ts`, `nodefs.ts`, `net.ts`, etc.) | MIT | Pooya Parsa (plus `fd-read.ts` joshuawm) | **Reusable** with `THIRD_PARTY_NOTICES.md` attribution |
| `gl/bridge/{index.html,main.js,mux.js,relay.js}` | MIT | Pooya Parsa | **Reusable** |
| `web/` (`vite.config.ts`, `*.html`, UI scripts) | MIT | Pooya Parsa | **Reusable** |
| `src/` (`kwemu` Zig aarch64 JIT/emulator) | GPL-2.0-or-later | Pooya Parsa | **DO NOT COPY** |
| `kernel/` (Linux 7.3 + patches + config) | GPL-2.0-or-later | Linux + Pooya Parsa | **DO NOT COPY** (our `sources/linux` uses standard Linux UAPI/Virtio) |
| `vk/icd/` (`icd.c`, `wsi.c`, `spirv.c`, `link.c`, `kwvk.h`) | GPL-2.0-or-later | Pooya Parsa | **DO NOT COPY** |
| `vk/naga/` (Cargo wrapper around `naga`) | GPL-2.0-or-later | Pooya Parsa (`naga` upstream MIT/Apache-2.0) | **DO NOT COPY** wrapper; `wafex` uses standalone SPIR-V/WGSL path |
| `gl/wasm/`, `gl/bridge/vtest-bridge.c` | GPL-2.0-or-later | Pooya Parsa (`virglrenderer` upstream MIT) | **DO NOT COPY** |
| `va/driver/` (`kwva.c`) | GPL-2.0-or-later | Pooya Parsa | **DO NOT COPY** |
| `guest/` (Alpine/Debian rootfs scripts & tools) | GPL-2.0-or-later | Pooya Parsa | **DO NOT COPY** |

## Current Adaptations in `@wasys-dev/kernel`

1. `packages/kernel/src/virtio/sound-ring.ts`: Lock-free SPSC SharedArrayBuffer
   PCM + state-event ring buffer adapted from `unkernel/js/core/sound-ring.ts`
   (MIT), paired with our clean-room `VIRTIO_ID_SOUND` (25) host device in
   `packages/kernel/src/virtio/sound.ts`.
