// SPDX-License-Identifier: MIT

const FULLSCREEN_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1 || gl_VertexID == 3) ? 1.0 : -1.0,
                  (gl_VertexID >= 2) ? -1.0 : 1.0);
  vUv = vec2((gl_VertexID == 1 || gl_VertexID == 3) ? 1.0 : 0.0,
             (gl_VertexID >= 2) ? 1.0 : 0.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const FULLSCREEN_FS = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
out vec4 fragColor;
void main() {
  fragColor = texture(uTex, vUv);
}
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`WebGL2 shader compile failed: ${info || "unknown"}`);
  }
  return shader;
}

function createFullscreenProgram(gl) {
  let vs = null;
  let fs = null;
  try {
    vs = compileShader(gl, gl.VERTEX_SHADER, FULLSCREEN_VS);
    fs = compileShader(gl, gl.FRAGMENT_SHADER, FULLSCREEN_FS);
    const prog = gl.createProgram();
    if (!prog) {
      throw new Error("WebGL2 createProgram returned null");
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`WebGL2 program link failed: ${info || "unknown"}`);
    }
    return prog;
  } finally {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
  }
}

function createImageDataForRect(ctx, pixels, width, height) {
  const img =
    typeof ImageData !== "undefined"
      ? new ImageData(width, height)
      : ctx.createImageData(width, height);
  img.data.set(pixels);
  return img;
}

