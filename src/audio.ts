const WORKLET_CODE = `
class Pcm16kCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(1600); // 100ms at 16kHz
    this._writeIndex = 0;
    this._resamplePos = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const channel = input[0];
    let sumSq = 0;
    for (let i = 0; i < channel.length; i++) {
      sumSq += channel[i] * channel[i];
    }
    const rms = Math.sqrt(sumSq / channel.length);

    if (sampleRate === 16000) {
      for (let i = 0; i < channel.length; i++) {
        const clamped = Math.max(-1, Math.min(1, channel[i]));
        this._buffer[this._writeIndex++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        if (this._writeIndex >= this._buffer.length) {
          const chunk = this._buffer.slice(0);
          this.port.postMessage({ pcm16: chunk.buffer, rms }, [chunk.buffer]);
          this._writeIndex = 0;
        }
      }
      return true;
    }

    // Fallback anti-aliased boxcar averaging filter if browser ignores sampleRate=16000
    const ratio = sampleRate / 16000;
    let pos = this._resamplePos;

    while (pos < channel.length) {
      const start = Math.floor(pos);
      const end = Math.min(channel.length, Math.ceil(pos + ratio));
      let acc = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        acc += channel[j];
        count++;
      }
      const sample = count > 0 ? acc / count : 0;
      const clamped = Math.max(-1, Math.min(1, sample));
      this._buffer[this._writeIndex++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

      if (this._writeIndex >= this._buffer.length) {
        const chunk = this._buffer.slice(0);
        this.port.postMessage({ pcm16: chunk.buffer, rms }, [chunk.buffer]);
        this._writeIndex = 0;
      }
      pos += ratio;
    }

    this._resamplePos = pos - channel.length;
    return true;
  }
}

registerProcessor('pcm-16k-capture', Pcm16kCaptureProcessor);
`;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Generates a 100ms (1600 samples) 16kHz PCM frame with tiny ±8 dither.
 * Keeps Gemini Live's streaming clock warm and prevents the 60s idle disconnect
 * without feeding room fan noise / clicks that trigger ASR hallucinations.
 */
let ditherSeed = 24681357;
export function makeComfortSilenceBase64(): string {
  const bytes = new Uint8Array(3200);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < 1600; i++) {
    ditherSeed = (ditherSeed * 16807) % 2147483647;
    const val = Math.round(((ditherSeed / 2147483647) * 2 - 1) * 8);
    view.setInt16(i * 2, val, true);
  }
  return bytesToBase64(bytes);
}

/**
 * Checks whether a 16-bit little-endian PCM chunk contains audible speech
 * rather than Gemini Live Translate's continuous 250ms silent padding frames.
 */
export function isVoicedPcm16Base64(base64: string, maxAbsThreshold = 14): boolean {
  const bytes = base64ToBytes(base64);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount === 0) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);

  for (let i = 0; i < sampleCount; i += 2) {
    if (Math.abs(view.getInt16(i * 2, true)) > maxAbsThreshold) {
      return true;
    }
  }
  return false;
}

const VAD_RMS_START = 0.003; // Gentle onset threshold so soft speech is never gated
const VAD_HANGOVER_FRAMES = 20; // 2.0s smooth speech tail across mid-sentence pauses
const PREROLL_MAX_FRAMES = 5; // 500ms pre-roll so initial consonants are never clipped

export class MicPcmStreamer {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private silentSink: GainNode | null = null;
  private workletUrl: string | null = null;
  private keepaliveTimer: number | null = null;
  private lastFrameTs = 0;

  private preRollQueue: string[] = [];
  private hangoverFramesLeft = 0;
  private duckedUntilTs = 0;

  /**
   * Temporarily suppresses mic pickup while local speakers are playing translated audio
   * to prevent speaker-to-mic feedback loops ("Hello everyone" repeating).
   */
  duckForMs(ms: number): void {
    this.duckedUntilTs = Math.max(this.duckedUntilTs, Date.now() + ms);
  }

