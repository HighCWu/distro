// SPDX-License-Identifier: MIT

export type WebAudioBackend = "audioworklet" | "buffersource" | "headless";

export interface WebAudioPcmChunk {
  handle?: number;
  sampleRate?: number;
  channels?: number;
  samples: Float32Array | ArrayLike<number>;
}

export interface WebAudioPlayerStats {
  streams: number;
  chunksReceived: number;
  framesEnqueued: number;
  pcmChunksReceived: number;
  pcmFramesReceived: number;
  /** Legacy counter for frames submitted to the backend, not confirmed playback. */
  framesPlayed: number;
  /** AudioContext output frames rendered from queued PCM by the selected backend. */
  framesRendered: number;
  /** Non-zero frames rendered by AudioWorklet, or zero for other backends. */
  workletNonSilentFrames: number;
  /** Input frames discarded by queue limits or explicit close/clear operations. */
  framesDropped: number;
  audioContextState: string;
  queuedFrames: number;
  underruns: number;
  underrunFrames: number;
  peakRms: number;
  lastRms: number;
  backend: WebAudioBackend;
}

export interface WebAudioPlayerStateEvent {
  type: "open" | "pause" | "close" | "contextstate";
  handle?: number;
  sampleRate?: number;
  channels?: number;
  paused?: boolean;
  state?: string;
  backend: WebAudioBackend;
}

export interface WebAudioPlayer {
  enqueuePcm(chunk: WebAudioPcmChunk): number;
  /** Call directly from a user-activation handler to start a suspended context. */
  resume(): Promise<boolean>;
  /** Freeze this stream's remaining queued frames; unpausing resumes from its saved sample position. */
  setPaused(handle: number, paused: boolean): boolean;
  /** Close a stream and discard its remaining queued audio. */
  closeStream(handle: number): boolean;
  getStats(): WebAudioPlayerStats;
  close(): void;
}

export function createWebAudioPlayer(options?: {
  audioContextCtor?: new () => unknown;
  onStateChange?: (event: WebAudioPlayerStateEvent) => void;
  enableRmsTelemetry?: boolean;
}): WebAudioPlayer;
