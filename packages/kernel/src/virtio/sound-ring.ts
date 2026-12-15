// SPDX-License-Identifier: MIT
// Adapted from pithings/unkernel (js/core/sound-ring.ts), Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

export const SOUND_FORMAT_U8 = 1;
export const SOUND_FORMAT_S16_LE = 2;

export type SoundEvent = "open" | "prepare" | "start" | "stop" | "drain" | "close";

export interface SoundFormat {
  rate: number;
  channels: number;
  format: number;
  frameBytes: number;
}

export interface SoundRingRecord {
  seq: number;
  format: SoundFormat;
  data: Uint8Array;
  event?: SoundEvent;
}

export const SOUND_RING_HEAD = 0;
export const SOUND_RING_TAIL = 1;
export const SOUND_RING_QUEUED_FRAMES = 2;
export const SOUND_RING_DROPPED = 3;
export const SOUND_RING_READ_FRAMES = 4;

export const SOUND_RING_HEADER_BYTES = 64;
export const SOUND_RING_DEFAULT_BYTES = 1 << 18; // 256 KiB
export const SOUND_RING_EVENT_RESERVE = 256;

const EVENT_FLAG = 1 << 16;
const EVENTS: readonly SoundEvent[] = ["open", "prepare", "start", "stop", "drain", "close"];
const NO_FORMAT: SoundFormat = { rate: 0, channels: 0, format: 0, frameBytes: 0 };
const NO_DATA = new Uint8Array(0);

export function createSoundRing(capacityBytes: number = SOUND_RING_DEFAULT_BYTES): SharedArrayBuffer {
  if (!Number.isInteger(capacityBytes) || capacityBytes < 1024 || (capacityBytes & (capacityBytes - 1)) !== 0) {
    throw new RangeError(`sound ring capacity must be a power of two >= 1024, got ${capacityBytes}`);
  }
  return new SharedArrayBuffer(SOUND_RING_HEADER_BYTES + capacityBytes);
}

function ringViews(buffer: SharedArrayBuffer) {
  const capacity = buffer.byteLength - SOUND_RING_HEADER_BYTES;
  if (capacity < 1024 || (capacity & (capacity - 1)) !== 0) {
    throw new RangeError(`invalid sound ring byteLength ${buffer.byteLength}`);
  }
  return {
    ctrl: new Int32Array(buffer, 0, SOUND_RING_HEADER_BYTES >> 2),
    hdr: new Int32Array(buffer),
    data: new Uint8Array(buffer, SOUND_RING_HEADER_BYTES, capacity),
    capacity,
    mask: capacity - 1,
  };
}

function decodeFormat(rate: number, packed: number): SoundFormat {
  const channels = (packed >> 8) & 0xff;
  const format = packed & 0xff;
  const sampleBytes = format === SOUND_FORMAT_U8 ? 1 : 2;
  return { rate, channels, format, frameBytes: sampleBytes * channels };
}

function align16(n: number): number {
  return (n + 15) & ~15;
}

export class SoundRingWriter {
  readonly #ctrl: Int32Array;
  readonly #hdr: Int32Array;
  readonly #data: Uint8Array;
  readonly #capacity: number;
  readonly #mask: number;
  #seq = 0;

  constructor(buffer: SharedArrayBuffer) {
    const v = ringViews(buffer);
    this.#ctrl = v.ctrl;
    this.#hdr = v.hdr;
    this.#data = v.data;
    this.#capacity = v.capacity;
    this.#mask = v.mask;
  }

