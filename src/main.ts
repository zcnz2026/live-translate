import './style.css';
import { MicPcmStreamer, Pcm24kPlayer } from './audio';
import {
  SUPPORTED_LANGUAGES, ensureDistinctTarget, formatTime, getLangName, langBasePrefix,
  makeComfortSilenceBytes, mergeTranscript, migrateLangCode, resolvePacketSpeaker, sanitizeRoomCode, toUint8,
  type LiveTranslateModelId, type PeerProfile, type RoomConnectionState, type TranscriptEntry, type UserSettings,
} from './core';
import { GeminiLiveTranslator, translateTextMessage } from './gemini-live';
import { BilingualPeerRoom } from './room';

const STORAGE_KEY = 'live_translate_v4_settings';
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const genRoomCode = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(6)), (v) => 'abcdefghjkmnpqrstuvwxyz23456789'[v % 31]).join('');

function loadSettings(): UserSettings {
  const nav = (navigator.language || 'zh-Hans').toLowerCase();
  const def = /zh-(tw|hk|hant)/.test(nav) ? 'zh-Hant' : nav.startsWith('zh') ? 'zh-Hans'
    : SUPPORTED_LANGUAGES.find((l) => nav.startsWith(l.code.toLowerCase()))?.code ?? 'zh-Hans';
  const fb: UserSettings = {
    schemaVersion: 2, apiKey: '', displayName: def.startsWith('zh') ? '说话人 A' : 'Speaker A', myLang: def,
    soloTargetLang: ensureDistinctTarget(def, 'en'), model: 'gemini-4-live',
    playTranslatedAudio: true, speakerEchoGuard: true, monitorOwnTranslation: false, echoTargetLanguage: false,
  };
  try {
    const p = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null') as Partial<UserSettings> | null;
    if (!p) return fb;
    const myLang = migrateLangCode(p.myLang, fb.myLang);
    const isLegacySchema = p.schemaVersion !== 2;
    const validModels: LiveTranslateModelId[] = ['gemini-4-live', 'gemini-4-live-translate', 'gemini-3.5-live-translate-preview'];
    const model: LiveTranslateModelId = isLegacySchema ? 'gemini-4-live' : validModels.includes(p.model as LiveTranslateModelId) ? (p.model as LiveTranslateModelId) : 'gemini-4-live';
    const migrated: UserSettings = {
      ...fb, ...p, schemaVersion: 2, myLang,
      soloTargetLang: ensureDistinctTarget(myLang, migrateLangCode(p.soloTargetLang, fb.soloTargetLang)),
      model,
      speakerEchoGuard: isLegacySchema ? true : Boolean(p.speakerEchoGuard),
    };
    if (isLegacySchema) { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated)); } catch { /* noop */ } }
    return migrated;
  } catch { return fb; }
}
const saveSettings = () => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch { /* noop */ } };

let settings = loadSettings();
let roomState: RoomConnectionState = 'idle', roomRole: 'host' | 'guest' | null = null;
let peerProfile: PeerProfile | null = null, micActive = false, relayModeActive = false;
let peerRelayPromise: Promise<void> | null = null, peerRelayClock: number | null = null, lastPeerMicTs = 0;

const transcripts = new Map<string, TranscriptEntry>();
const domNodes = new Map<string, [HTMLElement, HTMLParagraphElement, HTMLParagraphElement, HTMLParagraphElement]>();
const dirtyIds = new Set<string>(), repairedIds = new Set<string>();
let rafPending = false;

const micStreamer = new MicPcmStreamer();
const audioPlayer = new Pcm24kPlayer();
audioPlayer.setMuted(!settings.playTranslatedAudio);

const effectiveTarget = () => peerProfile?.lang ?? settings.soloTargetLang;
const localProfile = (): PeerProfile => ({ name: settings.displayName, lang: settings.myLang, hasApiKey: Boolean(settings.apiKey.trim()), micActive });
const showError = (msg: string | null) => { const el = $('error-banner'); el.hidden = !msg; el.textContent = msg || ''; };
const setInvalid = (el: HTMLInputElement, msg: string) => {
  el.setCustomValidity(msg);
  if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
};

