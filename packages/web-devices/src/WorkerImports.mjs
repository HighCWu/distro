// SPDX-License-Identifier: MIT

import { createDisplayImports } from "./display/DisplayImports.js";
import { createAudioImports } from "./audio/AudioImports.js";
import { createGpuImports } from "./gpu/GpuImports.js";

const DISP_NAMESPACES = ["wasm_display_v1", "fex_disp_v1"];
const AUDIO_NAMESPACES = ["wasm_audio_v1", "fex_audio_v1"];
const GPU_NAMESPACES = ["wasm_gpu_v1", "fex_gpu_v1"];

const I32 = 0x7f;
const I64 = 0x7e;

const displaySignatures = (namespaces) =>
  namespaces.flatMap((module) => [
    { module, name: "surface_create", parameters: [I32, I32, I32, I64, I32], results: [I32] },
    { module, name: "surface_destroy", parameters: [I32], results: [I32] },
    { module, name: "surface_present", parameters: [I32, I32, I32, I32, I32, I32], results: [I32] },
    { module, name: "poll_events", parameters: [I32, I64, I32], results: [I32] },
    { module, name: "clipboard_set", parameters: [I64, I32], results: [I32] },
    { module, name: "clipboard_get", parameters: [I64, I32], results: [I32] },
  ]);

const audioSignatures = (namespaces) =>
  namespaces.flatMap((module) => [
    { module, name: "stream_open", parameters: [I32, I32, I32, I64, I32], results: [I32] },
    { module, name: "stream_write_notify", parameters: [I32, I32], results: [I32] },
    { module, name: "stream_pause", parameters: [I32, I32], results: [I32] },
    { module, name: "stream_close", parameters: [I32], results: [I32] },
  ]);

const gpuSignatures = (namespaces) =>
  namespaces.flatMap((module) => [
    { module, name: "context_create", parameters: [I32, I64, I32, I64, I32], results: [I32] },
    { module, name: "context_destroy", parameters: [I32], results: [I32] },
    { module, name: "submit", parameters: [I32, I32, I32], results: [I32] },
    { module, name: "buffer_readback", parameters: [I32, I32, I64, I64, I32], results: [I32] },
  ]);

/** The declarations are used by the kernel's inert, type-checked import probe. */
export const workerImportFunctions = [
  ...displaySignatures(DISP_NAMESPACES),
  ...audioSignatures(AUDIO_NAMESPACES),
  ...gpuSignatures(GPU_NAMESPACES),
];

const ignoreMessage = () => {};

