import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { isVoicedPcm16Base64, makeComfortSilenceBase64 } from './audio';
import type { LiveTranslateModelId, TranscriptEntry } from './types';

export interface TranslatorCallbacks {
  onTranscriptUpdate: (
    entry: Omit<TranscriptEntry, 'speaker'>,
    detectedInputLang?: string,
  ) => void;
  onTranslatedAudio: (pcm24kBase64: string, turnId: string) => void;
  onInterrupted: () => void;
  onStatusChange: (
    status: 'disconnected' | 'connecting' | 'reconnecting' | 'ready' | 'error',
    detail?: string,
  ) => void;
}

export interface ConnectParams {
  apiKey: string;
  model: LiveTranslateModelId;
  speakerName: string;
  sourceLang: string;
  targetLang: string;
  echoTargetLanguage: boolean;
}

function appendStreamingFragment(existing: string, incoming: string): string {
  if (!incoming) return existing;
  if (!existing) return incoming.trimStart();
  return existing + incoming;
}

function normalizeLangPrefix(code?: string): string {
  if (!code) return '';
  const lower = code.toLowerCase();
  if (lower.startsWith('cmn') || lower.startsWith('yue') || lower.startsWith('zh')) {
    return 'zh';
  }
  return lower.split('-')[0];
}

export class GeminiLiveTranslator {
  private session: Session | null = null;
  private setupComplete = false;
  private activeEntry: Omit<TranscriptEntry, 'speaker'> | null = null;
  private activeDetectedInputLang = '';
  private finalizeTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private isClosing = false;
  private reconnectAttempts = 0;
  private resumptionHandle: string | null = null;
  private lastConnectParams: ConnectParams | null = null;
  private voicedAudioTailFrames = 0;
  private pendingFramesBeforeSetup: string[] = [];

  private speakerName = '';
  private sourceLang = 'zh';
  private targetLang = 'en';
  private callbacks: TranslatorCallbacks;

  constructor(callbacks: TranslatorCallbacks) {
    this.callbacks = callbacks;
  }

  get isConnected(): boolean {
    return this.session !== null && this.setupComplete;
  }

  async connect(params: ConnectParams, isResume = false): Promise<void> {
    if (!isResume) {
      await this.disconnect(false);
      this.resumptionHandle = null;
      this.reconnectAttempts = 0;
    }

    this.isClosing = false;
    this.setupComplete = false;
    this.pendingFramesBeforeSetup = [];
    this.lastConnectParams = { ...params };
    this.speakerName = params.speakerName;
    this.sourceLang = params.sourceLang;
    this.targetLang = params.targetLang;

    this.callbacks.onStatusChange(isResume ? 'reconnecting' : 'connecting');

    const ai = new GoogleGenAI({
      apiKey: params.apiKey.trim(),
      vertexai: false,
      httpOptions: { apiVersion: 'v1beta' },
    });

    try {
      const currentSession = await ai.live.connect({
        model: params.model,
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          sessionResumption: this.resumptionHandle ? { handle: this.resumptionHandle } : {},
          translationConfig: {
            targetLanguageCode: params.targetLang,
            echoTargetLanguage: params.echoTargetLanguage,
          },
          contextWindowCompression: {
            slidingWindow: {},
          },
        },
        callbacks: {
          onopen: () => {
            // Wait for setupComplete message before marking ready and pumping audio
          },
          onmessage: (msg: LiveServerMessage) => {
            if (msg.setupComplete && !this.setupComplete) {
              this.setupComplete = true;
              this.reconnectAttempts = 0;
              this.callbacks.onStatusChange('ready');
              this.warmStreamOnOpen();
              return;
            }

            if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
              this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
            }

            if (msg.goAway) {
              // Server scheduled periodic connection rotation -> proactively resume cleanly
              this.triggerSeamlessReconnect('服务端周期性轮换连接，正在无感续接...');
              return;
            }

            this.handleMessage(msg);
          },
          onerror: (err: ErrorEvent) => {
            const detail = err?.message || 'Gemini Live WebSocket 连接异常';
            if (
              detail.includes('401') ||
              detail.includes('403') ||
              detail.toLowerCase().includes('api key')
            ) {
              this.isClosing = true;
              this.callbacks.onStatusChange('error', `API Key 无效或无权限：${detail}`);
            }
          },
          onclose: (ev: CloseEvent) => {
            if (this.session && this.session !== currentSession) {
              return;
            }
            this.session = null;
            this.setupComplete = false;
            this.flushActiveTurn();

            if (this.isClosing) {
              this.callbacks.onStatusChange('disconnected');
              return;
            }

            // Code 1007/1008 with auth/invalid argument should surface error instead of looping
            const reason = ev?.reason || '';
            if (
              ev?.code === 1008 ||
              reason.toLowerCase().includes('api key') ||
              reason.toLowerCase().includes('permission')
            ) {
              this.isClosing = true;
              this.callbacks.onStatusChange('error', `同传连接被拒绝 (${ev.code}): ${reason}`);
              return;
            }

            this.scheduleReconnect(reason);
          },
        },
      });

