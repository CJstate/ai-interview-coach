import { useState, useEffect, useRef, useCallback } from 'react';
import { Check, Loader2, Play, Square, Volume2, Cloud } from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { stopSpeaking, speakText } from '../utils/tts';

const VOICE_STORAGE = { en: 'tts_voice_en', zh: 'tts_voice_zh' };

// Voices removed from Microsoft's service or timing out repeatedly (verified against Edge).
const RETIRED_EDGE_VOICES = new Set([
  'zh-CN-XiaoxiaoNeural',
  'zh-CN-XiaochengNeural',
  'zh-CN-XiaomengNeural',
  'zh-CN-XiaochenNeural',
  'zh-CN-YunfengNeural',
  'zh-CN-XiaoxiaoMultilingualNeural',
  'zh-CN-XiaoyiMultilingualNeural',
  'zh-CN-YunxiMultilingualNeural',
]);

const SHORT_LABELS = {
  'zh-CN-XiaoyiNeural': '晓伊 Xiaoyi',
  'zh-CN-YunjianNeural': '云健 Yunjian',
  'zh-CN-YunxiNeural': '云希 Yunxi',
  'zh-CN-YunyangNeural': '云扬 Yunyang',
  'zh-CN-YunxiaNeural': '云夏 Yunxia',
  'zh-TW-HsiaoChenNeural': '曉臻 HsiaoChen',
  'zh-TW-HsiaoYuNeural': '曉雨 HsiaoYu',
  'zh-TW-YunJheNeural': '雲哲 YunJhe',
  'zh-HK-HiuGaaiNeural': '曉佳 HiuGaai',
  'zh-HK-HiuMaanNeural': '曉曼 HiuMaan',
  'zh-HK-WanLungNeural': '雲龍 WanLung',
};

const SILENT_WAV =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

