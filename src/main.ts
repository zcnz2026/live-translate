import './style.css';
import { MicPcmStreamer, Pcm24kPlayer, makeComfortSilenceBase64 } from './audio';
import { GeminiLiveTranslator, translateTextMessage } from './gemini-live';
import { BilingualPeerRoom, sanitizeRoomCode } from './room';
import {
  SUPPORTED_LANGUAGES,
  type LiveTranslateModelId,
  type PeerProfile,
  type RoomConnectionState,
  type RoomPacket,
  type TranscriptEntry,
  type UserSettings,
} from './types';

const STORAGE_KEY = 'live_translate_v4_settings';

function generateRoomCode(): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let out = '';
  const values = crypto.getRandomValues(new Uint8Array(6));
  for (const v of values) {
    out += chars[v % chars.length];
  }
  return out;
}

function migrateLangCode(code: string | undefined, fallback: string): string {
  if (!code) return fallback;
  if (code === 'zh') return 'zh-Hans';
  if (code === 'pt') return 'pt-BR';
  const exists = SUPPORTED_LANGUAGES.some((item) => item.code === code);
  return exists ? code : fallback;
}

function detectDefaultLang(): string {
  const nav = (navigator.language || 'zh-Hans').toLowerCase();
  if (nav.startsWith('zh-tw') || nav.startsWith('zh-hk') || nav.startsWith('zh-hant')) {
    return 'zh-Hant';
  }
  if (nav.startsWith('zh')) {
    return 'zh-Hans';
  }
  const matched = SUPPORTED_LANGUAGES.find((item) => nav.startsWith(item.code.toLowerCase()));
  return matched ? matched.code : 'zh-Hans';
}

function loadSettings(): UserSettings {
  const defaultMyLang = detectDefaultLang();
  const fallback: UserSettings = {
    apiKey: '',
    displayName: defaultMyLang.startsWith('zh') ? '说话人 A' : 'Speaker A',
    myLang: defaultMyLang,
    soloTargetLang: defaultMyLang === 'en' ? 'zh-Hans' : 'en',
    model: 'gemini-4-live-translate',
    playTranslatedAudio: true,
    speakerEchoGuard: false,
    monitorOwnTranslation: false,
    echoTargetLanguage: false,
  };

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    const myLang = migrateLangCode(parsed.myLang, fallback.myLang);
    const soloTargetLang = migrateLangCode(parsed.soloTargetLang, fallback.soloTargetLang);
    return {
      ...fallback,
      ...parsed,
      myLang,
      soloTargetLang: soloTargetLang === myLang ? (myLang === 'en' ? 'zh-Hans' : 'en') : soloTargetLang,
      model:
        parsed.model === 'gemini-3.5-live-translate-preview'
          ? 'gemini-3.5-live-translate-preview'
          : 'gemini-4-live-translate',
    };
  } catch {
    return fallback;
  }
}

function saveSettings(settings: UserSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

function getLangName(code: string): string {
  return SUPPORTED_LANGUAGES.find((l) => l.code === code)?.nativeName || code;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function langBasePrefix(code: string): string {
  const lower = code.toLowerCase();
  if (lower.startsWith('cmn') || lower.startsWith('yue') || lower.startsWith('zh')) {
    return 'zh';
  }
  return lower.split('-')[0];
}

function speakTextFallback(text: string, langCode: string, onDurationEstimate?: (ms: number) => void): void {
  if (!('speechSynthesis' in window) || !text.trim()) return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = langCode === 'zh-Hans' ? 'zh-CN' : langCode === 'zh-Hant' ? 'zh-TW' : langCode;
    const estMs = Math.min(8000, Math.max(1200, text.length * 180));
    onDurationEstimate?.(estMs);
    window.speechSynthesis.speak(utter);
  } catch {
    // Ignore speechSynthesis errors
  }
}

// Safari / pre-Chrome-134 fallback for <dialog closedby="any">
function installDialogLightDismissFallback(dialog: HTMLDialogElement): void {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    const isOutside = (e: PointerEvent): boolean => {
      const rect = dialog.getBoundingClientRect();
      return (
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      );
    };
    dialog.addEventListener('pointerdown', (e) => {
      if (e.target === dialog) {
        pressedOutside = isOutside(e);
      } else {
        pressedOutside = false;
      }
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && e.target === dialog && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    });
  }
}

// State
let settings = loadSettings();
let roomState: RoomConnectionState = 'idle';
let roomRole: 'host' | 'guest' | null = null;
let peerProfile: PeerProfile | null = null;
let micActive = false;
let relayModeActive = false;
let peerRelayConnectPromise: Promise<void> | null = null;
let peerRelayClockTimer: number | null = null;
let lastPeerMicPacketTs = 0;
const processedReverseTurns = new Set<string>();

const transcripts = new Map<string, TranscriptEntry>();

// DOM references
const connectionSummaryEl = document.getElementById('connection-summary') as HTMLParagraphElement;
const copyInviteBtn = document.getElementById('copy-invite-btn') as HTMLButtonElement;
const exportTranscriptBtn = document.getElementById('export-transcript-btn') as HTMLButtonElement;
const openSettingsBtn = document.getElementById('open-settings-btn') as HTMLButtonElement;