function playAudio(payload: Uint8Array | ArrayBuffer | string): void {
  if (!settings.playTranslatedAudio) return;
  const rem = audioPlayer.enqueuePcm24k(payload);
  if (settings.speakerEchoGuard && rem > 0) micStreamer.duckForMs(rem + 260);
}

// Batched rAF DOM renderer: 1 paint per frame, 0 forced synchronous reflows per token
function upsertTranscript(incoming: TranscriptEntry): void {
  const merged = mergeTranscript(transcripts.get(incoming.id), incoming);
  transcripts.set(merged.id, merged);
  dirtyIds.add(merged.id);
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    const listEl = $('transcript-list');
    $('empty-state').hidden = transcripts.size > 0;
    const stick = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 96;
    for (const id of dirtyIds) {
      const e = transcripts.get(id);
      if (!e) continue;
      let refs = domNodes.get(id);
      if (!refs) {
        const art = Object.assign(document.createElement('article'), { className: 'turn-item' });
        const mk = (c: string) => Object.assign(document.createElement('p'), { className: c });
        refs = [art, mk('turn-meta'), mk('turn-translated'), mk('turn-original')];
        art.append(refs[1], refs[2], refs[3]);
        listEl.appendChild(art);
        domNodes.set(id, refs);
      }
      const [art, meta, trans, orig] = refs;
      art.dataset.speaker = e.speaker;
      art.dataset.streaming = String(!e.isFinal);
      const who = e.speaker === 'self' ? `${e.speakerName}（我）` : e.speakerName;
      meta.textContent = `${who} · ${getLangName(e.sourceLang)} -> ${getLangName(e.targetLang)} · ${e.isFinal ? formatTime(e.timestamp) : '同传进行中...'}`;
      const rawOrig = (e.originalText + (e.interimText ? ` ${e.interimText}` : '')).trim();
      trans.textContent = e.translatedText.trim() || (e.isFinal ? rawOrig : '正在生成译文...');
      orig.textContent = rawOrig ? `原文：${rawOrig}` : '正在识别语音...';
    }
    dirtyIds.clear();
    if (stick) listEl.scrollTop = listEl.scrollHeight;
  });
}

async function repairFinalTurn(p: Omit<TranscriptEntry, 'speaker'>, det: string | undefined, speaker: 'self' | 'peer'): Promise<void> {
  if (!p.isFinal || !settings.apiKey.trim() || repairedIds.has(p.id) || !p.originalText.trim()) return;
  const srcB = langBasePrefix(p.sourceLang), tgtB = langBasePrefix(p.targetLang), tr = p.translatedText.trim();
  const isRev = !tr && det === tgtB && srcB !== tgtB;
  const isWrongScript = Boolean(tr && det && det !== srcB && det !== tgtB);
  if (!isRev && !isWrongScript) return;
  repairedIds.add(p.id);
  try {
    const out = await translateTextMessage({ apiKey: settings.apiKey, text: isRev ? p.originalText : tr, sourceLang: p.targetLang, targetLang: p.sourceLang });
    const fixed = isRev
      ? { ...p, sourceLang: p.targetLang, targetLang: p.sourceLang, translatedText: out, isFinal: true }
      : { ...p, originalText: out, isFinal: true };
    upsertTranscript({ ...fixed, speaker });
    room.send({ type: 'transcript-upsert', entry: fixed, relayedForPeer: speaker === 'peer' });
    if (isRev && !room.isPeerConnected && settings.playTranslatedAudio && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(out);
      u.lang = fixed.targetLang === 'zh-Hans' ? 'zh-CN' : fixed.targetLang === 'zh-Hant' ? 'zh-TW' : fixed.targetLang;
      if (settings.speakerEchoGuard) micStreamer.duckForMs(Math.min(8000, Math.max(1200, out.length * 180)));
      window.speechSynthesis.speak(u);
    }
  } catch { /* noop */ }
}

