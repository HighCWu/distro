// SPDX-License-Identifier: MIT

export const RECOMMENDED_LINUX_CHROME_FLAGS =
  "google-chrome --enable-unsafe-webgpu --enable-features=Vulkan --use-gl=angle --use-angle=vulkan --enable-webgl --ignore-gpu-blocklist";

const SOFTWARE_RENDERER_RE =
  /swiftshader|llvmpipe|softpipe|software|subzero|basic render driver|microsoft basic/i;

export function isSoftwareRenderer(text) {
  if (!text) return false;
  return SOFTWARE_RENDERER_RE.test(String(text));
}

export function isAngleVulkanRenderer(text) {
  if (!text) return false;
  const normalized = String(text);
  return /angle\b/i.test(normalized) && /vulkan/i.test(normalized) && !isSoftwareRenderer(normalized);
}

function detectPlatform(userAgent) {
  const ua = String(userAgent || "");
  if (/linux/i.test(ua) && !/android/i.test(ua)) return "linux";
  if (/windows/i.test(ua)) return "windows";
  if (/macintosh|mac os x/i.test(ua)) return "macos";
  return "other";
}

function formatWebGpuSummary(webgpu, workerGpuBackend) {
  if (workerGpuBackend && workerGpuBackend.backend === "webgpu") {
    return workerGpuBackend.detail ? `webgpu:${workerGpuBackend.detail}` : "webgpu";
  }
  if (!webgpu || !webgpu.supported) return "unsupported";
  if (!webgpu.hasAdapter) return "no-adapter";
  const parts = [webgpu.vendor, webgpu.architecture, webgpu.device, webgpu.description].filter(Boolean);
  const label = parts.length > 0 ? parts.join(" / ") : "adapter";
  return webgpu.isFallbackAdapter ? `${label} (fallback)` : label;
}

function formatWebGl2Summary(webgl2) {
  if (!webgl2 || !webgl2.supported) return "unavailable";
  return webgl2.unmaskedRenderer || webgl2.renderer || webgl2.vendor || "webgl2";
}

function hasHardwareMainThreadWebGpu(webgpu) {
  if (!webgpu || !webgpu.supported || !webgpu.hasAdapter) return false;
  if (webgpu.isFallbackAdapter) return false;
  const combined = [webgpu.vendor, webgpu.architecture, webgpu.device, webgpu.description]
    .filter(Boolean)
    .join(" ");
  return !isSoftwareRenderer(combined);
}

function isSoftwareWebGpuAdapter(webgpu) {
  if (!webgpu || !webgpu.hasAdapter) return false;
  if (webgpu.isFallbackAdapter) return true;
  const combined = [webgpu.vendor, webgpu.architecture, webgpu.device, webgpu.description]
    .filter(Boolean)
    .join(" ");
  return isSoftwareRenderer(combined);
}

