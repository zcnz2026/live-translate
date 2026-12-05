export interface LanguageOption {
  code: string;
  label: string;
  nativeName: string;
  popular?: boolean;
}

/**
 * Full official 70-language catalog supported by Gemini 4 Live Translate (BCP-47 codes).
 */
export const SUPPORTED_LANGUAGES: LanguageOption[] = [
  // Popular / Frequently used
  { code: 'zh-Hans', label: '中文（简体） · Chinese Simplified', nativeName: '简体中文', popular: true },
  { code: 'zh-Hant', label: '中文（繁體） · Chinese Traditional', nativeName: '繁體中文', popular: true },
  { code: 'en', label: '英语 · English', nativeName: 'English', popular: true },
  { code: 'hr', label: '克罗地亚语 · Hrvatski (Croatian)', nativeName: 'Hrvatski', popular: true },
  { code: 'ja', label: '日语 · 日本語 (Japanese)', nativeName: '日本語', popular: true },
  { code: 'ko', label: '韩语 · 한국어 (Korean)', nativeName: '한국어', popular: true },
  { code: 'es', label: '西班牙语 · Español (Spanish)', nativeName: 'Español', popular: true },
  { code: 'fr', label: '法语 · Français (French)', nativeName: 'Français', popular: true },
  { code: 'de', label: '德语 · Deutsch (German)', nativeName: 'Deutsch', popular: true },
  { code: 'ru', label: '俄语 · Русский (Russian)', nativeName: 'Русский', popular: true },
  { code: 'it', label: '意大利语 · Italiano (Italian)', nativeName: 'Italiano', popular: true },
  { code: 'pt-BR', label: '葡萄牙语（巴西） · Português (Brasil)', nativeName: 'Português (BR)', popular: true },
  { code: 'vi', label: '越南语 · Tiếng Việt (Vietnamese)', nativeName: 'Tiếng Việt', popular: true },
  { code: 'th', label: '泰语 · ไทย (Thai)', nativeName: 'ไทย', popular: true },
  { code: 'ar', label: '阿拉伯语 · العربية (Arabic)', nativeName: 'العربية', popular: true },

  // All remaining official Live Translate languages (alphabetical by English / code)
  { code: 'af', label: '南非荷兰语 · Afrikaans', nativeName: 'Afrikaans' },
  { code: 'ak', label: '阿坎语 · Akan', nativeName: 'Akan' },
  { code: 'sq', label: '阿尔巴尼亚语 · Shqip (Albanian)', nativeName: 'Shqip' },
  { code: 'am', label: '阿姆哈拉语 · አማርኛ (Amharic)', nativeName: 'አማርኛ' },
  { code: 'hy', label: '亚美尼亚语 · Հայերեն (Armenian)', nativeName: 'Հայերեն' },
  { code: 'az', label: '阿塞拜疆语 · Azərbaycan (Azerbaijani)', nativeName: 'Azərbaycan' },
  { code: 'eu', label: '巴斯克语 · Euskara (Basque)', nativeName: 'Euskara' },
  { code: 'be', label: '白俄罗斯语 · Беларуская (Belarusian)', nativeName: 'Беларуская' },
  { code: 'bn', label: '孟加拉语 · বাংলা (Bengali)', nativeName: 'বাংলা' },
  { code: 'bg', label: '保加利亚语 · Български (Bulgarian)', nativeName: 'Български' },
  { code: 'my', label: '缅甸语 · မြန်မာ (Burmese)', nativeName: 'မြန်မာ' },
  { code: 'ca', label: '加泰罗尼亚语 · Català (Catalan)', nativeName: 'Català' },
  { code: 'cs', label: '捷克语 · Čeština (Czech)', nativeName: 'Čeština' },
  { code: 'da', label: '丹麦语 · Dansk (Danish)', nativeName: 'Dansk' },
  { code: 'nl', label: '荷兰语 · Nederlands (Dutch)', nativeName: 'Nederlands' },
  { code: 'et', label: '爱沙尼亚语 · Eesti (Estonian)', nativeName: 'Eesti' },
  { code: 'fil', label: '菲律宾语 · Filipino (Tagalog)', nativeName: 'Filipino' },
  { code: 'fi', label: '芬兰语 · Suomi (Finnish)', nativeName: 'Suomi' },
  { code: 'gl', label: '加利西亚语 · Galego (Galician)', nativeName: 'Galego' },
  { code: 'ka', label: '格鲁吉亚语 · ქართული (Georgian)', nativeName: 'ქართული' },
  { code: 'el', label: '希腊语 · Ελληνικά (Greek)', nativeName: 'Ελληνικά' },
  { code: 'gu', label: '古吉拉特语 · ગુજરાતી (Gujarati)', nativeName: 'ગુજરાતી' },
  { code: 'ha', label: '豪萨语 · Hausa', nativeName: 'Hausa' },
  { code: 'he', label: '希伯来语 · עברית (Hebrew)', nativeName: 'עברית' },
  { code: 'hi', label: '印地语 · हिन्दी (Hindi)', nativeName: 'हिन्दी' },
  { code: 'hu', label: '匈牙利语 · Magyar (Hungarian)', nativeName: 'Magyar' },
  { code: 'is', label: '冰岛语 · Íslenska (Icelandic)', nativeName: 'Íslenska' },
  { code: 'id', label: '印尼语 · Bahasa Indonesia', nativeName: 'Bahasa Indonesia' },
  { code: 'jv', label: '爪哇语 · Basa Jawa (Javanese)', nativeName: 'Basa Jawa' },
  { code: 'kn', label: '卡纳达语 · ಕನ್ನಡ (Kannada)', nativeName: 'ಕನ್ನಡ' },
  { code: 'kk', label: '哈萨克语 · Қазақ тілі (Kazakh)', nativeName: 'Қазақ тілі' },
  { code: 'km', label: '高棉语（柬埔寨） · ខ្មែរ (Khmer)', nativeName: 'ខ្មែរ' },
  { code: 'rw', label: '卢旺达语 · Kinyarwanda', nativeName: 'Kinyarwanda' },
  { code: 'lo', label: '老挝语 · ລາວ (Lao)', nativeName: 'ລາວ' },
  { code: 'lv', label: '拉脱维亚语 · Latviešu (Latvian)', nativeName: 'Latviešu' },
  { code: 'lt', label: '立陶宛语 · Lietuvių (Lithuanian)', nativeName: 'Lietuvių' },
  { code: 'mk', label: '马其顿语 · Македонски (Macedonian)', nativeName: 'Македонски' },
  { code: 'ms', label: '马来语 · Bahasa Melayu (Malay)', nativeName: 'Bahasa Melayu' },
  { code: 'ml', label: '马拉雅拉姆语 · മലയാളം (Malayalam)', nativeName: 'മലയാളം' },
  { code: 'mr', label: '马拉地语 · मराठी (Marathi)', nativeName: 'मराठी' },
  { code: 'mn', label: '蒙古语 · Монгол (Mongolian)', nativeName: 'Монгол' },
  { code: 'ne', label: '尼泊尔语 · नेपाली (Nepali)', nativeName: 'नेपाली' },
  { code: 'no', label: '挪威语 · Norsk (Norwegian)', nativeName: 'Norsk' },
  { code: 'fa', label: '波斯语 · فارسی (Persian)', nativeName: 'فارسی' },
  { code: 'pl', label: '波兰语 · Polski (Polish)', nativeName: 'Polski' },
  { code: 'pt-PT', label: '葡萄牙语（欧洲） · Português (Portugal)', nativeName: 'Português (PT)' },
  { code: 'pa', label: '旁遮普语 · ਪੰਜਾਬੀ (Punjabi)', nativeName: 'ਪੰਜਾਬੀ' },
  { code: 'ro', label: '罗马尼亚语 · Română (Romanian)', nativeName: 'Română' },
  { code: 'sr', label: '塞尔维亚语 · Српски (Serbian)', nativeName: 'Српски' },
  { code: 'sd', label: '信德语 · سنڌي (Sindhi)', nativeName: 'سنڌي' },
  { code: 'si', label: '僧伽罗语 · සිංහල (Sinhala)', nativeName: 'සිංහල' },
  { code: 'sk', label: '斯洛伐克语 · Slovenčina (Slovak)', nativeName: 'Slovenčina' },
  { code: 'sl', label: '斯洛文尼亚语 · Slovenščina (Slovenian)', nativeName: 'Slovenščina' },
  { code: 'su', label: '巽他语 · Basa Sunda (Sundanese)', nativeName: 'Basa Sunda' },
  { code: 'sw', label: '斯瓦希里语 · Kiswahili (Swahili)', nativeName: 'Kiswahili' },
  { code: 'sv', label: '瑞典语 · Svenska (Swedish)', nativeName: 'Svenska' },
  { code: 'ta', label: '泰米尔语 · தமிழ் (Tamil)', nativeName: 'தமிழ்' },
  { code: 'te', label: '泰卢固语 · తెలుగు (Telugu)', nativeName: 'తెలుగు' },
  { code: 'tr', label: '土耳其语 · Türkçe (Turkish)', nativeName: 'Türkçe' },
  { code: 'uk', label: '乌克兰语 · Українська (Ukrainian)', nativeName: 'Українська' },
  { code: 'ur', label: '乌尔都语 · اردو (Urdu)', nativeName: 'اردو' },
  { code: 'uz', label: '乌兹别克语 · Oʻzbek (Uzbek)', nativeName: 'Oʻzbek' },
  { code: 'zu', label: '祖鲁语 · isiZulu (Zulu)', nativeName: 'isiZulu' },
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
      type: 'relay-text-request';
      entry: Omit<TranscriptEntry, 'speaker'>;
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
  speakerEchoGuard: boolean;
  monitorOwnTranslation: boolean;
  echoTargetLanguage: boolean;
}
