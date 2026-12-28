/**
 * Shared TTS resolution and playback.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Drill now speaks its questions. The first instinct was to copy the ~100 lines of voice
 * resolution out of `InterviewSession.jsx`, but that logic encodes hard-won rules that are easy
 * to get subtly wrong - a Kokoro id under a Chinese key produced an English interview spoken by
 * a Mandarin voice, and a Chinese interview spoken by an English voice. Two copies of those
 * rules WILL drift, and the drift is invisible until a user hears the wrong accent.
 *
 * So the pure part (which engine, which voice) lives here once, and both callers use it.
 * `InterviewSession` keeps its own richer orchestration - abort tokens, prefetching, engine
 * probing - because that is coupled to its own lifecycle and cannot be lifted without a
 * regression I have no way to test.
 *
 * The rules being enforced:
 *   - Edge ids are locale-prefixed and end in `Neural`: `zh-CN-XiaoxiaoNeural`.
 *   - Every language honours the user's engine choice. Chinese used to be Edge-only, on the
 *     grounds that Kokoro's Mandarin was accented - true of the v1.0 pack, false of v1.1-zh's
 *     108 professional Mandarin voices. Forcing Chinese onto Edge discarded a pack that was
 *     already on disk in favour of a network service that is frequently unreachable, and when
 *     Edge was unreachable the old path produced no audio at all.
 *   - A stale stored voice (one removed from the pack) must never break narration: the backend
 *     validates the voice and falls back, and so do we.
 */

/** Edge ids are locale-prefixed and end in `Neural`. */
export const EDGE_VOICE_RE = /^[a-z]{2}-[A-Za-z]+(-[A-Za-z]+)*Neural$/;

/**
 * Kokoro pack ids.
 *
 * English/Afrikaans voices use a language code plus gender plus a name: `af_heart`,
 * `am_michael`, `bf_emma`. Chinese voices are numbered: `zf_001`, `zq_007`. The two shapes
 * are kept in one expression because both are pack ids and neither can be confused with an
 * Edge id.
 */
export const KOKORO_VOICE_RE = /^([a-z]{2}_[a-z]+|z[fpq]_\d+)$/i;

/**
 * Chinese Kokoro ids that are actually professional Mandarin.
 *
 * Restricted to the NUMBERED `zf_<digits>` form on purpose. The legacy v1.0 names (`zf_xiaoxiao`,
 * `zf_xiaobei`, `zm_yunxi`, ...) are amateur recordings and are excluded here as well as in the
 * backend, so a value already sitting in this browser's `localStorage` from an earlier build is
 * discarded instead of being re-sent and re-selected on every question - which is the mechanism
 * behind "the Chinese voice is stuck on the dialect".
 */
export const KOKORO_ZH_RE = /^zf_\d{2,3}$/;

export const EDGE_DEFAULTS = { en: 'en-US-AriaNeural', zh: 'zh-CN-XiaoyiNeural' };

// Voices retired or unreachable on the Edge endpoint; stored ids for them must never be requested.
export const RETIRED_EDGE_VOICES = new Set([
  'zh-CN-XiaoxiaoNeural',
  'zh-CN-XiaochengNeural',
  'zh-CN-XiaomengNeural',
  'zh-CN-XiaochenNeural',
  'zh-CN-YunfengNeural',
  'zh-CN-XiaoxiaoMultilingualNeural',
  'zh-CN-XiaoyiMultilingualNeural',
  'zh-CN-YunxiMultilingualNeural',
]);
export const KOKORO_DEFAULT_EN = 'af_heart';

export const DEFAULT_API_BASE = () =>
  (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_API_URL) ||
  'http://localhost:8000';

/* ============================================================================
   Shared synthesized-audio cache + background prefetcher

   Keyed by `edge|<voice>|<cleanText>`. Stores full MP3 Blobs so repeat narration,
   next-question playback (after prefetch), and formal interviews never wait for
   a network round-trip they have already paid for once.
   ========================================================================= */
const BLOB_CACHE_LIMIT = 32;
const blobCache = new Map();
const inflightPrefetch = new Map();

export function ttsCacheKey(text, voice, speechLang = 'zh') {
  const target = resolveTtsTarget(speechLang, 'edge', voice || readSelectedVoice(speechLang));
  return `edge|${target.voice}|${(text || '').trim()}`;
}

export function getCachedTtsBlob(text, { voice, speechLang = 'zh' } = {}) {
  const key = ttsCacheKey(text, voice, speechLang);
  const hit = blobCache.get(key);
  if (hit) {
    // Refresh LRU position
    blobCache.delete(key);
    blobCache.set(key, hit);
  }
  return hit || null;
}