export function evaluateBrowserEnvironment(snapshot, options = {}) {
  const snap = snapshot || {};
  const requireDisplay = Boolean(options.requireDisplay);
  const requireGpu = Boolean(options.requireGpu);
  const requireAudio = Boolean(options.requireAudio);

  const platform = detectPlatform(snap.userAgent);
  const isLinux = platform === "linux";
  const recommendedCommand = isLinux
    ? RECOMMENDED_LINUX_CHROME_FLAGS
    : "google-chrome --enable-unsafe-webgpu --enable-webgl --ignore-gpu-blocklist";

  const checks = [];
  const warnings = [];
  const errors = [];
  const notes = [];

  const pushCheck = (code, level, title, detail) => {
    const entry = { code, level, title, detail };
    checks.push(entry);
    if (level === "error") errors.push(entry);
    else if (level === "warn") warnings.push(entry);
    else if (level === "info") notes.push(entry);
  };

  if (!snap.crossOriginIsolated || !snap.hasSharedArrayBuffer) {
    pushCheck(
      "cross_origin_isolated",
      "error",
      "缺少跨源隔离 / SharedArrayBuffer 不可用 (COOP/COEP missing)",
      `当前页面状态 crossOriginIsolated=${Boolean(snap.crossOriginIsolated)}, SharedArrayBuffer=${Boolean(snap.hasSharedArrayBuffer)}。请通过 HTTPS 或 http://127.0.0.1 启动，并确保响应头包含 Cross-Origin-Opener-Policy: same-origin 与 Cross-Origin-Embedder-Policy: require-corp。`,
    );
  } else {
    pushCheck(
      "cross_origin_isolated",
      "ok",
      "COOP/COEP 跨源隔离与 SharedArrayBuffer 就绪",
      "crossOriginIsolated=true, SharedArrayBuffer=available",
    );
  }

  if (!snap.hasWasm64Shared) {
    pushCheck(
      "wasm64_shared_memory",
      "error",
      "不支持 Wasm64 Shared WebAssembly.Memory (memory64 + shared)",
      "浏览器未启用 WebAssembly memory64 + shared memory。请使用 Chrome / Chromium 133+（或开启 WebAssembly Memory64 支持）。",
    );
  } else {
    pushCheck(
      "wasm64_shared_memory",
      "ok",
      "Wasm64 Shared WebAssembly.Memory 就绪",
      "address='i64' + shared=true supported",
    );
  }

  const webgpu = snap.webgpu || null;
  const webgl2 = snap.webgl2 || null;
  const workerGpu = snap.workerGpuBackend || null;
  const workerHardwareWebGpu =
    workerGpu?.backend === "webgpu" && !isSoftwareRenderer(workerGpu.detail);
  const mainHardwareWebGpu = hasHardwareMainThreadWebGpu(webgpu);
  const hasHardwareWebGpu = mainHardwareWebGpu || workerHardwareWebGpu;

  const workerSoftwareWebGpu =
    workerGpu?.backend === "webgpu" && isSoftwareRenderer(workerGpu.detail);

  if (requireGpu) {
    if (hasHardwareWebGpu) {
      pushCheck(
        "webgpu",
        "ok",
        "硬件 WebGPU 可用",
        `Adapter: ${formatWebGpuSummary(webgpu, workerGpu)}`,
      );
    } else if ((webgpu && webgpu.hasAdapter && isSoftwareWebGpuAdapter(webgpu)) || workerSoftwareWebGpu) {
      pushCheck(
        "webgpu_software",
        "warn",
        "WebGPU 正在使用软件回退渲染 (SwiftShader/Software WebGPU)",
        `检测到 WebGPU 适配器为软件回退 (${formatWebGpuSummary(webgpu, workerGpu)})，3D/Vulkan 帧率将明显下降。Linux Chrome 请在 chrome://flags 开启 #enable-unsafe-webgpu 与 #enable-vulkan，或使用推荐参数重启浏览器。`,
      );
    } else {
      pushCheck(
        "webgpu_unavailable",
        "warn",
        "未检测到可用硬件 WebGPU / Vulkan 适配器",
        `主线程 navigator.gpu 未返回可用适配器 (${formatWebGpuSummary(webgpu, workerGpu)})，Vulkan/WebGPU 将退化为软件或无法硬件加速。请在 chrome://flags 启用 #enable-unsafe-webgpu、#enable-vulkan 并将 #use-angle 设为 Vulkan，或使用下方推荐命令行启动 Chrome。`,
      );
    }
  }

  if (requireGpu && hasHardwareWebGpu && webgpu) {
    if (webgpu.hasTextureCompressionBc === false) {
      pushCheck(
        "webgpu_bc_unavailable",
        "info",
        "WebGPU 适配器未报告 texture-compression-bc 特性",
        "BCn 压缩纹理将回退为 RGBA8 解压上传（可能增加显存与带宽占用）。",
      );
    }
    if (webgpu.hasTimestampQuery === false) {
      pushCheck(
        "webgpu_timestamp_query_unavailable",
        "info",
        "WebGPU 适配器未报告 timestamp-query 特性",
        "GPU timestamp query 将回退为 noop/0 占位。",
      );
    }
  }

  const webglRendererText = webgl2 ? webgl2.unmaskedRenderer || webgl2.renderer || "" : "";
  if (requireDisplay || requireGpu) {
    if (!webgl2 || !webgl2.supported) {
      pushCheck(
        "webgl2_unavailable",
        "warn",
        "WebGL2 上下文不可用",
        "浏览器未能创建 webgl2 上下文。请确认已启用硬件加速及 --enable-webgl（否则 OpenGL/ES 与 WebGL2 画面扫描输出将无法运行或退化）。",
      );
    } else if (isSoftwareRenderer(webglRendererText)) {
      pushCheck(
        "webgl2_software",
        "warn",
        "WebGL2 正在使用软件渲染 (SwiftShader / llvmpipe)",
        `检测到 WebGL2 渲染器为 "${webglRendererText}"。请传入 --use-gl=angle --use-angle=vulkan --enable-webgl --ignore-gpu-blocklist 启用硬件加速。`,
      );
    } else {
      pushCheck(
        "webgl2",
        "ok",
        "硬件 WebGL2 可用",
        `Renderer: ${webglRendererText}`,
      );
    }

    if (isLinux && hasHardwareWebGpu && (!webgl2?.supported || !isAngleVulkanRenderer(webglRendererText))) {
      pushCheck(
        "linux_vulkan_angle_mismatch",
        "warn",
        "Linux Chrome Vulkan 与 WebGL2 后端不匹配警告 (高风险卡死/黑屏)",
        `检测到硬件 WebGPU/Vulkan 已启用，但 WebGL2 未使用 ANGLE-Vulkan（当前: "${formatWebGl2Summary(webgl2)}"）。在 Linux X11 Chrome 上开启 --enable-features=Vulkan 时若未同时指定 --use-gl=angle --use-angle=vulkan --enable-webgl，首帧 WebGL2 提交可能触发 Chrome GPU 进程 99% CPU 自旋死锁！`,
      );
    }
  }

  if (requireGpu && workerGpu?.backend === "software") {
    pushCheck(
      "worker_gpu_software",
      "warn",
      "Worker GPU 后端已降级为软件光栅器 (SoftwareRasterizer)",
      `Worker 实际运行在 software 模式 (${workerGpu.detail || "no hardware gpu"})。请按下方推荐参数启用 WebGPU 与 ANGLE-Vulkan WebGL2。`,
    );
  } else if (requireGpu && workerGpu?.backend === "error") {
    pushCheck(
      "worker_gpu_error",
      "warn",
      "Worker GPU 初始化失败 (GpuServiceWorker error)",
      `Worker GPU 后端初始化出错 (${workerGpu.detail || "unknown error"})。`,
    );
  }

  const audio = snap.audio || null;
  if (requireAudio || requireDisplay) {
    if (!audio || !audio.hasAudioContext || !audio.hasAudioWorklet) {
      pushCheck(
        "audio_worklet_unavailable",
        "warn",
        "WebAudio AudioWorklet 不可用",
        "当前环境缺少 AudioContext 或 AudioWorkletNode，ALSA/SDL 音频输出将静音或无法播放。",
      );
    } else {
      pushCheck(
        "audio_worklet",
        "ok",
        "WebAudio AudioWorklet 可用",
        audio.state ? `state=${audio.state}` : "AudioContext + AudioWorklet ready",
      );
      if (audio.state === "suspended") {
        pushCheck(
          "audio_autoplay_suspended",
          "info",
          "WebAudio 处于 suspended（需要页面点击触发）",
          "浏览器自动播放策略暂停了 AudioContext，点击画布或页面任意位置即可恢复音频输出。",
        );
      }
    }
  }

  const opfs = snap.opfs || null;
  if (opfs) {
    if (opfs.supported) {
      pushCheck(
        "opfs",
        "ok",
        "OPFS 私有文件系统可用",
        opfs.hasSyncAccessHandle ? "getDirectory + SyncAccessHandle ready" : "getDirectory ready",
      );
    } else {
      pushCheck(
        "opfs_unavailable",
        options.requireOpfs ? "warn" : "info",
        "OPFS 私有文件系统不可用",
        `navigator.storage.getDirectory 不可用 (${opfs.error || "unsupported"})，持久化磁盘镜像与快照将退化为内存模式。`,
      );
    }
  }

  const webgpuFeatures =
    webgpu && webgpu.hasAdapter && typeof webgpu.hasTextureCompressionBc === "boolean"
      ? `bc=${webgpu.hasTextureCompressionBc ? "on" : "off"},ts=${webgpu.hasTimestampQuery ? "on" : "off"}`
      : null;

  const severity = errors.length > 0 ? "error" : warnings.length > 0 ? "warn" : "ok";
  return {
    ok: errors.length === 0,
    severity,
    platform,
    checks,
    warnings,
    errors,
    notes,
    recommendedCommand,
    summary: {
      webgpu: formatWebGpuSummary(webgpu, workerGpu),
      webgpuFeatures,
      webgl2: formatWebGl2Summary(webgl2),
      opfs: opfs ? (opfs.supported ? "ready" : "unavailable") : "unknown",
      crossOriginIsolated: Boolean(snap.crossOriginIsolated),
      hasSharedArrayBuffer: Boolean(snap.hasSharedArrayBuffer),
      wasm64Shared: Boolean(snap.hasWasm64Shared),
    },
  };
}