function makeTranslator(role: 'self' | 'peer'): GeminiLiveTranslator {
  const isSelf = role === 'self';
  return new GeminiLiveTranslator({
    onTranscriptUpdate: (p, det) => {
      if (p.isFinal && !p.translatedText.trim() && det && det !== langBasePrefix(p.sourceLang) && det !== langBasePrefix(p.targetLang)) return;
      upsertTranscript({ ...p, speaker: role });
      room.send({ type: 'transcript-upsert', entry: p, relayedForPeer: !isSelf });
      void repairFinalTurn(p, det, role);
    },
    onTranslatedAudio: (pcm24k, turnId) => {
      if (isSelf) room.send({ type: 'translated-audio', pcm24k, turnId });
      if (!isSelf || settings.monitorOwnTranslation || !room.isPeerConnected) playAudio(pcm24k);
    },
    onInterrupted: () => {
      if (isSelf) room.send({ type: 'audio-interrupted' });
      if (!isSelf || settings.monitorOwnTranslation || !room.isPeerConnected) audioPlayer.interrupt();
    },
    onStatusChange: (st, detail) => {
      if (!isSelf) { if (st === 'error' && detail) showError(`代译对方语音异常：${detail}`); return; }
      const el = $('engine-status');
      if (st === 'connecting') el.textContent = `正在连接 ${settings.model}...`;
      else if (st === 'reconnecting') el.textContent = detail || `正在自动重连 ${settings.model}...`;
      else if (st === 'ready') el.textContent = `实时同传中 (${settings.model}) · ${getLangName(settings.myLang)} -> ${getLangName(effectiveTarget())}`;
      else if (st === 'error') { el.textContent = '同传引擎连接失败'; showError(detail || '请检查 API Key 与网络'); void stopMic(); }
      else if (!micActive) el.textContent = detail || '待命 · 点击下方“开启同传麦克风”即可边说边译';
    },
  });
}

const localTranslator = makeTranslator('self');
const peerRelayTranslator = makeTranslator('peer');
const connectLocal = () =>
  localTranslator.connect({
    apiKey: settings.apiKey, model: settings.model, speakerName: settings.displayName,
    sourceLang: settings.myLang, targetLang: effectiveTarget(),
    echoTargetLanguage: settings.echoTargetLanguage, bidirectional: !room.isPeerConnected,
  });

function ensurePeerRelay(force = false): Promise<void> {
  if (!peerProfile || !settings.apiKey.trim()) return Promise.resolve();
  if (!force && (peerRelayTranslator.isConnected || peerRelayPromise)) return peerRelayPromise ?? Promise.resolve();
  const p = peerRelayTranslator
    .connect({ apiKey: settings.apiKey, model: settings.model, speakerName: peerProfile.name, sourceLang: peerProfile.lang, targetLang: settings.myLang, echoTargetLanguage: settings.echoTargetLanguage })
    .then(() => {
      if (peerRelayClock === null) {
        lastPeerMicTs = Date.now();
        peerRelayClock = window.setInterval(() => {
          if (peerRelayTranslator.isConnected && Date.now() - lastPeerMicTs > 140) peerRelayTranslator.sendAudioChunk(makeComfortSilenceBytes(), false);
        }, 100);
      }
    })
    .finally(() => { if (peerRelayPromise === p) peerRelayPromise = null; });
  return (peerRelayPromise = p);
}

async function reconcileMicMode(): Promise<void> {
  if (!micActive) return;
  const hasKey = Boolean(settings.apiKey.trim());
  const canRelay = !hasKey && room.isPeerConnected && Boolean(peerProfile?.hasApiKey);
  if (!hasKey && !canRelay) { showError('同伴已离开或未配置密钥，同传麦克风已自动停止。'); await stopMic(); }
  else if (relayModeActive && hasKey) { relayModeActive = false; await connectLocal(); }
}

