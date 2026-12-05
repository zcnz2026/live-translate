import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import {
  appendStreamingFragment, base64ToBytes, buildInterpreterInstruction, bytesToBase64,
  isVoicedPcm16, langBasePrefix, makeComfortSilenceBase64, toAsrLocale,
  type LiveTranslateModelId, type TranscriptEntry,
} from './core';

export interface TranslatorCallbacks {
  onTranscriptUpdate: (entry: Omit<TranscriptEntry, 'speaker'>, detectedInputLang?: string) => void;
  onTranslatedAudio: (pcm24kBytes: Uint8Array, turnId: string) => void;
  onInterrupted: () => void;
  onStatusChange: (status: 'disconnected' | 'connecting' | 'reconnecting' | 'ready' | 'error', detail?: string) => void;
}

export interface ConnectParams {
  apiKey: string; model: LiveTranslateModelId; speakerName: string; sourceLang: string; targetLang: string; echoTargetLanguage: boolean; bidirectional?: boolean;
}

export type LiveSessionLike = Pick<Session, 'sendRealtimeInput' | 'close'>;
export type LiveConnectFn = (
  params: ConnectParams,
  handle: string | null,
  handlers: {
    onMessage: (msg: LiveServerMessage) => void;
    onError: (err: { message?: string }) => void;
    onClose: (ev: { code?: number; reason?: string }) => void;
  },
) => Promise<LiveSessionLike>;

const defaultConnect: LiveConnectFn = async (p, handle, h) => {
  const ai = new GoogleGenAI({ apiKey: p.apiKey.trim(), vertexai: false, httpOptions: { apiVersion: 'v1beta' } });
  const bi = Boolean(p.bidirectional && p.model === 'gemini-4-live');
  const sysInst = buildInterpreterInstruction(p.sourceLang, p.targetLang, bi);
  const locales = [toAsrLocale(p.sourceLang), ...(bi ? [toAsrLocale(p.targetLang)] : [])].filter((x): x is string => Boolean(x));

  const config =
    p.model === 'gemini-4-live'
      ? {
          responseModalities: [Modality.AUDIO],
          thinkingConfig: { thinkingLevel: 'minimal' as never },
          systemInstruction: sysInst,
          inputAudioTranscription: locales.length ? { languageCodes: [...new Set(locales)] } : {},
          outputAudioTranscription: {},
          sessionResumption: handle ? { handle } : {},
          contextWindowCompression: { slidingWindow: {} },
        }
      : {
          responseModalities: [Modality.AUDIO],
          systemInstruction: sysInst,
          inputAudioTranscription: locales.length ? { languageCodes: [locales[0]] } : {},
          outputAudioTranscription: {},
          sessionResumption: handle ? { handle } : {},
          translationConfig: { targetLanguageCode: p.targetLang, echoTargetLanguage: p.echoTargetLanguage },
          contextWindowCompression: { slidingWindow: {} },
        };

  return ai.live.connect({
    model: p.model,
    config,
    callbacks: { onmessage: h.onMessage, onerror: h.onError, onclose: h.onClose },
  });
};

export class GeminiLiveTranslator {
  private session: LiveSessionLike | null = null;
  private setupComplete = false;
  private connectGen = 0;
  private activeEntry: Omit<TranscriptEntry, 'speaker'> | null = null;
  private activeDetectedLang = '';
  private finalizeTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isClosing = true;
  private reconnectAttempts = 0;
  private resumptionHandle: string | null = null;
  private lastParams: ConnectParams | null = null;
  private voicedTailFrames = 0;
  private pendingSpeech: string[] = [];
  private speakerName = '';
  private sourceLang = 'zh-Hans';
  private targetLang = 'en';

  constructor(private readonly cb: TranslatorCallbacks, private readonly connectFn: LiveConnectFn = defaultConnect) {}

  get isConnected(): boolean { return this.session !== null && this.setupComplete; }

