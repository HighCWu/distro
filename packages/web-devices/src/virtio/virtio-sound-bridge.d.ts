// SPDX-License-Identifier: MIT

export declare const SOUND_FORMAT_U8: number;
export declare const SOUND_FORMAT_S16_LE: number;

export interface VirtioSoundFormat {
  rate: number;
  channels: number;
  format: number;
  frameBytes?: number;
}

export type VirtioSoundEvent = "open" | "prepare" | "start" | "stop" | "drain" | "close";

export interface VirtioSoundPlayerLike {
  enqueuePcm(args: {
    handle?: number;
    sampleRate?: number;
    channels?: number;
    samples: Float32Array;
  }): number;
  resume?(): unknown;
  setPaused?(handle: number, paused: boolean): void;
  closeStream?(handle: number): void;
  getStats?(): { queuedFrames?: number };
}

export interface VirtioSoundRingRecord {
  seq: number;
  format: VirtioSoundFormat;
  data: Uint8Array;
  event?: VirtioSoundEvent;
}

export interface VirtioSoundRingReaderLike {
  drain(fn: (rec: VirtioSoundRingRecord) => void): number;
  setQueuedFrames?(frames: number): void;
}

export interface VirtioSoundBridgeOptions {
  player: VirtioSoundPlayerLike;
  streamHandle?: number;
}

export interface VirtioSoundBridgeStats {
  chunks: number;
  frames: number;
  events: number;
  destroyed: boolean;
}

export interface VirtioSoundBridge {
  onPcm(format: VirtioSoundFormat, pcm: Uint8Array): number;
  onEvent(event: VirtioSoundEvent): void;
  drainRing(reader: VirtioSoundRingReaderLike): number;
  getStats(): VirtioSoundBridgeStats;
  destroy(): void;
}

export declare function createVirtioSoundBridge(
  options: VirtioSoundBridgeOptions,
): VirtioSoundBridge;