const roomForm = document.getElementById('room-form') as HTMLFormElement;
const roomCodeInput = document.getElementById('room-code-input') as HTMLInputElement;
const randomRoomBtn = document.getElementById('random-room-btn') as HTMLButtonElement;
const myLangSelect = document.getElementById('my-lang-select') as HTMLSelectElement;
const targetLangSelect = document.getElementById('target-lang-select') as HTMLSelectElement;
const swapLangBtn = document.getElementById('swap-lang-btn') as HTMLButtonElement;
const targetLangLabel = document.getElementById('target-lang-label') as HTMLLabelElement;
const targetLangHint = document.getElementById('target-lang-hint') as HTMLSpanElement;
const joinRoomBtn = document.getElementById('join-room-btn') as HTMLButtonElement;
const leaveRoomBtn = document.getElementById('leave-room-btn') as HTMLButtonElement;

const engineStatusEl = document.getElementById('engine-status') as HTMLParagraphElement;
const errorBannerEl = document.getElementById('error-banner') as HTMLDivElement;
const transcriptListEl = document.getElementById('transcript-list') as HTMLDivElement;
const emptyStateEl = document.getElementById('empty-state') as HTMLDivElement;

const toggleMicBtn = document.getElementById('toggle-mic-btn') as HTMLButtonElement;
const micBtnLabel = document.getElementById('mic-btn-label') as HTMLSpanElement;
const micMeterFill = document.getElementById('mic-meter-fill') as HTMLSpanElement;
const playPeerAudioToggle = document.getElementById('play-peer-audio-toggle') as HTMLInputElement;
const echoGuardToggle = document.getElementById('echo-guard-toggle') as HTMLInputElement;
const monitorSelfToggle = document.getElementById('monitor-self-toggle') as HTMLInputElement;
const clearTranscriptBtn = document.getElementById('clear-transcript-btn') as HTMLButtonElement;

const chatForm = document.getElementById('chat-form') as HTMLFormElement;
const chatInput = document.getElementById('chat-input') as HTMLInputElement;
const sendChatBtn = document.getElementById('send-chat-btn') as HTMLButtonElement;

const settingsDialog = document.getElementById('settings-dialog') as HTMLDialogElement;
const settingsForm = document.getElementById('settings-form') as HTMLFormElement;
const closeSettingsBtn = document.getElementById('close-settings-btn') as HTMLButtonElement;
const apiKeyInput = document.getElementById('api-key-input') as HTMLInputElement;
const toggleApiKeyBtn = document.getElementById('toggle-api-key-btn') as HTMLButtonElement;
const displayNameInput = document.getElementById('display-name-input') as HTMLInputElement;
const modelSelect = document.getElementById('model-select') as HTMLSelectElement;
const echoTargetToggle = document.getElementById('echo-target-toggle') as HTMLInputElement;
const clearKeyBtn = document.getElementById('clear-key-btn') as HTMLButtonElement;

// Audio & Gemini instances
const micStreamer = new MicPcmStreamer();
const audioPlayer = new Pcm24kPlayer();
audioPlayer.setMuted(!settings.playTranslatedAudio);

function currentEffectiveTargetLang(): string {
  if (peerProfile) {
    return peerProfile.lang;
  }
  return settings.soloTargetLang;
}

function buildLocalProfile(): PeerProfile {
  return {
    name: settings.displayName,
    lang: settings.myLang,
    hasApiKey: Boolean(settings.apiKey.trim()),
    micActive,
  };
}

function showError(msg: string | null): void {
  if (!msg) {
    errorBannerEl.hidden = true;
    errorBannerEl.textContent = '';
    return;
  }
  errorBannerEl.textContent = msg;
  errorBannerEl.hidden = false;
}

function playAudioChunkWithEchoGuard(pcm24kBase64: string): void {
  if (!settings.playTranslatedAudio) return;
  const remainingMs = audioPlayer.enqueuePcm24kBase64(pcm24kBase64);
  if (settings.speakerEchoGuard && remainingMs > 0) {
    // Optional half-duplex echo guard when using loud external speakers without AEC
    micStreamer.duckForMs(remainingMs + 260);
  }
}

