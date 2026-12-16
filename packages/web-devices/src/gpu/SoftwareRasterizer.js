// SPDX-License-Identifier: MIT

const IS_LITTLE_ENDIAN = (() => {
  const buf = new ArrayBuffer(4);
  new Uint32Array(buf)[0] = 0x01020304;
  return new Uint8Array(buf)[0] === 4;
})();

let cachedFb = null;
let cachedFbBuf = null;
let cachedFbOff = -1;
let cachedFbLen = -1;
let cachedFb32 = null;

function getFb32(fb) {
  if (
    !IS_LITTLE_ENDIAN ||
    !ArrayBuffer.isView(fb) ||
    fb.byteLength === 0 ||
    (fb.byteOffset & 3) !== 0 ||
    (fb.byteLength & 3) !== 0
  ) {
    return null;
  }
  const buf = fb.buffer;
  const off = fb.byteOffset;
  const len = fb.byteLength;
  if (
    fb === cachedFb &&
    buf === cachedFbBuf &&
    off === cachedFbOff &&
    len === cachedFbLen &&
    cachedFb32 !== null
  ) {
    return cachedFb32;
  }
  const u32 = new Uint32Array(buf, off, len >>> 2);
  cachedFb = fb;
  cachedFbBuf = buf;
  cachedFbOff = off;
  cachedFbLen = len;
  cachedFb32 = u32;
  return u32;
}

let cachedVb = null;
let cachedVbBuf = null;
let cachedVbOff = -1;
let cachedVbLen = -1;
let cachedVbView = null;

function getVertexDataView(vertexBytes) {
  const buf = vertexBytes.buffer;
  const off = vertexBytes.byteOffset;
  const len = vertexBytes.byteLength;
  if (
    vertexBytes === cachedVb &&
    buf === cachedVbBuf &&
    off === cachedVbOff &&
    len === cachedVbLen &&
    cachedVbView !== null
  ) {
    return cachedVbView;
  }
  const dv = new DataView(buf, off, len);
  cachedVb = vertexBytes;
  cachedVbBuf = buf;
  cachedVbOff = off;
  cachedVbLen = len;
  cachedVbView = dv;
  return dv;
}

let cachedIb = null;
let cachedIbBuf = null;
let cachedIbOff = -1;
let cachedIbLen = -1;
let cachedIbView = null;

function getIndexDataView(indexBytes) {
  const buf = indexBytes.buffer;
  const off = indexBytes.byteOffset;
  const len = indexBytes.byteLength;
  if (
    indexBytes === cachedIb &&
    buf === cachedIbBuf &&
    off === cachedIbOff &&
    len === cachedIbLen &&
    cachedIbView !== null
  ) {
    return cachedIbView;
  }
  const dv = new DataView(buf, off, len);
  cachedIb = indexBytes;
  cachedIbBuf = buf;
  cachedIbOff = off;
  cachedIbLen = len;
  cachedIbView = dv;
  return dv;
}

