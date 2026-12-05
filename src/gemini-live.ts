import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import type { LiveTranslateModelId, TranscriptEntry } from './types';

export interface TranslatorCallbacks {
  onTranscriptUpdate: (entry: Omit<TranscriptEntry, 'speaker'>) => void;
  onTranslatedAudio: (pcm24kBase64: string, turnId: string) => void;
  onInterrupted: () => void;
  onStatusChange: (status: 'disconnected' | 'connecting' | 'ready' | 'error', detail?: string) => void;
}

function appendStreamingFragment(existing: string, incoming: string): string {
  if (!incoming) return existing;
  if (!existing) return incoming.trimStart();
  return existing + incoming;
}

export class GeminiLiveTranslator {
  private session: Session | null = null;
  private activeEntry: Omit<TranscriptEntry, 'speaker'> | null = null;
  private finalizeTimer: number | null = null;
  private isClosing = false;

  private speakerName = '';
  private sourceLang = 'zh';
  private targetLang = 'en';
  private callbacks: TranslatorCallbacks;

  constructor(callbacks: TranslatorCallbacks) {
    this.callbacks = callbacks;
  }

  get isConnected(): boolean {
    return this.session !== null;
  }

  async connect(params: {
    apiKey: string;
    model: LiveTranslateModelId;
    speakerName: string;
    sourceLang: string;
    targetLang: string;
    echoTargetLanguage: boolean;
  }): Promise<void> {
    await this.disconnect();
    this.isClosing = false;
    this.speakerName = params.speakerName;
    this.sourceLang = params.sourceLang;
    this.targetLang = params.targetLang;

    this.callbacks.onStatusChange('connecting');

    const ai = new GoogleGenAI({
      apiKey: params.apiKey.trim(),
      httpOptions: { apiVersion: 'v1beta' },
    });

    try {
      this.session = await ai.live.connect({
        model: params.model,
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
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
            this.callbacks.onStatusChange('ready');
          },
          onmessage: (msg: LiveServerMessage) => {
            this.handleMessage(msg);
          },
          onerror: (err: ErrorEvent) => {
            const detail = err?.message || 'Gemini Live WebSocket 连接异常';
            this.callbacks.onStatusChange('error', detail);
          },
          onclose: (ev: CloseEvent) => {
            this.session = null;
            this.flushActiveTurn();
            if (!this.isClosing) {
              const reason = ev?.reason ? ` (${ev.reason})` : '';
              this.callbacks.onStatusChange('disconnected', `同传连接已断开${reason}`);
            } else {
              this.callbacks.onStatusChange('disconnected');
            }
          },
        },
      });
    } catch (err) {
      this.session = null;
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onStatusChange('error', msg);
      throw err;
    }
  }

  updateSpeakerMeta(speakerName: string, sourceLang: string): void {
    this.speakerName = speakerName;
    this.sourceLang = sourceLang;
  }

  sendAudioChunk(pcm16kBase64: string): void {
    if (!this.session) return;
    this.session.sendRealtimeInput({
      audio: {
        data: pcm16kBase64,
        mimeType: 'audio/pcm;rate=16000',
      },
    });
  }

  sendAudioStreamEnd(): void {
    if (!this.session) return;
    try {
      this.session.sendRealtimeInput({ audioStreamEnd: true });
    } catch {
      // Ignore if socket is closing
    }
  }

  async disconnect(): Promise<void> {
    this.isClosing = true;
    if (this.finalizeTimer !== null) {
      window.clearTimeout(this.finalizeTimer);
      this.finalizeTimer = null;
    }
    this.flushActiveTurn();
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // Ignore close error
      }
      this.session = null;
    }
    this.callbacks.onStatusChange('disconnected');
  }

  private ensureActiveTurn(): Omit<TranscriptEntry, 'speaker'> {
    if (!this.activeEntry || this.activeEntry.isFinal) {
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

  private scheduleAutoFinalize(delayMs = 2600): void {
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
      this.callbacks.onTranscriptUpdate({ ...this.activeEntry });
    }
    this.activeEntry = null;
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
      entry.originalText = appendStreamingFragment(entry.originalText, content.inputTranscription.text);
      entry.interimText = '';
      updated = true;
    }

    if (content.outputTranscription?.text) {
      const entry = this.ensureActiveTurn();
      entry.translatedText = appendStreamingFragment(entry.translatedText, content.outputTranscription.text);
      updated = true;
    }

    if (content.modelTurn?.parts) {
      const entry = this.ensureActiveTurn();
      for (const part of content.modelTurn.parts) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith('audio/pcm')) {
          this.callbacks.onTranslatedAudio(part.inlineData.data, entry.id);
        }
      }
    }

    if (content.interrupted) {
      this.callbacks.onInterrupted();
    }

    if (updated && this.activeEntry) {
      this.callbacks.onTranscriptUpdate({ ...this.activeEntry });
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

  const ai = new GoogleGenAI({ apiKey: params.apiKey.trim() });
  const interaction = await ai.interactions.create({
    model: 'gemini-4-hydrogen',
    system_instruction:
      `You are a precise real-time chat translator. Translate the user's message from language code "${params.sourceLang}" into "${params.targetLang}". Output ONLY the translated text without quotes, notes, or explanations.`,
    input: params.text,
  });

  return interaction.output_text?.trim() || params.text;
}