  async connect(params: ConnectParams, isResume = false): Promise<void> {
    const gen = ++this.connectGen;
    if (!isResume) this.flushTurn();
    this.closeSocket();
    if (!isResume) { this.resumptionHandle = null; this.reconnectAttempts = 0; this.pendingSpeech = []; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }

    this.isClosing = this.setupComplete = false;
    this.lastParams = { ...params };
    this.speakerName = params.speakerName;
    this.sourceLang = params.sourceLang;
    this.targetLang = params.targetLang;
    this.cb.onStatusChange(isResume ? 'reconnecting' : 'connecting');

    try {
      let resolvedSock: LiveSessionLike | null = null;
      let flushed = false;
      const tryWarmFlush = () => {
        if (flushed || !resolvedSock || !this.setupComplete || gen !== this.connectGen || this.isClosing) return;
        flushed = true;
        for (let i = 0; i < 2; i++) resolvedSock.sendRealtimeInput({ audio: { data: makeComfortSilenceBase64(), mimeType: 'audio/pcm;rate=16000' } });
        for (const data of this.pendingSpeech.splice(0)) resolvedSock.sendRealtimeInput({ audio: { data, mimeType: 'audio/pcm;rate=16000' } });
      };

      const sock = await this.connectFn(params, this.resumptionHandle, {
        onMessage: (msg) => {
          if (gen !== this.connectGen || this.isClosing) return;
          if (msg.setupComplete && !this.setupComplete) {
            this.setupComplete = true;
            this.reconnectAttempts = 0;
            this.cb.onStatusChange('ready');
            tryWarmFlush();
            return;
          }
          if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
            this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
          }
          if (msg.goAway && this.lastParams) { void this.connect(this.lastParams, true); return; }
          this.handleMessage(msg);
        },
        onError: (err) => {
          if (gen !== this.connectGen) return;
          const d = err?.message || '连接异常';
          if (/401|403|api key/i.test(d)) { this.isClosing = true; this.cb.onStatusChange('error', `API Key 无效或无权限：${d}`); }
        },
        onClose: (ev) => {
          if (gen !== this.connectGen) return;
          this.session = null;
          this.setupComplete = false;
          this.flushTurn();
          if (this.isClosing) { this.cb.onStatusChange('disconnected'); return; }
          const r = ev?.reason || '';
          if (ev?.code === 1008 || /api key|permission/i.test(r)) {
            this.isClosing = true;
            this.cb.onStatusChange('error', `连接被拒绝 (${ev?.code}): ${r}`);
            return;
          }
          this.scheduleReconnect(r, gen);
        },
      });

      if (gen !== this.connectGen || this.isClosing) { try { sock.close(); } catch { /* noop */ } return; }
      resolvedSock = this.session = sock;
      tryWarmFlush();
    } catch (err) {
      if (gen !== this.connectGen) return;
      const m = err instanceof Error ? err.message : String(err);
      if (isResume && !this.isClosing && this.reconnectAttempts < 6) { this.scheduleReconnect(m, gen); return; }
      this.cb.onStatusChange('error', m);
      throw err;
    }
  }

  private scheduleReconnect(reason: string, gen: number): void {
    if (this.isClosing || !this.lastParams) return;
    if (this.reconnectAttempts >= 6) {
      this.cb.onStatusChange('error', `重连失败${reason ? ` (${reason})` : ''}，请重新开启麦克风。`);
      return;
    }
    const n = ++this.reconnectAttempts;
    this.cb.onStatusChange('reconnecting', `连接波动，正在自动续接 (${n}/6)...`);
    this.reconnectTimer = setTimeout(() => {
      if (gen !== this.connectGen || this.isClosing || !this.lastParams) return;
      if (n > 2) this.resumptionHandle = null;
      void this.connect(this.lastParams, true);
    }, Math.min(4000, 350 * Math.pow(1.8, n - 1)));
  }

  updateSpeakerMeta(name: string, lang: string): void { this.speakerName = name; this.sourceLang = lang; }

  sendAudioChunk(pcm16k: Uint8Array | string, isSpeech = true): void {
    const data = typeof pcm16k === 'string' ? pcm16k : bytesToBase64(pcm16k);
    if (!this.session || !this.setupComplete) {
      if (isSpeech && this.pendingSpeech.push(data) > 25) this.pendingSpeech.shift();
      return;
    }
    try { this.session.sendRealtimeInput({ audio: { data, mimeType: 'audio/pcm;rate=16000' } }); } catch { /* onClose reconnects */ }
  }

  sendAudioStreamEnd(): void {
    if (this.session && this.setupComplete) try { this.session.sendRealtimeInput({ audioStreamEnd: true }); } catch { /* noop */ }
  }

  private closeSocket(): void {
    if (this.session) { const s = this.session; this.session = null; this.setupComplete = false; try { s.close(); } catch { /* noop */ } }
  }

  async disconnect(emit = true): Promise<void> {
    this.connectGen++;
    this.isClosing = true;
    this.pendingSpeech = [];
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.finalizeTimer) { clearTimeout(this.finalizeTimer); this.finalizeTimer = null; }
    this.flushTurn();
    this.closeSocket();
    if (emit) this.cb.onStatusChange('disconnected');
  }

  private ensureTurn(): Omit<TranscriptEntry, 'speaker'> {
    if (!this.activeEntry || this.activeEntry.isFinal) {
      this.activeDetectedLang = '';
      this.activeEntry = {
        id: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        speakerName: this.speakerName,
        sourceLang: this.sourceLang,
        targetLang: this.targetLang,
        originalText: '',
        interimText: '',
        translatedText: '',
        isFinal: false,
        timestamp: Date.now(),
        mode: 'voice',
      };
    }
    return this.activeEntry;
  }

  private flushTurn(): void {
    if (this.finalizeTimer) { clearTimeout(this.finalizeTimer); this.finalizeTimer = null; }
    const e = this.activeEntry;
    if (e && (e.originalText.trim() || e.translatedText.trim() || e.interimText?.trim())) {
      if (!e.originalText.trim() && e.interimText?.trim()) e.originalText = e.interimText.trim();
      e.interimText = '';
      e.isFinal = true;
      this.cb.onTranscriptUpdate({ ...e }, this.activeDetectedLang || undefined);
    }
    this.activeEntry = null;
    this.activeDetectedLang = '';
  }

  private handleMessage(message: LiveServerMessage): void {
    const sc = message.serverContent;
    if (!sc) return;
    let dirty = false;
    if (sc.interimInputTranscription?.text) { this.ensureTurn().interimText = sc.interimInputTranscription.text; dirty = true; }
    if (sc.inputTranscription?.text) {
      const e = this.ensureTurn();
      const det = langBasePrefix(sc.inputTranscription.languageCode);
      if (det) {
        this.activeDetectedLang = det;
        if (this.lastParams?.bidirectional && det === langBasePrefix(this.targetLang) && this.sourceLang !== this.targetLang) {
          e.sourceLang = this.targetLang;
          e.targetLang = this.sourceLang;
        }
      }
      e.originalText = appendStreamingFragment(e.originalText, sc.inputTranscription.text);
      e.interimText = '';
      dirty = true;
    }
    if (sc.outputTranscription?.text) {
      const e = this.ensureTurn();
      e.translatedText = appendStreamingFragment(e.translatedText, sc.outputTranscription.text);
      dirty = true;
    }
    for (const p of sc.modelTurn?.parts ?? []) {
      if (p.inlineData?.data && p.inlineData.mimeType?.startsWith('audio/pcm')) {
        const bytes = base64ToBytes(p.inlineData.data);
        if (isVoicedPcm16(bytes, 14)) {
          this.voicedTailFrames = 4;
          this.cb.onTranslatedAudio(bytes, this.ensureTurn().id);
        } else if (this.voicedTailFrames > 0) {
          this.voicedTailFrames--;
          if (this.activeEntry) this.cb.onTranslatedAudio(bytes, this.activeEntry.id);
        }
      }
    }
    if (sc.interrupted) { this.voicedTailFrames = 0; this.cb.onInterrupted(); }
    if (dirty && this.activeEntry) {
      this.cb.onTranscriptUpdate({ ...this.activeEntry }, this.activeDetectedLang || undefined);
      if (this.finalizeTimer) clearTimeout(this.finalizeTimer);
      this.finalizeTimer = setTimeout(() => this.flushTurn(), 1800);
    }
    if (sc.turnComplete || sc.generationComplete) this.flushTurn();
  }
}

export async function translateTextMessage(p: { apiKey: string; text: string; sourceLang: string; targetLang: string }): Promise<string> {
  if (p.sourceLang === p.targetLang) return p.text;
  const ai = new GoogleGenAI({ apiKey: p.apiKey.trim(), vertexai: false });
  const res = await ai.interactions.create({
    model: 'gemini-3.5-flash-lite',
    store: false,
    system_instruction: `Translate the user's message from "${p.sourceLang}" into "${p.targetLang}". Output ONLY the translated text.`,
    input: p.text,
  });
  return res.output_text?.trim() || p.text;
}
