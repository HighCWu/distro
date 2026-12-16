// SPDX-License-Identifier: MIT
// Queued-frame delay tracking, underrun accounting, and clean stop-drain reset
// adapted from MIT-licensed pithings/unkernel (js/core/sound-ring.ts); see THIRD_PARTY_NOTICES.md.

// Keep only a bounded recent window when the context/worklet cannot consume PCM.
const MAX_PENDING_WORKLET_CHUNKS = 64;

const WORKLET_PROCESSOR_SOURCE = `
class FexPcmWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.queueChannels = [];
    this.queueSampleRates = [];
    this.queueHandles = [];
    this.queueHead = 0;
    this.maxQueuedChunks = 64; // Keep in sync with the host-side pending queue limit.
    // Fractional source-frame position for the current chunk. Remainders are
    // kept by stream handle so adjacent chunks resample continuously.
    this.readIndex = 0;
    this.streamPhase = new Map();
    this.paused = false;
    this.pausedHandles = new Set();
    this.pausedQueues = new Map();
    this.queuedFrames = 0;
    this.underruns = 0;
    this.underrunFrames = 0;
    this.hasReceivedPcm = false;
    this.inUnderrun = false;
    this.processCalls = 0;
    this.renderedFrames = 0;
    this.nonSilentFrames = 0;
    this.droppedFrames = 0;
    this.receivedChunks = 0;
    this.receivedFrames = 0;
    this.statsMsg = {
      type: "stats",
      queuedFrames: 0,
      queuedChunks: 0,
      underruns: 0,
      underrunFrames: 0,
      renderedFrames: 0,
      nonSilentFrames: 0,
      droppedFrames: 0,
      receivedChunks: 0,
      receivedFrames: 0,
    };
    const postStats = () => {
      this.statsMsg.queuedFrames = this.queuedFrames;
      this.statsMsg.queuedChunks = this.getQueuedChunkCount();
      this.statsMsg.underruns = this.underruns;
      this.statsMsg.underrunFrames = this.underrunFrames;
      this.statsMsg.renderedFrames = this.renderedFrames;
      this.statsMsg.nonSilentFrames = this.nonSilentFrames;
      this.statsMsg.droppedFrames = this.droppedFrames;
      this.statsMsg.receivedChunks = this.receivedChunks;
      this.statsMsg.receivedFrames = this.receivedFrames;
      this.port.postMessage?.(this.statsMsg);
    };
    this.postStats = postStats;
    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === "pcm" && msg.samples) {
        const ch = msg.channels > 0 ? (msg.channels | 0) : 2;
        const frames = ch === 2 ? (msg.samples.length >>> 1) : ch === 1 ? msg.samples.length : Math.floor(msg.samples.length / ch);
        if (frames <= 0) return;
        this.receivedChunks += 1;
        this.receivedFrames += frames;
        const handle = msg.handle ?? 0;
        while (this.getQueuedChunkCount() >= this.maxQueuedChunks) {
          if (!this.dropHeadChunk()) {
            // Paused stream data is committed and must stay in order. If it
            // consumes the bounded queue budget, reject new PCM rather than
            // evicting the frozen samples.
            this.droppedFrames += frames;
            this.hasReceivedPcm = true;
            this.inUnderrun = false;
            return;
          }
        }
        this.queuedFrames += frames;
        const sampleRate = msg.sampleRate > 0 ? msg.sampleRate : (globalThis.sampleRate || 48000);
        if (this.pausedHandles.has(handle)) {
          let held = this.pausedQueues.get(handle);
          if (!held) {
            held = { chunks: [], phase: this.streamPhase.get(handle) || 0 };
            this.pausedQueues.set(handle, held);
          }
          held.chunks.push({ samples: msg.samples, channels: ch, sampleRate });
        } else {
          const wasEmpty = this.queueHead >= this.queue.length;
          this.queue.push(msg.samples);
          this.queueChannels.push(ch);
          this.queueSampleRates.push(sampleRate);
          this.queueHandles.push(handle);
          if (wasEmpty) {
            this.readIndex = this.streamPhase.get(handle) || 0;
          }
        }
        this.hasReceivedPcm = true;
        this.inUnderrun = false;
      } else if (msg.type === "pause") {
        if (msg.handle === undefined) {
          this.paused = Boolean(msg.paused);
        } else if (msg.paused) {
          if (!this.pausedHandles.has(msg.handle)) {
            this.pausedHandles.add(msg.handle);
            this.holdHandleQueue(msg.handle);
          }
        } else {
          this.pausedHandles.delete(msg.handle);
          this.restoreHandleQueue(msg.handle);
        }
        this.inUnderrun = false;
        this.postStats();
      } else if (msg.type === "clear") {
        if (msg.handle === undefined) {
          this.droppedFrames += this.queuedFrames;
          this.queue.length = 0;
          this.queueChannels.length = 0;
          this.queueSampleRates.length = 0;
          this.queueHandles.length = 0;
          this.queueHead = 0;
          this.readIndex = 0;
          this.streamPhase.clear();
          this.queuedFrames = 0;
          this.pausedHandles.clear();
          this.pausedQueues.clear();
          this.hasReceivedPcm = false;
        } else {
          const targetHandle = msg.handle;
          this.pausedHandles.delete(targetHandle);
          this.dropHandleQueue(targetHandle);
        }
        this.inUnderrun = false;
        this.postStats();
      } else if (msg.type === "stats") {
        this.postStats();
      }
    };
  }
  compactQueue() {
    if (this.queueHead < 32 || this.queueHead * 2 < this.queue.length) return;
    const rem = this.queue.length - this.queueHead;
    this.queue.copyWithin(0, this.queueHead);
    this.queueChannels.copyWithin(0, this.queueHead);
    this.queueSampleRates.copyWithin(0, this.queueHead);
    this.queueHandles.copyWithin(0, this.queueHead);
    this.queue.length = rem;
    this.queueChannels.length = rem;
    this.queueSampleRates.length = rem;
    this.queueHandles.length = rem;
    this.queueHead = 0;
  }
  getQueuedChunkCount() {
    let count = this.queue.length - this.queueHead;
    for (const paused of this.pausedQueues.values()) count += paused.chunks.length;
    return count;
  }
  holdHandleQueue(handle) {
    const currentHandle = this.queueHead < this.queue.length ? this.queueHandles[this.queueHead] : undefined;
    const currentReadIndex = this.readIndex;
    let phase = this.streamPhase.get(handle) || 0;
    const held = this.pausedQueues.get(handle) || { chunks: [], phase };
    let writeIdx = 0;
    for (let i = this.queueHead; i < this.queue.length; i += 1) {
      if (this.queueHandles[i] === handle) {
        if (i === this.queueHead) {
          phase = currentReadIndex;
          held.phase = phase;
        }
        held.chunks.push({
          samples: this.queue[i],
          channels: this.queueChannels[i],
          sampleRate: this.queueSampleRates[i],
        });
      } else {
        this.queue[writeIdx] = this.queue[i];
        this.queueChannels[writeIdx] = this.queueChannels[i];
        this.queueSampleRates[writeIdx] = this.queueSampleRates[i];
        this.queueHandles[writeIdx] = this.queueHandles[i];
        writeIdx += 1;
      }
    }
    this.queue.length = writeIdx;
    this.queueChannels.length = writeIdx;
    this.queueSampleRates.length = writeIdx;
    this.queueHandles.length = writeIdx;
    this.queueHead = 0;
    if (held.chunks.length > 0) {
      held.phase = phase;
      this.pausedQueues.set(handle, held);
      this.streamPhase.set(handle, phase);
    }
    if (writeIdx === 0) {
      this.readIndex = 0;
    } else if (currentHandle === handle) {
      this.readIndex = this.streamPhase.get(this.queueHandles[0]) || 0;
    } else {
      this.readIndex = currentReadIndex;
    }
  }
  restoreHandleQueue(handle) {
    const held = this.pausedQueues.get(handle);
    if (!held || held.chunks.length === 0) return;
    const wasEmpty = this.queueHead >= this.queue.length;
    for (const chunk of held.chunks) {
      this.queue.push(chunk.samples);
      this.queueChannels.push(chunk.channels);
      this.queueSampleRates.push(chunk.sampleRate);
      this.queueHandles.push(handle);
    }
    this.pausedQueues.delete(handle);
    this.streamPhase.set(handle, held.phase);
    if (wasEmpty) this.readIndex = held.phase;
    this.hasReceivedPcm = true;
  }
  dropHeadChunk() {
    if (this.queueHead >= this.queue.length) return false;
    const chunk = this.queue[this.queueHead];
    const channels = this.queueChannels[this.queueHead] || 2;
    const frames = Math.floor(chunk.length / channels);
    const handle = this.queueHandles[this.queueHead];
    const consumed = Math.floor(this.readIndex);
    const remaining = Math.max(0, frames - Math.min(frames, consumed));
    this.queuedFrames = Math.max(0, this.queuedFrames - remaining);
    this.droppedFrames += remaining;
    this.streamPhase.delete(handle);
    this.queue[this.queueHead] = null;
    this.queueHead += 1;
    if (this.queueHead >= this.queue.length) {
      this.queue.length = 0;
      this.queueChannels.length = 0;
      this.queueSampleRates.length = 0;
      this.queueHandles.length = 0;
      this.queueHead = 0;
      this.readIndex = 0;
      if (this.pausedQueues.size === 0) this.hasReceivedPcm = false;
    } else {
      this.readIndex = this.streamPhase.get(this.queueHandles[this.queueHead]) || 0;
      this.compactQueue();
    }
    return true;
  }
  dropHandleQueue(handle) {
    const currentHandle = this.queueHead < this.queue.length ? this.queueHandles[this.queueHead] : undefined;
    const currentReadIndex = this.readIndex;
    this.streamPhase.delete(handle);
    let writeIdx = 0;
    let remainingFrames = 0;
    let droppedFrames = 0;
    for (let i = this.queueHead; i < this.queue.length; i += 1) {
      const chunk = this.queue[i];
      const channels = this.queueChannels[i] || 2;
      const frames = Math.floor(chunk.length / channels);
      const consumed = i === this.queueHead ? Math.floor(this.readIndex) : 0;
      const remaining = Math.max(0, frames - Math.min(frames, consumed));
      if (this.queueHandles[i] === handle) {
        droppedFrames += remaining;
        continue;
      }
      this.queue[writeIdx] = chunk;
      this.queueChannels[writeIdx] = channels;
      this.queueSampleRates[writeIdx] = this.queueSampleRates[i];
      this.queueHandles[writeIdx] = this.queueHandles[i];
      remainingFrames += remaining;
      writeIdx += 1;
    }
    for (const [pausedHandle, paused] of this.pausedQueues) {
      let pausedRemaining = 0;
      for (let i = 0; i < paused.chunks.length; i += 1) {
        const chunk = paused.chunks[i];
        const channels = chunk.channels || 2;
        const frames = Math.floor(chunk.samples.length / channels);
        const consumed = i === 0 ? Math.floor(paused.phase) : 0;
        const remaining = Math.max(0, frames - Math.min(frames, consumed));
        if (pausedHandle === handle) droppedFrames += remaining;
        else pausedRemaining += remaining;
      }
      if (pausedHandle === handle) this.pausedQueues.delete(pausedHandle);
      else remainingFrames += pausedRemaining;
    }
    this.queue.length = writeIdx;
    this.queueChannels.length = writeIdx;
    this.queueSampleRates.length = writeIdx;
    this.queueHandles.length = writeIdx;
    this.queueHead = 0;
    this.queuedFrames = remainingFrames;
    this.droppedFrames += droppedFrames;
    if (writeIdx === 0) {
      this.readIndex = 0;
      this.hasReceivedPcm = this.pausedQueues.size > 0;
    } else if (currentHandle === handle) {
      this.readIndex = this.streamPhase.get(this.queueHandles[0]) || 0;
    } else {
      this.readIndex = currentReadIndex;
    }
  }
  advanceChunk(handle, phase) {
    this.streamPhase.set(handle, phase);
    this.queue[this.queueHead] = null;
    this.queueHead += 1;
    if (this.queueHead >= this.queue.length) {
      this.queue.length = 0;
      this.queueChannels.length = 0;
      this.queueSampleRates.length = 0;
      this.queueHandles.length = 0;
      this.queueHead = 0;
      this.readIndex = 0;
      return;
    }
    const nextHandle = this.queueHandles[this.queueHead];
    if (nextHandle === handle) {
      this.readIndex = phase;
      this.streamPhase.delete(handle);
    } else {
      this.readIndex = this.streamPhase.get(nextHandle) || 0;
    }
    this.compactQueue();
  }
  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const chCount = out.length;
    const frameCount = out[0].length;
    const outputRate = globalThis.sampleRate || 48000;
    if (
      this.paused
    ) {
      for (let c = 0; c < chCount; c += 1) out[c].fill(0);
      return true;
    }
    const out0 = out[0];
    const out1 = chCount >= 2 ? out[1] : null;
    for (let f = 0; f < frameCount; f += 1) {
      if (this.queueHead >= this.queue.length) {
        // An empty queue stays empty for the rest of this quantum. Fill the
        // silence in bulk and account for the same underrun transition/frame
        // count as the per-frame path.
        if (out0) out0.fill(0, f);
        if (out1) out1.fill(0, f);
        const missingFrames = frameCount - f;
        if (this.hasReceivedPcm && this.pausedQueues.size === 0) {
          if (!this.inUnderrun) {
            this.inUnderrun = true;
            this.underruns += 1;
          }
          this.underrunFrames += missingFrames;
        }
        break;
      }
      let sampleL = 0;
      let sampleR = 0;
      let hasPcm = false;
      while (this.queueHead < this.queue.length) {
        const cur = this.queue[this.queueHead];
        const srcCh = this.queueChannels[this.queueHead] || 2;
        const srcFrames = Math.floor(cur.length / srcCh);
        const handle = this.queueHandles[this.queueHead];
        if (this.readIndex >= srcFrames) {
          this.queuedFrames = Math.max(0, this.queuedFrames - srcFrames);
          const phase = this.readIndex - srcFrames;
          this.advanceChunk(handle, phase);
          if (this.queueHead === 0 && this.queue.length === 0) break;
          continue;
        }

        const frame0 = Math.floor(this.readIndex);
        const fraction = this.readIndex - frame0;
        const frame1 = Math.min(frame0 + 1, srcFrames - 1);
        const sample0 = frame0 * srcCh;
        let sample1 = frame1 * srcCh;
        let nextSamples = cur;
        if (frame0 + 1 >= srcFrames && this.queueHead + 1 < this.queue.length &&
            this.queueHandles[this.queueHead + 1] === handle &&
            this.queueChannels[this.queueHead + 1] === srcCh) {
          nextSamples = this.queue[this.queueHead + 1];
          sample1 = 0;
        }
        const left0 = cur[sample0] || 0;
        const right0 = srcCh === 1 ? left0 : (cur[sample0 + 1] || 0);
        const left1 = nextSamples[sample1] || 0;
        const right1 = srcCh === 1 ? left1 : (nextSamples[sample1 + 1] || 0);
        sampleL = left0 + (left1 - left0) * fraction;
        sampleR = right0 + (right1 - right0) * fraction;
        const oldWholeFrame = Math.floor(this.readIndex);
        this.readIndex += (this.queueSampleRates[this.queueHead] || outputRate) / outputRate;
        const newWholeFrame = Math.min(srcFrames, Math.floor(this.readIndex));
        if (newWholeFrame > oldWholeFrame) {
          this.queuedFrames = Math.max(0, this.queuedFrames - (newWholeFrame - oldWholeFrame));
        }
        this.inUnderrun = false;
        hasPcm = true;
        if (this.readIndex >= srcFrames) {
          this.advanceChunk(handle, this.readIndex - srcFrames);
        }
        break;
      }
      if (hasPcm) {
        this.renderedFrames += 1;
        if ((Number.isFinite(sampleL) && sampleL !== 0) || (Number.isFinite(sampleR) && sampleR !== 0)) {
          this.nonSilentFrames += 1;
        }
      } else if (this.hasReceivedPcm && this.pausedQueues.size === 0) {
        if (!this.inUnderrun) {
          this.inUnderrun = true;
          this.underruns += 1;
        }
        this.underrunFrames += 1;
      }
      if (out0) out0[f] = sampleL;
      if (out1) out1[f] = sampleR;
    }
    this.processCalls += 1;
    if ((this.processCalls & 15) === 0) {
      this.postStats();
    }
    return true;
  }
}
registerProcessor("fex-pcm-worklet", FexPcmWorkletProcessor);
`;