function upsertTranscriptDom(entry: TranscriptEntry): void {
  transcripts.set(entry.id, entry);
  emptyStateEl.hidden = transcripts.size > 0;

  let itemEl = document.getElementById(`entry-${entry.id}`) as HTMLElement | null;
  const shouldStickBottom =
    transcriptListEl.scrollHeight - transcriptListEl.scrollTop - transcriptListEl.clientHeight < 96;

  if (!itemEl) {
    itemEl = document.createElement('article');
    itemEl.id = `entry-${entry.id}`;
    itemEl.className = 'turn-item';

    const metaP = document.createElement('p');
    metaP.className = 'turn-meta';
    const transP = document.createElement('p');
    transP.className = 'turn-translated';
    const origP = document.createElement('p');
    origP.className = 'turn-original';

    itemEl.append(metaP, transP, origP);
    transcriptListEl.appendChild(itemEl);
  }

  itemEl.dataset.speaker = entry.speaker;
  itemEl.dataset.streaming = entry.isFinal ? 'false' : 'true';

  const [metaP, transP, origP] = itemEl.children as unknown as [
    HTMLParagraphElement,
    HTMLParagraphElement,
    HTMLParagraphElement,
  ];

  const who = entry.speaker === 'self' ? `${entry.speakerName}（我）` : entry.speakerName;
  const langPair = `${getLangName(entry.sourceLang)} -> ${getLangName(entry.targetLang)}`;
  const liveTag = entry.isFinal ? formatTime(entry.timestamp) : '同传进行中...';
  metaP.textContent = `${who} · ${langPair} · ${liveTag}`;

  const rawOrig = (entry.originalText + (entry.interimText ? ` ${entry.interimText}` : '')).trim();
  const rawTrans = entry.translatedText.trim();

  transP.textContent = rawTrans || (entry.isFinal ? rawOrig : '正在生成译文...');
  origP.textContent = rawOrig ? `原文：${rawOrig}` : '正在识别语音...';

  if (shouldStickBottom) {
    transcriptListEl.scrollTop = transcriptListEl.scrollHeight;
  }
}

async function handleSmartTranscriptRepair(
  partial: Omit<TranscriptEntry, 'speaker'>,
  detectedInputLang: string | undefined,
  speaker: 'self' | 'peer',
): Promise<void> {
  if (!partial.isFinal || !settings.apiKey.trim() || processedReverseTurns.has(partial.id)) {
    return;
  }

  const orig = partial.originalText.trim();
  const trans = partial.translatedText.trim();
  if (!orig) return;

  const srcBase = langBasePrefix(partial.sourceLang);
  const tgtBase = langBasePrefix(partial.targetLang);

  // Case A: User spoke in the TARGET language (e.g. spoke English while direction was 中文 -> English).
  // Because echoTargetLanguage is false, Live Translate leaves translatedText empty.
  // Automatically translate back into sourceLang so face-to-face / solo testing works bidirectionally!
  if (!trans && detectedInputLang && detectedInputLang === tgtBase && srcBase !== tgtBase) {
    processedReverseTurns.add(partial.id);
    try {
      const reverseTranslated = await translateTextMessage({
        apiKey: settings.apiKey,
        text: orig,
        sourceLang: partial.targetLang,
        targetLang: partial.sourceLang,
      });
      const repaired: Omit<TranscriptEntry, 'speaker'> = {
        ...partial,
        sourceLang: partial.targetLang,
        targetLang: partial.sourceLang,
        translatedText: reverseTranslated,
        isFinal: true,
      };
      upsertTranscriptDom({ ...repaired, speaker });
      room.send({ type: 'transcript-upsert', entry: repaired });

      if (!room.isPeerConnected && settings.playTranslatedAudio) {
        speakTextFallback(reverseTranslated, repaired.targetLang, (estMs) => {
          if (settings.speakerEchoGuard) {
            micStreamer.duckForMs(estMs);
          }
        });
      }
    } catch {
      // Keep original text if fallback fails
    }
    return;
  }

  // Case B: Sidecar inputTranscription guessed an unrelated language script (e.g. 'vi' or 'ja')
  // even though translation audio/text succeeded in targetLang -> repair originalText into sourceLang.
  if (
    trans &&
    detectedInputLang &&
    detectedInputLang !== srcBase &&
    detectedInputLang !== tgtBase
  ) {
    processedReverseTurns.add(partial.id);
    try {
      const repairedOrig = await translateTextMessage({
        apiKey: settings.apiKey,
        text: trans,
        sourceLang: partial.targetLang,
        targetLang: partial.sourceLang,
      });
      const repaired: Omit<TranscriptEntry, 'speaker'> = {
        ...partial,
        originalText: repairedOrig,
        isFinal: true,
      };
      upsertTranscriptDom({ ...repaired, speaker });
      room.send({ type: 'transcript-upsert', entry: repaired });
    } catch {
      // Ignore repair error
    }
  }
}

