// SPDX-License-Identifier: MIT

export const WASM_DISP_ABI_VERSION = 1;
export const WASM_DISP_EVENT_RING_HEADER_BYTES = 16;
export const WASM_DISP_EVENT_BYTES = 32;
export const WASM_DISP_EVENT_RING_CAPACITY = 64;
export const WASM_DISP_CLIPBOARD_BUFFER_BYTES = 65536;

export function createSharedClipboardBuffer(byteLength = WASM_DISP_CLIPBOARD_BUFFER_BYTES) {
  const bytes = Math.max(16, byteLength | 0);
  if (typeof SharedArrayBuffer !== "undefined") {
    return new SharedArrayBuffer(bytes);
  }
  return new ArrayBuffer(bytes);
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const EMPTY_U8 = new Uint8Array(0);
const SHARED_CLIPBOARD_VIEWS = new WeakMap();
const SHARED_RING_VIEWS = new WeakMap();
const HAS_SAB = typeof SharedArrayBuffer !== "undefined";

function getClipboardViews(sab) {
  let cached = SHARED_CLIPBOARD_VIEWS.get(sab);
  if (!cached) {
    cached = {
      u8: new Uint8Array(sab),
      hdr: new Uint32Array(sab, 0, 2),
      scratch: null,
    };
    SHARED_CLIPBOARD_VIEWS.set(sab, cached);
  }
  return cached;
}

function getSharedRingViews(sab) {
  let cached = SHARED_RING_VIEWS.get(sab);
  if (!cached) {
    cached = {
      words: new Int32Array(sab),
      view: new DataView(sab),
      isSab: HAS_SAB && sab instanceof SharedArrayBuffer,
    };
    SHARED_RING_VIEWS.set(sab, cached);
  }
  return cached;
}

export function writeClipboardToSharedBuffer(sab, text) {
  if (!sab || sab.byteLength < 8) return 0;
  const encoded = TEXT_ENCODER.encode(String(text ?? ""));
  const maxPayload = sab.byteLength - 8;
  const len = Math.min(maxPayload, encoded.byteLength);
  const { u8, hdr } = getClipboardViews(sab);
  u8.set(len === encoded.byteLength ? encoded : encoded.subarray(0, len), 8);
  if (HAS_SAB && sab instanceof SharedArrayBuffer) {
    Atomics.store(hdr, 1, len);
    Atomics.add(hdr, 0, 1);
  } else {
    hdr[1] = len;
    hdr[0] = (hdr[0] + 1) >>> 0;
  }
  return len;
}

export function readClipboardFromSharedBuffer(sab) {
  if (!sab || sab.byteLength < 8) return "";
  const views = getClipboardViews(sab);
  const { u8, hdr } = views;
  const isSab = HAS_SAB && sab instanceof SharedArrayBuffer;
  const rawLen = isSab ? Atomics.load(hdr, 1) : hdr[1];
  const len = Math.min(sab.byteLength - 8, rawLen >>> 0);
  if (len === 0) return "";
  if (!isSab) {
    return TEXT_DECODER.decode(u8.subarray(8, 8 + len));
  }
  if (!views.scratch || views.scratch.byteLength < len) {
    views.scratch = new Uint8Array(Math.max(256, len));
  }
  const copy = views.scratch.subarray(0, len);
  copy.set(u8.subarray(8, 8 + len));
  return TEXT_DECODER.decode(copy);
}

export const WasmDispPixelFormat = Object.freeze({
  ARGB8888: 1,
  RGBA8888: 2,
  ABGR8888: 3,
  XRGB8888: 4,
});

export const WasmDispPresentFlags = Object.freeze({
  NONE: 0,
  VSYNC: 1 << 0,
  FULL: 1 << 1,
});

export const WasmDispEventType = Object.freeze({
  NONE: 0,
  QUIT: 1,
  KEY_DOWN: 2,
  KEY_UP: 3,
  MOUSE_MOTION: 4,
  MOUSE_BUTTON_DOWN: 5,
  MOUSE_BUTTON_UP: 6,
  MOUSE_WHEEL: 7,
  WINDOW_RESIZE: 8,
});

const EINVAL = 22;
const ENOMEM = 12;
const EBADF = 9;
const MAX_SURFACE_HANDLE = 0x7fffffff;

function refreshSharedMemory(memory, endBytes) {
  let buffer = memory.buffer;
  if (
    typeof SharedArrayBuffer !== "undefined" &&
    buffer instanceof SharedArrayBuffer &&
    endBytes > buffer.byteLength
  ) {
    try {
      memory.grow(0n);
    } catch {
      try {
        memory.grow(0);
      } catch {
        // Ignore if growth/refresh is unavailable in this environment.
      }
    }
    buffer = memory.buffer;
  }
  return buffer;
}

/**
 * Create a shared-memory FexDispEventRing backed by a SharedArrayBuffer so the
 * browser main thread can push DOM input events without waiting on Worker
 * event-loop yields.
 */
export function createSharedInputRing(capacity = WASM_DISP_EVENT_RING_CAPACITY) {
  if (!Number.isInteger(capacity) || capacity <= 0 || capacity > 4096) {
    throw new RangeError("invalid shared input ring capacity");
  }
  const byteLength = WASM_DISP_EVENT_RING_HEADER_BYTES + capacity * WASM_DISP_EVENT_BYTES;
  const BufferCtor = typeof SharedArrayBuffer !== "undefined" ? SharedArrayBuffer : ArrayBuffer;
  const sab = new BufferCtor(byteLength);
  const words = new Int32Array(sab);
  words[0] = 0; // head
  words[1] = 0; // tail
  words[2] = capacity;
  words[3] = 0; // reserved
  return sab;
}

let nextSharedRingTag = 1;

/**
 * Register a shared input ring in `ringSet`, deduplicating distinct
 * `SharedArrayBuffer` wrapper objects received across separate `postMessage`
 * calls that alias the same underlying buffer.
 */
export function registerSharedInputRing(ringSet, ring, tagMap = null) {
  if (!ringSet || !ring || ringSet.has(ring)) return false;
  if (HAS_SAB && ring instanceof SharedArrayBuffer && ring.byteLength >= WASM_DISP_EVENT_RING_HEADER_BYTES) {
    const rw = new Int32Array(ring);
    for (const existing of ringSet) {
      if (!(existing instanceof SharedArrayBuffer) || existing.byteLength !== ring.byteLength) {
        continue;
      }
      let tag = tagMap?.get(existing) ?? 0;
      if (!tag) {
        tag = (0x52490000 | (nextSharedRingTag++ & 0xffff)) | 0;
        Atomics.store(new Int32Array(existing), 3, tag);
        tagMap?.set(existing, tag);
      }
      if (Atomics.load(rw, 3) === tag) {
        return false;
      }
    }
    const tag = (0x52490000 | (nextSharedRingTag++ & 0xffff)) | 0;
    Atomics.store(rw, 3, tag);
    tagMap?.set(ring, tag);
  }
  ringSet.add(ring);
  return true;
}

/**
 * Push a FexDispEvent into a SharedArrayBuffer (or ArrayBuffer) FexDispEventRing.
 * Returns true if enqueued, false if full.
 */
export function pushEventToSharedRing(sab, event) {
  if (!sab || sab.byteLength < WASM_DISP_EVENT_RING_HEADER_BYTES || !event || typeof event !== "object") return false;
  const { words, isSab: useAtomics } = getSharedRingViews(sab);
  const capacity = words[2] >>> 0;
  if (capacity === 0 || WASM_DISP_EVENT_RING_HEADER_BYTES + capacity * WASM_DISP_EVENT_BYTES > sab.byteLength) {
    return false;
  }
  const head = (useAtomics ? Atomics.load(words, 0) : words[0]) >>> 0;
  const tail = (useAtomics ? Atomics.load(words, 1) : words[1]) >>> 0;
  if (((tail - head) >>> 0) >= capacity) {
    return false;
  }
  const slot = (tail % capacity) >>> 0;
  const wOff = 4 + slot * 8;
  words[wOff + 0] = (event.type ?? 0) | 0;
  words[wOff + 1] = (event.timestampMs ?? event.timestamp_ms ?? 0) | 0;
  words[wOff + 2] = (event.keyOrButton ?? event.key_or_button ?? 0) | 0;
  words[wOff + 3] = (event.modifiers ?? 0) | 0;
  words[wOff + 4] = (event.x ?? 0) | 0;
  words[wOff + 5] = (event.y ?? 0) | 0;
  words[wOff + 6] = (event.dx ?? 0) | 0;
  words[wOff + 7] = (event.dy ?? 0) | 0;
  if (useAtomics) Atomics.store(words, 1, ((tail + 1) >>> 0) | 0);
  else words[1] = ((tail + 1) >>> 0) | 0;
  return true;
}

function popEventsFromSharedRing(sab, maxEvents, outList, cachedWords = null, cachedIsSab = null) {
  if (!sab || sab.byteLength < WASM_DISP_EVENT_RING_HEADER_BYTES) return 0;
  let words = cachedWords;
  let useAtomics = cachedIsSab;
  if (!words || useAtomics === null) {
    const cached = getSharedRingViews(sab);
    words = words ?? cached.words;
    if (useAtomics === null) useAtomics = cached.isSab;
  }
  const capacity = words[2] >>> 0;
  if (capacity === 0 || WASM_DISP_EVENT_RING_HEADER_BYTES + capacity * WASM_DISP_EVENT_BYTES > sab.byteLength) {
    return 0;
  }
  let head = (useAtomics ? Atomics.load(words, 0) : words[0]) >>> 0;
  const tail = (useAtomics ? Atomics.load(words, 1) : words[1]) >>> 0;
  if (head === tail) return 0;
  let count = 0;
  while (head !== tail && count < maxEvents) {
    const slot = (head % capacity) >>> 0;
    const wOff = 4 + slot * 8;
    outList.push({
      type: words[wOff + 0] >>> 0,
      timestampMs: words[wOff + 1] >>> 0,
      keyOrButton: words[wOff + 2],
      modifiers: words[wOff + 3] >>> 0,
      x: words[wOff + 4],
      y: words[wOff + 5],
      dx: words[wOff + 6],
      dy: words[wOff + 7],
    });
    head = (head + 1) >>> 0;
    count++;
  }
  if (count > 0) {
    if (useAtomics) Atomics.store(words, 0, head | 0);
    else words[0] = head | 0;
  }
  return count;
}

function drainSharedInputRingDirect(words, useAtomics, maxDrain, fullI32) {
  if (!words || !fullI32 || maxDrain <= 0) return -1;
  const capacity = words[2] >>> 0;
  if (capacity === 0 || WASM_DISP_EVENT_RING_HEADER_BYTES + capacity * WASM_DISP_EVENT_BYTES > words.byteLength) {
    return 0;
  }
  let head = (useAtomics ? Atomics.load(words, 0) : words[0]) >>> 0;
  const tail = (useAtomics ? Atomics.load(words, 1) : words[1]) >>> 0;
  if (head === tail) return 0;
  const available = (tail - head) >>> 0;
  if (available > maxDrain) return -1;
  let count = 0;
  while (head !== tail && count < maxDrain) {
    const slot = (head % capacity) >>> 0;
    const sOff = 4 + slot * 8;
    const dOff = 4 + count * 8;
    fullI32[dOff + 0] = words[sOff + 0];
    fullI32[dOff + 1] = words[sOff + 1];
    fullI32[dOff + 2] = words[sOff + 2];
    fullI32[dOff + 3] = words[sOff + 3];
    fullI32[dOff + 4] = words[sOff + 4];
    fullI32[dOff + 5] = words[sOff + 5];
    fullI32[dOff + 6] = words[sOff + 6];
    fullI32[dOff + 7] = words[sOff + 7];
    head = (head + 1) >>> 0;
    count++;
  }
  if (count > 0) {
    if (useAtomics) Atomics.store(words, 0, head | 0);
    else words[0] = head | 0;
  }
  return count;
}

// Convert guest pixel formats into Canvas ImageData byte order [R, G, B, A].
// Little-endian uint32 layouts:
// - ABGR8888 (3): (a<<24)|(b<<16)|(g<<8)|r -> bytes [r, g, b, a]
// - ARGB8888 (1): (a<<24)|(r<<16)|(g<<8)|b -> bytes [b, g, r, a]
// - RGBA8888 (2): (r<<24)|(g<<16)|(b<<8)|a -> bytes [a, b, g, r]
function getReusableRgbaOut(scratch, needed) {
  if (!scratch) {
    return { out: new Uint8Array(needed), dstU32: null };
  }
  if (!scratch.rgbaBuffer || scratch.rgbaBuffer.byteLength < needed) {
    scratch.rgbaBuffer = new Uint8Array(needed);
    scratch.rgbaU32 = new Uint32Array(
      scratch.rgbaBuffer.buffer,
      scratch.rgbaBuffer.byteOffset,
      scratch.rgbaBuffer.byteLength >>> 2,
    );
    scratch.rgbaSubarray = null;
    scratch.rgbaSubarrayLen = 0;
  }
  let out;
  if (needed === scratch.rgbaBuffer.byteLength) {
    out = scratch.rgbaBuffer;
  } else if (scratch.rgbaSubarrayLen === needed && scratch.rgbaSubarray) {
    out = scratch.rgbaSubarray;
  } else {
    out = scratch.rgbaBuffer.subarray(0, needed);
    scratch.rgbaSubarray = out;
    scratch.rgbaSubarrayLen = needed;
  }
  return { out, dstU32: scratch.rgbaU32 };
}

function copyDirtyRectPixels(src, width, height, strideBytes, format, rx, ry, rw, rh, scratch = null) {
  rx |= 0;
  ry |= 0;
  rw |= 0;
  rh |= 0;
  if (rx < 0) {
    rw += rx;
    rx = 0;
  }
  if (ry < 0) {
    rh += ry;
    ry = 0;
  }
  if (rx + rw > width) rw = width - rx;
  if (ry + rh > height) rh = height - ry;
  if (rw <= 0 || rh <= 0) {
    return EMPTY_U8;
  }
  const dstRowBytes = rw * 4;
  const needed = dstRowBytes * rh;
  const { out, dstU32: cachedDstU32 } = getReusableRgbaOut(scratch, needed);
  const contiguous = rx === 0 && rw === width && strideBytes === dstRowBytes;
  const alignedU32 = (src.byteOffset & 3) === 0 && (strideBytes & 3) === 0;

  if (format === WasmDispPixelFormat.ABGR8888) {
    if (contiguous) {
      if (ry === 0 && src.byteLength === needed) {
        out.set(src);
      } else {
        const start = ry * strideBytes;
        out.set(src.subarray(start, start + needed));
      }
      return out;
    }
    if (alignedU32) {
      const srcU32 =
        scratch?.shmU32 ?? new Uint32Array(src.buffer, src.byteOffset, src.byteLength >>> 2);
      const dstU32 =
        cachedDstU32 ?? new Uint32Array(out.buffer, out.byteOffset, out.byteLength >>> 2);
      const srcStrideU32 = strideBytes >>> 2;
      let sBase = ry * srcStrideU32 + rx;
      let dBase = 0;
      for (let row = 0; row < rh; row++) {
        for (let col = 0; col < rw; col++) {
          dstU32[dBase + col] = srcU32[sBase + col];
        }
        sBase += srcStrideU32;
        dBase += rw;
      }
      return out;
    }
    let srcStart = ry * strideBytes + rx * 4;
    let dstStart = 0;
    for (let row = 0; row < rh; row++) {
      out.set(src.subarray(srcStart, srcStart + dstRowBytes), dstStart);
      srcStart += strideBytes;
      dstStart += dstRowBytes;
    }
    return out;
  }

  if (alignedU32) {
    const srcU32 =
      scratch?.shmU32 ?? new Uint32Array(src.buffer, src.byteOffset, src.byteLength >>> 2);
    const dstU32 =
      cachedDstU32 ?? new Uint32Array(out.buffer, out.byteOffset, out.byteLength >>> 2);
    const srcStrideU32 = strideBytes >>> 2;

    if (format === WasmDispPixelFormat.ARGB8888) {
      if (contiguous) {
        const sBase = ry * srcStrideU32;
        const count = rw * rh;
        for (let i = 0; i < count; i++) {
          const px = srcU32[sBase + i];
          dstU32[i] =
            (px & 0xff00ff00) | ((px & 0x00ff0000) >>> 16) | ((px & 0x000000ff) << 16);
        }
        return out;
      }
      let sBase = ry * srcStrideU32 + rx;
      let dBase = 0;
      for (let row = 0; row < rh; row++) {
        for (let col = 0; col < rw; col++) {
          const px = srcU32[sBase + col];
          dstU32[dBase + col] =
            (px & 0xff00ff00) | ((px & 0x00ff0000) >>> 16) | ((px & 0x000000ff) << 16);
        }
        sBase += srcStrideU32;
        dBase += rw;
      }
      return out;
    }

    if (format === WasmDispPixelFormat.XRGB8888) {
      if (contiguous) {
        const sBase = ry * srcStrideU32;
        const count = rw * rh;
        for (let i = 0; i < count; i++) {
          const px = srcU32[sBase + i];
          dstU32[i] =
            (px & 0x0000ff00) |
            ((px & 0x00ff0000) >>> 16) |
            ((px & 0x000000ff) << 16) |
            0xff000000;
        }
        return out;
      }
      let sBase = ry * srcStrideU32 + rx;
      let dBase = 0;
      for (let row = 0; row < rh; row++) {
        for (let col = 0; col < rw; col++) {
          const px = srcU32[sBase + col];
          dstU32[dBase + col] =
            (px & 0x0000ff00) |
            ((px & 0x00ff0000) >>> 16) |
            ((px & 0x000000ff) << 16) |
            0xff000000;
        }
        sBase += srcStrideU32;
        dBase += rw;
      }
      return out;
    }

    // WasmDispPixelFormat.RGBA8888: bytes [a, b, g, r] -> [r, g, b, a]
    if (contiguous) {
      const sBase = ry * srcStrideU32;
      const count = rw * rh;
      for (let i = 0; i < count; i++) {
        const px = srcU32[sBase + i];
        dstU32[i] =
          ((px & 0xff) << 24) |
          ((px & 0xff00) << 8) |
          ((px >>> 8) & 0xff00) |
          (px >>> 24);
      }
      return out;
    }
    let sBase = ry * srcStrideU32 + rx;
    let dBase = 0;
    for (let row = 0; row < rh; row++) {
      for (let col = 0; col < rw; col++) {
        const px = srcU32[sBase + col];
        dstU32[dBase + col] =
          ((px & 0xff) << 24) |
          ((px & 0xff00) << 8) |
          ((px >>> 8) & 0xff00) |
          (px >>> 24);
      }
      sBase += srcStrideU32;
      dBase += rw;
    }
    return out;
  }

  // Unaligned byte-by-byte fallback for ARGB8888, XRGB8888, RGBA8888
  if (format === WasmDispPixelFormat.ARGB8888 || format === WasmDispPixelFormat.XRGB8888) {
    const forceOpaque = format === WasmDispPixelFormat.XRGB8888;
    for (let row = 0; row < rh; row++) {
      let s = (ry + row) * strideBytes + rx * 4;
      let d = row * dstRowBytes;
      for (let col = 0; col < rw; col++) {
        out[d] = src[s + 2];
        out[d + 1] = src[s + 1];
        out[d + 2] = src[s];
        out[d + 3] = forceOpaque ? 0xff : src[s + 3];
        s += 4;
        d += 4;
      }
    }
    return out;
  }

  for (let row = 0; row < rh; row++) {
    let s = (ry + row) * strideBytes + rx * 4;
    let d = row * dstRowBytes;
    for (let col = 0; col < rw; col++) {
      out[d] = src[s + 3];
      out[d + 1] = src[s + 2];
      out[d + 2] = src[s + 1];
      out[d + 3] = src[s];
      s += 4;
      d += 4;
    }
  }
  return out;
}

/**
 * `wasm_display` display and input import adapter bound to one
 * `WebAssembly.Memory`.
 */
export function createDisplayImports({
  memory,
  onSurfaceCreate,
  onSurfaceDestroy,
  onPresent,
  onClipboardSet,
  sharedInputRing = createSharedInputRing(),
  sharedClipboardBuffer: providedClipboardBuffer = null,
  maxSurfaces = 16,
  maxWidth = 7680,
  maxHeight = 4320,
  maxQueuedEvents = 1024,
} = {}) {
  if (!memory || !(memory instanceof WebAssembly.Memory)) {
    throw new TypeError("createDisplayImports requires a WebAssembly.Memory");
  }

  const clipboardBuffer = providedClipboardBuffer ?? createSharedClipboardBuffer();
  const sharedInputViews = sharedInputRing ? getSharedRingViews(sharedInputRing) : null;
  const sharedInputWords = sharedInputViews?.words ?? null;
  const sharedInputIsSab = sharedInputViews?.isSab ?? false;
  let lastClipboardText = "";
  let lastEncodedClipboardText = "";
  let lastEncodedClipboardBytes = EMPTY_U8;
  const surfaces = new Map();
  const eventQueue = [];
  let pollEventsCalls = 0;
  let sharedRingPopped = 0;
  let eventsDelivered = 0;
  let nextHandle = 1;
  let retired = false;
  let lastSurfaceId = -1;
  let lastSurface = null;
  let cachedRingBuffer = null;
  let cachedRingAddr = -1;
  let cachedRingBytes = -1;
  let cachedRingView = null;
  let cachedRingI32 = null;
  let cachedMemBuffer = null;
  let cachedMemU8 = null;
  let cachedClipboardScratch = null;

  function ensureMemU8(buffer) {
    if (cachedMemBuffer !== buffer) {
      cachedMemBuffer = buffer;
      cachedMemU8 = new Uint8Array(buffer);
    }
    return cachedMemU8;
  }

  function getSurfaceFast(id) {
    if (id === lastSurfaceId && lastSurface !== null) {
      return lastSurface;
    }
    const surface = surfaces.get(id);
    if (surface !== undefined) {
      lastSurfaceId = id;
      lastSurface = surface;
    }
    return surface;
  }

  function ensureSurfaceViews(surface, buffer) {
    if (surface.shmBuffer === buffer) return;
    surface.shmBuffer = buffer;
    surface.shmView = new Uint8Array(buffer, surface.shmAddr, surface.byteLength);
    surface.shmU32 =
      (surface.shmAddr & 3) === 0 && (surface.strideBytes & 3) === 0
        ? new Uint32Array(buffer, surface.shmAddr, surface.byteLength >>> 2)
        : null;
  }

  function pushEvent(event) {
    if (retired || !event || typeof event !== "object") return false;
    if (eventQueue.length >= maxQueuedEvents) {
      eventQueue.shift();
    }
    eventQueue.push(event);
    return true;
  }

  function surface_create(width, height, format, shmGuestPtr, strideBytes) {
    if (retired) return -EINVAL;
    const w = width >>> 0;
    const h = height >>> 0;
    const fmt = format >>> 0;
    const stride = strideBytes >>> 0;
    if (
      w === 0 ||
      h === 0 ||
      w > maxWidth ||
      h > maxHeight ||
      fmt < WasmDispPixelFormat.ARGB8888 ||
      fmt > WasmDispPixelFormat.XRGB8888 ||
      stride < w * 4 ||
      typeof shmGuestPtr !== "bigint" ||
      shmGuestPtr < 0n
    ) {
      return -EINVAL;
    }
    if (surfaces.size >= maxSurfaces || nextHandle > MAX_SURFACE_HANDLE) {
      return -ENOMEM;
    }
    const byteLength = stride * h;
    const addr = Number(shmGuestPtr);
    if (!Number.isSafeInteger(addr) || !Number.isSafeInteger(byteLength) || byteLength <= 0) {
      return -EINVAL;
    }
    const buffer = refreshSharedMemory(memory, addr + byteLength);
    if (!buffer || addr > buffer.byteLength || byteLength > buffer.byteLength - addr) {
      return -EINVAL;
    }
    const handle = nextHandle++;
    const fullRgbaBytes = w * h * 4;
    let rgbaBuffer = null;
    let rgbaU32 = null;
    if (fullRgbaBytes <= 16 * 1024 * 1024) {
      rgbaBuffer = new Uint8Array(fullRgbaBytes);
      rgbaU32 = new Uint32Array(rgbaBuffer.buffer, rgbaBuffer.byteOffset, fullRgbaBytes >>> 2);
    }
    const surface = {
      handle,
      width: w,
      height: h,
      format: fmt,
      shmAddr: addr,
      strideBytes: stride,
      byteLength,
      shmBuffer: null,
      shmView: null,
      shmU32: null,
      rgbaBuffer,
      rgbaU32,
      rgbaSubarray: null,
      rgbaSubarrayLen: 0,
      writeSrcBuffer: null,
      writeSrcOffset: -1,
      writeSrcLen: -1,
      writeSrcU32: null,
    };
    surfaces.set(handle, surface);
    lastSurfaceId = handle;
    lastSurface = surface;
    try {
      onSurfaceCreate?.({
        handle,
        width: w,
        height: h,
        format: fmt,
        strideBytes: stride,
        sharedInputRing,
      });
    } catch {
      surfaces.delete(handle);
      surface.rgbaBuffer = null;
      surface.rgbaU32 = null;
      if (lastSurfaceId === handle) {
        lastSurfaceId = -1;
        lastSurface = null;
      }
      return -EINVAL;
    }
    return handle;
  }

  function surface_destroy(handle) {
    if (retired) return -EBADF;
    const id = handle | 0;
    const surface = surfaces.get(id);
    if (!surface) return -EBADF;
    surfaces.delete(id);
    surface.cachedBuffer = null;
    surface.shmBuffer = null;
    surface.shmView = null;
    surface.shmU32 = null;
    surface.rgbaBuffer = null;
    surface.rgbaU32 = null;
    surface.rgbaSubarray = null;
    surface.writeSrcBuffer = null;
    surface.writeSrcOffset = -1;
    surface.writeSrcLen = -1;
    surface.writeSrcU32 = null;
    if (id === lastSurfaceId) {
      lastSurfaceId = -1;
      lastSurface = null;
    }
    onSurfaceDestroy?.({ handle: id });
    return 0;
  }

  function surface_present(handle, x, y, w, h, flags) {
    if (retired) return -EBADF;
    const id = handle | 0;
    const surface = getSurfaceFast(id);
    if (!surface) return -EBADF;
    if (
      !Number.isInteger(x) ||
      x < -0x80000000 ||
      x > 0xffffffff ||
      !Number.isInteger(y) ||
      y < -0x80000000 ||
      y > 0xffffffff ||
      !Number.isInteger(w) ||
      w < -0x80000000 ||
      w > 0xffffffff ||
      !Number.isInteger(h) ||
      h < -0x80000000 ||
      h > 0xffffffff
    ) {
      return -EINVAL;
    }

    const uFlags = flags >>> 0;
    let rx = x | 0;
    let ry = y | 0;
    let rw = w >>> 0;
    let rh = h >>> 0;
    if ((uFlags & WasmDispPresentFlags.FULL) !== 0 || (rw === 0 && rh === 0)) {
      rx = 0;
      ry = 0;
      rw = surface.width;
      rh = surface.height;
    } else {
      if (rw === 0 || rh === 0) {
        return 0;
      }
      if (rx < 0) {
        if (rw <= -rx) return 0;
        rw += rx;
        rx = 0;
      }
      if (ry < 0) {
        if (rh <= -ry) return 0;
        rh += ry;
        ry = 0;
      }
      if (rx >= surface.width || ry >= surface.height) {
        return 0;
      }
      if (rw > surface.width - rx) rw = surface.width - rx;
      if (rh > surface.height - ry) rh = surface.height - ry;
      if (rw === 0 || rh === 0) {
        return 0;
      }
    }

    const buffer = refreshSharedMemory(memory, surface.shmAddr + surface.byteLength);
    if (!buffer || surface.shmAddr + surface.byteLength > buffer.byteLength) {
      return -EINVAL;
    }
    ensureSurfaceViews(surface, buffer);
    const src = surface.shmView;
    const pixels = copyDirtyRectPixels(
      src,
      surface.width,
      surface.height,
      surface.strideBytes,
      surface.format,
      rx,
      ry,
      rw,
      rh,
      surface,
    );
    onPresent?.({
      handle: id,
      x: rx,
      y: ry,
      width: rw,
      height: rh,
      flags: uFlags,
      pixels,
    });
    return 0;
  }

  function poll_events(handle, ringPtr, maxEvents) {
    if (retired) return -EBADF;
    const id = handle | 0;
    if (id !== 0 && !getSurfaceFast(id)) return -EBADF;
    if (typeof ringPtr !== "bigint" || ringPtr < 0n) return -EINVAL;
    const limit = maxEvents >>> 0;
    const addr = Number(ringPtr);
    if (!Number.isSafeInteger(addr)) return -EINVAL;

    const minBytes = WASM_DISP_EVENT_RING_HEADER_BYTES;
    let buffer = memory.buffer;
    if (
      cachedRingBuffer !== buffer ||
      cachedRingAddr !== addr ||
      !cachedRingView ||
      cachedRingView.byteLength < minBytes
    ) {
      buffer = refreshSharedMemory(memory, addr + minBytes);
      if (addr > buffer.byteLength || minBytes > buffer.byteLength - addr) {
        return -EINVAL;
      }
      cachedRingBuffer = buffer;
      cachedRingAddr = addr;
      cachedRingBytes = buffer.byteLength - addr;
      cachedRingView = new DataView(buffer, addr);
      cachedRingI32 = (addr & 3) === 0 ? new Int32Array(buffer, addr, cachedRingBytes >>> 2) : null;
    }
    const view = cachedRingView;
    const rawCapacity = cachedRingI32 ? (cachedRingI32[2] >>> 0) : view.getUint32(8, true);
    const capacity = rawCapacity || WASM_DISP_EVENT_RING_CAPACITY;
    const totalRingBytes = WASM_DISP_EVENT_RING_HEADER_BYTES + capacity * WASM_DISP_EVENT_BYTES;
    if (cachedRingView.byteLength < totalRingBytes) {
      const fullBuffer = refreshSharedMemory(memory, addr + totalRingBytes);
      if (addr > fullBuffer.byteLength || totalRingBytes > fullBuffer.byteLength - addr) {
        return -EINVAL;
      }
      cachedRingBuffer = fullBuffer;
      cachedRingAddr = addr;
      cachedRingBytes = totalRingBytes;
      cachedRingView = new DataView(fullBuffer, addr, totalRingBytes);
      cachedRingI32 = (addr & 3) === 0 ? new Int32Array(fullBuffer, addr, totalRingBytes >>> 2) : null;
    }
    const fullView = cachedRingView;
    const fullI32 = cachedRingI32;

    if (limit === 0) {
      pollEventsCalls++;
      if (fullI32) {
        fullI32[0] = 0;
        fullI32[1] = 0;
        fullI32[2] = capacity;
      } else {
        fullView.setUint32(0, 0, true);
        fullView.setUint32(4, 0, true);
        fullView.setUint32(8, capacity, true);
      }
      return 0;
    }

    pollEventsCalls++;
    let count = 0;
    const directCount =
      eventQueue.length === 0 && sharedInputRing && sharedInputWords && fullI32
        ? drainSharedInputRingDirect(sharedInputWords, sharedInputIsSab, Math.min(limit, capacity), fullI32)
        : -1;
    if (directCount >= 0) {
      count = directCount;
      sharedRingPopped += count;
      eventsDelivered += count;
    } else {
      if (sharedInputRing) {
        const room = Math.max(0, maxQueuedEvents - eventQueue.length);
        if (room > 0) {
          sharedRingPopped += popEventsFromSharedRing(
            sharedInputRing,
            room,
            eventQueue,
            sharedInputWords,
            sharedInputIsSab,
          );
        }
      }

      count = Math.min(limit, capacity, eventQueue.length);
      if (count > 0) {
        eventsDelivered += count;
        if (fullI32) {
          for (let i = 0; i < count; i++) {
            const ev = eventQueue[i];
            const wOff = 4 + i * 8;
            fullI32[wOff + 0] = (ev.type ?? 0) | 0;
            fullI32[wOff + 1] = (ev.timestampMs ?? ev.timestamp_ms ?? 0) | 0;
            fullI32[wOff + 2] = (ev.keyOrButton ?? ev.key_or_button ?? 0) | 0;
            fullI32[wOff + 3] = (ev.modifiers ?? 0) | 0;
            fullI32[wOff + 4] = (ev.x ?? 0) | 0;
            fullI32[wOff + 5] = (ev.y ?? 0) | 0;
            fullI32[wOff + 6] = (ev.dx ?? 0) | 0;
            fullI32[wOff + 7] = (ev.dy ?? 0) | 0;
          }
        } else {
          for (let i = 0; i < count; i++) {
            const ev = eventQueue[i];
            const off = WASM_DISP_EVENT_RING_HEADER_BYTES + i * WASM_DISP_EVENT_BYTES;
            fullView.setUint32(off + 0, (ev.type ?? 0) >>> 0, true);
            fullView.setUint32(off + 4, (ev.timestampMs ?? ev.timestamp_ms ?? 0) >>> 0, true);
            fullView.setInt32(off + 8, (ev.keyOrButton ?? ev.key_or_button ?? 0) | 0, true);
            fullView.setUint32(off + 12, (ev.modifiers ?? 0) >>> 0, true);
            fullView.setInt32(off + 16, (ev.x ?? 0) | 0, true);
            fullView.setInt32(off + 20, (ev.y ?? 0) | 0, true);
            fullView.setInt32(off + 24, (ev.dx ?? 0) | 0, true);
            fullView.setInt32(off + 28, (ev.dy ?? 0) | 0, true);
          }
        }
        if (count === eventQueue.length) {
          eventQueue.length = 0;
        } else {
          eventQueue.copyWithin(0, count);
          eventQueue.length -= count;
        }
      }
    }

    if (fullI32) {
      fullI32[0] = 0; // head = 0
      fullI32[1] = count; // tail = count
      fullI32[2] = capacity;
    } else {
      fullView.setUint32(0, 0, true); // head = 0
      fullView.setUint32(4, count, true); // tail = count
      fullView.setUint32(8, capacity, true);
    }
    return count;
  }

  function clipboard_set(utf8Ptr, utf8Len) {
    if (retired) return -EBADF;
    if (utf8Ptr === null || utf8Ptr === undefined) return -EINVAL;
    const addr = typeof utf8Ptr === "bigint" ? Number(utf8Ptr) : Number(utf8Ptr);
    if (!Number.isSafeInteger(addr) || addr < 0) return -EINVAL;
    if (!Number.isInteger(utf8Len) || utf8Len < 0 || utf8Len > 0x7fffffff) return -EINVAL;
    const len = utf8Len | 0;
    if (len === 0) {
      lastClipboardText = "";
      writeClipboardToSharedBuffer(clipboardBuffer, "");
      onClipboardSet?.("");
      return 0;
    }
    const buffer = refreshSharedMemory(memory, addr + len);
    if (addr > buffer.byteLength || len > buffer.byteLength - addr) {
      return -EINVAL;
    }
    const memU8 = ensureMemU8(buffer);
    let srcView;
    if (HAS_SAB && buffer instanceof SharedArrayBuffer) {
      if (!cachedClipboardScratch || cachedClipboardScratch.byteLength < len) {
        cachedClipboardScratch = new Uint8Array(Math.max(256, len));
      }
      srcView =
        len === cachedClipboardScratch.byteLength
          ? cachedClipboardScratch
          : cachedClipboardScratch.subarray(0, len);
      for (let i = 0; i < len; i += 1) {
        srcView[i] = memU8[addr + i];
      }
    } else {
      srcView = memU8.subarray(addr, addr + len);
    }
    const text = TEXT_DECODER.decode(srcView);
    lastClipboardText = text;
    writeClipboardToSharedBuffer(clipboardBuffer, text);
    onClipboardSet?.(text);
    return 0;
  }

  function clipboard_get(outPtr, outCap) {
    if (retired) return -EBADF;
    if (outPtr === null || outPtr === undefined) return -EINVAL;
    const addr = typeof outPtr === "bigint" ? Number(outPtr) : Number(outPtr);
    if (!Number.isSafeInteger(addr) || addr < 0) return -EINVAL;
    if (!Number.isInteger(outCap) || outCap < 0 || outCap > 0x7fffffff) return -EINVAL;
    const cap = outCap | 0;
    const sharedText = readClipboardFromSharedBuffer(clipboardBuffer);
    const text = sharedText || lastClipboardText;
    if (text !== lastEncodedClipboardText) {
      lastEncodedClipboardText = text;
      lastEncodedClipboardBytes = text.length > 0 ? TEXT_ENCODER.encode(text) : EMPTY_U8;
    }
    const encoded = lastEncodedClipboardBytes;
    if (cap === 0) return encoded.byteLength;
    const writeLen = Math.min(cap, encoded.byteLength);
    const buffer = refreshSharedMemory(memory, addr + writeLen);
    if (addr > buffer.byteLength || writeLen > buffer.byteLength - addr) {
      return -EINVAL;
    }
    ensureMemU8(buffer).set(writeLen === encoded.byteLength ? encoded : encoded.subarray(0, writeLen), addr);
    return writeLen;
  }

  function retire() {
    if (retired) return;
    retired = true;
    for (const [handle, surface] of surfaces) {
      surfaces.delete(handle);
      surface.cachedBuffer = null;
      surface.shmBuffer = null;
      surface.shmView = null;
      surface.shmU32 = null;
      surface.rgbaBuffer = null;
      surface.rgbaU32 = null;
      surface.rgbaSubarray = null;
      surface.writeSrcBuffer = null;
      surface.writeSrcOffset = -1;
      surface.writeSrcLen = -1;
      surface.writeSrcU32 = null;
      try {
        onSurfaceDestroy?.({ handle });
      } catch {
        // Ignore teardown callback errors so remaining surfaces/caches still clean up.
      }
    }
    lastSurfaceId = -1;
    lastSurface = null;
    eventQueue.length = 0;
    cachedRingBuffer = null;
    cachedRingAddr = -1;
    cachedRingBytes = 0;
    cachedRingView = null;
    cachedRingI32 = null;
    cachedMemBuffer = null;
    cachedMemU8 = null;
    cachedClipboardScratch = null;
    lastClipboardText = "";
    lastEncodedClipboardText = "";
    lastEncodedClipboardBytes = EMPTY_U8;
  }

  function getSurface(handle) {
    const surface = getSurfaceFast(handle | 0);
    if (!surface) return undefined;
    return {
      handle: surface.handle,
      width: surface.width,
      height: surface.height,
      format: surface.format,
      strideBytes: surface.strideBytes,
      byteLength: surface.byteLength,
    };
  }

  function writeSurfaceRgba(handle, rgbaPixels, x = 0, y = 0, w, h) {
    if (retired) return -EBADF;
    const id = handle | 0;
    const surface = getSurfaceFast(id);
    if (!surface) return -EBADF;
    if (
      !Number.isInteger(x) ||
      x < 0 ||
      x > 0xffffffff ||
      !Number.isInteger(y) ||
      y < 0 ||
      y > 0xffffffff ||
      (w !== undefined && (!Number.isInteger(w) || w <= 0 || w > 0xffffffff)) ||
      (h !== undefined && (!Number.isInteger(h) || h <= 0 || h > 0xffffffff))
    ) {
      return -EINVAL;
    }
    const rx = x >>> 0;
    const ry = y >>> 0;
    if (rx >= surface.width || ry >= surface.height) {
      return -EINVAL;
    }
    const rw = (w === undefined ? surface.width - rx : w) >>> 0;
    const rh = (h === undefined ? surface.height - ry : h) >>> 0;
    if (rx + rw > surface.width || ry + rh > surface.height || rw === 0 || rh === 0) {
      return -EINVAL;
    }
    const expectedBytes = rw * rh * 4;
    if (!rgbaPixels || !ArrayBuffer.isView(rgbaPixels) || rgbaPixels.byteLength < expectedBytes) {
      return -EINVAL;
    }
    const buffer = refreshSharedMemory(memory, surface.shmAddr + surface.byteLength);
    if (!buffer || surface.shmAddr + surface.byteLength > buffer.byteLength) {
      return -EINVAL;
    }
    ensureSurfaceViews(surface, buffer);
    const dst = surface.shmView;
    const srcRowBytes = rw * 4;
    const srcBytes =
      rgbaPixels.BYTES_PER_ELEMENT > 1
        ? new Uint8Array(rgbaPixels.buffer, rgbaPixels.byteOffset, expectedBytes)
        : rgbaPixels;
    if (surface.format === WasmDispPixelFormat.ABGR8888) {
      if (rx === 0 && rw === surface.width && surface.strideBytes === srcRowBytes) {
        const copyBytes = srcRowBytes * rh;
        dst.set(
          srcBytes.byteLength === copyBytes ? srcBytes : srcBytes.subarray(0, copyBytes),
          ry * surface.strideBytes,
        );
        return 0;
      }
      for (let row = 0; row < rh; row++) {
        const dstStart = (ry + row) * surface.strideBytes + rx * 4;
        dst.set(srcBytes.subarray(row * srcRowBytes, (row + 1) * srcRowBytes), dstStart);
      }
      return 0;
    }
    if (surface.shmU32 && (rgbaPixels.byteOffset & 3) === 0) {
      const pxCount = rw * rh;
      let srcU32;
      if (rgbaPixels instanceof Uint32Array) {
        srcU32 = rgbaPixels;
      } else if (
        surface.writeSrcBuffer === rgbaPixels.buffer &&
        surface.writeSrcOffset === rgbaPixels.byteOffset &&
        surface.writeSrcLen >= pxCount &&
        surface.writeSrcU32
      ) {
        srcU32 = surface.writeSrcU32;
      } else {
        srcU32 = new Uint32Array(rgbaPixels.buffer, rgbaPixels.byteOffset, pxCount);
        surface.writeSrcBuffer = rgbaPixels.buffer;
        surface.writeSrcOffset = rgbaPixels.byteOffset;
        surface.writeSrcLen = pxCount;
        surface.writeSrcU32 = srcU32;
      }
      const dstU32 = surface.shmU32;
      const dstStrideU32 = surface.strideBytes >>> 2;
      const isArgb = surface.format === WasmDispPixelFormat.ARGB8888 || surface.format === WasmDispPixelFormat.XRGB8888;
      for (let row = 0; row < rh; row++) {
        const sBase = row * rw;
        const dBase = (ry + row) * dstStrideU32 + rx;
        if (isArgb) {
          for (let col = 0; col < rw; col++) {
            const px = srcU32[sBase + col];
            dstU32[dBase + col] =
              (px & 0xff00ff00) | ((px & 0x00ff0000) >>> 16) | ((px & 0x000000ff) << 16);
          }
        } else {
          for (let col = 0; col < rw; col++) {
            const px = srcU32[sBase + col];
            dstU32[dBase + col] =
              ((px & 0xff) << 24) |
              ((px & 0xff00) << 8) |
              ((px >>> 8) & 0xff00) |
              (px >>> 24);
          }
        }
      }
      return 0;
    }
    for (let row = 0; row < rh; row++) {
      let s = row * srcRowBytes;
      let d = (ry + row) * surface.strideBytes + rx * 4;
      for (let col = 0; col < rw; col++) {
        const r = srcBytes[s];
        const g = srcBytes[s + 1];
        const b = srcBytes[s + 2];
        const a = srcBytes[s + 3];
        if (surface.format === WasmDispPixelFormat.ARGB8888 || surface.format === WasmDispPixelFormat.XRGB8888) {
          dst[d] = b;
          dst[d + 1] = g;
          dst[d + 2] = r;
          dst[d + 3] = surface.format === WasmDispPixelFormat.XRGB8888 ? 0xff : a;
        } else {
          // WasmDispPixelFormat.RGBA8888: bytes [a, b, g, r]
          dst[d] = a;
          dst[d + 1] = b;
          dst[d + 2] = g;
          dst[d + 3] = r;
        }
        s += 4;
        d += 4;
      }
    }
    return 0;
  }

  const displayOps = {
    surface_create,
    surface_destroy,
    surface_present,
    poll_events,
    clipboard_set,
    clipboard_get,
  };

  return {
    imports: {
      wasm_display: displayOps,
    },
    sharedInputRing,
    sharedClipboardBuffer: clipboardBuffer,
    getSurface,
    writeSurfaceRgba,
    pushEvent,
    getInputStats: () => ({
      pollEventsCalls,
      sharedRingPopped,
      eventsDelivered,
      queuedEvents: eventQueue.length,
    }),
    retire,
    close: retire,
  };
}