let cachedWasm64Shared = null;

function probeWasm64Shared() {
  if (cachedWasm64Shared !== null) return cachedWasm64Shared;
  try {
    if (typeof WebAssembly?.Memory !== "function") {
      cachedWasm64Shared = false;
      return false;
    }
    const mem = new WebAssembly.Memory({
      initial: 1n,
      maximum: 1n,
      address: "i64",
      shared: true,
    });
    cachedWasm64Shared = mem instanceof WebAssembly.Memory;
    return cachedWasm64Shared;
  } catch {
    cachedWasm64Shared = false;
    return false;
  }
}

function makeWebGpuResult(supported, adapter = null, info = null) {
  if (!supported || !adapter) {
    return {
      supported,
      hasAdapter: false,
      isFallbackAdapter: false,
      hasTextureCompressionBc: false,
      hasTimestampQuery: false,
      vendor: "",
      architecture: "",
      device: "",
      description: "",
    };
  }
  let adapterInfo = null;
  try {
    adapterInfo = adapter.info || null;
  } catch {
    adapterInfo = null;
  }
  let hasTextureCompressionBc = false;
  let hasTimestampQuery = false;
  try {
    const features = adapter.features;
    if (features && typeof features.has === "function") {
      hasTextureCompressionBc = Boolean(features.has("texture-compression-bc"));
      hasTimestampQuery = Boolean(features.has("timestamp-query"));
    }
  } catch {
    // Ignore feature inspection errors on restricted adapters.
  }
  const resolved = info || adapterInfo || {};
  return {
    supported: true,
    hasAdapter: true,
    isFallbackAdapter: Boolean(adapter.isFallbackAdapter || resolved.isFallbackAdapter),
    hasTextureCompressionBc,
    hasTimestampQuery,
    vendor: String(resolved.vendor || ""),
    architecture: String(resolved.architecture || ""),
    device: String(resolved.device || ""),
    description: String(resolved.description || ""),
  };
}