// Local outbound Gemini Live Translator (translates my mic -> target language)
const localTranslator = new GeminiLiveTranslator({
  onTranscriptUpdate: (partial, detectedInputLang) => {
    // Drop unvoiced unrelated-language noise blips
    if (
      partial.isFinal &&
      !partial.translatedText.trim() &&
      detectedInputLang &&
      detectedInputLang !== langBasePrefix(partial.sourceLang) &&
      detectedInputLang !== langBasePrefix(partial.targetLang)
    ) {
      return;
    }

    upsertTranscriptDom({ ...partial, speaker: 'self' });
    room.send({ type: 'transcript-upsert', entry: partial });
    void handleSmartTranscriptRepair(partial, detectedInputLang, 'self');
  },
  onTranslatedAudio: (pcm24kBase64, turnId) => {
    room.send({ type: 'translated-audio', pcm24kBase64, turnId });
    const shouldPlayLocally = settings.monitorOwnTranslation || !room.isPeerConnected;
    if (shouldPlayLocally) {
      playAudioChunkWithEchoGuard(pcm24kBase64);
    }
  },
  onInterrupted: () => {
    room.send({ type: 'audio-interrupted' });
    if (settings.monitorOwnTranslation || !room.isPeerConnected) {
      audioPlayer.interrupt();
    }
  },
  onStatusChange: (status, detail) => {
    if (status === 'connecting') {
      engineStatusEl.textContent = `正在连接 ${settings.model}...`;
    } else if (status === 'reconnecting') {
      engineStatusEl.textContent = detail || `正在自动重连 ${settings.model}...`;
    } else if (status === 'ready') {
      engineStatusEl.textContent = `实时同传中 (${settings.model}) · ${getLangName(settings.myLang)} -> ${getLangName(currentEffectiveTargetLang())}`;
    } else if (status === 'error') {
      engineStatusEl.textContent = '同传引擎连接失败';
      showError(detail || '请检查 API Key 是否有效以及网络连接状态。');
      void stopMicrophone();
    } else if (!micActive) {
      engineStatusEl.textContent = detail || '待命 · 点击下方“开启同传麦克风”即可边说边译';
    }
  },
});

// Relay translator: when peer has NO API key, our API key translates peer's raw 16kHz mic stream!
const peerRelayTranslator = new GeminiLiveTranslator({
  onTranscriptUpdate: (partial, detectedInputLang) => {
    if (
      partial.isFinal &&
      !partial.translatedText.trim() &&
      detectedInputLang &&
      detectedInputLang !== langBasePrefix(partial.sourceLang) &&
      detectedInputLang !== langBasePrefix(partial.targetLang)
    ) {
      return;
    }

    upsertTranscriptDom({ ...partial, speaker: 'peer' });
    room.send({ type: 'transcript-upsert', entry: partial });
    void handleSmartTranscriptRepair(partial, detectedInputLang, 'peer');
  },
  onTranslatedAudio: (pcm24kBase64) => {
    playAudioChunkWithEchoGuard(pcm24kBase64);
  },
  onInterrupted: () => {
    audioPlayer.interrupt();
  },
  onStatusChange: (status, detail) => {
    if (status === 'error' && detail) {
      showError(`代译对方语音异常：${detail}`);
    }
  },
});

function startPeerRelayClock(): void {
  if (peerRelayClockTimer !== null) return;
  lastPeerMicPacketTs = Date.now();
  peerRelayClockTimer = window.setInterval(() => {
    if (!peerRelayTranslator.isConnected) return;
    // When key-less peer pauses speaking, feed local comfort silence so Gemini flushes
    // trailing words promptly and never hits the 60s no-packet idle timeout.
    if (Date.now() - lastPeerMicPacketTs > 140) {
      peerRelayTranslator.sendAudioChunk(makeComfortSilenceBase64(), false);
    }
  }, 100);
}

function stopPeerRelayClock(): void {
  if (peerRelayClockTimer !== null) {
    window.clearInterval(peerRelayClockTimer);
    peerRelayClockTimer = null;
  }
}

async function disconnectPeerRelay(): Promise<void> {
  stopPeerRelayClock();
  peerRelayConnectPromise = null;
  await peerRelayTranslator.disconnect();
}

function ensurePeerRelayTranslator(forceReconnect = false): Promise<void> {
  if (!peerProfile || !settings.apiKey.trim()) {
    return Promise.resolve();
  }
  if (!forceReconnect && peerRelayTranslator.isConnected) {
    startPeerRelayClock();
    return Promise.resolve();
  }
  if (!forceReconnect && peerRelayConnectPromise) {
    return peerRelayConnectPromise;
  }

  const targetPeer = peerProfile;
  const p = peerRelayTranslator
    .connect({
      apiKey: settings.apiKey,
      model: settings.model,
      speakerName: targetPeer.name,
      sourceLang: targetPeer.lang,
      targetLang: settings.myLang,
      echoTargetLanguage: settings.echoTargetLanguage,
    })
    .then(() => {
      startPeerRelayClock();
    })
    .finally(() => {
      if (peerRelayConnectPromise === p) {
        peerRelayConnectPromise = null;
      }
    });

  peerRelayConnectPromise = p;
  return p;
}

