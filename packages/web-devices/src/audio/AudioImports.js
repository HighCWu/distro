// SPDX-License-Identifier: MIT

export const FEX_AUDIO_ABI_VERSION = 1;
export const FEX_AUDIO_RING_HEADER_BYTES = 32;

export const FexAudioFormat = Object.freeze({
  S16LE: 1,
  F32LE: 2,
  S32LE: 3,
});

export const FexAudioStreamFlags = Object.freeze({
  NONE: 0,
  PAUSED: 1 << 0,
});

const EINVAL = 22;
const ENOMEM = 12;
const EBADF = 9;
const MAX_STREAM_HANDLE = 0x7fffffff;
const REG_MAX_SLOTS = 64;
const REG_SLOT_STRIDE = 16;
const EMPTY_U8 = new Uint8Array(0);
const HAS_SAB = typeof SharedArrayBuffer !== "undefined";

function sampleByteSize(format) {
  switch (format >>> 0) {
    case FexAudioFormat.S16LE:
      return 2;
    case FexAudioFormat.F32LE:
    case FexAudioFormat.S32LE:
      return 4;
    default:
      return 0;
  }
}

function refreshSharedMemory(memory, endBytes) {
  let buffer = memory.buffer;
  if (
    HAS_SAB &&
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

function toGuestOffset(ptr) {
  const n = typeof ptr === "bigint" ? Number(ptr) : Number(ptr);
  if (!Number.isFinite(n) || n < 0 || !Number.isSafeInteger(n)) {
    return -1;
  }
  return n;
}

export function createAudioImports(options) {
  const {
    memory,
    sharedRegistrySab,
    onStreamOpen,
    onStreamWrite,
    onPcmChunk,
    onStreamPause,
    onStreamClose,
    player,
    getPlayerStats,
    onError,
    maxStreams = 16,
  } = options || {};

  if (!memory || !(memory instanceof WebAssembly.Memory)) {
    throw new TypeError("createAudioImports requires a WebAssembly.Memory");
  }

  const hasSharedReg =
    HAS_SAB &&
    sharedRegistrySab instanceof SharedArrayBuffer &&
    sharedRegistrySab.byteLength >= REG_MAX_SLOTS * REG_SLOT_STRIDE * 4;
  const regI32 = hasSharedReg ? new Int32Array(sharedRegistrySab, 0, REG_MAX_SLOTS * REG_SLOT_STRIDE) : null;
  const regU32 = hasSharedReg ? new Uint32Array(sharedRegistrySab, 0, REG_MAX_SLOTS * REG_SLOT_STRIDE) : null;

  const hasOnStreamWrite = typeof onStreamWrite === "function";
  const hasOnPcmChunk = typeof onPcmChunk === "function";
  const hasOnError = typeof onError === "function";

  const streams = new Map();
  const wrapBytes = new Uint8Array(4);
  const wrapView = new DataView(wrapBytes.buffer);
  let nextHandle = 1;
  let lastStreamId = -1;
  let lastStream = null;
  let retired = false;
  let streamOpenCalls = 0;
  let streamOpenFailures = 0;
  let lastOpenError = null;
  let writeNotifyCalls = 0;
  let writeNotifyEbadf = 0;
  const MAX_OPEN_ERROR_LOGS = 8;

  function recordOpenFailure(errno, reason) {
    streamOpenFailures += 1;
    lastOpenError = reason;
    if (streamOpenFailures <= MAX_OPEN_ERROR_LOGS) {
      if (hasOnError) {
        try {
          onError({ op: "stream_open", errno, reason });
        } catch {
          // ignore onError callback failures
        }
      } else {
        console.warn(`[fex-audio] stream_open failed (${errno}): ${reason}`);
      }
    }
    return errno;
  }

  function buildStreamObject(handle, rate, ch, fmt, cap, ringOffset, buffer, sharedGen) {
    const bps = sampleByteSize(fmt);
    const frameBytes = bps * ch;
    const totalBytes = FEX_AUDIO_RING_HEADER_BYTES + cap;
    const isPow2Frame = (frameBytes & (frameBytes - 1)) === 0;
    const stream = {
      handle,
      sampleRate: rate,
      channels: ch,
      format: fmt,
      sampleBytes: bps,
      sampleShift: bps >> 1,
      frameBytes,
      isPow2Frame,
      frameShift: isPow2Frame ? (31 - Math.clz32(frameBytes)) : 0,
      ringOffset,
      dataBase: ringOffset + FEX_AUDIO_RING_HEADER_BYTES,
      ringEndBytes: ringOffset + totalBytes,
      capacityBytes: cap,
      isPow2Cap: (cap & (cap - 1)) === 0,
      capMask: cap - 1,
      paused: false,
      sharedGen,
      totalBytesWritten: 0,
      totalBytesConsumed: 0,
      underrunCount: 0,
      cachedBuffer: null,
      hdrI32: null,
      hdrU32: null,
      hdrView: null,
      dataView: null,
      u8View: null,
      i16View: null,
      f32View: null,
      i32View: null,
      pcmScratch: null,
      pcmScratchCursor: 0,
    };
    ensureStreamViews(stream, buffer);
    return stream;
  }

  function attachSharedStream(handle) {
    if (retired || !regI32 || !Number.isInteger(handle) || handle <= 0 || handle >= REG_MAX_SLOTS) {
      return undefined;
    }
    const base = handle * REG_SLOT_STRIDE;
    if (Atomics.load(regI32, base) !== 1) {
      return undefined;
    }
    const rate = regU32[base + 1] >>> 0;
    const ch = regU32[base + 2] >>> 0;
    const fmt = regU32[base + 3] >>> 0;
    const cap = regU32[base + 4] >>> 0;
    const ringLo = regU32[base + 5] >>> 0;
    const ringHi = regU32[base + 6] >>> 0;
    const gen = regU32[base + 7] >>> 0;
    if (Atomics.load(regI32, base) !== 1 || regU32[base + 7] !== gen) {
      return undefined;
    }
    const bps = sampleByteSize(fmt);
    const frameBytes = bps * ch;
    const ringOffset = ringHi * 0x100000000 + ringLo;
    if (
      rate < 8000 ||
      rate > 384000 ||
      ch <= 0 ||
      ch > 16 ||
      bps === 0 ||
      cap === 0 ||
      (cap % frameBytes) !== 0 ||
      !Number.isSafeInteger(ringOffset) ||
      ringOffset <= 0
    ) {
      return undefined;
    }
    const totalBytes = FEX_AUDIO_RING_HEADER_BYTES + cap;
    const buffer = refreshSharedMemory(memory, ringOffset + totalBytes);
    if (!buffer || ringOffset + totalBytes > buffer.byteLength) {
      return undefined;
    }
    const stream = buildStreamObject(handle, rate, ch, fmt, cap, ringOffset, buffer, gen);
    streams.set(handle, stream);
    lastStreamId = handle;
    lastStream = stream;
    return stream;
  }

  function clearStreamViews(stream) {
    stream.cachedBuffer = null;
    stream.hdrI32 = null;
    stream.hdrU32 = null;
    stream.hdrView = null;
    stream.dataView = null;
    stream.u8View = null;
    stream.i16View = null;
    stream.f32View = null;
    stream.i32View = null;
    stream.pcmScratch = null;
    stream.pcmScratchCursor = 0;
  }

  function getStreamFast(handle) {
    let stream;
    if (handle === lastStreamId && lastStream !== null) {
      stream = lastStream;
    } else {
      stream = streams.get(handle);
      if (stream !== undefined) {
        lastStreamId = handle;
        lastStream = stream;
      }
    }
    if (stream !== undefined) {
      if (regI32) {
        if (
          handle <= 0 ||
          handle >= REG_MAX_SLOTS ||
          Atomics.load(regI32, handle * REG_SLOT_STRIDE) !== 1 ||
          regU32[handle * REG_SLOT_STRIDE + 7] !== stream.sharedGen
        ) {
          streams.delete(handle);
          clearStreamViews(stream);
          if (lastStreamId === handle) {
            lastStreamId = -1;
            lastStream = null;
          }
          return attachSharedStream(handle);
        }
      }
      return stream;
    }
    return attachSharedStream(handle);
  }

  function allocateHandle() {
    if (regI32) {
      const limit = Math.min(maxStreams, REG_MAX_SLOTS - 1);
      let activeCount = 0;
      for (let h = 1; h < REG_MAX_SLOTS; h += 1) {
        if (Atomics.load(regI32, h * REG_SLOT_STRIDE) !== 0) {
          activeCount += 1;
        }
      }
      if (activeCount >= limit) {
        return 0;
      }
      for (let h = 1; h < REG_MAX_SLOTS; h += 1) {
        if (Atomics.compareExchange(regI32, h * REG_SLOT_STRIDE, 0, 2) === 0) {
          return h;
        }
      }
      return 0;
    }
    for (let i = 0; i < MAX_STREAM_HANDLE; i += 1) {
      const candidate = nextHandle;
      nextHandle = candidate >= MAX_STREAM_HANDLE ? 1 : candidate + 1;
      if (!streams.has(candidate)) {
        return candidate;
      }
    }
    return 0;
  }

  function ensureStreamViews(stream, buffer) {
    if (stream.cachedBuffer === buffer) {
      return;
    }
    stream.cachedBuffer = buffer;
    const alignedRing = (stream.ringOffset & 3) === 0;
    const isSab = HAS_SAB && buffer instanceof SharedArrayBuffer;
    stream.hdrI32 = alignedRing && isSab ? new Int32Array(buffer, stream.ringOffset, 8) : null;
    stream.hdrU32 = alignedRing && !isSab ? new Uint32Array(buffer, stream.ringOffset, 8) : null;
    stream.hdrView = (stream.hdrI32 || stream.hdrU32) ? null : new DataView(buffer, stream.ringOffset, FEX_AUDIO_RING_HEADER_BYTES);
    stream.dataView = null;
    stream.u8View = null;
    stream.i16View =
      stream.format === FexAudioFormat.S16LE && (stream.dataBase & 1) === 0
        ? new Int16Array(buffer, stream.dataBase, stream.capacityBytes / 2)
        : null;
    stream.f32View =
      stream.format === FexAudioFormat.F32LE && (stream.dataBase & 3) === 0
        ? new Float32Array(buffer, stream.dataBase, stream.capacityBytes / 4)
        : null;
    stream.i32View =
      stream.format === FexAudioFormat.S32LE && (stream.dataBase & 3) === 0
        ? new Int32Array(buffer, stream.dataBase, stream.capacityBytes / 4)
        : null;
  }

  function stream_open(sampleRate, channels, format, ringGuestPtr, capacityBytes) {
    streamOpenCalls += 1;
    if (retired) return recordOpenFailure(-EINVAL, "retired");
    if (
      !Number.isInteger(sampleRate) ||
      !Number.isInteger(channels) ||
      !Number.isInteger(format) ||
      !Number.isInteger(capacityBytes)
    ) {
      return recordOpenFailure(-EINVAL, "non-integer arguments");
    }
    const rate = sampleRate >>> 0;
    const ch = channels >>> 0;
    const fmt = format >>> 0;
    const cap = capacityBytes >>> 0;
    const bps = sampleByteSize(fmt);
    const frameBytes = bps * ch;

    if (
      sampleRate < 8000 ||
      sampleRate > 384000 ||
      channels <= 0 ||
      channels > 16 ||
      bps === 0 ||
      capacityBytes <= 0
    ) {
      return recordOpenFailure(
        -EINVAL,
        `invalid params rate=${sampleRate} ch=${channels} fmt=${format} cap=${capacityBytes}`,
      );
    }
    if ((cap % frameBytes) !== 0) {
      return recordOpenFailure(-EINVAL, `capacity ${capacityBytes} not aligned to frameBytes ${frameBytes}`);
    }
    if (streams.size >= maxStreams) {
      return recordOpenFailure(-ENOMEM, `maxStreams (${maxStreams}) reached`);
    }
    const ringOffset = toGuestOffset(ringGuestPtr);
    const totalBytes = FEX_AUDIO_RING_HEADER_BYTES + cap;
    const buffer = refreshSharedMemory(memory, ringOffset + totalBytes);
    if (!buffer || ringOffset <= 0 || ringOffset + totalBytes > buffer.byteLength) {
      return recordOpenFailure(
        -EINVAL,
        `invalid ring ptr=${ringGuestPtr} totalBytes=${totalBytes} memBytes=${buffer?.byteLength ?? 0}`,
      );
    }

    const handle = allocateHandle();
    if (handle <= 0) {
      return recordOpenFailure(-ENOMEM, "handle exhaustion");
    }

    let sharedGen = 0;
    if (regI32) {
      sharedGen = ((Atomics.add(regI32, 0, 1) + 1) >>> 0) || 1;
    }
    const stream = buildStreamObject(handle, rate, ch, fmt, cap, ringOffset, buffer, sharedGen);
    const h = stream.hdrU32 || stream.hdrI32;
    if (h) {
      h[0] = 0; // write_pos
      h[1] = 0; // read_pos
      h[2] = cap; // capacity_bytes
      h[3] = frameBytes; // frame_bytes
      h[4] = rate; // sample_rate
      h[5] = ch; // channels
      h[6] = fmt; // format
      h[7] = 0; // underrun_count
    } else {
      const view = stream.hdrView;
      view.setUint32(0, 0, true); // write_pos
      view.setUint32(4, 0, true); // read_pos
      view.setUint32(8, cap, true); // capacity_bytes
      view.setUint32(12, frameBytes, true); // frame_bytes
      view.setUint32(16, rate, true); // sample_rate
      view.setUint32(20, ch, true); // channels
      view.setUint32(24, fmt, true); // format
      view.setUint32(28, 0, true); // underrun_count
    }
    if (regI32) {
      const base = handle * REG_SLOT_STRIDE;
      regU32[base + 1] = rate;
      regU32[base + 2] = ch;
      regU32[base + 3] = fmt;
      regU32[base + 4] = cap;
      regU32[base + 5] = ringOffset >>> 0;
      regU32[base + 6] = Math.floor(ringOffset / 0x100000000) >>> 0;
      regU32[base + 7] = sharedGen;
      Atomics.store(regI32, base, 1);
    }
    streams.set(handle, stream);
    lastStreamId = handle;
    lastStream = stream;

    if (typeof onStreamOpen === "function") {
      try {
        onStreamOpen({
          handle,
          sampleRate: rate,
          channels: ch,
          format: fmt,
          frameBytes,
          capacityBytes: cap,
        });
      } catch (err) {
        if (regI32) {
          Atomics.store(regI32, handle * REG_SLOT_STRIDE, 0);
        }
        streams.delete(handle);
        clearStreamViews(stream);
        if (lastStreamId === handle) {
          lastStreamId = -1;
          lastStream = null;
        }
        return recordOpenFailure(-EINVAL, `onStreamOpen threw: ${err?.message || String(err)}`);
      }
    }
    return handle;
  }

  function stream_write_notify(handle, bytesWritten) {
    writeNotifyCalls += 1;
    const stream = getStreamFast(handle);
    if (!stream) {
      writeNotifyEbadf += 1;
      return -EBADF;
    }
    const written = bytesWritten >>> 0;
    stream.totalBytesWritten += written;

    let buffer = memory.buffer;
    if (stream.cachedBuffer !== buffer) {
      if (!buffer || buffer.byteLength < stream.ringEndBytes) {
        buffer = refreshSharedMemory(memory, stream.ringEndBytes);
      }
      if (!buffer || buffer.byteLength < stream.ringEndBytes) {
        writeNotifyEbadf += 1;
        return -EBADF;
      }
      ensureStreamViews(stream, buffer);
    }
    const hdrI32 = stream.hdrI32;
    const hdrU32 = stream.hdrU32;
    const view = stream.hdrView;
    const useAtomics = Boolean(hdrI32 && HAS_SAB && buffer instanceof SharedArrayBuffer);
    const writePos = useAtomics
      ? (Atomics.load(hdrI32, 0) >>> 0)
      : (hdrU32 ? hdrU32[0] : view.getUint32(0, true));
    const readPos = useAtomics
      ? (Atomics.load(hdrI32, 1) >>> 0)
      : (hdrU32 ? hdrU32[1] : view.getUint32(4, true));
    const queuedBytes = Math.min((writePos - readPos) >>> 0, stream.capacityBytes);

    if (hasOnStreamWrite) {
      onStreamWrite({
        handle,
        bytesWritten: written,
        queuedBytes,
      });
    }
    if (hasOnPcmChunk && queuedBytes >= stream.frameBytes) {
      const frames = stream.isPow2Frame
        ? (queuedBytes >>> stream.frameShift)
        : Math.floor(queuedBytes / stream.frameBytes);
      const bytesToConsume = stream.isPow2Frame
        ? (frames << stream.frameShift)
        : frames * stream.frameBytes;
      const sampleCount = bytesToConsume >>> stream.sampleShift;
      if (!stream.pcmScratch || stream.pcmScratch.length < sampleCount) {
        stream.pcmScratch = new Float32Array(Math.max(16384, sampleCount * 2));
        stream.pcmScratchCursor = 0;
      }
      if (stream.pcmScratchCursor + sampleCount > stream.pcmScratch.length) {
        stream.pcmScratchCursor = 0;
      }
      const startIdx = stream.pcmScratchCursor;
      const samples = stream.pcmScratch.subarray(startIdx, startIdx + sampleCount);
      stream.pcmScratchCursor = startIdx + sampleCount;
      const bps = stream.sampleBytes;
      const dataBase = stream.dataBase;
      const start = stream.isPow2Cap ? (readPos & stream.capMask) : ((readPos % stream.capacityBytes) >>> 0);
      const firstBytes = Math.min(bytesToConsume, stream.capacityBytes - start);
      const secondBytes = bytesToConsume - firstBytes;
      const firstSamples = firstBytes >>> stream.sampleShift;

      if (
        stream.format === FexAudioFormat.S16LE &&
        stream.i16View &&
        (start & 1) === 0
      ) {
        const i16 = stream.i16View;
        const scale = 1 / 32768;
        const idx = start >>> 1;
        for (let i = 0; i < firstSamples; i += 1) {
          samples[i] = i16[idx + i] * scale;
        }
        if (secondBytes > 0) {
          const secondSamples = sampleCount - firstSamples;
          for (let i = 0; i < secondSamples; i += 1) {
            samples[firstSamples + i] = i16[i] * scale;
          }
        }
      } else if (
        stream.format === FexAudioFormat.F32LE &&
        stream.f32View &&
        (start & 3) === 0
      ) {
        const f32 = stream.f32View;
        const idx = start >>> 2;
        if (firstSamples === f32.length) {
          samples.set(f32);
        } else {
          for (let i = 0; i < firstSamples; i += 1) {
            samples[i] = f32[idx + i];
          }
          for (let i = 0; i < sampleCount - firstSamples; i += 1) {
            samples[firstSamples + i] = f32[i];
          }
        }
      } else if (
        stream.format === FexAudioFormat.S32LE &&
        stream.i32View &&
        (start & 3) === 0
      ) {
        const i32 = stream.i32View;
        const scale = 1 / 2147483648;
        const idx = start >>> 2;
        for (let i = 0; i < firstSamples; i += 1) {
          samples[i] = i32[idx + i] * scale;
        }
        if (secondBytes > 0) {
          const secondSamples = sampleCount - firstSamples;
          for (let i = 0; i < secondSamples; i += 1) {
            samples[firstSamples + i] = i32[i] * scale;
          }
        }
      } else {
        const dataView = stream.dataView || (stream.dataView = new DataView(buffer));
        const u8 = stream.u8View || (stream.u8View = new Uint8Array(buffer));
        for (let i = 0; i < sampleCount; i += 1) {
          const pos = (readPos + i * bps) >>> 0;
          const byteOff = stream.isPow2Cap ? (pos & stream.capMask) : ((pos % stream.capacityBytes) >>> 0);
          let viewToRead = dataView;
          let readOff = dataBase + byteOff;
          if (byteOff + bps > stream.capacityBytes) {
            for (let b = 0; b < bps; b += 1) {
              const wrappedOff = (byteOff + b) % stream.capacityBytes;
              wrapBytes[b] = u8[dataBase + wrappedOff];
            }
            viewToRead = wrapView;
            readOff = 0;
          }
          if (stream.format === FexAudioFormat.S16LE) {
            samples[i] = viewToRead.getInt16(readOff, true) / 32768;
          } else if (stream.format === FexAudioFormat.F32LE) {
            samples[i] = viewToRead.getFloat32(readOff, true);
          } else if (stream.format === FexAudioFormat.S32LE) {
            samples[i] = viewToRead.getInt32(readOff, true) / 2147483648;
          }
        }
      }
      const nextReadPos = (readPos + bytesToConsume) >>> 0;
      if (useAtomics) Atomics.store(hdrI32, 1, nextReadPos | 0);
      else if (hdrU32) hdrU32[1] = nextReadPos;
      else view.setUint32(4, nextReadPos, true);
      stream.totalBytesConsumed += bytesToConsume;
      onPcmChunk({
        handle,
        sampleRate: stream.sampleRate,
        channels: stream.channels,
        samples,
      });
    }
    return queuedBytes;
  }

  function stream_pause(handle, paused) {
    const stream = getStreamFast(handle);
    if (!stream) {
      return -EBADF;
    }
    stream.paused = (paused >>> 0) !== 0;
    if (typeof onStreamPause === "function") {
      onStreamPause({ handle, paused: stream.paused });
    }
    return 0;
  }

  function stream_close(handle) {
    const stream = getStreamFast(handle);
    if (!stream) {
      return -EBADF;
    }
    if (regI32 && handle > 0 && handle < REG_MAX_SLOTS) {
      Atomics.store(regI32, handle * REG_SLOT_STRIDE, 0);
    }
    streams.delete(handle);
    clearStreamViews(stream);
    if (handle === lastStreamId) {
      lastStreamId = -1;
      lastStream = null;
    }
    if (typeof onStreamClose === "function") {
      onStreamClose({ handle });
    }
    return 0;
  }

  function consumeFrames(handle, maxFrames) {
    const stream = getStreamFast(handle);
    if (!stream) {
      return null;
    }
    const reqFrames = maxFrames >>> 0;
    let buffer = memory.buffer;
    if (stream.cachedBuffer !== buffer) {
      if (!buffer || buffer.byteLength < stream.ringEndBytes) {
        buffer = refreshSharedMemory(memory, stream.ringEndBytes);
      }
      if (!buffer || buffer.byteLength < stream.ringEndBytes) {
        return null;
      }
      ensureStreamViews(stream, buffer);
    }
    const hdrI32 = stream.hdrI32;
    const hdrU32 = stream.hdrU32;
    const header = stream.hdrView;
    const useAtomics = Boolean(hdrI32 && HAS_SAB && buffer instanceof SharedArrayBuffer);
    const writePos = useAtomics
      ? (Atomics.load(hdrI32, 0) >>> 0)
      : (hdrU32 ? hdrU32[0] : header.getUint32(0, true));
    const readPos = useAtomics
      ? (Atomics.load(hdrI32, 1) >>> 0)
      : (hdrU32 ? hdrU32[1] : header.getUint32(4, true));
    const availableBytes = Math.min((writePos - readPos) >>> 0, stream.capacityBytes);
    const availableFrames = stream.isPow2Frame
      ? (availableBytes >>> stream.frameShift)
      : Math.floor(availableBytes / stream.frameBytes);

    if (stream.paused) {
      return {
        framesRead: 0,
        bytesRead: 0,
        underrun: false,
        pcm: EMPTY_U8,
      };
    }

    const framesRead = Math.min(reqFrames, availableFrames);
    const bytesRead = stream.isPow2Frame
      ? (framesRead << stream.frameShift)
      : framesRead * stream.frameBytes;
    const underrun = framesRead < reqFrames;
    if (underrun) {
      stream.underrunCount += 1;
      if (hdrU32) hdrU32[7] = stream.underrunCount >>> 0;
      else if (hdrI32) hdrI32[7] = stream.underrunCount | 0;
      else header.setUint32(28, stream.underrunCount >>> 0, true);
    }

    const pcm = bytesRead > 0 ? new Uint8Array(bytesRead) : EMPTY_U8;
    if (bytesRead > 0) {
      const dataBase = stream.dataBase;
      const start = stream.isPow2Cap ? (readPos & stream.capMask) : ((readPos % stream.capacityBytes) >>> 0);
      const firstLen = Math.min(bytesRead, stream.capacityBytes - start);
      const u8 = stream.u8View || (stream.u8View = new Uint8Array(buffer));
      pcm.set(u8.subarray(dataBase + start, dataBase + start + firstLen), 0);
      if (firstLen < bytesRead) {
        const secondLen = bytesRead - firstLen;
        pcm.set(u8.subarray(dataBase, dataBase + secondLen), firstLen);
      }
      const nextReadPos = (readPos + bytesRead) >>> 0;
      if (useAtomics) Atomics.store(hdrI32, 1, nextReadPos | 0);
      else if (hdrU32) hdrU32[1] = nextReadPos;
      else header.setUint32(4, nextReadPos, true);
      stream.totalBytesConsumed += bytesRead;
    }

    return {
      framesRead,
      bytesRead,
      underrun,
      pcm,
    };
  }

  function retire() {
    if (retired) return;
    retired = true;
    if (!regI32) {
      for (const handle of streams.keys()) {
        try {
          stream_close(handle);
        } catch {
          streams.delete(handle);
        }
      }
    } else {
      for (const stream of streams.values()) {
        clearStreamViews(stream);
      }
    }
    streams.clear();
    lastStreamId = -1;
    lastStream = null;
  }

  const audioOps = {
    stream_open,
    stream_write_notify,
    stream_pause,
    stream_close,
  };

  return {
    imports: {
      wasm_audio_v1: audioOps,
      fex_audio_v1: audioOps,
    },
    getStream(handle) {
      const s = getStreamFast(handle);
      if (!s) return undefined;
      return {
        handle: s.handle,
        sampleRate: s.sampleRate,
        channels: s.channels,
        format: s.format,
        frameBytes: s.frameBytes,
        capacityBytes: s.capacityBytes,
        paused: s.paused,
        totalBytesWritten: s.totalBytesWritten,
        totalBytesConsumed: s.totalBytesConsumed,
        underrunCount: s.underrunCount,
      };
    },
    consumeFrames,
    getStats() {
      const pStats =
        typeof getPlayerStats === "function"
          ? getPlayerStats()
          : player && typeof player.getStats === "function"
            ? player.getStats()
            : null;
      const out = {
        streams: streams.size,
        retired,
        streamOpenCalls,
        streamOpenFailures,
        lastOpenError,
        writeNotifyCalls,
        writeNotifyEbadf,
      };
      if (pStats && typeof pStats === "object") {
        if (typeof pStats.queuedFrames === "number") out.queuedFrames = pStats.queuedFrames;
        if (typeof pStats.underruns === "number") out.underruns = pStats.underruns;
        if (typeof pStats.underrunFrames === "number") out.underrunFrames = pStats.underrunFrames;
        if (typeof pStats.pcmChunksReceived === "number") out.pcmChunksReceived = pStats.pcmChunksReceived;
        if (typeof pStats.pcmFramesReceived === "number") out.pcmFramesReceived = pStats.pcmFramesReceived;
        if (typeof pStats.framesRendered === "number") out.framesRendered = pStats.framesRendered;
        if (typeof pStats.workletNonSilentFrames === "number") out.workletNonSilentFrames = pStats.workletNonSilentFrames;
        if (typeof pStats.framesDropped === "number") out.framesDropped = pStats.framesDropped;
        if (typeof pStats.audioContextState === "string") out.audioContextState = pStats.audioContextState;
      }
      return out;
    },
    retire,
    close: retire,
  };
}