  async start(
    onChunk: (pcm16kBase64: string, rms: number, isSpeech: boolean) => void,
  ): Promise<void> {
    await this.stop();
    this.preRollQueue = [];
    this.hangoverFramesLeft = 0;
    this.duckedUntilTs = 0;

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        sampleRate: 16000,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    // Request native 16kHz AudioContext so Chromium uses hardware/Sinc anti-aliased resampling
    this.audioCtx = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' });
    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
    this.workletUrl = URL.createObjectURL(blob);
    await this.audioCtx.audioWorklet.addModule(this.workletUrl);

    this.sourceNode = this.audioCtx.createMediaStreamSource(this.stream);
    this.workletNode = new AudioWorkletNode(this.audioCtx, 'pcm-16k-capture');

    // Connect worklet output through a 0-gain sink to destination so Chromium never GCs or suspends the node
    this.silentSink = this.audioCtx.createGain();
    this.silentSink.gain.value = 0;
    this.sourceNode.connect(this.workletNode);
    this.workletNode.connect(this.silentSink);
    this.silentSink.connect(this.audioCtx.destination);

    this.lastFrameTs = Date.now();

    this.workletNode.port.onmessage = (
      event: MessageEvent<{ pcm16: ArrayBuffer; rms: number }>,
    ) => {
      this.lastFrameTs = Date.now();
      const rawBase64 = bytesToBase64(new Uint8Array(event.data.pcm16));
      const rms = event.data.rms;

      // If local speaker is currently playing translated voice (half-duplex guard), send comfort silence
      if (Date.now() < this.duckedUntilTs) {
        this.preRollQueue = [];
        this.hangoverFramesLeft = 0;
        onChunk(makeComfortSilenceBase64(), 0, false);
        return;
      }

      if (rms >= VAD_RMS_START) {
        // Speech detected! Flush pre-roll frames first so leading consonant (/k/, /n/, /s/) is intact
        if (this.hangoverFramesLeft === 0 && this.preRollQueue.length > 0) {
          for (const preFrame of this.preRollQueue) {
            onChunk(preFrame, rms, true);
          }
          this.preRollQueue = [];
        }
        this.hangoverFramesLeft = VAD_HANGOVER_FRAMES;
        onChunk(rawBase64, rms, true);
      } else if (this.hangoverFramesLeft > 0) {
        this.hangoverFramesLeft--;
        onChunk(rawBase64, rms, true);
      } else {
        // Quiet room floor: buffer in pre-roll ring and send clean comfort dither to prevent hallucinations
        this.preRollQueue.push(rawBase64);
        if (this.preRollQueue.length > PREROLL_MAX_FRAMES) {
          this.preRollQueue.shift();
        }
        onChunk(makeComfortSilenceBase64(), rms, false);
      }
    };

    // Background tab throttling guard: if AudioContext pauses when tab is hidden, send keepalive dither
    this.keepaliveTimer = window.setInterval(() => {
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        void this.audioCtx.resume();
      }
      if (Date.now() - this.lastFrameTs > 450) {
        this.lastFrameTs = Date.now();
        onChunk(makeComfortSilenceBase64(), 0, false);
      }
    }, 300);
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer !== null) {
      window.clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.silentSink) {
      this.silentSink.disconnect();
      this.silentSink = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.audioCtx) {
      await this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
    this.preRollQueue = [];
    this.hangoverFramesLeft = 0;
  }
}

export class Pcm24kPlayer {
  private audioCtx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private nextStartTime = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private muted = false;

  get isPlaying(): boolean {
    if (!this.audioCtx || this.muted) return false;
    return this.activeSources.size > 0 && this.nextStartTime > this.audioCtx.currentTime + 0.02;
  }

  get remainingPlaybackMs(): number {
    if (!this.audioCtx || this.muted) return 0;
    return Math.max(0, Math.round((this.nextStartTime - this.audioCtx.currentTime) * 1000));
  }

  private ensureContext(): AudioContext {
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      this.audioCtx = new AudioContext({ sampleRate: 24000, latencyHint: 'interactive' });
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : 1;
      this.gainNode.connect(this.audioCtx.destination);
      this.nextStartTime = 0;
    }
    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume();
    }
    return this.audioCtx;
  }

  unlock(): void {
    this.ensureContext();
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.audioCtx) {
      this.gainNode.gain.setValueAtTime(muted ? 0 : 1, this.audioCtx.currentTime);
    }
    if (muted) {
      this.interrupt();
    }
  }

  enqueuePcm24kBase64(base64: string): number {
    if (this.muted || !base64) return 0;
    const ctx = this.ensureContext();
    if (!this.gainNode) return 0;

    const bytes = base64ToBytes(base64);
    const sampleCount = Math.floor(bytes.byteLength / 2);
    if (sampleCount === 0) return 0;

    const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
    const audioBuffer = ctx.createBuffer(1, sampleCount, 24000);
    const channelData = audioBuffer.getChannelData(0);

    for (let i = 0; i < sampleCount; i++) {
      channelData[i] = view.getInt16(i * 2, true) / 32768;
    }

    const now = ctx.currentTime;
    // Prevent runaway multi-second queue lag if network delivers a stale burst
    if (this.nextStartTime - now > 5.0) {
      this.interrupt();
    }

    let needsFadeIn = false;
    if (this.nextStartTime <= now) {
      // Starting a new spoken phrase from idle (or recovering from network jitter):
      // Buffer 180ms on phrase start so 250ms WebSocket chunks play back-to-back without underrun gaps.
      const cushion = this.activeSources.size === 0 ? 0.18 : 0.09;
      this.nextStartTime = now + cushion;
      needsFadeIn = true;
    }

    if (needsFadeIn && sampleCount > 64) {
      // 2.5ms cosine fade-in prevents boundary clicks when starting from idle/underrun
      const fadeSamples = Math.min(60, sampleCount);
      for (let i = 0; i < fadeSamples; i++) {
        const gain = 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
        channelData[i] *= gain;
      }
    }

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.gainNode);
    source.start(this.nextStartTime);
    this.nextStartTime += audioBuffer.duration;
    this.activeSources.add(source);

    source.onended = () => {
      this.activeSources.delete(source);
    };

    return this.remainingPlaybackMs;
  }

  interrupt(): void {
    for (const source of this.activeSources) {
      try {
        source.stop();
      } catch {
        // Already stopped
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
  }
}