const room = new BilingualPeerRoom(localProfile(), {
  onStateChange: (st, role, detail) => { roomState = st; roomRole = role; syncUi(detail); },
  onPeerProfile: (prof) => {
    const prevLang = peerProfile?.lang;
    peerProfile = prof;
    if (!prof) {
      if (peerRelayClock !== null) { clearInterval(peerRelayClock); peerRelayClock = null; }
      peerRelayPromise = null;
      void peerRelayTranslator.disconnect();
    } else {
      if (prevLang && prevLang !== prof.lang) {
        if (micActive && !relayModeActive && settings.apiKey.trim()) void connectLocal();
        if (peerRelayTranslator.isConnected || peerRelayPromise) void ensurePeerRelay(true);
      } else if (!prevLang && micActive && !relayModeActive && settings.apiKey.trim()) {
        // Switched from solo bidirectional mode to 1-on-1 directional mode
        void connectLocal();
      }
      if (!prof.hasApiKey && settings.apiKey.trim() && prof.micActive) void ensurePeerRelay();
      if (prof.hasApiKey && !settings.apiKey.trim()) showError(null);
    }
    void reconcileMicMode();
    syncUi();
  },
  onPacket: (pkt) => {
    if (pkt.type === 'transcript-upsert') {
      upsertTranscript({ ...pkt.entry, speaker: resolvePacketSpeaker(transcripts.get(pkt.entry.id)?.speaker, pkt.relayedForPeer) });
    } else if (pkt.type === 'relay-text-request') {
      upsertTranscript({ ...pkt.entry, speaker: 'peer' });
      if (!settings.apiKey.trim()) return;
      void translateTextMessage({ apiKey: settings.apiKey, text: pkt.entry.originalText, sourceLang: pkt.entry.sourceLang, targetLang: settings.myLang })
        .catch(() => pkt.entry.originalText)
        .then((tr) => {
          const done = { ...pkt.entry, targetLang: settings.myLang, translatedText: tr, isFinal: true };
          upsertTranscript({ ...done, speaker: 'peer' });
          room.send({ type: 'transcript-upsert', entry: done, relayedForPeer: true });
        });
    } else if (pkt.type === 'translated-audio') playAudio(pkt.pcm24k);
    else if (pkt.type === 'audio-interrupted') audioPlayer.interrupt();
    else if (pkt.type === 'raw-mic-pcm' && settings.apiKey.trim()) {
      lastPeerMicTs = Date.now();
      peerRelayTranslator.sendAudioChunk(toUint8(pkt.pcm16k), true);
      void ensurePeerRelay();
    } else if (pkt.type === 'raw-mic-end') peerRelayTranslator.sendAudioStreamEnd();
  },
});

function syncUi(detail?: string): void {
  const inRoom = roomState !== 'idle' && roomState !== 'error';
  $('join-room-btn').hidden = inRoom;
  $('leave-room-btn').hidden = $('copy-invite-btn').hidden = !inRoom;
  $<HTMLInputElement>('room-code-input').readOnly = $<HTMLButtonElement>('random-room-btn').disabled = inRoom;

  const tSel = $<HTMLSelectElement>('target-lang-select');
  if (peerProfile) {
    tSel.value = peerProfile.lang;
    tSel.disabled = $('swap-lang-btn').hidden = true;
    $('target-lang-label').textContent = '对方语言（已自动同步）';
    const k = Boolean(settings.apiKey.trim());
    $('target-lang-hint').textContent = `已连接：${peerProfile.name}（${
      k && !peerProfile.hasApiKey ? '由我方 API Key 提供双向同传，对方免填'
      : !k && peerProfile.hasApiKey ? '同伴已提供 API Key，你可直接语音/打字同传'
      : k ? '双方均已配置独立 API Key' : '请任意一方在右上角填入 API Key'
    }）`;
  } else {
    tSel.value = settings.soloTargetLang;
    tSel.disabled = $('swap-lang-btn').hidden = false;
    $('target-lang-label').textContent = '目标翻译语言';
    $('target-lang-hint').textContent = '单机支持双向自动识别；双人连上后自动同步为对方语言';
  }

  $('connection-summary').textContent =
    roomState === 'connected' && peerProfile ? `房间 ${room.currentRoomCode}（${roomRole === 'host' ? '房主' : '访客'}） · 已连接 ${peerProfile.name} · ${getLangName(settings.myLang)} <-> ${getLangName(peerProfile.lang)}`
    : roomState === 'waiting-peer' ? `房间 ${room.currentRoomCode} · 等待对方打开邀请链接加入...`
    : roomState === 'connecting' ? detail || '正在建立房间连接...'
    : roomState === 'error' ? detail || '房间连接出错'
    : '单机同传预览模式 · 输入房间号即可双人直连';
}

