export interface LanguageOption {
  code: string;
  label: string;
  nativeName: string;
}

export const SUPPORTED_LANGUAGES: LanguageOption[] = [
  { code: 'zh', label: 'Chinese (中文)', nativeName: '中文' },
  { code: 'en', label: 'English (英语)', nativeName: 'English' },
  { code: 'ja', label: 'Japanese (日语)', nativeName: '日本語' },
  { code: 'ko', label: 'Korean (韩语)', nativeName: '한국어' },
  { code: 'es', label: 'Spanish (西班牙语)', nativeName: 'Español' },
  { code: 'fr', label: 'French (法语)', nativeName: 'Français' },
  { code: 'de', label: 'German (德语)', nativeName: 'Deutsch' },
  { code: 'ru', label: 'Russian (俄语)', nativeName: 'Русский' },
  { code: 'pt', label: 'Portuguese (葡萄牙语)', nativeName: 'Português' },
  { code: 'it', label: 'Italian (意大利语)', nativeName: 'Italiano' },
  { code: 'vi', label: 'Vietnamese (越南语)', nativeName: 'Tiếng Việt' },
  { code: 'th', label: 'Thai (泰语)', nativeName: 'ไทย' },
  { code: 'id', label: 'Indonesian (印尼语)', nativeName: 'Bahasa Indonesia' },
  { code: 'ar', label: 'Arabic (阿拉伯语)', nativeName: 'العربية' },
  { code: 'hi', label: 'Hindi (印地语)', nativeName: 'हिन्दी' },
];

export type LiveTranslateModelId =
  | 'gemini-4-live-translate'
  | 'gemini-3.5-live-translate-preview';

export interface TranscriptEntry {
  id: string;
  speaker: 'self' | 'peer';
  speakerName: string;
  sourceLang: string;
  targetLang: string;
  originalText: string;
  interimText?: string;
  translatedText: string;
  isFinal: boolean;
  timestamp: number;
  mode: 'voice' | 'text';
}

export interface PeerProfile {
  name: string;
  lang: string;
  hasApiKey: boolean;
  micActive: boolean;
}

export type RoomPacket =
  | {
      type: 'hello';
      profile: PeerProfile;
    }
  | {
      type: 'profile-update';
      profile: PeerProfile;
    }
  | {
      type: 'transcript-upsert';
      entry: Omit<TranscriptEntry, 'speaker'>;
    }
  | {
      type: 'translated-audio';
      pcm24kBase64: string;
      turnId: string;
    }
  | {
      type: 'audio-interrupted';
    }
  | {
      type: 'raw-mic-pcm';
      pcm16kBase64: string;
    }
  | {
      type: 'raw-mic-end';
    }
  | {
      type: 'ping';
      ts: number;
    };

export type RoomConnectionState =
  | 'idle'
  | 'connecting'
  | 'waiting-peer'
  | 'connected'
  | 'error';

export interface UserSettings {
  apiKey: string;
  displayName: string;
  myLang: string;
  soloTargetLang: string;
  model: LiveTranslateModelId;
  playTranslatedAudio: boolean;
  headphoneMode: boolean;
  monitorOwnTranslation: boolean;
  echoTargetLanguage: boolean;
}