function withTimeout(promise, timeoutMs, fallbackValue = null) {
  let timer = null;
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  return Promise.race([
    guarded,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallbackValue), ms);
    }),
  ]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

function hasAdapterMetadata(info) {
  return Boolean(info && (info.vendor || info.architecture || info.device || info.description));
}

const WEBGPU_TIMEOUT_SENTINEL = Symbol("webgpu-timeout");

export async function probeWebGpu(timeoutMs = 2500) {
  let gpu = null;
  try {
    gpu = globalThis.navigator?.gpu ?? null;
  } catch {
    return makeWebGpuResult(false);
  }
  if (!gpu || typeof gpu.requestAdapter !== "function") {
    return makeWebGpuResult(false);
  }

  try {
    let adapter = await withTimeout(
      Promise.resolve().then(() => gpu.requestAdapter({ powerPreference: "high-performance" })),
      timeoutMs,
      WEBGPU_TIMEOUT_SENTINEL,
    ).catch(() => null);
    if (adapter === WEBGPU_TIMEOUT_SENTINEL) {
      return makeWebGpuResult(true);
    }
    if (!adapter) {
      adapter = await withTimeout(
        Promise.resolve().then(() => gpu.requestAdapter()),
        timeoutMs,
        WEBGPU_TIMEOUT_SENTINEL,
      ).catch(() => null);
      if (adapter === WEBGPU_TIMEOUT_SENTINEL) {
        return makeWebGpuResult(true);
      }
    }
    if (!adapter) {
      adapter = await withTimeout(
        Promise.resolve().then(() => gpu.requestAdapter({ forceFallbackAdapter: true })),
        timeoutMs,
        WEBGPU_TIMEOUT_SENTINEL,
      ).catch(() => null);
      if (adapter === WEBGPU_TIMEOUT_SENTINEL) {
        return makeWebGpuResult(true);
      }
    }
    if (!adapter) {
      return makeWebGpuResult(true);
    }
    let info = null;
    try {
      info = adapter.info || null;
    } catch {
      info = null;
    }
    if (!hasAdapterMetadata(info) && typeof adapter.requestAdapterInfo === "function") {
      const requested = await withTimeout(
        Promise.resolve().then(() => adapter.requestAdapterInfo()),
        timeoutMs,
      ).catch(() => null);
      if (requested) info = requested;
    }
    return makeWebGpuResult(true, adapter, info);
  } catch {
    return makeWebGpuResult(true);
  }
}