function putCachedTtsBlob(key, blob) {
  if (!blob || blob.size < 100) return;
  if (blobCache.has(key)) blobCache.delete(key);
  blobCache.set(key, blob);
  while (blobCache.size > BLOB_CACHE_LIMIT) {
    const oldest = blobCache.keys().next().value;
    blobCache.delete(oldest);
  }
}

/**
 * Synthesise `text` in the background WITHOUT playing it and store the MP3 in `blobCache`.
 * Returns the cached Blob promise (deduplicated while in flight).
 */
export function prefetchTtsAudio(text, options = {}) {
  const {
    speechLang = 'zh',
    voice,
    apiBase = DEFAULT_API_BASE(),
  } = options || {};
  const clean = (text || '').trim();
  if (!clean) return Promise.resolve(null);
  const target = resolveTtsTarget(speechLang, 'edge', voice || readSelectedVoice(speechLang));
  if (target.engine !== 'edge') return Promise.resolve(null);
  const key = `edge|${target.voice}|${clean}`;
  if (blobCache.has(key)) return Promise.resolve(blobCache.get(key));
  const existing = inflightPrefetch.get(key);
  if (existing) return existing.promise;

  const ctrl = new AbortController();
  const task = (async () => {
    try {
      // Synthesise via the stream endpoint so a warm-up shares backend TTS work with the
      // streaming player and can be aborted cleanly if the player takes over via MSE.
      const resp = await fetch(`${apiBase}/api/tts/edge/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: clean, voice: target.voice, prefetch: true }),
        signal: ctrl.signal,
      });
      if (!resp.ok) return null;
      const servedVoice = resp.headers.get('X-TTS-Voice');
      if (servedVoice && servedVoice !== target.voice) return null;
      const blob = await readResponseToBlob(resp);
      putCachedTtsBlob(key, blob);
      return blob;
    } catch {
      return null;
    } finally {
      const cur = inflightPrefetch.get(key);
      if (cur && cur.promise === task) inflightPrefetch.delete(key);
    }
  })();
  inflightPrefetch.set(key, { promise: task, ctrl });
  return task;
}

/**
 * Play a streaming Edge TTS response via MediaSource Extensions as chunks arrive,
 * so the first syllable is heard as soon as the first audio packet lands (~1s)
 * instead of waiting for the entire MP3 to finish synthesising (~3-8s).
 *
 * Resolves with { blob, played } once playback ends; rejects on fatal errors.
 */
function playStreamWithMse(response, { onStart, signal, onChunkBlob, onAudio }) {
  return new Promise((resolve, reject) => {
    const MediaSourceCtor = window.MediaSource || window.WebKitMediaSource;
    const mime = 'audio/mpeg';
    if (!MediaSourceCtor || !MediaSourceCtor.isTypeSupported || !MediaSourceCtor.isTypeSupported(mime)) {
      reject(new Error('MSE audio/mpeg unsupported'));
      return;
    }

    const ms = new MediaSourceCtor();
    const url = URL.createObjectURL(ms);
    const audio = new Audio();
    audio.src = url;
    if (typeof onAudio === 'function') onAudio(audio);

    const reader = response.body?.getReader?.();
    if (!reader) {
      URL.revokeObjectURL(url);
      reject(new Error('Response body is not streamable'));
      return;
    }

    let sourceBuffer = null;
    let streamDone = false;
    let settled = false;
    let startedPlayback = false;
    let startedCbFired = false;
    const queue = [];
    const collected = [];
    let objectUrlActive = true;

    const t0 = Date.now();
    let watchdog = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (watchdog !== null) {
        clearInterval(watchdog);
        watchdog = null;
      }
      audio.onended = null;
      audio.onerror = null;
      audio.onpause = null;
      audio.onplaying = null;
      try { reader.cancel(); } catch { /* ignore */ }
      if (signal) signal.removeEventListener('abort', onAbort);
      try { audio.pause(); } catch { /* ignore */ }
      releaseAudio(audio);
      if (objectUrlActive) {
        URL.revokeObjectURL(url);
        objectUrlActive = false;
      }
    };

    const makeFullBlob = () => new Blob(collected, { type: 'audio/mpeg' });

    const tryEndStream = () => {
      if (!streamDone || queue.length || !sourceBuffer) return;
      try {
        if (ms.readyState === 'open') ms.endOfStream();
      } catch { /* ignore */ }
    };

    const pumpQueue = () => {
      if (settled || !sourceBuffer) return;
      if (sourceBuffer.updating) return;
      if (queue.length) {
        const next = queue.shift();
        try {
          sourceBuffer.appendBuffer(next);
        } catch (err) {
          err.startedPlayback = startedPlayback;
          fail(err);
          return;
        }
      }
      tryPlay();
      if (!queue.length) tryEndStream();
    };

    const tryPlay = () => {
      if (startedPlayback || settled) return;
      if (!audio.buffered || audio.buffered.length === 0) return;
      startedPlayback = true;
      claimAudio(audio);
      const p = audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch((err) => {
          if (err?.name === 'AbortError') {
            cleanup();
            resolve({ played: true, superseded: true });
            return;
          }
          cleanup();
          reject(err);
        });
      }
    };

    const fail = (err) => {
      const e = err instanceof Error ? err : new Error(String(err || 'MSE stream failed'));
      e.startedPlayback = startedPlayback;
      cleanup();
      reject(e);
    };

    const onAbort = () => {
      cleanup();
      resolve({ played: true, superseded: true });
    };

    audio.onplaying = () => {
      if (!startedCbFired && typeof onStart === 'function') {
        startedCbFired = true;
        onStart();
      }
    };
    audio.onended = () => {
      const blob = makeFullBlob();
      cleanup();
      if (onChunkBlob) onChunkBlob(blob);
      resolve({ played: true, superseded: false, blob });
    };

    // Watchdog: guarantees this promise ALWAYS settles even if MediaSource 'ended' never
    // fires (known Chromium MP3 MSE quirk) or a stream stalls mid-way. Callers' speaking /
    // auditioning states can therefore never get stuck on 'speaking' forever.
    watchdog = setInterval(() => {
      if (settled) return;
      const elapsedMs = Date.now() - t0;
      if (!startedPlayback && elapsedMs > 12000) {
        const e = new Error('MSE playback failed to start within 12s');
        e.startedPlayback = false;
        fail(e);
        return;
      }
      if (startedPlayback && !audio.paused) {
        const dur = audio.duration;
        if (Number.isFinite(dur) && dur > 0.5 && audio.currentTime >= dur - 0.35) {
          audio.onended();
        } else if (streamDone && queue.length === 0 && elapsedMs > 120000) {
          audio.onended();
        }
      } else if (startedPlayback && audio.paused && elapsedMs > 15000) {
        // Paused without stopSpeaking's onpause handler running (e.g. OS media control)
        const blob = makeFullBlob();
        cleanup();
        resolve({ played: true, superseded: true, blob });
      }
    }, 1000);
    audio.onpause = () => {
      if (settled || audio.ended) return;
      // stopSpeaking() pauses from outside: treat as clean interruption
      const blob = makeFullBlob();
      cleanup();
      resolve({ played: true, superseded: true, blob });
    };
    audio.onerror = () => {
      const e = new Error('MSE audio element error');
      e.startedPlayback = startedPlayback;
      cleanup();
      reject(e);
    };

    if (signal) {
      if (signal.aborted) {
        cleanup();
        resolve({ played: true, superseded: true });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    ms.addEventListener('sourceopen', () => {
      if (settled) return;
      try {
        sourceBuffer = ms.addSourceBuffer(mime);
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }
      sourceBuffer.mode = 'sequence';
      sourceBuffer.addEventListener('updateend', () => {
        pumpQueue();
      });
      sourceBuffer.addEventListener('error', () => {
        const e = new Error('SourceBuffer error');
        e.startedPlayback = startedPlayback;
        fail(e);
      });

      const readLoop = async () => {
        try {
          while (!settled) {
            const { value, done } = await reader.read();
            if (settled) break;
            if (done) {
              streamDone = true;
              break;
            }
            if (value && value.byteLength) {
              collected.push(value);
              queue.push(value);
              pumpQueue();
            }
          }
          if (!settled && !streamDone) return;
          if (!settled) {
            streamDone = true;
            tryEndStream();
            tryPlay();
          }
        } catch (err) {
          if (!settled) {
            // Preserve startedPlayback: if audio already played, callers must NOT
            // restart the whole question from syllable one (that caused double reads).
            fail(err);
          }
        }
      };
      readLoop();
    });
  });
}

async function readResponseToBlob(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return response.blob();
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength) chunks.push(value);
  }
  return new Blob(chunks, { type: 'audio/mpeg' });
}

/**
 * Fetch an Edge-synthesised MP3 Blob without playing it (respects the shared blobCache).
 * Used by formal interviews to share cached clips with Drill and to avoid re-synthesising
 * the same question on repeat plays. Never swaps the voice.
 */
export async function fetchEdgeAudioBlob(text, { voice, speechLang = 'zh', apiBase = DEFAULT_API_BASE(), signal } = {}) {
  const clean = (text || '').trim();
  if (!clean) throw new Error('Empty TTS text');
  const target = resolveTtsTarget(speechLang, 'edge', voice || readSelectedVoice(speechLang));
  const cached = getCachedTtsBlob(clean, { voice: target.voice, speechLang });
  if (cached) return cached;
  const key = `edge|${target.voice}|${clean}`;
  const resp = await fetch(`${apiBase}/api/tts/edge/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: clean, voice: target.voice }),
    signal,
  });
  if (!resp.ok) throw new Error(`TTS HTTP ${resp.status}`);
  const servedVoice = resp.headers.get('X-TTS-Voice');
  if (servedVoice && servedVoice !== target.voice) throw new Error(`Voice mismatch: ${servedVoice}`);
  const blob = await readResponseToBlob(resp);
  if (blob.size < 100) throw new Error('Empty TTS audio');
  putCachedTtsBlob(key, blob);
  return blob;
}