/** Create @wasys-dev/web-devices as an opt-in @wasys-dev/kernel Worker provider. */
export function createWorkerImportProvider(options = {}, emit = ignoreMessage) {
  const enableDisplay = options?.enableDisplay !== false;
  const enableAudio = options?.enableAudio !== false;
  const enableGpu = options?.enableGpu !== false;
  const adapters = new Set();

  return {
    createInstance({ module, memory, address }) {
      const moduleImports = WebAssembly.Module.imports(module);
      const requestsDisplay =
        enableDisplay && moduleImports.some((entry) => DISP_NAMESPACES.includes(entry.module));
      const requestsAudio =
        enableAudio && moduleImports.some((entry) => AUDIO_NAMESPACES.includes(entry.module));
      const requestsGpu =
        enableGpu && moduleImports.some((entry) => GPU_NAMESPACES.includes(entry.module));

      if ((requestsDisplay || requestsAudio || requestsGpu) && address !== "i64") {
        throw new TypeError("web-devices Worker imports require wasm64");
      }

      let displayBridge;
      let audioBridge;
      let gpuBridge;
      let retired = false;

      const ensureDisplay = () => {
        if (retired) throw new Error("web-devices Worker imports were retired");
        if (!displayBridge) {
          displayBridge = createDisplayImports({
            memory,
            sharedInputRing: options?.sharedInputRing,
            sharedClipboardBuffer: options?.sharedClipboardBuffer,
            onSurfaceCreate(ev) {
              emit({ type: "disp_surface_create", ...ev });
            },
            onSurfaceDestroy(ev) {
              emit({ type: "disp_surface_destroy", ...ev });
            },
            onPresent(ev) {
              const pixels = new Uint8Array(ev.pixels.byteLength);
              pixels.set(ev.pixels);
              emit(
                {
                  type: "disp_surface_present",
                  handle: ev.handle,
                  x: ev.x,
                  y: ev.y,
                  width: ev.width,
                  height: ev.height,
                  flags: ev.flags,
                  pixels,
                },
                [pixels.buffer],
              );
            },
            onClipboardSet(text) {
              emit({ type: "clipboard_set", text });
            },
          });
          emit({
            type: "display_init",
            sharedInputRing: displayBridge.sharedInputRing,
            sharedClipboardBuffer: displayBridge.sharedClipboardBuffer,
          });
        }
        return displayBridge;
      };

      const ensureAudio = () => {
        if (retired) throw new Error("web-devices Worker imports were retired");
        if (!audioBridge) {
          audioBridge = createAudioImports({
            memory,
            sharedRegistrySab: options?.sharedAudioRegistrySab,
            onStreamOpen(ev) {
              emit({ type: "audio_stream_open", ...ev });
            },
            onPcmChunk(chunk) {
              const src = chunk?.samples ?? chunk?.pcm;
              if (!src || src.length === 0) return;
              const pcm = new Float32Array(src.length);
              pcm.set(src);
              emit(
                {
                  type: "audio_pcm_chunk",
                  handle: chunk.handle,
                  sampleRate: chunk.sampleRate,
                  channels: chunk.channels,
                  frames: chunk.channels > 0 ? Math.floor(pcm.length / chunk.channels) : 0,
                  pcm,
                },
                [pcm.buffer],
              );
            },
            onStreamPause(ev) {
              emit({ type: "audio_stream_pause", ...ev });
            },
            onStreamClose(ev) {
              emit({ type: "audio_stream_close", ...ev });
            },
          });
        }
        return audioBridge;
      };

      const ensureGpu = () => {
        if (retired) throw new Error("web-devices Worker imports were retired");
        if (!gpuBridge) {
          gpuBridge = createGpuImports({
            memory,
            display: enableDisplay ? ensureDisplay() : undefined,
            detail: options?.gpuDetail ?? "headless-software-rasterizer",
          });
          emit({
            type: "gpu_backend_info",
            backend: gpuBridge.backendInfo.kind,
            detail: gpuBridge.backendInfo.detail,
            shaderCompiler: gpuBridge.backendInfo.shaderCompiler,
          });
        }
        return gpuBridge;
      };

      // Zero-wrapper hot path: bind the exact function table objects directly.
      const imports = {};
      if (requestsDisplay) {
        const ops = ensureDisplay().imports.wasm_display_v1;
        for (const ns of DISP_NAMESPACES) imports[ns] = ops;
      }
      if (requestsAudio) {
        const ops = ensureAudio().imports.wasm_audio_v1;
        for (const ns of AUDIO_NAMESPACES) imports[ns] = ops;
      }
      if (requestsGpu) {
        const ops = ensureGpu().imports.wasm_gpu_v1;
        for (const ns of GPU_NAMESPACES) imports[ns] = ops;
      }

      // Dynamic libraries loaded via dlopen resolve hostFunctions on wasm64.
      const hostFunctions = new Map();
      if (address === "i64") {
        if (enableDisplay) {
          const ops = displayBridge ? displayBridge.imports.wasm_display_v1 : null;
          const map = ops
            ? new Map(Object.entries(ops))
            : new Map([
                ["surface_create", (w, h, f, p, s) => ensureDisplay().imports.wasm_display_v1.surface_create(w, h, f, p, s)],
                ["surface_destroy", (h) => ensureDisplay().imports.wasm_display_v1.surface_destroy(h)],
                ["surface_present", (h, x, y, w, ht, fl) => ensureDisplay().imports.wasm_display_v1.surface_present(h, x, y, w, ht, fl)],
                ["poll_events", (h, r, m) => ensureDisplay().imports.wasm_display_v1.poll_events(h, r, m)],
                ["clipboard_set", (p, l) => ensureDisplay().imports.wasm_display_v1.clipboard_set(p, l)],
                ["clipboard_get", (p, c) => ensureDisplay().imports.wasm_display_v1.clipboard_get(p, c)],
              ]);
          for (const ns of DISP_NAMESPACES) hostFunctions.set(ns, map);
        }
        if (enableAudio) {
          const ops = audioBridge ? audioBridge.imports.wasm_audio_v1 : null;
          const map = ops
            ? new Map(Object.entries(ops))
            : new Map([
                ["stream_open", (r, c, f, p, cap) => ensureAudio().imports.wasm_audio_v1.stream_open(r, c, f, p, cap)],
                ["stream_write_notify", (h, b) => ensureAudio().imports.wasm_audio_v1.stream_write_notify(h, b)],
                ["stream_pause", (h, p) => ensureAudio().imports.wasm_audio_v1.stream_pause(h, p)],
                ["stream_close", (h) => ensureAudio().imports.wasm_audio_v1.stream_close(h)],
              ]);
          for (const ns of AUDIO_NAMESPACES) hostFunctions.set(ns, map);
        }
        if (enableGpu) {
          const ops = gpuBridge ? gpuBridge.imports.wasm_gpu_v1 : null;
          const map = ops
            ? new Map(Object.entries(ops))
            : new Map([
                ["context_create", (d, cr, cb, st, sb) => ensureGpu().imports.wasm_gpu_v1.context_create(d, cr, cb, st, sb)],
                ["context_destroy", (c) => ensureGpu().imports.wasm_gpu_v1.context_destroy(c)],
                ["submit", (c, w, f) => ensureGpu().imports.wasm_gpu_v1.submit(c, w, f)],
                ["buffer_readback", (c, b, o, d, s) => ensureGpu().imports.wasm_gpu_v1.buffer_readback(c, b, o, d, s)],
              ]);
          for (const ns of GPU_NAMESPACES) hostFunctions.set(ns, map);
        }
      }

      const retire = () => {
        if (retired) return;
        retired = true;
        adapters.delete(retire);
        try {
          gpuBridge?.retire();
        } catch {}
        try {
          audioBridge?.retire();
        } catch {}
        try {
          displayBridge?.retire();
        } catch {}
      };
      adapters.add(retire);

      return {
        imports,
        hostFunctions,
        retire,
      };
    },
    close() {
      for (const retire of [...adapters]) retire();
      adapters.clear();
    },
  };
}