function clampByte(v) {
  if (!Number.isFinite(v)) return v === Infinity ? 255 : 0;
  const n = Math.round(v * 255);
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

const CLIP_RECT = new Int32Array(4);

function clipViewport(fb, width, height, viewport) {
  if (
    !fb ||
    typeof fb.byteLength !== "number" ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    fb.byteLength < width * height * 4
  ) {
    return false;
  }
  const w = Math.trunc(width);
  const h = Math.trunc(height);
  if (w <= 0 || h <= 0 || fb.byteLength < w * h * 4) {
    return false;
  }
  if (viewport) {
    const rawX = Number.isFinite(viewport.x) ? Math.trunc(viewport.x) : 0;
    const rawY = Number.isFinite(viewport.y) ? Math.trunc(viewport.y) : 0;
    const rawW = Number.isFinite(viewport.width) ? Math.trunc(viewport.width) : 0;
    const rawH = Number.isFinite(viewport.height) ? Math.trunc(viewport.height) : 0;
    const vx = Math.max(0, Math.min(w, rawX));
    const vy = Math.max(0, Math.min(h, rawY));
    const vw = Math.min(w - vx, Math.max(0, rawW));
    const vh = Math.min(h - vy, Math.max(0, rawH));
    if (vw <= 0 || vh <= 0) return false;
    CLIP_RECT[0] = vx;
    CLIP_RECT[1] = vy;
    CLIP_RECT[2] = vw;
    CLIP_RECT[3] = vh;
  } else {
    CLIP_RECT[0] = 0;
    CLIP_RECT[1] = 0;
    CLIP_RECT[2] = w;
    CLIP_RECT[3] = h;
  }
  return true;
}

export function clearRgbaBuffer(fb, width, height, viewport, r, g, b, a) {
  if (!clipViewport(fb, width, height, viewport)) {
    return;
  }
  const vx = CLIP_RECT[0];
  const vy = CLIP_RECT[1];
  const vw = CLIP_RECT[2];
  const vh = CLIP_RECT[3];
  const w = Math.trunc(width);
  const cr = clampByte(r);
  const cg = clampByte(g);
  const cb = clampByte(b);
  const ca = clampByte(a);

  const fb32 = getFb32(fb);
  if (fb32) {
    const rgba32 = (cr | (cg << 8) | (cb << 16) | (ca << 24)) >>> 0;
    if (vx === 0 && vw === w) {
      fb32.fill(rgba32, vy * w, (vy + vh) * w);
      return;
    }
    const yEnd = vy + vh;
    for (let y = vy; y < yEnd; y++) {
      const rowStart = y * w + vx;
      fb32.fill(rgba32, rowStart, rowStart + vw);
    }
    return;
  }

  for (let y = vy; y < vy + vh; y++) {
    let off = (y * w + vx) * 4;
    for (let x = 0; x < vw; x++) {
      fb[off] = cr;
      fb[off + 1] = cg;
      fb[off + 2] = cb;
      fb[off + 3] = ca;
      off += 4;
    }
  }
}

function edgeFn(ax, ay, bx, by, cx, cy) {
  return (cx - ax) * (by - ay) - (cy - ay) * (bx - ax);
}

/**
 * Deterministic software triangle rasterizer for headless / no-WebGPU fallback.
 * Reads (x, y) NDC positions from vertexBytes when available, or synthesizes a
 * centered NDC triangle when vertexBytes is absent.
 */
export function drawTrianglesToRgbaBuffer(
  fb,
  width,
  height,
  viewport,
  {
    vertexBytes = null,
    stride = 0,
    offset = 0,
    first = 0,
    count = 3,
    indexBytes = null,
    indexFormat = "uint16",
    indexOffset = 0,
    baseVertex = 0,
    topology = "triangle-list",
    color = null,
    blend = false,
  } = {},
) {
  const safeCount = Number.isFinite(count) ? Math.trunc(count) : 0;
  if (safeCount < 3 || !clipViewport(fb, width, height, viewport)) {
    return;
  }
  const vx = CLIP_RECT[0];
  const vy = CLIP_RECT[1];
  const vw = CLIP_RECT[2];
  const vh = CLIP_RECT[3];
  const w = Math.trunc(width);

  let view = null;
  if (vertexBytes != null) {
    if (!ArrayBuffer.isView(vertexBytes) || !vertexBytes.buffer || vertexBytes.buffer.byteLength === 0) {
      return;
    }
    view = getVertexDataView(vertexBytes);
  }
  let idxView = null;
  if (indexBytes != null) {
    if (!ArrayBuffer.isView(indexBytes) || !indexBytes.buffer || indexBytes.buffer.byteLength === 0) {
      return;
    }
    idxView = getIndexDataView(indexBytes);
  }
  const fb32 = getFb32(fb);
  const effectiveStride = Number.isFinite(stride) && stride > 0 ? Math.trunc(stride) : 8;
  const safeOffset = Number.isFinite(offset) && offset >= 0 ? Math.trunc(offset) : 0;
  const safeFirst = Number.isFinite(first) && first >= 0 ? Math.trunc(first) : 0;
  const safeIdxOffset = Number.isFinite(indexOffset) && indexOffset >= 0 ? Math.trunc(indexOffset) : 0;
  const safeBaseVertex = Number.isFinite(baseVertex) ? Math.trunc(baseVertex) : 0;
  const isU32Index = indexFormat === "uint32";
  const idxByteSize = isU32Index ? 4 : 2;
  const idxViewLen = idxView ? idxView.byteLength : 0;
  const step = topology === "triangle-strip" ? 1 : 3;
  const useColor = Array.isArray(color) && color.length >= 3;
  const srcR = useColor ? clampByte(color[0]) : 0;
  const srcG = useColor ? clampByte(color[1]) : 0;
  const srcB = useColor ? clampByte(color[2]) : 0;
  const srcA = useColor ? clampByte(color[3] ?? 1) : 255;
  const solidRgba32 = (srcR | (srcG << 8) | (srcB << 16) | (srcA << 24)) >>> 0;
  const doBlend = Boolean(blend) && srcA < 255;

  const halfW = vw * 0.5;
  const halfH = vh * 0.5;
  const centerX = vx + halfW;
  const centerY = vy + halfH;
  const viewLen = view ? view.byteLength : 0;

  const readVertexIndex = (seqIdx) => {
    if (!idxView) return seqIdx;
    const byteOff = safeIdxOffset + seqIdx * idxByteSize;
    if (byteOff < 0 || byteOff + idxByteSize > idxViewLen) return -1;
    const raw = isU32Index ? idxView.getUint32(byteOff, true) : idxView.getUint16(byteOff, true);
    return safeBaseVertex + raw;
  };

  for (let i = 0; i + 2 < safeCount; i += step) {
    const seq0 = safeFirst + i;
    const idx0 = readVertexIndex(seq0);
    const idx1 = readVertexIndex(seq0 + 1);
    const idx2 = readVertexIndex(seq0 + 2);
    if (idxView && (idx0 < 0 || idx1 < 0 || idx2 < 0)) continue;
    const off0 = safeOffset + idx0 * effectiveStride;
    const off1 = safeOffset + idx1 * effectiveStride;
    const off2 = safeOffset + idx2 * effectiveStride;
    let x0, y0, x1, y1, x2, y2;
    if (view && off0 >= 0 && off0 + 8 <= viewLen) {
      x0 = centerX + view.getFloat32(off0, true) * halfW;
      y0 = centerY - view.getFloat32(off0 + 4, true) * halfH;
    } else {
      const m0 = seq0 % 3;
      x0 = centerX + (m0 === 0 ? 0.0 : m0 === 1 ? -0.5 : 0.5) * halfW;
      y0 = centerY - (m0 === 0 ? 0.5 : -0.5) * halfH;
    }
    if (view && off1 >= 0 && off1 + 8 <= viewLen) {
      x1 = centerX + view.getFloat32(off1, true) * halfW;
      y1 = centerY - view.getFloat32(off1 + 4, true) * halfH;
    } else {
      const m1 = (seq0 + 1) % 3;
      x1 = centerX + (m1 === 0 ? 0.0 : m1 === 1 ? -0.5 : 0.5) * halfW;
      y1 = centerY - (m1 === 0 ? 0.5 : -0.5) * halfH;
    }
    if (view && off2 >= 0 && off2 + 8 <= viewLen) {
      x2 = centerX + view.getFloat32(off2, true) * halfW;
      y2 = centerY - view.getFloat32(off2 + 4, true) * halfH;
    } else {
      const m2 = (seq0 + 2) % 3;
      x2 = centerX + (m2 === 0 ? 0.0 : m2 === 1 ? -0.5 : 0.5) * halfW;
      y2 = centerY - (m2 === 0 ? 0.5 : -0.5) * halfH;
    }

    const area = edgeFn(x0, y0, x1, y1, x2, y2);
    if (!Number.isFinite(area) || area === 0) continue;
    const sign = area > 0 ? 1 : -1;
    const invArea = 1 / Math.abs(area);

    const minX = Math.max(vx, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(vx + vw - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(vy, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(vy + vh - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) continue;

    const dx0 = (y2 - y1) * sign;
    const dy0 = -(x2 - x1) * sign;
    const dx1 = (y0 - y2) * sign;
    const dy1 = -(x0 - x2) * sign;
    const dx2 = (y1 - y0) * sign;
    const dy2 = -(x1 - x0) * sign;

    const startPx = minX + 0.5;
    const startPy = minY + 0.5;
    let w0Row = edgeFn(x1, y1, x2, y2, startPx, startPy) * sign;
    let w1Row = edgeFn(x2, y2, x0, y0, startPx, startPy) * sign;
    let w2Row = edgeFn(x0, y0, x1, y1, startPx, startPy) * sign;

    if (fb32 && !doBlend) {
      let rowPx = minY * w + minX;
      for (let y = minY; y <= maxY; y++) {
        let w0 = w0Row;
        let w1 = w1Row;
        let w2 = w2Row;
        let px = rowPx;
        for (let x = minX; x <= maxX; x++) {
          if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
            if (useColor) {
              fb32[px] = solidRgba32;
            } else {
              const b0 = w0 * invArea;
              const b1 = w1 * invArea;
              const b2 = w2 * invArea;
              const r = Math.round(b0 * 255 + b1 * 64 + b2 * 64);
              const g = Math.round(b0 * 64 + b1 * 255 + b2 * 64);
              const b = Math.round(b0 * 64 + b1 * 64 + b2 * 255);
              fb32[px] = (r | (g << 8) | (b << 16) | 0xff000000) >>> 0;
            }
          }
          w0 += dx0;
          w1 += dx1;
          w2 += dx2;
          px += 1;
        }
        w0Row += dy0;
        w1Row += dy1;
        w2Row += dy2;
        rowPx += w;
      }
      continue;
    }

    let rowBaseOff = (minY * w + minX) * 4;
    const rowStrideBytes = w * 4;

    for (let y = minY; y <= maxY; y++) {
      let w0 = w0Row;
      let w1 = w1Row;
      let w2 = w2Row;
      let off = rowBaseOff;
      for (let x = minX; x <= maxX; x++) {
        if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
          if (doBlend) {
            const invA = 255 - srcA;
            fb[off] = Math.round((srcR * srcA + fb[off] * invA) / 255);
            fb[off + 1] = Math.round((srcG * srcA + fb[off + 1] * invA) / 255);
            fb[off + 2] = Math.round((srcB * srcA + fb[off + 2] * invA) / 255);
            fb[off + 3] = Math.min(255, srcA + Math.round((fb[off + 3] * invA) / 255));
          } else if (useColor) {
            fb[off] = srcR;
            fb[off + 1] = srcG;
            fb[off + 2] = srcB;
            fb[off + 3] = srcA;
          } else {
            const b0 = w0 * invArea;
            const b1 = w1 * invArea;
            const b2 = w2 * invArea;
            fb[off] = Math.round(b0 * 255 + b1 * 64 + b2 * 64);
            fb[off + 1] = Math.round(b0 * 64 + b1 * 255 + b2 * 64);
            fb[off + 2] = Math.round(b0 * 64 + b1 * 64 + b2 * 255);
            fb[off + 3] = 255;
          }
        }
        w0 += dx0;
        w1 += dx1;
        w2 += dx2;
        off += 4;
      }
      w0Row += dy0;
      w1Row += dy1;
      w2Row += dy2;
      rowBaseOff += rowStrideBytes;
    }
  }
}
