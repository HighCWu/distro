// SPDX-License-Identifier: MIT

export const WL_SHM_FORMAT_ARGB8888 = 0;
export const WL_SHM_FORMAT_XRGB8888 = 1;
export const WL_SHM_FORMAT_RGBA8888 = 0x34324152;
export const WL_SHM_FORMAT_ABGR8888 = 0x34324241;

// Matches DisplayBridgeABI.h WasmDispPixelFormat (ARGB8888=1, RGBA8888=2, ABGR8888=3)
const DISP_FORMAT_ARGB8888 = 1;
const DISP_FORMAT_RGBA8888 = 2;
const DISP_FORMAT_ABGR8888 = 3;

function toDisplayPixelFormat(wlFormat) {
  switch (wlFormat) {
    case WL_SHM_FORMAT_ARGB8888:
    case WL_SHM_FORMAT_XRGB8888:
      return DISP_FORMAT_ARGB8888;
    case WL_SHM_FORMAT_RGBA8888:
      return DISP_FORMAT_RGBA8888;
    case WL_SHM_FORMAT_ABGR8888:
      return DISP_FORMAT_ABGR8888;
    default:
      return DISP_FORMAT_ARGB8888;
  }
}

const EMPTY_KEYS = Object.freeze([]);

function resolveDamageBox(p, maxW, maxH) {
  if (!p.hasDamage) return { x: 0, y: 0, width: maxW, height: maxH };
  const minX = p.damageMinX;
  const minY = p.damageMinY;
  const maxX = p.damageMaxX < maxW ? p.damageMaxX : maxW;
  const maxY = p.damageMaxY < maxH ? p.damageMaxY : maxH;
  if (maxX <= minX || maxY <= minY) {
    return { x: 0, y: 0, width: maxW, height: maxH };
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Private in-host Wayland compositor managing wl_compositor, wl_shm,
 * xdg_wm_base/xdg_toplevel, wl_seat (keyboard/pointer), and GPU/display
 * surface handoff into wasm_display / wasm_gpu.
 */
export function createWaylandCompositor({
  memory,
  display,
  gpu,
  onGpuPresent,
  onTitleChange,
  onXdgConfigure,
  onXdgClose,
  onPopupConfigure,
  onPopupDone,
  onKeyboardEvent,
  onPointerEvent,
  onClipboardChange,
} = {}) {
  let nextPoolId = 1;
  let nextBufferId = 1;
  let nextSurfaceId = 1;
  let nextXdgSurfaceId = 1;
  let nextToplevelId = 1;
  let nextPositionerId = 1;
  let nextPopupId = 1;
  let nextSubsurfaceId = 1;
  let nextDataSourceId = 1;
  let nextDataOfferId = 1;
  let nextSerial = 1;

  const shmPools = new Map();
  const shmBuffers = new Map();
  const surfaces = new Map();
  let lastSurfaceId = -1;
  let lastSurface = null;
  function getSurfaceFast(surfaceId) {
    if (surfaceId === lastSurfaceId && lastSurface !== null) return lastSurface;
    const surf = surfaces.get(surfaceId);
    if (surf) {
      lastSurfaceId = surfaceId;
      lastSurface = surf;
    }
    return surf;
  }
  const xdgSurfaces = new Map();
  const toplevels = new Map();
  const positioners = new Map();
  const popups = new Map();
  const subsurfaces = new Map();
  const dataSources = new Map();
  const dataOffers = new Map();

  const clipboard = {
    sourceId: 0,
    serial: 0,
    mimeTypes: [],
    dataByMime: new Map(),
  };

  const seat = {
    keyboardFocus: 0,
    pointerFocus: 0,
    pointerX: 0,
    pointerY: 0,
    modifiers: 0,
    pressedKeys: new Set(),
  };

  function createShmPool(guestPtr, sizeBytes) {
    if (guestPtr === null || guestPtr === undefined || typeof guestPtr === "boolean") {
      throw new RangeError("invalid wl_shm_pool");
    }
    let ptr;
    try {
      ptr = typeof guestPtr === "bigint" ? guestPtr : BigInt(guestPtr);
    } catch {
      throw new RangeError("invalid wl_shm_pool");
    }
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > 0xffffffff) {
      throw new RangeError("invalid wl_shm_pool");
    }
    const size = sizeBytes >>> 0;
    const addr = Number(ptr);
    if (ptr < 0n || !Number.isSafeInteger(addr)) throw new RangeError("invalid wl_shm_pool");
    if (memory && (addr > memory.buffer.byteLength || size > memory.buffer.byteLength - addr)) {
      throw new RangeError("wl_shm_pool exceeds WebAssembly.Memory");
    }
    const id = nextPoolId++;
    shmPools.set(id, { id, guestPtr: ptr, sizeBytes: size });
    return id;
  }

  function resizeShmPool(poolId, newSize) {
    const pool = shmPools.get(poolId);
    if (!pool) throw new Error(`unknown wl_shm_pool ${poolId}`);
    if (!Number.isSafeInteger(newSize) || newSize <= 0 || newSize > 0xffffffff) {
      throw new RangeError("invalid wl_shm_pool resize");
    }
    const size = newSize >>> 0;
    if (size < pool.sizeBytes) throw new RangeError("wl_shm_pool cannot shrink");
    const addr = Number(pool.guestPtr);
    if (memory && (addr > memory.buffer.byteLength || size > memory.buffer.byteLength - addr)) {
      throw new RangeError("wl_shm_pool resize exceeds WebAssembly.Memory");
    }
    pool.sizeBytes = size;
  }

  function destroyShmPool(poolId) {
    shmPools.delete(poolId);
  }

  function createShmBuffer(poolId, offset, width, height, stride, format = WL_SHM_FORMAT_ARGB8888) {
    const pool = shmPools.get(poolId);
    if (!pool) throw new Error(`unknown wl_shm_pool ${poolId}`);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 0xffffffff ||
      !Number.isSafeInteger(width) ||
      width <= 0 ||
      width > 0xffffffff ||
      !Number.isSafeInteger(height) ||
      height <= 0 ||
      height > 0xffffffff ||
      !Number.isSafeInteger(stride) ||
      stride <= 0 ||
      stride > 0xffffffff
    ) {
      throw new RangeError("invalid wl_shm_pool buffer geometry");
    }
    const off = offset >>> 0;
    const w = width >>> 0;
    const h = height >>> 0;
    const s = stride >>> 0;
    const byteLength = s * h;
    if (s < w * 4 || !Number.isSafeInteger(byteLength) || off > pool.sizeBytes || byteLength > pool.sizeBytes - off) {
      throw new RangeError("invalid wl_shm_pool buffer geometry");
    }
    const id = nextBufferId++;
    shmBuffers.set(id, {
      id,
      poolId,
      guestPtr: pool.guestPtr + BigInt(off),
      width: w,
      height: h,
      stride: s,
      format: format >>> 0,
    });
    return id;
  }

  function destroyBuffer(bufferId) {
    shmBuffers.delete(bufferId);
  }

  function createSurface() {
    const id = nextSurfaceId++;
    const surf = {
      id,
      isToplevel: false,
      pending: {
        bufferId: 0,
        hasAttach: false,
        dx: 0,
        dy: 0,
        hasDamage: false,
        damageMinX: 0x7fffffff,
        damageMinY: 0x7fffffff,
        damageMaxX: 0,
        damageMaxY: 0,
        gpuSurface: null,
        callbacks: [],
      },
      committed: {
        bufferId: 0,
        dispHandle: 0,
        width: 0,
        height: 0,
        stride: 0,
        format: 0,
        guestPtr: 0n,
        gpuSurface: null,
      },
    };
    surfaces.set(id, surf);
    lastSurfaceId = id;
    lastSurface = surf;
    return id;
  }

  function isToplevelSurface(surfaceId) {
    return Boolean(getSurfaceFast(surfaceId)?.isToplevel);
  }

  function attach(surfaceId, bufferId, dx = 0, dy = 0) {
    const surf = getSurfaceFast(surfaceId);
    if (!surf) throw new Error(`unknown wl_surface ${surfaceId}`);
    surf.pending.bufferId = bufferId | 0;
    surf.pending.hasAttach = true;
    surf.pending.dx = dx | 0;
    surf.pending.dy = dy | 0;
  }

  function attachGpuSurface(surfaceId, { gpuCtxHandle, dispHandle = 0, width, height, format = WL_SHM_FORMAT_ARGB8888 }) {
    const surf = getSurfaceFast(surfaceId);
    if (!surf) throw new Error(`unknown wl_surface ${surfaceId}`);
    if (!Number.isSafeInteger(width) || width <= 0 || width > 0xffffffff || !Number.isSafeInteger(height) || height <= 0 || height > 0xffffffff) {
      throw new RangeError("invalid GPU surface geometry");
    }
    surf.pending.gpuSurface = {
      gpuCtxHandle: gpuCtxHandle | 0,
      dispHandle: dispHandle | 0,
      width: width >>> 0,
      height: height >>> 0,
      format: format >>> 0,
    };
  }

  function damage(surfaceId, x, y, width, height) {
    const surf = getSurfaceFast(surfaceId);
    if (!surf) throw new Error(`unknown wl_surface ${surfaceId}`);
    const rw = width | 0;
    const rh = height | 0;
    if (rw <= 0 || rh <= 0) return;
    const rx = (x | 0) < 0 ? 0 : (x | 0);
    const ry = (y | 0) < 0 ? 0 : (y | 0);
    const xEnd = (x | 0) + rw;
    const yEnd = (y | 0) + rh;
    if (xEnd <= rx || yEnd <= ry) return;
    const p = surf.pending;
    if (!p.hasDamage) {
      p.hasDamage = true;
      p.damageMinX = rx;
      p.damageMinY = ry;
      p.damageMaxX = xEnd;
      p.damageMaxY = yEnd;
    } else {
      if (rx < p.damageMinX) p.damageMinX = rx;
      if (ry < p.damageMinY) p.damageMinY = ry;
      if (xEnd > p.damageMaxX) p.damageMaxX = xEnd;
      if (yEnd > p.damageMaxY) p.damageMaxY = yEnd;
    }
  }

  function frame(surfaceId, callback) {
    const surf = getSurfaceFast(surfaceId);
    if (!surf) throw new Error(`unknown wl_surface ${surfaceId}`);
    if (typeof callback === "function") surf.pending.callbacks.push(callback);
  }

  function commit(surfaceId) {
    const surf = getSurfaceFast(surfaceId);
    if (!surf) throw new Error(`unknown wl_surface ${surfaceId}`);
    const p = surf.pending;
    const c = surf.committed;

    if (p.gpuSurface) {
      if (display && c.dispHandle > 0 && p.gpuSurface.dispHandle !== c.dispHandle) {
        display.surface_destroy(c.dispHandle);
        c.dispHandle = 0;
      }
      c.gpuSurface = p.gpuSurface;
      c.width = p.gpuSurface.width;
      c.height = p.gpuSurface.height;
      const rect = resolveDamageBox(p, c.width, c.height);
      onGpuPresent?.({
        surfaceId,
        gpuCtxHandle: c.gpuSurface.gpuCtxHandle,
        dispHandle: c.gpuSurface.dispHandle,
        damage: rect,
        gpu,
      });
    } else if (p.bufferId !== 0) {
      const buf = shmBuffers.get(p.bufferId);
      if (!buf) throw new Error(`unknown wl_buffer ${p.bufferId}`);
      const needsCreate =
        c.dispHandle === 0 ||
        c.width !== buf.width ||
        c.height !== buf.height ||
        c.stride !== buf.stride ||
        c.format !== buf.format ||
        c.guestPtr !== buf.guestPtr;
      if (display) {
        if (needsCreate) {
          if (c.dispHandle > 0) {
            display.surface_destroy(c.dispHandle);
            c.dispHandle = 0;
          }
          const handle = display.surface_create(
            buf.width,
            buf.height,
            toDisplayPixelFormat(buf.format),
            buf.guestPtr,
            buf.stride,
          );
          if (handle <= 0) throw new Error(`wasm_display.surface_create failed: ${handle}`);
          c.dispHandle = handle;
          display.surface_present(c.dispHandle, 0, 0, buf.width, buf.height, 1);
        } else {
          let dx = 0;
          let dy = 0;
          let dw = buf.width;
          let dh = buf.height;
          if (p.hasDamage) {
            const maxX = p.damageMaxX < buf.width ? p.damageMaxX : buf.width;
            const maxY = p.damageMaxY < buf.height ? p.damageMaxY : buf.height;
            if (maxX > p.damageMinX && maxY > p.damageMinY) {
              dx = p.damageMinX;
              dy = p.damageMinY;
              dw = maxX - dx;
              dh = maxY - dy;
            }
          }
          display.surface_present(c.dispHandle, dx, dy, dw, dh, 1);
        }
      }
      c.bufferId = buf.id;
      c.width = buf.width;
      c.height = buf.height;
      c.stride = buf.stride;
      c.format = buf.format;
      c.guestPtr = buf.guestPtr;
    } else if (p.hasAttach && p.bufferId === 0) {
      if (display && c.dispHandle > 0) {
        display.surface_destroy(c.dispHandle);
      }
      c.dispHandle = 0;
      c.bufferId = 0;
      c.width = 0;
      c.height = 0;
      c.stride = 0;
      c.format = 0;
      c.guestPtr = 0n;
    }

    if ((p.gpuSurface || p.bufferId !== 0) && surf.isToplevel) {
      if (seat.keyboardFocus === 0) {
        seat.keyboardFocus = surfaceId;
        onKeyboardEvent?.({
          kind: "enter",
          surfaceId,
          serial: nextSerial++,
          keys: seat.pressedKeys.size > 0 ? [...seat.pressedKeys] : EMPTY_KEYS,
        });
      }
      if (seat.pointerFocus === 0) {
        seat.pointerFocus = surfaceId;
        onPointerEvent?.({
          kind: "enter",
          surfaceId,
          serial: nextSerial++,
          x: seat.pointerX,
          y: seat.pointerY,
        });
        onPointerEvent?.({ kind: "frame", surfaceId });
      }
    }

    p.hasDamage = false;
    p.damageMinX = 0x7fffffff;
    p.damageMinY = 0x7fffffff;
    p.damageMaxX = 0;
    p.damageMaxY = 0;
    p.hasAttach = false;
    p.gpuSurface = null;

    if (p.callbacks.length > 0) {
      const nowMs = Date.now() >>> 0;
      if (p.callbacks.length === 1) {
        const cb = p.callbacks[0];
        p.callbacks.length = 0;
        cb(nowMs);
      } else {
        const callbacks = p.callbacks.splice(0);
        for (const cb of callbacks) cb(nowMs);
      }
    }
    return { surfaceId, dispHandle: c.dispHandle, width: c.width, height: c.height };
  }

  function destroySurface(surfaceId) {
    const surf = surfaces.get(surfaceId);
    if (!surf) return;
    if (display && surf.committed.dispHandle > 0) {
      display.surface_destroy(surf.committed.dispHandle);
      surf.committed.dispHandle = 0;
    }
    surf.pending.callbacks.length = 0;
    surf.pending.gpuSurface = null;
    surf.committed.gpuSurface = null;
    surfaces.delete(surfaceId);
    if (surfaceId === lastSurfaceId) {
      lastSurfaceId = -1;
      lastSurface = null;
    }
    if (seat.keyboardFocus === surfaceId) {
      seat.keyboardFocus = 0;
      seat.pressedKeys.clear();
    }
    if (seat.pointerFocus === surfaceId) seat.pointerFocus = 0;

    for (const [subId, sub] of subsurfaces) {
      if (sub.surfaceId === surfaceId || sub.parentId === surfaceId) {
        destroySubsurface(subId);
      }
    }
    let removedXdgIds = null;
    for (const [xsId, xs] of xdgSurfaces) {
      if (xs.surfaceId === surfaceId) {
        if (!removedXdgIds) removedXdgIds = new Set();
        removedXdgIds.add(xsId);
        xdgSurfaces.delete(xsId);
      }
    }
    if (removedXdgIds) {
      for (const [tlId, tl] of toplevels) {
        if (tl.surfaceId === surfaceId || removedXdgIds.has(tl.xdgSurfaceId)) {
          toplevels.delete(tlId);
        }
      }
      for (const [popId, pop] of popups) {
        if (
          pop.surfaceId === surfaceId ||
          removedXdgIds.has(pop.xdgSurfaceId) ||
          removedXdgIds.has(pop.parentXdgSurfaceId)
        ) {
          popups.delete(popId);
        }
      }
    } else {
      for (const [tlId, tl] of toplevels) {
        if (tl.surfaceId === surfaceId) toplevels.delete(tlId);
      }
      for (const [popId, pop] of popups) {
        if (pop.surfaceId === surfaceId) popups.delete(popId);
      }
    }
  }

  function destroyToplevel(toplevelId) {
    const tl = toplevels.get(toplevelId);
    if (!tl) return;
    toplevels.delete(toplevelId);
    const surf = surfaces.get(tl.surfaceId);
    if (surf) {
      let hasOther = false;
      for (const other of toplevels.values()) {
        if (other.surfaceId === tl.surfaceId) {
          hasOther = true;
          break;
        }
      }
      if (!hasOther) {
        surf.isToplevel = false;
        if (seat.keyboardFocus === tl.surfaceId) {
          seat.keyboardFocus = 0;
          seat.pressedKeys.clear();
        }
        if (seat.pointerFocus === tl.surfaceId) {
          seat.pointerFocus = 0;
        }
      }
    }
  }

  function destroyXdgSurface(xdgSurfaceId) {
    if (!xdgSurfaces.has(xdgSurfaceId)) return;
    xdgSurfaces.delete(xdgSurfaceId);
    for (const [tlId, tl] of toplevels.entries()) {
      if (tl.xdgSurfaceId === xdgSurfaceId) {
        destroyToplevel(tlId);
      }
    }
    for (const [popId, pop] of popups.entries()) {
      if (pop.xdgSurfaceId === xdgSurfaceId || pop.parentXdgSurfaceId === xdgSurfaceId) {
        popups.delete(popId);
      }
    }
  }

  function getXdgSurface(surfaceId) {
    if (!surfaces.has(surfaceId)) throw new Error(`unknown wl_surface ${surfaceId}`);
    const id = nextXdgSurfaceId++;
    xdgSurfaces.set(id, { id, surfaceId, lastAckSerial: 0, pendingSerial: 0 });
    return id;
  }

  function getToplevel(xdgSurfaceId) {
    const xs = xdgSurfaces.get(xdgSurfaceId);
    if (!xs) throw new Error(`unknown xdg_surface ${xdgSurfaceId}`);
    const surf = getSurfaceFast(xs.surfaceId);
    if (surf) surf.isToplevel = true;
    const id = nextToplevelId++;
    toplevels.set(id, { id, xdgSurfaceId, surfaceId: xs.surfaceId, title: "", width: 0, height: 0, states: [] });
    return id;
  }

  function setTitle(toplevelId, title) {
    const tl = toplevels.get(toplevelId);
    if (!tl) throw new Error(`unknown xdg_toplevel ${toplevelId}`);
    tl.title = String(title ?? "");
    onTitleChange?.({ toplevelId, surfaceId: tl.surfaceId, title: tl.title });
  }

  function configureToplevel(toplevelId, width, height, states = []) {
    const tl = toplevels.get(toplevelId);
    if (!tl) throw new Error(`unknown xdg_toplevel ${toplevelId}`);
    const xs = xdgSurfaces.get(tl.xdgSurfaceId);
    const serial = nextSerial++;
    tl.width = Math.max(0, width | 0);
    tl.height = Math.max(0, height | 0);
    tl.states = [...states];
    if (xs) xs.pendingSerial = serial;
    const ev = {
      toplevelId,
      xdgSurfaceId: tl.xdgSurfaceId,
      surfaceId: tl.surfaceId,
      serial,
      width: tl.width,
      height: tl.height,
      states: tl.states,
    };
    onXdgConfigure?.(ev);
    return ev;
  }

  function ackConfigure(xdgSurfaceId, serial) {
    const xs = xdgSurfaces.get(xdgSurfaceId);
    if (!xs) throw new Error(`unknown xdg_surface ${xdgSurfaceId}`);
    xs.lastAckSerial = serial >>> 0;
  }

  function closeToplevel(toplevelId) {
    const tl = toplevels.get(toplevelId);
    if (!tl) return;
    onXdgClose?.({ toplevelId, surfaceId: tl.surfaceId });
  }

  function createPositioner() {
    const id = nextPositionerId++;
    positioners.set(id, {
      id,
      width: 0,
      height: 0,
      anchorX: 0,
      anchorY: 0,
      anchorW: 0,
      anchorH: 0,
      anchor: 0,
      gravity: 0,
      offsetX: 0,
      offsetY: 0,
    });
    return id;
  }

  function positionerSetSize(positionerId, width, height) {
    const pos = positioners.get(positionerId);
    if (!pos) return;
    pos.width = Math.max(0, width | 0);
    pos.height = Math.max(0, height | 0);
  }

  function positionerSetAnchorRect(positionerId, x, y, width, height) {
    const pos = positioners.get(positionerId);
    if (!pos) return;
    pos.anchorX = x | 0;
    pos.anchorY = y | 0;
    pos.anchorW = width | 0;
    pos.anchorH = height | 0;
  }

  function positionerSetAnchor(positionerId, anchor) {
    const pos = positioners.get(positionerId);
    if (pos) pos.anchor = anchor >>> 0;
  }

  function positionerSetGravity(positionerId, gravity) {
    const pos = positioners.get(positionerId);
    if (pos) pos.gravity = gravity >>> 0;
  }

  function positionerSetOffset(positionerId, x, y) {
    const pos = positioners.get(positionerId);
    if (!pos) return;
    pos.offsetX = x | 0;
    pos.offsetY = y | 0;
  }

  function destroyPositioner(positionerId) {
    positioners.delete(positionerId);
  }

  function getPopup(xdgSurfaceId, parentXdgSurfaceId, positionerId) {
    const xs = xdgSurfaces.get(xdgSurfaceId);
    if (!xs) throw new Error(`unknown xdg_surface ${xdgSurfaceId}`);
    if (xdgSurfaceId === parentXdgSurfaceId) {
      throw new Error(`self-parenting xdg_popup (${xdgSurfaceId})`);
    }
    const pos = positioners.get(positionerId);
    const id = nextPopupId++;
    popups.set(id, {
      id,
      xdgSurfaceId,
      surfaceId: xs.surfaceId,
      parentXdgSurfaceId: parentXdgSurfaceId || 0,
      positionerId: positionerId || 0,
      x: (pos?.anchorX ?? 0) + (pos?.offsetX ?? 0),
      y: (pos?.anchorY ?? 0) + (pos?.offsetY ?? 0),
      width: pos?.width ?? 1,
      height: pos?.height ?? 1,
    });
    return id;
  }

  function configurePopup(popupId, x, y, width, height) {
    const popup = popups.get(popupId);
    if (!popup) throw new Error(`unknown xdg_popup ${popupId}`);
    const xs = xdgSurfaces.get(popup.xdgSurfaceId);
    const serial = nextSerial++;
    popup.x = x | 0;
    popup.y = y | 0;
    popup.width = Math.max(0, width | 0);
    popup.height = Math.max(0, height | 0);
    if (xs) xs.pendingSerial = serial;
    const ev = {
      popupId,
      xdgSurfaceId: popup.xdgSurfaceId,
      surfaceId: popup.surfaceId,
      serial,
      x: popup.x,
      y: popup.y,
      width: popup.width,
      height: popup.height,
    };
    onPopupConfigure?.(ev);
    return ev;
  }

  function dismissPopup(popupId) {
    const popup = popups.get(popupId);
    if (!popup) return;
    onPopupDone?.({
      popupId,
      xdgSurfaceId: popup.xdgSurfaceId,
      surfaceId: popup.surfaceId,
    });
    popups.delete(popupId);
  }

  function destroyPopup(popupId) {
    popups.delete(popupId);
  }

  function setKeyboardFocus(surfaceId) {
    const id = surfaceId | 0;
    seat.keyboardFocus = id > 0 && surfaces.has(id) ? id : 0;
  }

  function setPointerFocus(surfaceId) {
    const id = surfaceId | 0;
    seat.pointerFocus = id > 0 && surfaces.has(id) ? id : 0;
  }

  function resolveForegroundToplevelSurfaceId() {
    let fallbackId = 0;
    let committedId = 0;
    for (const tl of toplevels.values()) {
      const surf = surfaces.get(tl.surfaceId);
      if (!surf) continue;
      fallbackId = tl.surfaceId;
      if (
        surf.committed.bufferId !== 0 ||
        surf.committed.dispHandle > 0 ||
        surf.committed.gpuSurface !== null
      ) {
        committedId = tl.surfaceId;
      }
    }
    return committedId || fallbackId;
  }

  function ensureKeyboardFocus() {
    if (seat.keyboardFocus > 0 && surfaces.has(seat.keyboardFocus)) {
      return seat.keyboardFocus;
    }
    const fg = resolveForegroundToplevelSurfaceId();
    if (fg > 0) {
      seat.keyboardFocus = fg;
      onKeyboardEvent?.({
        kind: "enter",
        surfaceId: fg,
        serial: nextSerial++,
        keys: seat.pressedKeys.size > 0 ? [...seat.pressedKeys] : EMPTY_KEYS,
      });
    }
    return seat.keyboardFocus;
  }

  function ensurePointerFocus() {
    if (seat.pointerFocus > 0 && surfaces.has(seat.pointerFocus)) {
      return seat.pointerFocus;
    }
    const fg = resolveForegroundToplevelSurfaceId();
    if (fg > 0) {
      seat.pointerFocus = fg;
      onPointerEvent?.({
        kind: "enter",
        surfaceId: fg,
        serial: nextSerial++,
        x: seat.pointerX,
        y: seat.pointerY,
      });
      onPointerEvent?.({ kind: "frame", surfaceId: fg });
    }
    return seat.pointerFocus;
  }

  function dispatchInputEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    const type = ev.type >>> 0;
    const time = (ev.timestampMs ?? ev.timestamp_ms ?? 0) >>> 0;
    const keyOrBtn = (ev.keyOrButton ?? ev.key_or_button ?? ev.code ?? 0) | 0;
    const mods = (ev.modifiers ?? 0) >>> 0;
    seat.modifiers = mods;

    // Support WasmDispEventType (KEY_DOWN=2, KEY_UP=3, MOUSE_MOTION=4, BTN_DOWN=5, BTN_UP=6, WHEEL=7, RESIZE=8, QUIT=1)
    switch (type) {
      case 1: // QUIT
        for (const tl of toplevels.values()) closeToplevel(tl.id);
        break;
      case 2: // KEY_DOWN
        if (ensureKeyboardFocus() === 0) break;
        seat.pressedKeys.add(keyOrBtn);
        onKeyboardEvent?.({
          kind: "key",
          surfaceId: seat.keyboardFocus,
          serial: nextSerial++,
          time,
          key: keyOrBtn,
          state: 1,
          modifiers: mods,
        });
        break;
      case 3: // KEY_UP
        if (ensureKeyboardFocus() === 0) {
          seat.pressedKeys.delete(keyOrBtn);
          break;
        }
        seat.pressedKeys.delete(keyOrBtn);
        onKeyboardEvent?.({
          kind: "key",
          surfaceId: seat.keyboardFocus,
          serial: nextSerial++,
          time,
          key: keyOrBtn,
          state: 0,
          modifiers: mods,
        });
        break;
      case 4: // MOUSE_MOTION
        seat.pointerX = ev.x | 0;
        seat.pointerY = ev.y | 0;
        if (ensurePointerFocus() === 0) break;
        onPointerEvent?.({
          kind: "motion",
          surfaceId: seat.pointerFocus,
          time,
          x: seat.pointerX,
          y: seat.pointerY,
        });
        onPointerEvent?.({ kind: "frame", surfaceId: seat.pointerFocus });
        break;
      case 5: // MOUSE_BUTTON_DOWN
      case 6: // MOUSE_BUTTON_UP
        seat.pointerX = ev.x | 0;
        seat.pointerY = ev.y | 0;
        if (ensurePointerFocus() === 0) break;
        onPointerEvent?.({
          kind: "button",
          surfaceId: seat.pointerFocus,
          serial: nextSerial++,
          time,
          button: keyOrBtn,
          state: type === 5 ? 1 : 0,
          x: seat.pointerX,
          y: seat.pointerY,
        });
        onPointerEvent?.({ kind: "frame", surfaceId: seat.pointerFocus });
        break;
      case 7: // MOUSE_WHEEL
        if (ensurePointerFocus() === 0) break;
        onPointerEvent?.({
          kind: "axis",
          surfaceId: seat.pointerFocus,
          time,
          dx: ev.dx | 0,
          dy: ev.dy | 0,
        });
        onPointerEvent?.({ kind: "frame", surfaceId: seat.pointerFocus });
        break;
      case 8: { // WINDOW_RESIZE
        const reqW = ev.x | 0;
        const reqH = ev.y | 0;
        if (reqW <= 0 || reqH <= 0) break;
        for (const tl of toplevels.values()) {
          if (seat.keyboardFocus === 0 || tl.surfaceId === seat.keyboardFocus) {
            configureToplevel(tl.id, reqW, reqH, ["resizing"]);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  function getSubsurface(surfaceId, parentId) {
    const child = surfaces.get(surfaceId);
    const parent = surfaces.get(parentId);
    if (!child || !parent) throw new Error(`invalid subsurface pair (${surfaceId}, ${parentId})`);
    if (surfaceId === parentId) throw new Error(`cyclic subsurface (${surfaceId})`);
    for (const existing of subsurfaces.values()) {
      if (existing.surfaceId === surfaceId) {
        throw new Error(`surface ${surfaceId} already has wl_subsurface`);
      }
    }
    let ancestorId = parentId;
    while (ancestorId > 0) {
      let nextParent = 0;
      for (const s of subsurfaces.values()) {
        if (s.surfaceId === ancestorId) {
          if (s.parentId === surfaceId) {
            throw new Error(`cyclic subsurface (${surfaceId}, ${parentId})`);
          }
          nextParent = s.parentId;
          break;
        }
      }
      ancestorId = nextParent;
    }
    const id = nextSubsurfaceId++;
    if (!Array.isArray(parent.subsurfaces)) parent.subsurfaces = [];
    parent.subsurfaces.push(id);
    const sub = {
      id,
      surfaceId,
      parentId,
      x: 0,
      y: 0,
      sync: true,
    };
    subsurfaces.set(id, sub);
    return id;
  }

  function subsurfaceSetPosition(subsurfaceId, x, y) {
    const sub = subsurfaces.get(subsurfaceId);
    if (!sub) throw new Error(`unknown wl_subsurface ${subsurfaceId}`);
    sub.x = x | 0;
    sub.y = y | 0;
  }

  function reorderSubsurface(subsurfaceId, siblingSurfaceId, above) {
    const sub = subsurfaces.get(subsurfaceId);
    if (!sub) throw new Error(`unknown wl_subsurface ${subsurfaceId}`);
    const parent = surfaces.get(sub.parentId);
    if (!parent || !Array.isArray(parent.subsurfaces)) return;
    const list = parent.subsurfaces.filter((id) => id !== subsurfaceId);
    if (siblingSurfaceId === sub.parentId) {
      if (above) list.push(subsurfaceId);
      else list.unshift(subsurfaceId);
    } else {
      let targetIdx = list.findIndex((id) => subsurfaces.get(id)?.surfaceId === siblingSurfaceId);
      if (targetIdx === -1) {
        if (above) list.push(subsurfaceId);
        else list.unshift(subsurfaceId);
      } else {
        list.splice(above ? targetIdx + 1 : targetIdx, 0, subsurfaceId);
      }
    }
    parent.subsurfaces = list;
  }

  function subsurfacePlaceAbove(subsurfaceId, siblingSurfaceId) {
    reorderSubsurface(subsurfaceId, siblingSurfaceId, true);
  }

  function subsurfacePlaceBelow(subsurfaceId, siblingSurfaceId) {
    reorderSubsurface(subsurfaceId, siblingSurfaceId, false);
  }

  function subsurfaceSetSync(subsurfaceId) {
    const sub = subsurfaces.get(subsurfaceId);
    if (!sub) throw new Error(`unknown wl_subsurface ${subsurfaceId}`);
    sub.sync = true;
  }

  function subsurfaceSetDesync(subsurfaceId) {
    const sub = subsurfaces.get(subsurfaceId);
    if (!sub) throw new Error(`unknown wl_subsurface ${subsurfaceId}`);
    sub.sync = false;
  }

  function destroySubsurface(subsurfaceId) {
    const sub = subsurfaces.get(subsurfaceId);
    if (!sub) return;
    const parent = surfaces.get(sub.parentId);
    if (parent && Array.isArray(parent.subsurfaces)) {
      parent.subsurfaces = parent.subsurfaces.filter((id) => id !== subsurfaceId);
    }
    subsurfaces.delete(subsurfaceId);
  }

  function createDataSource() {
    const id = nextDataSourceId++;
    dataSources.set(id, { id, mimeTypes: [], dataByMime: new Map() });
    return id;
  }

  function dataSourceOffer(sourceId, mimeType) {
    const src = dataSources.get(sourceId);
    if (!src) throw new Error(`unknown wl_data_source ${sourceId}`);
    const mime = String(mimeType ?? "");
    if (mime && !src.mimeTypes.includes(mime)) src.mimeTypes.push(mime);
  }

  function dataSourceSetContent(sourceId, mimeType, data) {
    const src = dataSources.get(sourceId);
    if (!src) throw new Error(`unknown wl_data_source ${sourceId}`);
    const mime = String(mimeType ?? "text/plain;charset=utf-8");
    if (!src.mimeTypes.includes(mime)) src.mimeTypes.push(mime);
    const bytes =
      data instanceof Uint8Array
        ? new Uint8Array(data)
        : new TextEncoder().encode(String(data ?? ""));
    src.dataByMime.set(mime, bytes);
  }

  function destroyDataSource(sourceId) {
    dataSources.delete(sourceId);
  }

  function setSelection(sourceId, serial = nextSerial++) {
    const src = dataSources.get(sourceId);
    clipboard.sourceId = sourceId;
    clipboard.serial = serial >>> 0;
    clipboard.mimeTypes = src ? [...src.mimeTypes] : [];
    clipboard.dataByMime = new Map();
    if (src) {
      for (const [k, v] of src.dataByMime.entries()) {
        clipboard.dataByMime.set(k, new Uint8Array(v));
      }
    }
    const offerId = nextDataOfferId++;
    dataOffers.set(offerId, {
      id: offerId,
      mimeTypes: [...clipboard.mimeTypes],
      dataByMime: new Map(clipboard.dataByMime),
    });
    const textBytes =
      clipboard.dataByMime.get("text/plain;charset=utf-8") ??
      clipboard.dataByMime.get("text/plain") ??
      null;
    onClipboardChange?.({
      sourceId: clipboard.sourceId,
      serial: clipboard.serial,
      offerId,
      mimeTypes: [...clipboard.mimeTypes],
      text: textBytes ? new TextDecoder().decode(textBytes) : null,
    });
    return offerId;
  }

  function readClipboard(mimeType = "text/plain;charset=utf-8") {
    const bytes =
      clipboard.dataByMime.get(mimeType) ??
      clipboard.dataByMime.get("text/plain") ??
      null;
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  function destroyDataOffer(offerId) {
    dataOffers.delete(offerId);
  }

  function destroy() {
    for (const surfaceId of surfaces.keys()) {
      destroySurface(surfaceId);
    }
    shmPools.clear();
    shmBuffers.clear();
    xdgSurfaces.clear();
    toplevels.clear();
    positioners.clear();
    popups.clear();
    subsurfaces.clear();
    dataSources.clear();
    dataOffers.clear();
    clipboard.sourceId = 0;
    clipboard.serial = 0;
    clipboard.mimeTypes = [];
    clipboard.dataByMime.clear();
    seat.keyboardFocus = 0;
    seat.pointerFocus = 0;
    seat.pointerX = 0;
    seat.pointerY = 0;
    seat.modifiers = 0;
    seat.pressedKeys.clear();
    lastSurfaceId = -1;
    lastSurface = null;
  }

  return {
    seat,
    surfaces,
    xdgSurfaces,
    toplevels,
    positioners,
    popups,
    subsurfaces,
    clipboard,
    createShmPool,
    resizeShmPool,
    destroyShmPool,
    createShmBuffer,
    destroyBuffer,
    createSurface,
    attach,
    attachGpuSurface,
    damage,
    frame,
    commit,
    destroySurface,
    getXdgSurface,
    destroyXdgSurface,
    getToplevel,
    destroyToplevel,
    setTitle,
    configureToplevel,
    ackConfigure,
    closeToplevel,
    createPositioner,
    positionerSetSize,
    positionerSetAnchorRect,
    positionerSetAnchor,
    positionerSetGravity,
    positionerSetOffset,
    destroyPositioner,
    getPopup,
    configurePopup,
    dismissPopup,
    destroyPopup,
    getSubsurface,
    subsurfaceSetPosition,
    subsurfacePlaceAbove,
    subsurfacePlaceBelow,
    subsurfaceSetSync,
    subsurfaceSetDesync,
    destroySubsurface,
    createDataSource,
    dataSourceOffer,
    dataSourceSetContent,
    destroyDataSource,
    setSelection,
    readClipboard,
    destroyDataOffer,
    setKeyboardFocus,
    setPointerFocus,
    dispatchInputEvent,
    destroy,
  };
}

export const DOM_CODE_TO_EVDEV = Object.freeze({
  Escape: 1,
  Digit1: 2, Digit2: 3, Digit3: 4, Digit4: 5, Digit5: 6,
  Digit6: 7, Digit7: 8, Digit8: 9, Digit9: 10, Digit0: 11,
  Minus: 12, Equal: 13, Backspace: 14, Tab: 15,
  KeyQ: 16, KeyW: 17, KeyE: 18, KeyR: 19, KeyT: 20, KeyY: 21,
  KeyU: 22, KeyI: 23, KeyO: 24, KeyP: 25, BracketLeft: 26, BracketRight: 27,
  Enter: 28, ControlLeft: 29,
  KeyA: 30, KeyS: 31, KeyD: 32, KeyF: 33, KeyG: 34, KeyH: 35,
  KeyJ: 36, KeyK: 37, KeyL: 38, Semicolon: 39, Quote: 40, Backquote: 41,
  ShiftLeft: 42, Backslash: 43,
  KeyZ: 44, KeyX: 45, KeyC: 46, KeyV: 47, KeyB: 48, KeyN: 49,
  KeyM: 50, Comma: 51, Period: 52, Slash: 53, ShiftRight: 54,
  AltLeft: 56, Space: 57, CapsLock: 58,
  F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64,
  F7: 65, F8: 66, F9: 67, F10: 68, F11: 87, F12: 88,
  ControlRight: 97, AltRight: 100,
  Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105,
  ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109,
  Insert: 110, Delete: 111, MetaLeft: 125, MetaRight: 126,
});

/**
 * Attach DOM keyboard and pointer listeners on a display element (e.g. `#fex-display`)
 * and forward scaled events into `WaylandCompositor.dispatchInputEvent()` and an optional `pushToRing`.
 */
export function attachDisplayInput(canvas, { compositor = null, pushToRing = null, windowTarget = null } = {}) {
  if (!canvas || typeof canvas.addEventListener !== "function") {
    return { detach() {} };
  }
  const keyTarget = windowTarget ?? canvas.ownerDocument?.defaultView ?? globalThis;
  const modifiersFromEvent = (ev) =>
    (ev?.shiftKey ? 1 : 0) | (ev?.ctrlKey ? 2 : 0) | (ev?.altKey ? 4 : 0) | (ev?.metaKey ? 8 : 0);
  const scaleCoords = (ev) => {
    const rect = typeof canvas.getBoundingClientRect === "function"
      ? canvas.getBoundingClientRect()
      : { left: 0, top: 0, width: canvas.width || 0, height: canvas.height || 0 };
    const cw = canvas.width || rect.width || 0;
    const ch = canvas.height || rect.height || 0;
    const scaleX = rect.width > 0 && cw > 0 ? cw / rect.width : 1;
    const scaleY = rect.height > 0 && ch > 0 ? ch / rect.height : 1;
    const rawClientX = Number.isFinite(ev?.clientX) ? ev.clientX : 0;
    const rawClientY = Number.isFinite(ev?.clientY) ? ev.clientY : 0;
    let x = Math.round((rawClientX - (rect.left ?? 0)) * scaleX);
    let y = Math.round((rawClientY - (rect.top ?? 0)) * scaleY);
    if (cw > 0) x = Math.max(0, Math.min(cw, x));
    if (ch > 0) y = Math.max(0, Math.min(ch, y));
    return { x, y };
  };
  const emit = (event) => {
    pushToRing?.(event);
    compositor?.dispatchInputEvent?.(event);
  };
  const onMouseMove = (ev) => {
    const { x, y } = scaleCoords(ev);
    emit({ type: 4, modifiers: modifiersFromEvent(ev), x, y, dx: ev?.movementX | 0, dy: ev?.movementY | 0 });
  };
  const onMouseDown = (ev) => {
    canvas.focus?.();
    const { x, y } = scaleCoords(ev);
    emit({ type: 5, keyOrButton: ((ev?.button ?? 0) | 0) + 1, modifiers: modifiersFromEvent(ev), x, y });
  };
  const onMouseUp = (ev) => {
    const { x, y } = scaleCoords(ev);
    emit({ type: 6, keyOrButton: ((ev?.button ?? 0) | 0) + 1, modifiers: modifiersFromEvent(ev), x, y });
  };
  const onWheel = (ev) => {
    ev?.preventDefault?.();
    const dx = Number.isFinite(ev?.deltaX) ? Math.round(ev.deltaX) : 0;
    const dy = Number.isFinite(ev?.deltaY) ? Math.round(ev.deltaY) : 0;
    emit({ type: 7, modifiers: modifiersFromEvent(ev), dx, dy });
  };
  const onKeyDown = (ev) => {
    emit({ type: 2, keyOrButton: DOM_CODE_TO_EVDEV[ev?.code] ?? (ev?.keyCode | 0), modifiers: modifiersFromEvent(ev) });
  };
  const onKeyUp = (ev) => {
    emit({ type: 3, keyOrButton: DOM_CODE_TO_EVDEV[ev?.code] ?? (ev?.keyCode | 0), modifiers: modifiersFromEvent(ev) });
  };

  canvas.addEventListener("mousemove", onMouseMove);
  canvas.addEventListener("mousedown", onMouseDown);
  canvas.addEventListener("mouseup", onMouseUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  if (keyTarget && typeof keyTarget.addEventListener === "function") {
    keyTarget.addEventListener("keydown", onKeyDown);
    keyTarget.addEventListener("keyup", onKeyUp);
  }
  return {
    detach() {
      canvas.removeEventListener?.("mousemove", onMouseMove);
      canvas.removeEventListener?.("mousedown", onMouseDown);
      canvas.removeEventListener?.("mouseup", onMouseUp);
      canvas.removeEventListener?.("wheel", onWheel);
      if (keyTarget && typeof keyTarget.removeEventListener === "function") {
        keyTarget.removeEventListener("keydown", onKeyDown);
        keyTarget.removeEventListener("keyup", onKeyUp);
      }
    },
  };
}