function computeRms(samples, full = false) {
  if (!samples || samples.length === 0) {
    return 0;
  }
  const step = full ? 1 : Math.max(1, samples.length >> 6);
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < samples.length; i += step) {
    const v = samples[i];
    if (Number.isFinite(v)) {
      sumSq += v * v;
    }
    count += 1;
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  return Number.isFinite(rms) ? rms : 0;
}

export function createWebAudioPlayer(options = {}) {
  const { audioContextCtor, onStateChange, enableRmsTelemetry = false } = options;
  const Ctor =
    audioContextCtor ||
    (typeof globalThis !== "undefined"
      ? globalThis.AudioContext || globalThis.webkitAudioContext
      : undefined);

  let ctx = null;
  let workletNode = null;
  let workletReady = false;
  let workletBlobUrl = null;
  let backend = "headless";
  let nextStartTime = 0;
  const pendingWorkletChunks = [];

  if (typeof Ctor === "function") {
    try {
      ctx = new Ctor();
      if (
        ctx &&
        ctx.audioWorklet &&
        typeof ctx.audioWorklet.addModule === "function" &&
        typeof Blob !== "undefined" &&
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function" &&
        typeof AudioWorkletNode !== "undefined"
      ) {
        backend = "audioworklet";
        const blob = new Blob([WORKLET_PROCESSOR_SOURCE], { type: "application/javascript" });
        workletBlobUrl = URL.createObjectURL(blob);
        Promise.resolve(ctx.audioWorklet.addModule(workletBlobUrl))
          .then(() => {
            if (closed || !ctx || ctx.state === "closed") {
              pendingWorkletChunks.length = 0;
              pendingWorkletFrames = 0;
              return;
            }
            workletNode = new AudioWorkletNode(ctx, "fex-pcm-worklet", {
              numberOfInputs: 0,
              numberOfOutputs: 1,
              outputChannelCount: [2],
            });
            if (ctx.destination) {
              workletNode.connect(ctx.destination);
            }
            if (workletNode.port) {
              workletNode.port.onmessage = (ev) => {
                const msg = ev?.data;
                if (!msg || msg.type !== "stats") return;
                if (typeof msg.queuedFrames === "number") workletReportedQueuedFrames = Math.max(0, Math.floor(msg.queuedFrames));
                if (typeof msg.queuedChunks === "number") workletReportedQueuedChunks = Math.max(0, Math.floor(msg.queuedChunks));
                if (typeof msg.receivedFrames === "number") workletReceivedFrames = Math.max(workletReceivedFrames, Math.floor(msg.receivedFrames));
                if (typeof msg.receivedChunks === "number") workletReceivedChunks = Math.max(workletReceivedChunks, Math.floor(msg.receivedChunks));
                if (typeof msg.underruns === "number") workletUnderruns = Math.max(0, Math.floor(msg.underruns));
                if (typeof msg.underrunFrames === "number") workletUnderrunFrames = Math.max(0, Math.floor(msg.underrunFrames));
                if (typeof msg.renderedFrames === "number") workletRenderedFrames = Math.max(0, Math.floor(msg.renderedFrames));
                if (typeof msg.nonSilentFrames === "number") workletNonSilentFrames = Math.max(0, Math.floor(msg.nonSilentFrames));
                if (typeof msg.droppedFrames === "number") workletDroppedFrames = Math.max(0, Math.floor(msg.droppedFrames));
                if (isAudioContextRunning()) flushPendingChunks();
              };
            }
            workletReady = true;
            flushPendingChunks();
          })
          .catch(() => {
            if (!closed) {
              backend = ctx && typeof ctx.createBuffer === "function" ? "buffersource" : "headless";
              if (backend === "headless") dropPendingChunks();
              else flushPendingChunks();
            }
          })
          .finally(() => {
            if (workletBlobUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
              URL.revokeObjectURL(workletBlobUrl);
              workletBlobUrl = null;
            }
          });
      } else if (ctx && typeof ctx.createBuffer === "function") {
        backend = "buffersource";
      } else {
        ctx = null;
        backend = "headless";
      }
    } catch {
      ctx = null;
      backend = "headless";
    }
  }

  const streams = new Map();
  let lastStreamHandle = -1;
  let lastStream = null;
  const workletPcmMsg = { type: "pcm", handle: 0, sampleRate: 0, channels: 0, samples: null };
  let chunksReceived = 0;
  let framesEnqueued = 0;
  let framesPlayed = 0;
  let pendingWorkletFrames = 0;
  let workletReportedQueuedFrames = 0;
  let workletSubmittedFrames = 0;
  let workletReceivedFrames = 0;
  let workletReportedQueuedChunks = 0;
  let workletSubmittedChunks = 0;
  let workletReceivedChunks = 0;
  let workletUnderruns = 0;
  let workletUnderrunFrames = 0;
  let workletRenderedFrames = 0;
  let workletNonSilentFrames = 0;
  let workletDroppedFrames = 0;
  let framesDropped = 0;
  let framesRendered = 0;
  const bufferSources = new Map();
  const pausedBufferSources = new Map();
  let pausedBufferFrames = 0;
  let lastSampleRate = 48000;
  let peakRms = 0;
  let lastRms = 0;
  let closed = false;
  let resumePromise = null;
  let backgroundResumeAttempted = false;
  let lastContextState = ctx ? ctx.state : undefined;
  let contextStateHandler = null;

  function emitState(ev) {
    if (typeof onStateChange === "function") {
      try {
        onStateChange(ev);
      } catch {
        // Telemetry/listener failures must not interrupt PCM delivery or teardown.
      }
    }
  }

  function isAudioContextRunning(targetCtx = ctx) {
    return Boolean(targetCtx) && (targetCtx.state === undefined || targetCtx.state === "running");
  }

  function getWorkletQueuedFrames() {
    return workletReportedQueuedFrames + Math.max(0, workletSubmittedFrames - workletReceivedFrames);
  }

  function getWorkletQueuedChunks() {
    return workletReportedQueuedChunks + Math.max(0, workletSubmittedChunks - workletReceivedChunks);
  }

  function resetWorkletQueueEstimate() {
    workletReportedQueuedFrames = 0;
    workletReportedQueuedChunks = 0;
    workletReceivedFrames = workletSubmittedFrames;
    workletReceivedChunks = workletSubmittedChunks;
  }

  if (ctx && typeof ctx.addEventListener === "function") {
    contextStateHandler = () => {
      const wasNotRunning = lastContextState !== "running";
      lastContextState = ctx ? ctx.state : "closed";
      if (isAudioContextRunning()) {
        backgroundResumeAttempted = false;
        flushPendingChunks(wasNotRunning);
      } else if (ctx && ctx.state === "suspended") {
        backgroundResumeAttempted = false;
      }
      emitState({ type: "contextstate", state: ctx ? ctx.state : "closed", backend });
    };
    ctx.addEventListener("statechange", contextStateHandler);
  }

  function resume() {
    if (closed || !ctx || typeof ctx.resume !== "function") return Promise.resolve(false);
    if (isAudioContextRunning()) {
      flushPendingChunks();
      return Promise.resolve(true);
    }

    backgroundResumeAttempted = true;
    const targetCtx = ctx;
    let pending;
    try {
      // Call resume before returning so callers can invoke this synchronously
      // from a browser user-activation handler. This explicit entrypoint also
      // retries even if a background resume request is still pending.
      pending = Promise.resolve(targetCtx.resume())
        .then(() => {
          const running = targetCtx === ctx && isAudioContextRunning(targetCtx);
          if (running) {
            lastContextState = targetCtx.state;
            backgroundResumeAttempted = false;
            flushPendingChunks(true);
          }
          return running;
        })
        .catch(() => false)
        .finally(() => {
          if (resumePromise === pending) resumePromise = null;
        });
    } catch {
      return Promise.resolve(false);
    }
    resumePromise = pending;
    return resumePromise;
  }

  function resumeInBackground() {
    if (!ctx || ctx.state !== "suspended" || resumePromise || backgroundResumeAttempted) return;
    void resume();
  }

  function ensureStream(handle, sampleRate, channels) {
    if (handle === lastStreamHandle && lastStream !== null) {
      lastStream.sampleRate = sampleRate;
      lastStream.channels = channels;
      return lastStream;
    }
    let s = streams.get(handle);
    if (!s) {
      s = {
        handle,
        sampleRate,
        channels,
        paused: false,
        framesEnqueued: 0,
        framesPlayed: 0,
      };
      streams.set(handle, s);
      emitState({ type: "open", handle, sampleRate, channels, backend });
    } else {
      s.sampleRate = sampleRate;
      s.channels = channels;
    }
    lastStreamHandle = handle;
    lastStream = s;
    return s;
  }

  function removeBufferSource(record) {
    if (record.removed) return;
    record.removed = true;
    const sources = bufferSources.get(record.handle);
    if (sources) {
      sources.delete(record);
      if (sources.size === 0) bufferSources.delete(record.handle);
    }
    try {
      record.source.onended = null;
      record.source.disconnect();
    } catch {
      // Source may already have been disconnected by the browser.
    }
  }

  function stopBufferSources(handle) {
    const sources = bufferSources.get(handle);
    if (!sources) return;
    for (const record of Array.from(sources)) {
      record.cancelled = true;
      const now = ctx && typeof ctx.currentTime === "number" ? ctx.currentTime : record.startAt;
      framesDropped += Math.ceil(Math.max(0, Math.min(record.frames, (record.endAt - now) * record.sampleRate)));
      try {
        record.source.stop();
      } catch {
        // An ended or not-yet-started source may reject stop().
      }
      removeBufferSource(record);
    }
    rebaseBufferSourceClock();
  }

  function pauseBufferSources(handle) {
    const sources = bufferSources.get(handle);
    if (!sources) return;
    const now = ctx && typeof ctx.currentTime === "number" ? ctx.currentTime : 0;
    let continuations = pausedBufferSources.get(handle);
    if (!continuations) {
      continuations = [];
      pausedBufferSources.set(handle, continuations);
    }
    for (const record of Array.from(sources)) {
      const elapsed = Math.max(0, now - record.startAt);
      // Round forward so a frame that may already have reached the output is
      // never replayed after resuming the stream.
      const playedFrames = Math.min(record.frames, Math.ceil(elapsed * record.sampleRate));
      if (playedFrames > 0) {
        const outputRate = ctx && Number.isFinite(ctx.sampleRate) ? ctx.sampleRate : record.sampleRate;
        framesRendered += Math.round(playedFrames * outputRate / record.sampleRate);
      }
      const remainingFrames = record.frames - playedFrames;
      if (remainingFrames > 0) {
        continuations.push({
          buffer: record.buffer,
          offsetFrames: record.offsetFrames + playedFrames,
          frames: remainingFrames,
          sampleRate: record.sampleRate,
          channels: record.channels,
        });
        pausedBufferFrames += remainingFrames;
      }
      record.cancelled = true;
      try {
        record.source.stop();
      } catch {
        // An ended or not-yet-started source may reject stop().
      }
      removeBufferSource(record);
    }
    if (continuations.length === 0) pausedBufferSources.delete(handle);
    rebaseBufferSourceClock();
  }

  function resumeBufferSources(handle) {
    if (!isAudioContextRunning()) return;
    const continuations = pausedBufferSources.get(handle);
    if (!continuations) return;
    pausedBufferSources.delete(handle);
    for (const continuation of continuations) {
      pausedBufferFrames = Math.max(0, pausedBufferFrames - continuation.frames);
      try {
        if (!scheduleBufferSourceFromBuffer(
          handle,
          continuation.buffer,
          continuation.sampleRate,
          continuation.channels,
          continuation.offsetFrames,
          continuation.frames,
        )) {
          framesDropped += continuation.frames;
        }
      } catch {
        framesDropped += continuation.frames;
      }
    }
  }

  function dropPausedBufferSources(handle) {
    const continuations = pausedBufferSources.get(handle);
    if (!continuations) return;
    for (const continuation of continuations) {
      pausedBufferFrames = Math.max(0, pausedBufferFrames - continuation.frames);
      framesDropped += continuation.frames;
    }
    pausedBufferSources.delete(handle);
  }

  function rebaseBufferSourceClock() {
    const now = ctx && typeof ctx.currentTime === "number" ? ctx.currentTime : 0;
    let tailTime = now;
    for (const sources of bufferSources.values()) {
      for (const record of sources) tailTime = Math.max(tailTime, record.endAt);
    }
    nextStartTime = tailTime;
  }

  function getBufferSourceChunkCount() {
    let count = 0;
    for (const sources of bufferSources.values()) count += sources.size;
    for (const continuations of pausedBufferSources.values()) count += continuations.length;
    return count;
  }

  function scheduleBufferSourceFromBuffer(handle, buf, sampleRate, channels, offsetFrames, frames) {
    if (!ctx || typeof ctx.createBufferSource !== "function") return false;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    if (ctx.destination) {
      src.connect(ctx.destination);
    }
    const now = typeof ctx.currentTime === "number" ? ctx.currentTime : 0;
    const startAt = Math.max(now, nextStartTime);
    const record = {
      handle,
      source: src,
      buffer: buf,
      offsetFrames,
      frames,
      sampleRate,
      channels,
      startAt,
      endAt: startAt + frames / sampleRate,
      cancelled: false,
      removed: false,
    };
    let sources = bufferSources.get(handle);
    if (!sources) {
      sources = new Set();
      bufferSources.set(handle, sources);
    }
    sources.add(record);
    src.onended = () => {
      const completed = !record.cancelled && !closed;
      if (completed) {
        const outputRate = ctx && Number.isFinite(ctx.sampleRate) ? ctx.sampleRate : sampleRate;
        framesRendered += Math.round(frames * outputRate / sampleRate);
      }
      removeBufferSource(record);
      if (completed) flushPendingChunks();
    };
    try {
      src.start(startAt, offsetFrames / sampleRate, frames / sampleRate);
    } catch (err) {
      record.cancelled = true;
      removeBufferSource(record);
      throw err;
    }
    nextStartTime = record.endAt;
    return true;
  }

  function scheduleBufferSource(handle, samples, sampleRate, channels, frames) {
    if (!ctx || typeof ctx.createBuffer !== "function") {
      return false;
    }
    const buf = ctx.createBuffer(channels, frames, sampleRate);
    if (channels === 1) {
      const ch0 = buf.getChannelData(0);
      if (samples.length === frames) {
        ch0.set(samples);
      } else {
        for (let f = 0; f < frames; f += 1) {
          ch0[f] = samples[f];
        }
      }
    } else if (channels === 2) {
      const ch0 = buf.getChannelData(0);
      const ch1 = buf.getChannelData(1);
      for (let f = 0, s = 0; f < frames; f += 1, s += 2) {
        ch0[f] = samples[s] || 0;
        ch1[f] = samples[s + 1] || 0;
      }
    } else {
      for (let ch = 0; ch < channels; ch += 1) {
        const channelData = buf.getChannelData(ch);
        for (let f = 0, s = ch; f < frames; f += 1, s += channels) {
          channelData[f] = samples[s] || 0;
        }
      }
    }
    return scheduleBufferSourceFromBuffer(handle, buf, sampleRate, channels, 0, frames);
  }

  function postWorkletPcm(handle, sampleRate, channels, f32) {
    if (!workletNode || !workletNode.port) return false;
    workletPcmMsg.handle = handle;
    workletPcmMsg.sampleRate = sampleRate;
    workletPcmMsg.channels = channels;
    workletPcmMsg.samples = f32;
    try {
      workletNode.port.postMessage(workletPcmMsg);
      workletSubmittedChunks += 1;
      workletSubmittedFrames += Math.floor(f32.length / channels);
      return true;
    } catch {
      // ignore closed/detached port
      return false;
    } finally {
      workletPcmMsg.samples = null;
    }
  }

  function queuePendingChunk(handle, sampleRate, channels, f32, frames, copySamples) {
    // Keep the newest PCM window during suspension or asynchronous worklet startup.
    while (pendingWorkletChunks.length >= MAX_PENDING_WORKLET_CHUNKS) {
      if (streams.get(handle)?.paused) {
        framesDropped += frames;
        return false;
      }
      const dropIndex = pendingWorkletChunks.findIndex((chunk) => !streams.get(chunk.handle)?.paused);
      if (dropIndex < 0) {
        framesDropped += frames;
        return false;
      }
      const [dropped] = pendingWorkletChunks.splice(dropIndex, 1);
      if (dropped) {
        pendingWorkletFrames = Math.max(0, pendingWorkletFrames - dropped.frames);
        framesDropped += dropped.frames;
      }
    }
    pendingWorkletChunks.push({
      handle,
      sampleRate,
      channels,
      samples: copySamples ? new Float32Array(f32) : f32,
      frames,
    });
    pendingWorkletFrames += frames;
    return true;
  }

  function dropPendingChunks(handle) {
    for (let i = pendingWorkletChunks.length - 1; i >= 0; i -= 1) {
      const chunk = pendingWorkletChunks[i];
      if (handle !== undefined && chunk.handle !== handle) continue;
      pendingWorkletFrames = Math.max(0, pendingWorkletFrames - chunk.frames);
      framesDropped += chunk.frames;
      pendingWorkletChunks.splice(i, 1);
    }
  }

  function flushPendingChunks(replaceQueued = false) {
    if (closed || !isAudioContextRunning()) return;
    if (backend === "audioworklet" && (!workletReady || !workletNode || !workletNode.port)) return;
    if (backend === "buffersource") {
      for (const handle of pausedBufferSources.keys()) {
        if (!streams.get(handle)?.paused) resumeBufferSources(handle);
      }
    }
    if (replaceQueued && backend === "audioworklet" && getWorkletQueuedChunks() > 0 && pendingWorkletChunks.length > 0) {
      const handlesToReplace = new Set();
      for (const chunk of pendingWorkletChunks) {
        const stream = streams.get(chunk.handle);
        if (stream && !stream.paused) handlesToReplace.add(chunk.handle);
      }
      for (const handle of handlesToReplace) {
        try {
          workletNode.port.postMessage({ type: "clear", handle });
        } catch {
          // PCM messages below still remain bounded if the worklet port has closed.
        }
      }
    }
    while (pendingWorkletChunks.length > 0) {
      if (backend === "audioworklet" && getWorkletQueuedChunks() >= MAX_PENDING_WORKLET_CHUNKS) break;
      if (backend === "buffersource" && getBufferSourceChunkCount() >= MAX_PENDING_WORKLET_CHUNKS) break;
      const pendingIndex = pendingWorkletChunks.findIndex((candidate) => !streams.get(candidate.handle)?.paused);
      if (pendingIndex < 0) break;
      const [chunk] = pendingWorkletChunks.splice(pendingIndex, 1);
      pendingWorkletFrames = Math.max(0, pendingWorkletFrames - chunk.frames);
      const stream = streams.get(chunk.handle);
      if (!stream) {
        framesDropped += chunk.frames;
        continue;
      }
      if (backend === "audioworklet") {
        if (!postWorkletPcm(chunk.handle, chunk.sampleRate, chunk.channels, chunk.samples)) {
          framesDropped += chunk.frames;
          continue;
        }
      } else if (backend === "buffersource") {
        if (!scheduleBufferSource(chunk.handle, chunk.samples, chunk.sampleRate, chunk.channels, chunk.frames)) {
          framesDropped += chunk.frames;
          continue;
        }
      } else {
        framesDropped += chunk.frames;
        continue;
      }
      framesPlayed += chunk.frames;
      stream.framesPlayed += chunk.frames;
    }
  }

  function enqueuePcm({ handle = 1, sampleRate = 48000, channels = 2, samples } = {}) {
    if (
      closed ||
      !samples ||
      samples.length === 0 ||
      !Number.isInteger(channels) ||
      channels <= 0 ||
      !Number.isFinite(sampleRate) ||
      sampleRate <= 0
    ) {
      return 0;
    }
    const isInputF32 = samples instanceof Float32Array;
    const f32 = isInputF32 ? samples : new Float32Array(samples);
    const frames =
      channels === 2 ? (f32.length >>> 1) : channels === 1 ? f32.length : Math.floor(f32.length / channels);
    if (frames <= 0) {
      return 0;
    }

    const stream = ensureStream(handle, sampleRate, channels);
    const fullRms = Boolean(
      enableRmsTelemetry || (typeof globalThis !== "undefined" && globalThis.__fexAudioRmsTelemetry),
    );
    lastRms = computeRms(f32, fullRms);
    if (lastRms > peakRms) {
      peakRms = lastRms;
    }
    chunksReceived += 1;
    framesEnqueued += frames;
    stream.framesEnqueued += frames;
    lastSampleRate = sampleRate;

    if (stream.paused) {
      if (backend === "audioworklet" || backend === "buffersource") {
        queuePendingChunk(handle, sampleRate, channels, f32, frames, isInputF32);
      } else {
        framesDropped += frames;
      }
    } else {
      if (ctx && ctx.state === "suspended") resumeInBackground();
      if (backend === "audioworklet") {
        if (ctx && ctx.state !== "closed" && isAudioContextRunning() && workletReady && workletNode && workletNode.port &&
            getWorkletQueuedChunks() < MAX_PENDING_WORKLET_CHUNKS) {
          if (!postWorkletPcm(handle, sampleRate, channels, f32)) {
            framesDropped += frames;
            return frames;
          }
          framesPlayed += frames;
          stream.framesPlayed += frames;
        } else {
          if (ctx && ctx.state === "closed") framesDropped += frames;
          else queuePendingChunk(handle, sampleRate, channels, f32, frames, isInputF32);
        }
      } else if (backend === "buffersource" && ctx && ctx.state !== "closed") {
        if (isAudioContextRunning()) {
          if (getBufferSourceChunkCount() >= MAX_PENDING_WORKLET_CHUNKS) {
            framesDropped += frames;
          } else if (scheduleBufferSource(handle, f32, sampleRate, channels, frames)) {
            framesPlayed += frames;
            stream.framesPlayed += frames;
          } else {
            framesDropped += frames;
          }
        } else {
          queuePendingChunk(handle, sampleRate, channels, f32, frames, isInputF32);
        }
      } else if (backend === "buffersource") {
        framesDropped += frames;
      } else {
        framesPlayed += frames;
        stream.framesPlayed += frames;
      }
    }

    return frames;
  }

  function setPaused(handle, paused) {
    if (closed) return false;
    const stream = handle === lastStreamHandle && lastStream !== null ? lastStream : streams.get(handle);
    if (!stream) {
      return false;
    }
    const shouldPause = Boolean(paused);
    if (stream.paused === shouldPause) return true;
    stream.paused = shouldPause;
    if (stream.paused) {
      pauseBufferSources(handle);
    }
    if (workletReady && workletNode && workletNode.port) {
      try {
        workletNode.port.postMessage({ type: "pause", handle, paused: stream.paused });
      } catch {
        // ignore closed/detached port
      }
    }
    if (!stream.paused) {
      if (backend === "buffersource") resumeBufferSources(handle);
      flushPendingChunks();
    }
    emitState({ type: "pause", handle, paused: stream.paused, backend });
    return true;
  }

  function closeStreamInternal(handle, skipWorkletClear) {
    const existed = streams.delete(handle);
    if (existed) {
      stopBufferSources(handle);
      dropPendingChunks(handle);
      dropPausedBufferSources(handle);
      if (streams.size === 0) {
        nextStartTime = 0;
        pendingWorkletFrames = 0;
        resetWorkletQueueEstimate();
      }
      if (handle === lastStreamHandle) {
        lastStreamHandle = -1;
        lastStream = null;
      }
      if (!skipWorkletClear && workletReady && workletNode && workletNode.port) {
        try {
          workletNode.port.postMessage({ type: "clear", handle });
        } catch {
          // ignore
        }
      }
      emitState({ type: "close", handle, backend });
    }
    return existed;
  }

  function closeStream(handle) {
    return closeStreamInternal(handle, false);
  }

  function getQueuedFrames() {
    if (closed) return 0;
    if (backend === "audioworklet") {
      return getWorkletQueuedFrames() + pendingWorkletFrames;
    }
    if (backend === "buffersource" && ctx && typeof ctx.currentTime === "number") {
      const remSec = Math.max(0, nextStartTime - ctx.currentTime);
      return pendingWorkletFrames + pausedBufferFrames + Math.round(remSec * lastSampleRate);
    }
    return 0;
  }

  function getStats() {
    return {
      streams: streams.size,
      chunksReceived,
      framesEnqueued,
      pcmChunksReceived: chunksReceived,
      pcmFramesReceived: framesEnqueued,
      // Legacy compatibility: framesPlayed means submitted to the backend,
      // not confirmed as rendered by the audio thread/device.
      framesPlayed,
      framesRendered: backend === "audioworklet" ? workletRenderedFrames : framesRendered,
      workletNonSilentFrames,
      framesDropped: framesDropped + workletDroppedFrames,
      audioContextState: ctx ? (ctx.state || "unknown") : "unavailable",
      queuedFrames: getQueuedFrames(),
      underruns: workletUnderruns,
      underrunFrames: workletUnderrunFrames,
      peakRms,
      lastRms,
      backend,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    dropPendingChunks();
    pendingWorkletChunks.length = 0;
    pendingWorkletFrames = 0;
    resetWorkletQueueEstimate();
    for (const handle of streams.keys()) {
      closeStreamInternal(handle, true);
    }
    lastStreamHandle = -1;
    lastStream = null;
    if (workletNode) {
      const port = workletNode.port;
      if (port) {
        try {
          port.postMessage?.({ type: "clear" });
        } catch {
          // ignore
        }
        port.onmessage = null;
        try {
          port.close?.();
        } catch {
          // ignore
        }
      }
      try {
        workletNode.disconnect();
      } catch {
        // ignore
      }
      workletNode = null;
      workletReady = false;
    }
    if (workletBlobUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(workletBlobUrl);
      workletBlobUrl = null;
    }
    for (const handle of Array.from(bufferSources.keys())) stopBufferSources(handle);
    nextStartTime = 0;
    if (ctx) {
      const targetCtx = ctx;
      if (contextStateHandler && typeof targetCtx.removeEventListener === "function") {
        targetCtx.removeEventListener("statechange", contextStateHandler);
      }
      contextStateHandler = null;
      ctx = null;
      if (targetCtx.state !== "closed" && typeof targetCtx.close === "function") {
        try {
          Promise.resolve(targetCtx.close()).catch(() => {});
        } catch {
          // ignore sync close errors
        }
      }
    }
  }

  return {
    enqueuePcm,
    resume,
    setPaused,
    closeStream,
    getStats,
    close,
  };
}
