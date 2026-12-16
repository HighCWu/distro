// SPDX-License-Identifier: MIT

/**
 * Bridges `@wasys-dev/kernel` `framebufferPlugin` (`fbdev_wasm`) events onto a
 * `GpuDisplayPresenter` surface.
 */
export function createFbdevPresenterBridge(options = {}) {
  const {
    presenter,
    surfaceHandle = 1,
    format = "bgra8888",
    forceOpaqueAlpha = true,
  } = options;

  if (
    !presenter ||
    typeof presenter.disp_surface_create !== "function" ||
    typeof presenter.disp_surface_present !== "function"
  ) {
    throw new TypeError(
      "createFbdevPresenterBridge requires a presenter with disp_surface_create() and disp_surface_present()",
    );
  }
  if (!Number.isInteger(surfaceHandle) || surfaceHandle <= 0) {
    throw new RangeError("createFbdevPresenterBridge requires a positive integer surfaceHandle");
  }
  if (format !== "bgra8888" && format !== "rgba8888") {
    throw new RangeError(`unsupported fbdev pixel format: ${format}`);
  }

  let currentInfo = null;
  let surfaceCreated = false;
  let surfaceWidth = 0;
  let surfaceHeight = 0;
  let scratch = new Uint8Array(0);
  let destroyed = false;
  let registers = 0;
  let flushes = 0;
  let lastRect = null;

  function ensureScratch(requiredBytes) {
    if (scratch.byteLength < requiredBytes) {
      scratch = new Uint8Array(requiredBytes);
    }
    return scratch.subarray(0, requiredBytes);
  }

  function onRegister(info) {
    if (destroyed || !info) return false;
    const width = info.width >>> 0;
    const height = info.height >>> 0;
    const stride = (info.stride >>> 0) || width * 4;
    const bpp = (info.bpp >>> 0) || 32;
    if (width === 0 || height === 0) return false;

    if (!surfaceCreated || surfaceWidth !== width || surfaceHeight !== height) {
      if (surfaceCreated) {
        presenter.disp_surface_destroy?.(surfaceHandle);
        surfaceCreated = false;
      }
      const created = presenter.disp_surface_create(surfaceHandle, width, height);
      if (created === false) {
        return false;
      }
      surfaceCreated = true;
      surfaceWidth = width;
      surfaceHeight = height;
      ensureScratch(width * height * 4);
    }

    currentInfo = { width, height, stride, bpp };
    registers += 1;
    return true;
  }

  function onFlush(rect, state) {
    if (destroyed || !currentInfo || !surfaceCreated || !state || typeof state.readPixels !== "function") {
      return false;
    }
    const pixels = state.readPixels();
    if (!pixels || typeof pixels.byteLength !== "number") {
      return false;
    }

    const { width: fbWidth, height: fbHeight, stride } = currentInfo;
    const rawX = Math.max(0, Math.floor(rect?.x ?? 0));
    const rawY = Math.max(0, Math.floor(rect?.y ?? 0));
    const rawW = Math.max(0, Math.floor(rect?.width ?? fbWidth));
    const rawH = Math.max(0, Math.floor(rect?.height ?? fbHeight));

    const rx = Math.min(rawX, fbWidth);
    const ry = Math.min(rawY, fbHeight);
    const rw = Math.min(rawW, fbWidth - rx);
    const rh = Math.min(rawH, fbHeight - ry);
    if (rw <= 0 || rh <= 0) {
      return false;
    }

    let upload;
    if (
      format === "rgba8888" &&
      !forceOpaqueAlpha &&
      stride === fbWidth * 4 &&
      rx === 0 &&
      rw === fbWidth
    ) {
      const start = ry * stride;
      const end = start + rh * stride;
      if (pixels.byteLength < end) return false;
      upload = pixels.subarray(start, end);
    } else {
      const neededBytes = rw * rh * 4;
      upload = ensureScratch(neededBytes);
      const isBgra = format === "bgra8888";
      for (let row = 0; row < rh; row++) {
        const srcRowBase = (ry + row) * stride + rx * 4;
        if (srcRowBase + rw * 4 > pixels.byteLength) {
          return false;
        }
        const dstRowBase = row * rw * 4;
        if (!isBgra && !forceOpaqueAlpha) {
          upload.set(pixels.subarray(srcRowBase, srcRowBase + rw * 4), dstRowBase);
        } else {
          for (let col = 0; col < rw; col++) {
            const s = srcRowBase + col * 4;
            const d = dstRowBase + col * 4;
            if (isBgra) {
              upload[d] = pixels[s + 2];
              upload[d + 1] = pixels[s + 1];
              upload[d + 2] = pixels[s];
            } else {
              upload[d] = pixels[s];
              upload[d + 1] = pixels[s + 1];
              upload[d + 2] = pixels[s + 2];
            }
            upload[d + 3] = forceOpaqueAlpha ? 0xff : pixels[s + 3];
          }
        }
      }
    }

    const ok = presenter.disp_surface_present(surfaceHandle, rx, ry, rw, rh, upload);
    if (ok !== false) {
      flushes += 1;
      lastRect = { x: rx, y: ry, width: rw, height: rh };
    }
    return ok !== false;
  }

  function getStats() {
    return {
      registers,
      flushes,
      width: surfaceWidth,
      height: surfaceHeight,
      lastRect: lastRect ? { ...lastRect } : null,
      destroyed,
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (surfaceCreated) {
      try {
        presenter.disp_surface_destroy?.(surfaceHandle);
      } catch {
        // ignore presenter teardown errors
      }
      surfaceCreated = false;
    }
    currentInfo = null;
    scratch = new Uint8Array(0);
  }

  return {
    onRegister,
    onFlush,
    getStats,
    destroy,
  };
}