export function createGpuDisplayPresenter(options = {}) {
  const { canvas, preferWebGL2 = true, onError } = options;
  if (!canvas || typeof canvas.getContext !== "function") {
    throw new TypeError("createGpuDisplayPresenter requires a canvas with getContext()");
  }

  let gl = null;
  let program = null;
  let uTexLoc = null;
  let ctx2d = null;
  let backend = "none";
  let destroyed = false;
  let contextLost = false;

  if (preferWebGL2) {
    let candidate = null;
    try {
      candidate = canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        preserveDrawingBuffer: true,
      });
      if (candidate) {
        program = createFullscreenProgram(candidate);
        uTexLoc = candidate.getUniformLocation(program, "uTex");
        gl = candidate;
        backend = "webgl2";
      }
    } catch (err) {
      if (candidate && program && !candidate.isContextLost?.()) {
        try {
          candidate.deleteProgram?.(program);
        } catch {
          // ignore cleanup failure on init error
        }
      }
      if (typeof onError === "function") {
        onError(err);
      }
      gl = null;
      program = null;
      uTexLoc = null;
    }
  }

  if (!gl) {
    ctx2d =
      canvas.getContext("2d", { alpha: false }) || canvas.getContext("2d");
    if (ctx2d) {
      backend = "canvas2d";
    }
  }

  const surfaces = new Map();
  let presentCount = 0;
  let hasPresented = false;
  const lastRectObj = { x: 0, y: 0, width: 0, height: 0 };
  let lastSurfaceHandle = -1;
  let lastSurface = null;
  let glBoundTexture = null;
  let glProgramBound = false;
  let glUnpackAlignmentSet = false;
  let glSamplerBound = false;
  let lastViewportWidth = -1;
  let lastViewportHeight = -1;

  function resetGlState() {
    glBoundTexture = null;
    glProgramBound = false;
    glUnpackAlignmentSet = false;
    glSamplerBound = false;
    lastViewportWidth = -1;
    lastViewportHeight = -1;
  }

  function initGlTexture(surf) {
    const texture = gl.createTexture();
    if (!texture) return null;
    try {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        surf.width,
        surf.height,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
      glBoundTexture = texture;
      return texture;
    } catch (err) {
      if (glBoundTexture === texture) {
        glBoundTexture = null;
      }
      if (!gl.isContextLost?.()) {
        try {
          gl.deleteTexture(texture);
        } catch {
          // ignore cleanup failure on texture init error
        }
      }
      throw err;
    }
  }

  const onContextLost = (ev) => {
    ev?.preventDefault?.();
    contextLost = true;
    program = null;
    uTexLoc = null;
    for (const surf of surfaces.values()) {
      surf.texture = null;
    }
    resetGlState();
  };

  const onContextRestored = () => {
    if (destroyed || !gl || gl.isContextLost?.()) return;
    let restoredProgram = null;
    try {
      restoredProgram = createFullscreenProgram(gl);
      program = restoredProgram;
      uTexLoc = gl.getUniformLocation(program, "uTex");
      contextLost = false;
      resetGlState();
      for (const surf of surfaces.values()) {
        surf.texture = initGlTexture(surf);
      }
    } catch (err) {
      for (const surf of surfaces.values()) {
        if (surf.texture) {
          if (!gl.isContextLost?.()) {
            try {
              gl.deleteTexture(surf.texture);
            } catch {
              // ignore cleanup failure on failed restore
            }
          }
          surf.texture = null;
        }
      }
      if (restoredProgram) {
        try {
          gl.deleteProgram(restoredProgram);
        } catch {
          // ignore cleanup failure on failed restore
        }
      }
      program = null;
      uTexLoc = null;
      resetGlState();
      if (typeof onError === "function") {
        onError(err);
      }
      contextLost = true;
    }
  };

  if (gl && typeof canvas.addEventListener === "function") {
    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);
  }

  function ensureCanvasSize(width, height) {
    if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
      canvas.width = width;
      canvas.height = height;
    }
  }

  function getSurfaceFast(handle) {
    if (handle === lastSurfaceHandle && lastSurface !== null) {
      return lastSurface;
    }
    const surf = surfaces.get(handle);
    if (surf) {
      lastSurfaceHandle = handle;
      lastSurface = surf;
    }
    return surf;
  }

  function disp_surface_create(handle, width, height) {
    if (
      destroyed ||
      !Number.isInteger(handle) ||
      handle <= 0 ||
      !Number.isInteger(width) ||
      width <= 0 ||
      !Number.isInteger(height) ||
      height <= 0
    ) {
      return false;
    }
    if (backend === "webgl2" && gl && (contextLost || gl.isContextLost?.())) {
      contextLost = true;
      return false;
    }
    const existing = surfaces.get(handle);
    if (existing) {
      if (
        (existing.width === width &&
          existing.height === height &&
          (backend !== "webgl2" || existing.texture)) ||
        backend === "canvas2d"
      ) {
        existing.width = width;
        existing.height = height;
        ensureCanvasSize(width, height);
        lastSurfaceHandle = handle;
        lastSurface = existing;
        return true;
      }
      disp_surface_destroy(handle);
    }
    ensureCanvasSize(width, height);
    if (backend === "webgl2" && gl) {
      const surf = {
        handle,
        width,
        height,
        texture: null,
        cachedImageData: null,
        cachedImageWidth: -1,
        cachedImageHeight: -1,
      };
      surf.texture = initGlTexture(surf);
      if (!surf.texture) {
        return false;
      }
      surfaces.set(handle, surf);
      lastSurfaceHandle = handle;
      lastSurface = surf;
      return true;
    }
    if (backend === "canvas2d" && ctx2d) {
      const surf = {
        handle,
        width,
        height,
        texture: null,
        cachedImageData: null,
        cachedImageWidth: -1,
        cachedImageHeight: -1,
      };
      surfaces.set(handle, surf);
      lastSurfaceHandle = handle;
      lastSurface = surf;
      return true;
    }
    return false;
  }

  function recordPresent(x, y, width, height) {
    presentCount += 1;
    hasPresented = true;
    lastRectObj.x = x;
    lastRectObj.y = y;
    lastRectObj.width = width;
    lastRectObj.height = height;
    return true;
  }

  function disp_surface_present(handle, x, y, width, height, pixels) {
    if (destroyed) {
      return false;
    }
    const surf = getSurfaceFast(handle);
    if (
      !surf ||
      !pixels ||
      typeof pixels.byteLength !== "number" ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      x < 0 ||
      y < 0 ||
      width <= 0 ||
      height <= 0 ||
      x + width > surf.width ||
      y + height > surf.height
    ) {
      return false;
    }
    const expectedBytes = width * height * 4;
    if (pixels.byteLength < expectedBytes) {
      return false;
    }
    let uploadPixels;
    if (pixels.BYTES_PER_ELEMENT > 1) {
      if (
        surf.uploadSrcBuffer === pixels.buffer &&
        surf.uploadSrcOffset === pixels.byteOffset &&
        surf.uploadSrcLen >= expectedBytes &&
        surf.uploadSrcU8
      ) {
        uploadPixels =
          surf.uploadSrcU8.byteLength === expectedBytes
            ? surf.uploadSrcU8
            : surf.uploadSrcU8.subarray(0, expectedBytes);
      } else {
        uploadPixels = new Uint8Array(pixels.buffer, pixels.byteOffset, expectedBytes);
        surf.uploadSrcBuffer = pixels.buffer;
        surf.uploadSrcOffset = pixels.byteOffset;
        surf.uploadSrcLen = expectedBytes;
        surf.uploadSrcU8 = uploadPixels;
      }
    } else {
      uploadPixels =
        pixels.byteLength > expectedBytes ? pixels.subarray(0, expectedBytes) : pixels;
    }
    ensureCanvasSize(surf.width, surf.height);
    if (backend === "webgl2" && gl && surf.texture) {
      if (contextLost || gl.isContextLost?.()) {
        contextLost = true;
        resetGlState();
        return false;
      }
      if (glBoundTexture !== surf.texture) {
        gl.bindTexture(gl.TEXTURE_2D, surf.texture);
        glBoundTexture = surf.texture;
      }
      if (!glUnpackAlignmentSet) {
        if (typeof gl.pixelStorei === "function") {
          gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        }
        glUnpackAlignmentSet = true;
      }
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        x,
        y,
        width,
        height,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        uploadPixels,
      );
      if (lastViewportWidth !== canvas.width || lastViewportHeight !== canvas.height) {
        gl.viewport(0, 0, canvas.width, canvas.height);
        lastViewportWidth = canvas.width;
        lastViewportHeight = canvas.height;
      }
      if (!glProgramBound) {
        gl.useProgram(program);
        glProgramBound = true;
      }
      if (!glSamplerBound) {
        if (typeof gl.activeTexture === "function") {
          gl.activeTexture(gl.TEXTURE0);
        }
        if (uTexLoc !== null && typeof gl.uniform1i === "function") {
          gl.uniform1i(uTexLoc, 0);
        }
        glSamplerBound = true;
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return recordPresent(x, y, width, height);
    }
    if (backend === "canvas2d" && ctx2d) {
      let img =
        surf.cachedImageWidth === width && surf.cachedImageHeight === height
          ? surf.cachedImageData
          : null;
      let cacheKey = 0;
      if (!img) {
        cacheKey = width * 0x100000 + height;
        img = surf.cachedImageMap?.get(cacheKey) ?? null;
        if (img) {
          surf.cachedImageMap.delete(cacheKey);
          surf.cachedImageMap.set(cacheKey, img);
        }
      }
      if (!img) {
        img = createImageDataForRect(ctx2d, uploadPixels, width, height);
        if (!surf.cachedImageMap) {
          surf.cachedImageMap = new Map();
        }
        if (surf.cachedImageMap.size >= 4) {
          const oldestKey = surf.cachedImageMap.keys().next().value;
          surf.cachedImageMap.delete(oldestKey);
        }
        surf.cachedImageMap.set(cacheKey, img);
      } else {
        img.data.set(uploadPixels);
      }
      surf.cachedImageData = img;
      surf.cachedImageWidth = width;
      surf.cachedImageHeight = height;
      ctx2d.putImageData(img, x, y);
      return recordPresent(x, y, width, height);
    }
    return false;
  }

  function disp_surface_destroy(handle) {
    const surf = surfaces.get(handle);
    if (!surf) {
      return false;
    }
    if (handle === lastSurfaceHandle) {
      lastSurfaceHandle = -1;
      lastSurface = null;
    }
    try {
      if (backend === "webgl2" && gl && surf.texture) {
        if (glBoundTexture === surf.texture) {
          glBoundTexture = null;
        }
        if (!gl.isContextLost?.()) {
          gl.deleteTexture(surf.texture);
        }
      }
    } finally {
      surf.texture = null;
      surf.cachedImageData = null;
      surf.cachedImageMap?.clear();
      surf.uploadSrcBuffer = null;
      surf.uploadSrcOffset = -1;
      surf.uploadSrcLen = -1;
      surf.uploadSrcU8 = null;
      surf.cachedImageMap = null;
      surfaces.delete(handle);
    }
    return true;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      for (const handle of surfaces.keys()) {
        try {
          disp_surface_destroy(handle);
        } catch {
          surfaces.delete(handle);
        }
      }
      if (typeof canvas.removeEventListener === "function") {
        canvas.removeEventListener("webglcontextlost", onContextLost);
        canvas.removeEventListener("webglcontextrestored", onContextRestored);
      }
      if (backend === "webgl2" && gl && !gl.isContextLost?.()) {
        try {
          gl.bindTexture?.(gl.TEXTURE_2D, null);
          gl.useProgram?.(null);
          if (program) {
            gl.deleteProgram(program);
          }
        } catch {
          // ignore GL teardown errors
        }
      }
    } finally {
      surfaces.clear();
      program = null;
      uTexLoc = null;
      gl = null;
      ctx2d = null;
      resetGlState();
      lastSurfaceHandle = -1;
      lastSurface = null;
    }
  }

  return {
    backend,
    disp_surface_create,
    disp_surface_present,
    disp_surface_destroy,
    onSurfaceCreate(ev) {
      if (!ev) return false;
      return disp_surface_create(ev.handle, ev.width, ev.height);
    },
    onPresent(ev) {
      if (!ev) return false;
      return disp_surface_present(ev.handle, ev.x, ev.y, ev.width, ev.height, ev.pixels);
    },
    onSurfaceDestroy(ev) {
      if (!ev) return false;
      return disp_surface_destroy(ev.handle);
    },
    getStats() {
      return {
        backend,
        surfaceCount: surfaces.size,
        presentCount,
        lastRect: hasPresented ? { ...lastRectObj } : null,
        contextLost,
        destroyed,
      };
    },
    destroy,
  };
}
