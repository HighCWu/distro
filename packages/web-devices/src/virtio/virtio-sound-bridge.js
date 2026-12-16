// SPDX-License-Identifier: MIT

export const SOUND_FORMAT_U8 = 1;
export const SOUND_FORMAT_S16_LE = 2;

/**
 * Bridges `@wasys-dev/kernel` `soundDevice` / `SoundRingReader` PCM & stream
 * lifecycle events onto `createWebAudioPlayer()`.
 */
export function createVirtioSoundBridge(options = {}) {
  const { player, streamHandle = 1 } = options;

  if (!player || typeof player.enqueuePcm !== "function") {
    throw new TypeError("createVirtioSoundBridge requires a player with enqueuePcm()");
  }

  let scratch = new Float32Array(0);
  let destroyed = false;
  let chunks = 0;
  let frames = 0;
  let events = 0;

  function ensureScratch(samples) {
    if (scratch.length < samples) {
      let cap = 1024;
      while (cap < samples) cap <<= 1;
      scratch = new Float32Array(cap);
    }
    return scratch.subarray(0, samples);
  }

  function onPcm(format, pcm) {
    if (destroyed || !format || !pcm || pcm.byteLength === 0) {
      return 0;
    }
    const channels = Math.max(1, format.channels | 0);
    const sampleRate = format.rate > 0 ? format.rate : 48000;
    let sampleCount = 0;
    let f32;

    if (format.format === SOUND_FORMAT_S16_LE) {
      sampleCount = pcm.byteLength >>> 1;
      if (sampleCount === 0) return 0;
      f32 = ensureScratch(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        const off = i << 1;
        const lo = pcm[off];
        const hi = pcm[off + 1];
        const raw = lo | (hi << 8);
        const signed = raw >= 0x8000 ? raw - 0x10000 : raw;
        f32[i] = signed * (1 / 32768);
      }
    } else if (format.format === SOUND_FORMAT_U8) {
      sampleCount = pcm.byteLength;
      f32 = ensureScratch(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        f32[i] = (pcm[i] - 128) * (1 / 128);
      }
    } else {
      return 0;
    }

    const enqueued = player.enqueuePcm({
      handle: streamHandle,
      sampleRate,
      channels,
      samples: f32,
    });
    chunks += 1;
    frames += enqueued | 0;
    return enqueued | 0;
  }

  function onEvent(event) {
    if (destroyed) return;
    events += 1;
    if (event === "start") {
      player.setPaused?.(streamHandle, false);
      player.resume?.();
    } else if (event === "stop") {
      player.setPaused?.(streamHandle, true);
    } else if (event === "close") {
      player.closeStream?.(streamHandle);
    }
  }

  function drainRing(reader) {
    if (destroyed || !reader || typeof reader.drain !== "function") {
      return 0;
    }
    const count = reader.drain((rec) => {
      if (rec.event) {
        onEvent(rec.event);
      } else if (rec.data && rec.data.byteLength > 0) {
        onPcm(rec.format, rec.data);
      }
    });
    if (typeof reader.setQueuedFrames === "function") {
      const queued = player.getStats?.()?.queuedFrames ?? 0;
      reader.setQueuedFrames(queued);
    }
    return count;
  }

  function getStats() {
    return {
      chunks,
      frames,
      events,
      destroyed,
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      player.closeStream?.(streamHandle);
    } catch {
      // ignore player teardown errors
    }
    scratch = new Float32Array(0);
  }

  return {
    onPcm,
    onEvent,
    drainRing,
    getStats,
    destroy,
  };
}