// PeerJS 1-on-1 Room
const room = new BilingualPeerRoom(buildLocalProfile(), {
  onStateChange: (state, role, detail) => {
    roomState = state;
    roomRole = role;
    syncRoomUi(detail);
  },
  onPeerProfile: (profile) => {
    const prevLang = peerProfile?.lang;
    peerProfile = profile;

    if (!profile) {
      void disconnectPeerRelay();
    } else {
      if (prevLang && prevLang !== profile.lang) {
        if (micActive && !relayModeActive) {
          void restartLocalTranslatorTarget();
        }
        if (peerRelayTranslator.isConnected || peerRelayConnectPromise) {
          void ensurePeerRelayTranslator(true);
        }
      }
      // Proactively pre-warm relay connection as soon as key-less peer turns on mic (or joins without key)
      if (!profile.hasApiKey && settings.apiKey.trim() && profile.micActive) {
        void ensurePeerRelayTranslator();
      }
      // Clear any previous "need API key" banner if peer just supplied an API key
      if (profile.hasApiKey && !settings.apiKey.trim()) {
        showError(null);
      }
    }

    syncRoomUi();
  },
  onPacket: (packet: RoomPacket) => {
    if (packet.type === 'transcript-upsert') {
      const existing = transcripts.get(packet.entry.id);
      const isMyOwnSpeech =
        existing?.speaker === 'self' ||
        (relayModeActive && packet.entry.speakerName === settings.displayName);
      upsertTranscriptDom({
        ...packet.entry,
        speaker: isMyOwnSpeech ? 'self' : 'peer',
      });
    } else if (packet.type === 'relay-text-request') {
      upsertTranscriptDom({ ...packet.entry, speaker: 'peer' });
      if (settings.apiKey.trim()) {
        void translateTextMessage({
          apiKey: settings.apiKey,
          text: packet.entry.originalText,
          sourceLang: packet.entry.sourceLang,
          targetLang: settings.myLang,
        })
          .then((translated) => {
            const finalEntry: Omit<TranscriptEntry, 'speaker'> = {
              ...packet.entry,
              targetLang: settings.myLang,
              translatedText: translated,
              isFinal: true,
            };
            upsertTranscriptDom({ ...finalEntry, speaker: 'peer' });
            room.send({ type: 'transcript-upsert', entry: finalEntry });
          })
          .catch(() => {
            const fallbackEntry: Omit<TranscriptEntry, 'speaker'> = {
              ...packet.entry,
              translatedText: packet.entry.originalText,
              isFinal: true,
            };
            upsertTranscriptDom({ ...fallbackEntry, speaker: 'peer' });
            room.send({ type: 'transcript-upsert', entry: fallbackEntry });
          });
      }
    } else if (packet.type === 'translated-audio') {
      playAudioChunkWithEchoGuard(packet.pcm24kBase64);
    } else if (packet.type === 'audio-interrupted') {
      audioPlayer.interrupt();
    } else if (packet.type === 'raw-mic-pcm') {
      if (settings.apiKey.trim()) {
        lastPeerMicPacketTs = Date.now();
        // Buffer frame immediately even while handshake is in flight; single-flight guard prevents reconnect loops
        peerRelayTranslator.sendAudioChunk(packet.pcm16kBase64, true);
        void ensurePeerRelayTranslator();
      }
    } else if (packet.type === 'raw-mic-end') {
      peerRelayTranslator.sendAudioStreamEnd();
    }
  },
});

async function restartLocalTranslatorTarget(): Promise<void> {
  if (!settings.apiKey.trim()) return;
  await localTranslator.connect({
    apiKey: settings.apiKey,
    model: settings.model,
    speakerName: settings.displayName,
    sourceLang: settings.myLang,
    targetLang: currentEffectiveTargetLang(),
    echoTargetLanguage: settings.echoTargetLanguage,
  });
}

function syncRoomUi(statusDetail?: string): void {
  const inRoom = roomState !== 'idle' && roomState !== 'error';
  joinRoomBtn.hidden = inRoom;
  leaveRoomBtn.hidden = !inRoom;
  copyInviteBtn.hidden = !inRoom;
  roomCodeInput.readOnly = inRoom;
  randomRoomBtn.disabled = inRoom;

  if (peerProfile) {
    targetLangSelect.value = peerProfile.lang;
    targetLangSelect.disabled = true;
    swapLangBtn.hidden = true;
    targetLangLabel.textContent = '对方语言（已自动同步）';
    if (settings.apiKey.trim() && !peerProfile.hasApiKey) {
      targetLangHint.textContent = `已连接：${peerProfile.name}（由我方 API Key 提供双向同传，对方免填）`;
    } else if (!settings.apiKey.trim() && peerProfile.hasApiKey) {
      targetLangHint.textContent = `已连接：${peerProfile.name}（同伴已提供 API Key，你可直接语音/打字同传）`;
    } else if (settings.apiKey.trim() && peerProfile.hasApiKey) {
      targetLangHint.textContent = `已连接：${peerProfile.name}（双方均已配置独立 API Key）`;
    } else {
      targetLangHint.textContent = `已连接：${peerProfile.name}（请任意一方在右上角填入 API Key）`;
    }
  } else {
    targetLangSelect.value = settings.soloTargetLang;
    targetLangSelect.disabled = false;
    swapLangBtn.hidden = false;
    targetLangLabel.textContent = '目标翻译语言';
    targetLangHint.textContent = '单机支持中英双向识别；双人连上后自动同步为对方语言';
  }

  if (roomState === 'connected' && peerProfile) {
    const roleLabel = roomRole === 'host' ? '房主' : '访客';
    connectionSummaryEl.textContent = `房间 ${room.currentRoomCode}（${roleLabel}） · 已连接 ${peerProfile.name} · ${getLangName(settings.myLang)} <-> ${getLangName(peerProfile.lang)}`;
  } else if (roomState === 'waiting-peer') {
    connectionSummaryEl.textContent = `房间 ${room.currentRoomCode} · 等待对方打开邀请链接加入...`;
  } else if (roomState === 'connecting') {
    connectionSummaryEl.textContent = statusDetail || '正在建立房间连接...';
  } else if (roomState === 'error') {
    connectionSummaryEl.textContent = statusDetail || '房间连接出错';
  } else {
    connectionSummaryEl.textContent = '单机同传预览模式 · 输入房间号即可双人直连';
  }
}

