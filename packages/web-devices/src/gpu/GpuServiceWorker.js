// SPDX-License-Identifier: MIT
import { createGpuImports } from "./GpuImports.js";
import { createIndexedDbWgslCache, createNagaSpirvCompiler } from "./NagaSpirvBridge.js";

let prewarmedGpuDevice = null;
let prewarmedGpuAdapter = null;
let prewarmedGpuFormat = "bgra8unorm";
let prewarmedAdapterDetail = "";
let prewarmedNagaCompile;
let prewarmedWgslHydrated = 0;
let prewarmedWgslLoaded = false;
let prewarmReason = "not-started";
let uncapturedErrorCount = 0;
let lastUncapturedError = "";
let gpuErrorPostCount = 0;
const MAX_GPU_ERROR_POSTS = 20;
let gpuTracePostCount = 0;
let swapPresentTraceCount = 0;
let bufferReadbackTraceCount = 0;
const MAX_GPU_TRACE_POSTS = 200;
if (typeof self?.location?.search === "string" && self.location.search.includes("gpuTrace=1")) {
  globalThis.__fexGpuTrace = true;
}
let deviceLostCount = 0;
let lastDeviceLostReason = "";
let lastDeviceLostMessage = "";
const prewarmedWgslCache = createIndexedDbWgslCache("fex-wgsl-cache-v1", { maxEntries: 1024 });
const postGpuTrace = (line) => {
  if (gpuTracePostCount < MAX_GPU_TRACE_POSTS) {
    gpuTracePostCount++;
    try {
      self.postMessage({ type: "gpu_trace", line: String(line || "") });
    } catch {}
  }
};
if (globalThis.__fexGpuTrace) {
  globalThis.__fexGpuTraceCallback = postGpuTrace;
}
const postGpuError = (message, countOverride = null) => {
  const count = countOverride ?? uncapturedErrorCount;
  if (gpuErrorPostCount < MAX_GPU_ERROR_POSTS) {
    gpuErrorPostCount++;
    try {
      self.postMessage({ type: "gpu_error", count, message: String(message || "") });
    } catch {}
  } else if (gpuErrorPostCount === MAX_GPU_ERROR_POSTS) {
    gpuErrorPostCount++;
    try {
      self.postMessage({
        type: "gpu_error",
        count,
        message: `rate-limit reached (${MAX_GPU_ERROR_POSTS}+ gpu errors); suppressing further per-error posts`,
      });
    } catch {}
  }
};
const onUncapturedError = (ev) => {
  uncapturedErrorCount++;
  const msg = ev?.error?.message || String(ev?.error || ev);
  lastUncapturedError = msg;
  console.warn("[fex-gpu-service] uncapturederror:", msg);
  postGpuError(`uncapturederror: ${msg}`, uncapturedErrorCount);
};

let gpuBridge = null;
let gpuFns = null;
let initPromise = null;
let bridgeEpoch = 0;
let shuttingDown = false;
let shutdownPromise = null;
let activeWebgpuCtx = null;
let activeEffectiveCanvasCtx = null;
let activeWgpuCanvas = null;
let activeGlCanvas = null;
const attachedPorts = new Set();
const detachedPendingPorts = new WeakSet();
const portContexts = new Map();
const bitmapTransfer = [null];
const frameBitmapMsg = {
  type: "gpu_frame_bitmap",
  bitmap: null,
  backend: "",
  detail: "",
  width: 0,
  height: 0,
};
const wgslPutMsg = { type: "wgsl_cache_put", hash: "", wgsl: "" };