      this.session = currentSession;
    } catch (err) {
      this.session = null;
      this.setupComplete = false;
      const msg = err instanceof Error ? err.message : String(err);
      if (isResume && !this.isClosing && this.reconnectAttempts < 6) {
        this.scheduleReconnect(msg);
        return;
      }
      this.callbacks.onStatusChange('error', msg);
      throw err;
    }
  }

  private warmStreamOnOpen(): void {
    if (!this.session) return;
    // Prime stream decoder with 200ms comfort dither, then flush any buffered speech frames
    for (let i = 0; i < 2; i++) {
      this.session.sendRealtimeInput({
        audio: {
          data: makeComfortSilenceBase64(),
          mimeType: 'audio/pcm;rate=16000',
        },
      });
    }
    for (const chunk of this.pendingFramesBeforeSetup) {
      this.session.sendRealtimeInput({
        audio: {
          data: chunk,
          mimeType: 'audio/pcm;rate=16000',
        },
      });
    }
    this.pendingFramesBeforeSetup = [];
  }

  private triggerSeamlessReconnect(statusNote: string): void {
    if (this.isClosing || !this.lastConnectParams) return;
    if (this.session) {
      const old = this.session;
      this.session = null;
      this.setupComplete = false;
      try {
        old.close();
      } catch {
        // Ignore
      }
    }
    this.callbacks.onStatusChange('reconnecting', statusNote);
    void this.connect(this.lastConnectParams, true);
  }

  private scheduleReconnect(reason: string): void {
    if (this.isClosing || !this.lastConnectParams) return;
    if (this.reconnectAttempts >= 6) {
      this.callbacks.onStatusChange(
        'error',
        `同传连接多次重连失败${reason ? ` (${reason})` : ''}，请检查网络后重新开启麦克风。`,
      );
      return;
    }

    this.reconnectAttempts++;
    const delayMs = Math.min(4000, 350 * Math.pow(1.8, this.reconnectAttempts - 1));
    this.callbacks.onStatusChange(
      'reconnecting',
      `连接波动，正在自动续接 (${this.reconnectAttempts}/6)...`,
    );

    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.isClosing && this.lastConnectParams) {
        // If resumption token itself became stale after multiple tries, start clean session
        if (this.reconnectAttempts > 2) {
          this.resumptionHandle = null;
        }
        void this.connect(this.lastConnectParams, true);
      }
    }, delayMs);
  }

  updateSpeakerMeta(speakerName: string, sourceLang: string): void {
    this.speakerName = speakerName;
    this.sourceLang = sourceLang;
  }

  sendAudioChunk(pcm16kBase64: string, isSpeech = true): void {
    if (!this.session || !this.setupComplete) {
      // Buffer real speech during sub-second handshake/reconnect so zero words are lost
      if (isSpeech) {
        this.pendingFramesBeforeSetup.push(pcm16kBase64);
        if (this.pendingFramesBeforeSetup.length > 25) {
          this.pendingFramesBeforeSetup.shift();
        }
      }
      return;
    }

    try {
      this.session.sendRealtimeInput({
        audio: {
          data: pcm16kBase64,
          mimeType: 'audio/pcm;rate=16000',
        },
      });
    } catch {
      // Socket closing; onclose will auto-reconnect
    }
  }

  sendAudioStreamEnd(): void {
    if (!this.session || !this.setupComplete) return;
    try {
      this.session.sendRealtimeInput({ audioStreamEnd: true });
    } catch {
      // Ignore if socket is closing
    }
  }

  async disconnect(emitDisconnected = true): Promise<void> {
    this.isClosing = true;
    this.setupComplete = false;
    this.pendingFramesBeforeSetup = [];
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.finalizeTimer !== null) {
      window.clearTimeout(this.finalizeTimer);
      this.finalizeTimer = null;
    }
    this.flushActiveTurn();
    if (this.session) {
      const s = this.session;
      this.session = null;
      try {
        s.close();
      } catch {
        // Ignore close error
      }
    }
    if (emitDisconnected) {
      this.callbacks.onStatusChange('disconnected');
    }
  }

  private ensureActiveTurn(): Omit<TranscriptEntry, 'speaker'> {
    if (!this.activeEntry || this.activeEntry.isFinal) {
      this.activeDetectedInputLang = '';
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

  private scheduleAutoFinalize(delayMs = 1800): void {
    if (this.finalizeTimer !== null) {
      window.clearTimeout(this.finalizeTimer);
    }
    this.finalizeTimer = window.setTimeout(() => {
      this.flushActiveTurn();
    }, delayMs);
  }

  private flushActiveTurn(): void {
    if (this.finalizeTimer !== null) {
      window.clearTimeout(this.finalizeTimer);
      this.finalizeTimer = null;
    }
    if (!this.activeEntry) return;

    const hasContent =
      Boolean(this.activeEntry.originalText.trim()) ||
      Boolean(this.activeEntry.translatedText.trim()) ||
      Boolean(this.activeEntry.interimText?.trim());

    if (hasContent) {
      if (!this.activeEntry.originalText.trim() && this.activeEntry.interimText?.trim()) {
        this.activeEntry.originalText = this.activeEntry.interimText.trim();
      }
      this.activeEntry.interimText = '';
      this.activeEntry.isFinal = true;
      this.callbacks.onTranscriptUpdate(
        { ...this.activeEntry },
        this.activeDetectedInputLang || undefined,
      );
    }
    this.activeEntry = null;
    this.activeDetectedInputLang = '';
  }

  private handleMessage(message: LiveServerMessage): void {
    const content = message.serverContent;
    if (!content) return;

    let updated = false;

    if (content.interimInputTranscription?.text) {
      const entry = this.ensureActiveTurn();
      entry.interimText = content.interimInputTranscription.text;
      updated = true;
    }

    if (content.inputTranscription?.text) {
      const entry = this.ensureActiveTurn();
      const detected = normalizeLangPrefix(content.inputTranscription.languageCode);
      if (detected) {
        this.activeDetectedInputLang = detected;
      }
      entry.originalText = appendStreamingFragment(
        entry.originalText,
        content.inputTranscription.text,
      );
      entry.interimText = '';
      updated = true;
    }

    if (content.outputTranscription?.text) {
      const entry = this.ensureActiveTurn();
      entry.translatedText = appendStreamingFragment(
        entry.translatedText,
        content.outputTranscription.text,
      );
      updated = true;
    }

    if (content.modelTurn?.parts) {
      for (const part of content.modelTurn.parts) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/pcm')) {
          const voiced = isVoicedPcm16Base64(part.inlineData.data);
          if (voiced) {
            this.voicedAudioTailFrames = 4; // Keep 1.0s (4 x 250ms) across natural comma pauses
            const entry = this.ensureActiveTurn();
            this.callbacks.onTranslatedAudio(part.inlineData.data, entry.id);
          } else if (this.voicedAudioTailFrames > 0) {
            this.voicedAudioTailFrames--;
            if (this.activeEntry) {
              this.callbacks.onTranslatedAudio(part.inlineData.data, this.activeEntry.id);
            }
          }
          // Pure silent padding frames (73% of stream) are dropped so audio never queues lag!
        }
      }
    }

    if (content.interrupted) {
      this.voicedAudioTailFrames = 0;
      this.callbacks.onInterrupted();
    }

    if (updated && this.activeEntry) {
      this.callbacks.onTranscriptUpdate(
        { ...this.activeEntry },
        this.activeDetectedInputLang || undefined,
      );
      this.scheduleAutoFinalize();
    }

    if (content.turnComplete || content.generationComplete) {
      this.flushActiveTurn();
    }
  }
}

export async function translateTextMessage(params: {
  apiKey: string;
  text: string;
  sourceLang: string;
  targetLang: string;
}): Promise<string> {
  if (params.sourceLang === params.targetLang) {
    return params.text;
  }

  const ai = new GoogleGenAI({
    apiKey: params.apiKey.trim(),
    vertexai: false,
  });
  const interaction = await ai.interactions.create({
    model: 'gemini-4-hydrogen',
    system_instruction: `You are a precise real-time chat translator. Translate the user's message from language code "${params.sourceLang}" into "${params.targetLang}". Output ONLY the translated text without quotes, notes, or explanations.`,
    input: params.text,
  });

  return interaction.output_text?.trim() || params.text;
}
