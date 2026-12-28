import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Mic,
  Square,
  RefreshCw,
  ChevronRight,
  AlertCircle,
  Gauge,
  Upload,
  FileText,
  X,
  Sparkles,
  Target,
  Volume2,
  VolumeX,
  History as HistoryIcon,
  Trash2,
  ArrowUpRight,
  Pause,
  Play,
} from 'lucide-react'
import { useLanguage } from '../contexts/LanguageContext'
import { speakText, stopSpeaking, readSelectedEngine, readSelectedVoice, prefetchTtsAudio, detectTextLanguage, DEFAULT_API_BASE } from '../utils/tts'
import { awardDrillXp } from '../utils/achievements'
import { toast } from '../components/ui/toast'
import ConfirmDialog from '../components/ui/ConfirmDialog'
function DrillWaveBars({ levelRef, active }) {
  const count = 33;
  const barsRef = useRef([])
  useEffect(() => {
    let raf
    const tick = () => {
      const lvl = active ? Math.min(1, Math.max(0, levelRef?.current || 0) * 3.2) : 0
      const now = performance.now() / 320
      barsRef.current.forEach((el, i) => {
        if (!el) return
        const env = Math.sin((i / (count - 1)) * Math.PI)
        const wave = 0.5 + 0.5 * Math.sin(now * 2.4 + i * 0.75)
        const h = active ? Math.max(4, 6 + env * (lvl * 30 + wave * (3 + lvl * 10))) : 5
        el.style.height = `${h.toFixed(1)}px`
      })
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [active, levelRef])
  return (
    <div className="flex h-[42px] w-full max-w-[420px] items-center justify-center gap-[3px]" aria-hidden="true">
      {Array.from({ length: count }).map((_, i) => (
        <span
          key={i}
          ref={(el) => { barsRef.current[i] = el }}
          className={`w-[3.5px] rounded-full transition-colors ${active ? 'bg-[rgb(var(--c-primary))]' : 'bg-[rgb(var(--c-primary))]/40'}`}
          style={{ height: 6 }}
        />
      ))}
    </div>
  )
}
import Typewriter from '../components/Typewriter'
import DimensionRadar from '../components/charts/DimensionRadar'
import QuestionLoading from '../components/ui/QuestionLoading'

/**
 * How hard this question is, as bars rather than a word.
 *
 * "medium" in a pill carries no information the candidate can act on - they cannot tell whether
 * the next one will be easier or the same. Five bars does: the fill is countable at a glance and
 * it tells you the drill is escalating, which is the entire reason to run more than one.
 *
 * The ramp is warm rather than red. A five-bar red meter on every question reads as a warning
 * about the question, when the thing that actually deserves a warning colour is the answer.
 *
 * `label` is passed in rather than calling `t()` here: this component lives at module scope,
 * outside the hook, so it has no access to the language context.
 */
function DifficultyMeter({ difficulty, label }) {
  const levels = { easy: 1, junior: 1, medium: 3, mid: 3, hard: 5, senior: 5 };
  const filled = levels[String(difficulty || '').toLowerCase()] ?? 3;

  return (
    <span className="inline-flex items-center gap-1.5" title={String(difficulty)}>
      <span className="sr-only">{`${label}: ${difficulty}`}</span>
      {[1, 2, 3, 4, 5].map((n) => (
        <span
          key={n}
          className={`h-3 w-[3px] rounded-full transition-colors ${
            n <= filled
              ? 'bg-[rgb(var(--c-primary))]'
              : 'bg-[rgb(var(--c-text-primary))]/15'
          }`}
        />
      ))}
    </span>
  );
}

/**
 * Single-question practice against a real CV.
 *
 * WHY RESUME-DRIVEN
 * -----------------
 * Generic practice questions are answered generically. The point of reading someone's CV is
 * that the question can name the thing they actually did - "you listed a migration to Postgres
 * on your resume; what broke?" - and generic advice about generic questions is advice nobody
 * can act on.
 *
 * WHY THERE IS NO SESSION
 * ----------------------
 * Drill creates no session row. A practice loop that writes a database row per question would
 * bury the real interviews in History, and a session implies an interview that never happened.
 * That is why `/upload-resume` exists as its own endpoint rather than reusing the session-keyed
 * uploader.
 *
 * WHY IT SPEAKS
 * -------------
 * Drilling is a rehearsal of a spoken interview. A question that only appears on screen trains
 * reading, not answering, and the candidate who never hears the question spoken will flinch at
 * the real one. Uses the SAME voice resolution as the interview (`utils/tts`), so Chinese is
 * Edge-only there and here and the two can never disagree about the accent.
 *
 * WHY TRANSCRIPTION GOES THROUGH THE BACKEND
 * ------------------------------------------
 * This page used to transcribe in the browser with `webkitSpeechRecognition`. That API does not
 * run a local model - Chrome streams the audio to a Google server - so on a network that cannot
 * reach it, `onerror` fires with `error === 'network'`, the recogniser dies mid-answer, and the
 * candidate loses what they just said. The failure was reported as "麦克风崩溃" and it was not
 * the microphone at all.
 *
 * So the browser no longer recognises anything. It records with `MediaRecorder` and posts the
 * clip to `/api/transcribe`, where faster-whisper runs on our own backend. The trade is one
 * extra request per drill (upload → transcribe → score instead of score only) and no live
 * interim text - in exchange for an engine that works offline from Google, on every browser
 * that implements MediaRecorder, and degrades to a visible error instead of a silent stop.
 * See `docs` in the commit for the endpoint contract.
 */

const API = DEFAULT_API_BASE;

const RESUME_ACCEPT = '.pdf,.txt,.docx,.md,.text';

/**
 * Two minutes per answer, matching a real behavioural answer's comfortable ceiling.
 *
 * It is a self-imposed limit rather than the interview's: Drill is deliberate practice, and an
 * unbounded timer just becomes an excuse to ramble. When it runs out the answer is submitted
 * automatically rather than discarded, so the candidate keeps the credit for what they said.
 */
/**
 * One minute per answer.
 *
 * This was 120s. Two minutes is the ceiling for a rambling monologue; it is not the length of an
 * interview answer, and against the interview's own 60s limit the drill was rehearsing a habit
 * the real thing would cut off. Drill should rehearse the actual constraint.
 *
 * When it runs out the answer is submitted automatically rather than discarded, so the candidate
 * keeps the credit for whatever they said.
 */
const DRILL_SECONDS = 60;

/**
 * How long `/api/drill/next` may take before it is abandoned.
 *
 * 75s：后端单次生成的截止是 60s（见 drill.py DRILL_QUESTION_TIMEOUT），前端必须留出
 * 比它更长的余量，让后端的显式 504（"模型响应超时，请重试"）先到并被原样展示，
 * 而不是前端先放弃、把后端还在算的请求变成无用功。
 */
const QUESTION_TIMEOUT_MS = 75_000;

/** 问题生成失败后的自动重试上限（超出后才展示可点击的重试按钮）。 */
const QUESTION_MAX_AUTO_RETRIES = 3;

/*
 * Resume upload deadline. The backend parses the file synchronously, so a PDF with heavy
 * embedded images can genuinely take a while - but "forever" is indistinguishable from a hung
 * app, so the wait is bounded and the timeout says what to do about it.
 */
const RESUME_UPLOAD_TIMEOUT_MS = 15_000;

/** localStorage key for the drill log. Named exactly this so the user's grep finds it. */
const HISTORY_KEY = 'drill_history';
const HISTORY_MAX = 200;

const STAR_LABEL = { full: 'Full', partial: 'Partial', none: 'None' };

/** Scale question type by output length (CJK glyphs count ~2x Latin width) instead of one fixed size. */
function questionFontClass(text = '') {
  const value = String(text || '');
  const cjkCount = (value.match(/[一-鿿]/g) || []).length;
  const visualLen = cjkCount * 2 + (value.length - cjkCount);
  if (visualLen <= 110) return 'text-[20px] sm:text-[22px] leading-[1.58]';
  if (visualLen <= 240) return 'text-[19px] sm:text-[20px] leading-[1.6]';
  if (visualLen <= 420) return 'text-[18px] sm:text-[18.5px] leading-[1.62]';
  return 'text-[16.5px] sm:text-[17.5px] leading-[1.65]';
}

function readHistory() {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r === 'object') : [];
  } catch {
    // Corrupt or unreadable storage must not brick the page; history is not worth a crash.
    return [];
  }
}

function writeHistory(records) {
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(records.slice(0, HISTORY_MAX)));
    return true;
  } catch (error) {
    // Quota exceeded, or storage disabled in private mode. The drill itself still works.
    console.warn('[drill] could not persist history:', error);
    return false;
  }
}