async function prewarmResources() {
  const gNav = globalThis.navigator;
  const gpuTask = prewarmedGpuDevice
    ? Promise.resolve()
    : gNav?.gpu?.requestAdapter
    ? gNav.gpu
        .requestAdapter({ powerPreference: "high-performance" })
        .catch(() => null)
        .then(async (adapter) => adapter ?? (await gNav.gpu?.requestAdapter?.()))
        .then(async (adapter) => adapter ?? (await gNav.gpu?.requestAdapter?.({ forceFallbackAdapter: true })))
        .then(async (adapter) => {
          if (!adapter || shuttingDown) {
            prewarmReason = shuttingDown ? "closed" : "no-adapter";
            return;
          }
          prewarmedGpuAdapter = adapter;
          const wantFeatures = ["texture-compression-bc", "bgra8unorm-storage", "timestamp-query"].filter((f) =>
            Boolean(adapter.features?.has?.(f)),
          );
          let dev = null;
          if (wantFeatures.length > 0) {
            try {
              dev = await adapter.requestDevice?.({ requiredFeatures: wantFeatures });
            } catch {
              dev = null;
            }
          }
          if (!dev) {
            dev = await adapter.requestDevice?.();
          }
          if (!dev) {
            prewarmReason = "no-device";
            prewarmedGpuAdapter = null;
            return;
          }
          if (shuttingDown) {
            try {
              dev.destroy?.();
            } catch {}
            prewarmedGpuAdapter = null;
            return;
          }
          dev.addEventListener?.("uncapturederror", onUncapturedError);
          if (dev.lost && typeof dev.lost.then === "function") {
            dev.lost.then(
              (info) => {
                if (shuttingDown) return;
                deviceLostCount++;
                lastDeviceLostReason = String(info?.reason || "unknown");
                lastDeviceLostMessage = String(info?.message || "");
                if (prewarmedGpuDevice === dev) {
                  prewarmedGpuDevice = null;
                  prewarmedGpuAdapter = null;
                  prewarmReason = `lost:${lastDeviceLostReason}`;
                  try {
                    dev.removeEventListener?.("uncapturederror", onUncapturedError);
                  } catch {}
                }
                try {
                  self.postMessage({
                    type: "gpu_device_lost",
                    reason: lastDeviceLostReason,
                    message: lastDeviceLostMessage,
                    deviceLostCount,
                  });
                } catch {}
                postGpuError(`device.lost (${lastDeviceLostReason}): ${lastDeviceLostMessage}`, uncapturedErrorCount);
              },
              () => {},
            );
          }
          prewarmedGpuDevice = dev;
          prewarmReason = "ready";
          prewarmedGpuFormat = gNav.gpu?.getPreferredCanvasFormat?.() || "bgra8unorm";
          prewarmedAdapterDetail = String(
            adapter.info?.description || adapter.info?.architecture || adapter.info?.vendor || "webgpu-adapter",
          );
        })
        .catch((err) => {
          prewarmReason = "error:" + String(err);
        })
    : ((prewarmReason = "no-navigator-gpu"), Promise.resolve());

  const fetchFn = globalThis.fetch;
  const nagaTask =
    !prewarmedNagaCompile && typeof fetchFn === "function"
      ? fetchFn("/naga_spv_wgsl.wasm")
          .then(async (res) => {
            if (!res?.ok) return;
            const bytes = await res.arrayBuffer();
            if (bytes && bytes.byteLength > 0) {
              prewarmedNagaCompile = createNagaSpirvCompiler(bytes);
            }
          })
          .catch(() => {})
      : Promise.resolve();

  const idbTask = prewarmedWgslLoaded
    ? Promise.resolve()
    : prewarmedWgslCache
        .loadAll()
        .then((count) => {
          prewarmedWgslHydrated = count;
          prewarmedWgslLoaded = true;
        })
        .catch(() => {});

  let timeoutId = null;
  try {
    await Promise.race([
      Promise.allSettled([gpuTask, nagaTask, idbTask]).then(() => undefined),
      new Promise((resolve) => {
        timeoutId = setTimeout(() => {
          if (!prewarmedGpuDevice && prewarmReason === "not-started") {
            prewarmReason = "timeout-5000ms";
          }
          resolve();
        }, 5000);
      }),
    ]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

async function ensureInitialized() {
  if (gpuBridge) return gpuBridge;
  if (!initPromise) {
    const epochAtStart = bridgeEpoch;
    initPromise = (async () => {
      try {
        await prewarmResources();
        if (shuttingDown) {
          try {
            prewarmedGpuDevice?.destroy?.();
          } catch {}
          prewarmedGpuDevice = null;
          return null;
        }
        if (epochAtStart !== bridgeEpoch) {
          return null;
        }
        const OffscreenCtor = globalThis.OffscreenCanvas;
      let wgpuCanvas;
      let glCanvas;
      let webgpuCtx = null;
      let webgl2Ctx = null;
      let glDetail = "";
      let webgpuFailReason = "";

      if (prewarmedGpuDevice && OffscreenCtor) {
        try {
          wgpuCanvas = new OffscreenCtor(256, 256);
          webgpuCtx = wgpuCanvas.getContext("webgpu");
          if (webgpuCtx?.configure) {
            const srgbViewFmt =
              prewarmedGpuFormat === "bgra8unorm" || prewarmedGpuFormat === "rgba8unorm"
                ? `${prewarmedGpuFormat}-srgb`
                : null;
            try {
              webgpuCtx.configure({
                device: prewarmedGpuDevice,
                format: prewarmedGpuFormat,
                usage: 0x10 | 0x01 | 0x02, // RENDER_ATTACHMENT | COPY_SRC | COPY_DST
                alphaMode: "opaque",
                ...(srgbViewFmt ? { viewFormats: [srgbViewFmt] } : {}),
              });
            } catch {
              webgpuCtx.configure({
                device: prewarmedGpuDevice,
                format: prewarmedGpuFormat,
                alphaMode: "opaque",
              });
            }
            activeWebgpuCtx = webgpuCtx;
            activeWgpuCanvas = wgpuCanvas;
          } else {
            webgpuFailReason = "webgpuCtx.configure unavailable";
            webgpuCtx = null;
          }
        } catch (err) {
          webgpuFailReason = "configure threw: " + String(err);
          webgpuCtx = null;
        }
        if (!webgpuCtx && wgpuCanvas) {
          try {
            wgpuCanvas.width = 0;
            wgpuCanvas.height = 0;
          } catch {}
          wgpuCanvas = undefined;
        }
      } else {
        webgpuFailReason = !prewarmedGpuDevice
          ? "prewarmedGpuDevice is null (" + prewarmReason + ")"
          : "OffscreenCanvas unavailable";
      }

      if (OffscreenCtor) {
        try {
          glCanvas = new OffscreenCtor(256, 256);
          webgl2Ctx = glCanvas.getContext("webgl2", { preserveDrawingBuffer: true, antialias: false });
          if (webgl2Ctx) {
            glDetail = String(webgl2Ctx.getParameter?.(0x1f01) || "webgl2-offscreen");
            activeGlCanvas = glCanvas;
          }
        } catch {
          webgl2Ctx = null;
        }
        if (!webgl2Ctx && glCanvas) {
          try {
            glCanvas.width = 0;
            glCanvas.height = 0;
          } catch {}
          glCanvas = undefined;
        }
      }

      if (!webgpuCtx) {
        console.warn(
          "[fex-gpu-service] webgpu unavailable, falling back:",
          webgpuFailReason || prewarmReason || "unknown",
        );
      }

      const workerWgslCache = {
        backend: prewarmedWgslCache.backend,
        get: (hash) => (shuttingDown ? undefined : prewarmedWgslCache.get(hash)),
        set: (hash, wgsl) => {
          if (shuttingDown) return Promise.resolve();
          try {
            wgslPutMsg.hash = hash;
            wgslPutMsg.wgsl = wgsl;
            self.postMessage(wgslPutMsg);
          } catch {
            // Ignore postMessage failure if worker channel is closing.
          } finally {
            wgslPutMsg.hash = "";
            wgslPutMsg.wgsl = "";
          }
          return prewarmedWgslCache.set(hash, wgsl);
        },
        loadAll: (targetMap) => (shuttingDown ? Promise.resolve(0) : prewarmedWgslCache.loadAll(targetMap)),
        flush: () => prewarmedWgslCache.flush?.(),
        close: () => prewarmedWgslCache.close?.(),
        size: () => prewarmedWgslCache.size(),
        getStats: () =>
          typeof prewarmedWgslCache.getStats === "function"
            ? prewarmedWgslCache.getStats()
            : { backend: prewarmedWgslCache.backend, entries: prewarmedWgslCache.size() },
      };

      if (globalThis.__fexGpuTrace) {
        globalThis.__fexGpuTraceCallback = postGpuTrace;
      }
      const isSwiftShader = Boolean(webgpuCtx && /swiftshader/i.test(prewarmedAdapterDetail || ""));
      let swiftshaderOffscreenTex = null;
      let swiftshaderOffscreenView = null;
      let swiftshaderStagingBuf = null;
      let swiftshaderStagingBytes = 0;
      let swiftshaderReadbackInFlight = false;
      let swiftshaderPendingReadback = null;
      let swiftshaderReadbackChain = Promise.resolve();
      const ensureSwiftshaderOffscreenTex = (w, h) => {
        const width = Math.max(1, w | 0);
        const height = Math.max(1, h | 0);
        if (
          swiftshaderOffscreenTex &&
          swiftshaderOffscreenTex.width === width &&
          swiftshaderOffscreenTex.height === height
        ) {
          return swiftshaderOffscreenTex;
        }
        try {
          swiftshaderOffscreenTex?.destroy?.();
        } catch {}
        const RENDER_ATT = typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage.RENDER_ATTACHMENT : 0x10;
        const COPY_DST = typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage.COPY_DST : 0x02;
        const COPY_SRC = typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage.COPY_SRC : 0x01;
        const tex = prewarmedGpuDevice.createTexture({
          size: [width, height, 1],
          format: "rgba8unorm",
          usage: RENDER_ATT | COPY_DST | COPY_SRC,
        });
        swiftshaderOffscreenView = tex.createView();
        swiftshaderOffscreenTex = {
          width,
          height,
          format: "rgba8unorm",
          usage: RENDER_ATT | COPY_DST | COPY_SRC,
          _raw: tex,
          createView: () => swiftshaderOffscreenView,
          destroy: () => tex.destroy?.(),
        };
        return swiftshaderOffscreenTex;
      };
      const effectiveCanvasCtx = isSwiftShader
        ? {
            configure(desc) {
              ensureSwiftshaderOffscreenTex(
                desc?.width || wgpuCanvas?.width || 640,
                desc?.height || wgpuCanvas?.height || 480,
              );
            },
            getCurrentTexture() {
              return ensureSwiftshaderOffscreenTex(wgpuCanvas?.width || 640, wgpuCanvas?.height || 480);
            },
            unconfigure() {
              try {
                swiftshaderOffscreenTex?.destroy?.();
              } catch {}
              swiftshaderOffscreenTex = null;
              swiftshaderOffscreenView = null;
              try {
                swiftshaderStagingBuf?.destroy?.();
              } catch {}
              swiftshaderStagingBuf = null;
              swiftshaderStagingBytes = 0;
              swiftshaderReadbackInFlight = false;
              swiftshaderPendingReadback = null;
            },
          }
        : webgpuCtx;
      activeEffectiveCanvasCtx = effectiveCanvasCtx;
      const runSwiftshaderReadback = async ({ texObj, w, h, detailStr, epoch }) => {
        try {
          const liveTex = swiftshaderOffscreenTex?._raw ? swiftshaderOffscreenTex : texObj;
          if (shuttingDown || epoch !== bridgeEpoch || !liveTex?._raw || !prewarmedGpuDevice) {
            return;
          }
          const readW = Math.max(1, liveTex.width | 0);
          const readH = Math.max(1, liveTex.height | 0);
          const bytesPerRow = Math.ceil((readW * 4) / 256) * 256;
          const needed = bytesPerRow * readH;
          const MAP_READ = typeof GPUBufferUsage !== "undefined" ? GPUBufferUsage.MAP_READ : 0x0001;
          const COPY_DST = typeof GPUBufferUsage !== "undefined" ? GPUBufferUsage.COPY_DST : 0x0008;
          if (!swiftshaderStagingBuf || swiftshaderStagingBytes < needed) {
            try {
              swiftshaderStagingBuf?.destroy?.();
            } catch {}
            swiftshaderStagingBuf = prewarmedGpuDevice.createBuffer({
              size: needed,
              usage: MAP_READ | COPY_DST,
            });
            swiftshaderStagingBytes = needed;
          }
          const staging = swiftshaderStagingBuf;
          const enc = prewarmedGpuDevice.createCommandEncoder();
          enc.copyTextureToBuffer(
            { texture: liveTex._raw },
            { buffer: staging, bytesPerRow, rowsPerImage: readH },
            { width: readW, height: readH, depthOrArrayLayers: 1 },
          );
          prewarmedGpuDevice.queue.submit([enc.finish()]);
          const READ_MODE = typeof GPUMapMode !== "undefined" ? GPUMapMode.READ : 1;
          try {
            await staging.mapAsync(READ_MODE);
          } catch {
            return;
          }
          if (shuttingDown || epoch !== bridgeEpoch) {
            try {
              staging.unmap();
            } catch {}
            return;
          }
          let rgbaBytes;
          try {
            const mapped = new Uint8Array(staging.getMappedRange(0, needed));
            if (bytesPerRow === readW * 4) {
              rgbaBytes = new Uint8ClampedArray(mapped);
            } else {
              rgbaBytes = new Uint8ClampedArray(readW * readH * 4);
              for (let row = 0; row < readH; row++) {
                const srcOff = row * bytesPerRow;
                rgbaBytes.set(mapped.subarray(srcOff, srcOff + readW * 4), row * readW * 4);
              }
            }
          } finally {
            try {
              staging.unmap();
            } catch {}
          }
          const bitmap =
            typeof createImageBitmap === "function" && typeof ImageData === "function"
              ? await createImageBitmap(new ImageData(rgbaBytes, readW, readH))
              : null;
          if (shuttingDown || epoch !== bridgeEpoch) {
            bitmap?.close?.();
            return;
          }
          if (swapPresentTraceCount < 5) {
            swapPresentTraceCount++;
            const bitmapSize = bitmap ? `${bitmap.width}x${bitmap.height}` : "none";
            const bitmapValid = Boolean(bitmap && bitmap.width > 0 && bitmap.height > 0);
            postGpuTrace(
              `[fex-gpu-trace] present#${swapPresentTraceCount} backend=webgpu:${detailStr} presentMode=swiftshader-readback canvasSize=${readW}x${readH} bitmapSize=${bitmapSize} bitmapValid=${bitmapValid} uncapturedErrorCount=${uncapturedErrorCount} lastUncapturedError=${JSON.stringify(lastUncapturedError || "")}`,
            );
          }
          if (!bitmap) return;
          frameBitmapMsg.bitmap = bitmap;
          frameBitmapMsg.backend = "webgpu";
          frameBitmapMsg.detail = detailStr;
          frameBitmapMsg.width = readW;
          frameBitmapMsg.height = readH;
          bitmapTransfer[0] = bitmap;
          try {
            self.postMessage(frameBitmapMsg, bitmapTransfer);
          } catch {
            bitmap.close?.();
          } finally {
            bitmapTransfer[0] = null;
            frameBitmapMsg.bitmap = null;
          }
        } finally {
          if (swiftshaderPendingReadback && !shuttingDown && swiftshaderPendingReadback.epoch === bridgeEpoch) {
            const next = swiftshaderPendingReadback;
            swiftshaderPendingReadback = null;
            swiftshaderReadbackChain = runSwiftshaderReadback(next).catch(() => {});
          } else {
            swiftshaderPendingReadback = null;
            swiftshaderReadbackInFlight = false;
          }
        }
      };
      gpuBridge = createGpuImports({
        allowPerContextMemory: true,
        maxContexts: 64,
        gpuDevice: webgpuCtx ? prewarmedGpuDevice : undefined,
        canvasContext: effectiveCanvasCtx,
        canvas: wgpuCanvas,
        gl: webgl2Ctx,
        glCanvas,
        glDetail,
        format: isSwiftShader ? "rgba8unorm" : prewarmedGpuFormat,
        detail: webgpuCtx ? prewarmedAdapterDetail || "webgpu" : glDetail || "trace",
        nagaCompile: prewarmedNagaCompile,
        persistentCache: workerWgslCache,
        debugTrace: Boolean(globalThis.__fexGpuTrace),
        onTrace: postGpuTrace,
        onSwapBuffers(ev) {
          if (shuttingDown) return;
          const isWebgl2 = ev.backend === "webgl2" && webgl2Ctx && glCanvas;
          if (!isWebgl2 && isSwiftShader && prewarmedGpuDevice) {
            const texObj = swiftshaderOffscreenTex || ensureSwiftshaderOffscreenTex(
              ev.width || wgpuCanvas?.width || 640,
              ev.height || wgpuCanvas?.height || 480,
            );
            if (!texObj?._raw) return;
            const w = Math.max(1, texObj.width | 0);
            const h = Math.max(1, texObj.height | 0);
            const detailStr = ev.detail || prewarmedAdapterDetail || "webgpu";
            const reqJob = { texObj, w, h, detailStr, epoch: bridgeEpoch };
            if (swiftshaderReadbackInFlight) {
              swiftshaderPendingReadback = reqJob;
              return;
            }
            swiftshaderReadbackInFlight = true;
            swiftshaderReadbackChain = Promise.resolve()
              .then(() => runSwiftshaderReadback(reqJob))
              .catch(() => {});
            return;
          }
          const srcCanvas = isWebgl2 ? glCanvas : wgpuCanvas;
          if (!srcCanvas) return;
          if (isWebgl2) {
            webgl2Ctx.flush?.();
          }
          const bitmap = srcCanvas.transferToImageBitmap?.();
          if (swapPresentTraceCount < 5) {
            swapPresentTraceCount++;
            const backendLabel = isWebgl2 ? "webgl2" : `webgpu:${ev.detail || prewarmedAdapterDetail || "webgpu"}`;
            const canvasSize = `${srcCanvas.width}x${srcCanvas.height}`;
            const bitmapSize = bitmap ? `${bitmap.width}x${bitmap.height}` : "none";
            const bitmapValid = Boolean(bitmap && bitmap.width > 0 && bitmap.height > 0);
            postGpuTrace(
              `[fex-gpu-trace] present#${swapPresentTraceCount} backend=${backendLabel} canvasSize=${canvasSize} bitmapSize=${bitmapSize} bitmapValid=${bitmapValid} uncapturedErrorCount=${uncapturedErrorCount} lastUncapturedError=${JSON.stringify(lastUncapturedError || "")}`,
            );
          }
          if (!bitmap) return;
          frameBitmapMsg.bitmap = bitmap;
          frameBitmapMsg.backend = isWebgl2 ? "webgl2" : "webgpu";
          frameBitmapMsg.detail = isWebgl2
            ? ev.detail || glDetail
            : ev.detail || prewarmedAdapterDetail || "webgpu";
          frameBitmapMsg.width = srcCanvas.width;
          frameBitmapMsg.height = srcCanvas.height;
          bitmapTransfer[0] = bitmap;
          try {
            self.postMessage(frameBitmapMsg, bitmapTransfer);
          } catch {
            bitmap.close?.();
          } finally {
            bitmapTransfer[0] = null;
            frameBitmapMsg.bitmap = null;
          }
        },
      });

      gpuFns = gpuBridge.imports.fex_gpu_v1;
      const wgslStats =
        typeof prewarmedWgslCache.getStats === "function"
          ? prewarmedWgslCache.getStats()
          : null;
      self.postMessage({
        type: "gpu_backend_info",
        backend: gpuBridge.backendInfo.kind,
        detail: gpuBridge.backendInfo.detail,
        shaderCompiler: gpuBridge.backendInfo.shaderCompiler,
        wgslCache: prewarmedWgslCache.backend,
        wgslCacheEntries: wgslStats?.entries ?? prewarmedWgslHydrated,
        wgslCacheMaxEntries: wgslStats?.maxEntries ?? 1024,
        wgslCacheHits: wgslStats?.hits ?? 0,
        wgslCacheMisses: wgslStats?.misses ?? 0,
        wgslCacheEvictions: wgslStats?.evictions ?? 0,
        wgslCacheErrors: wgslStats?.idbErrors ?? 0,
        uncapturedErrorCount,
        ...(lastUncapturedError ? { lastUncapturedError } : {}),
        deviceLostCount,
        ...(lastDeviceLostReason ? { lastDeviceLostReason } : {}),
      });
      return gpuBridge;
      } catch (err) {
        initPromise = null;
        if (!gpuBridge) {
          try {
            activeEffectiveCanvasCtx?.unconfigure?.();
          } catch {}
          if (activeWebgpuCtx && activeWebgpuCtx !== activeEffectiveCanvasCtx) {
            try {
              activeWebgpuCtx.unconfigure?.();
            } catch {}
          }
          activeEffectiveCanvasCtx = null;
          activeWebgpuCtx = null;
          if (activeWgpuCanvas) {
            try {
              activeWgpuCanvas.width = 0;
              activeWgpuCanvas.height = 0;
            } catch {}
            activeWgpuCanvas = null;
          }
          if (activeGlCanvas) {
            try {
              activeGlCanvas.width = 0;
              activeGlCanvas.height = 0;
            } catch {}
            activeGlCanvas = null;
          }
        }
        gpuFns = gpuBridge?.imports?.fex_gpu_v1 ?? null;
      const wgslStats =
          typeof prewarmedWgslCache.getStats === "function"
            ? prewarmedWgslCache.getStats()
            : null;
        try {
          self.postMessage({
            type: "gpu_backend_info",
            backend: "error",
            detail: err?.message || String(err),
            shaderCompiler: "none",
            wgslCache: prewarmedWgslCache.backend,
            wgslCacheEntries: wgslStats?.entries ?? prewarmedWgslHydrated,
            wgslCacheHits: wgslStats?.hits ?? 0,
            wgslCacheMisses: wgslStats?.misses ?? 0,
            wgslCacheErrors: wgslStats?.idbErrors ?? 0,
          });
        } catch {}
        throw err;
      }
    })();
  }
  return initPromise;
}

// Start prewarming immediately on worker startup.
void ensureInitialized();

// Each MessagePort delivery can wrap the same backing store in a fresh
// SharedArrayBuffer. Only keep the most recent wrapper strongly reachable.
let ctrlViewCache = new WeakMap();
let lastCtrlSab = null;
let lastCtrlView = null;

function getCtrlView(sab) {
  if (sab === lastCtrlSab && lastCtrlView !== null) {
    return lastCtrlView;
  }
  let view = ctrlViewCache.get(sab);
  if (!view) {
    view = new Int32Array(sab);
    ctrlViewCache.set(sab, view);
  }
  lastCtrlSab = sab;
  lastCtrlView = view;
  return view;
}

const GPU_CTRL_INFLIGHT_IDX = 2;

function notifyCtrl(ctrl, rc) {
  Atomics.store(ctrl, 1, rc | 0);
  Atomics.store(ctrl, 0, 1);
  Atomics.notify(ctrl, 0);
}

function isValidCtrlBuffer(ctrl) {
  return Boolean(ctrl && typeof ctrl.byteLength === "number" && ctrl.byteLength >= 8 && (ctrl.byteLength & 3) === 0);
}

function handleRpc(bridge, req, port) {
  if (!req || !isValidCtrlBuffer(req.ctrl)) return;
  const ctrl = getCtrlView(req.ctrl);
  let rc = -22;
  try {
    const fns = gpuFns ?? bridge.imports.fex_gpu_v1;
    switch (req.op) {
      case "submit":
        if (req.asyncSubmit) {
          try {
            if (Array.isArray(req.commands) && typeof bridge?.executeDecodedBatch === "function") {
              bridge.executeDecodedBatch(req.ctxHandle, req.commands, req.flags);
            } else {
              fns.submit(req.ctxHandle, req.writeOffset, req.flags);
            }
          } catch (err) {
            console.warn("[fex-gpu-service] async submit error:", err);
            postGpuError(`async submit error: ${err?.message || String(err)}`, uncapturedErrorCount);
          } finally {
            if (ctrl.length > GPU_CTRL_INFLIGHT_IDX) {
              Atomics.sub(ctrl, GPU_CTRL_INFLIGHT_IDX, 1);
              Atomics.notify(ctrl, GPU_CTRL_INFLIGHT_IDX, 1);
            }
          }
          return;
        }
        rc = fns.submit(req.ctxHandle, req.writeOffset, req.flags);
        break;
      case "buffer_readback": {
        const readOffset = typeof req.offset === "bigint" ? Number(req.offset) : Number(req.offset ?? 0);
        const dstAddr = typeof req.dstPtr === "bigint" ? Number(req.dstPtr) : Number(req.dstPtr ?? 0);
        const readSize = typeof req.size === "bigint" ? Number(req.size) : Number(req.size ?? 0);
        if (
          !Number.isSafeInteger(req.bufferId) ||
          req.bufferId <= 0 ||
          req.bufferId > 0xffffffff ||
          !Number.isSafeInteger(readOffset) ||
          readOffset < 0 ||
          !Number.isSafeInteger(readSize) ||
          readSize < 0 ||
          readSize > 0xffffffff ||
          !Number.isSafeInteger(readOffset + readSize) ||
          (req.dstPtr !== undefined && (!Number.isSafeInteger(dstAddr) || dstAddr < 0))
        ) {
          rc = -22;
          break;
        }
        // Reacquire the buffer after mapAsync, since Wasm memory may grow
        // while the GPU copy is in flight. Never retain the mapped view.
        const store = req.memory && req.dstPtr !== undefined
          ? (bytes) => {
              const buf = req.memory.buffer;
              if (!buf || dstAddr <= 0 || dstAddr > buf.byteLength || bytes.byteLength > buf.byteLength - dstAddr) {
                return -22;
              }
              new Uint8Array(buf, dstAddr, bytes.byteLength).set(bytes);
              return bytes.byteLength;
            }
          : undefined;
        const readbackFn =
          typeof bridge?.backend?.readBuffer === "function"
            ? () => bridge.backend.readBuffer(req.bufferId, readOffset, readSize, req.ctxHandle, store)
            : typeof bridge?.readBuffer === "function"
              ? () => bridge.readBuffer(req.bufferId, readOffset, readSize, dstAddr, req.memory)
              : typeof fns?.buffer_readback === "function" && req.dstPtr !== undefined
                ? () => fns.buffer_readback(req.ctxHandle, req.bufferId, BigInt(req.offset ?? 0), BigInt(req.dstPtr ?? 0), readSize)
                : null;
        if (!readbackFn) {
          rc = -38;
          break;
        }
        Promise.resolve()
          .then(readbackFn)
          .then((result) => {
            if (bufferReadbackTraceCount < 5) {
              bufferReadbackTraceCount++;
              const bytesLogged =
                result instanceof Uint8Array
                  ? result.byteLength
                  : typeof result === "number"
                    ? result
                    : 0;
              postGpuTrace(
                `[fex-gpu-trace] buffer_readback#${bufferReadbackTraceCount} buf=${req.bufferId} off=${readOffset} size=${readSize} bytes=${bytesLogged} dstAddr=${dstAddr}`,
              );
            }
            if (typeof result === "number") {
              notifyCtrl(ctrl, result);
              return;
            }
            if (result instanceof Uint8Array && store) {
              // Backends without a mapped-view callback return an owned copy.
              notifyCtrl(ctrl, store(result));
              return;
            }
            if (result instanceof Uint8Array && port) {
              const isExactNonSab =
                !(typeof SharedArrayBuffer === "function" && result.buffer instanceof SharedArrayBuffer) &&
                result.byteOffset === 0 &&
                result.byteLength === result.buffer.byteLength;
              const copy = isExactNonSab ? result : result.slice();
              // Transferring the buffer detaches this view before postMessage returns.
              const transferredBytes = copy.byteLength;
              port.postMessage({ type: "buffer_readback_done", id: req.id, data: copy }, [copy.buffer]);
              notifyCtrl(ctrl, transferredBytes);
              return;
            }
            notifyCtrl(ctrl, result ? 0 : -2);
          })
          .catch((err) => {
            console.warn("[fex-gpu-service] buffer_readback error:", err);
            postGpuError(`buffer_readback error: ${err?.message || String(err)}`, uncapturedErrorCount);
            notifyCtrl(ctrl, -22);
          });
        return;
      }
      case "context_create":
        rc = fns.context_create(
          req.dispHandle,
          req.cmdRingPtr,
          req.cmdRingBytes,
          req.stagingPtr,
          req.stagingBytes,
          req.memory,
        );
        if (rc > 0 && port) {
          let ctxSet = portContexts.get(port);
          if (!ctxSet) {
            ctxSet = new Set();
            portContexts.set(port, ctxSet);
          }
          ctxSet.add(rc);
        }
        break;
      case "context_destroy":
        rc = fns.context_destroy(req.ctxHandle);
        if (port) {
          const ctxSet = portContexts.get(port);
          if (ctxSet) {
            ctxSet.delete(req.ctxHandle);
            if (ctxSet.size === 0) portContexts.delete(port);
          }
        }
        ctrlViewCache.delete(req.ctrl);
        if (lastCtrlSab === req.ctrl) {
          lastCtrlSab = null;
          lastCtrlView = null;
        }
        break;
      default:
        rc = -22;
        break;
    }
  } catch (err) {
    console.warn("[fex-gpu-service] rpc error:", err);
    postGpuError(`rpc error: ${err?.message || String(err)}`, uncapturedErrorCount);
    rc = -22;
  }
  notifyCtrl(ctrl, rc);
}

function buildGpuStatus() {
  const wgslStats =
    typeof prewarmedWgslCache.getStats === "function"
      ? prewarmedWgslCache.getStats()
      : null;
  return {
    backend: gpuBridge?.backendInfo?.kind ?? (shuttingDown ? "closed" : "pending"),
    detail: gpuBridge?.backendInfo?.detail ?? prewarmedAdapterDetail ?? "",
    shaderCompiler: gpuBridge?.backendInfo?.shaderCompiler ?? (prewarmedNagaCompile ? "naga" : "none"),
    wgslCache: prewarmedWgslCache.backend,
    wgslCacheEntries: wgslStats?.entries ?? prewarmedWgslHydrated,
    wgslCacheMaxEntries: wgslStats?.maxEntries ?? 1024,
    wgslCacheHits: wgslStats?.hits ?? 0,
    wgslCacheMisses: wgslStats?.misses ?? 0,
    wgslCacheEvictions: wgslStats?.evictions ?? 0,
    wgslCacheErrors: wgslStats?.idbErrors ?? 0,
    uncapturedErrorCount,
    ...(lastUncapturedError ? { lastUncapturedError } : {}),
    deviceLostCount,
    ...(lastDeviceLostReason ? { lastDeviceLostReason } : {}),
    attachedPorts: attachedPorts.size,
    shuttingDown,
  };
}

function cleanupActiveBridge() {
  for (const port of attachedPorts) {
    try {
      port.onmessage = null;
      port.close();
    } catch {}
  }
  attachedPorts.clear();
  portContexts.clear();
  ctrlViewCache = new WeakMap();
  lastCtrlSab = null;
  lastCtrlView = null;
  initPromise = null;
  bridgeEpoch++;
  try {
    activeEffectiveCanvasCtx?.unconfigure?.();
  } catch {}
  if (activeWebgpuCtx && activeWebgpuCtx !== activeEffectiveCanvasCtx) {
    try {
      activeWebgpuCtx.unconfigure?.();
    } catch {}
  }
  activeEffectiveCanvasCtx = null;
  activeWebgpuCtx = null;
  if (activeWgpuCanvas) {
    try {
      activeWgpuCanvas.width = 0;
      activeWgpuCanvas.height = 0;
    } catch {}
    activeWgpuCanvas = null;
  }
  if (activeGlCanvas) {
    try {
      activeGlCanvas.width = 0;
      activeGlCanvas.height = 0;
    } catch {}
    activeGlCanvas = null;
  }
  try {
    gpuBridge?.retire();
  } catch {}
  gpuBridge = null;
  gpuFns = null;
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init") {
    if (msg.gpuTrace) {
      globalThis.__fexGpuTrace = true;
      globalThis.__fexGpuTraceCallback = postGpuTrace;
    } else if (msg.gpuTrace === false) {
      globalThis.__fexGpuTrace = false;
      globalThis.__fexGpuTraceCallback = null;
    }
    return;
  }
  if (msg.type === "get_status") {
    const status = { type: "gpu_status", ...buildGpuStatus() };
    try {
      if (msg.port && typeof msg.port.postMessage === "function") {
        msg.port.postMessage(status);
      } else {
        self.postMessage(status);
      }
    } catch {}
    return;
  }
  if (msg.type === "attach_client" && msg.port) {
    if (shuttingDown) {
      try {
        msg.port.close();
      } catch {}
      return;
    }
    detachedPendingPorts.delete(msg.port);
    const epochAtStart = bridgeEpoch;
    let bridge = null;
    try {
      bridge = await ensureInitialized();
    } catch (err) {
      console.warn("[fex-gpu-service] attach_client init failed:", err);
      try {
        msg.port.close();
      } catch {}
      return;
    }
    if (
      shuttingDown ||
      !bridge ||
      detachedPendingPorts.has(msg.port) ||
      epochAtStart !== bridgeEpoch ||
      bridge !== gpuBridge
    ) {
      detachedPendingPorts.delete(msg.port);
      try {
        msg.port.close();
      } catch {}
      return;
    }
    attachedPorts.add(msg.port);
    msg.port.onmessage = (ev) => {
      if (!ev.data) return;
      if (shuttingDown || !gpuBridge) {
        if (isValidCtrlBuffer(ev.data.ctrl)) {
          const c = getCtrlView(ev.data.ctrl);
          if (ev.data.asyncSubmit) {
            if (c.length > GPU_CTRL_INFLIGHT_IDX) {
              Atomics.sub(c, GPU_CTRL_INFLIGHT_IDX, 1);
              Atomics.notify(c, GPU_CTRL_INFLIGHT_IDX, 1);
            }
          } else {
            notifyCtrl(c, -19);
          }
        }
        return;
      }
      handleRpc(bridge, ev.data, msg.port);
    };
    msg.port.start();
  } else if (msg.type === "detach_client" && msg.port) {
    if (!attachedPorts.delete(msg.port)) {
      detachedPendingPorts.add(msg.port);
    }
    const leakedCtxs = portContexts.get(msg.port);
    if (leakedCtxs) {
      const fns = gpuFns ?? gpuBridge?.imports?.fex_gpu_v1;
      for (const ctxHandle of leakedCtxs) {
        try {
          fns?.context_destroy?.(ctxHandle);
        } catch {}
      }
      portContexts.delete(msg.port);
    }
    lastCtrlSab = null;
    lastCtrlView = null;
    try {
      msg.port.onmessage = null;
      msg.port.close();
    } catch {}
  } else if (msg.type === "reset") {
    cleanupActiveBridge();
    try {
      await prewarmedWgslCache.flush?.();
    } catch {}
    uncapturedErrorCount = 0;
    lastUncapturedError = "";
    gpuErrorPostCount = 0;
    gpuTracePostCount = 0;
    swapPresentTraceCount = 0;
    bufferReadbackTraceCount = 0;
    try {
      self.postMessage({ type: "gpu_reset_done" });
    } catch {}
  } else if (msg.type === "shutdown") {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      shuttingDown = true;
      prewarmedNagaCompile = undefined;
      cleanupActiveBridge();
      try {
        await prewarmedWgslCache.flush?.();
      } catch {}
      try {
        await prewarmedWgslCache.close?.();
      } catch {}
      try {
        prewarmedGpuDevice?.removeEventListener?.("uncapturederror", onUncapturedError);
        prewarmedGpuDevice?.destroy?.();
      } catch {}
      prewarmedGpuDevice = null;
      prewarmedGpuAdapter = null;
      prewarmReason = "closed";
      prewarmedAdapterDetail = "";
      prewarmedWgslHydrated = 0;
      prewarmedWgslLoaded = false;
      uncapturedErrorCount = 0;
      lastUncapturedError = "";
      deviceLostCount = 0;
      lastDeviceLostReason = "";
      lastDeviceLostMessage = "";
      self.close();
    })();
    return shutdownPromise;
  }
};
