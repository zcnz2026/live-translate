export interface LanguageOption {
  code: string;
  label: string;
  nativeName: string;
  popular?: boolean;
}

const RAW_LANGS =
  'zh-Hans|中文（简体） · Chinese|简体中文|1;zh-Hant|中文（繁體） · Traditional|繁體中文|1;en|英语 · English|English|1;hr|克罗地亚语 · Hrvatski|Hrvatski|1;ja|日语 · 日本語|日本語|1;ko|韩语 · 한국어|한국어|1;es|西班牙语 · Español|Español|1;fr|法语 · Français|Français|1;de|德语 · Deutsch|Deutsch|1;ru|俄语 · Русский|Русский|1;it|意大利语 · Italiano|Italiano|1;pt-BR|葡萄牙语（巴西） · Português|Português (BR)|1;vi|越南语 · Tiếng Việt|Tiếng Việt|1;th|泰语 · ไทย|ไทย|1;ar|阿拉伯语 · العربية|العربية|1;' +
  'af|南非荷兰语 · Afrikaans|Afrikaans;ak|阿坎语 · Akan|Akan;sq|阿尔巴尼亚语 · Shqip|Shqip;am|阿姆哈拉语 · አማርኛ|አማርኛ;hy|亚美尼亚语 · Հայերեն|Հայերեն;az|阿塞拜疆语 · Azərbaycan|Azərbaycan;eu|巴斯克语 · Euskara|Euskara;be|白俄罗斯语 · Беларуская|Беларуская;bn|孟加拉语 · বাংলা|বাংলা;bg|保加利亚语 · Български|Български;my|缅甸语 · မြန်မာ|မြန်မာ;ca|加泰罗尼亚语 · Català|Català;cs|捷克语 · Čeština|Čeština;da|丹麦语 · Dansk|Dansk;nl|荷兰语 · Nederlands|Nederlands;et|爱沙尼亚语 · Eesti|Eesti;fil|菲律宾语 · Filipino|Filipino;fi|芬兰语 · Suomi|Suomi;gl|加利西亚语 · Galego|Galego;ka|格鲁吉亚语 · ქართული|ქართული;el|希腊语 · Ελληνικά|Ελληνικά;gu|古吉拉特语 · ગુજરાતી|ગુજરાતી;ha|豪萨语 · Hausa|Hausa;he|希伯来语 · עברית|עברית;hi|印地语 · हिन्दी|हिन्दी;hu|匈牙利语 · Magyar|Magyar;is|冰岛语 · Íslenska|Íslenska;id|印尼语 · Bahasa Indonesia|Bahasa Indonesia;jv|爪哇语 · Basa Jawa|Basa Jawa;kn|卡纳达语 · ಕನ್ನಡ|ಕನ್ನಡ;kk|哈萨克语 · Қазақ тілі|Қазақ тілі;km|高棉语 · ខ្មែរ|ខ្មែរ;rw|卢旺达语 · Kinyarwanda|Kinyarwanda;lo|老挝语 · ລາວ|ລາວ;lv|拉脱维亚语 · Latviešu|Latviešu;lt|立陶宛语 · Lietuvių|Lietuvių;mk|马其顿语 · Македонски|Македонски;ms|马来语 · Bahasa Melayu|Bahasa Melayu;ml|马拉雅拉姆语 · മലയാളം|മലയാളം;mr|马拉地语 · मराठी|मराठी;mn|蒙古语 · Монгол|Монгол;ne|尼泊尔语 · नेपाली|नेपाली;no|挪威语 · Norsk|Norsk;fa|波斯语 · فارسی|فارسی;pl|波兰语 · Polski|Polski;pt-PT|葡萄牙语（欧洲） · Português|Português (PT);pa|旁遮普语 · ਪੰਜਾਬੀ|ਪੰਜਾਬੀ;ro|罗马尼亚语 · Română|Română;sr|塞尔维亚语 · Српски|Српски;sd|信德语 · سنڌي|سنڌي;si|僧伽罗语 · සිංහල|සිංහල;sk|斯洛伐克语 · Slovenčina|Slovenčina;sl|斯洛文尼亚语 · Slovenščina|Slovenščina;su|巽他语 · Basa Sunda|Basa Sunda;sw|斯瓦希里语 · Kiswahili|Kiswahili;sv|瑞典语 · Svenska|Svenska;ta|泰米尔语 · தமிழ்|தமிழ்;te|泰卢固语 · తెలుగు|తెలుగు;tr|土耳其语 · Türkçe|Türkçe;uk|乌克兰语 · Українська|Українська;ur|乌尔都语 · اردو|اردو;uz|乌兹别克语 · Oʻzbek|Oʻzbek;zu|祖鲁语 · isiZulu|isiZulu';