function readStored(key) {
  try {
    return window.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function voiceDisplay(id, fallbackLabel, t) {
  if (SHORT_LABELS[id]) {
    const label = fallbackLabel || '';
    const rawDesc = label.match(/（([^，）]+)/)?.[1];
    const keyDesc = rawDesc && !/[\u4e00-\u9fff]/.test(rawDesc)
      ? rawDesc
      : (id.startsWith('zh-HK') ? '粤语' : id.startsWith('zh-TW') ? '台湾国语' : '普通话');
    const parts = SHORT_LABELS[id].split(' ');
    if (t) { const enName = t(parts[0]); return { name: enName, sub: enName === parts.slice(1).join(' ') ? t(keyDesc) : `${parts.slice(1).join(' ')} · ${t(keyDesc)}` }; }
    return { name: parts[0], sub: `${parts.slice(1).join(' ')} · ${keyDesc}` };
  }
  const label = fallbackLabel || id;
  const base = label.split(' (')[0].split('（')[0].trim();
  const meta = label.match(/\(([^,)]+)/)?.[1] || label.match(/（([^，）]+)/)?.[1];
  if (t) {
    if (meta && !/[\u4e00-\u9fff]/.test(meta)) return { name: base, sub: meta.replace(/\s*,\s*/g, ' · ') };
    return { name: base, sub: '' };
  }
  const cleaned = meta
    ? meta
        .replace('US female, warm', '美式女声 · 温暖')
        .replace('US female, bright', '美式女声 · 清亮')
        .replace('US female, multilingual', '美式女声 · 多语')
        .replace('US male, multilingual', '美式男声 · 多语')
        .replace('UK female, young', '英式女声 · 年轻')
        .replace('AU female', '澳式女声').replace('AU male', '澳式男声')
        .replace('British female', '英式女声').replace('British male', '英式男声')
        .replace('female', '女声').replace('male', '男声')
        .replace('neutral', '沉稳').replace('warm', '温暖').replace('friendly', '亲切')
    : '';
  return { name: base, sub: cleaned || (id.includes('_') ? '离线音色' : id.slice(0, 5)) };
}

export default function VoiceSettings() {
  const { t } = useLanguage();
  const API = import.meta.env.VITE_API_URL || 'http://localhost:8000';

  const [engine, setEngine] = useState('edge');
  const [edgeVoices, setEdgeVoices] = useState([]);
  const [edgeOk, setEdgeOk] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showAllEnEdge, setShowAllEnEdge] = useState(false);

  const [selected, setSelected] = useState(() => ({
    en: readStored('tts_voice_en'),
    zh: readStored('tts_voice_zh'),
  }));
  const [auditioning, setAuditioning] = useState(null);
  const [notice, setNotice] = useState('');
  const audioRef = useRef(null);
  const reqSeqRef = useRef(0);
  const abortRef = useRef(null);

  useEffect(() => {
    // Engine is Edge-only from now on: clear any legacy Kokoro engine/voice selection immediately
    // so it never leaks into interview or drill narration.
    try {
      window.localStorage.setItem('tts_engine', 'edge');
      for (const k of ['tts_voice_en', 'tts_voice_zh']) {
        const v = window.localStorage.getItem(k) || '';
        if (v && !v.includes('Neural')) window.localStorage.removeItem(k);
      }
    } catch { /* ignore */ }

    let cancelled = false;
    Promise.allSettled([
      fetch(`${API}/api/tts/edge-voices`).then((r) => (r.ok ? r.json() : Promise.reject(new Error()))),
      fetch(`${API}/api/tts/status`).then((r) => (r.ok ? r.json() : Promise.reject(new Error()))),
    ]).then(([edgeRes, statusRes]) => {
      if (cancelled) return;

      const status = statusRes.status === 'fulfilled' ? statusRes.value : {};
      const eData = edgeRes.status === 'fulfilled' ? edgeRes.value : { voices: [] };
      const eList = (eData.voices || []).filter((v) => !RETIRED_EDGE_VOICES.has(v.id));
      const hasEdge = Boolean(eData.available && status.edge !== false && eList.length > 0);
      setEdgeOk(hasEdge);
      setEdgeVoices(eList);

      const firstZh = eList.find((v) => v.lang === 'zh')?.id || 'zh-CN-XiaoyiNeural';
      const firstEn = eList.find((v) => v.lang === 'en')?.id || 'en-US-AriaNeural';
      setSelected((prev) => {
        const validEn = prev.en && !RETIRED_EDGE_VOICES.has(prev.en) && prev.en.includes('Neural') && prev.en.toLowerCase().startsWith('en');
        const validZh = prev.zh && !RETIRED_EDGE_VOICES.has(prev.zh) && prev.zh.includes('Neural') && prev.zh.toLowerCase().startsWith('zh');
        const next = {
          en: validEn ? prev.en : firstEn,
          zh: validZh ? prev.zh : firstZh,
        };
        try {
          window.localStorage.setItem('tts_voice_en', next.en);
          window.localStorage.setItem('tts_voice_zh', next.zh);
        } catch { /* ignore */ }
        return next;
      });
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [API]);

  const stopPreview = useCallback(() => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    stopSpeaking();
    if (audioRef.current) {
      try {
        audioRef.current.pause();
      } catch { /* ignore */ }
      audioRef.current = null;
    }
    setAuditioning(null);
  }, []);

  useEffect(() => () => {
    reqSeqRef.current += 1;
    abortRef.current?.abort();
    stopSpeaking();
    if (audioRef.current) {
      try { audioRef.current.pause(); } catch { /* ignore */ }
    }
  }, []);

  const choose = (lang, voiceId) => {
    stopPreview();
    const nextEngine = 'edge';
    setEngine(nextEngine);
    setSelected((prev) => ({ ...prev, [lang]: voiceId }));
    setNotice('');
    try {
      window.localStorage.setItem('tts_engine', nextEngine);
      window.localStorage.setItem(VOICE_STORAGE[lang], voiceId);
    } catch { /* ignore */ }
  };

  const audition = async (voiceId, isZh) => {
    // Clicking the spinning card stops playback
    if (auditioning === voiceId) {
      stopPreview();
      return;
    }
    stopPreview();
    const mySeq = reqSeqRef.current;
    setAuditioning(voiceId);
    setNotice('');

    try {
      const u = new Audio(SILENT_WAV);
      u.volume = 0;
      u.play()?.catch?.(() => {});
    } catch { /* ignore */ }

    const text = isZh
      ? '请做一个简短的自我介绍。'
      : 'Please give a brief self-introduction.';

    // Always Edge, locked to this exact voiceId; stream starts on the first MP3 packet.
    try {
      const res = await speakText(text, {
        speechLang: isZh ? 'zh' : 'en',
        engine: 'edge',
        voice: voiceId,
        apiBase: API,
        lockVoice: true,
      });
      if (mySeq !== reqSeqRef.current) return;
      setAuditioning(null);
      if (res?.played === 'blocked') {
        setNotice(t('Audio was blocked by the browser — click Preview again to play.'));
      } else if (res?.played !== 'edge') {
        setNotice(t('Voice service is busy — click Preview to retry.'));
      }
    } catch {
      if (mySeq !== reqSeqRef.current) return;
      setAuditioning(null);
      setNotice(t('Voice service is busy — click Preview to retry.'));
    }
  };

  const renderCard = (voiceId, label, langKey, engineTag) => {
    const { name, sub } = voiceDisplay(voiceId, label, t);
    const active = selected[langKey] === voiceId;
    const spinning = auditioning === voiceId;
    return (
      <div
        key={`${engineTag}-${voiceId}`}
        className={`flex items-center justify-between gap-2.5 rounded-xl border px-3.5 py-3 transition-all ${
          active
            ? 'border-[rgb(var(--c-primary))]/55 bg-[rgb(var(--c-primary))]/[0.09] shadow-[inset_0_0_0_1px_rgb(92_138_255/0.18)]'
            : 'border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/50 hover:border-[rgb(var(--c-primary))]/30'
        }`}
      >
        <button
          type="button"
          onClick={() => choose(langKey, voiceId)}
          className="min-w-0 flex-1 text-left"
          title={`${voiceId} — ${label}`}
        >
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">{name}</span>
            {active && <Check size={14} className="shrink-0 text-[rgb(var(--c-primary))]" />}
          </div>
          <p className="mt-0.5 truncate text-[11.5px] text-[rgb(var(--c-text-muted))]">{sub}</p>
        </button>
        <button
          type="button"
          onClick={() => audition(voiceId, langKey === 'zh')}
          className={`inline-flex h-8 w-[84px] shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-[12px] font-medium transition-colors ${
            spinning
              ? 'bg-[rgb(var(--c-primary))] text-white'
              : 'border border-[rgb(var(--c-border))]/15 text-[rgb(var(--c-text-secondary))] hover:border-[rgb(var(--c-primary))]/45 hover:text-[rgb(var(--c-primary))]'
          }`}
        >
          {spinning ? <Loader2 size={13} className="animate-spin" /> : <Play size={12} />}
          {spinning ? t('Stop') : t('Preview')}
        </button>
      </div>
    );
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-6 text-[13px] text-[rgb(var(--c-text-muted))]">
        <Loader2 size={15} className="animate-spin" />
        {t('Loading voices…')}
      </div>
    );
  }

  if (!edgeOk) {
    return (
      <p className="rounded-lg border border-[rgb(var(--c-warning))]/30 bg-[rgb(var(--c-warning))]/10 px-4 py-3 text-[13px] text-[rgb(var(--c-warning))]">
        {t('Voice service is unreachable. Start the backend on port 8000 to load interviewer voices.')}
      </p>
    );
  }

  const zhVoices = edgeVoices.filter((v) => v.lang === 'zh');
  const twVoices = edgeVoices.filter((v) => v.lang === 'zh-TW');
  const yueVoices = edgeVoices.filter((v) => v.lang === 'yue');
  const enEdgeVoices = edgeVoices.filter((v) => v.lang === 'en');

  const findName = (id) => {
    const e = edgeVoices.find((v) => v.id === id);
    if (e) return `${voiceDisplay(id, e.label, t).name}`;
    return id;
  };

  return (
    <div className="space-y-5">
      {/* Current selection summary */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/50 px-4 py-3 text-[13px]">
        <span className="flex items-center gap-2 text-[rgb(var(--c-text-muted))]">
          <Volume2 size={15} className="text-[rgb(var(--c-primary))]" />
          {t('Current interviewer voices')}
        </span>
        <span className="text-[rgb(var(--c-text-primary))]">
          <span className="text-[rgb(var(--c-text-muted))]">{t('English')}: </span>
          <strong className="font-semibold">{findName(selected.en)}</strong>
        </span>
        <span className="text-[rgb(var(--c-text-primary))]">
          <span className="text-[rgb(var(--c-text-muted))]">{t('Chinese')}: </span>
          <strong className="font-semibold">{findName(selected.zh)}</strong>
        </span>
      </div>

      {edgeOk && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">
              <Cloud size={16} className="text-[rgb(var(--c-primary))]" />
              {t('Edge neural voices')}
              <span className="text-[12px] font-normal text-[rgb(var(--c-text-muted))]">
                · {t('Recommended for Chinese & English, natural online voice')}
              </span>
            </div>
          </div>

          <div>
            <p className="mb-2 text-[12.5px] font-medium text-[rgb(var(--c-text-secondary))]">{t('Mandarin (Chinese)')}</p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
              {zhVoices.map((v) => renderCard(v.id, v.label, 'zh', 'edge'))}
            </div>
          </div>

          {twVoices.length > 0 && (
            <div>
              <p className="mb-2 text-[12.5px] font-medium text-[rgb(var(--c-text-secondary))]">{t('Taiwan Mandarin')}</p>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {twVoices.map((v) => renderCard(v.id, v.label, 'zh', 'edge'))}
              </div>
            </div>
          )}
          {yueVoices.length > 0 && (
            <div>
              <p className="mb-2 text-[12.5px] font-medium text-[rgb(var(--c-text-secondary))]">{t('Cantonese')}</p>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {yueVoices.map((v) => renderCard(v.id, v.label, 'zh', 'edge'))}
              </div>
            </div>
          )}

          <div>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-[12.5px] font-medium text-[rgb(var(--c-text-secondary))]">{t('English voices')}</p>
              {enEdgeVoices.length > 12 && (
                <button
                  type="button"
                  onClick={() => setShowAllEnEdge((v) => !v)}
                  className="w-[150px] shrink-0 text-right text-[12px] text-[rgb(var(--c-primary))] hover:underline"
                >
                  {showAllEnEdge ? t('Show fewer voices') : `${t('Show more voices')} (${enEdgeVoices.length})`}
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {(showAllEnEdge ? enEdgeVoices : enEdgeVoices.slice(0, 12)).map((v) => renderCard(v.id, v.label, 'en', 'edge'))}
            </div>
          </div>
        </section>
      )}

      {/* Fixed-height notice row so an error/notice appearing never shifts the grid below */}
      <div className="flex h-[20px] items-center gap-2 text-[12.5px] text-[rgb(var(--c-text-muted))]">
        {notice ? (
          <>
            <Square size={10} className="text-[rgb(var(--c-primary))]" />
            <span>{notice}</span>
          </>
        ) : null}
      </div>
      <p className="text-[12px] text-[rgb(var(--c-text-muted))]">
        {t('Click a name to select it; use Preview to audition. Chinese and English remember their own voice. Engine changes apply from the next question.')}
      </p>
    </div>
  );
}
