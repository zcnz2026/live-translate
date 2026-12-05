import {
  ScheduleTimeline,
  VadGate,
  bytesToBase64,
  decodePcm16ToFloat32,
  makeComfortSilenceBytes,
} from './core';

const WORKLET_CODE = `
class Pcm16kCapture extends AudioWorkletProcessor {
  constructor() { super(); this._acc = 0; this._w = 0; this._buf = new Int16Array(1600); this._idx = 0; }
  _q(x) { return !(x === x) ? 0 : x <= -1 ? -32768 : x >= 1 ? 32767 : Math.round(x * (x < 0 ? 32768 : 32767)); }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch?.length) return true;
    const n = ch.length, ratio = sampleRate / 16000;
    let sq = 0;
    for (let i = 0; i < n; i++) { const v = ch[i] === ch[i] ? ch[i] : 0; sq += v * v; }
    const rms = Math.sqrt(sq / n);
    for (let i = 0; i < n; i++) {
      const s = ch[i] === ch[i] ? ch[i] : 0;
      if (ratio === 1) {
        this._buf[this._idx++] = this._q(s);
        if (this._idx === 1600) { const c = this._buf.slice(0); this.port.postMessage({ pcm: c.buffer, rms }, [c.buffer]); this._idx = 0; }
      } else {
        let rem = 1;
        while (this._w + rem >= ratio) {
          const take = ratio - this._w;
          this._acc += s * take;
          this._buf[this._idx++] = this._q(this._acc / ratio);
          if (this._idx === 1600) { const c = this._buf.slice(0); this.port.postMessage({ pcm: c.buffer, rms }, [c.buffer]); this._idx = 0; }
          this._acc = this._w = 0; rem -= take;
        }
        this._acc += s * rem; this._w += rem;
      }
    }
    return true;
  }
}
registerProcessor('pcm-16k-capture', Pcm16kCapture);
`;

export class MicPcmStreamer {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private workletUrl: string | null = null;
  private keepaliveTimer: number | null = null;
  private lastFrameTs = 0;
  private readonly vad = new VadGate(0.003, 5, 20);

  duckForMs(ms: number): void { this.vad.duckUntil(Date.now(), ms); }

  async start(onChunk: (bytes: Uint8Array, rms: number, isSpeech: boolean) => void): Promise<void> {
    await this.stop();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { sampleRate: 16000, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const ctx = (this.audioCtx = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' }));
    if (ctx.state === 'suspended') await ctx.resume();

    this.workletUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(this.workletUrl);

    const node = new AudioWorkletNode(ctx, 'pcm-16k-capture');
    const sink = ctx.createGain();
    sink.gain.value = 0;
    ctx.createMediaStreamSource(this.stream).connect(node);
    node.connect(sink).connect(ctx.destination);

    this.lastFrameTs = Date.now();
    node.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
      const now = (this.lastFrameTs = Date.now());
      for (const f of this.vad.step(new Uint8Array(ev.data.pcm), ev.data.rms, now)) onChunk(f.bytes, f.rms, f.isSpeech);
    };

    this.keepaliveTimer = window.setInterval(() => {
      if (this.audioCtx?.state === 'suspended') void this.audioCtx.resume();
      if (Date.now() - this.lastFrameTs > 450) { this.lastFrameTs = Date.now(); onChunk(makeComfortSilenceBytes(), 0, false); }
    }, 300);
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer !== null) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    if (this.audioCtx) await this.audioCtx.close().catch(() => {});
    if (this.workletUrl) URL.revokeObjectURL(this.workletUrl);
    this.stream = this.audioCtx = this.workletUrl = null;
    this.vad.reset();
  }
}

export class Pcm24kPlayer {
  private audioCtx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private readonly timeline = new ScheduleTimeline(0.18, 0.09, 5.0);
  private readonly activeSources = new Set<AudioBufferSourceNode>();
  private muted = false;

  private ensureContext(): AudioContext {
    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      this.audioCtx = new AudioContext({ sampleRate: 24000, latencyHint: 'interactive' });
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : 1;
      this.gainNode.connect(this.audioCtx.destination);
      this.timeline.interrupt();
    }
    if (this.audioCtx.state === 'suspended') void this.audioCtx.resume();
    return this.audioCtx;
  }

  unlock(): void { this.ensureContext(); }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.audioCtx) this.gainNode.gain.setValueAtTime(muted ? 0 : 1, this.audioCtx.currentTime);
    if (muted) this.interrupt();
  }

  enqueuePcm24k(payload: Uint8Array | ArrayBuffer | string): number {
    if (this.muted) return 0;
    const decoded = decodePcm16ToFloat32(payload, 0);
    if (!decoded?.samples.length) return 0;

    const ctx = this.ensureContext();
    if (!this.gainNode) return 0;

    const { samples } = decoded;
    const { startTime, reset, fadeIn } = this.timeline.schedule(ctx.currentTime, samples.length / 24000, this.activeSources.size);
    if (reset) this.clearSources();
    if (fadeIn && samples.length > 64) {
      for (let i = 0; i < 60; i++) samples[i] *= 0.5 * (1 - Math.cos((Math.PI * i) / 60));
    }

    const buf = ctx.createBuffer(1, samples.length, 24000);
    buf.copyToChannel(samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gainNode);
    src.start(startTime);
    this.activeSources.add(src);
    src.onended = () => this.activeSources.delete(src);
    return Math.max(0, Math.round((this.timeline.nextStartTime - ctx.currentTime) * 1000));
  }

  private clearSources(): void {
    for (const s of this.activeSources) { try { s.stop(); } catch { /* noop */ } }
    this.activeSources.clear();
  }

  interrupt(): void { this.clearSources(); this.timeline.interrupt(); }
}

export { bytesToBase64 };