async function startMic(): Promise<void> {
  showError(null);
  audioPlayer.unlock();
  const hasKey = Boolean(settings.apiKey.trim());
  const canRelay = !hasKey && room.isPeerConnected && Boolean(peerProfile?.hasApiKey);
  if (!hasKey && !canRelay) { openSettings(); showError('请先填写你的免费 Gemini API Key（或等待已填 Key 的同伴进房）。'); return; }
  const btn = $<HTMLButtonElement>('toggle-mic-btn');
  btn.disabled = true;
  try {
    relayModeActive = canRelay;
    if (!relayModeActive) await connectLocal();
    else $('engine-status').textContent = `通过同伴密钥实时同传中 · ${getLangName(settings.myLang)} -> ${getLangName(effectiveTarget())}`;
    const meter = $('mic-meter-fill');
    await micStreamer.start((bytes, rms, isSpeech) => {
      meter.style.transform = `scaleX(${Math.min(1, Math.max(0.04, rms * 6.5)).toFixed(3)})`;
      if (relayModeActive) { if (isSpeech) room.send({ type: 'raw-mic-pcm', pcm16k: bytes }); }
      else localTranslator.sendAudioChunk(bytes, isSpeech);
    });
    micActive = true;
    btn.setAttribute('aria-pressed', 'true');
    $('mic-btn-label').textContent = '停止同传麦克风';
    room.updateLocalProfile(localProfile());
  } catch (err) {
    showError(`无法启动同传：${err instanceof Error ? err.message : String(err)}`);
    await stopMic();
  } finally { btn.disabled = false; }
}

async function stopMic(): Promise<void> {
  micActive = false;
  $('mic-meter-fill').style.transform = 'scaleX(0.04)';
  $('toggle-mic-btn').setAttribute('aria-pressed', 'false');
  $('mic-btn-label').textContent = '开启同传麦克风';
  await micStreamer.stop();
  if (relayModeActive) { room.send({ type: 'raw-mic-end' }); relayModeActive = false; }
  else { localTranslator.sendAudioStreamEnd(); await localTranslator.disconnect(); }
  $('engine-status').textContent = '待命 · 点击下方“开启同传麦克风”即可边说边译';
  room.updateLocalProfile(localProfile());
}

function openSettings(): void {
  const dlg = $<HTMLDialogElement>('settings-dialog');
  $<HTMLInputElement>('api-key-input').value = settings.apiKey;
  $<HTMLInputElement>('display-name-input').value = settings.displayName;
  $<HTMLSelectElement>('model-select').value = settings.model;
  $<HTMLInputElement>('echo-target-toggle').checked = settings.echoTargetLanguage;
  if (!dlg.open) dlg.showModal();
}

