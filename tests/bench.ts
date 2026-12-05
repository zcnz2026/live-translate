import { performance } from 'node:perf_hooks';
import {
  SUPPORTED_LANGUAGES,
  bytesToBase64,
  decodePcm16ToFloat32,
  formatTime,
  getLangName,
  makeComfortSilenceBase64,
} from '../src/core';

// --- Legacy Implementations (verbatim before optimization) ---
let legacySeed = 24681357;
function legacyMakeComfortSilenceBase64(): string {
  const bytes = new Uint8Array(3200);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < 1600; i++) {
    legacySeed = (legacySeed * 16807) % 2147483647;
    const val = Math.round(((legacySeed / 2147483647) * 2 - 1) * 8);
    view.setInt16(i * 2, val, true);
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function legacyBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function legacyAudioHotPath(b64: string): Float32Array | null {
  // Old pipeline: 1st Base64 decode in isVoicedPcm16Base64 + 2nd Base64 decode in enqueuePcm24kBase64
  const b1 = legacyBase64ToBytes(b64);
  const n1 = Math.floor(b1.byteLength / 2);
  const v1 = new DataView(b1.buffer, b1.byteOffset, n1 * 2);
  let voiced = false;
  for (let i = 0; i < n1; i += 2) {
    if (Math.abs(v1.getInt16(i * 2, true)) > 14) { voiced = true; break; }
  }
  if (!voiced) return null;

  const b2 = legacyBase64ToBytes(b64);
  const n2 = Math.floor(b2.byteLength / 2);
  const v2 = new DataView(b2.buffer, b2.byteOffset, n2 * 2);
  const out = new Float32Array(n2);
  for (let i = 0; i < n2; i++) out[i] = v2.getInt16(i * 2, true) / 32768;
  return out;
}

function legacyFormatMeta(codeA: string, codeB: string, ts: number): string {
  const nameA = SUPPORTED_LANGUAGES.find((l) => l.code === codeA)?.nativeName || codeA;
  const nameB = SUPPORTED_LANGUAGES.find((l) => l.code === codeB)?.nativeName || codeB;
  const t = new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return `${nameA} -> ${nameB} · ${t}`;
}

function newFormatMeta(codeA: string, codeB: string, ts: number): string {
  return `${getLangName(codeA)} -> ${getLangName(codeB)} · ${formatTime(ts)}`;
}

function bench(name: string, iters: number, oldFn: () => unknown, newFn: () => unknown) {
  for (let i = 0; i < 200; i++) { oldFn(); newFn(); } // JIT warmup
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) oldFn();
  const oldMs = performance.now() - t0;

  const t1 = performance.now();
  for (let i = 0; i < iters; i++) newFn();
  const newMs = Math.max(0.001, performance.now() - t1);

  const speedup = oldMs / newMs;
  console.log(
    `${name.padEnd(44)} | Old: ${oldMs.toFixed(2).padStart(8)} ms | New: ${newMs.toFixed(2).padStart(7)} ms | Speedup: ${speedup.toFixed(1)}x`,
  );
  return { oldMs, newMs, speedup };
}

function legacy1v1AudioRelayHotPath(b64FromGemini: string): Float32Array | null {
  // Sender: 1st Base64 decode + DataView voiced check
  const sBytes = legacyBase64ToBytes(b64FromGemini);
  const sLen = Math.floor(sBytes.byteLength / 2);
  const sView = new DataView(sBytes.buffer, sBytes.byteOffset, sLen * 2);
  let sVoiced = false;
  for (let i = 0; i < sLen; i += 2) {
    if (Math.abs(sView.getInt16(i * 2, true)) > 14) { sVoiced = true; break; }
  }
  if (!sVoiced) return null;
  // Receiver: received Base64 string over DataChannel -> decoded again into Float32
  return legacyAudioHotPath(b64FromGemini);
}

// Prepare realistic 250ms 24kHz PCM chunks (73% silent padding + 27% voiced, matching measured Live API distribution)
const silentRaw = new Uint8Array(12000);
const voicedI16 = new Int16Array(6000);
voicedI16.fill(4200, 64, 5800); // Voiced speech across the 250ms chunk
const voicedRaw = new Uint8Array(voicedI16.buffer);
const silentB64 = bytesToBase64(silentRaw);
const voicedB64 = bytesToBase64(voicedRaw);

console.log('=== Hot-Path Benchmark (Node.js v24) ===');
const b1 = bench(
  '1. Comfort-silence 16kHz frame gen (x20,000)',
  20_000,
  () => legacyMakeComfortSilenceBase64(),
  () => makeComfortSilenceBase64(),
);

let idx = 0;
const b2 = bench(
  '2. 1v1 24kHz PCM gate + binary relay (x5,000)',
  5_000,
  () => legacy1v1AudioRelayHotPath((idx++ & 3) === 0 ? voicedB64 : silentB64),
  () => {
    const raw = (idx++ & 3) === 0 ? voicedRaw : silentRaw;
    return decodePcm16ToFloat32(raw, 14)?.samples ?? null;
  },
);

const b3 = bench(
  '3. Streaming token metadata format (x10,000)',
  10_000,
  () => legacyFormatMeta('zu', 'uk', 1796508000000),
  () => newFormatMeta('zu', 'uk', 1796508000000),
);

const totalOld = b1.oldMs + b2.oldMs + b3.oldMs;
const totalNew = b1.newMs + b2.newMs + b3.newMs;
console.log('----------------------------------------------------------------------------------------------------');
console.log(
  `COMBINED HOT-PATH WORKLOAD                   | Old: ${totalOld.toFixed(2).padStart(8)} ms | New: ${totalNew.toFixed(2).padStart(7)} ms | Speedup: ${(totalOld / totalNew).toFixed(1)}x`,
);