async function startMicrophone(): Promise<void> {
  showError(null);
  audioPlayer.unlock();

  const hasLocalKey = Boolean(settings.apiKey.trim());
  const canRelayViaPeer = Boolean(!hasLocalKey && room.isPeerConnected && peerProfile?.hasApiKey);

  if (!hasLocalKey && !canRelayViaPeer) {
    openSettingsModal();
    showError('请先填写你的免费 Gemini API Key（或等待已填写 API Key 的同伴进入房间）。');
    return;
  }

  toggleMicBtn.disabled = true;

  try {
    relayModeActive = canRelayViaPeer;

    if (!relayModeActive) {
      await localTranslator.connect({
        apiKey: settings.apiKey,
        model: settings.model,
        speakerName: settings.displayName,
        sourceLang: settings.myLang,
        targetLang: currentEffectiveTargetLang(),
        echoTargetLanguage: settings.echoTargetLanguage,
      });
    } else {
      engineStatusEl.textContent = `通过同伴密钥实时同传中 · ${getLangName(settings.myLang)} -> ${getLangName(currentEffectiveTargetLang())}`;
    }

    await micStreamer.start((pcm16kBase64, rms, isSpeech) => {
      const level = Math.min(1, Math.max(0.04, rms * 6.5));
      micMeterFill.style.transform = `scaleX(${level.toFixed(3)})`;

      if (relayModeActive) {
        if (isSpeech) {
          room.send({ type: 'raw-mic-pcm', pcm16kBase64 });
        }
      } else {
        localTranslator.sendAudioChunk(pcm16kBase64, isSpeech);
      }
    });

    micActive = true;
    toggleMicBtn.setAttribute('aria-pressed', 'true');
    micBtnLabel.textContent = '停止同传麦克风';
    room.updateLocalProfile(buildLocalProfile());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    showError(`无法启动麦克风或同传会话：${message}`);
    await stopMicrophone();
  } finally {
    toggleMicBtn.disabled = false;
  }
}

async function stopMicrophone(): Promise<void> {
  micActive = false;
  micMeterFill.style.transform = 'scaleX(0.04)';
  toggleMicBtn.setAttribute('aria-pressed', 'false');
  micBtnLabel.textContent = '开启同传麦克风';

  await micStreamer.stop();

  if (relayModeActive) {
    room.send({ type: 'raw-mic-end' });
    relayModeActive = false;
  } else {
    localTranslator.sendAudioStreamEnd();
    await localTranslator.disconnect();
  }

  engineStatusEl.textContent = '待命 · 点击下方“开启同传麦克风”即可边说边译';
  room.updateLocalProfile(buildLocalProfile());
}

function openSettingsModal(): void {
  apiKeyInput.value = settings.apiKey;
  displayNameInput.value = settings.displayName;
  modelSelect.value = settings.model;
  echoTargetToggle.checked = settings.echoTargetLanguage;
  if (!settingsDialog.open) {
    settingsDialog.showModal();
  }
}

function populateLanguageSelects(): void {
  const popularList = SUPPORTED_LANGUAGES.filter((l) => l.popular);
  const otherList = SUPPORTED_LANGUAGES.filter((l) => !l.popular);

  for (const selectEl of [myLangSelect, targetLangSelect]) {
    selectEl.innerHTML = '';

    const popGroup = document.createElement('optgroup');
    popGroup.label = '常用语言（含克罗地亚语）';
    for (const lang of popularList) {
      const opt = document.createElement('option');
      opt.value = lang.code;
      opt.textContent = lang.label;
      popGroup.appendChild(opt);
    }

    const allGroup = document.createElement('optgroup');
    allGroup.label = `更多支持语言（共 ${SUPPORTED_LANGUAGES.length} 种）`;
    for (const lang of otherList) {
      const opt = document.createElement('option');
      opt.value = lang.code;
      opt.textContent = lang.label;
      allGroup.appendChild(opt);
    }

    selectEl.append(popGroup, allGroup);
  }
  myLangSelect.value = settings.myLang;
  targetLangSelect.value = settings.soloTargetLang;
}