function init(): void {
  const mySel = $<HTMLSelectElement>('my-lang-select'), tgtSel = $<HTMLSelectElement>('target-lang-select');
  for (const sel of [mySel, tgtSel]) {
    const gPop = Object.assign(document.createElement('optgroup'), { label: '常用语言（含克罗地亚语）' });
    const gAll = Object.assign(document.createElement('optgroup'), { label: `更多支持语言（共 ${SUPPORTED_LANGUAGES.length} 种）` });
    for (const l of SUPPORTED_LANGUAGES) (l.popular ? gPop : gAll).appendChild(new Option(l.label, l.code));
    sel.append(gPop, gAll);
  }
  mySel.value = settings.myLang;
  tgtSel.value = settings.soloTargetLang;

  const dlg = $<HTMLDialogElement>('settings-dialog');
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let downOut = false;
    const out = (e: PointerEvent) => { const r = dlg.getBoundingClientRect(); return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom; };
    dlg.addEventListener('pointerdown', (e) => { downOut = e.target === dlg && out(e); });
    dlg.addEventListener('pointerup', (e) => { if (downOut && e.target === dlg && out(e)) dlg.close(); downOut = false; });
  }

  const bindToggle = (id: string, key: 'playTranslatedAudio' | 'speakerEchoGuard' | 'monitorOwnTranslation', extra?: () => void) => {
    const el = $<HTMLInputElement>(id);
    el.checked = settings[key];
    el.addEventListener('change', () => { settings[key] = el.checked; extra?.(); saveSettings(); });
  };
  bindToggle('play-peer-audio-toggle', 'playTranslatedAudio', () => audioPlayer.setMuted(!settings.playTranslatedAudio));
  bindToggle('echo-guard-toggle', 'speakerEchoGuard');
  bindToggle('monitor-self-toggle', 'monitorOwnTranslation');

  const roomIn = $<HTMLInputElement>('room-code-input');
  const urlRoom = sanitizeRoomCode(new URLSearchParams(location.hash.slice(1)).get('room') || '');
  roomIn.value = urlRoom || genRoomCode();
  syncUi();

  roomIn.addEventListener('input', () => setInvalid(roomIn, ''));
  roomIn.addEventListener('blur', () => { if (roomIn.value && sanitizeRoomCode(roomIn.value).length < 2) setInvalid(roomIn, '房间号需为 2 至 24 位字母或数字。'); });
  $('random-room-btn').addEventListener('click', () => { roomIn.value = genRoomCode(); setInvalid(roomIn, ''); });
  $('room-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const clean = sanitizeRoomCode(roomIn.value);
    if (clean.length < 2) { setInvalid(roomIn, '请输入 2 至 24 位字母或数字房间号。'); roomIn.reportValidity(); roomIn.focus(); return; }
    roomIn.value = clean;
    history.replaceState(null, '', `#room=${clean}`);
    showError(null);
    room.join(clean);
  });
  $('leave-room-btn').addEventListener('click', () => { room.leave(true); history.replaceState(null, '', location.pathname + location.search); syncUi(); });
  $('copy-invite-btn').addEventListener('click', async () => {
    const url = `${location.origin}${location.pathname}#room=${room.currentRoomCode}`;
    try {
      await navigator.clipboard.writeText(url);
      $('copy-invite-btn').textContent = '邀请链接已复制';
      setTimeout(() => { $('copy-invite-btn').textContent = '复制邀请链接'; }, 2000);
    } catch { showError(`请手动复制链接：${url}`); }
  });

  const applyLang = () => {
    saveSettings();
    localTranslator.updateSpeakerMeta(settings.displayName, settings.myLang);
    room.updateLocalProfile(localProfile());
    syncUi();
    if (micActive && !relayModeActive && settings.apiKey.trim()) void connectLocal();
  };
  $('swap-lang-btn').addEventListener('click', () => {
    if (peerProfile) return;
    [settings.myLang, settings.soloTargetLang] = [settings.soloTargetLang, settings.myLang];
    mySel.value = settings.myLang; tgtSel.value = settings.soloTargetLang;
    applyLang();
  });
  mySel.addEventListener('change', () => {
    settings.myLang = mySel.value;
    if (!peerProfile) tgtSel.value = settings.soloTargetLang = ensureDistinctTarget(settings.myLang, settings.soloTargetLang);
    applyLang();
  });
  tgtSel.addEventListener('change', () => {
    if (peerProfile) return;
    settings.soloTargetLang = tgtSel.value;
    if (settings.soloTargetLang === settings.myLang) mySel.value = settings.myLang = ensureDistinctTarget(settings.soloTargetLang, settings.myLang);
    applyLang();
  });

  $('toggle-mic-btn').addEventListener('click', () => void (micActive ? stopMic() : startMic()));
  $('clear-transcript-btn').addEventListener('click', () => {
    for (const [el] of domNodes.values()) el.remove();
    domNodes.clear(); transcripts.clear(); dirtyIds.clear();
    $('empty-state').hidden = false;
  });
  $('export-transcript-btn').addEventListener('click', () => {
    if (!transcripts.size) { showError('当前暂无可导出的双语字幕记录。'); return; }
    const rows = [`# Live Translate 1v1 双语同传记录\n\n- 时间：${new Date().toLocaleString()}\n`];
    for (const e of transcripts.values()) rows.push(`### ${e.speakerName} (${getLangName(e.sourceLang)} -> ${getLangName(e.targetLang)}) [${formatTime(e.timestamp)}]\n- **译文**：${e.translatedText || '(无)'}\n- **原文**：${e.originalText || '(无)'}\n`);
    const url = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/markdown;charset=utf-8' }));
    Object.assign(document.createElement('a'), { href: url, download: `live-translate-${Date.now()}.md` }).click();
    URL.revokeObjectURL(url);
  });

  const chatIn = $<HTMLInputElement>('chat-input');
  chatIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.isComposing) e.stopPropagation(); });
  $('chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = chatIn.value.trim();
    if (!text) return;
    chatIn.value = '';
    const hasKey = Boolean(settings.apiKey.trim()), canRelay = !hasKey && room.isPeerConnected && Boolean(peerProfile?.hasApiKey);
    const base: Omit<TranscriptEntry, 'speaker'> = {
      id: `txt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, speakerName: settings.displayName,
      sourceLang: settings.myLang, targetLang: effectiveTarget(), originalText: text,
      translatedText: hasKey || canRelay ? '翻译中...' : text, isFinal: !(hasKey || canRelay), timestamp: Date.now(), mode: 'text',
    };
    upsertTranscript({ ...base, speaker: 'self' });
    if (canRelay) { room.send({ type: 'relay-text-request', entry: base }); return; }
    room.send({ type: 'transcript-upsert', entry: base });
    if (!hasKey) return;
    const sendBtn = $<HTMLButtonElement>('send-chat-btn');
    sendBtn.disabled = true;
    try {
      const tr = await translateTextMessage({ apiKey: settings.apiKey, text, sourceLang: base.sourceLang, targetLang: base.targetLang });
      const done = { ...base, translatedText: tr, isFinal: true };
      upsertTranscript({ ...done, speaker: 'self' });
      room.send({ type: 'transcript-upsert', entry: done });
    } catch (err) {
      showError(`文字翻译失败：${err instanceof Error ? err.message : String(err)}`);
      const fb = { ...base, translatedText: text, isFinal: true };
      upsertTranscript({ ...fb, speaker: 'self' });
      room.send({ type: 'transcript-upsert', entry: fb });
    } finally { sendBtn.disabled = false; chatIn.focus(); }
  });

  $('open-settings-btn').addEventListener('click', openSettings);
  $('close-settings-btn').addEventListener('click', () => dlg.close());
  const keyIn = $<HTMLInputElement>('api-key-input'), keyBtn = $<HTMLButtonElement>('toggle-api-key-btn');
  keyBtn.addEventListener('click', () => {
    const show = keyIn.type === 'password';
    keyIn.type = show ? 'text' : 'password';
    keyBtn.setAttribute('aria-pressed', String(show));
    keyBtn.textContent = show ? '隐藏密钥' : '显示密钥';
  });
  $('clear-key-btn').addEventListener('click', () => {
    keyIn.value = settings.apiKey = '';
    saveSettings(); room.updateLocalProfile(localProfile()); syncUi(); void reconcileMicMode();
  });

  const nameIn = $<HTMLInputElement>('display-name-input');
  nameIn.addEventListener('input', () => setInvalid(nameIn, ''));
  $('settings-form').addEventListener('submit', (e) => {
    const name = nameIn.value.trim();
    if (!name) { e.preventDefault(); setInvalid(nameIn, '请填写你的显示昵称。'); nameIn.reportValidity(); nameIn.focus(); return; }
    settings.apiKey = keyIn.value.trim();
    settings.displayName = name;
    settings.model = $<HTMLSelectElement>('model-select').value as LiveTranslateModelId;
    settings.echoTargetLanguage = $<HTMLInputElement>('echo-target-toggle').checked;
    saveSettings(); showError(null);
    localTranslator.updateSpeakerMeta(settings.displayName, settings.myLang);
    room.updateLocalProfile(localProfile());
    syncUi();
    void reconcileMicMode();
    if (micActive && !relayModeActive && settings.apiKey) void connectLocal();
    if (peerProfile && !peerProfile.hasApiKey && settings.apiKey && peerProfile.micActive) void ensurePeerRelay(true);
  });
  dlg.addEventListener('close', () => { dlg.returnValue = ''; keyIn.type = 'password'; keyBtn.setAttribute('aria-pressed', 'false'); keyBtn.textContent = '显示密钥'; });
  if (urlRoom.length >= 2) room.join(urlRoom);
}

init();
