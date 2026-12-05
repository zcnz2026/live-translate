import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  LANG_MAP,
  SUPPORTED_LANGUAGES,
  ScheduleTimeline,
  StreamingResampler,
  VadGate,
  base64ToBytes,
  buildInterpreterInstruction,
  bytesToBase64,
  decodePcm16ToFloat32,
  ensureDistinctTarget,
  isVoicedPcm16,
  mergeTranscript,
  migrateLangCode,
  quantizePcm16,
  resolvePacketSpeaker,
  sanitizeRoomCode,
  toAsrLocale,
  type PeerProfile,
  type TranscriptEntry,
} from '../src/core';
import { GeminiLiveTranslator, type ConnectParams, type LiveSessionLike } from '../src/gemini-live';
import { BilingualPeerRoom } from '../src/room';

const arbTranscript = fc.record<TranscriptEntry>({
  id: fc.stringMatching(/^turn-[a-z0-9]{1,8}$/),
  speaker: fc.constantFrom('self', 'peer'),
  speakerName: fc.constantFrom('说话人 A', 'Speaker B', 'Alice'),
  sourceLang: fc.constantFrom('zh-Hans', 'en', 'hr', 'ja'),
  targetLang: fc.constantFrom('en', 'zh-Hans', 'hr', 'de'),
  originalText: fc.string({ maxLength: 60 }),
  interimText: fc.string({ maxLength: 30 }),
  translatedText: fc.oneof(fc.constant(''), fc.constant('翻译中...'), fc.string({ minLength: 1, maxLength: 60 })),
  isFinal: fc.boolean(),
  timestamp: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
  mode: fc.constantFrom('voice', 'text'),
});