// Initialize UI & Event Listeners
function init(): void {
  populateLanguageSelects();
  installDialogLightDismissFallback(settingsDialog);

  playPeerAudioToggle.checked = settings.playTranslatedAudio;
  echoGuardToggle.checked = settings.speakerEchoGuard;
  monitorSelfToggle.checked = settings.monitorOwnTranslation;

  // Check URL hash for #room=xxxx
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const urlRoom = sanitizeRoomCode(hashParams.get('room') || '');
  roomCodeInput.value = urlRoom || generateRoomCode();

  syncRoomUi();

  roomCodeInput.addEventListener('input', () => {
    roomCodeInput.setCustomValidity('');
    roomCodeInput.removeAttribute('aria-invalid');
  });

  roomCodeInput.addEventListener('blur', () => {
    const clean = sanitizeRoomCode(roomCodeInput.value);
    if (roomCodeInput.value && clean.length < 2) {
      roomCodeInput.setCustomValidity('房间号需为 2 至 24 位字母或数字。');
      roomCodeInput.setAttribute('aria-invalid', 'true');
    }
  });

  randomRoomBtn.addEventListener('click', () => {
    roomCodeInput.value = generateRoomCode();
    roomCodeInput.setCustomValidity('');
    roomCodeInput.removeAttribute('aria-invalid');
  });

  roomForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const clean = sanitizeRoomCode(roomCodeInput.value);
    if (clean.length < 2) {
      roomCodeInput.setCustomValidity('请输入 2 至 24 位字母或数字房间号。');
      roomCodeInput.setAttribute('aria-invalid', 'true');
      roomCodeInput.reportValidity();
      roomCodeInput.focus();
      return;
    }
    roomCodeInput.value = clean;
    window.history.replaceState(null, '', `#room=${clean}`);
    showError(null);
    room.join(clean);
  });

  leaveRoomBtn.addEventListener('click', () => {
    room.leave(true);
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    syncRoomUi();
  });

  copyInviteBtn.addEventListener('click', async () => {
    if (!room.currentRoomCode) return;
    const inviteUrl = `${window.location.origin}${window.location.pathname}#room=${room.currentRoomCode}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      const original = copyInviteBtn.textContent;
      copyInviteBtn.textContent = '邀请链接已复制';
      window.setTimeout(() => {
        copyInviteBtn.textContent = original;
      }, 2000);
    } catch {
      showError(`请手动复制此链接发给同伴：${inviteUrl}`);
    }
  });

  swapLangBtn.addEventListener('click', () => {
    if (peerProfile) return;
    const prevMy = settings.myLang;
    settings.myLang = settings.soloTargetLang;
    settings.soloTargetLang = prevMy;
    myLangSelect.value = settings.myLang;
    targetLangSelect.value = settings.soloTargetLang;
    saveSettings(settings);
    localTranslator.updateSpeakerMeta(settings.displayName, settings.myLang);
    syncRoomUi();
    if (micActive && !relayModeActive) {
      void restartLocalTranslatorTarget();
    }
  });

  myLangSelect.addEventListener('change', () => {
    settings.myLang = myLangSelect.value;
    if (!peerProfile && settings.soloTargetLang === settings.myLang) {
      settings.soloTargetLang = settings.myLang === 'en' ? 'zh-Hans' : 'en';
      targetLangSelect.value = settings.soloTargetLang;
    }
    saveSettings(settings);
    localTranslator.updateSpeakerMeta(settings.displayName, settings.myLang);
    room.updateLocalProfile(buildLocalProfile());
    syncRoomUi();
    if (micActive && !relayModeActive) {
      void restartLocalTranslatorTarget();
    }
  });

  targetLangSelect.addEventListener('change', () => {
    if (peerProfile) return;
    settings.soloTargetLang = targetLangSelect.value;
    if (settings.soloTargetLang === settings.myLang) {
      settings.myLang = settings.soloTargetLang === 'en' ? 'zh-Hans' : 'en';
      myLangSelect.value = settings.myLang;
      localTranslator.updateSpeakerMeta(settings.displayName, settings.myLang);
    }
    saveSettings(settings);
    syncRoomUi();
    if (micActive && !relayModeActive) {
      void restartLocalTranslatorTarget();
    }
  });

  toggleMicBtn.addEventListener('click', () => {
    if (micActive) {
      void stopMicrophone();
    } else {
      void startMicrophone();
    }
  });

  playPeerAudioToggle.addEventListener('change', () => {
    settings.playTranslatedAudio = playPeerAudioToggle.checked;
    audioPlayer.setMuted(!settings.playTranslatedAudio);
    saveSettings(settings);
  });

  echoGuardToggle.addEventListener('change', () => {
    settings.speakerEchoGuard = echoGuardToggle.checked;
    saveSettings(settings);
  });

  monitorSelfToggle.addEventListener('change', () => {
    settings.monitorOwnTranslation = monitorSelfToggle.checked;
    saveSettings(settings);
  });

  clearTranscriptBtn.addEventListener('click', () => {
    transcripts.clear();
    for (const child of Array.from(transcriptListEl.children)) {
      if (child !== emptyStateEl) {
        child.remove();
      }
    }
    emptyStateEl.hidden = false;
  });

  exportTranscriptBtn.addEventListener('click', () => {
    if (transcripts.size === 0) {
      showError('当前暂无可导出的双语字幕记录。');
      return;
    }
    const lines: string[] = [
      `# Live Translate 1v1 双语同传记录`,
      ``,
      `- 导出时间：${new Date().toLocaleString()}`,
      room.currentRoomCode ? `- 房间号：${room.currentRoomCode}` : `- 模式：本地预览`,
      ``,
    ];
    for (const entry of transcripts.values()) {
      lines.push(
        `### ${entry.speakerName} (${getLangName(entry.sourceLang)} -> ${getLangName(entry.targetLang)}) [${formatTime(entry.timestamp)}]`,
        `- **译文**：${entry.translatedText || '(无)'}`,
        `- **原文**：${entry.originalText || '(无)'}`,
        ``,
      );
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `live-translate-${Date.now()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  });

  chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.isComposing) {
      e.stopPropagation();
    }
  });

  chatForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = chatInput.value.trim();
    if (!text) return;

    const targetLang = currentEffectiveTargetLang();
    const entryId = `txt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    chatInput.value = '';
    sendChatBtn.disabled = true;

    const hasLocalKey = Boolean(settings.apiKey.trim());
    const canRelayTextViaPeer = Boolean(!hasLocalKey && room.isPeerConnected && peerProfile?.hasApiKey);

    const baseEntry: Omit<TranscriptEntry, 'speaker'> = {
      id: entryId,
      speakerName: settings.displayName,
      sourceLang: settings.myLang,
      targetLang,
      originalText: text,
      translatedText: hasLocalKey || canRelayTextViaPeer ? '翻译中...' : text,
      isFinal: !(hasLocalKey || canRelayTextViaPeer),
      timestamp: Date.now(),
      mode: 'text',
    };

    upsertTranscriptDom({ ...baseEntry, speaker: 'self' });

    if (canRelayTextViaPeer) {
      room.send({ type: 'relay-text-request', entry: baseEntry });
      sendChatBtn.disabled = false;
      chatInput.focus();
      return;
    }

    room.send({ type: 'transcript-upsert', entry: baseEntry });

    if (!hasLocalKey) {
      sendChatBtn.disabled = false;
      chatInput.focus();
      return;
    }

    try {
      const translated = await translateTextMessage({
        apiKey: settings.apiKey,
        text,
        sourceLang: settings.myLang,
        targetLang,
      });
      const finalEntry: Omit<TranscriptEntry, 'speaker'> = {
        ...baseEntry,
        translatedText: translated,
        isFinal: true,
      };
      upsertTranscriptDom({ ...finalEntry, speaker: 'self' });
      room.send({ type: 'transcript-upsert', entry: finalEntry });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showError(`文字翻译失败：${msg}`);
      const fallbackEntry: Omit<TranscriptEntry, 'speaker'> = {
        ...baseEntry,
        translatedText: text,
        isFinal: true,
      };
      upsertTranscriptDom({ ...fallbackEntry, speaker: 'self' });
      room.send({ type: 'transcript-upsert', entry: fallbackEntry });
    } finally {
      sendChatBtn.disabled = false;
      chatInput.focus();
    }
  });

  openSettingsBtn.addEventListener('click', () => {
    openSettingsModal();
  });

  closeSettingsBtn.addEventListener('click', () => {
    settingsDialog.close();
  });

  toggleApiKeyBtn.addEventListener('click', () => {
    const showing = apiKeyInput.type === 'text';
    apiKeyInput.type = showing ? 'password' : 'text';
    toggleApiKeyBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
    toggleApiKeyBtn.textContent = showing ? '显示密钥' : '隐藏密钥';
  });

  clearKeyBtn.addEventListener('click', () => {
    apiKeyInput.value = '';
    settings.apiKey = '';
    saveSettings(settings);
    room.updateLocalProfile(buildLocalProfile());
  });

  settingsForm.addEventListener('submit', (e) => {
    const displayName = displayNameInput.value.trim();
    if (!displayName) {
      e.preventDefault();
      displayNameInput.setCustomValidity('请填写你的显示昵称。');
      displayNameInput.setAttribute('aria-invalid', 'true');
      displayNameInput.reportValidity();
      displayNameInput.focus();
      return;
    }

    settings.apiKey = apiKeyInput.value.trim();
    settings.displayName = displayName;
    settings.model = modelSelect.value as LiveTranslateModelId;
    settings.echoTargetLanguage = echoTargetToggle.checked;
    saveSettings(settings);
    showError(null);

    localTranslator.updateSpeakerMeta(settings.displayName, settings.myLang);
    room.updateLocalProfile(buildLocalProfile());

    if (micActive && !relayModeActive && settings.apiKey) {
      void restartLocalTranslatorTarget();
    }
    if (peerProfile && !peerProfile.hasApiKey && settings.apiKey && peerProfile.micActive) {
      void ensurePeerRelayTranslator(true);
    }
  });

  displayNameInput.addEventListener('input', () => {
    displayNameInput.setCustomValidity('');
    displayNameInput.removeAttribute('aria-invalid');
  });

  settingsDialog.addEventListener('close', () => {
    settingsDialog.returnValue = '';
    apiKeyInput.type = 'password';
    toggleApiKeyBtn.setAttribute('aria-pressed', 'false');
    toggleApiKeyBtn.textContent = '显示密钥';
  });

  if (urlRoom.length >= 2) {
    room.join(urlRoom);
  }
}

init();