  writePcm(format: SoundFormat, pcm: Uint8Array): boolean {
    if (pcm.byteLength === 0) return true;
    const recBytes = align16(16 + pcm.byteLength);
    if (recBytes + SOUND_RING_EVENT_RESERVE > this.#capacity) {
      Atomics.add(this.#ctrl, SOUND_RING_DROPPED, 1);
      return false;
    }
    const head = Atomics.load(this.#ctrl, SOUND_RING_HEAD);
    const tail = Atomics.load(this.#ctrl, SOUND_RING_TAIL);
    const used = (tail - head) | 0;
    if (this.#capacity - used - SOUND_RING_EVENT_RESERVE < recBytes) {
      Atomics.add(this.#ctrl, SOUND_RING_DROPPED, 1);
      return false;
    }
    const off = tail & this.#mask;
    const wordIdx = (SOUND_RING_HEADER_BYTES + off) >> 2;
    this.#hdr[wordIdx] = ++this.#seq;
    this.#hdr[wordIdx + 1] = format.rate | 0;
    this.#hdr[wordIdx + 2] = ((format.channels & 0xff) << 8) | (format.format & 0xff);
    this.#hdr[wordIdx + 3] = pcm.byteLength;

    const payloadStart = (off + 16) & this.#mask;
    const first = Math.min(pcm.byteLength, this.#capacity - payloadStart);
    this.#data.set(pcm.subarray(0, first), payloadStart);
    if (first < pcm.byteLength) {
      this.#data.set(pcm.subarray(first), 0);
    }
    Atomics.store(this.#ctrl, SOUND_RING_TAIL, (tail + recBytes) | 0);
    return true;
  }

  writeEvent(event: SoundEvent): boolean {
    const idx = EVENTS.indexOf(event);
    if (idx < 0) return false;
    const head = Atomics.load(this.#ctrl, SOUND_RING_HEAD);
    const tail = Atomics.load(this.#ctrl, SOUND_RING_TAIL);
    const used = (tail - head) | 0;
    if (this.#capacity - used < 16) return false;
    const off = tail & this.#mask;
    const wordIdx = (SOUND_RING_HEADER_BYTES + off) >> 2;
    this.#hdr[wordIdx] = ++this.#seq;
    this.#hdr[wordIdx + 1] = 0;
    this.#hdr[wordIdx + 2] = EVENT_FLAG | idx;
    this.#hdr[wordIdx + 3] = 0;
    Atomics.store(this.#ctrl, SOUND_RING_TAIL, (tail + 16) | 0);
    return true;
  }

  addReadFrames(frames: number): void {
    Atomics.add(this.#ctrl, SOUND_RING_READ_FRAMES, frames | 0);
  }

  queuedFrames(): number {
    return Atomics.load(this.#ctrl, SOUND_RING_QUEUED_FRAMES);
  }

  dropped(): number {
    return Atomics.load(this.#ctrl, SOUND_RING_DROPPED);
  }

  readFrames(): number {
    return Atomics.load(this.#ctrl, SOUND_RING_READ_FRAMES);
  }
}

export class SoundRingReader {
  readonly #ctrl: Int32Array;
  readonly #hdr: Int32Array;
  readonly #data: Uint8Array;
  readonly #capacity: number;
  readonly #mask: number;

  constructor(buffer: SharedArrayBuffer) {
    const v = ringViews(buffer);
    this.#ctrl = v.ctrl;
    this.#hdr = v.hdr;
    this.#data = v.data;
    this.#capacity = v.capacity;
    this.#mask = v.mask;
  }

  read(): SoundRingRecord | undefined {
    const head = Atomics.load(this.#ctrl, SOUND_RING_HEAD);
    const tail = Atomics.load(this.#ctrl, SOUND_RING_TAIL);
    if (head === tail) return undefined;
    const off = head & this.#mask;
    const wordIdx = (SOUND_RING_HEADER_BYTES + off) >> 2;
    const seq = this.#hdr[wordIdx]!;
    const rate = this.#hdr[wordIdx + 1]!;
    const packed = this.#hdr[wordIdx + 2]!;
    const byteLen = this.#hdr[wordIdx + 3]!;
    if ((packed & EVENT_FLAG) !== 0 && byteLen === 0) {
      Atomics.store(this.#ctrl, SOUND_RING_HEAD, (head + 16) | 0);
      return { seq, format: NO_FORMAT, data: NO_DATA, event: EVENTS[packed & 0xff] };
    }
    const data = new Uint8Array(byteLen);
    const payloadStart = (off + 16) & this.#mask;
    const first = Math.min(byteLen, this.#capacity - payloadStart);
    data.set(this.#data.subarray(payloadStart, payloadStart + first), 0);
    if (first < byteLen) {
      data.set(this.#data.subarray(0, byteLen - first), first);
    }
    const recBytes = align16(16 + byteLen);
    Atomics.store(this.#ctrl, SOUND_RING_HEAD, (head + recBytes) | 0);
    return { seq, format: decodeFormat(rate, packed), data };
  }

  drain(fn: (rec: SoundRingRecord) => void): number {
    let count = 0;
    for (;;) {
      const rec = this.read();
      if (!rec) return count;
      fn(rec);
      count++;
    }
  }

  setQueuedFrames(frames: number): void {
    Atomics.store(this.#ctrl, SOUND_RING_QUEUED_FRAMES, frames | 0);
  }
}