const OPFS_TIMEOUT_SENTINEL = Symbol("opfs-timeout");

export async function probeOpfs(timeoutMs = 2500) {
  let hasSyncAccessHandle = false;
  let hasGetDirectory = false;
  try {
    hasSyncAccessHandle =
      typeof globalThis.FileSystemFileHandle?.prototype?.createSyncAccessHandle === "function";
    const storage = globalThis.navigator?.storage;
    hasGetDirectory = typeof storage?.getDirectory === "function";
    if (!hasGetDirectory) {
      return {
        supported: false,
        hasGetDirectory: false,
        hasSyncAccessHandle,
        error: "storage.getDirectory unavailable",
      };
    }
    const root = await withTimeout(storage.getDirectory(), timeoutMs, OPFS_TIMEOUT_SENTINEL);
    if (root === OPFS_TIMEOUT_SENTINEL) {
      return {
        supported: false,
        hasGetDirectory: true,
        hasSyncAccessHandle,
        error: "opfs-timeout",
      };
    }
    return {
      supported: Boolean(root),
      hasGetDirectory: true,
      hasSyncAccessHandle,
      error: root ? "" : "getDirectory returned null",
    };
  } catch (err) {
    return {
      supported: false,
      hasGetDirectory,
      hasSyncAccessHandle,
      error: String(err?.message || err || "opfs-error"),
    };
  }
}

function probeWebGl2() {
  try {
    let canvas = null;
    if (typeof globalThis.document?.createElement === "function") {
      canvas = globalThis.document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
    } else if (typeof globalThis.OffscreenCanvas === "function") {
      canvas = new globalThis.OffscreenCanvas(1, 1);
    }
    if (!canvas || typeof canvas.getContext !== "function") {
      return {
        supported: false,
        vendor: "",
        renderer: "",
        unmaskedVendor: "",
        unmaskedRenderer: "",
      };
    }
    const gl = canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: false });
    if (!gl) {
      return {
        supported: false,
        vendor: "",
        renderer: "",
        unmaskedVendor: "",
        unmaskedRenderer: "",
      };
    }
    const vendor = String(gl.getParameter(gl.VENDOR) || "");
    const renderer = String(gl.getParameter(gl.RENDERER) || "");
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const unmaskedVendor = ext ? String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) || "") : "";
    const unmaskedRenderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "") : "";
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return {
      supported: true,
      vendor,
      renderer,
      unmaskedVendor,
      unmaskedRenderer,
    };
  } catch {
    return {
      supported: false,
      vendor: "",
      renderer: "",
      unmaskedVendor: "",
      unmaskedRenderer: "",
    };
  }
}

function probeAudio() {
  try {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    const hasAudioContext = typeof AudioCtx === "function";
    const hasAudioWorklet =
      typeof globalThis.AudioWorkletNode === "function" ||
      Boolean(
        AudioCtx?.prototype &&
          typeof AudioCtx.prototype === "object" &&
          "audioWorklet" in AudioCtx.prototype,
      );
    return {
      hasAudioContext,
      hasAudioWorklet,
      state: null,
    };
  } catch {
    return {
      hasAudioContext: false,
      hasAudioWorklet: false,
      state: null,
    };
  }
}

export async function probeBrowserEnvironment(options = {}) {
  const timeoutMs = options.timeoutMs ?? 2500;
  const [webgpu, opfs] = await Promise.all([probeWebGpu(timeoutMs), probeOpfs(timeoutMs)]);
  let userAgent = "";
  try {
    userAgent = String(globalThis.navigator?.userAgent || "");
  } catch {
    userAgent = "";
  }
  const snapshot = {
    userAgent,
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
    hasSharedArrayBuffer: typeof globalThis.SharedArrayBuffer === "function",
    hasWasm64Shared: probeWasm64Shared(),
    webgpu,
    webgl2: probeWebGl2(),
    audio: probeAudio(),
    opfs,
    workerGpuBackend: options.workerGpuBackend ?? null,
  };
  const report = evaluateBrowserEnvironment(snapshot, options);
  return { snapshot, report };
}