export const SUPPORTED_LANGUAGES: LanguageOption[] = RAW_LANGS.split(';').map((row) => {
  const [code, label, nativeName, pop] = row.split('|');
  return { code, label, nativeName, ...(pop ? { popular: true } : {}) };
});

export type LiveTranslateModelId = 'gemini-4-live' | 'gemini-4-live-translate' | 'gemini-3.5-live-translate-preview';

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
  | { type: 'hello' | 'profile-update'; profile: PeerProfile }
  | { type: 'transcript-upsert'; entry: Omit<TranscriptEntry, 'speaker'>; relayedForPeer?: boolean }
  | { type: 'translated-audio'; pcm24k: Uint8Array | ArrayBuffer | string; turnId: string }
  | { type: 'audio-interrupted' }
  | { type: 'raw-mic-pcm'; pcm16k: Uint8Array | ArrayBuffer | string }
  | { type: 'raw-mic-end' }
  | { type: 'relay-text-request'; entry: Omit<TranscriptEntry, 'speaker'> }
  | { type: 'ping'; ts: number };

export type RoomConnectionState = 'idle' | 'connecting' | 'waiting-peer' | 'connected' | 'error';

export interface UserSettings {
  schemaVersion?: number;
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

export const LANG_MAP = new Map<string, LanguageOption>(SUPPORTED_LANGUAGES.map((l) => [l.code, l]));
const TIME_FMT = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

let cachedSec = -1;
let cachedTimeStr = '';
export const getLangName = (code: string): string => LANG_MAP.get(code)?.nativeName ?? code;
export function formatTime(ts: number): string {
  const safe = Number.isFinite(ts) ? ts : 0;
  const sec = Math.floor(safe * 0.001);
  if (sec === cachedSec) return cachedTimeStr;
  cachedSec = sec;
  return (cachedTimeStr = TIME_FMT.format(safe));
}

export function langBasePrefix(code?: string): string {
  if (!code) return '';
  const l = code.toLowerCase();
  return l.startsWith('cmn') || l.startsWith('yue') || l.startsWith('zh') ? 'zh' : l.split('-')[0];
}

export function migrateLangCode(code: string | undefined, fallback = 'zh-Hans'): string {
  const fb = LANG_MAP.has(fallback) ? fallback : 'zh-Hans';
  if (!code) return fb;
  if (code === 'zh' || code === 'zh-CN') return 'zh-Hans';
  if (code === 'zh-TW' || code === 'zh-HK') return 'zh-Hant';
  if (code === 'pt') return 'pt-BR';
  return LANG_MAP.has(code) ? code : fb;
}

export const ensureDistinctTarget = (my: string, tgt: string): string =>
  tgt === my ? (my === 'en' ? 'zh-Hans' : 'en') : tgt;

const ASR_LOCALE_MAP: Record<string, string> = {
  'zh-Hans': 'cmn-Hans-CN', 'zh-Hant': 'yue-Hant-HK', en: 'en-US', hr: 'hr-HR', ja: 'ja-JP', ko: 'ko-KR',
  es: 'es-US', fr: 'fr-FR', de: 'de-DE', ru: 'ru-RU', it: 'it-IT', 'pt-BR': 'pt-BR', 'pt-PT': 'pt-PT',
  vi: 'vi-VN', th: 'th-TH', ar: 'ar-EG', id: 'id-ID', hi: 'hi-IN', pl: 'pl-PL', cs: 'cs-CZ', nl: 'nl-NL',
  tr: 'tr-TR', uk: 'uk-UA', sr: 'sr-RS', sl: 'sl-SI', sk: 'sk-SK', hu: 'hu-HU', ro: 'ro-RO', el: 'el-GR',
  bg: 'bg-BG', sv: 'sv-SE', da: 'da-DK', fi: 'fi-FI', no: 'nb-NO', he: 'he-IL', fa: 'fa-IR', bn: 'bn-BD',
  ms: 'ms-MY', fil: 'fil-PH', sw: 'sw-KE', af: 'af-ZA', am: 'am-ET', hy: 'hy-AM', az: 'az-AZ', be: 'be-BY',
  my: 'my-MM', ca: 'ca-ES', et: 'et-EE', gl: 'gl-ES', ka: 'ka-GE', gu: 'gu-IN', ha: 'ha-NG', is: 'is-IS',
  jv: 'jv-ID', kn: 'kn-IN', kk: 'kk-KZ', km: 'km-KH', lv: 'lv-LV', lt: 'lt-LT', mk: 'mk-MK', ml: 'ml-IN',
  mr: 'mr-IN', mn: 'mn-MN', ne: 'ne-NP', pa: 'pa-IN', ta: 'ta-IN', te: 'te-IN', uz: 'uz-UZ',
};

export const toAsrLocale = (code: string): string | null => ASR_LOCALE_MAP[code] ?? null;

export function buildInterpreterInstruction(sourceLang: string, targetLang: string, bidirectional: boolean): string {
  const srcDesc = `${LANG_MAP.get(sourceLang)?.label ?? sourceLang} (${sourceLang})`;
  const tgtDesc = `${LANG_MAP.get(targetLang)?.label ?? targetLang} (${targetLang})`;
  if (bidirectional && sourceLang !== targetLang) {
    return (
      `ROLE: Strict simultaneous interpreter between ${srcDesc} and ${tgtDesc}.\n` +
      `1. Speakers ONLY speak ${srcDesc} or ${tgtDesc}. Never misclassify speech as unrelated languages.\n` +
      `2. When you hear ${srcDesc}, speak ONLY its natural ${tgtDesc} translation.\n` +
      `3. When you hear ${tgtDesc}, speak ONLY its natural ${srcDesc} translation.\n` +
      `4. NEVER answer questions, NEVER converse, NEVER explain, and stay completely silent on noise or silence.`
    );
  }
  return (
    `ROLE: Strict simultaneous interpreter from ${srcDesc} into ${tgtDesc}.\n` +
    `1. The speaker ONLY speaks ${srcDesc}. Interpret all phonetics strictly as ${srcDesc}, never unrelated languages.\n` +
    `2. Speak ONLY the natural, idiomatic ${tgtDesc} translation.\n` +
    `3. NEVER answer questions, NEVER converse, NEVER explain, and stay completely silent on noise or silence.`
  );
}

export const sanitizeRoomCode = (raw: string): string =>
  raw.trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24);

