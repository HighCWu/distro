// SPDX-License-Identifier: MIT
import { createGpuDisplayPresenter } from "./gpu-display-presenter.js";

function createElementSafe(tag) {
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return document.createElement(tag);
  }
  const children = [];
  return {
    tagName: tag.toUpperCase(),
    width: 0,
    height: 0,
    textContent: "",
    className: "",
    style: {},
    dataset: {},
    children,
    listeners: {},
    appendChild(child) {
      children.push(child);
      return child;
    },
    remove() {
      // no-op for headless mock
    },
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
    getContext() {
      return null;
    },
  };
}

export function createMultiWindowCompositor(options = {}) {
  const { container, createPresenter, onFocus, onClose } = options;
  const presenterFactory =
    typeof createPresenter === "function"
      ? createPresenter
      : ({ canvas }) => createGpuDisplayPresenter({ canvas });

  const windows = new Map();
  let activeHandle = null;
  let nextZIndex = 1;
  let lastWinHandle = -1;
  let lastWinEntry = null;
  let cachedWindowIds = null;
  let destroyed = false;

  function getWindowFast(handle) {
    if (handle === lastWinHandle && lastWinEntry !== null) {
      return lastWinEntry;
    }
    const win = windows.get(handle);
    if (win) {
      lastWinHandle = handle;
      lastWinEntry = win;
    }
    return win;
  }

  function focusWindow(handle) {
    if (destroyed) {
      return false;
    }
    const win = getWindowFast(handle);
    if (!win) {
      return false;
    }
    if (activeHandle !== handle) {
      win.zIndex = nextZIndex;
      nextZIndex += 1;
      if (win.wrapper && win.wrapper.style) {
        win.wrapper.style.zIndex = String(win.zIndex);
      }
      activeHandle = handle;
      if (typeof onFocus === "function") {
        onFocus({ handle });
      }
    }
    if (win.canvas && typeof win.canvas.focus === "function") {
      win.canvas.focus();
    }
    return true;
  }

  function onSurfaceCreate(ev) {
    if (destroyed || !ev) return false;
    const { handle, width, height, title } = ev;
    if (
      !Number.isInteger(handle) ||
      handle <= 0 ||
      !Number.isInteger(width) ||
      width <= 0 ||
      !Number.isInteger(height) ||
      height <= 0 ||
      !Number.isSafeInteger(width * height * 4)
    ) {
      return false;
    }
    let pixels;
    try {
      pixels = new Uint8Array(width * height * 4);
    } catch {
      return false;
    }
    if (windows.has(handle)) {
      onSurfaceDestroy({ handle });
    }

    const wrapper = createElementSafe("div");
    wrapper.className = "fex-window";
    wrapper.dataset.handle = String(handle);
    if (wrapper.style) {
      wrapper.style.position = "relative";
      wrapper.style.display = "inline-block";
    }

    const titleBar = createElementSafe("div");
    titleBar.className = "fex-window-titlebar";
    const titleEl = createElementSafe("span");
    titleEl.className = "fex-window-title";
    titleEl.textContent = title ? String(title) : `Window #${handle}`;
    const closeBtn = createElementSafe("button");
    closeBtn.className = "fex-window-close";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      if (e && typeof e.stopPropagation === "function") {
        e.stopPropagation();
      }
      if (!windows.has(handle)) {
        return;
      }
      if (typeof onClose === "function") {
        onClose({ handle });
      }
      onSurfaceDestroy({ handle });
    });
    titleBar.appendChild(titleEl);
    titleBar.appendChild(closeBtn);

    const canvas = createElementSafe("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.tabIndex = 0;

    wrapper.appendChild(titleBar);
    wrapper.appendChild(canvas);
    wrapper.addEventListener("mousedown", () => {
      focusWindow(handle);
    });

    if (container && typeof container.appendChild === "function") {
      container.appendChild(wrapper);
    }

    let presenter = null;
    try {
      presenter = presenterFactory({ canvas, handle });
      if (presenter && typeof presenter.disp_surface_create === "function") {
        presenter.disp_surface_create(handle, width, height);
      }
    } catch (err) {
      try {
        presenter?.destroy?.();
      } catch {
        // ignore presenter cleanup failure
      }
      wrapper.remove?.();
      throw err;
    }

    const entry = {
      handle,
      wrapper,
      titleBar,
      titleEl,
      canvas,
      presenter,
      width,
      height,
      presents: 0,
      zIndex: nextZIndex,
      title: titleEl.textContent,
      pixels,
    };
    windows.set(handle, entry);
    lastWinHandle = handle;
    lastWinEntry = entry;
    cachedWindowIds = null;
    focusWindow(handle);
    return true;
  }

  function onSurfacePresent(ev) {
    if (destroyed || !ev) return false;
    const handle = ev.handle;
    const width = ev.width;
    const height = ev.height;
    const pixels = ev.pixels;
    const win = getWindowFast(handle);
    const x = ev.x ?? 0;
    const y = ev.y ?? 0;
    if (
      !win ||
      !pixels ||
      typeof pixels.byteLength !== "number" ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      !Number.isSafeInteger(width * height * 4) ||
      pixels.byteLength < width * height * 4
    ) {
      return false;
    }
    win.presents += 1;
    let srcBytes;
    if (pixels.BYTES_PER_ELEMENT > 1) {
      if (
        win.srcBuffer === pixels.buffer &&
        win.srcOffset === pixels.byteOffset &&
        win.srcLen === pixels.byteLength &&
        win.srcU8
      ) {
        srcBytes = win.srcU8;
      } else {
        srcBytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
        win.srcBuffer = pixels.buffer;
        win.srcOffset = pixels.byteOffset;
        win.srcLen = pixels.byteLength;
        win.srcU8 = srcBytes;
      }
    } else {
      srcBytes = pixels;
    }
    const rowStart = y < 0 ? -y : 0;
    const rowEnd = Math.min(height, win.height - y);
    if (rowEnd > rowStart) {
      if (x === 0 && width === win.width) {
        const srcRowBytes = width * 4;
        const srcOff = rowStart * srcRowBytes;
        const copyBytes = (rowEnd - rowStart) * srcRowBytes;
        const dstOff = (y + rowStart) * win.width * 4;
        if (srcOff === 0 && srcBytes.byteLength === copyBytes) {
          win.pixels.set(srcBytes, dstOff);
        } else {
          const winPixels = win.pixels;
          for (let b = 0; b < copyBytes; b += 1) {
            winPixels[dstOff + b] = srcBytes[srcOff + b];
          }
        }
      } else if (x >= 0) {
        const copyW = Math.min(width, Math.max(0, win.width - x));
        if (copyW > 0) {
          const copyBytes = copyW * 4;
          const srcRowBytes = width * 4;
          const dstRowBytes = win.width * 4;
          const xBytes = x * 4;
          const winPixels = win.pixels;
          for (let row = rowStart; row < rowEnd; row += 1) {
            const srcOff = row * srcRowBytes;
            const dstOff = (y + row) * dstRowBytes + xBytes;
            for (let b = 0; b < copyBytes; b += 1) {
              winPixels[dstOff + b] = srcBytes[srcOff + b];
            }
          }
        }
      }
    }
    if (win.presenter && typeof win.presenter.disp_surface_present === "function") {
      win.presenter.disp_surface_present(handle, x, y, width, height, pixels);
    }
    return true;
  }

  function onSurfaceTitle(handle, title) {
    if (destroyed) {
      return false;
    }
    const win = getWindowFast(handle);
    if (!win) {
      return false;
    }
    const nextTitle = String(title ?? "");
    if (win.title === nextTitle) {
      return true;
    }
    win.title = nextTitle;
    if (win.titleEl) {
      win.titleEl.textContent = win.title;
    }
    return true;
  }

  function onSurfaceDestroy(ev) {
    const handle = ev?.handle;
    if (handle === undefined) {
      return false;
    }
    const win = windows.get(handle);
    if (!win) {
      return false;
    }
    try {
      if (win.presenter) {
        if (typeof win.presenter.disp_surface_destroy === "function") {
          win.presenter.disp_surface_destroy(handle);
        }
        if (typeof win.presenter.destroy === "function") {
          win.presenter.destroy();
        }
      }
    } catch {
      // Ensure compositor still deletes the window even if presenter teardown throws.
    }
    if (win.wrapper && typeof win.wrapper.remove === "function") {
      win.wrapper.remove();
    }
    win.pixels = null;
    win.srcBuffer = null;
    win.srcOffset = -1;
    win.srcLen = -1;
    win.srcU8 = null;
    win.presenter = null;
    win.wrapper = null;
    win.titleBar = null;
    win.titleEl = null;
    win.canvas = null;
    windows.delete(handle);
    if (handle === lastWinHandle) {
      lastWinHandle = -1;
      lastWinEntry = null;
    }
    cachedWindowIds = null;

    if (activeHandle === handle) {
      let best = null;
      for (const candidate of windows.values()) {
        if (!best || candidate.zIndex > best.zIndex) {
          best = candidate;
        }
      }
      activeHandle = best ? best.handle : null;
      if (best && best.canvas && typeof best.canvas.focus === "function") {
        best.canvas.focus();
      }
    }
    return true;
  }

  function getActiveHandle() {
    return activeHandle;
  }

  function getWindowCount() {
    return windows.size;
  }

  function getWindowIds() {
    if (cachedWindowIds === null) {
      cachedWindowIds = Object.freeze(Array.from(windows.keys()));
    }
    return cachedWindowIds;
  }

  function readPixels(handle = activeHandle) {
    const win = handle != null ? getWindowFast(handle) : null;
    if (!win || !win.pixels) {
      return null;
    }
    return new Uint8Array(win.pixels);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    activeHandle = null;
    while (windows.size > 0) {
      const handle = windows.keys().next().value;
      onSurfaceDestroy({ handle });
    }
    lastWinHandle = -1;
    lastWinEntry = null;
    cachedWindowIds = null;
  }

  return {
    onSurfaceCreate,
    onSurfacePresent,
    onSurfaceTitle,
    onSurfaceDestroy,
    focusWindow,
    getActiveHandle,
    getWindowCount,
    getWindowIds,
    readPixels,
    getWindow(handle) {
      return getWindowFast(handle);
    },
    destroy,
  };
}
