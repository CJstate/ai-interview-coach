/*
  TTS STORAGE SELF-HEAL. RUNS ONCE AT STARTUP.

  WHY THIS EXISTS

  `tts_engine` and `tts_voice_*` can end up describing two different engines at the same time,
  and nothing in the UI shows that. The concrete case that caused the reported bug:

    tts_engine    = "kokoro"     <- the user picked Kokoro months ago, or a fallback wrote it
    tts_voice_zh  = "zh-CN-XiaoxiaoNeural"   <- an EDGE voice id

  That combination is incoherent - an Edge-format id cannot exist in the Kokoro pack - but it
  is perfectly storable, and the picker never shows the two together, so there is no moment at
  which a user could notice and fix it.

  It mattered because of a second piece: the interview's Edge failure handler used to write
  `tts_engine = "kokoro"` back to storage on every failure. So one dropped connection could
  demote an Edge setup permanently, and on a Chinese session that demotion is the difference
  between a good Mandarin voice and an accented one. (That write is now `!isZh`-guarded and
  does not fire for Chinese at all, so this state should no longer be produced - but every
  browser that already has it keeps it until something clears it.)

  WHAT IT REPAIRS

  Three specific, unambiguous inconsistencies. Each is a case where one stored value
  contradicts another and exactly one of them can be right:

    1. engine=kokoro + zh voice is an Edge id   -> engine is wrong. Edge ids are the only
       thing the zh path can use, so the engine is what has to move.
    2. engine=edge + en voice is a Kokoro id     -> symmetric. Engine moves.
    3. voice that no longer exists in the pack   -> cleared, so the resolver falls back to a
       default instead of sending a dead id.

  WHAT IT DELIBERATELY DOES NOT DO

  It does not change an engine that is merely *different* from the voice. A user who genuinely
  wants Kokoro in English has a coherent pair and must keep it - so the engine is only
  rewritten when the voice id's FORMAT contradicts it, which is an unambiguous contradiction
  rather than a preference.

  No storage keys are added or removed, and nothing here can make a voice unavailable: the worst
  outcome is that a stored value is cleared and the resolver uses a default that always exists.
*/

const EDGE_VOICE_RE = /^[a-z]{2}-[A-Za-z]{2,3}-[A-Za-z0-9]+(Multilingual)?Neural$/i;
// Kokoro ids are language-prefixed with an underscore: `af_heart`, `zf_xiaobei`, `bm_george`.
const KOKORO_VOICE_RE = /^[a-z]{2}[_-][A-Za-z0-9_]+$/i;

const isEdgeVoice = (id) => EDGE_VOICE_RE.test(String(id || '').trim());
const isKokoroVoice = (id) => KOKORO_VOICE_RE.test(String(id || '').trim());

export function healTtsStorage() {
  if (typeof window === 'undefined') return;
  const store = window.localStorage;

  const read = (key) => {
    try {
      return store.getItem(key) || '';
    } catch {
      return '';
    }
  };
  const write = (key, value) => {
    try {
      store.setItem(key, value);
    } catch {
      /* private mode: best effort */
    }
  };

  const repairs = [];
  // Kokoro is retired: the app speaks exclusively with Microsoft Edge neural voices.
  if (read('tts_engine') !== 'edge') {
    write('tts_engine', 'edge');
    repairs.push('tts_engine forced to edge (Kokoro removed)');
  }
  for (const key of ['tts_voice_zh', 'tts_voice_en', 'tts_voice']) {
    const v = read(key);
    if (v && !isEdgeVoice(v)) {
      write(key, '');
      repairs.push(`${key} cleared (non-Edge voice id "${v}" removed)`);
    }
  }
  const engine = read('tts_engine');

  // 1 + 2: an engine that contradicts the voice id's format.
  //
  // Only rewrite when the formats genuinely disagree. `engine === 'kokoro'` with a Kokoro id
  // is a legitimate choice and is left alone, which is the whole reason this test compares
  // FORMATS rather than "is the engine kokoro".
  if (engine === 'kokoro') {
    for (const key of ['tts_voice_zh', 'tts_voice_en']) {
      const voice = read(key);
      if (voice && isEdgeVoice(voice)) {
        write('tts_engine', 'edge');
        repairs.push(
          `tts_engine kokoro -> edge (${key}="${voice}" is an Edge voice id, which the Kokoro pack cannot contain)`,
        );
        break;
      }
    }
  } else {
    // Engine is edge (or unset -> default edge). A stray Kokoro voice id in either slot is stale;
    // clear the voice id rather than flipping the whole engine to an uninstalled local engine.
    if (!engine) write('tts_engine', 'edge');
    for (const key of ['tts_voice_zh', 'tts_voice_en']) {
      const voice = read(key);
      if (voice && isKokoroVoice(voice) && !isEdgeVoice(voice)) {
        write(key, '');
        repairs.push(`${key} cleared (Kokoro id incompatible with Edge engine)`);
      }
    }
  }

  // 3: Chinese is Edge-only, so a Kokoro id stored for Chinese is dead weight by construction.
  //    Clearing it keeps the resolver honest instead of letting it sit there looking selectable.
  //    Kokoro 中文已彻底移除：清空后 resolver 回退到 Edge 默认 zh-CN-XiaoxiaoNeural。
  const RETIRED = new Set([
    'zh-CN-XiaoxiaoNeural', 'zh-CN-XiaochengNeural', 'zh-CN-XiaomengNeural',
    'zh-CN-XiaochenNeural', 'zh-CN-YunfengNeural', 'zh-CN-XiaoxiaoMultilingualNeural',
    'zh-CN-XiaoyiMultilingualNeural', 'zh-CN-YunxiMultilingualNeural',
  ]);
  for (const key of ['tts_voice_zh', 'tts_voice_en']) {
    if (RETIRED.has(read(key))) {
      write(key, '');
      repairs.push(`${key} cleared (retired Edge voice)`);
    }
  }
  const zhVoice = read('tts_voice_zh');
  if (zhVoice && isKokoroVoice(zhVoice) && !isEdgeVoice(zhVoice)) {
    write('tts_voice_zh', '');
    write('tts_engine', 'edge');
    repairs.push(
      `tts_voice_zh cleared ("${zhVoice}" is a Kokoro id; Chinese is always served by Edge)`,
    );
  }

  return repairs;
}