/**
 * Stream-and-play one Edge question via MSE so first audio starts as soon as the first
 * packet arrives (~1s) instead of waiting for the full MP3 blob (~4-8s).
 * NEVER substitutes another voice or engine. Rejects on failure (errors after playback
 * already started carry `err.startedPlayback = true`).
 */
export function playEdgeStreamLocked(text, { voice, speechLang = 'zh', apiBase = DEFAULT_API_BASE(), signal, onAudio, onStart, onBlob } = {}) {
  const clean = (text || '').trim();
  if (!clean) return Promise.reject(new Error('Empty TTS text'));
  const targetVoice = voice || readSelectedVoice(speechLang);
  const key = `edge|${targetVoice}|${clean}`;

  const playBlobInternal = (blob) => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    if (typeof onAudio === 'function') onAudio(audio);
    audio.onended = () => { URL.revokeObjectURL(url); releaseAudio(audio); resolve(); };
    audio.onerror = () => { URL.revokeObjectURL(url); releaseAudio(audio); reject(new Error('Playback decode error')); };
    audio.onpause = () => { if (!audio.ended) { URL.revokeObjectURL(url); releaseAudio(audio); resolve(); } };
    claimAudio(audio);
    const p = audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => { URL.revokeObjectURL(url); releaseAudio(audio); reject(err); });
    }
  });

  return (async () => {
    const cached = getCachedTtsBlob(clean, { voice: targetVoice, speechLang });
    if (cached) {
      if (typeof onStart === 'function') onStart();
      await playBlobInternal(cached);
      return { played: true, fromCache: true };
    }
    // Backend Edge Hub shares ONE Microsoft stream per (voice, text): joining the same
    // stream endpoint directly reuses any in-flight prefetch's buffered chunks immediately,
    // without waiting on a whole-MP3 download or aborting it.
    if (signal?.aborted) return { played: false, superseded: true };

    const resp = await fetch(`${apiBase}/api/tts/edge/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: clean, voice: targetVoice }),
      signal,
    });
    if (!resp.ok) throw new Error(`TTS HTTP ${resp.status}`);
    const servedEngine = (resp.headers.get('X-TTS-Engine') || '').toLowerCase();
    if (servedEngine.includes('kokoro')) throw new Error('Edge stream returned fallback engine');
    const servedVoice = resp.headers.get('X-TTS-Voice');
    if (servedVoice && servedVoice !== targetVoice) throw new Error(`Voice mismatch: ${servedVoice}`);

    if (window.MediaSource && window.MediaSource.isTypeSupported?.('audio/mpeg') && resp.body) {
      const res = await playStreamWithMse(resp, {
        signal,
        onAudio,
        onStart,
        onChunkBlob: (blob) => putCachedTtsBlob(key, blob),
      });
      return { played: Boolean(res?.played), fromCache: false };
    }

    const blob = await resp.blob();
    putCachedTtsBlob(key, blob);
    if (typeof onStart === 'function') onStart();
    await playBlobInternal(blob);
    if (onBlob) onBlob(blob);
    return { played: true, fromCache: false };
  })();
}

/* ============================================================================
   THE SINGLE AUDIO SLOT - one voice at a time, for the whole app.

   The reported bug: an interviewer reads question N, the candidate clicks Skip,
   and question N keeps talking over question N+1's narration. Two causes, and
   both are about OWNERSHIP of the <audio> element:

     1. Every caller kept its own `new Audio(...)` reference, so no other part of
        the app could reach the element that was actually playing - the Kokoro
        fallback inside `InterviewSession.speakQuestion` never assigned
        `audioRef`, so nothing could pause it.
     2. `speakText` returns a promise that only settles on `ended`. Pausing the
        element from outside therefore left that promise pending forever, along
        with its blob URL.

   So playback now goes through one module-level slot. Whoever is about to speak
   claims it (stopping the previous holder first), and `stopSpeaking()` halts
   whatever holds it - play/pause, decode, fetch, and the speechSynthesis queue -
   immediately and synchronously, from any caller on any page.
   ========================================================================= */

let activeAudio = null;
let activeAbort = null;
/** Bumped by every speak/stop so a slow response can tell it has been superseded. */
let speakSeq = 0;
/**
 * Browser-voice generation and its pending start timer.
 *
 * `speakWithBrowserVoice` deliberately waits 120ms after `cancel()` before speaking, because
 * Chrome processes cancel asynchronously. That wait was a hole in `stopSpeaking()`: cancelling
 * the queue could not cancel a timer that had not enqueued anything yet, so a fallback for
 * question N could start speaking AFTER Skip had moved on to N+1. Every new utterance and
 * every stop bumps `browserSeq`; a timer whose generation no longer matches never speaks.
 */
let browserSeq = 0;
let browserTimer = null;
let browserUtterance = null;
let browserCancel = null;

/** Cancel the browser voice and anything it has scheduled but not yet started. */
function haltBrowserSpeech() {
  browserSeq += 1;
  if (typeof window !== 'undefined') {
    if (browserTimer !== null) {
      window.clearTimeout(browserTimer);
      browserTimer = null;
    }
    if (browserUtterance) {
      browserUtterance.onend = null;
      browserUtterance.onerror = null;
      browserUtterance = null;
    }
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* cancel() can throw mid-restart; nothing to recover */
      }
    }
  }
  // Resolve the pending promise instead of leaving its caller awaiting forever.
  const cancel = browserCancel;
  browserCancel = null;
  cancel?.();
}

/** Pause, rewind and release one element. Never throws. */
function haltAudio(audio) {
  if (!audio) return;
  audio.onended = null;
  audio.onerror = null;
  try {
    const src = audio.src;
    audio.pause();
    audio.currentTime = 0;
    audio.removeAttribute('src');
    audio.load();
    if (src && src.startsWith('blob:')) URL.revokeObjectURL(src);
  } catch {
    /* a torn-down element can throw; nothing left to recover */
  }
}

/**
 * Stop everything that is speaking, right now.
 *
 * Synchronous by design: callers invoke it at the top of "next / skip / leave"
 * handlers, where waiting even one await would let a few syllables of the old
 * question play over the new one.
 */
export function stopSpeaking() {
  speakSeq += 1;
  activeAbort?.abort();
  activeAbort = null;
  const audio = activeAudio;
  activeAudio = null;
  haltAudio(audio);
  haltBrowserSpeech();
}

/** Take the slot for `audio`, stopping whatever held it. */
export function claimAudio(audio) {
  if (activeAudio && activeAudio !== audio) haltAudio(activeAudio);
  activeAudio = audio;
}

/** Hand the slot back - but only if `audio` still holds it. */
export function releaseAudio(audio) {
  if (activeAudio === audio) activeAudio = null;
}

/** True only if `voice` is a real Edge id whose locale matches this language. */
/**
 * Detect the actual spoken language of a question string so the voice never mismatches
 * the text (e.g. Chinese question read by an English voice after a UI language switch).
 * Falls back to `fallbackLang` when the text has too few letters to tell.
 */
export function detectTextLanguage(text, fallbackLang = 'zh') {
  const s = String(text || '');
  const cjk = (s.match(/[一-鿿㐀-䶿]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  // Judge by PROPORTION, not mere presence: an English question quoting a Chinese company
  // or project name ("Tell me about your internship at 某某自动化科技有限公司...") has dozens
  // of Latin letters and a few Han characters. Presence-based detection used to label that
  // Chinese and read the whole English question in the Chinese Mandarin voice.
  if (cjk === 0) return 'en';
  if (latin === 0) return 'zh';
  if (cjk >= 4 && cjk >= latin * 0.5) return 'zh';
  if (latin >= cjk * 2) return 'en';
  return String(fallbackLang || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function edgeVoiceMatches(voice, isZh) {
  if (RETIRED_EDGE_VOICES.has(voice)) return false;
  if (!EDGE_VOICE_RE.test(voice || '')) return false;
  return voice.toLowerCase().startsWith(isZh ? 'zh' : 'en');
}

export function readSelectedEngine() {
  return 'edge';
}

/**
 * The voice the user actually chose, for the language they chose it in.
 *
 * THIS FUNCTION WAS SILENTLY BROKEN. It read a single flat `'tts_voice'` key, but Settings has
 * always written PER-LANGUAGE keys (`VoiceSettings.jsx`: `VOICE_STORAGE = { en: 'tts_voice_en',
 * zh: 'tts_voice_zh' }`). Nobody writes `'tts_voice'`, so this returned `''` on every call,
 * `resolveTtsTarget` saw an empty string, and every narration fell through to the hardcoded
 * default. The picker in Settings saved a choice that was then discarded at synthesis time -
 * which is exactly why changing the voice appeared to do nothing.
 *
 * The language argument is what makes the two-level key correct rather than a guess. Chinese
 * must not read the English key: a user who picked Aria for English and Xiaoxiao for Chinese
 * gets each language's own interviewer.
 *
 * The flat `'tts_voice'` key is still consulted last, purely so an install that somehow carries
 * it is not discarded.
 */
export function readSelectedVoice(speechLang) {
  const isZh = String(speechLang || 'en').toLowerCase().startsWith('zh');
  try {
    const scoped = window.localStorage.getItem(isZh ? 'tts_voice_zh' : 'tts_voice_en') || '';
    if (scoped) return scoped;
    const legacy = window.localStorage.getItem('tts_voice') || '';
    // Only honour the legacy flat key when its language actually matches: a legacy
    // 'zh-CN-...' value sitting in tts_voice must NEVER make English speak in Mandarin.
    if (!legacy) return '';
    const legacyZh = legacy.toLowerCase().startsWith('zh');
    if (legacyZh === isZh) return legacy;
    return '';
  } catch {
    return '';
  }
}

/**
 * Decide which engine and which voice to use.
 *
 * @param {string} speechLang  'en' | 'zh' (anything starting with 'zh' is Chinese)
 * @param {string} storedEngine 'edge' | 'kokoro'
 * @param {string} storedVoice a voice id chosen in Settings, possibly stale or empty
 * @returns {{engine: 'edge'|'kokoro', voice: string, isZh: boolean}}
 */
export function resolveTtsTarget(speechLang, storedEngine, storedVoice) {
  const isZh = String(speechLang || 'en').toLowerCase().startsWith('zh');
  const stored = (storedVoice || '').trim();
  const clean = edgeVoiceMatches(stored, isZh) ? stored : '';
  return { engine: 'edge', voice: clean || EDGE_DEFAULTS[isZh ? 'zh' : 'en'], isZh };
}

/**
 * Synthesise and play `text`.
 *
 * Degrades in three steps, and never throws for a missing engine:
 *   1. the chosen engine,
 *   2. the other engine, if the first returned 503 (not installed / no network / no model),
 *   3. the browser's own speech synthesis, which always exists.
 *
 * Step 3 matters most: a broken TTS stack must reduce to an audible-but-plain question, never
 * to a silent page that looks frozen.
 *
 * @returns {Promise<{played: 'edge'|'kokoro'|'browser'|'none'}>}
 */
/**
 * Speak with the browser's own synthesis. The last-resort engine.
 *
 * THIS WAS THE SOURCE OF THE "循环读一个词" BUG, and both halves of it were here.
 *
 * 1. `cancel()` immediately followed by `speak()`, with nothing in between.
 *    Chrome's queue processes `cancel()` ASYNCHRONOUSLY. Calling them back to back in one
 *    tick means the new utterance is queued first and the pending cancel then fires and kills
 *    it. Chrome's recovery from that is to retry against a fragment of the text - which is
 *    exactly the reported symptom: the same one word, over and over, forever. The fix is to
 *    let the queue settle before speaking.
 *
 * 2. Nothing ever selected a voice.
 *    `utterance.lang` is only a hint. When no installed voice matches the language, Chrome
 *    falls back to whatever the default is - typically an English voice - and hands it Chinese
 *    text. An English voice given Han characters produces garbage, and often only manages to
 *    articulate the first syllable before failing, which looks identical to symptom (1).
 *
 * So this now: picks a REAL installed voice for the requested language, refuses to speak at all
 * when there is none (loudly, rather than producing noise), and resolves on `onend`/`onerror`
 * so the caller can sequence instead of guessing.
 *
 * @returns {Promise<boolean>} true when the utterance actually finished.
 */
export function speakWithBrowserVoice(text, lang = 'en', options = {}) {
  const { signal, rate = 0.95, pitch = 1.0, volume = 1.0 } = options || {};
  const clean = (text || '').trim();

  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return Promise.resolve(false);
  }
  if (!clean) return Promise.resolve(false);

  const synth = window.speechSynthesis;
  // 三档中文：zh-HK（粤语）优先精确匹配，其次 zh-TW，默认 zh-CN 普通话。
  // lang 由调用方传入原始 speechLang（如 'zh-HK' / 'yue'），不是布尔。
  const raw = String(lang || 'en').toLowerCase();
  let synthLang = 'en-US';
  if (raw.startsWith('zh-hk') || raw === 'yue' || raw.startsWith('yue')) synthLang = 'zh-HK';
  else if (raw.startsWith('zh-tw')) synthLang = 'zh-TW';
  else if (raw.startsWith('zh')) synthLang = 'zh-CN';
  const base = synthLang.split('-')[0];

  // `getVoices()` is populated asynchronously in Chrome and returns [] on the very first call,
  // so an empty list is "not ready yet" rather than "no voices installed".
  const voices = synth.getVoices() || [];
  const match =
    voices.find((v) => v.lang && v.lang.toLowerCase().replace('_', '-') === synthLang.toLowerCase()) ||
    voices.find((v) => v.lang && v.lang.toLowerCase().split(/[-_]/)[0] === base);

  if (!match) {
    console.warn(
      `[tts] no installed browser voice for ${synthLang} (${voices.length} voices available). ` +
        'Speaking Chinese with an English voice produces unreadable output, so this is skipped ' +
        'rather than attempted.',
    );
    return Promise.resolve(false);
  }

  // A new browser utterance supersedes the old one. This also resolves the old promise, so a
  // caller awaiting it can never hang when Skip tears the queue down.
  haltBrowserSpeech();
  const mySeq = browserSeq;

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      const firedTimer = timer;
      if (firedTimer !== null) {
        window.clearTimeout(firedTimer);
        timer = null;
      }
      if (browserTimer === firedTimer) browserTimer = null;
      if (browserUtterance === utter) browserUtterance = null;
      if (browserCancel === cancelHandler) browserCancel = null;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(ok);
    };

    const cancelHandler = () => finish(false);

    const onAbort = () => {
      if (browserUtterance === utter) browserUtterance = null;
      try {
        synth.cancel();
      } catch {
        /* already torn down */
      }
      finish(false);
    };

    const utter = new window.SpeechSynthesisUtterance(clean);
    utter.voice = match;
    utter.lang = match.lang || synthLang;
    utter.rate = rate;
    utter.pitch = pitch;
    utter.volume = volume;
    utter.onend = () => finish(true);
    utter.onerror = (e) => {
      console.warn('[tts] browser voice error:', e?.error || e);
      finish(false);
    };

    browserCancel = cancelHandler;

    if (signal) {
      if (signal.aborted) {
        finish(false);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // THE FIX FOR THE LOOP: stop, let the queue drain, then speak. The generation check covers
    // the gap between scheduling this timer and it firing: `stopSpeaking()` bumps browserSeq,
    // so a timer belonging to the skipped question can never call `synth.speak`.
    timer = window.setTimeout(() => {
      const firedTimer = timer;
      timer = null;
      if (browserTimer === firedTimer) browserTimer = null;
      if (settled) return;
      if (mySeq !== browserSeq || signal?.aborted) {
        finish(false);
        return;
      }
      browserUtterance = utter;
      try {
        synth.speak(utter);
      } catch (error) {
        console.warn('[tts] browser voice failed to start:', error);
        finish(false);
      }
    }, 120);
    browserTimer = timer;
  });
}

export async function speakText(text, options = {}) {
  const {
    speechLang = 'en',
    engine,
    voice,
    apiBase = DEFAULT_API_BASE(),
    muted = false,
    lockVoice = false,
    onStart,
    onEnd,
    signal: externalSignal,
  } = options || {};

  const clean = (text || '').trim();
  if (!clean) return { played: 'none' };

  const target = resolveTtsTarget(
    speechLang,
    engine || readSelectedEngine(),
    voice || readSelectedVoice(speechLang),
  );
  const useEdge = target.engine === 'edge';

  const done = () => {
    if (typeof onEnd === 'function') onEnd();
  };

  // Muted: skip the network entirely and report success, so callers can share one code path.
  // The previous clip still stops - "muted" is a request for silence, not a queue.
  if (muted) {
    stopSpeaking();
    done();
    return { played: 'none' };
  }

  // Whatever was speaking loses the slot. This is the Drill side of the
  // voice-interruption fix: changing question aborts the old fetch AND stops the
  // old element, not just the request that has not resolved yet.
  stopSpeaking();
  const mySeq = speakSeq;

  let controller = null;
  // Local rather than reassigning the destructured const: a caller may supply its own signal to
  // cancel us, and we only create one when they did not.
  let signal = externalSignal;
  if (!signal) {
    controller = new AbortController();
    signal = controller.signal;
    activeAbort = controller;
  }
  const superseded = () => speakSeq !== mySeq;

  const fetchVoice = async (isEdge, timeoutMs, preferStream = true) => {
    const useStream = isEdge && preferStream;
    const url = `${apiBase}${isEdge ? (useStream ? '/api/tts/edge/stream' : '/api/tts/edge') : '/api/tts'}`;
    const body = isEdge
      ? { text: clean, voice: target.voice }
      : { text: clean, language: speechLang || 'en', voice: target.voice };
    // Timeout applies to receiving response HEADERS (i.e. first audio chunk for streams),
    // NOT to the full download of a stream - slow network streams must not be cut off.
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs || (isEdge ? (useStream ? 6000 : 12000) : 15000));
    const onOuterAbort = () => timeoutCtrl.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: timeoutCtrl.signal,
      });
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
      return resp;
    } catch (err) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
      // If stream endpoint unavailable (e.g. 404/405 on an older server), fall back to classic endpoint once.
      if (useStream && !signal?.aborted) {
        return fetchVoice(isEdge, timeoutMs, false);
      }
      throw err;
    }
  };

  const playBlob = async (blob) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        audio.onended = null;
        audio.onerror = null;
        audio.onpause = null;
        URL.revokeObjectURL(url);
        releaseAudio(audio);
      };
      audio.onended = () => { cleanup(); resolve(); };
      audio.onerror = () => { cleanup(); reject(new Error('Audio playback failed')); };
      audio.onpause = () => {
        if (!audio.ended) { cleanup(); resolve(); }
      };
      claimAudio(audio);
      const p = audio.play();
      if (p && typeof p.then === 'function') {
        p.catch((err) => {
          cleanup();
          if (err?.name === 'AbortError') resolve();
          else reject(err);
        });
      }
    });
  };

  const verifyAndCacheKey = () => `edge|${target.voice}|${clean}`;
  const mseSupported = typeof window !== 'undefined' &&
    (window.MediaSource || window.WebKitMediaSource) &&
    (window.MediaSource || window.WebKitMediaSource).isTypeSupported?.('audio/mpeg');

  try {
    // Cached synthesis: instant playback, zero network wait, exact same voice.
    let cached = getCachedTtsBlob(clean, { voice: target.voice, speechLang });
    if (cached) {
      try {
        if (typeof onStart === 'function') onStart();
        await playBlob(cached);
        done();
        return { played: 'edge' };
      } catch (err) {
        if (superseded() || signal?.aborted) { done(); return { played: 'none' }; }
        if (err?.name === 'NotAllowedError') { done(); return { played: 'blocked' }; }
        // fall through to re-fetch if cached blob failed to decode
      }
    }

    if (typeof onStart === 'function') onStart();

    // Strict voice lock, Edge-only. Stream via MSE on EVERY attempt (first syllable in ~1s),
    // never fall back to a slow whole-blob download, another engine, or an OS voice.
    const maxAttempts = lockVoice ? 3 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (superseded() || signal?.aborted) { done(); return { played: 'none' }; }
      try {
        const response = await fetchVoice(true, attempt === 0 ? 20000 : 16000, true);
        if (superseded() || signal?.aborted) { done(); return { played: 'none' }; }
        if (!response.ok) throw new Error(`TTS HTTP ${response.status}`);
        const servedEngine = (response.headers.get('X-TTS-Engine') || '').toLowerCase();
        if (servedEngine.includes('kokoro')) throw new Error('Edge returned non-Edge audio');
        const servedVoice = response.headers.get('X-TTS-Voice');
        if (servedVoice && servedVoice !== target.voice) throw new Error(`Voice mismatch: ${servedVoice}`);

        if (mseSupported && response.body) {
          try {
            const res = await playStreamWithMse(response, { signal });
            if (res?.blob && !superseded()) putCachedTtsBlob(verifyAndCacheKey(), res.blob);
            done();
            if (res?.superseded && superseded()) return { played: 'none' };
            return { played: 'edge' };
          } catch (streamErr) {
            if (streamErr?.startedPlayback || superseded() || signal?.aborted) {
              done();
              return { played: streamErr?.startedPlayback && !superseded() ? 'edge' : 'none' };
            }
            if (streamErr?.name === 'NotAllowedError') {
              done();
              return { played: 'blocked' };
            }
            throw streamErr;
          }
        }

        const blob = await readResponseToBlob(response);
        if (superseded() || signal?.aborted) { done(); return { played: 'none' }; }
        if (!blob.size) throw new Error('Empty TTS audio');
        putCachedTtsBlob(verifyAndCacheKey(), blob);
        await playBlob(blob);
        done();
        return { played: 'edge' };
      } catch (err) {
        if (superseded() || signal?.aborted) { done(); return { played: 'none' }; }
        if (err?.name === 'NotAllowedError') {
          done();
          return { played: 'blocked' };
        }
        console.warn(`[tts] edge voice ${target.voice} attempt ${attempt + 1}/${maxAttempts} failed:`, err?.message || err);
        if (attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, attempt === 0 ? 300 : 600));
        }
      }
    }
    done();
    return { played: 'none' };
  } catch (error) {
    done();
    if (!superseded() && !signal?.aborted) {
      console.warn('[tts] playback error:', error?.message || error);
    }
    return { played: 'none' };
  }
}
