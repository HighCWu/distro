// SPDX-License-Identifier: MIT

const HAS_SAB = typeof SharedArrayBuffer !== "undefined";

/**
 * Bridges `@wasys-dev/kernel` `gpuDevice({ onFlush })` events onto a
 * `GpuDisplayPresenter` surface.
 */
export function createVirtioGpuPresenterBridge(options = {}) {
  const { presenter, surfaceHandleBase = 1 } = options;

  if (
    !presenter ||
    typeof presenter.disp_surface_create !== "function" ||
    typeof presenter.disp_surface_present !== "function"
  ) {
    throw new TypeError(
      "createVirtioGpuPresenterBridge requires a presenter with disp_surface_create() and disp_surface_present()",
    );
  }
  if (!Number.isInteger(surfaceHandleBase) || surfaceHandleBase <= 0) {
    throw new RangeError(
      "createVirtioGpuPresenterBridge requires a positive integer surfaceHandleBase",
    );
  }

  const surfaces = new Map();
  let nextHandle = surfaceHandleBase;
  let scratch = new Uint8Array(0);
  let destroyed = false;
  let flushes = 0;
  let lastResourceId = 0;

  function ensureScratch(requiredBytes) {
    if (scratch.byteLength < requiredBytes) {
      scratch = new Uint8Array(requiredBytes);
    }
    return scratch.subarray(0, requiredBytes);
  }

  function ensureSurface(resourceId, width, height) {
    let entry = surfaces.get(resourceId);
    if (entry && entry.width === width && entry.height === height) {
      return entry;
    }
    if (entry) {
      presenter.disp_surface_destroy?.(entry.handle);
      surfaces.delete(resourceId);
    }
    const handle = entry ? entry.handle : nextHandle++;
    const ok = presenter.disp_surface_create(handle, width, height);
    if (ok === false) {
      return null;
    }
    entry = { handle, width, height };
    surfaces.set(resourceId, entry);
    return entry;
  }

  function onFlush(event) {
    if (destroyed || !event || !event.pixels) {
      return false;
    }
    const resourceId = event.resourceId >>> 0;
    const width = event.width >>> 0;
    const height = event.height >>> 0;
    if (resourceId === 0 || width === 0 || height === 0) {
      return false;
    }
    const entry = ensureSurface(resourceId, width, height);
    if (!entry) {
      return false;
    }

    const rawX = Math.max(0, Math.floor(event.rect?.x ?? 0));
    const rawY = Math.max(0, Math.floor(event.rect?.y ?? 0));
    const rawW = Math.max(0, Math.floor(event.rect?.width ?? width));
    const rawH = Math.max(0, Math.floor(event.rect?.height ?? height));

    const rx = Math.min(rawX, width);
    const ry = Math.min(rawY, height);
    const rw = Math.min(rawW, width - rx);
    const rh = Math.min(rawH, height - ry);
    if (rw <= 0 || rh <= 0) {
      return false;
    }

    const pixels = event.pixels;
    const isSab = HAS_SAB && pixels.buffer instanceof SharedArrayBuffer;
    let upload;
    if (rx === 0 && ry === 0 && rw === width && rh === height) {
      if (isSab) {
        const totalBytes = width * height * 4;
        if (pixels.byteLength < totalBytes) return false;
        upload = ensureScratch(totalBytes);
        upload.set(pixels.subarray(0, totalBytes));
      } else {
        upload = pixels;
      }
    } else {
      const stride = width * 4;
      upload = ensureScratch(rw * rh * 4);
      for (let row = 0; row < rh; row++) {
        const srcBase = (ry + row) * stride + rx * 4;
        if (srcBase + rw * 4 > pixels.byteLength) {
          return false;
        }
        upload.set(pixels.subarray(srcBase, srcBase + rw * 4), row * rw * 4);
      }
    }

    const ok = presenter.disp_surface_present(entry.handle, rx, ry, rw, rh, upload);
    if (ok !== false) {
      flushes += 1;
      lastResourceId = resourceId;
    }
    return ok !== false;
  }

  function releaseResource(resourceId) {
    const entry = surfaces.get(resourceId >>> 0);
    if (!entry) return false;
    surfaces.delete(resourceId >>> 0);
    try {
      presenter.disp_surface_destroy?.(entry.handle);
    } catch {
      // ignore teardown errors
    }
    return true;
  }

  function getStats() {
    return {
      flushes,
      surfaceCount: surfaces.size,
      lastResourceId,
      destroyed,
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const entry of surfaces.values()) {
      try {
        presenter.disp_surface_destroy?.(entry.handle);
      } catch {
        // ignore teardown errors
      }
    }
    surfaces.clear();
    scratch = new Uint8Array(0);
  }

  return {
    onFlush,
    releaseResource,
    getStats,
    destroy,
  };
}