function newId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `d-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export default function Drill() {
  const { t, isZh, speechLang, changeSpeechLang } = useLanguage();

  /*
    THE LANGUAGE THE DRILL ACTUALLY USES.

    Two language settings exist in this product and have never been the same thing: `lang` is the
    interface language, `speechLang` is the language the interviewer speaks and the one questions
    are generated in. The Drill page sent `speechLang` and displayed nothing about it, so the
    behaviour hinged entirely on a setting two screens away. Switch the UI to English, never touch
    speech language, and the drill keeps asking in Chinese - which is exactly the "sometimes it
    ignores my language" report.

    `null` means "follow Settings". A concrete value is a deliberate choice for this session, and
    deriving it rather than copying it into state is what keeps it correct when the global
    setting changes and the user comes back to this page.
  */
  const [langOverride, setLangOverride] = useState(null);
  const drillLang = langOverride || speechLang;
  const drillIsZh = String(drillLang || 'en').toLowerCase().startsWith('zh');

  // ---- stage ----
  const [stage, setStage] = useState('setup'); // setup | drilling
  // The portal is a deliberate extra step: Start drilling opens the room, and the room's
  // Enter button is what actually flips the stage. Keeping it separate means backing out of
  // the portal never leaves a half-started drill behind.
  const [tab, setTab] = useState('practice'); // practice | history

  // ---- setup ----
  const [resume, setResume] = useState(null); // { resume_text, length, filename }
  const [resumeState, setResumeState] = useState('idle'); // idle|uploading|done|error
  const [resumeError, setResumeError] = useState(null);
  const [role, setRole] = useState('');
  const [interviewType, setInterviewType] = useState('behavioral');

  // ---- drilling ----
  const [question, setQuestion] = useState(null);
  const [loadingQ, setLoadingQ] = useState(false);
  const [questionError, setQuestionError] = useState(null);
  // 当前是第几次自动重试（0 = 首次请求）。驱动"正在重新生成…"的进度提示。
  const [retryAttempt, setRetryAttempt] = useState(0);

  const [listening, setListening] = useState(false);
  const [paused, setPaused] = useState(false);
  const [remaining, setRemaining] = useState(DRILL_SECONDS);
  const [elapsed, setElapsed] = useState(0);
  const [transcript, setTranscript] = useState('');
  const [scoring, setScoring] = useState(false);
  // Distinct from `scoring`: the upload+whisper round trip happens BEFORE the model sees the
  // answer, and the two waits need different words on screen ("转写中" vs "评分中").
  const [transcribing, setTranscribing] = useState(false);
  const [result, setResult] = useState(null);
  const [scoreError, setScoreError] = useState(null);
  const [history, setHistory] = useState(readHistory);
  const [detail, setDetail] = useState(null); // history record open in the modal
  /** 「清空全部」的确认框开关。原来走 window.confirm，原生弹窗跟页面风格无关。 */
  const [confirmClear, setConfirmClear] = useState(false);

  // ---- speech ----
  const [muted, setMuted] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  // True from the moment a new question starts synthesising until its narration finishes
  // (or is stopped). Covers BOTH `speaking` playback AND the TTS synthesis request window,
  // so the candidate can never start recording while the interviewer is still asking.
  const [narratingBusy, setNarratingBusy] = useState(false);
  const narratingBusyRef = useRef(false);
  const askedCategoriesRef = useRef([]);
  const markNarratingBusy = (busy) => {
    narratingBusyRef.current = busy;
    setNarratingBusy(busy);
  };
  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (next) {
      stopSpeaking();
      setSpeaking(false);
      markNarratingBusy(false);
    }
  };

  /*
    EVERY ref for this component, declared together at the top.

    This block used to be split: some refs sat here and the keyboard handler's lived ~350 lines
    further down, immediately before the effect that used them. The render-time statements
    `scoreRef.current = scoreAnswer` and `firedRef.current = false` execute top-to-bottom in
    source order, so they hit the `const` declarations while still in the temporal dead zone and
    threw `ReferenceError: Cannot access 'scoreRef' before initialization` on EVERY render - the
    Drill page could not mount at all.

    One block, first, is the invariant: nothing below may declare a ref.
  */
  const recRef = useRef(null);
  /*
    The recording handles, all of them.

    `recRef` is the MediaRecorder; the other three exist because a MediaRecorder cannot be
    restarted after `stop()` and cannot be asked for a level. The stream must be released by
    hand (a live track keeps the browser's recording indicator on forever, which reads as "the
    app is still listening to me"), the AudioContext holds a hardware audio thread that Chrome
    refuses to garbage-collect, and the analyser is the only honest source for the waveform now
    that no recognition engine is running to imitate one.
  */
  const streamRef = useRef(null);
  const audioCtxRef = useRef(null);
  const levelRef = useRef(0);
  const levelRafRef = useRef(0);
  const chunksRef = useRef([]);
  /**
   * Submit intent, held until there is something to submit.
   *
   * Transcription is now asynchronous, so "Enter" and "time ran out" cannot score immediately -
   * they set this flag and stop the recorder, and the answer is scored the moment the transcript
   * comes back. Without a latch the intent would have to be re-derived from `pendingSubmitRef`
   * (which means something else: "stopped, waiting for Enter") and the countdown's auto-submit
   * would silently become a no-op.
   */
  const autoScoreRef = useRef(false);
  // Set by Cancel/ESC, read in `onstop`: a discarded clip must never be uploaded.
  const discardRef = useRef(false);
  const transcribeAbortRef = useRef(null);
  const resumeInputRef = useRef(null);
  const audioAbortRef = useRef(null);
  const listeningRef = useRef(false);
  const transcriptRef = useRef('');
  // Latches the one-shot "time expired, submit now" so the timer cannot fire it repeatedly.
  const firedRef = useRef(false);
  const liveRef = useRef(false);
  // Hold the CURRENT scoreAnswer / cancelRecording without making the keyboard listener depend
  // on them (which would re-bind it on every render).
  const scoreRef = useRef(null);
  const cancelRef = useRef(null);
  const stopRef = useRef(null);
  /*
    TWO-STAGE ANSWERS: Stop stops, Enter submits.

    This button used to read "Stop and score" and called `scoreAnswer(transcript)` DIRECTLY,
    without ever calling `stopListening()`. Three things went wrong at once:

      - The microphone stayed hot, the REC pulse kept blinking, the countdown kept ticking.
      - `liveRef` and `firedRef` stayed armed, so when the countdown finally hit zero it fired
        `scoreAnswer` a SECOND time: a duplicate request, a duplicate history row with a fresh
        `newId()`, and a duplicate `awardDrillXp` grant. One answer counted twice.
      - It submitted `transcript`, which carried live interim text, whereas Enter submitted a
        differently-assembled string - so the same answer was graded on two different strings
        depending on which control you pressed.

    Stop now stops only and marks the answer pending; Enter is the single submit path. The
    countdown auto-submit stays as the backstop for someone who walks away mid-answer.
  */
  const pendingSubmitRef = useRef(false);

  /**
   * `asked` lives in a REF, not state, on purpose.
   *
   * It is used two ways: it is sent with the next question request, and it is appended to when
   * a question arrives. If it were state AND a dependency of `nextQuestion`, then every answer
   * would recreate the callback - and any effect keyed on the callback would refire, which is
   * exactly the "click Settings, come back, it's stuck" loop. A ref breaks that cycle and makes
   * `nextQuestion` genuinely stable.
   */
  const askedRef = useRef([]);
  const skippingRef = useRef(false);

  /*
    Whether this browser can RECORD - not whether it can recognise speech.

    The old flag was `Boolean(SpeechRecognition)`, which also gated question narration on the
    speech-recognition API: Firefox has a microphone and a TTS engine but no
    `webkitSpeechRecognition`, so it narrated nothing and refused to record. Recording and
    speaking are independent capabilities and are now gated independently.
  */
  const micSupported =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof window !== 'undefined' &&
    typeof window.MediaRecorder !== 'undefined';

  /* =================================================================== setup */

  const uploadResume = async (file) => {
    if (!file) return;
    const name = (file.name || '').toLowerCase();
    const ok = ['.pdf', '.txt', '.docx', '.md', '.text'].some((ext) => name.endsWith(ext));
    if (!ok) {
      setResumeError(`${t('不支持的文件格式，请使用 PDF、TXT 或 DOCX —— 收到')} ${file.name}`);
      setResumeState('error');
      return;
    }

    setResumeState('uploading');
    setResumeError(null);

    try {
      const formData = new FormData();
      // Field name must be `file` - it is the endpoint's declared parameter.
      formData.append('file', file, file.name);

      /*
        A DEADLINE, because this endpoint parses the file synchronously and a PDF page full of
        embedded images can take longer than the user is willing to stare at a spinner.

        Without one there is no failure mode at all in the UI: the fetch simply never settles, the
        button stays disabled, and "loading the resume takes forever" is all the user can
        report - which is exactly the complaint. With it, the worst case is a clear message
        naming the next thing to try.

        15 seconds is comfortably above a normal PDF and well below the point where someone
        reloads the page and assumes the app is broken.
      */
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), RESUME_UPLOAD_TIMEOUT_MS);
      let res;
      try {
        res = await fetch(`${API()}/api/drill/upload-resume`, {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || json.error || `HTTP ${res.status}`);

      /*
        Show the parsed length immediately.

        The resume is READY the moment this returns - the question that uses it is generated
        separately, on the first drill, and the UI already handles that being absent. Holding the
        "uploaded" state any longer made a completed upload look like an in-progress one.
      */
      setResume({ resume_text: json.resume_text, length: json.length, filename: json.filename });
      // The backend reads the target role off the resume (e.g. 电气工程师). Fill a blank
      // manual field so the candidate is not asked to retype what the file already says.
      if (json.target_role) {
        setRole((prev) => (prev || '').trim() || json.target_role);
      }
      setResumeState('done');
    } catch (e) {
      // `AbortError` is what `controller.abort()` produces; it is not a server error and must not
      // be reported as one, or the message would blame the backend for our own timeout.
      if (e?.name === 'AbortError') {
        setResumeError(t('解析超过 15 秒。请尝试更小的或纯文本格式的文件。'));
        setResumeState('error');
        return;
      }
      // 网络类错误转为中文友好提示，其余保留后端 detail（已是业务信息）。
      const isNetworkError = e instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(e?.message || e));
      const resumeMsg = isNetworkError
        ? t('无法连接后端服务。请确认后端已启动（端口 8000），也可以不上传简历直接练习。')
        : `${e?.message || e}. ${t('也可以不上传简历直接练习。')}`;
      setResumeError(resumeMsg);
      toast.error(resumeMsg);
      setResumeState('error');
    }
  };

  /* ================================================================ drilling */

  /**
   * The raw `/api/drill/next` call. Returns the parsed question; throws on failure.
   *
   * Split out from `nextQuestion` so the SAME request can be issued early and awaited later.
   * The payload and the timeout live here and nowhere else, which is what guarantees a
   * prefetched question is byte-identical to a freshly generated one - a prefetch built from a
   * slightly different payload would silently de-duplicate against the wrong `asked` list and
   * hand back a repeat.
   */
  const requestQuestion = useCallback(async () => {
    /*
      A BOUNDED REQUEST.

      `fetch` has no timeout of its own. A model-backed `/api/drill/next` that hangs at the
      socket level left the user looking at a spinner that never resolves and a Record button
      that does nothing - indistinguishable from a crash, with no way out except a reload that
      loses their session.

      25s is deliberately longer than a slow generation. The placeholder appears on the very
      next frame (`setLoadingQ(true)`), so the wait is never silent; this deadline only decides
      how long a genuinely dead request is allowed to pretend to be alive.
    */
    const controller = new AbortController();
    const deadline = window.setTimeout(() => controller.abort(), QUESTION_TIMEOUT_MS);
    try {
      const res = await fetch(`${API()}/api/drill/next`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          role,
          interview_type: interviewType,
          resume_text: resume?.resume_text || null,
          asked: askedRef.current,
          asked_categories: askedCategoriesRef.current,
          // Without a resume there is nothing to ground on: pull popular high-frequency
          // questions (rotating types). With a resume, backend prioritises resume questions.
          mode: resume?.resume_text ? 'auto' : 'general',
          // One language setting for the whole product: the question is generated in the
          // drill's speech language and then read out in that same language.
          language: drillLang,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || `HTTP ${res.status}`);
      return json;
    } finally {
      window.clearTimeout(deadline);
    }
  }, [role, interviewType, resume, drillLang]);

  /**
   * Ask for the NEXT question while the candidate is still reading this one's feedback.
   *
   * This is the "无缝衔接" the drill was missing. Generation is the slowest thing in the loop by
   * a wide margin, and it used to start only AFTER the user pressed "Next question" - so every
   * round ended in a wait that had nothing to do with the user's own pace. Starting it at the
   * moment the score lands overlaps the whole of the "what did I get wrong" reading time with
   * the generation, and pressing Next becomes instant.
   *
   * The PROMISE is stored rather than the result, so the consumer awaits exactly the request
   * that was already in flight instead of issuing a second one.
   */
  const prefetchedRef = useRef(null);

  const prefetchNextQuestion = useCallback(() => {
    // One in flight is enough. A second would be a duplicate generation whose question is then
    // thrown away.
    if (prefetchedRef.current) return;
    const promise = requestQuestion()
      .then((json) => {
        // Pre-synthesise the next question's audio in the background while the candidate reads
        // feedback, so pressing Next plays almost immediately (cache hit in tts.js).
        if (json?.text && !muted) {
          const qLang = detectTextLanguage(json.text, drillLang);
          prefetchTtsAudio(json.text, {
            speechLang: qLang,
            voice: readSelectedVoice(qLang),
          }).catch(() => {});
        }
        return json;
      })
      .catch((e) => {
        console.warn('[drill] prefetch failed, will re-request on demand:', e?.message || e);
        return null;
      });
    prefetchedRef.current = promise;
  }, [requestQuestion, drillLang, muted]);

  const nextQuestion = useCallback(async () => {
    if (loadingQ || skippingRef.current) return;
    skippingRef.current = true;
    // Silence the current question IMMEDIATELY (not when the next one arrives seconds later),
    // so the old clip never keeps talking and never overlaps the new one.
    if (audioAbortRef.current) audioAbortRef.current.abort();
    audioAbortRef.current = null;
    stopSpeaking();
    setSpeaking(false);
    markNarratingBusy(false);
    setLoadingQ(true);
    setQuestionError(null);
    setResult(null);
    setScoreError(null);
    setTranscript('');
    transcriptRef.current = '';
    setElapsed(0);

    try {
      // Reuse the in-flight prefetch when there is one. `askedRef` is read by
      // `requestQuestion` at call time, so the prefetched question was generated against the
      // list as it stood BEFORE this question was appended - which is exactly right.
      const inFlight = prefetchedRef.current;
      prefetchedRef.current = null;
      let questionJson = inFlight ? await inFlight : null;

      // A prefetch that failed comes back null; fall through to fresh requests below.
      //
      // 自动重试：失败后不把 "Question unavailable" 甩给用户，而是显示"正在重新生成…"
      // 并自动再试（最多 QUESTION_MAX_AUTO_RETRIES 次）。生成是暂时性故障高发区
      //（网络抖动、模型偶发超时），一次重试就能解决绝大多数情况。
      // 例外：后端显式 504（model_timeout）是服务端确认的失败，不再盲目重试——
      // 直接把"模型响应超时，请重试"交给用户，由用户决定何时重试。
      for (let attempt = 1; !questionJson && attempt <= QUESTION_MAX_AUTO_RETRIES; attempt += 1) {
        setRetryAttempt(attempt);
        try {
          questionJson = await requestQuestion();
        } catch (retryError) {
          if (/model_timeout/i.test(String(retryError?.message || ''))) throw retryError;
          if (attempt === QUESTION_MAX_AUTO_RETRIES) throw retryError;
          console.warn('[drill] question request failed, auto-retrying:', retryError?.message || retryError);
          await new Promise((r) => setTimeout(r, 800 * attempt)); // 递增退避：0.8s / 1.6s / 2.4s
        }
      }
      if (!questionJson) throw new Error('no question after retries');

      setQuestion(questionJson);
      // Keep the FULL session history of asked questions (not just the last 12), otherwise
      // skipping past a dozen questions lets old ones come back around.
      askedRef.current = [...askedRef.current, questionJson.text].slice(-500);
      if (questionJson.category) {
        askedCategoriesRef.current = [...askedCategoriesRef.current, questionJson.category].slice(-60);
      }
    } catch (e) {
      const timedOut = e?.name === 'AbortError';
      const isNetworkError = e instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(e?.message || e));
      const isModelTimeout = /model_timeout/i.test(String(e?.message || ''));
      const msg = isModelTimeout
        ? t('模型服务异常，请检查 API 配置后重试。')
        : timedOut
          ? t('题目生成超时。请检查网络或 AI 密钥后重试。')
          : isNetworkError
            ? t('无法连接题目生成服务。请确认后端已启动，然后重试。')
            : `${t('题目加载失败：')} ${e?.message || e}`;
      setQuestionError(msg);
      toast.error(msg);
      setQuestion(null);
    } finally {
      skippingRef.current = false;
      setLoadingQ(false);
      setRetryAttempt(0);
    }
  }, [requestQuestion, t, loadingQ]);

  const resetToSetup = useCallback(() => {
    // Every piece of drill state, cleared. A partial reset is how "go to Settings and come
    // back" leaves the page wedged: a stale `question` with `stage === 'setup'` is invisible
    // but still mounted, and the next start reuses it.
    askedRef.current = [];
    askedCategoriesRef.current = [];
    markNarratingBusy(false);
    // `asked` was just emptied, so any question prefetched against the previous list is now
    // stale - it was generated knowing questions that will no longer be in the history. Starting
    // a fresh drill would otherwise open on that leftover.
    prefetchedRef.current = null;
    liveRef.current = false;
    try {
      recRef.current?.stop();
    } catch {
      /* already stopped */
    }
    recRef.current = null;
    releaseStream();
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    chunksRef.current = [];
    if (audioAbortRef.current) audioAbortRef.current.abort();
    audioAbortRef.current = null;

    transcriptRef.current = '';
    setQuestion(null);
    setResult(null);
    setTranscript('');
    setElapsed(0);
    setQuestionError(null);
    setScoreError(null);
    setLoadingQ(false);
    setScoring(false);
    setTranscribing(false);
    setListening(false);
    setSpeaking(false);
    skippingRef.current = false;
  }, []);

  const startDrill = () => {
    resetToSetup();
    setStage('drilling');
    // Load the FIRST question immediately. Previously this only flipped `stage`, so the user
    // landed on an empty panel with a "Try again" button and read it as a hang - and after a
    // round trip through Settings it read as a genuine freeze.
    nextQuestion();
  };

  /**
   * Skip the current question and pull a fresh, never-repeated question.
   * With a resume, skipping STILL prioritises unasked resume-grounded questions (it never
   * drops the candidate's resume to serve random online questions).
   */
  const skipQuestion = useCallback(async () => {
    if (loadingQ || skippingRef.current) return;
    skippingRef.current = true;
    prefetchedRef.current = null;

    // Stop narration of the skipped question
    if (audioAbortRef.current) audioAbortRef.current.abort();
    audioAbortRef.current = null;
    stopSpeaking();
    setSpeaking(false);
    markNarratingBusy(false);

    // Discard any in-progress recording so the mic is not left open on a discarded question
    if (listeningRef.current || recRef.current) {
      discardRef.current = true;
      pendingSubmitRef.current = false;
      try { recRef.current?.stop(); } catch { /* ignore */ }
      setListening(false);
      releaseStream();
    }

    setLoadingQ(true);
    setQuestionError(null);
    setResult(null);
    setScoreError(null);
    setTranscript('');
    transcriptRef.current = '';
    setElapsed(0);
    setRemaining(DRILL_SECONDS);
    setPaused(false);

    const bodyPayload = {
      role,
      interview_type: interviewType,
      resume_text: resume?.resume_text || null,
      asked: askedRef.current,
      asked_categories: askedCategoriesRef.current,
      language: drillLang,
      mode: 'skip',
    };
    try {
      const requestOnce = async (extra = {}) => {
        const controller = new AbortController();
        // LLM resume-grounded questions take real thinking time (~6-25s); allow up to 68s
        // (matching QUESTION_TIMEOUT_MS and backend's DRILL_QUESTION_TIMEOUT) instead of 15s.
        const timeoutMs = resume?.resume_text ? QUESTION_TIMEOUT_MS - 7000 : 25000;
        const timer = window.setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(`${API()}/api/drill/next`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({ ...bodyPayload, ...extra }),
          });
          const json = await res.json();
          if (!res.ok) throw new Error(json.detail || `HTTP ${res.status}`);
          return json;
        } finally {
          window.clearTimeout(timer);
        }
      };
      const norm = (s) => String(s || '').toLowerCase().replace(/[\s，。！？、,.!?;:：；'"`()（）[\]【】—-]+/g, '');
      const applyJson = (json) => {
        setQuestion(json);
        askedRef.current = [...askedRef.current, json.text].slice(-500);
        if (json.category) {
          askedCategoriesRef.current = [...askedCategoriesRef.current, json.category].slice(-60);
        }
      };

      let json = await requestOnce();
      if (json?.text && askedRef.current.map(norm).includes(norm(json.text))) {
        json = await requestOnce({ asked: [...askedRef.current, json.text] });
      }
      if (json?.text) applyJson(json);
      else throw new Error('empty question');
    } catch (err) {
      // Abort (user left / timeout) should not fire another slow LLM call behind their back.
      if (err?.name === 'AbortError') {
        if (resume?.resume_text) toast.error(t('题目生成超时，请点击换题重试。'));
        skippingRef.current = false;
        setLoadingQ(false);
        setRetryAttempt(0);
        return;
      }
      // One clean retry on transient failure
      try {
        const ctrl2 = new AbortController();
        const t2 = window.setTimeout(() => ctrl2.abort(), resume?.resume_text ? 68000 : 25000);
        const res = await fetch(`${API()}/api/drill/next`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ctrl2.signal,
          body: JSON.stringify(bodyPayload),
        });
        window.clearTimeout(t2);
        const json = await res.json();
        if (res.ok && json?.text) {
          setQuestion(json);
          askedRef.current = [...askedRef.current, json.text].slice(-500);
          if (json.category) {
            askedCategoriesRef.current = [...askedCategoriesRef.current, json.category].slice(-60);
          }
          return;
        }
      } catch { /* fall through */ }
      toast.error(t('换题失败，请再试一次。'));
    } finally {
      skippingRef.current = false;
      setLoadingQ(false);
      setRetryAttempt(0);
    }
  }, [loadingQ, role, interviewType, drillLang, resume, t]);

  // When the user switches drill language mid-session, an old question in the previous language
  // must never stay on screen (and never be read in the wrong language): replace it immediately
  // with a freshly generated question in the new language.
  const prevDrillLangRef = useRef(drillLang);
  useEffect(() => {
    if (prevDrillLangRef.current === drillLang) return;
    prevDrillLangRef.current = drillLang;
    prefetchedRef.current = null;
    // Stop the old-language narration immediately so it never overlaps the new-language one.
    if (audioAbortRef.current) audioAbortRef.current.abort();
    audioAbortRef.current = null;
    stopSpeaking();
    markNarratingBusy(false);
    if (stage === 'drilling') {
      skipQuestion();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drillLang, stage]);

  // Keep a stable ref so keyboard shortcuts can reach the latest skipQuestion.
  const skipRef = useRef(null);
  skipRef.current = skipQuestion;

  const backToSetup = () => {
    resetToSetup();
    setStage('setup');
  };

  /* ------------------------------------------------------------------- speech */

  // Speak each new question. Keyed on the question TEXT, not the object, so a re-render that
  // produces an equal-but-new object does not restart the audio.
  const lastSpokenQuestionRef = useRef(null);
  const drillLangRef = useRef(drillLang);
  drillLangRef.current = drillLang;
  useEffect(() => {
    const text = question?.text;
    if (!text) return undefined;
    // Speak each distinct question object at most once: StrictMode remounts, language-context
    // re-renders, or parent state churn must never restart a question that already began.
    if (lastSpokenQuestionRef.current === question) return undefined;
    lastSpokenQuestionRef.current = question;
    if (audioAbortRef.current) audioAbortRef.current.abort();

    const controller = new AbortController();
    audioAbortRef.current = controller;
    const qLangNow = drillLangRef.current;

    setSpeaking(!muted);
    markNarratingBusy(!muted);
    // Lock to the exact voice chosen in Settings for this language. Never fall back to
    // Kokoro or a browser system voice when Edge is slow/unreachable.
    const qLang = detectTextLanguage(text, qLangNow);
    const rawVoice = readSelectedVoice(qLang);
    const chosenVoice = (qLang === 'en' && rawVoice.toLowerCase().startsWith('zh')) ? '' : rawVoice;
    speakText(text, {
      speechLang: qLang,
      engine: readSelectedEngine(),
      voice: chosenVoice,
      lockVoice: true,
      muted,
      signal: controller.signal,
      onStart: () => setSpeaking(true),
      onEnd: () => {
        setSpeaking(false);
        markNarratingBusy(false);
      },
    })
      .then((r) => {
        setSpeaking(false);
        markNarratingBusy(false);
        if (r.played === 'blocked' && !muted) {
          // Autoplay blocked before a gesture: don't keep the answer button locked forever.
          toast.info(t('点击“开始作答”或页面任意位置即可播放题目语音'));
        }
      })
      .catch(() => {
        setSpeaking(false);
        markNarratingBusy(false);
      });

    /*
      Aborting the fetch is not enough: once the clip has started, the request is long
      finished and `speakText` owns an <audio> element this effect cannot see. The global
      `stopSpeaking()` pauses it (and cancels the browser-voice queue), so switching
      question - or leaving the page - cannot leave the previous question talking.
    */
    return () => {
      // Only stop audio belonging to THIS question. Never call global stopSpeaking() here:
      // in StrictMode / rapid re-renders an old cleanup would kill the NEW question's playback,
      // and pausing an already-started MSE stream makes it resolve as superseded and re-trigger.
      controller.abort();
      if (audioAbortRef.current === controller) {
        audioAbortRef.current = null;
        markNarratingBusy(false);
        setSpeaking(false);
      }
    };
    // `muted` and `drillLang` are read via refs / are handled by the language-change skip
    // effect, so changing them never re-reads the same question a second time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [question?.text]);

  /* ---------------------------------------------------------------- recording */

  /**
   * Release the microphone and the audio graph.
   *
   * Called on every path that ends a recording. The tracks must be stopped explicitly: a live
   * MediaStream track keeps the browser's recording indicator lit after the page has moved on,
   * which looks exactly like an app that is still listening. The AudioContext is closed for the
   * same reason at the OS level - Chrome keeps its audio thread alive until told otherwise.
   */
  const releaseStream = () => {
    window.cancelAnimationFrame(levelRafRef.current);
    levelRafRef.current = 0;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch(() => {});
    }
    audioCtxRef.current = null;
    levelRef.current = 0;
  };

  /**
   * Send the finished clip to the backend and use the text it returns.
   *
   * This is the whole point of the rewrite: the browser no longer recognises speech, so the
   * answer does not exist until this response arrives. Two consequences that shape the code:
   *
   *  - "Enter" and the countdown cannot score what they cannot see, so they latch
   *    `autoScoreRef` before stopping and the score is fired here, once, when the text lands.
   *  - There is no local fallback. A failed upload must therefore say so out loud and leave the
   *    candidate able to record again - silently swallowing the answer is the one outcome that
   *    is worse than the old `network` crash, because the crash at least told them.
   */
  const transcribeAnswer = async (mimeType) => {
    const clip = new Blob(chunksRef.current, { type: mimeType });
    chunksRef.current = [];
    // A few hundred bytes is an empty container: no audio was captured at all. Uploading it
    // only buys a decoder error two seconds later with a less useful message.
    if (clip.size < 1200) {
      autoScoreRef.current = false;
      setScoreError(t('No audio was captured. Check that your microphone is connected and try again.'));
      return;
    }

    setTranscribing(true);
    const controller = new AbortController();
    transcribeAbortRef.current = controller;

    const formData = new FormData();
    formData.append('audio', clip, 'answer.webm');
    // The language the candidate is answering in, not the UI language: whisper was picking the
    // wrong script for a Chinese answer and the content analysis downstream inherited it.
    formData.append('language', drillIsZh ? 'zh' : 'en');
    // The question is a free domain hint for a one-sentence answer - it primes whisper with the
    // vocabulary the answer is about to use.
    if (question?.text) formData.append('prompt', question.text.slice(0, 300));

    try {
      const res = await fetch(`${API()}/api/transcribe`, {
        method: 'POST',
        body: formData,
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      transcribeAbortRef.current = null;
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);

      const text = String(data.text || '').trim();
      if (!text) {
        autoScoreRef.current = false;
        setScoreError(t('Nothing was transcribed. Move closer to the microphone and try again.'));
        return;
      }

      transcriptRef.current = text;
      setTranscript(text);
      if (autoScoreRef.current) {
        autoScoreRef.current = false;
        scoreRef.current?.(text);
      }
    } catch (e) {
      transcribeAbortRef.current = null;
      // Cancel aborts the upload on purpose; that is a successful cancel, not a failure.
      if (e?.name === 'AbortError') return;
      autoScoreRef.current = false;
      const isNetworkError =
        e instanceof TypeError ||
        /failed to fetch|networkerror|load failed/i.test(String(e?.message || ''));
      const msg = isNetworkError
        ? t('The transcription service is unreachable. Check that the backend is running and try again.')
        : `${t('Transcription failed:')} ${e?.message || e}`;
      setScoreError(msg);
      toast.error(msg);
    } finally {
      setTranscribing(false);
    }
  };

  const stopListening = ({ discard = false } = {}) => {
    liveRef.current = false;
    firedRef.current = false;
    setListening(false);
    setPaused(false);
    setElapsed(0);
    setRemaining(DRILL_SECONDS);
    if (discard) {
      discardRef.current = true;
      // An in-flight upload belongs to the answer being discarded; let it land and it would
      // show up (and score itself) after the candidate cancelled it.
      transcribeAbortRef.current?.abort();
      autoScoreRef.current = false;
      transcriptRef.current = '';
      setTranscript('');
      chunksRef.current = [];
    }
    const rec = recRef.current;
    recRef.current = null;
    if (rec && rec.state !== 'inactive') {
      try {
        // Flushes the final chunk, then fires `onstop` -> transcribeAnswer.
        rec.stop();
      } catch {
        /* already stopped */
      }
    } else {
      releaseStream();
    }
  };

  /** Pause / resume. Deliberately does NOT stop the recorder: the microphone stays hot and the
   *  countdown freezes, which is what "pause" means here. Only Stop, Enter or Cancel ends it. */
  const togglePause = () => {
    // 纯状态切换，无需日志。
    setPaused((p) => !p);
  };

  /**
   * Stop the recording. Submit nothing.
   *
   * The answer stays on screen, marked pending, so Enter can commit it. This mirrors the
   * interview's Stop/Enter split exactly - the two screens now teach the same gesture.
   */
  const stopAnswerOnly = () => {
    if (!listeningRef.current) return;
    pendingSubmitRef.current = true;
    stopListening();
  };

  /**
   * Cancel discards the answer and leaves the question exactly as it was.
   *
   * Deliberately does NOT advance to the next question - that is what Skip is for. The two are
   * separate intents and merging them is how "I clicked cancel and it went to the next
   * question" happens.
   */
  const cancelRecording = () => {
    // A discarded answer is not pending a submission.
    pendingSubmitRef.current = false;
    stopListening({ discard: true });
    setScoreError(null);
    setElapsed(0);
  };

  const startListening = async () => {
    if (!micSupported || !question || loadingQ) return;
    // The candidate may only answer AFTER the question has finished being read aloud.
    // Never abort the interviewer's narration to force-open the microphone.
    if (!muted && (narratingBusyRef.current || speaking)) {
      toast.info(t('请等题目朗读完成后再开始作答'));
      return;
    }
    setScoreError(null);
    setResult(null);
    setTranscript('');
    transcriptRef.current = '';
    setElapsed(0);
    setRemaining(DRILL_SECONDS);
    setPaused(false);
    // Re-recording replaces the pending answer rather than adding to it.
    pendingSubmitRef.current = false;
    autoScoreRef.current = false;
    discardRef.current = false;
    firedRef.current = false;
    liveRef.current = true;
    chunksRef.current = [];

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        /*
          Explicit capture constraints. The same reasoning as the interview page: `audio: true`
          takes per-machine defaults, and a 48 kHz mono request gives whisper a predictable
          signal while the three processing stages remove the hum and echo a laptop
          mic produces. These are requests, not guarantees - the recorder takes what the device
          actually provides.
        */
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000,
        },
      });

      // Cancel can be pressed while the permission prompt is open. Without this check the
      // stream arrives for an answer that no longer exists and the mic stays hot.
      if (!liveRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;

      const audioContext = new (window.AudioContext || window.webkitAudioContext)();
      await audioContext.resume();
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 512;
      audioContext.createMediaStreamSource(stream).connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      audioCtxRef.current = audioContext;

      // The waveform now reads REAL sound pressure, because this page owns the microphone
      // instead of handing it to a recognition engine. Fast attack, slow release - the same
      // smoothing as the interview page, so the two meters feel like the same instrument.
      const pump = () => {
        if (!liveRef.current) return;
        analyser.getByteFrequencyData(bins);
        let sum = 0;
        for (let i = 0; i < bins.length; i += 1) sum += bins[i];
        const rms = sum / bins.length / 255;
        levelRef.current =
          rms > levelRef.current ? rms : levelRef.current * 0.86 + rms * 0.14;
        levelRafRef.current = window.requestAnimationFrame(pump);
      };
      pump();

      const mimeType = MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : 'audio/mp4';
      // 128 kbps: the browser default for mono Opus lands around 24-32 kbps, which is clear to
      // a human but thin for whisper's acoustic model.
      const rec = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 128000 });
      rec.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      rec.onstop = () => {
        releaseStream();
        if (discardRef.current) {
          // Cancel already cleared the UI; just drop the clip.
          discardRef.current = false;
          chunksRef.current = [];
          return;
        }
        transcribeAnswer(rec.mimeType || mimeType);
      };
      recRef.current = rec;
      rec.start(1000);
      setListening(true);
    } catch (e) {
      liveRef.current = false;
      releaseStream();
      const denied = e?.name === 'NotAllowedError' || e?.name === 'SecurityError';
      const msg = denied
        ? t('Microphone permission was denied. Allow microphone access for this page and try again.')
        : `${t('无法启动麦克风：')} ${e?.message || e}`;
      setScoreError(msg);
      setListening(false);
    }
  };

  // Countdown + timer. The countdown PAUSES on `paused` and both reset when recording stops.
  useEffect(() => {
    if (!listening) return undefined;

    const id = window.setInterval(() => {
      if (paused) return;
      setElapsed((n) => n + 1);
      setRemaining((r) => {
        if (r > 1) return r - 1;
        // Ran out: submit rather than discard, so the answer still counts. Guarded by `liveRef`
        // because `setRemaining` runs inside the timer and `scoreAnswer` would otherwise be
        // called again on every subsequent tick with `r === 0`.
        if (liveRef.current && !firedRef.current) {
          firedRef.current = true;
          // There is no transcript yet - it arrives after the upload. Latch the intent and
          // stop; `transcribeAnswer` fires the score when the text lands.
          window.setTimeout(() => {
            autoScoreRef.current = true;
            stopRef.current?.();
          }, 0);
        }
        return 0;
      });
    }, 1000);

    return () => window.clearInterval(id);
  }, [listening, paused]);

  const scoreAnswer = useCallback(
    async (text) => {
      const answer = (text || '').trim();
      // Submitted. Whatever tripped it - Enter or the countdown - this is no longer pending.
      pendingSubmitRef.current = false;
      /*
        "Too short" has to count CJK, not just whitespace tokens.

        The old check was `split(/\s+/).length < 8`. Chinese has no spaces, so a perfectly
        complete Chinese answer was always one token and got rejected before it was ever sent
        to the scorer. Characters are the right unit there.
      */
      const tokens = answer.split(/\s+/).filter(Boolean).length;
      const cjkChars = (answer.match(/[㐀-鿿぀-ヿ가-힯]/g) || []).length;
      if (tokens < 8 && cjkChars < 12) {
        setScoreError(t('回答太短，无法评分。请至少说出一个完整的句子。'));
        return;
      }

      setScoring(true);
      setScoreError(null);
      try {
        const res = await fetch(`${API()}/api/drill/score`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            question: question?.text || '',
            transcript: answer,
            role,
            language: drillLang,
          }),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.detail || `HTTP ${res.status}`);

        setResult(json);
        /*
          START GENERATING THE NEXT QUESTION NOW.

          The score has landed, so the candidate's next action is to read the feedback and press
          "Next question". That reading time is free - they are not waiting on anything - so it
          is exactly when the NEXT generation should be happening. Issuing it here turns the
          transition from a multi-second stall into an instant swap.
        */
        prefetchNextQuestion();

        // Only persist a real score. A record with no score is noise in the history list.
        if (json.quality_score != null) {
          const record = {
            id: newId(),
            question: question?.text || '',
            transcript: answer,
            score: json,
            role,
            interview_type: interviewType,
            language: drillLang,
            created_at: new Date().toISOString(),
          };
          // Rank progress. Idempotent on the record id, so a re-mount cannot farm XP.
          awardDrillXp(record.id);
          setHistory((prev) => {
            const next = [record, ...prev];
            writeHistory(next);
            return next;
          });
        }
      } catch (e) {
        const isNetworkError = e instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(e?.message || e));
        const msg = isNetworkError
          ? t('评分服务暂时不可用，请稍后重试。')
          : `${t('评分失败：')} ${e?.message || e}`;
        setScoreError(msg);
        toast.error(msg);
      } finally {
        setScoring(false);
      }
    },
    [question, role, interviewType, drillLang, t, prefetchNextQuestion],
  );

  /* -------------------------------------------------- Enter submits / ESC cancels */

  /*
    Bound ONCE, not re-bound per transcript.

    The previous version listed `transcript` in the dependency array, so every interim
    recognition result tore the listener down and put it back. During that swap a keypress has
    no listener and is lost - and recognition fires several times a second, so the window was
    open most of the time. That is why "ESC does not work" could be true half the time and
    false the other half.

    Same shape as the interview's own keyboard handler: one binding for the component's life,
    live values read through refs.
  */
  listeningRef.current = listening;
  transcriptRef.current = transcript;

  // Keep the keyboard handler pointed at the CURRENT implementations without making them
  // dependencies (which would re-bind the listener constantly). These run during render, so
  // every ref they touch MUST already be declared above - which is why all the refs for this
  // component are hoisted to the top rather than sitting next to their first use.
  scoreRef.current = scoreAnswer;
  cancelRef.current = cancelRecording;
  stopRef.current = stopListening;

  useEffect(() => {
    const onKey = (event) => {
      /*
        ENTER IS THE ONLY SUBMIT KEY, AND IT WORKS IN BOTH STATES.

        The old first line was `if (!listeningRef.current) return;`, which made Enter dead the
        instant you pressed Stop. That is precisely the sequence the button now encourages - Stop,
        read it back, then commit - so the shortcut silently did nothing at the one moment the
        UI told the user to use it.

        Recording: stop, then let the upload finish. There is no local transcript to read any
        more - the text does not exist until whisper returns it - so Enter latches `autoScore`
        and the score fires from `transcribeAnswer` instead of from this handler.
        Already stopped: commit what was transcribed.
      */
      if (event.key === 'Enter') {
        if (event.repeat) return;
        event.preventDefault();
        event.stopPropagation();
        if (listeningRef.current) {
          autoScoreRef.current = true;
          stopRef.current?.();
        } else if (pendingSubmitRef.current) {
          const text = transcriptRef.current.trim();
          pendingSubmitRef.current = false;
          scoreRef.current?.(text);
        }
        // 其余情况 Enter 是 no-op（未录音、无待提交答案），无需日志。
        return;
      }

      if (event.key === 'Escape') {
        // Escape only means anything while an answer is in flight. It must not hijack Escape on
        // the setup screen, where it would swallow dialogs and other native dismissals.
        if (!listeningRef.current && !pendingSubmitRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        cancelRef.current?.();
        return;
      }

      // S skips the current question and pulls a fresh general / online question instantly.
      if (event.key === 's' || event.key === 'S') {
        if (listeningRef.current || event.ctrlKey || event.metaKey || event.altKey) return;
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        event.preventDefault();
        skipRef.current?.();
      }
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ------------------------------------------------------------------ cleanup */

  // Stop the microphone, the audio graph, any in-flight upload and any in-flight TTS on
  // unmount. Without this the mic stays hot after navigating away, which on a shared machine is
  // a genuine privacy problem - and the upload would keep the page alive until it settled.
  useEffect(
    () => () => {
      liveRef.current = false;
      try {
        recRef.current?.stop();
      } catch {
        /* already stopped */
      }
      recRef.current = null;
      releaseStream();
      transcribeAbortRef.current?.abort();
      transcribeAbortRef.current = null;
      chunksRef.current = [];
      if (audioAbortRef.current) audioAbortRef.current.abort();
      audioAbortRef.current = null;
      // Drop the prefetch. Its promise may still settle after unmount, and holding it would
      // keep the whole request - and its closure over the resume text - alive until it does.
      // The fetch itself is not aborted: there is no controller out here, and a late response
      // that nobody reads costs less than tearing down a shared request mid-flight.
      prefetchedRef.current = null;
    },
    [],
  );

  // Stage guard. If anything ever leaves `stage` in an impossible value - a stale persisted
  // state, a bad transition - the page renders nothing and looks permanently broken. Fold it
  // back to setup instead of rendering a blank screen.
  useEffect(() => {
    if (stage !== 'setup' && stage !== 'drilling') {
      console.warn('[drill] invalid stage', stage, '- resetting to setup');
      resetToSetup();
      setStage('setup');
    }
  }, [stage, resetToSetup]);

  /* ------------------------------------------------------------------ history */

  const deleteRecord = (id) => {
    setHistory((prev) => {
      const next = prev.filter((r) => r.id !== id);
      writeHistory(next);
      return next;
    });
    setDetail((d) => (d && d.id === id ? null : d));
  };

  const clearHistory = () => {
    setHistory([]);
    writeHistory([]);
    setDetail(null);
  };

  const historyStats = history.reduce(
    (acc, r) => {
      const s = r?.score?.quality_score;
      if (typeof s === 'number') {
        acc.count += 1;
        acc.total += s;
      }
      return acc;
    },
    { count: 0, total: 0 },
  );
  const historyAvg = historyStats.count ? Math.round(historyStats.total / historyStats.count) : null;

  const mmss = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

  /* ================================================================ SETUP TAB */

  if (tab === 'history') {
    return (
      <div className="mx-auto w-full max-w-[1400px] px-4 py-4 sm:px-5">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="eyebrow mb-2 flex items-center gap-2">
              <HistoryIcon size={12} className="text-[rgb(var(--c-neon-cyan))]" />
              {t('Practice')}
            </p>
            <h1 className="display text-[var(--text-display-lg)]">{t('Drill History')}</h1>
            {historyAvg != null && (
              <p className="mt-2 text-[13px] text-[rgb(var(--c-text-secondary))]">
                {t('answered')}
                <span className="figure ml-1.5 font-semibold">{historyStats.count}</span>
                {t('· average')}
                <span className="figure ml-1.5 font-semibold">{historyAvg}</span>
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            {history.length > 0 && (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="btn btn-ghost px-3.5 py-2 text-[12.5px]"
              >
                <Trash2 size={13} />
                {t('Clear All')}
              </button>
            )}
            <button type="button" onClick={() => setTab('practice')} className="btn btn-primary px-4 py-2 text-[12.5px]">
              <ChevronRight size={14} />
              {t('Back to practice')}
            </button>
          </div>
        </header>

        {history.length === 0 ? (
          <div className="glass-panel flex flex-col items-center justify-center px-6 py-16 text-center">
            <HistoryIcon size={22} className="mb-3 text-[rgb(var(--c-border))]" />
            <p className="text-[13px] text-[rgb(var(--c-text-muted))]">{t('No drill history yet. Start drilling')}</p>
            <button type="button" onClick={() => setTab('practice')} className="btn btn-ghost mt-4">
              {t('Start drilling')}
              <ChevronRight size={14} />
            </button>
          </div>
        ) : (
          <ul className="space-y-2.5">
            {history.map((r) => {
              const s = r?.score?.quality_score;
              return (
                <li
                  key={r.id}
                  className="flex flex-wrap items-center gap-4 rounded-[var(--r-md)] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-border))]/[0.03] px-4 py-3.5"
                >
                  <span className="figure w-16 shrink-0 text-[11px] text-[rgb(var(--c-text-muted))]">
                    {new Date(r.created_at).toLocaleString(undefined, {
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] text-[rgb(var(--c-text-primary))]">{r.question}</p>
                    <p className="figure mt-0.5 truncate text-[11px] text-[rgb(var(--c-text-muted))]">
                      {r.role || t('General practice')}
                      {r.interview_type ? ` · ${r.interview_type}` : ''}
                    </p>
                  </div>
                  <span className="figure display shrink-0 text-[20px] text-[rgb(var(--c-text-primary))]">
                    {s ?? '--'}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setDetail(r)}
                      aria-label={t('View')}
                      className="rounded p-2 text-[rgb(var(--c-text-muted))] transition-colors hover:bg-[rgb(var(--c-primary))]/12 hover:text-[rgb(var(--c-primary))]"
                    >
                      <ArrowUpRight size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteRecord(r.id)}
                      aria-label={t('Delete')}
                      className="rounded p-2 text-[rgb(var(--c-text-muted))] transition-colors hover:bg-[rgb(var(--c-danger))]/12 hover:text-[rgb(var(--c-danger))]"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {detail && <DetailModal record={detail} onClose={() => setDetail(null)} onDelete={() => deleteRecord(detail.id)} t={t} />}

        {confirmClear && (
          <ConfirmDialog
            title={t('Delete all drill history? This cannot be undone.')}
            body={t('Every recorded answer and its score is removed from this browser.')}
            confirmLabel={t('Delete Everything')}
            cancelLabel={t('Cancel')}
            onCancel={() => setConfirmClear(false)}
            onConfirm={() => {
              clearHistory();
              setConfirmClear(false);
            }}
          />
        )}
      </div>
    );
  }

  if (stage === 'setup') {
    return (
      <>
      <div className="mx-auto w-full max-w-[1400px] px-4 py-4 sm:px-5">
        {/*
          THE ARCHIVE BOX SITS IN THE HEADING.

          It is placed here rather than as a band above the cards because the two cards are the
          thing the user came to fill in, and a 300px band would push them below the fold on a
          laptop. Beside the heading it is the visual counterweight to the title at no cost to
          the form, and it holds the same top-left/bottom-right diagonal the card grid below
          already has.

          `open` is `Boolean(resume)`: the box opens when there is material in it. That is the
          only animation on this page that means something, and it fires at the exact moment the
          user's resume finishes parsing - see the component for why that mapping matters.
        */}
        <header className="mb-3.5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="eyebrow mb-2 flex items-center gap-2">
              <Sparkles size={12} className="text-[rgb(var(--c-neon-cyan))]" />
              {t('Practice')}
            </p>
            <h1 className="display text-[22px] font-semibold tracking-tight">{t('Drill')}</h1>
            <p className="mt-1 min-h-[46px] max-w-2xl text-[12.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
              {t(
                'Upload your resume and every question is written against what is actually on it. One question, one answer, one score - no camera, about two minutes.',
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setTab('history')} className="btn btn-ghost inline-flex h-[42px] w-[130px] items-center justify-center px-3 py-1.5 text-[12px]">
              <HistoryIcon size={13} />
              {t('History')}
              {history.length > 0 && <span className="figure ml-1 opacity-70">{history.length}</span>}
            </button>
          </div>
        </header>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          {/* resume */}
          <section className="cyber-panel flex flex-col p-4 lg:col-span-5">
            <header className="mb-4 flex items-center gap-3">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[var(--r-sm)] bg-[rgb(var(--c-accent))]/14 text-[rgb(var(--c-accent))]">
                <FileText size={16} />
              </span>
              <div>
                <p className="eyebrow">{t('Resume')}</p>
                <p className="mt-0.5 text-[11.5px] text-[rgb(var(--c-text-muted))]">
                  {t('Used to write the questions. Never stored.')}
                </p>
              </div>
            </header>

            {!resume ? (
              <div
                role="button"
                tabIndex={0}
                onClick={() => resumeInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') resumeInputRef.current?.click();
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  uploadResume(e.dataTransfer.files?.[0]);
                }}
                className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-[var(--r-md)] border border-dashed border-[rgb(var(--c-border))]/16 px-4 py-5 text-center transition-colors hover:border-[rgb(var(--c-primary))]/45 hover:bg-[rgb(var(--c-primary))]/[0.05]"
              >
                <Upload size={17} className="text-[rgb(var(--c-text-muted))]" />
                <span className="text-[13px] text-[rgb(var(--c-text-secondary))]">
                  {resumeState === 'uploading' ? t('Parsing…') : t('Drop your resume, or click to browse')}
                </span>
                <span className="figure text-[11px] text-[rgb(var(--c-text-muted))]">PDF · TXT · DOCX</span>
                <input
                  ref={resumeInputRef}
                  type="file"
                  accept={RESUME_ACCEPT}
                  className="hidden"
                  onChange={(e) => {
                    uploadResume(e.target.files?.[0]);
                    // Reset so re-picking the same file fires change again.
                    e.target.value = '';
                  }}
                />
              </div>
            ) : (
              <div className="rounded-[var(--r-md)] border border-[rgb(var(--c-accent))]/30 bg-[rgb(var(--c-accent))]/[0.07] p-4">
                <div className="flex items-center gap-2.5">
                  <FileText size={15} className="shrink-0 text-[rgb(var(--c-accent))]" />
                  <span className="min-w-0 flex-1 truncate text-[13px] text-[rgb(var(--c-text-primary))]">
                    {resume.filename}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setResume(null);
                      setResumeState('idle');
                      setResumeError(null);
                    }}
                    aria-label={t('Remove resume')}
                    className="shrink-0 rounded p-1 text-[rgb(var(--c-text-muted))] transition-colors hover:text-[rgb(var(--c-danger))]"
                  >
                    <X size={14} />
                  </button>
                </div>
                <p className="mt-2.5 text-[11.5px] text-[rgb(var(--c-accent))]">
                  {t('Parsed')}
                  <span className="figure ml-1.5 font-semibold">{resume.length?.toLocaleString()}</span>
                  {t('characters')}
                </p>
              </div>
            )}

            {resumeState === 'uploading' && (
              <p className="mt-3 flex items-center gap-2 text-[11.5px] text-[rgb(var(--c-primary))]">
                <span className="h-2.5 w-2.5 animate-spin rounded-full border-2 border-[rgb(var(--c-primary))]/30 border-t-[rgb(var(--c-primary))]" />
                {t('Reading the file…')}
              </p>
            )}
            {resumeState === 'error' && resumeError && (
              <p className="mt-3 flex items-start gap-2 text-[11.5px] leading-relaxed text-[rgb(var(--c-danger))]">
                <AlertCircle size={13} className="mt-0.5 shrink-0" />
                {resumeError}
              </p>
            )}
          </section>

          {/* role + mode */}
          <section className="cyber-panel flex flex-col p-4 lg:col-span-7">
            <header className="mb-4 flex items-center gap-3">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[var(--r-sm)] bg-[rgb(var(--c-primary))]/14 text-[rgb(var(--c-primary))]">
                <Target size={16} />
              </span>
              <div>
                <p className="eyebrow">{t('Target role')}</p>
                <p className="mt-0.5 text-[11.5px] text-[rgb(var(--c-text-muted))]">
                  {t('Questions are also written against this.')}
                </p>
              </div>
            </header>

            <input
              type="text"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              placeholder={t('e.g. Senior Backend Engineer')}
              aria-label={t('Target role')}
              className="w-full rounded-md border border-[rgb(var(--c-border))]/16 bg-[rgb(var(--c-bg-primary))] px-3 py-2 text-[14px] font-medium tracking-[-0.02em] text-[rgb(var(--c-text-primary))] outline-none transition-colors placeholder:text-[rgb(var(--c-text-muted))]/55 focus:border-[rgb(var(--c-accent))]/70"
            />

            <div className="mt-4">
              <p className="eyebrow mb-2.5">{t('Interview type')}</p>
              <div className="inline-flex rounded-[var(--r-md)] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-border))]/[0.03] p-1">
                {[
                  { key: 'behavioral', label: t('Behavioural') },
                  { key: 'technical', label: t('Technical') },
                ].map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    onClick={() => setInterviewType(m.key)}
                    aria-pressed={interviewType === m.key}
                    className="inline-flex w-[108px] items-center justify-center rounded-md px-3.5 py-1.5 text-center text-[12.5px] font-semibold transition-all duration-200"
                    style={
                      interviewType === m.key
                        ? { background: 'rgb(var(--c-primary) / 0.18)', color: 'rgb(var(--c-text-primary))' }
                        : { color: 'rgb(var(--c-text-secondary))' }
                    }
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

{/*
                  THE LANGUAGE CONTROL, MOVED HERE.

                  This was a sentence telling the user to go and find a setting in Settings. That
                  is the whole reason the drill "sometimes" ignored their language: the decision
                  was real, but it was invisible and remote, so there was no way to check it
                  before committing to a question in the wrong language.

                  Two states, deliberately. "Follow Settings" is the default and inherits whatever
                  the product is configured for; choosing English or Chinese here overrides it for
                  this page only, without silently rewriting a global preference. Choosing it once
                  more returns to following Settings.

                  This also calls `changeSpeechLang` as well as the local override, because
                  choosing a language here is an unambiguous statement about which language you
                  intend to be interviewed in, and leaving the interview itself set to the other
                  language after drilling in it would be its own silent mismatch.
                */}
                <div className="mt-5 rounded-[var(--r-md)] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-border))]/[0.03] p-3.5">
                  <div className="mb-2.5 flex items-center justify-between gap-3">
                    <p className="eyebrow">{t('Question language')}</p>
                    {langOverride && (
                      <button
                        type="button"
                        onClick={() => setLangOverride(null)}
                        className="font-mono text-[10px] uppercase tracking-widest text-[rgb(var(--c-primary))]/70 hover:text-[rgb(var(--c-primary))]"
                      >
                        {t('follow settings')}
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {[
                      { id: null, label: t('Follow Settings') },
                      { id: 'en', label: 'English' },
                      { id: 'zh', label: '中文' },
                    ].map((opt) => {
                      const active = drillLang === (opt.id || speechLang);
                      return (
                        <button
                          key={opt.id || 'follow'}
                          type="button"
                          onClick={() => {
                            setLangOverride(opt.id);
                            // Keep the product-wide speech language in step with the choice.
                            changeSpeechLang(opt.id || speechLang);
                          }}
                          className={`inline-flex items-center justify-center rounded-full border px-3 py-1.5 text-center text-[12px] font-semibold transition-colors ${opt.id === null ? 'w-[120px]' : opt.id === 'en' ? 'w-[84px]' : 'w-[68px]'} ${
                            active
                              ? 'border-[rgb(var(--c-primary))]/55 bg-[rgb(var(--c-primary))]/[0.14] text-[rgb(var(--c-text-primary))]'
                              : 'border-[rgb(var(--c-border))]/18 text-[rgb(var(--c-text-secondary))] hover:border-[rgb(var(--c-primary))]/35 hover:text-[rgb(var(--c-text-primary))]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="mt-2.5 text-[11.5px] leading-relaxed text-[rgb(var(--c-text-muted))]">
                    {drillIsZh
                      ? t('Questions and narration will be in Chinese.')
                      : t('Questions and narration will be in English.')}
                  </p>
                </div>

          </section>

          {/* The action is its own full-width row so the two cards above can stretch to one
              equal Bento height. Nesting it inside Target role made the right card taller
              and left the resume card visually short of the grid's bottom edge. */}
          <div className="flex flex-wrap items-center gap-3 pt-1 lg:col-span-12">
            <button type="button" onClick={startDrill} className="btn-cyber inline-flex h-10 w-[160px] items-center justify-center px-6 text-[13px]">
              {t('Start drilling')}
              <ChevronRight size={15} />
            </button>
            {!resume && (
              <span className="text-[11.5px] text-[rgb(var(--c-text-muted))]">
                {t('No resume? Questions will be generic.')}
              </span>
            )}
          </div>
        </div>
      </div>

      </>
    );
  }

  /* ============================================================= DRILLING */

  return (
    <div className="relative mx-auto w-full max-w-[1440px] px-4 py-4 sm:px-5">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <p className="eyebrow mb-1.5 flex items-center gap-2">
            <Sparkles size={12} className="text-[rgb(var(--c-neon-cyan))]" />
            {resume ? t('Resume-driven drill') : t('Drill')}
          </p>
          <h1 className="display text-[var(--text-display-md)]">{role || t('General practice')}</h1>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2.5">
          {listening && (
            <div
              role="timer"
              aria-live="off"
              className={`flex items-center gap-2.5 rounded-xl border px-3 py-1.5 ${
                remaining <= 15
                  ? 'border-[rgb(var(--c-danger))]/45 bg-[rgb(var(--c-danger))]/[0.08] text-[rgb(var(--c-danger))]'
                  : paused
                    ? 'border-[rgb(var(--c-warning))]/40 bg-[rgb(var(--c-warning))]/[0.08] text-[rgb(var(--c-warning))]'
                    : 'border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-card))] text-[rgb(var(--c-text-primary))]'
              }`}
            >
              <span className={`h-2 w-2 rounded-full ${paused ? 'bg-[rgb(var(--c-warning))]' : 'bg-[rgb(var(--c-danger))] animate-pulse'}`} />
              <div className="leading-tight">
                <p className="figure text-[15px] font-semibold tabular-nums">{mmss(remaining)}</p>
                <p className="text-[10px] text-[rgb(var(--c-text-muted))]">{paused ? t('Paused') : t('remaining')}</p>
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={handleToggleMute}
            aria-pressed={muted}
            title={muted ? t('Unmute question narration') : t('Mute question narration')}
            className="btn btn-ghost px-3 py-2 text-[12.5px]"
          >
            {muted ? <VolumeX size={14} /> : <Volume2 size={14} />}
            {muted ? t('Muted') : t('Narration')}
          </button>
          <button type="button" onClick={backToSetup} className="btn btn-ghost px-3.5 py-2 text-[12.5px]">
            {t('Settings')}
          </button>
          <button type="button" onClick={() => { resetToSetup(); setTab('history'); }} className="btn btn-ghost px-3 py-2 text-[12.5px]">
            <HistoryIcon size={14} />
          </button>
        </div>
      </header>

      {!micSupported && (
        <div className="mb-5 flex items-start gap-3 rounded-[var(--r-md)] border border-[rgb(var(--c-warning))]/30 bg-[rgb(var(--c-warning))]/[0.07] px-4 py-3.5">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-[rgb(var(--c-warning))]" />
          <p className="text-[12.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
            {t(
              'This browser cannot record audio (MediaRecorder is unavailable). Please use a current version of Chrome, Edge, Firefox or Safari.',
            )}
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* question */}
        {/*
          THE QUESTION CARD.

          `glass-panel` on its own is a flat rectangle, and the question is the only thing on this
          page that matters. Three additions, all of them structural rather than decorative:

          - `drill-card` carries a gradient hairline down the left edge. It gives the card a
            direction and a leading edge, so the eye knows where the sentence begins instead of
            meeting an undifferentiated block of text.
          - `drill-question-in` animates the question in. `key={question.text}` remounts the
            element on every new question, which is what makes the animation replay - without
            the key React would see the same node and leave it at its final state.
          - The card lifts on hover. Small, but it is the difference between a panel you are
            reading and a box you are looking at.

          All three are disabled together under `prefers-reduced-motion` (design-system.css).
        */}
        <section className="glass-panel drill-card p-[var(--sp-card-lg)] lg:col-span-7">
          {/*
            THE FIRST QUESTION GETS A FULL MASK; EVERY LATER ONE GETS THE SKELETON.

            These are two different waits and conflating them was the problem.

            The first question arrives into an empty stage, so the skeleton alone leaves a large
            blank panel with three grey bars at the top of it and nothing explaining itself - it
            reads as a layout that failed rather than as work in progress. A full-stage mask with
            a sentence and a spinner answers the only question the user has at that moment,
            which is "is this thing working?".

            A later question swaps into a panel that already holds the previous one, so a full
            mask would throw away a screen the user may still be reading. There the skeleton is
            correct: the shape is reserved, the layout does not jump, and the transition stays
            fast because `prefetchNextQuestion` has usually already finished.
          */}
          {loadingQ ? (
            /* Loading always shows the Q-version robot — never stale question text or
               answer buttons pretending the previous question is still active. */
            <div className="flex min-h-[220px] items-center justify-center">
              <QuestionLoading
                compact={!!question}
                label={retryAttempt > 0 ? t('正在重新生成') : t('Preparing your question')}
                hint={
                  retryAttempt > 0
                    ? isZh ? `${t('第')} ${retryAttempt}/${QUESTION_MAX_AUTO_RETRIES} ${t('次尝试')}` : `Attempt ${retryAttempt}/${QUESTION_MAX_AUTO_RETRIES}`
                    : t('正在为你撰写问题，完成后将自动朗读。')
                }
              />
            </div>
          ) : question ? (
            <>
              <div className="mb-4 flex flex-wrap items-center gap-2">
                {/*
                  WHICH LANGUAGE IS THIS QUESTION IN?

                  Echoing the chosen language onto the question itself is the cheapest possible
                  guard against the original complaint. If the question you are looking at is not
                  in the language you chose, the answer is on screen, next to the question, before
                  a word of it is spoken - rather than discovered after listening to the whole
                  thing in the wrong language.
                */}
                <span className="rounded-full border border-[rgb(var(--c-primary))]/30 bg-[rgb(var(--c-primary))]/[0.10] px-2 py-0.5 text-[10px] font-semibold text-[rgb(var(--c-primary))]">
                  {drillIsZh ? '中文' : 'English'}
                </span>
                <span className="eyebrow">
                  {t({
                    behavioral: 'Behavioral',
                    technical: 'Technical',
                    situational: 'Situational',
                    project: 'Project',
                  }[String(question.category || '').toLowerCase()] || question.category)}
                </span>
                {question.difficulty && (
                  <DifficultyMeter difficulty={question.difficulty} label={t('Difficulty')} />
                )}
                {(question.source === 'model' || question.source === 'resume' || question.grounded) && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[rgb(var(--c-accent))]/35 bg-[rgb(var(--c-accent))]/[0.10] px-2 py-0.5 text-[10px] text-[rgb(var(--c-accent))]">
                    <FileText size={9} />
                    {t('简历定制题')}
                  </span>
                )}
                {question.source === 'bank' && (
                  <span className="rounded-full border border-[rgb(var(--c-primary))]/25 bg-[rgb(var(--c-primary))]/[0.08] px-2 py-0.5 text-[10px] text-[rgb(var(--c-primary))]">
                    {t('高频通用题')}
                  </span>
                )}
                {question.source === 'online' && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[rgb(var(--c-success))]/35 bg-[rgb(var(--c-success))]/[0.10] px-2 py-0.5 text-[10px] text-[rgb(var(--c-success))]">
                    {t('网上通用真题')}
                    {question.origin_url && (
                      <a
                        href={question.origin_url}
                        target="_blank"
                        rel="noreferrer"
                        title={question.origin_url}
                        className="underline opacity-80 hover:opacity-100"
                        onClick={(e) => e.stopPropagation()}
                      >
                        ↗
                      </a>
                    )}
                  </span>
                )}
                {/*
                  Narration is spoken automatically when a question arrives. There is no Replay
                  button any more, so without this the audio appears to come from nowhere -
                  this is the only feedback that the question is being read.
                */}
                {speaking && (
                  <span className="inline-flex items-center gap-1.5 text-[10px] text-[rgb(var(--c-primary))]">
                    <span className="flex items-end gap-[2px]" aria-hidden="true">
                      {[0, 1, 2].map((i) => (
                        <span
                          key={i}
                          className="w-[2px] animate-pulse rounded-full bg-[rgb(var(--c-primary))]"
                          style={{ height: `${6 + i * 3}px`, animationDelay: `${i * 120}ms` }}
                        />
                      ))}
                    </span>
                    {t('Reading aloud')}
                  </span>
                )}
              </div>

              <div className="drill-question-in" key={question.text}>
                {/*
                  MEASURE, NOT FONT SIZE.

                  This was capped at `max-w-[40ch]`, which at this display size is roughly 480px
                  inside a card that is around 734px wide at `lg`. More than a third of the card
                  was unused, so every question wrapped earlier than it needed to and the block
                  read as narrower and denser than the surface around it.

                  The cap is now deliberately LOOSER than the card, so the CARD becomes the
                  binding constraint. That is the point: a `ch` limit smaller than the container
                  fights the layout, while one larger than it simply never applies and the
                  padding is what stops the text. So the question can never overflow the white
                  panel - there is nothing for it to overflow into - while using the full width
                  the panel actually has.

                  `68ch` still matters on the single-column layout below `lg`, where the card is
                  the full page width and the text would otherwise run to very long lines.
                */}
                {/*
                  打字机，和面试页的题面同一套（`Typewriter`）。

                  Drill 的等待更明显：题目是模型现生成的，请求一次要好几秒，而朗读要等
                  文本回来之后才发出。逐字落位让"已经拿到题目"这件事在屏幕上先发生，
                  音频追上来时正好接上 —— 和面试页保持同一种读题节奏，而不是两个页面
                  两种气质。

                  外层 `drill-question-in` 的整块入场保留：块先上浮落位，字再逐个写出来，
                  两层节奏不冲突。
                */}
                <h2 className={`max-w-[68ch] font-sans font-semibold tracking-[-0.01em] text-[rgb(var(--c-text-primary))] ${questionFontClass(question.text)}`}>
                  <Typewriter text={question.text} />
                </h2>
              </div>

              {/*
                THE STOPPED-BUT-UNSUBMITTED ANSWER.

                This is the review step the two-stage flow exists for: press Stop, read back what
                was captured, then commit with Enter or discard with Cancel.

                It shows on `!listening && transcript` and now appears one step later than it
                used to: the transcript only exists after the upload comes back. While that
                round trip is in flight the panel is absent and the "转写中" line stands in for
                it, so the answer is never on screen half-written.
              */}
              {!listening && transcript && (
                <div className="mt-5 rounded-[var(--r-md)] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-border))]/[0.03] p-4">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
                    <p className="eyebrow">{t('Your answer')}</p>
                    {!scoring && (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-[rgb(var(--c-primary))]/30 bg-[rgb(var(--c-primary))]/[0.10] px-2.5 py-0.5 text-[10px] font-semibold text-[rgb(var(--c-primary))]">
                        <kbd className="font-mono">Enter</kbd>
                        {t('to submit')}
                      </span>
                    )}
                  </div>
                  <p className="min-w-0 break-words text-[14px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                    {transcript}
                  </p>
                </div>
              )}

              {transcribing && (
                <p className="mt-4 flex items-center gap-2 text-[12.5px] text-[rgb(var(--c-text-secondary))]">
                  <RefreshCw size={13} className="animate-spin" />
                  {t('Transcribing your answer…')}
                </p>
              )}

              {(scoreError || questionError) && (
                <p className="mt-4 flex items-start gap-2 text-[12.5px] text-[rgb(var(--c-danger))]">
                  <AlertCircle size={13} className="mt-0.5 shrink-0" />
                  {scoreError || questionError}
                </p>
              )}

              {listening ? (
                <div className="mt-7 rounded-2xl border border-[rgb(var(--c-primary))]/22 bg-[rgb(var(--c-primary))]/[0.045] p-4 sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span
                        className={`h-2.5 w-2.5 rounded-full ${
                          paused ? 'bg-[rgb(var(--c-warning))]' : 'bg-[rgb(var(--c-danger))] animate-pulse'
                        }`}
                      />
                      <span className="text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
                        {paused ? t('Paused') : t('Recording…')}
                      </span>
                      <span className="figure rounded-md bg-[rgb(var(--c-bg-card))] px-2 py-0.5 text-[13px] font-semibold tabular-nums text-[rgb(var(--c-text-primary))]">
                        {mmss(elapsed)}
                      </span>
                    </div>
                    <span className="text-[12px] text-[rgb(var(--c-text-muted))]">
                      {t('Time left')} <strong className="figure font-semibold text-[rgb(var(--c-text-secondary))]">{mmss(remaining)}</strong>
                    </span>
                  </div>

                  <div className="my-3.5 flex justify-center rounded-xl bg-[rgb(var(--c-bg-card))]/70 py-2">
                    <DrillWaveBars levelRef={levelRef} active={listening && !paused} />
                  </div>

                  <div className="mb-4 h-1.5 w-full overflow-hidden rounded-full bg-[rgb(var(--c-border))]/12">
                    <div
                      className={`h-full rounded-full transition-all duration-1000 ${
                        remaining <= 15 ? 'bg-[rgb(var(--c-danger))]' : 'bg-[rgb(var(--c-primary))]'
                      }`}
                      style={{ width: `${Math.max(0, Math.min(100, (remaining / Math.max(1, remaining + elapsed)) * 100))}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="text-[12.5px] text-[rgb(var(--c-text-secondary))]">
                      {paused
                        ? t('Timer paused. Resume when you are ready to continue.')
                        : t('Speak your answer clearly. Stopping will transcribe it for review.')}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" onClick={togglePause} className="btn btn-ghost h-9 px-3 text-[12.5px]">
                        {paused ? <Play size={13} /> : <Pause size={13} />}
                        {paused ? t('Resume recording') : t('Pause')}
                      </button>
                      <button
                        type="button"
                        onClick={cancelRecording}
                        disabled={scoring}
                        className="btn btn-ghost h-9 px-3 text-[12.5px] text-[rgb(var(--c-danger))]"
                      >
                        <X size={13} />
                        {t('Cancel')}
                      </button>
                      <button
                        type="button"
                        onClick={stopAnswerOnly}
                        disabled={scoring}
                        className="btn btn-primary h-9 px-4 text-[12.5px]"
                      >
                        <Square size={12} />
                        {t('Stop & transcribe')}
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="mt-7 flex flex-wrap items-center justify-between gap-3 border-t border-[rgb(var(--c-border))]/10 pt-5">
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={startListening}
                      disabled={!micSupported || scoring || transcribing || loadingQ || speaking || narratingBusy}
                      title={(speaking || narratingBusy) ? t('请等题目朗读完成后再开始作答') : undefined}
                      className="btn btn-primary h-11 px-5 text-[14px]"
                    >
                      <Mic size={16} />
                      {(speaking || narratingBusy) && !muted ? t('题目朗读中…') : t('Record answer')}
                    </button>
                    <button
                      type="button"
                      onClick={skipQuestion}
                      disabled={loadingQ || transcribing}
                      title={t('Skip to a fresh general / online question (S)')}
                      className="btn btn-ghost h-11 px-4 text-[13px]"
                    >
                      <RefreshCw size={14} className={loadingQ ? 'animate-spin' : ''} />
                      {t('Skip')}
                    </button>
                  </div>
                  <p className="text-[12px] text-[rgb(var(--c-text-muted))]">
                    {(speaking || narratingBusy) && !muted
                      ? t('请等题目朗读完成后再开始作答')
                      : <>{t('Tip: press')} <kbd className="rounded border border-[rgb(var(--c-border))]/20 px-1.5 py-0.5 font-mono text-[11px]">Enter</kbd> {t('to submit after recording')}</>}
                  </p>
                </div>
              )}
            </>
          ) : (
            <div className="flex h-full flex-col items-center justify-center py-10 text-center">
              <p className="text-[13px] text-[rgb(var(--c-text-muted))]">
                {questionError || t('暂无可用题目。')}
              </p>
              <button type="button" onClick={skipQuestion} className="btn btn-ghost mt-4">
                <RefreshCw size={14} />
                {t('重试')}
              </button>
            </div>
          )}
        </section>

        {/* score */}
        <section className="lg:col-span-5">
          {scoring ? (
            /*
              评分是这一页最长的等待（一次 LLM 调用，几秒到二十几秒），原来只有一个
              裸转圈。换成出题时同一个"思考环"（.pulse-ring：外环雷达扩散 + 内层旋转弧），
              再加一句说明 —— 用户此刻唯一的问题是"它在算吗"，一个静止的圈回答不了，
              一个扩散的环可以。骨架屏在这里不合适：结果的形状（分数 / 星级 / 建议）
              事先不知道，画出来会是假的。
            */
            <div className="glass-panel flex h-full min-h-[220px] flex-col items-center justify-center gap-5 p-8 text-center">
              <span className="pulse-ring" aria-hidden="true" />
              <div>
                <p className="display text-[var(--text-display-sm)]">{t('Scoring your answer')}</p>
                <p className="mt-2 text-[12.5px] text-[rgb(var(--c-text-muted))]">
                  {t('Reading for relevance, structure and delivery.')}
                </p>
              </div>
            </div>
          ) : result ? (
            <div className="glass-panel p-[var(--sp-card-lg)]">
              {result.quality_score != null ? (
                <>
                  <div className="mb-4 flex items-center justify-between gap-3">
                    <span className="display-grad figure text-[var(--text-score)] leading-none">
                      {result.quality_score}
                    </span>
                    <span className="rounded-full border border-[rgb(var(--c-primary))]/35 bg-[rgb(var(--c-primary))]/[0.10] px-2.5 py-1 text-[11px] font-semibold text-[rgb(var(--c-primary))]">
                      {t('STAR')}: {t(STAR_LABEL[result.star_rating] || 'None')}
                    </span>
                  </div>

                  {result.relevance && (
                    <p className="mb-4 text-[13.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                      {result.relevance}
                    </p>
                  )}
                </>
              ) : (
                <p className="mb-4 flex items-start gap-2 text-[12.5px] leading-relaxed text-[rgb(var(--c-text-muted))]">
                  <AlertCircle size={13} className="mt-0.5 shrink-0" />
                  {result.reason === 'no_api_key'
                    ? t('Connect an AI provider in Settings to score answers. The metrics below still work.')
                    : t('Scoring is unavailable right now. The metrics below still work.')}
                </p>
              )}

              {/* Deterministic metrics, shown in EVERY case including scoring failure. */}
              {result.metrics && (
                <div className="mb-5 grid grid-cols-2 gap-2">
                  {[
                    { label: t('Words'), value: result.metrics.words },
                    { label: t('Fillers'), value: `${(result.metrics.filler_rate * 100).toFixed(0)}%` },
                    { label: t('WPM'), value: result.metrics.wpm ?? '--' },
                    { label: t('Signposts'), value: result.metrics.structure_words },
                  ].map((m, i) => (
                    <div key={i} className="rounded-[var(--r-sm)] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-border))]/[0.03] px-3 py-2">
                      <p className="eyebrow mb-0.5">{m.label}</p>
                      <p className="figure text-[15px] font-semibold text-[rgb(var(--c-text-primary))]">{m.value}</p>
                    </div>
                  ))}
                </div>
              )}

              {/*
                The five-axis radar, same component and same axis keys as the report page.
                Vision comes back null here - Drill has no camera - so it renders as "—" and
                is listed as unmeasured underneath rather than drawn as a zero. Sits outside
                the `quality_score != null` branch because the other three axes are
                deterministic: they still exist when the model is unreachable.
              */}
              {result.radar && <DimensionRadar dimensions={result.radar} className="mb-5" />}

              {result.strengths?.length > 0 && (
                <div className="mb-4">
                  <p className="mb-2 text-[12.5px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Your strengths')}</p>
                  <ul className="space-y-1.5">
                    {result.strengths.map((s, i) => (
                      <li key={i} className="flex items-start gap-2 text-[12.5px] leading-relaxed text-[rgb(var(--c-success))]">
                        <span aria-hidden>✓</span>
                        {s}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {result.suggestions?.length > 0 && (
                <div className="mb-5">
                  <p className="mb-2 text-[12.5px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Improvements')}</p>
                  <ul className="space-y-1.5">
                    {result.suggestions.map((s, i) => (
                      <li key={i} className="flex items-start gap-2 text-[12.5px] leading-relaxed text-[rgb(var(--c-warning))]">
                        <span aria-hidden>•</span>
                        {s}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <button type="button" onClick={nextQuestion} className="btn btn-primary w-full">
                {t('Next question')}
                <ChevronRight size={15} />
              </button>
            </div>
          ) : (
            <div className="glass-panel flex h-full min-h-[280px] flex-col p-6">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[rgb(var(--c-primary))]/[0.10] text-[rgb(var(--c-primary))]">
                  <Gauge size={20} />
                </span>
                <div>
                  <p className="text-[15px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Answer feedback')}</p>
                  <p className="text-[12px] text-[rgb(var(--c-text-muted))]">{t('Score & rubric')}</p>
                </div>
              </div>
              <p className="mt-4 text-[13px] leading-relaxed text-[rgb(var(--c-text-muted))]">
                {t('Record an answer and the score appears here within a few seconds.')}
              </p>

              <div className="mt-5 space-y-2.5 border-t border-[rgb(var(--c-border))]/10 pt-4">
                <p className="text-[12px] font-semibold text-[rgb(var(--c-text-secondary))]">{t('STAR answer structure')}</p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { k: 'S', title: t('Situation'), desc: t('Context & background') },
                    { k: 'T', title: t('Task'), desc: t('Your goal') },
                    { k: 'A', title: t('Action'), desc: t('What you did') },
                    { k: 'R', title: t('Result'), desc: t('Outcome & numbers') },
                  ].map((item) => (
                    <div key={item.k} className="rounded-xl border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/50 px-3 py-2.5">
                      <p className="text-[12.5px] font-semibold text-[rgb(var(--c-text-primary))]">
                        <span className="mr-1.5 text-[rgb(var(--c-primary))]">{item.k}</span>
                        {item.title}
                      </p>
                      <p className="mt-0.5 text-[11.5px] text-[rgb(var(--c-text-muted))]">{item.desc}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/**
 * One history record, opened from the list.
 *
 * Rendered as a plain inline modal rather than a route: a detail view is a peek, and a route
 * would push another entry onto the back stack for something the user dismisses with Escape.
 */
function DetailModal({ record, onClose, onDelete, t }) {
  // Escape closes, which is the one shortcut a detail overlay is expected to have.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const s = record?.score || {};
  const lines = [
    s.relevance || s.summary,
    ...(s.strengths || []).map((x) => `✓ ${x}`),
    ...(s.suggestions || s.improvements || []).map((x) => `⚠ ${x}`),
  ].filter(Boolean);

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="glass-panel max-h-[85vh] w-full max-w-2xl overflow-y-auto p-[var(--sp-card-lg)]"
      >
        <header className="mb-4 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="figure eyebrow mb-1.5">
              {new Date(record.created_at).toLocaleString()}
              {record.role ? ` · ${record.role}` : ''}
            </p>
            <h3 className="display max-w-[46ch] text-[var(--text-display-sm)]">{record.question}</h3>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="figure display px-2 text-[26px] text-[rgb(var(--c-text-primary))]">
              {s.quality_score ?? '--'}
            </span>
            <button type="button" onClick={onClose} aria-label={t('Close')} className="rounded p-1.5 text-[rgb(var(--c-text-muted))] hover:text-[rgb(var(--c-text-primary))]">
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="mb-4">
          <p className="eyebrow mb-2">{t('Your answer')}</p>
          <p className="min-w-0 break-words rounded-[var(--r-sm)] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-border))]/[0.03] p-3.5 text-[13.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
            {record.transcript}
          </p>
        </div>

        {lines.length > 0 && (
          <div className="mb-5">
            <p className="eyebrow mb-2">
              {t('STAR')}: {t(STAR_LABEL[s.star_rating] || 'None')}
            </p>
            <ul className="space-y-1.5">
              {lines.map((line, i) => (
                <li
                  key={i}
                  className="text-[12.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]"
                >
                  {line}
                </li>
              ))}
            </ul>
          </div>
        )}

        <button type="button" onClick={onDelete} className="btn btn-ghost w-full text-[rgb(var(--c-danger))]">
          <Trash2 size={14} />
          {t('Delete')}
        </button>
      </div>
    </div>
  );
}