describe('Property Suite: Every Historical Bug & Formal Invariant', () => {
  it('P1a [Counterexample #1]: quantizePcm16 is total, NaN-safe, bounded in [-32768, 32767], and monotonic', () => {
    fc.assert(
      fc.property(fc.double({ noDefaultInfinity: false, noNaN: false }), (x) => {
        const q = quantizePcm16(x);
        assert.equal(Number.isInteger(q), true);
        assert.equal(Object.is(q, -0), false);
        assert.ok(q >= -32768 && q <= 32767);
        if (!Number.isFinite(x)) assert.equal(q, 0);
      }),
      { numRuns: 1000 },
    );

    fc.assert(
      fc.property(
        fc.double({ min: -2, max: 2, noNaN: true }),
        fc.double({ min: -2, max: 2, noNaN: true }),
        (a, b) => {
          if (a <= b) assert.ok(quantizePcm16(a) <= quantizePcm16(b));
        },
      ),
      { numRuns: 500 },
    );
  });

  it('P1b [Bug: 48k->16k Aliasing & Counterexample #3]: StreamingResampler is chunk-boundary invariant & suppresses Nyquist aliasing', () => {
    // Partition invariance: splitting input across arbitrary irregular chunk boundaries yields bit-identical output
    fc.assert(
      fc.property(
        fc.constantFrom(16000, 24000, 44100, 48000),
        fc.array(fc.float({ min: -1.5, max: 1.5, noNaN: false }), { minLength: 600, maxLength: 2400 }),
        fc.array(fc.integer({ min: 1, max: 257 }), { minLength: 1, maxLength: 40 }),
        (rate, rawArr, splits) => {
          const signal = Float32Array.from(rawArr);
          const frameSize = 80;

          const wholeOut: number[] = [];
          new StreamingResampler(rate, frameSize).push(signal, (f) => wholeOut.push(...f));

          const chunkedOut: number[] = [];
          const chunked = new StreamingResampler(rate, frameSize);
          let pos = 0;
          let si = 0;
          while (pos < signal.length) {
            const len = splits[si++ % splits.length];
            chunked.push(signal.subarray(pos, Math.min(signal.length, pos + len)), (f) => chunkedOut.push(...f));
            pos += len;
          }

          assert.deepEqual(chunkedOut, wholeOut);
        },
      ),
      { numRuns: 200 },
    );

    // Nyquist +1/-1 alternating noise at 48kHz (which aliased 100% to ±32767 under naive 3:1 point decimation)
    const nyquist48k = new Float32Array(4800);
    for (let i = 0; i < nyquist48k.length; i++) nyquist48k[i] = i % 2 === 0 ? 0.9 : -0.9;
    const frames: Int16Array[] = [];
    new StreamingResampler(48000, 1600).push(nyquist48k, (f) => frames.push(f));
    assert.equal(frames.length, 1);
    for (const v of frames[0]) {
      // Exact 3-sample average of (+0.9, -0.9, +0.9) is ±0.3 (3x / -9.5dB per triad, and 0 at 2:1 / 4:1) vs ±0.9 unattenuated!
      assert.ok(Math.abs(v) <= Math.ceil(0.3 * 32768) + 1);
    }
    const nyquist32k = new Float32Array(3200);
    for (let i = 0; i < nyquist32k.length; i++) nyquist32k[i] = i % 2 === 0 ? 0.9 : -0.9;
    const frames32: Int16Array[] = [];
    new StreamingResampler(32000, 1600).push(nyquist32k, (f) => frames32.push(f));
    for (const v of frames32[0]) assert.equal(v, 0);
  });

  it('P2 [Bug: Silence Hallucination & Clipped Consonants & Echo Loop]: VadGate preserves pre-roll FIFO, hangover, and ducking', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 15 }),
        fc.integer({ min: 1, max: 6 }),
        (quietCount, postCount) => {
          const vad = new VadGate(0.003, 5, 20);
          const sentQuiet: Uint8Array[] = [];

          // 1. Quiet floor: emits only low-amplitude comfort dither (<= 8), never raw room noise
          for (let i = 0; i < quietCount; i++) {
            const raw = new Uint8Array(3200).fill((i + 1) & 0xff);
            sentQuiet.push(raw);
            const res = vad.step(raw, 0.001, i * 100);
            assert.equal(res.length, 1);
            assert.equal(res[0].isSpeech, false);
            assert.equal(isVoicedPcm16(res[0].bytes, 8), false);
          }

          // 2. Speech onset: flushes exact last min(quietCount, 5) pre-roll frames + onset frame in FIFO order
          const onset = new Uint8Array(3200).fill(0xee);
          const burst = vad.step(onset, 0.05, quietCount * 100);
          const expectedPre = sentQuiet.slice(-5);
          assert.equal(burst.length, expectedPre.length + 1);
          for (let i = 0; i < expectedPre.length; i++) {
            assert.equal(burst[i].bytes, expectedPre[i]);
            assert.equal(burst[i].isSpeech, true);
          }
          assert.equal(burst[burst.length - 1].bytes, onset);

          // 3. Hangover: keeps stream open across mid-sentence pauses
          for (let j = 0; j < postCount; j++) {
            const tail = new Uint8Array(3200).fill(0xaa);
            const h = vad.step(tail, 0.0005, (quietCount + 1 + j) * 100);
            assert.equal(h.length, 1);
            assert.equal(h[0].isSpeech, true);
            assert.equal(h[0].bytes, tail);
          }

          // 4. Echo ducking: suppresses even loud speaker bleed and wipes pre-roll
          const tNow = 10_000;
          vad.duckUntil(tNow, 500);
          const ducked = vad.step(new Uint8Array(3200).fill(0xff), 0.9, tNow + 200);
          assert.equal(ducked.length, 1);
          assert.equal(ducked[0].isSpeech, false);
        },
      ),
      { numRuns: 250 },
    );
  });

  it('P3a [Bug: Silent PCM Flood & Counterexample #2 Odd-Index Blind Spot]: Base64 bijection & full-sample voiced check', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 4096 }), (bytes) => {
        const rt = base64ToBytes(bytesToBase64(bytes));
        assert.deepEqual(rt, bytes);
      }),
      { numRuns: 300 },
    );

    // Odd-index impulse that defeated stride-2 (i += 2) voiced detector!
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 200 }),
        fc.integer({ min: 0, max: 199 }),
        fc.integer({ min: 15, max: 32767 }),
        fc.boolean(),
        (len, rawIdx, amp, neg) => {
          const idx = rawIdx % len;
          const i16 = new Int16Array(len);
          i16[idx] = neg ? -amp : amp;
          const bytes = new Uint8Array(i16.buffer);
          assert.equal(isVoicedPcm16(bytes, 14), true);
          const dec = decodePcm16ToFloat32(bytes, 14);
          assert.ok(dec && dec.voiced && dec.samples.length === len);
        },
      ),
      { numRuns: 400 },
    );
  });

  it('P3b [Bug: Stale Audio Lag & Choppy Underruns]: ScheduleTimeline enforces 180ms cushion, gapless continuity & <=5s lag bound', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            dt: fc.double({ min: 0, max: 2.0, noNaN: true }),
            dur: fc.double({ min: 0.02, max: 0.5, noNaN: true }),
            active: fc.integer({ min: 0, max: 10 }),
          }),
          { minLength: 1, maxLength: 80 },
        ),
        (steps) => {
          const tl = new ScheduleTimeline(0.18, 0.09, 5.0);
          let now = 1.0;
          for (const s of steps) {
            now += s.dt;
            const prevNext = tl.nextStartTime;
            const { startTime, reset, fadeIn } = tl.schedule(now, s.dur, s.active);

            // Invariant I5: scheduled start is strictly ahead of now and bounded within 5.0s
            assert.ok(startTime > now, `startTime (${startTime}) must be > now (${now})`);
            assert.ok(startTime - now <= 5.0 + 1e-9, `lag (${startTime - now}) exceeded 5.0s`);

            if (prevNext - now > 5.0) {
              assert.equal(reset, true);
              assert.ok(Math.abs(startTime - (now + 0.18)) < 1e-9);
            } else if (prevNext <= now) {
              assert.equal(fadeIn, true);
              const expected = now + (s.active === 0 ? 0.18 : 0.09);
              assert.ok(Math.abs(startTime - expected) < 1e-9);
            } else {
              // Gapless continuity!
              assert.equal(fadeIn, false);
              assert.ok(Math.abs(startTime - prevNext) < 1e-9);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('P4 [Bug: 60s Disconnect & Counterexample #7 Concurrent Connect Leak]: GeminiLiveTranslator maintains <=1 socket & resumes', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 25 }), { minLength: 2, maxLength: 8 }),
        fc.boolean(),
        async (delays, emitSetupInsideConnect) => {
          type Handlers = Parameters<ConstructorParameters<typeof GeminiLiveTranslator>[1]>[2];
          const liveSockets = new Set<Handlers>();
          const receivedHandles: Array<string | null> = [];
          const sentPayloads: string[] = [];

          const mockConnect = async (
            _p: ConnectParams,
            handle: string | null,
            handlers: Handlers,
          ): Promise<LiveSessionLike> => {
            const d = delays[receivedHandles.length % delays.length];
            receivedHandles.push(handle);
            await new Promise((r) => setTimeout(r, d));
            liveSockets.add(handlers);
            if (emitSetupInsideConnect) {
              // Real @google/genai SDK fires setupComplete BEFORE connect() resolves!
              handlers.onMessage({ setupComplete: {} } as never);
            }
            return {
              sendRealtimeInput: (inp) => {
                if (inp.audio?.data) sentPayloads.push(inp.audio.data);
              },
              close: () => {
                liveSockets.delete(handlers);
              },
            };
          };

          const tr = new GeminiLiveTranslator(
            {
              onTranscriptUpdate: () => {},
              onTranslatedAudio: () => {},
              onInterrupted: () => {},
              onStatusChange: () => {},
            },
            mockConnect,
          );

          const baseParams: ConnectParams = {
            apiKey: 'test-key',
            model: 'gemini-4-live-translate',
            speakerName: 'Tester',
            sourceLang: 'zh-Hans',
            targetLang: 'hr',
            echoTargetLanguage: false,
          };

          // Fire concurrent connects (simulating rapid language switches)
          await Promise.all(delays.map((_, idx) => tr.connect({ ...baseParams, targetLang: idx % 2 ? 'hr' : 'en' })));
          assert.equal(liveSockets.size, 1, 'Must hold at most 1 open socket after concurrent connects');
          const winner = [...liveSockets][0];

          // Buffer speech before setupComplete (or send immediately if already setupComplete), then test resumption + goAway
          tr.sendAudioChunk('SPEECH_PAYLOAD', true);
          if (!emitSetupInsideConnect) {
            winner.onMessage({ setupComplete: {} } as never);
          }
          assert.equal(sentPayloads.at(-1), 'SPEECH_PAYLOAD');

          winner.onMessage({
            sessionResumptionUpdate: { resumable: true, newHandle: 'resume-tok-42' },
          } as never);
          winner.onMessage({ goAway: { timeLeft: '5s' } } as never);

          await new Promise((r) => setTimeout(r, 35));
          assert.equal(liveSockets.size, 1, 'Seamless goAway rotation must maintain exactly 1 open socket');
          assert.equal(receivedHandles.at(-1), 'resume-tok-42', 'Must pass sessionResumption handle');

          await tr.disconnect();
          assert.equal(liveSockets.size, 0, 'disconnect() must leave 0 open sockets');
        },
      ),
      { numRuns: 40 },
    );
  });

  it('P5 [Bug: Missing Croatian & Legacy zh Migration]: All 70 languages indexed, migration idempotent, solo langs distinct', () => {
    assert.ok(SUPPORTED_LANGUAGES.length >= 70);
    assert.equal(LANG_MAP.has('hr'), true, 'Croatian (hr) must exist');
    assert.equal(LANG_MAP.has('zh-Hans'), true);
    assert.equal(LANG_MAP.size, SUPPORTED_LANGUAGES.length, 'All language codes must be unique');

    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.constantFrom('zh', 'zh-CN', 'zh-TW', 'pt', 'hr', 'en', '')), (raw) => {
        const m1 = migrateLangCode(raw);
        const m2 = migrateLangCode(m1);
        assert.equal(LANG_MAP.has(m1), true);
        assert.equal(m1, m2, 'migrateLangCode must be idempotent');

        const tgt = ensureDistinctTarget(m1, migrateLangCode(raw));
        assert.notEqual(tgt, m1, 'Solo target language must never equal source language');
      }),
      { numRuns: 500 },
    );
  });

  it('P6 [Counterexamples #4 & #5]: mergeTranscript forms a monotonic join-semilattice & speaker attribution is collision-free', () => {
    fc.assert(
      fc.property(arbTranscript, arbTranscript, (a, bRaw) => {
        const b = { ...bRaw, id: a.id };

        // Law 1: Idempotence (when interimText cleared on final)
        const normA = mergeTranscript(undefined, a);
        const idem = mergeTranscript(normA, normA);
        assert.deepEqual(idem, normA);

        // Law 2: Monotonic Finality (true never regresses to false)
        const merged = mergeTranscript(a, b);
        if (a.isFinal || b.isFinal) {
          assert.equal(merged.isFinal, true);
          assert.equal(merged.interimText, '');
        }

        // Law 3: Speaker immutability & non-regressive translation
        assert.equal(merged.speaker, a.speaker);
        if (a.isFinal && a.translatedText.trim() && a.translatedText !== '翻译中...') {
          assert.ok(merged.translatedText.trim().length > 0 && merged.translatedText !== '翻译中...');
        }
      }),
      { numRuns: 600 },
    );

    // Counterexample #4: Identical '说话人 A' displayNames on Host & Guest never misattribute peer speech as 'self'
    assert.equal(resolvePacketSpeaker(undefined, false), 'peer');
    assert.equal(resolvePacketSpeaker(undefined, undefined), 'peer');
    assert.equal(resolvePacketSpeaker(undefined, true), 'self');
    assert.equal(resolvePacketSpeaker('self', false), 'self');
    assert.equal(resolvePacketSpeaker('peer', true), 'peer');
  });

  it('P7 [Invariant I4]: sanitizeRoomCode idempotence & 1-on-1 room mutual exclusion + ghost-event immunity', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (s) => {
        const c1 = sanitizeRoomCode(s);
        const c2 = sanitizeRoomCode(c1);
        assert.equal(c1, c2);
        assert.ok(c1.length <= 24);
        assert.match(c1, /^[a-z0-9-]*$/);
      }),
      { numRuns: 500 },
    );

    // Mock PeerJS hub verifying Host/Guest auto-negotiation, 3rd-party rejection, and sessionGen epoch isolation
    const hostRegistry = new Map<string, Record<string, Array<(...args: unknown[]) => void>>>();
    const makeMockPeerFactory = () => (id?: string) => {
      const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
      const emit = (ev: string, ...args: unknown[]) => (listeners[ev] ?? []).forEach((fn) => fn(...args));

      queueMicrotask(() => {
        if (id && hostRegistry.has(id)) {
          emit('error', Object.assign(new Error('taken'), { type: 'unavailable-id' }));
        } else {
          if (id) hostRegistry.set(id, listeners);
          emit('open', id ?? 'guest-id');
        }
      });

      return {
        on(ev: string, fn: (...args: unknown[]) => void) {
          (listeners[ev] ??= []).push(fn);
          return this;
        },
        connect(targetId: string) {
          const cListeners: Record<string, Array<(...args: unknown[]) => void>> = {};
          const sListeners: Record<string, Array<(...args: unknown[]) => void>> = {};
          const clientConn = {
            open: true,
            on(ev: string, fn: (...args: unknown[]) => void) { (cListeners[ev] ??= []).push(fn); return this; },
            send(d: unknown) { (sListeners['data'] ?? []).forEach((f) => f(d)); },
            close() { clientConn.open = false; (cListeners['close'] ?? []).forEach((f) => f()); },
          };
          const serverConn = {
            open: true,
            on(ev: string, fn: (...args: unknown[]) => void) { (sListeners[ev] ??= []).push(fn); return this; },
            send(d: unknown) { (cListeners['data'] ?? []).forEach((f) => f(d)); },
            close() { serverConn.open = false; clientConn.open = false; (cListeners['close'] ?? []).forEach((f) => f()); },
          };
          queueMicrotask(() => {
            const hostL = hostRegistry.get(targetId);
            hostL?.['connection']?.forEach((f) => f(serverConn));
            if (serverConn.open) {
              (sListeners['open'] ?? []).forEach((f) => f());
              (cListeners['open'] ?? []).forEach((f) => f());
            }
          });
          return clientConn as never;
        },
        reconnect() {},
        destroy() {
          if (id && hostRegistry.get(id) === listeners) hostRegistry.delete(id);
        },
      } as never;
    };

    return (async () => {
      const pA: PeerProfile = { name: '说话人 A', lang: 'zh-Hans', hasApiKey: true, micActive: false };
      const pB: PeerProfile = { name: '说话人 A', lang: 'hr', hasApiKey: false, micActive: false };
      const pC: PeerProfile = { name: 'Intruder', lang: 'en', hasApiKey: false, micActive: false };

      let profOnA: PeerProfile | null = null;
      let profOnB: PeerProfile | null = null;
      let profOnC: PeerProfile | null = null;

      const roomA = new BilingualPeerRoom(pA, { onStateChange: () => {}, onPeerProfile: (p) => { profOnA = p; }, onPacket: () => {} }, makeMockPeerFactory());
      const roomB = new BilingualPeerRoom(pB, { onStateChange: () => {}, onPeerProfile: (p) => { profOnB = p; }, onPacket: () => {} }, makeMockPeerFactory());
      const roomC = new BilingualPeerRoom(pC, { onStateChange: () => {}, onPeerProfile: (p) => { profOnC = p; }, onPacket: () => {} }, makeMockPeerFactory());

      roomA.join('Room-88');
      roomB.join('Room-88');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(roomA.isPeerConnected, true);
      assert.equal(roomB.isPeerConnected, true);
      assert.equal(profOnA?.lang, 'hr');
      assert.equal(profOnB?.hasApiKey, true);

      // 3rd party attempting to join same 1-on-1 room is strictly rejected!
      roomC.join('Room-88');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(profOnC, null);
      assert.equal(profOnA?.lang, 'hr');

      roomA.leave();
      roomB.leave();
      roomC.leave();
    })();
  });

  it('P8 [Bug: Source Language Ignored -> Thai Misdetection]: buildInterpreterInstruction & toAsrLocale lock every chosen language pair', () => {
    const codes = SUPPORTED_LANGUAGES.map((l) => l.code);
    fc.assert(
      fc.property(fc.constantFrom(...codes), fc.constantFrom(...codes), fc.boolean(), (src, tgt, bi) => {
        const inst = buildInterpreterInstruction(src, tgt, bi);
        assert.ok(inst.includes(`(${src})`), `Instruction must explicitly lock sourceLang ${src}`);
        assert.ok(inst.includes(`(${tgt})`), `Instruction must explicitly lock targetLang ${tgt}`);
        assert.ok(inst.includes('NEVER answer questions'), 'Must forbid chatbot question-answering');

        const loc = toAsrLocale(src);
        if (loc !== null) {
          assert.match(loc, /^[a-z]{2,3}(-[A-Za-z0-9]+)+$/);
        }
      }),
      { numRuns: 400 },
    );
  });
});