export function renderEnvDiagnosticsBanner(container, report) {
  const doc = globalThis.document;
  if (!container || !report || typeof doc?.createElement !== "function") return;
  if (typeof container.replaceChildren === "function") {
    container.replaceChildren();
  } else {
    container.textContent = "";
  }

  const isError = report.severity === "error";
  const isWarn = report.severity === "warn";
  const palette = isError
    ? { bg: "#fef2f2", border: "#dc2626", fg: "#7f1d1d", badgeBg: "#dc2626", label: "ENV ERROR" }
    : isWarn
      ? { bg: "#fffbeb", border: "#d97706", fg: "#78350f", badgeBg: "#d97706", label: "ENV WARNING" }
      : { bg: "#f0fdf4", border: "#16a34a", fg: "#14532d", badgeBg: "#16a34a", label: "ENV OK" };

  container.style.border = `1px solid ${palette.border}`;
  container.style.background = palette.bg;
  container.style.color = palette.fg;
  container.style.borderRadius = "6px";
  container.style.padding = isError || isWarn ? "10px 12px" : "6px 10px";

  const header = doc.createElement("div");
  header.style.display = "flex";
  header.style.flexWrap = "wrap";
  header.style.alignItems = "center";
  header.style.gap = "8px";

  const badge = doc.createElement("span");
  badge.textContent = palette.label;
  badge.style.background = palette.badgeBg;
  badge.style.color = "#fff";
  badge.style.padding = "1px 6px";
  badge.style.borderRadius = "4px";
  badge.style.fontWeight = "700";
  header.appendChild(badge);

  const summaryText = doc.createElement("span");
  const featuresSuffix = report.summary?.webgpuFeatures ? ` (${report.summary.webgpuFeatures})` : "";
  const wasmSabReady =
    Boolean(report.summary?.wasm64Shared) &&
    Boolean(report.summary?.crossOriginIsolated) &&
    report.summary?.hasSharedArrayBuffer !== false;
  summaryText.textContent =
    `WebGPU: ${report.summary?.webgpu ?? "unknown"}${featuresSuffix} | ` +
    `WebGL2: ${report.summary?.webgl2 ?? "unknown"} | ` +
    `Wasm64+SAB: ${wasmSabReady ? "ready" : "missing"}`;
  header.appendChild(summaryText);
  container.appendChild(header);

  const issues = [...(report.errors || []), ...(report.warnings || [])];
  if (issues.length > 0) {
    const list = doc.createElement("ul");
    list.style.margin = "8px 0 6px 18px";
    list.style.padding = "0";
    for (const issue of issues) {
      const li = doc.createElement("li");
      li.style.marginBottom = "4px";
      const strong = doc.createElement("strong");
      strong.textContent = `[${issue.code}] ${issue.title}: `;
      const span = doc.createElement("span");
      span.textContent = issue.detail;
      li.appendChild(strong);
      li.appendChild(span);
      list.appendChild(li);
    }
    container.appendChild(list);

    if (report.recommendedCommand) {
      const cmdWrap = doc.createElement("div");
      cmdWrap.style.display = "flex";
      cmdWrap.style.flexWrap = "wrap";
      cmdWrap.style.alignItems = "center";
      cmdWrap.style.gap = "8px";
      cmdWrap.style.marginTop = "6px";

      const pre = doc.createElement("pre");
      pre.textContent = report.recommendedCommand;
      pre.style.margin = "0";
      pre.style.padding = "6px 8px";
      pre.style.background = "rgba(0,0,0,0.06)";
      pre.style.borderRadius = "4px";
      pre.style.overflowX = "auto";
      pre.style.flex = "1 1 auto";
      cmdWrap.appendChild(pre);

      const copyBtn = doc.createElement("button");
      copyBtn.type = "button";
      copyBtn.textContent = "Copy flags";
      copyBtn.style.cursor = "pointer";
      copyBtn.style.padding = "4px 10px";
      copyBtn.addEventListener("click", () => {
        if (globalThis.navigator?.clipboard?.writeText) {
          try {
            Promise.resolve(globalThis.navigator.clipboard.writeText(report.recommendedCommand)).then(
              () => { copyBtn.textContent = "Copied"; },
              () => { copyBtn.textContent = "Copy failed"; },
            );
          } catch {
            copyBtn.textContent = "Copy failed";
          }
        } else {
          copyBtn.textContent = "Copy manually";
        }
      });
      cmdWrap.appendChild(copyBtn);
      container.appendChild(cmdWrap);
    }
  }
}