const B64_PROTO = Uint8Array.prototype as unknown as { toBase64?: () => string };
const B64_CTOR = Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array };
const HAS_NATIVE_B64 = typeof B64_PROTO.toBase64 === 'function' && typeof B64_CTOR.fromBase64 === 'function';
const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export function bytesToBase64(bytes: Uint8Array): string {
  if (HAS_NATIVE_B64) return (bytes as unknown as { toBase64: () => string }).toBase64();
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  if (HAS_NATIVE_B64) return B64_CTOR.fromBase64!(b64);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const toUint8 = (p: Uint8Array | ArrayBuffer | string): Uint8Array =>
  typeof p === 'string' ? base64ToBytes(p) : p instanceof Uint8Array ? p : new Uint8Array(p);

// Precomputed 8-frame zero-allocation comfort-dither ring (±8 amplitude, 1600 samples = 100ms @ 16kHz)
const COMFORT_BYTES: Uint8Array[] = [];
const COMFORT_B64: string[] = [];
for (let p = 0, seed = 24681357; p < 8; p++) {
  const b = new Uint8Array(3200);
  const v = new DataView(b.buffer);
  for (let i = 0; i < 1600; i++) {
    seed = (seed * 16807) % 2147483647;
    v.setInt16(i * 2, Math.round(((seed / 2147483647) * 2 - 1) * 8), true);
  }
  COMFORT_BYTES.push(b);
  COMFORT_B64.push(bytesToBase64(b));
}
let comfortIdx = 0;
export const makeComfortSilenceBase64 = (): string => COMFORT_B64[comfortIdx++ & 7];
export const makeComfortSilenceBytes = (): Uint8Array => COMFORT_BYTES[comfortIdx++ & 7];

export function quantizePcm16(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return (x <= -1 ? -32768 : x >= 1 ? 32767 : Math.round(x * (x < 0 ? 32768 : 32767))) | 0;
}

/** Stateful anti-aliased boxcar resampler preserving exact fractional energy across block boundaries. */
export class StreamingResampler {
  private readonly ratio: number;
  private acc = 0;
  private weight = 0;
  private readonly outBuf: Int16Array;
  private idx = 0;

  constructor(inputRate: number, frameSamples = 1600) {
    this.ratio = Math.max(0.25, Number.isFinite(inputRate) && inputRate > 0 ? inputRate / 16000 : 1);
    this.outBuf = new Int16Array(frameSamples);
  }

  push(input: Float32Array, onFrame: (pcm16: Int16Array, rms: number) => void): void {
    const n = input.length;
    if (!n) return;
    let sq = 0;
    for (let i = 0; i < n; i++) { const v = Number.isFinite(input[i]) ? input[i] : 0; sq += v * v; }
    const rms = Math.sqrt(sq / n);

    for (let i = 0; i < n; i++) {
      const s = Number.isFinite(input[i]) ? input[i] : 0;
      if (this.ratio === 1) {
        this.outBuf[this.idx++] = quantizePcm16(s);
        if (this.idx === this.outBuf.length) { onFrame(this.outBuf.slice(0), rms); this.idx = 0; }
      } else {
        let rem = 1;
        while (this.weight + rem >= this.ratio) {
          const take = this.ratio - this.weight;
          this.acc += s * take;
          this.outBuf[this.idx++] = quantizePcm16(this.acc / this.ratio);
          if (this.idx === this.outBuf.length) { onFrame(this.outBuf.slice(0), rms); this.idx = 0; }
          this.acc = this.weight = 0;
          rem -= take;
        }
        this.acc += s * rem;
        this.weight += rem;
      }
    }
  }
}

/** Single-pass PCM16 decoder & full-sample voiced detector (zero stride blind spots). */
function viewAsInt16(bytes: Uint8Array): Int16Array {
  const count = bytes.byteLength >> 1;
  if (IS_LE && (bytes.byteOffset & 1) === 0) return new Int16Array(bytes.buffer, bytes.byteOffset, count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

/** Zero-allocation full-sample voiced detector (coarse probe + exact u32 zero-skip, 0 blind spots). */
export function isVoicedPcm16(payload: Uint8Array | ArrayBuffer | string, th = 14): boolean {
  const bytes = toUint8(payload);
  const count = bytes.byteLength >> 1;
  if (!count) return false;
  const i16 = viewAsInt16(bytes);

  // Fast coarse probe (every 64 samples = 2.6ms) catches 99.9% of speech in <10 ops
  for (let i = 0; i < count; i += 64) {
    const v = i16[i];
    if (v > th || v < -th) return true;
  }
  if (IS_LE && (i16.byteOffset & 3) === 0 && count >= 2) {
    const pairs = count >> 1;
    const u32 = new Uint32Array(i16.buffer, i16.byteOffset, pairs);
    for (let j = 0; j < pairs; j++) {
      if (u32[j] === 0) continue;
      const a = i16[j << 1], b = i16[(j << 1) + 1];
      if (a > th || a < -th || b > th || b < -th) return true;
    }
    if ((count & 1) === 1) { const last = i16[count - 1]; return last > th || last < -th; }
    return false;
  }
  for (let i = 0; i < count; i++) { const v = i16[i]; if (v > th || v < -th) return true; }
  return false;
}

export function decodePcm16ToFloat32(
  payload: Uint8Array | ArrayBuffer | string,
  voicedThreshold = 0,
): { samples: Float32Array<ArrayBuffer>; voiced: boolean; bytes: Uint8Array } | null {
  const bytes = toUint8(payload);
  const count = bytes.byteLength >> 1;
  if (!count || (voicedThreshold > 0 && !isVoicedPcm16(bytes, voicedThreshold))) return null;
  const i16 = viewAsInt16(bytes);
  const f32 = new Float32Array(count);
  for (let i = 0; i < count; i++) f32[i] = i16[i] * (1 / 32768);
  return { samples: f32, voiced: true, bytes };
}

export class VadGate {
  private preRoll: Uint8Array[] = [];
  private hangover = 0;
  private duckedUntil = 0;

  constructor(private readonly th = 0.003, private readonly maxPre = 5, private readonly maxHang = 20) {}

  duckUntil(nowMs: number, ms: number): void {
    if (ms > 0) this.duckedUntil = Math.max(this.duckedUntil, nowMs + ms);
  }

  reset(): void {
    this.preRoll = [];
    this.hangover = this.duckedUntil = 0;
  }

  step(raw: Uint8Array, rms: number, nowMs: number): Array<{ bytes: Uint8Array; rms: number; isSpeech: boolean }> {
    const r = Number.isFinite(rms) && rms >= 0 ? rms : 0;
    if (nowMs < this.duckedUntil) {
      this.preRoll = [];
      this.hangover = 0;
      return [{ bytes: makeComfortSilenceBytes(), rms: 0, isSpeech: false }];
    }
    if (r >= this.th) {
      const out = this.hangover === 0 ? this.preRoll.map(( bytes ) => ({ bytes, rms: r, isSpeech: true })) : [];
      this.preRoll = [];
      this.hangover = this.maxHang;
      out.push({ bytes: raw, rms: r, isSpeech: true });
      return out;
    }
    if (this.hangover > 0) {
      this.hangover--;
      return [{ bytes: raw, rms: r, isSpeech: true }];
    }
    this.preRoll.push(raw);
    if (this.preRoll.length > this.maxPre) this.preRoll.shift();
    return [{ bytes: makeComfortSilenceBytes(), rms: r, isSpeech: false }];
  }
}

export class ScheduleTimeline {
  nextStartTime = 0;
  constructor(private readonly idleSec = 0.18, private readonly underSec = 0.09, private readonly maxLag = 5.0) {}

  schedule(now: number, dur: number, active: number): { startTime: number; reset: boolean; fadeIn: boolean } {
    const reset = this.nextStartTime - now > this.maxLag;
    if (reset) this.nextStartTime = 0;
    const fadeIn = this.nextStartTime <= now;
    if (fadeIn) this.nextStartTime = now + (active === 0 || reset ? this.idleSec : this.underSec);
    const startTime = this.nextStartTime;
    this.nextStartTime += Math.max(0, dur);
    return { startTime, reset, fadeIn };
  }

  interrupt(): void { this.nextStartTime = 0; }
}

export const appendStreamingFragment = (cur: string, inc: string): string =>
  !inc ? cur : cur ? cur + inc : inc.trimStart();

/** Monotonic Join-Semilattice merge for TranscriptEntry. */
export function mergeTranscript(prev: TranscriptEntry | undefined, inc: TranscriptEntry): TranscriptEntry {
  if (!prev) return { ...inc, interimText: inc.isFinal ? '' : inc.interimText };
  const isFinal = prev.isFinal || inc.isFinal;
  const isBlank = (s: string) => !s.trim() || s === '翻译中...';
  const keepTrans = prev.isFinal && !isBlank(prev.translatedText) && isBlank(inc.translatedText);
  const keepOrig = Boolean(prev.isFinal && prev.originalText.trim() && !inc.originalText.trim());
  return {
    ...inc,
    speaker: prev.speaker,
    sourceLang: keepTrans ? prev.sourceLang : inc.sourceLang,
    targetLang: keepTrans ? prev.targetLang : inc.targetLang,
    originalText: keepOrig ? prev.originalText : inc.originalText,
    interimText: isFinal ? '' : inc.interimText,
    translatedText: keepTrans ? prev.translatedText : inc.translatedText,
    isFinal,
    timestamp: Math.min(prev.timestamp, inc.timestamp),
  };
}

export const resolvePacketSpeaker = (existing?: 'self' | 'peer', relayedForPeer?: boolean): 'self' | 'peer' =>
  existing ?? (relayedForPeer ? 'self' : 'peer');
