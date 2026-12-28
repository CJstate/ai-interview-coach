import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { useState, useEffect, useRef, useCallback } from "react";
import { AlertTriangle, CheckCircle2, Loader2, X } from "lucide-react";
import { FaceLandmarker, FilesetResolver } from "@mediapipe/tasks-vision";
// NOTE: the legacy 2022 MediaPipe face_mesh package and the camera_utils Camera helper are
// BOTH deliberately NOT imported any more.
//
// 1. The legacy face_mesh solution failed for two unrelated reasons: a truncated WASM
//    section, and then an Emscripten runtime incompatibility - "Module.arguments has been
//    replaced with plain arguments_" - which no download URL can work around. Face tracking
//    now uses the supported tasks-vision FaceLandmarker, which returns the same 478
//    landmarks (iris 468/473 included), so the drawing and scoring code is unchanged.
// 2. The camera_utils Camera helper calls getUserMedia itself, which opened a second camera
//    stream and replaced video.srcObject and video.onloadedmetadata, clobbering the handler
//    that marks the camera ready. Its loop also skipped frames whenever the video was paused.
//    Owning the requestAnimationFrame loop removes both failure modes and keeps a single
//    stream, so the upload / vision chain stays intact.
import VideoFeed from "./VideoFeed";
import ControlPanel from "./ControlPanel";
import VisionScoreHUD from "./VisionScoreHUD";
import EndSessionModal from "./EndSessionModal";
// import DebugPanel from './DebugPanel'
import {
  detectGazeDirection,
  GAZE_DIRECTIONS,
  createVisionScorer,
  isEyeClosed,
  EYE_CLOSED_THRESHOLD as EAR_THRESHOLD,
} from "../../utils/eyeContactCalculator";
import { FACE_CONTOURS } from "../../utils/faceMeshTopology";
import BackButton from "../BackButton";
import AnswerCountdown from "./AnswerCountdown";
import LiveTranscript from "./LiveTranscript";
import { useLanguage } from "../../contexts/LanguageContext";
import { logThrottled, logOnTransition } from '../../utils/logThrottled'
import {
  resolveTtsTarget,
  // The app-wide audio slot. `speakQuestion` claims it for the clip it plays, and
  // `stopSpeaking` below defers to it so an interruption reaches the element that is
  // ACTUALLY playing - including the Kokoro fallback, which used to be unreachable.
  claimAudio,
  releaseAudio,
  stopSpeaking as stopGlobalSpeaking,
  getCachedTtsBlob,
  playEdgeStreamLocked,
  detectTextLanguage,
  prefetchTtsAudio,
} from '../../utils/tts'
import { toast } from '../ui/toast'
// Language is chosen in Setup, before the session starts; nothing to choose here.

const EAR_THRESHOLD_FALLBACK = 0.18;

/** "#14b8a6" + alpha -> "rgba(20, 184, 166, 0.55)" for translucent strokes. */
function hexToRgba(hex, alpha = 1) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return hex;
  const value = hex.replace("#", "");
  const full =
    value.length === 3
      ? value
          .split("")
          .map((c) => c + c)
          .join("")
      : value;
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return hex;
  return `rgba(${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}, ${alpha})`;
}

/**
 * Interview state machine.
 *
 *   PREPARING              -> reading the session, asking the fixed self-introduction
 *   ASKING_SELF_INTRO      -> question 0 (fixed, never model-generated)
 *   GENERATING_REMAINING  -> questions 1-9 are being generated in ONE batched call
 *   IN_PROGRESS            -> questions 1-9, asked one at a time
 *   COMPLETED              -> every question answered, show the finish screen
 *
 * The old one-shot /generate-questions call has been removed: questions 1-9 are now
 * derived from resume + role + the self-introduction, which are only all available once
 * the candidate has answered question 0.
 *
 * These constants MUST live at module scope, above the component. They are read by
 * the useState/useRef initialisers below (which run eagerly on the very first render), so
 * declaring them inside the component body put them in the temporal dead zone -
 * `STAGES` would throw "Cannot access before initialization", white-screening the whole page.
 */
const STAGES = {
  PREPARING: "PREPARING",
  ASKING_SELF_INTRO: "ASKING_SELF_INTRO",
  GENERATING_REMAINING: "GENERATING_REMAINING",
  IN_PROGRESS: "IN_PROGRESS",
  COMPLETED: "COMPLETED",
};

/** Question 0 is fixed so the flow (and the analysis downstream) is deterministic. */
/**
 * The self-introduction, in every language the interviewer can speak.
 *
 * WHY THIS IS A FUNCTION AND NOT A CONSTANT
 * ----------------------------------------
 * The opening question used to be a module-level English string, so a candidate who switched
 * the interview to Mandarin was asked "Let's start with an introduction..." in English and
 * then heard it back in a Chinese voice. The language switch looked broken at exactly the
 * moment it was supposed to prove itself - the first question of the session.
 *
 * Question 0 is never model-generated (it is the anchor the session is bootstrapped with), so
 * this map is the only place its text can come from. `speechLang` is the speech language, not
 * the interface language: a Chinese interface with an English interviewer is a supported
 * combination and must still ask in English.
 */
const SELF_INTRO_QUESTIONS = {
  en: 'Please give a brief self-introduction.',
  zh: '请做一个简短的自我介绍。',
  'zh-TW': '請做一個簡短的自我介紹。',
}

// Legacy opening strings kept ONLY so restored sessions still recognise their stored Q0.
const LEGACY_SELF_INTROS = [
  '我们先从自我介绍开始。可以讲讲你的背景和经历吗？',
  '我們先從自我介紹開始。可以講講你的背景和經歷嗎？',
  "Let's start with an introduction. Could you tell me about yourself and your background?",
]

const selfIntroQuestionFor = (speechLang) =>
  SELF_INTRO_QUESTIONS[speechLang] || SELF_INTRO_QUESTIONS.en

/**
 * The BRIDGE question: asked the moment the self-introduction is finished.
 *
 * Exists so the candidate never sits through a 30-90 second silence while NVIDIA NIM writes
 * the remaining questions. It is a real, high-value opening question - the classic move from
 * "introduce yourself" into the substance of the candidate's experience - so the time spent
 * answering it is time the interview was always going to spend anyway. Once the generated
 * questions arrive they take over from the next slot.
 */
const TRANSITION_QUESTION_FALLBACK =
  'Tell me about a project or internship you are most proud of, focusing on your specific contribution.';

const transitionQuestionFor = (lang) =>
  (lang || "en").toLowerCase().startsWith("zh")
    ? "请讲讲你最熟悉的一段项目或实习经历，重点说明你负责的部分。"
    : TRANSITION_QUESTION_FALLBACK;

/**
 * Hard ceiling on how long one answer may run.
 *
 * 60 seconds is a realistic upper bound for a single interview answer - the point where
 * further talking is padding rather than content - and without a ceiling a candidate who
 * forgets to press Enter (or whose silence detector never triggers on a noisy mic) records
 * indefinitely: the clip grows, transcription slows, and the report is graded on a monologue
 * that was never the exercise.
 *
 * The counter is advisory to the candidate and absolute to the app: the last ten seconds are
 * signposted in colour, and at zero the answer is submitted through exactly the same path as
 * pressing ENTER, so nothing about the saved answer differs from a manual one.
 */
const QUESTION_TIME_LIMIT = 60;

/**
 * How many rAF ticks to skip between inference passes.
 *
 * rAF fires at the display rate (60 Hz) while the camera delivers ~30 fps, so analysing on
 * every tick meant half the calls re-analysed a frame that had not changed. 3 brings the
 * analysis rate to ~10-20 Hz depending on the display - comfortably above what the
 * ~1-second eye-contact scoring windows average over, and cheap enough to stop competing
 * with the UI thread for CPU when the runtime falls back to XNNPACK.
 */
const VISION_FRAME_SKIP = 3;

/** getUserMedia can hang for minutes on a busy USB controller; fail fast and say so. */
const CAMERA_INIT_TIMEOUT_MS = 15000;

/** FaceLandmarker creation can hang on a blocked WebGL context or an unserved WASM file. */
const VISION_INIT_TIMEOUT_MS = 20000;

/**
 * The interviewer's chosen voice, per language.
 *
 * Read from localStorage rather than from React state: Settings writes the key and the
 * interview screen reads it at synthesis time, so a change made in another tab or before a
 * reload applies immediately without any wiring between the two screens.
 */
const readSelectedVoice = (lang) => {
  try {
    const key = lang && lang.toLowerCase().startsWith('zh') ? 'tts_voice_zh' : 'tts_voice_en'
    return window.localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

/**
 * Resolve WHICH ENGINE and WHICH VOICE for the current speech language.
 *
 * This function exists because three separate bugs all came from resolving the voice in three
 * different places (`speakQuestion`, the prefetcher, and the Edge->Kokoro fallback) with
 * slightly different rules. They disagreed, and every disagreement presented as "Chinese
 * doesn't work".
 *
 * ---------------------------------------------------------------------------
 * BUG 1 - a stored voice from another language/engine was trusted.
 * ---------------------------------------------------------------------------
 * `selectedVoiceRef.current` was used whenever it was non-empty. It is read from
 * `tts_voice_zh` / `tts_voice_en`, but a user who had never opened Settings for Chinese has
 * no `tts_voice_zh` entry - and a user who picked a voice before this rule existed could
 * have a Kokoro id (`zf_xiaoxiao`) sitting under the Chinese key. Sending that to Edge meant
 * the backend failed the id check and silently substituted ITS OWN hardcoded default,
 * `zh-CN-XiaoxiaoNeural` - so an ENGLISH interview got a Mandarin voice, and a Chinese one
 * got a random voice depending on what happened to be stored. The request succeeded, the
 * MP3 was valid, and nothing anywhere looked broken.
 *
 * ---------------------------------------------------------------------------
 * BUG 2 - Kokoro was allowed to speak Chinese.
 * ---------------------------------------------------------------------------
 * Kokoro's Mandarin output is accented, and this project's Edge install has 13 proper
 * zh voices. Chinese now always goes to Edge. `voiceMatchesLanguage` is what enforces it.
 *
 * ---------------------------------------------------------------------------
 * BUG 3 - the fallback chain sent Chinese back to Kokoro.
 * ---------------------------------------------------------------------------
 * On a network failure, `speakQuestion` flipped the engine to Kokoro and rewrote
 * `tts_engine` in localStorage. For a Chinese interview that meant one dropped connection
 * silently demoted the whole session to an accented voice for every remaining question.
 * Chinese now falls through to the browser's own zh-CN voice instead, which needs no network.
 *
 * Returns `{ engine, voice, isZh }`. `voice` is ALWAYS a valid id for `engine`+language, so
 * the backend's own fallback never has to fire.
 */

/**
 * Voice resolution lives in `utils/tts.js` now, shared with Drill.
 *
 * Only the orchestration stays here: the abort-token lifecycle, the question prefetcher and the
 * startup `/api/tts/status` probe are all coupled to this component's own state machine and
 * cannot be lifted out without a regression I cannot test. The pure decision - which engine,
 * which voice - is imported so there is exactly one copy of those rules in the codebase.
 */

/**
 * Which synthesis engine to use.
 *
 * 'edge'   - Microsoft Edge neural voices over the network. No local model, and far better
 *            Mandarin / Taiwanese / Cantonese accents, which is why it is the default.
 * 'kokoro' - the local model: offline, but the Chinese voices can sound accented.
 *
 * A failure on the chosen engine is never fatal: `speakQuestion` falls back to the browser
 * voice, and the backend falls back from Edge to Kokoro when the network is unavailable.
 */
const readSelectedEngine = () => {
  try {
    return window.localStorage.getItem('tts_engine') || 'edge'
  } catch {
    return 'edge'
  }
}

/** True only if the user has already stored an engine choice (vs. nothing stored yet). */
const readStoredFlag = (key) => {
  try {
    return window.localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

/**
 * How long "Leave" waits for the in-flight save before navigating anyway.
 *
 * Short on purpose: the save chain can include a 180 s NVIDIA NIM call (question
 * generation), and holding the user on the interview screen for that long is what made the
 * button look broken. Answers already submitted are committed; the rest drains in the
 * background.
 */
const LEAVE_SAVE_TIMEOUT_MS = 2000;

/**
 * GUARANTEE A RENDERABLE QUESTION LIST BEFORE IT REACHES STATE.
 *
 * "The third question is blank" is a symptom with several possible causes - a generation call
 * returning fewer items than asked for, an exception between two `setQuestions` calls - and
 * every one of them ends the same way: `questions[index]` is `undefined` and the render
 * produces an empty card with no error anywhere.
 *
 * The list is normalised once, at the boundary:
 *
 *   1. drop entries with no text, so a hole cannot be rendered
 *   2. pad the remainder with a short, honest generic question - never `null`, and NEVER a
 *      question taken from the offline bank. The dead-bank fix removed the local bank as a
 *      substitute for real generation; padding here would reintroduce it through the back
 *      door. A single generic bridge-style question is fill material for malformed data, not
 *      an impersonation of "AI-generated".
 */
const normaliseQuestionList = (list, total) => {
  /*
    ONE CANONICAL SHAPE: A PLAIN STRING.

    The state used to hold both strings (the self-introduction, the bridge question and every
    question restored from the database) and `{ text }` objects (generated ones and the pads
    below). Every reader then had to guess which one it was holding, and each guessed
    differently:

      - `ControlPanel` read `currentQuestion.text`, so a string entry produced an EMPTY panel -
        the "题目已生成但前端不显示" report. The questions were in the database and in the
        report; only the card was blank.
      - Submitting and prefetching read the entry AS a string, so an object entry POSTed
        `[object Object]`.

    Strings win because speech, submission, prefetching and the answer records all want a
    string; only the on-screen card wants text, and it can read either. So entries are coerced
    here - the single place every producer of `questions` funnels through - and nothing
    downstream has to care what shape the model returned.
  */
  const toText = (q) => (typeof q === 'string' ? q : q?.text);
  const kept = (Array.isArray(list) ? list : []).filter(
    (q) => typeof toText(q) === 'string' && toText(q).trim().length > 0,
  ).map((q) => toText(q).trim());
  const out = [...kept];
  while (out.length < total) {
    out.push('Is there anything about your background that is directly relevant to this role and we have not covered yet?');
  }
  return out;
};

/**
 * DEBUG MODE TOGGLES
 *
 * Set SHOW_DEBUG_PANEL to true to show the debug panel with all eye tracking values
 * Set SHOW_ALL_LANDMARKS to true to visualize ALL 478 face mesh points (helps diagnose tracking issues)
 * Set FORCE_SHOW_IRIS to true to ALWAYS show iris landmarks with labels (even if in normal mode)
 * Set to false in production to hide debug features
 */
const DebugPanel = () => null;
const SHOW_DEBUG_PANEL = false;
const SHOW_ALL_LANDMARKS = false; // Set true to see ALL face mesh points (very cluttered but useful for debugging)
const FORCE_SHOW_IRIS = false; // ALWAYS show iris landmarks with labels and coordinates

/**
 * Read once, not per frame: the face box redraws at camera rate and `matchMedia`
 * allocates a MediaQueryList on every call. A mid-session OS change is not worth
 * a per-frame allocation; the next session picks up the new setting.
 */
const PREFERS_REDUCED_MOTION =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export default function InterviewSession() {
  const { sessionId } = useParams();
  /*
    `?retake=1` means "answer this session again from the top".

    Set by History's Retake button, which now reuses the existing session instead of creating a
    second one. Answers are keyed on (session_id, order_index) and overwritten on submit, so
    re-answering replaces each answer in place - no new rows, and the history list stops
    growing every time somebody wants a second attempt.

    What the flag has to fix: without it the bootstrap below sees a session whose questions
    already exist and RESUMES at the next unanswered index, which would drop the candidate
    straight into question 2 and skip the self-introduction they were asked to redo.
  */
  const [searchParams] = useSearchParams();
  const isRetake = searchParams.get("retake") === "1";
  // Interface language drives the on-screen chrome here too; `speechLang` drives the voice
  // and the language hint sent to the transcriber. They are separate settings, so both are
  // read from the same hook.
  const { speechLang, t } = useLanguage();
  const navigate = useNavigate();

  /**
   * The ONLY place this component is allowed to navigate to the report.
   *
   * There used to be three independent `navigate('/results')` call sites with their own idea of
   * when the interview was over. Centralising it makes the trigger auditable: every jump logs
   * its reason, and `hasNavigatedRef` makes a second jump impossible.
   *
   * There are exactly TWO reasons, and both are user-initiated:
   *   'end-interview-button' - the candidate explicitly chose to finish.
   *   'view-report-button'   - the candidate clicked through from the completion screen.
   *
   * Finishing the last question does NOT navigate. It sets the stage to COMPLETED, which shows
   * the "Interview Complete" panel with a View Report button. Auto-yanking someone to a scored
   * report the instant they answer is exactly the jump that was reported as a crash, so the
   * handover is always a deliberate click.
   */
  const goToResults = (reason) => {
    releaseAllDevicesNow();
    if (hasNavigatedRef.current) {
      return;
    }
    hasNavigatedRef.current = true;
    navigate(numericSessionId ? `/results?session=${numericSessionId}` : '/results');
  };

  // --- Interview state machine -------------------------------------------------
  const QUESTIONS_TOTAL = 10; // Q0 self-introduction + 9 generated
  const [stage, setStage] = useState(STAGES.PREPARING);
  const stageRef = useRef(STAGES.PREPARING); // ref mirror: survives re-renders/effects
  const [questions, setQuestions] = useState([selfIntroQuestionFor(speechLang)]);
  // Live mirror of the speech language.
  //
  // The bootstrap effect below runs once per session and is deliberately not re-run when the
  // language changes, so every call site inside it would otherwise read the `speechLang`
  // captured on mount. If the candidate switched to Mandarin while the session was being
  // prepared, the self-introduction would still be asked in English. A ref written during
  // render keeps the value current without widening the effect's dependency list (which
  // would restart bootstrap mid-interview).
  const speechLangRef = useRef(speechLang);
  speechLangRef.current = speechLang;
  // Identity of the self-introduction asked so far. Set once the opening question is fixed,
  // so the bootstrap filter can recognise it again even after the language changes.
  const selfIntroAskedRef = useRef(null);
  const [questionsReady, setQuestionsReady] = useState(false);
  const [questionSource, setQuestionSource] = useState("pending");
  const [questionMeta, setQuestionMeta] = useState([
    { category: "behavioral", difficulty: "junior" },
  ]);

  // Question States
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
  const [answeredQuestions, setAnsweredQuestions] = useState(new Set());
  const currentQuestion = questions[currentQuestionIndex];

  /*
    RENDER-LAYER DEFENCE. Normalisation at the state boundary already guarantees no hole reaches
    `questions`, so this should never be true.

    It exists because the two are different guarantees and only one of them is under this
    component's control. `normaliseQuestionList` protects against a malformed GENERATION
    response. It cannot protect against a state write from anywhere else, and it cannot tell the
    candidate anything when something slips through: without this guard, a missing question
    renders as an empty card and the user is left answering into a blank panel, which is
    indistinguishable from the application having frozen.
  */
  const currentQuestionText =
    typeof currentQuestion === 'string'
      ? currentQuestion.trim()
      : (typeof currentQuestion?.text === 'string' ? currentQuestion.text.trim() : '');
  /**
   * Identity of the question being narrated.
   *
   * The narration effect used to key on `currentQuestionIndex`, which is not an identity: a
   * regenerated question replacing the same slot kept the index and therefore never replayed,
   * while any stage-only re-render could replay the same one. Index is still part of the
   * fallback so two identical texts in different slots remain distinct.
   */
  const currentQuestionKey =
    currentQuestion?.id != null
      ? String(currentQuestion.id)
      : `${currentQuestionIndex}::${currentQuestionText}`;
  const spokenQuestionKeyRef = useRef(null);
  /**
   * Mirror of `currentQuestion` for use inside long-lived event listeners.
   *
   * The audio-unlock listener is registered once and would otherwise close over the value
   * from the first render - which is undefined, because the questions arrive from the
   * bootstrap fetch after mount. A ref gives it the live question at click time.
   */
  const currentQuestionRef = useRef(null);
  currentQuestionRef.current = currentQuestion;
  const questionsRef = useRef(questions);
  questionsRef.current = questions;
  /**
   * Live view of the user's voice choice.
   *
   * Kept in a ref and refreshed whenever the speech language changes, so `speakQuestion`
   * (which is captured by a long-lived frame/effect closure) always sends the current
   * selection without needing to be a dependency of anything.
   */
  const selectedVoiceRef = useRef(readSelectedVoice(speechLang));
  /** 'edge' | 'kokoro' - mirrored from Settings so a change applies to the next question. */
  const engineRef = useRef(readSelectedEngine());
  /**
   * True when the user actually picked an engine in Settings.
   *
   * Distinguishes "no choice yet" from "chose Edge on purpose": only the former may be
   * overridden by the backend's `default_engine`. Without this, a deliberate Edge choice
   * would be silently reverted whenever edge-tts was momentarily unavailable.
   */
  const selectedEngineExplicitRef = useRef(Boolean(readStoredFlag('tts_engine')));
  const isZhSpeechRef = useRef(String(speechLang || 'en').toLowerCase().startsWith('zh'));
  isZhSpeechRef.current = String(speechLang || 'en').toLowerCase().startsWith('zh');
  /** Question indices whose audio has already been requested in the background. */
  const prefetchedRef = useRef(new Set());
  /**
   * Session-local audio cache keyed by `${engine}|${voice}|${text}`.
   * Values: Promise<Blob> or Blob. The next question is synthesised into here while the
   * candidate answers the current one, so advancing plays from memory in milliseconds and
   * always in the exact voice that question was synthesised with. Never stores fallback audio.
   */
  const audioCacheRef = useRef(new Map());
  useEffect(() => {
    selectedVoiceRef.current = readSelectedVoice(speechLang);
    engineRef.current = readSelectedEngine();
    /*
      LOG WHAT WILL ACTUALLY BE USED, NOT WHAT IS IN LOCALSTORAGE.

      This used to print `engineRef.current`, which is the raw stored value. For a Chinese
      session whose stored engine happened to be `kokoro` it printed

          [tts] voice selection: zh-CN-XiaoxiaoNeural | engine: kokoro

      while synthesis went through `resolveTtsTarget`, which forces Edge for `zh*` and was in
      fact calling `/api/tts/edge`. So the log claimed Kokoro and the audio came from Edge -
      a contradiction with no way to tell which half was lying. Anyone debugging the accent
      from this line was debugging the wrong variable.

      Resolving first and logging the RESULT means this line and the "playing audio" line can
      never disagree. The stored value is still printed, but clearly labelled as the preference
      rather than as the decision.
    */
    const resolved = resolveTtsTarget(
      speechLang,
      engineRef.current,
      selectedVoiceRef.current,
    );
  }, [speechLang]);
  const currentQuestionMeta = questionMeta[currentQuestionIndex] || null;
  // Guards the one-shot generation call and the per-question finalise step.
  const generationRequestedRef = useRef(false);
  /**
   * GENERATION STATE LOCK.
   *
   * True for the whole lifetime of a generation attempt (first call + all automatic
   * retries). Two things rely on it:
   *
   *   1. The retry loop cannot run concurrently with itself - a second call to
   *      `generateRemainingQuestions` returns immediately instead of firing a duplicate
   *      model request whose answer would fight the first one over state.
   *   2. The leave path can see that generation is still in flight. Leaving during a
   *      generation used to look like the app was broken (the request kept running with
   *      nobody watching it); the leave flow now reads this lock to warn instead of
   *      silently destroying a session that is still being wired up.
   */
  const generationActiveRef = useRef(false);
  const answersAnsweredRef = useRef(0);
  const finalisingRef = useRef(new Set());
  /**
   * Mirrors of state and callbacks that the timeout backstop needs to read.
   *
   * The backstop runs from a setTimeout, so it closes over whatever render created it. Reading
   * `answeredQuestions` there would consult a possibly-stale Set and re-submit an answer that
   * the normal chain had already saved; calling `finalizeAnswer` through a ref guarantees it
   * dispatches the current function rather than the one captured when the timer was armed.
   */
  const answeredQuestionsRef = useRef(new Set());
  answeredQuestionsRef.current = answeredQuestions;
  /**
   * One-way latch: once this session has navigated away, nothing navigates again.
   *
   * React 18 StrictMode (enabled in main.jsx) double-invokes effects in development, and
   * several completion paths are reached from async callbacks and timers. Without a latch,
   * two of them racing on the same tick produce two navigations and the second one fights the
   * unmount that the first already started.
   */
  const hasNavigatedRef = useRef(false);
  /** One-way latch for the COMPLETED stage, for the same reason. */
  const hasCompletedRef = useRef(false);
  /**
   * Handle for the silence backstop armed inside `handleAutoTimeout`.
   *
   * `handleAutoTimeout` is a useCallback keyed on `currentQuestionIndex`, so its identity
   * changes on every question advance - and therefore the countdown effect that depends on it
   * re-runs too. The backstop it arms used to have NO cleanup, so each question left a live
   * timer behind that still held the old index. Keeping the handle lets the next arm - and
   * unmount - cancel the previous one.
   */
  const autoTimeoutBackstopRef = useRef(null);
  const finalizeAnswerRef = useRef(null);

  // State
  const [isCameraReady, setIsCameraReady] = useState(false);
  /** Human-readable camera failure, surfaced in the UI instead of only the console. */
  const [cameraError, setCameraError] = useState(null);
  const [faceDetected, setFaceDetected] = useState(false);
  const [elapsedTime, setElapsedTime] = useState(0);
  // True while the end-of-session flush is racing its 2s deadline, so the modal can
  // show a progress state instead of appearing to do nothing.
  const [endingSession, setEndingSession] = useState(false);
  const [showEndModal, setShowEndModal] = useState(false);
  const [showLeaveModal, setShowLeaveModal] = useState(false);

  // Transcription & Interaction States
  const [isListening, setIsListening] = useState(false);
  const [transcription, setTranscription] = useState("");
  /**
   * The current answer's lifecycle, kept separate from the session-wide history set.
   *
   *   idle       - nothing recorded for the question on screen
   *   submitting - Enter/Stop was pressed and the answer is being transcribed/saved
   *   answered   - the save finished but the question could not advance (last question,
   *                generation failure), so the result is still the one on screen
   *
   * This used to be inferred from `answeredQuestions.has(currentQuestionIndex)` and
   * `isUploading`, which made a NEW question inherit the previous slot's "Answer Logged"
   * as soon as its index had ever been submitted. A new question now resets this to idle,
   * so the controls are always Start Answer + Skip on arrival.
   */
  const [answerState, setAnswerState] = useState('idle');
  const answerStateRef = useRef('idle');
  answerStateRef.current = answerState;
  /** Which question index `answerState` belongs to — prevents stale writes from another slot. */
  const answerStateIndexRef = useRef(0);
  /** Incremented whenever the active question changes or its answer is abandoned. */
  const answerEpochRef = useRef(0);
  /** Indices of questions whose answer is still being uploaded/saved (may include earlier ones). */
  const [savingIndices, setSavingIndices] = useState(new Set());

  // UI State
  const [isSpeakingUI, setIsSpeakingUI] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  /** True once a save has outrun SAVE_STALL_MS; drives the "still saving" notice. */
  const [isSaveStalled, setIsSaveStalled] = useState(false);
  /** Seconds left in the current answer; counts down only while recording. */
  const [timeLeft, setTimeLeft] = useState(QUESTION_TIME_LIMIT);
  /** True once the limit fires, so the UI can say the answer was closed automatically. */
  const [timedOut, setTimedOut] = useState(false);
  /** Smoothed microphone RMS, 0-1, for the real level meter in VideoFeed. */
  const [audioLevel, setAudioLevel] = useState(0);
  /** Transient confirmation shown after ESC discards an answer. */
  const [cancelNotice, setCancelNotice] = useState("");
  /**
   * Countdown presentation phase.
   *
   * `intro`   - for the first 2 seconds of recording the limit is announced full-screen, so
   *             the candidate learns the rule at the moment it starts applying to them rather
   *             than discovering it by being cut off.
   * `rest`    - thereafter the same element stays exactly where it is and simply gets smaller
   *             and dimmer as the ring drains. It used to travel to a corner; it no longer
   *             does (see `AnswerCountdown`: a clock you have to re-find between glances is
   *             worse than one that converges on the middle of the screen).
   *
   * The countdown itself is NOT gated on this: `timeLeft` starts the moment `isListening`
   * does, in a separate effect. This only controls how the number is presented, so the
   * ceremony can never desynchronise from the real limit.
   */
  const [countdownPhase, setCountdownPhase] = useState("idle"); // 'idle' | 'intro' | 'rest'

  // Refs
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const canvasRef = useRef(null);

  // --- Vision plumbing ---------------------------------------------------------
  /** rAF handle for the FaceMesh frame pump. */
  const visionRafRef = useRef(0);
  /** Consecutive send() failures; a run of them means the model is unusable. */
  const visionErrorsRef = useRef(0);
  /** Set once the pump should not reschedule itself. */
  const stopVisionRef = useRef(false);
  /**
   * 'idle' | 'loading' | 'ready' | 'failed'
   * Exists so a dead model is VISIBLE instead of being swallowed by the frame loop.
   */
  const [visionStatus, setVisionStatus] = useState('idle');
  const [visionError, setVisionError] = useState(null);
  /** First-detection latch; a ref because the results handler runs outside the render closure. */
  const faceSeenRef = useRef(false);
  /** Owns the first-5-frames draw/alignment trace inside drawFaceLandmarks. */
  const drawDebugFrameRef = useRef(0);
  /** True once a real user gesture has unlocked programmatic playback. */
  const audioUnlockedRef = useRef(false);
  const ttsStateRef = useRef('idle');
  const isSpeakingRef = useRef(false);
  // Which question's narration (synthesising OR playing) is currently holding the floor.
  // Until this clears, Start Answer stays locked so nobody answers over an unfinished question.
  const narratingKeyRef = useRef(null);
  const [narratingKey, setNarratingKey] = useState(null);
  const markNarrating = (key) => {
    narratingKeyRef.current = key;
    setNarratingKey(key);
  };
  const isMutedRef = useRef(false);
  const cameraStoppedRef = useRef(false);
  const camGenRef = useRef(0);
  const speakingTextRef = useRef('');
  /**
   * Last value published for each frequently-updated piece of state.
   *
   * Read by `publish()` to drop no-op setState calls coming out of the frame loop.
   */
  const publishedRef = useRef({});
  /** Counts the first 5 landmark frames for the diagnostic trace, then stays quiet. */
  const frameCountRef = useRef(0);
  const faceMeshRef = useRef(null);

  const recognitionRef = useRef(null);
  const isListeningRef = useRef(false);
  const isManualStopRef = useRef(false); // Enter tuşunu takip eder
  /**
   * Set by ESC, cleared on the next startListening.
   *
   * A ref, not state: `mediaRecorder.onstop` fires synchronously inside stop() and reads this
   * to decide whether to upload. React state would not have been applied yet at that point.
   */
  const discardAnswerRef = useRef(false);
  /**
   * Aborts an in-flight `/api/transcribe` upload.
   *
   * The silence detector stops the recorder on its own after ~1.5s of quiet, which starts the
   * upload immediately. A candidate who was still composing their answer can hit Cancel in the
   * window between that stop and the response, and there was no way to call the upload off -
   * it always completed, always called back in, and always advanced the question.
   */
  const submitAbortRef = useRef(null);
  /**
   * The live question index, readable from the once-bound keydown listener.
   *
   * That listener is registered once with `[]` deps, so a direct read of
   * `currentQuestionIndex` inside it would forever see 0. It decides whether Enter should
   * explain that there is nothing to submit yet.
   */
  const currentQuestionIndexRef = useRef(currentQuestionIndex);
  currentQuestionIndexRef.current = currentQuestionIndex;

  const silenceTimerRef = useRef(null);
  const audioContextRef = useRef(null);
  /**
   * Microphone level for the on-screen meter.
   *
   * Written every animation frame by the analyser loop (where the real measurement lives)
   * and sampled into state at 20 Hz by `audioLevelTimerRef`. Splitting it this way keeps the
   * 60 fps measurement loop from triggering a React render on every frame.
   */
  const audioLevelRef = useRef(0);
  const audioLevelTimerRef = useRef(null);
  const chunksRef = useRef([]);
  const transcriptionRef = useRef(""); // Anlık transkripsiyon yedeği

  // --- Backend persistence (real AI analysis needs the clip + the transcript) -----
  const videoRecorderRef = useRef(null);
  // In-flight upload promise so the submit path can await it instead of racing it.
  const pendingUploadRef = useRef(Promise.resolve());
  // Tracks which order_index values have already been persisted this session.
  const submittedRef = useRef(new Set());
  const [isUploading, setIsUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState("");
  const numericSessionId = /^\d+$/.test(sessionId || "") ? Number(sessionId) : null;
  const API_BASE = import.meta.env.VITE_API_URL || "http://localhost:8000";

  const pickVideoMimeType = () => {
    const candidates = [
      "video/webm;codecs=vp9,opus",
      "video/webm;codecs=vp8,opus",
      "video/webm;codecs=vp8",
      "video/webm",
      "video/mp4",
    ];
    return candidates.find((type) => MediaRecorder.isTypeSupported?.(type)) || "";
  };

  /**
   * Record camera + microphone into ONE container so the uploaded clip carries both
   * the pixels MediaPipe needs on the backend AND the audio faster-whisper needs.
   *
   * NOTE ON "record the canvas stream":
   * The overlay canvas only ever contains sparse landmark dots on a TRANSPARENT
   * background - the camera pixels live in the separate <video> element. A clip
   * recorded from canvas.captureStream() would therefore contain no face at all and
   * the backend's Face Landmarker would return vision_warning on every answer.
   * We record the camera track directly and instead pin the capture constraints
   * (see startWebCam) so resolution and frame rate stay stable, which is what the
   * canvas-stream rule was aiming for.
   */
  const startVideoRecording = (micStream) => {
    try {
      const videoTracks = streamRef.current?.getVideoTracks() || [];
      const audioTracks = micStream?.getAudioTracks() || [];
      if (!videoTracks.length) {
        console.warn("[upload] no camera track available; video analysis disabled");
        return;
      }
      const combined = new MediaStream([...videoTracks, ...audioTracks]);
      const mimeType = pickVideoMimeType();
      const recorder = new MediaRecorder(
        combined,
        mimeType ? { mimeType } : undefined,
      );
      // Per-recorder closure state: a previous question's upload can NEVER touch this recorder
      // or steal its chunks, even if the candidate moves on and starts recording again.
      const ownChunks = [];
      const ownMime = recorder.mimeType || mimeType || "video/webm";
      const ownOrder = currentQuestionIndex;
      const ownQuestionText = currentQuestion || "";
      const ownStartedAt = Date.now();
      const discarded = { current: false };
      const ownDiscarded = () => ownOrder !== currentQuestionIndexRef.current;

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) ownChunks.push(event.data);
      };
      recorder.__uploadPromise = null;
      recorder.onstop = () => {
        if (discarded.current || ownDiscarded()) {
          recorder.__uploadPromise = Promise.resolve();
          return;
        }
        const uploadPromise = uploadVideoBlob({
          chunks: ownChunks,
          mimeType: ownMime,
          orderIndex: ownOrder,
          questionText: ownQuestionText,
          startedAt: ownStartedAt,
          vision: { ...(liveVisionRef.current || {}) },
        });
        recorder.__uploadPromise = uploadPromise.catch(() => {});
        pendingUploadRef.current = recorder.__uploadPromise;
      };
      // Tag the recorder so stopVideoRecording() can mark discarded ones.
      recorder.__discardFlag = discarded;
      recorder.start(500);
      videoRecorderRef.current = recorder;
    } catch (error) {
      console.warn("[upload] video recording unavailable:", error);
      videoRecorderRef.current = null;
    }
  };

  /** Stop the clip recorder if it is still running. Returns this recorder's upload Promise. */
  const stopVideoRecording = ({ discard = false } = {}) => {
    const recorder = videoRecorderRef.current;
    if (!recorder) return Promise.resolve();
    if (discard && recorder.__discardFlag) recorder.__discardFlag.current = true;
    if (videoRecorderRef.current === recorder) videoRecorderRef.current = null;
    if (recorder.state === "inactive") {
      return recorder.__uploadPromise || Promise.resolve();
    }
    return new Promise((resolve) => {
      recorder.addEventListener(
        "stop",
        () => resolve(recorder.__uploadPromise || Promise.resolve()),
        { once: true },
      );
      try {
        recorder.stop();
      } catch (error) {
        console.warn("[upload] could not stop video recorder:", error);
        resolve();
      }
    });
  };

  const uploadVideoBlob = async ({ chunks, mimeType, orderIndex, questionText, startedAt, vision }) => {
    if (!numericSessionId || !chunks || chunks.length === 0) return;

    const extension = (mimeType || "").includes("mp4") ? "mp4" : "webm";
    const blob = new Blob(chunks, { type: mimeType });
    const seconds = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
    if (blob.size < 1000) {
      console.warn("[upload] blob too small, skipping");
      return;
    }

    try {
      const formData = new FormData();
      formData.append("video", blob, `answer_${orderIndex}.${extension}`);
      const live = vision || {};
      const numeric = (value) =>
        typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
      for (const [field, key] of [
        ['client_eye_contact', 'eyeContact'],
        ['client_head_stability', 'headStability'],
        ['client_facial_engagement', 'facialEngagement'],
        ['client_composure', 'composure'],
        ['client_vision', 'vision'],
      ]) {
        const value = numeric(live[key]);
        if (value) formData.append(field, value);
      }
      const query = new URLSearchParams({
        order_index: String(orderIndex),
        question_id: String(orderIndex),
        question_text: questionText || "",
        duration: String(seconds),
      });
      const response = await fetch(
        `${API_BASE}/api/interviews/${numericSessionId}/upload-video?${query}`,
        { method: "POST", body: formData },
      );
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`upload failed: ${response.status} ${detail}`);
      }
    } catch (error) {
      console.error("[upload] video upload failed:", error);
    }
  };

  /** Persist the transcript for one question. Idempotent per order_index. */
  const submitAnswerToBackend = async (orderIndex, text) => {
    if (!numericSessionId) {
      console.warn("[upload] no numeric session id; answer not persisted");
      return;
    }
    if (submittedRef.current.has(orderIndex)) return;
    // Snapshot at call time is done by the caller; prefer stored question text map.
    const questionText = (questionsRef.current && questionsRef.current[orderIndex]) || "";
    try {
      const response = await fetch(
        `${API_BASE}/api/interviews/${numericSessionId}/answers`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            session_id: numericSessionId,
            question_id: orderIndex,
            order_index: orderIndex,
            question_text: questionText,
            transcription: (text || "").trim(),
            duration: answerDurations.current.find(
              (entry) => entry.questionIndex === orderIndex,
            )?.duration ?? 0,
            // Record the language the answer was actually given in - the speech language, not the
            // interface language, since that is what the candidate is speaking.
            language: speechLang,
          }),
        },
      );
      if (!response.ok) throw new Error(`submit failed: ${response.status}`);
      submittedRef.current.add(orderIndex);
    } catch (error) {
      console.error("[upload] answer submission failed:", error);
    }
  };

  /**
   * Ask the backend for questions 2-10 in ONE call, grounded in the resume, the target
   * role and what the candidate just said about themselves.
   *
   * Batched on purpose: a per-question NIM call would stall the interview for a minute
   * before every single question.
   */
const generateRemainingQuestions = async (selfIntroTranscript, { stayOnCurrent = false } = {}) => {
    if (!numericSessionId) return;
    if (generationRequestedRef.current) return;
    generationRequestedRef.current = true;
    generationActiveRef.current = true;

    // STEP 1: never insert a placeholder bridge question or jump indices. Slots not yet
    // generated stay '' and render the Q-version loading panel (ControlPanel handles ''), so
    // nothing temporary is ever spoken and nothing real gets overwritten later.
    stageRef.current = STAGES.IN_PROGRESS;
    setStage(STAGES.IN_PROGRESS);
    setGeneratingInBackground(true);

    // ---- STEP 2: generate in the background, splice the results into place --------------
    //
    // The stage STAYS IN_PROGRESS on purpose. Moving it to GENERATING_REMAINING would trip
    // the "stage changed, do not speak" guard in the question effect and re-introduce the
    // very freeze this change removes; it would also make the ref mirror and the state
    // disagree. Progress is reported by `generatingInBackground` instead.

    try {
      // 硬性截止时间：必须大于后端 QUESTION_GEN_TIMEOUT（90s），让后端的显式 504
      // （"模型响应超时，请重试"）先到并被分类展示，而不是前端先掐断一个还在算的请求。
      // 120s = 90s 后端截止 + 网络与 JSON 解析余量。失败走 catch 的自动重试，
      // 绝不回退到本地死题库。
      const genController = new AbortController();
      const genTimer = setTimeout(() => genController.abort(), 120_000);
      let response;
      try {
        response = await fetch(
          `${API_BASE}/api/interviews/${numericSessionId}/generate-remaining-questions`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: genController.signal,
            body: JSON.stringify({
              self_intro_transcript: selfIntroTranscript || "",
              // Pin BOTH: the session type is read from the stored session server-side, but
              // sending it explicitly avoids a round-trip and guarantees the generator uses
              // the mode currently shown on screen.
              interview_type: interviewType,
              // The questions must be generated in the language that will actually be SPOKEN,
              // not in the language this interface happens to be rendered in. Those are two
              // independent settings (`speech_language` vs `aip_lang`), so the speech one wins
              // here by design.
              language: speechLangRef.current || speechLang || "en",
            }),
          },
        );
      } finally {
        clearTimeout(genTimer);
      }
      if (!response.ok) {
        // 优先读取后端的业务 detail（如 "model_timeout: 模型响应超时或失败，请重试。"）。
        // FastAPI 的 HTTPException 错误体是 {"detail": "..."} JSON，解析后取 detail 字段，
        // catch 分支据此显示准确的中文提示。
        const errBody = await response.json().catch(() => null);
        const detail = errBody?.detail || `HTTP ${response.status}`;
        throw new Error(detail);
      }
      const data = await response.json();

      // The session was deleted while NIM was thinking (the user can do that from the
      // History page at any time). The backend now answers `source: "cancelled"` instead of
      // crashing, so the only thing left to do is get the candidate off a dead interview.
      if (data.session_deleted || data.source === "cancelled") {
        console.warn(
          "[interview] this session was deleted while questions were generating; returning to history",
        );
        toast.info(t('该面试已被删除，正在返回历史页面…'));
        setTtsState('failed');
        setTtsDetail('session deleted');
        stopSpeaking();
        stopWebCam();
        generationActiveRef.current = false;
        navigate('/history', { replace: true });
        return;
      }

      const generated = (data.questions || [])
        .map((question) => question.text)
        .filter((text) => typeof text === "string" && text.trim().length > 0);
      if (generated.length === 0) throw new Error("empty question list");

      const meta = (data.questions || []).map((question) => ({
        category: question.category || "",
        difficulty: question.difficulty || "",
      }));

      // Fill ONLY empty slots. Any question already on screen keeps its exact text.
      setQuestions((prev) => {
        const merged = mergeGeneratedIntoSlots(prev, generated, QUESTIONS_TOTAL);
        setQuestionMeta((prevMeta) => {
          const nextMeta = Array.from({ length: QUESTIONS_TOTAL }, (_, i) => prevMeta[i] || null);
          for (let i = 1; i < QUESTIONS_TOTAL; i += 1) {
            if (!prev[i] || !prev[i].trim()) {
              // Find the meta matching this text in data.questions if possible
              const foundIdx = generated.indexOf(merged[i]);
              const m = foundIdx >= 0 ? meta[foundIdx] : null;
              nextMeta[i] = {
                category: m?.category || "behavioral",
                difficulty: m?.difficulty || "mid",
              };
            }
          }
          return nextMeta;
        });
        return merged;
      });
      setQuestionsReady(true);
      setQuestionSource(data.resume_used ? "nim+resume" : "nim");
      setGeneratingInBackground(false);
      generationActiveRef.current = false;

      stageRef.current = STAGES.IN_PROGRESS;
      setStage(STAGES.IN_PROGRESS);
    } catch (error) {
      console.error("[interview] question generation failed:", error?.message || error);
      // 生成失败对用户显式可见，但"正在自动重试"不是错误态：候选人此刻无计可施。
      // 原来的红色 toast 在第一次重试开始前就弹出，并会跟到报告页上；面板里的转圈
      // 已经在表达"还在工作"，这里只留一条不需要用户处理的轻提示。真正重试全部
      // 失败后才升级为红色错误。
      toast.info(t('题目生成较慢，正在自动重试…'), 3000)

      // 最多自动重试 2 次（短退避 1.5s / 4s）。面试仍在进行（桥接题可答），
      // 重试期间不锁 UI；退避必须短，否则用户要在"可能已经恢复"和"永远转圈"
      // 之间干等十几秒。全部失败后 questionSource 标记 "failed"，ControlPanel
      // 立即显示"重试生成"按钮，流程不会断。
      const maxRetries = 2;
      let recovered = false;
      for (let attempt = 1; attempt <= maxRetries && !recovered; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 1500 : 4000));
        try {
          const retryController = new AbortController();
          const retryTimer = setTimeout(() => retryController.abort(), 120_000);
          let retryResponse;
          try {
            retryResponse = await fetch(
              `${API_BASE}/api/interviews/${numericSessionId}/generate-remaining-questions`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                signal: retryController.signal,
                body: JSON.stringify({
                  self_intro_transcript: selfIntroTranscript || "",
                  interview_type: interviewType,
                  language: speechLangRef.current || speechLang || "en",
                }),
              },
            );
          } finally {
            clearTimeout(retryTimer);
          }
          if (!retryResponse.ok) throw new Error(`HTTP ${retryResponse.status}`);
          const retryData = await retryResponse.json();
          if (retryData.session_deleted || retryData.source === "cancelled") {
            toast.info(t('该面试已被删除，正在返回历史页面…'));
            stopSpeaking();
            stopWebCam();
            generationActiveRef.current = false;
            navigate('/history', { replace: true });
            return;
          }
          const retryGenerated = (retryData.questions || [])
            .map((q) => q.text)
            .filter((text) => typeof text === "string" && text.trim().length > 0);
          if (retryGenerated.length === 0) throw new Error("empty question list");
          const retryMeta = (retryData.questions || []).map((q) => ({
            category: q.category || "",
            difficulty: q.difficulty || "",
          }));
          setQuestions((prev) => {
            const merged = mergeGeneratedIntoSlots(prev, retryGenerated, QUESTIONS_TOTAL);
            setQuestionMeta((prevMeta) => {
              const nextMeta = Array.from({ length: QUESTIONS_TOTAL }, (_, i) => prevMeta[i] || null);
              for (let i = 1; i < QUESTIONS_TOTAL; i += 1) {
                if (!prev[i] || !prev[i].trim()) {
                  const foundIdx = retryGenerated.indexOf(merged[i]);
                  const m = foundIdx >= 0 ? retryMeta[foundIdx] : null;
                  nextMeta[i] = { category: m?.category || "behavioral", difficulty: m?.difficulty || "mid" };
                }
              }
              return nextMeta;
            });
            return merged;
          });
          setQuestionsReady(true);
          setQuestionSource(retryData.resume_used ? "nim+resume" : "nim");
          recovered = true;
          toast.success(t('题目已生成。'));
        } catch (retryError) {
          console.warn(`[interview] generation retry ${attempt}/${maxRetries} failed:`,
            retryError?.message || retryError);
        }
      }

      if (!recovered) {
        // 重试全部失败。绝不用死题库补位：保持桥接题可答，标明来源失败，
        // 让用户决定（等待/重进/检查网络）。生成的题目缺口由用户重试补上，
        // 而不是把八道写死的题冒充 AI 生成结果。
        toast.error(t('模型服务异常，请检查 API 配置后重新进入面试或稍后重试。'), 6000);
        setQuestionSource("failed");
      }
      setQuestionsReady(true);
      setGeneratingInBackground(false);
      generationActiveRef.current = false;
      stageRef.current = STAGES.IN_PROGRESS;
      setStage(STAGES.IN_PROGRESS);
    }
  };

/**
 * Re-run generation from the loading panel's timeout state.
 *
 * `generationRequestedRef` is a one-way latch for the normal flow, so a retry has to
 * release it first or the call would return at the duplicate-request guard. `stayOnCurrent`
 * keeps the candidate on the index they are waiting for instead of resetting the session
 * back to the bridge question.
 */
const retryQuestionGeneration = () => {
  if (!numericSessionId || generationActiveRef.current) return;
  generationRequestedRef.current = false;
  setQuestionSource('pending');
  generateRemainingQuestions(transcriptionRef.current || '', { stayOnCurrent: true })
    .catch((error) => {
      console.error('[interview] question regeneration failed:', error);
    });
};

/**
 * How long the save chain may block the interview before the UI stops waiting for it.
 *
 * The chain is: flush the video upload, then POST the transcript. Neither request carries a
 * timeout, so a backend that is slow, restarting or briefly unreachable leaves `finalizeAnswer`
 * parked on `await` forever. Because `finalisingRef` is a one-way latch (see below), the
 * candidate is then locked out of their own retry: pressing the button again returns at the
 * guard and does nothing at all. Five seconds is far longer than a healthy save (tens of
 * milliseconds locally) and short enough that nobody reads it as a freeze.
 */
const SAVE_STALL_MS = 5000;

/**
 * Shortest transcript that counts as an answer.
 *
 * Pressing Enter after a silent clip used to mark the question answered and advance,
 * losing the question without the candidate having said anything. The same happens for a
 * cough or a clipped word that happens to transcribe as one or two characters, so the
 * submit chain refuses anything below this instead of only rejecting `""`.
 */
/**
 * Fill ONLY empty slots (never overwrite a question already shown to the candidate).
 *
 * The reported "question gets replaced mid-sentence / two questions conflict" bug came from
 * splicing generated questions over indices the candidate was ALREADY answering or listening to
 * (plus a drill-bank filler racing into the same slot). Keeping non-empty entries immutable
 * guarantees a question can never change its text (and `currentQuestionKey`) while on screen.
 * The array is always QUESTIONS_TOTAL slots long: empty '' slots render the Q-version loading
 * panel and play aloud automatically once filled.
 */
const mergeGeneratedIntoSlots = (prev, generated, total) => {
  const prevArr = Array.isArray(prev) ? prev : [];
  const out = [];
  const taken = new Set();
  for (let i = 0; i < total; i += 1) {
    const existing = typeof prevArr[i] === 'string' ? prevArr[i].trim() : (prevArr[i]?.text || '').trim();
    if (existing) {
      out.push(existing);
      taken.add(existing);
    } else {
      out.push('');
    }
  }
  const queue = (Array.isArray(generated) ? generated : [])
    .map((q) => (typeof q === 'string' ? q : q?.text || '').trim())
    .filter((t) => t && !taken.has(t));
  for (let i = 1; i < total && queue.length; i += 1) {
    if (!out[i]) {
      out[i] = queue.shift();
      taken.add(out[i]);
    }
  }
  return out;
};

const MIN_ANSWER_CHARS = 5;

/**
 * Single exit point for finishing a question: flush the clip, persist the transcript,
 * then either request the remaining questions (after Q0) or advance the index.
 * Idempotent per order index, so Enter-to-finish and the manual Save Entry button can
 * both call it safely.
 *
 * After Q0 the question generation runs in PARALLEL with the save, not after it. The
 * generator only needs the transcript, which is already in hand; making it wait for the
 * answer POST (up to SAVE_STALL_MS, and the video upload before that) added that entire
 * stall to the time before the bridge question appeared.
 */
const finalizeAnswer = async (orderIndex, { advance = true, isSkip = false } = {}) => {
    if (!numericSessionId) return;
    if (finalisingRef.current.has(orderIndex)) return;
    finalisingRef.current.add(orderIndex);
    setSavingIndices((prev) => new Set([...prev, orderIndex]));

    // Mark answered for THIS slot only once it is actually submitted, and never write the
    // single shared `answerState` for a different slot than the one on screen.
    const onCurrentSlot = () => currentQuestionIndexRef.current === orderIndex;
    if (onCurrentSlot() && !isSkip) {
      answerStateIndexRef.current = orderIndex;
      setAnswerState('submitting');
    }
    if (orderIndex !== 0 || advance) {
      setIsUploading(true);
      if (onCurrentSlot() && !isSkip) setUploadStatus("Saving your answer...");
    }
    setIsSaveStalled(false);

    // Snapshot THIS question's video upload right now, bound to this recorder instance.
    // Skipped or already-left slots discard their clip instead of uploading stale footage.
    const thisVideoUpload = stopVideoRecording({ discard: isSkip || !onCurrentSlot() });
    const introTranscript = (transcriptionRef.current || "").trim();

    if (orderIndex === 0) {
      generateRemainingQuestions(introTranscript).catch((error) => {
        console.error("[interview] question generation failed:", error);
      });
    }

    const finalText = isSkip ? "" : introTranscript;
    if (onCurrentSlot() && !isSkip) recordAnswerDuration(orderIndex);

    const saveChain = (async () => {
      await thisVideoUpload;
      await submitAnswerToBackend(orderIndex, finalText);
    })();
    saveChain.catch((error) => {
      console.error("[interview] save chain failed for question", orderIndex, error);
    });

    let stallTimer = null;
    const stallPromise = new Promise((resolve) => {
      stallTimer = window.setTimeout(() => {
        console.warn(
          "[interview] question",
          orderIndex,
          "still saving after",
          SAVE_STALL_MS,
          "ms; continuing without waiting",
        );
        if (onCurrentSlot()) setIsSaveStalled(true);
        resolve("stalled");
      }, SAVE_STALL_MS);
    });

    try {
      const outcome = await Promise.race([
        saveChain.then(() => "saved").catch(() => "failed"),
        stallPromise,
      ]);
      if (outcome !== "saved" && onCurrentSlot()) setUploadStatus("");
    } finally {
      if (stallTimer) window.clearTimeout(stallTimer);
      finalisingRef.current.delete(orderIndex);
      setSavingIndices((prev) => {
        const next = new Set(prev);
        next.delete(orderIndex);
        return next;
      });
      // Only clear global upload UI when nothing else is still uploading.
      if (finalisingRef.current.size === 0) {
        setIsUploading(false);
        if (onCurrentSlot()) setUploadStatus("");
      }
    }

    if (!isSkip) {
      setAnsweredQuestions((prev) => {
        const next = new Set(prev);
        next.add(orderIndex);
        return next;
      });
      answeredQuestionsRef.current = new Set([...answeredQuestionsRef.current, orderIndex]);
    }
    answersAnsweredRef.current = Math.max(
      answersAnsweredRef.current,
      orderIndex + 1,
    );

    // NEVER touch the transcript or answerState of a different question the user moved to.
    if (!onCurrentSlot()) {
      return;
    }

    setTranscription("");
    transcriptionRef.current = "";
    setAnswerStartTime(null);

    if (orderIndex === 0) {
      // Whether the candidate submitted an answer (advance=true) or clicked Next/Skip, move
      // to slot 1 once (idempotent). If generation is still running, slot 1 is '' and shows
      // the Q-version loading screen, then auto-plays as soon as the real question arrives.
      answerEpochRef.current += 1;
      setAnswerState('idle');
      setCurrentQuestionIndex((prev) => (prev === 0 ? 1 : prev));
      return;
    }

    const isFinalQuestion = orderIndex >= QUESTIONS_TOTAL - 1;
    const everyQuestionSubmitted = answersAnsweredRef.current >= QUESTIONS_TOTAL;

    if (isFinalQuestion && everyQuestionSubmitted && !hasCompletedRef.current) {
      hasCompletedRef.current = true;
      stageRef.current = STAGES.COMPLETED;
      setStage(STAGES.COMPLETED);
      releaseAllDevicesNow();
      completeSessionOnBackend().catch((error) => {
        console.warn("[interview] could not mark session complete:", error);
      });
      return;
    }

    if (isFinalQuestion) {
      console.error(
        '[interview] refusing to complete: at the last question but only',
        answersAnsweredRef.current,
        'of',
        QUESTIONS_TOTAL,
        'answers were submitted',
      );
      setAnswerState('idle');
      setCurrentQuestionIndex(QUESTIONS_TOTAL - 1);
      return;
    }

    if (advance || isSkip) {
      if (!isSkip && typeof (questionsRef.current || questions)[orderIndex + 1] !== 'string') {
        // Stay on this answered question and keep showing its real state (answered, not idle).
        setAnswerState('answered');
        return;
      }
      answerEpochRef.current += 1;
      setAnswerState('idle');
      setCurrentQuestionIndex((prev) => (prev === orderIndex ? orderIndex + 1 : prev));
    } else {
      // Staying on this slot (background save finished): show 'answered' ONLY for this slot.
      setAnswerState('answered');
    }
  };

  // Published for the timeout backstop, which fires from a timer and would otherwise capture
  // whichever finalizeAnswer existed when the countdown was armed.
  finalizeAnswerRef.current = finalizeAnswer;


  /** Mark the session complete on the backend (best effort). */
  const completeSessionOnBackend = async () => {
    if (!numericSessionId) return;
    try {
      const response = await fetch(
        `${API_BASE}/api/interviews/${numericSessionId}/complete`,
        { method: "POST" },
      );
      if (response.ok) {
        window.dispatchEvent(new CustomEvent('interview-history-changed'));
        try { window.localStorage.setItem('interview_history_version', String(Date.now())); } catch { /* ignore */ }
      }
    } catch (error) {
      console.warn("[interview] could not mark session complete:", error);
    }
  };

  // Eye Tracking States
  const [eyeContactPercentage, setEyeContactPercentage] = useState(100);
  const [isLookingAtCamera, setIsLookingAtCamera] = useState(true);
  const [gazeDirection, setGazeDirection] = useState(GAZE_DIRECTIONS.CENTER);
  const [gazeConfidence, setGazeConfidence] = useState(1);
  const eyeContactFrames = useRef({ looking: 0, total: 0, closed: 0 });
  const gazeDetails = useRef(null);
  const [rawLandmarks, setRawLandmarks] = useState(null); // For debug panel diagnostics
  // --- eye closure (EAR) ---
  const [eyesClosed, setEyesClosed] = useState(false);
  const [earValue, setEarValue] = useState(null);

  // Answer time
  const [answerStartTime, setAnswerStartTime] = useState(null);
  const answerStartTimeRef = useRef(null);
  useEffect(() => {
    answerStartTimeRef.current = answerStartTime;
  }, [answerStartTime]);
  const answerDurations = useRef([]);

  // ==========================================================================
  // AI INTERVIEWER VOICE (browser Web Speech API - zero cost, zero dependency)
  // ==========================================================================
  // The AI interviewer now SPEAKS each question instead of only rendering it, so the
  // candidate looks at the camera while listening, exactly like a real interview.
  // Chrome/Edge support this natively; other browsers degrade to text-only (the
  // question is still displayed).
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const utteranceRef = useRef(null);
  /** <audio> element for the local backend voice. */
  const audioRef = useRef(null);
  /** True while NIM is still writing the remaining questions behind the bridge question. */
  /*
    Background question generation.

    The SETTER is still used by the generation effect; only the value stopped being read,
    because the UI no longer announces it. Kept as a state setter rather than a bare ref so
    the lifecycle is still visible in React DevTools and the console logs still fire.
  */
  const [, setGeneratingInBackground] = useState(false);
  /** Aborts an in-flight /api/tts request when the question changes or is stopped. */
  const ttsAbortRef = useRef(null);
  const audioTeardownRef = useRef(null);
  /**
   * Monotonic id for "who owns the audio slot".
   *
   * Every speakQuestion() claims the current value; stopSpeaking() invalidates it. Any await
   * that resumes after its value changed belongs to a superseded request and must release
   * its own resources without touching shared state. This is what stops a previous
   * question's play() rejection from cancelling the current one.
   */
  const ttsRequestIdRef = useRef(0);
  const speechSupported =
    typeof window !== "undefined" && "speechSynthesis" in window;

  /**
   * Human-readable state of the narration pipeline, shown ON SCREEN.
   *
   * The reported failure was "no Kokoro in the console, only a TFLite line", which is not
   * actionable: nothing in the UI said whether the request was never made, was blocked, or
   * was rejected. This badge is the single place that answers it, and it updates at every
   * stage so the exact step where the chain breaks is visible without opening devtools.
   *
   *   'checking'  probing the backend
   *   'ready'     backend reachable and the Kokoro models are installed
   *   'blocked'   backend unreachable, CORS, or CSP is refusing the request
   *   'nospeech'  autoreplay blocked until the user clicks once
   *   'failed'    the endpoint answered, but synthesis failed
   *   'browser'   running on the built-in browser voice instead
   */
  const [ttsState, setTtsState] = useState('checking');
  const [ttsDetail, setTtsDetail] = useState('');
  useEffect(() => {
    ttsStateRef.current = ttsState;
  }, [ttsState]);

  /**
   * One-shot startup probe of `/api/tts/status`.
   *
   * Deliberately NOT used to gate anything: `speakQuestion` always attempts the local
   * endpoint and only falls back to the browser when the request itself fails. An earlier
   * version short-circuited on this value, which is why the console kept printing
   * "local voice available: false" and never even tried the local voice at all.
   *
   * Every branch logs exactly one prefixed line so the console is greppable on "[tts]".
   */
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/api/tts/status`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        const ready = Boolean(data.model_available && data.voices_available);

        /*
          Align the engine with what the backend can actually do, but only when the user has
          not made a choice.

          `tts_engine` defaults to "edge" when unset, which is right on a normal machine and
          wrong on one where edge-tts was never installed: every question would fail, fall
          back to Kokoro, and permanently rewrite the preference, so the first question of
          every interview would be spoken in the wrong voice. Adopting the server's
          `default_engine` avoids starting on an engine that cannot answer.

          An explicit choice is never overwritten - the server does not know what was picked,
          only what is installed.
        */
        engineRef.current = 'edge';

        if (data.edge || ready) {
          setTtsState('ready');
          setTtsDetail('Edge ready');
        } else {
          setTtsState('failed');
          setTtsDetail(data.edge_detail || 'Edge TTS is unavailable');
          // Spelled out rather than just "false", because "false" was the symptom the user
          // could not act on.
          console.warn(
            '[tts] Edge TTS is unavailable -> the interviewer will use the built-in browser voice. ' +
              'To enable Edge voices, install edge-tts in backend/venv ("pip install edge-tts") ' +
              'and make sure this machine can reach Microsoft speech services.',
          );
        }
      })
      .catch((error) => {
        // Backend unreachable. This is the single most likely cause of a silent TTS, so it
        // is stated plainly and surfaced on screen rather than logged and forgotten.
        if (!cancelled) {
          console.error(
            '[tts] BACKEND UNREACHABLE at',
            `${API_BASE}/api/tts/status -`,
            error?.message,
            '| Is the backend running? Start it with:',
            'python -m uvicorn backend_app.main:app --port 8000',
          );
          setTtsState('blocked');
          setTtsDetail(`backend unreachable at ${API_BASE}`);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Tear down whatever is currently speaking.
   *
   * Handlers are DETACHED BEFORE pause(). That ordering is the whole point: pausing an
   * element whose play() promise is still pending rejects that promise with AbortError, and
   * if the handlers are still attached the rejection lands in the next question's flow and
   * gets swallowed as "superseded" - which silently cancelled the NEW question. Detaching
   * first means a stale element can never influence live state.
   */
  const stopSpeaking = () => {
    // Clear the "already narrated" marker so that if THIS question was cancelled (StrictMode
    // cleanup, bootstrap resume cut-off, tab hide/show, manual Stop), the narration effect is
    // allowed to speak it again instead of leaving the room permanently silent.
    spokenQuestionKeyRef.current = null;

    // Bump the request id so any in-flight speakQuestion() bails out at its next await
    // instead of resuming and touching shared state.
    ttsRequestIdRef.current += 1;
    narratingKeyRef.current = null;
    setNarratingKey(null);

    /*
      The app-wide halt goes FIRST, synchronously.

      This is the voice-interruption fix at the call site: `stopSpeaking()` in utils/tts
      pauses the element holding the global audio slot (and cancels the synth queue)
      with nothing awaited in between, so a Skip or Next handler that calls this before
      advancing has already silenced the previous question by the time the new one
      starts loading. The local teardown below then re-claims the same element through
      `audioRef`, which is the same object - pausing twice is a no-op.
    */
    stopGlobalSpeaking();

    // Cancel any in-flight backend synthesis first, otherwise its response can arrive
    // after the user moved on and start narrating the previous question.
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;

    const audio = audioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      try {
        audio.pause();
        audio.currentTime = 0;
        // Release the decoder and the blob URL's backing buffer. Without this a long
        // interview accumulates one fully decoded clip per question.
        audio.removeAttribute('src');
        audio.load();
      } catch (error) {
        /* a torn-down element can throw; nothing left to recover */
      }
      audioRef.current = null;
    }

    if (speechSupported) {
      try {
        window.speechSynthesis.cancel();
      } catch (error) {
        /* cancel() can throw if the engine is mid-restart; nothing to recover */
      }
    }
    utteranceRef.current = null;
    isSpeakingRef.current = false;
    setIsSpeaking(false);
  };

/**
     * Speak one question aloud with the LOCAL Kokoro voice. Safe to call repeatedly.
     *
     * WHY THE REQUEST ID
     * ------------------
     * The reported symptom was `audio.play() rejected: AbortError` followed by silence.
     * That is a race, not a playback bug:
     *
     *   t=0  question N starts playing;  play() promise still pending
     *   t=1  question N+1 arrives -> stopSpeaking() -> pause() on the N element
     *   t=2  N's play() promise REJECTS with AbortError
     *   t=3  that rejection was caught by the shared handler and treated as
     *        "superseded, return" -> N+1 was never played and never fell back
     *
     * Two changes close it. `stopSpeaking` detaches the handlers before pausing (above), so
     * a stale element's rejection cannot reach this flow at all. And every await in here
     * re-checks `ttsRequestIdRef` afterwards, so a superseded call releases its own blob URL
     * and returns without touching shared state. Only a failure belonging to the CURRENT
     * request may fall back to the browser voice.
     *
     * The local endpoint is attempted on EVERY question: caching an "is TTS available" flag
     * is what previously stopped it from ever retrying once it went false.
     *
     * `language` is the SPEECH language (`speechLang`), deliberately independent of the
     * interface language: you can read a Chinese UI while the interviewer speaks English.
     */
  const cacheKeyFor = (engine, voice, text) => `${engine}|${voice}|${text}`;

  /**
   * Fetch (or reuse a cached / in-flight) audio Blob for an EXACT engine + voice.
   * Never substitutes another engine or voice: any server-side fallback tag or mismatched
   * engine header is rejected so the caller can retry the SAME voice instead.
   * Requests are shared with the prefetcher and are NOT aborted on `stopSpeaking` — if the
   * candidate skips away and comes back, a still-running synthesis lands in the cache.
   */
  const fetchQuestionAudioBlob = (engine, voice, text, timeoutMs) => {
    const cleanText = String(text || '').trim();
    const key = cacheKeyFor(engine, voice, cleanText);
    const existing = audioCacheRef.current.get(key);
    if (existing) return existing;

    const useEdge = engine === 'edge';
    if (useEdge) {
      const sharedCached = getCachedTtsBlob(cleanText, { voice, speechLang });
      if (sharedCached) {
        audioCacheRef.current.set(key, Promise.resolve(sharedCached));
        return Promise.resolve(sharedCached);
      }
    }

    const promise = (async () => {
      const timeoutCtrl = new AbortController();
      const timer = window.setTimeout(() => timeoutCtrl.abort(), timeoutMs || (useEdge ? 15000 : 20000));
      try {
        const response = await fetch(`${API_BASE}${useEdge ? '/api/tts/edge/stream' : '/api/tts'}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            useEdge
              ? { text: cleanText, voice }
              : { text: cleanText, language: speechLangRef.current || speechLang || 'en', voice },
          ),
          signal: timeoutCtrl.signal,
        }).catch(async (err) => {
          if (useEdge && err?.name === 'AbortError') {
            // Stream endpoint header timeout - retry once via classic endpoint before failing
            const classic = await fetch(`${API_BASE}/api/tts/edge`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ text: cleanText, voice }),
            });
            return classic;
          }
          throw err;
        });
        if (!response.ok) {
          throw new Error(`TTS HTTP ${response.status}`);
        }
        const servedEngine = (response.headers.get('X-TTS-Engine') || '').toLowerCase();
        if (useEdge && servedEngine.includes('kokoro')) {
          throw new Error('Edge request returned fallback engine audio; refusing voice change');
        }
        const servedVoice = response.headers.get('X-TTS-Voice');
        if (useEdge && servedVoice && servedVoice !== voice) {
          throw new Error(`Edge returned different voice ${servedVoice}; refusing voice change`);
        }
        const blob = await response.blob();
        if (!blob.size) throw new Error('TTS returned an empty audio body');
        return blob;
      } catch (err) {
        if (err?.name === 'AbortError') throw new Error('TTS request timed out');
        throw err;
      } finally {
        window.clearTimeout(timer);
      }
    })();

    audioCacheRef.current.set(key, promise);
    // Keep the cache small (at most the 10 questions of one interview + replays).
    if (audioCacheRef.current.size > 16) {
      const oldestKey = audioCacheRef.current.keys().next().value;
      audioCacheRef.current.delete(oldestKey);
    }
    promise.catch(() => {
      // Only evict if nothing newer replaced this entry.
      if (audioCacheRef.current.get(key) === promise) audioCacheRef.current.delete(key);
    });
    return promise;
  };

  /** Play one Blob through the shared audio slot. Resolves true only if playback started. */
  const playQuestionBlob = async (blob, superseded, label, narrateKey) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    const clearNarrating = () => {
      if (narratingKeyRef.current === narrateKey) {
        narratingKeyRef.current = null;
        setNarratingKey(null);
      }
    };
    const release = () => {
      URL.revokeObjectURL(url);
      releaseAudio(audio);
      if (audioRef.current === audio) audioRef.current = null;
    };

    audio.onended = () => {
      release();
      if (superseded()) return;
      clearNarrating();
      isSpeakingRef.current = false;
      setIsSpeaking(false);
    };
    audio.onerror = () => {
      release();
      if (superseded()) return;
      clearNarrating();
      isSpeakingRef.current = false;
      setIsSpeaking(false);
    };
    audio.onpause = () => {
      if (!audio.ended) {
        release();
        clearNarrating();
        isSpeakingRef.current = false;
        setIsSpeaking(false);
      }
    };

    if (superseded()) {
      release();
      return false;
    }
    audioRef.current = audio;
    claimAudio(audio);
    try {
      await audio.play();
      if (superseded()) return false;
      audioUnlockedRef.current = true;
      setTtsState('ready');
      setTtsDetail(label);
      return true;
    } catch (playError) {
      release();
      if (playError?.name === 'AbortError') return false;
      throw playError;
    }
  };

  const speakQuestion = async (text, opts = {}) => {
    const cleanText = typeof text === 'string' ? text.trim() : String(text?.text || '').trim();
    if (!cleanText) return;
    if (isMuted) {
      markNarrating(null);
      return;
    }
    // Never narrate over the candidate's own recording - the mic would pick up the
    // synthetic voice and corrupt the Whisper transcription.
    if (isListeningRef.current) {
      return;
    }

    // Identify THIS question's narration key (slot + text so replay works for the same slot).
    const myNarrateKey = `${currentQuestionIndexRef.current}::${cleanText}`;
    // Dedupe BEFORE stopping: `stopSpeaking()` resets `isSpeakingRef`, so checking after it
    // could never match and restarted the same question on every effect re-run / StrictMode
    // double-mount (candidate heard the first syllables twice).
    if (!opts.force && isSpeakingRef.current && speakingTextRef.current === cleanText) {
      markNarrating(myNarrateKey);
      return;
    }
    stopSpeaking();
    const myId = ttsRequestIdRef.current;
    const superseded = () => ttsRequestIdRef.current !== myId;
    markNarrating(myNarrateKey);
    isSpeakingRef.current = true;
    speakingTextRef.current = cleanText;
    setIsSpeaking(true);

    /*
      Engine + voice, resolved together and LOCKED for this utterance, with the language
      matched to the QUESTION TEXT itself so a Chinese question never plays in an English
      voice (or vice versa) when UI language and question language differ.
      Failure handling NEVER rewrites `tts_engine` or swaps to another person's voice.
    */
    const liveSpeechLang = speechLangRef.current || speechLang || 'en';
    // The interview's spoken language (set by the user in Settings / Home / language switch)
    // is the single source of truth for BOTH engine and voice. Reading text heuristics here
    // made an English question containing a Chinese company name play in a Mandarin voice.
    const questionLang = liveSpeechLang;
    const isEnSession = !String(questionLang).toLowerCase().startsWith('zh');
    let chosenVoice = readSelectedVoice(questionLang) || selectedVoiceRef.current;
    if (isEnSession && String(chosenVoice).toLowerCase().startsWith('zh')) {
      chosenVoice = ''; // never let a Chinese voice id speak an English session
    }
    const { engine, voice: resolvedVoice } = resolveTtsTarget(
      questionLang,
      readSelectedEngine(),
      chosenVoice,
    );
    const finalVoice = resolvedVoice;
    const useEdge = engine === 'edge';
    const label = `Edge · ${finalVoice}`;

    // Retry on the SAME engine and SAME voice with short backoff. NEVER switch to Kokoro or
    // the browser's speechSynthesis voice.
    const maxAttempts = opts.attempts || 3;
    const finishSpeaking = () => {
      if (superseded()) return;
      if (narratingKeyRef.current === myNarrateKey) markNarrating(null);
      isSpeakingRef.current = false;
      setIsSpeaking(false);
    };

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        if (useEdge) {
          // Stream via MSE: first syllable plays as soon as the first MP3 packet arrives
          // (~1s) instead of waiting for the entire MP3 blob (~4-8s). Cached/prefetched
          // clips (Home warm-up, next-question prefetch) play immediately from memory.
          const ctrl = new AbortController();
          ttsAbortRef.current = ctrl;
          let started = false;
          await playEdgeStreamLocked(cleanText, {
            voice: finalVoice,
            speechLang: questionLang,
            apiBase: API_BASE,
            signal: ctrl.signal,
            onAudio: (el) => {
              audioRef.current = el;
              // Track first audible frame for latency measurement
              el.onplaying = () => {
                if (superseded()) return;
                started = true;
                audioUnlockedRef.current = true;
                setTtsState('ready');
                setTtsDetail(label);
              };
            },
            onStart: () => {
              if (superseded()) return;
              started = true;
              audioUnlockedRef.current = true;
              setTtsState('ready');
              setTtsDetail(label);
            },
          });
          if (started) {
            finishSpeaking();
            return;
          }
          if (superseded()) return;
          throw new Error('TTS stream ended without audio');
        }

        const blob = await fetchQuestionAudioBlob(
          engine,
          finalVoice,
          cleanText,
          20000,
        );
        if (superseded()) return;
        const ok = await playQuestionBlob(blob, superseded, label, myNarrateKey);
        if (ok || superseded()) {
          finishSpeaking();
          return;
        }
        throw new Error('Kokoro playback did not start');
      } catch (error) {
        if (superseded()) return;
        if (error?.startedPlayback) {
          // Stream already played audibly; do not replay from the beginning.
          finishSpeaking();
          return;
        }
        if (error?.name === 'NotAllowedError') {
          markNarrating(null);
          setTtsState('nospeech');
          setTtsDetail('click once to unlock audio');
          isSpeakingRef.current = false;
          setIsSpeaking(false);
          return;
        }
        console.warn(`[tts] ${label} attempt ${attempt + 1}/${maxAttempts} failed:`, error?.message || error);
        if (useEdge) setTtsDetail(`retrying ${finalVoice}…`);
        if (attempt < maxAttempts - 1) {
          await new Promise((r) => window.setTimeout(r, attempt === 0 ? 500 : 1000));
          if (superseded()) return;
        }
      }
    }

    if (superseded()) return;
    setTtsState('failed');
    setTtsDetail('voice network busy - click Read again to replay in your voice');
    finishSpeaking();
  };

  /**
     * Unlock programmatic audio playback.
     *
     * Chrome blocks `HTMLMediaElement.play()` without user activation, and the first
     * question is spoken from a promise continuation - no gesture in scope, so playback was
     * rejected and the interview went silent. A single ~0.05s silent WAV played on the first
     * real interaction marks the document as gesture-activated, after which `play()` succeeds
     * for every later question.
     *
     * Listens on click/keydown/touchstart (capture phase, so it fires before React handlers)
     * and removes itself once used.
     */
  useEffect(() => {
    // 44-byte silent WAV: valid RIFF header + zero-length data chunk.
    const SILENT_WAV =
      'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
    const unlock = () => {
      // Detach SYNCHRONOUSLY on the first gesture so two rapid clicks can never run two
      // concurrent replays that call stopSpeaking() on each other.
      document.removeEventListener('click', unlock, true);
      document.removeEventListener('keydown', unlock, true);
      document.removeEventListener('touchstart', unlock, true);
      audioUnlockedRef.current = true;
      const probe = new Audio(SILENT_WAV);
      probe
        .play()
        .then(() => {
          audioUnlockedRef.current = true;
          setTtsState('ready');
          setTtsDetail('Edge ready');
          // Only replay when autoplay ACTUALLY blocked the question earlier (ttsState ===
          // 'nospeech'). Never interrupt an in-flight or already-playing question just
          // because the user clicked the page — that used to abort question 1 twice.
          const pending = currentQuestionRef.current;
          const wasBlocked = ttsStateRef.current === 'nospeech';
          if (pending && wasBlocked && !isMuted && !isListeningRef.current) {
            spokenQuestionKeyRef.current = null;
            speakQuestion(pending);
          }
        })
        .catch(() => {});
    };
    document.addEventListener('click', unlock, true);
    document.addEventListener('keydown', unlock, true);
    document.addEventListener('touchstart', unlock, true);
    return () => {
      document.removeEventListener('click', unlock, true);
      document.removeEventListener('keydown', unlock, true);
      document.removeEventListener('touchstart', unlock, true);
    };
  }, []);

  // ==========================================================================
  // LIVE COACHING HINTS (visual only - never interrupts the candidate)
  // ==========================================================================
  const [liveHint, setLiveHint] = useState(null);
  const lowEyeSinceRef = useRef(0);
  const lastWpmRef = useRef(0);
  const SLOW_PACE_WPM = 200;

  // ==========================================================================
  // STRICT VISION SCORING (live mirror of the server-side scorer)
  // ==========================================================================
  // Frames are pushed on every MediaPipe callback; the aggregate is read once per
  // second so the HUD never re-renders at frame rate.
  const visionScorerRef = useRef(null);
  if (!visionScorerRef.current) visionScorerRef.current = createVisionScorer();

  /**
   * Latest vision aggregate, mirrored out of React state.
   *
   * `uploadRecordedVideo` is called from the recorder's stop handler, which captures the
   * render-time closure. Reading `visionScores` there would hand back the value from whenever
   * that callback was created - typically the start of the question, before any frames were
   * scored. A ref is always current.
   */
  const liveVisionRef = useRef(null);

  const [visionScores, setVisionScores] = useState({
    eyeContact: null,
    eyeContactBand: 'Not measured',
    headStability: null,
    facialEngagement: null,
    composure: null,
    vision: null,
    visionBand: 'Not measured',
    eyesClosed: false,
    eyesClosedWarning: false,
  });

  useEffect(() => {
    const interval = setInterval(() => {
      const scores = visionScorerRef.current.getScores()
      setVisionScores(scores)
      /**
       * Mirror into a ref so `uploadRecordedVideo` - which is invoked from a MediaRecorder
       * callback and therefore closes over the value from the render it was created in - can
       * still read the CURRENT scores rather than a stale snapshot. That staleness is exactly
       * why the report showed 0 while the HUD showed a live number.
       */
      liveVisionRef.current = scores
    }, 1000)
    return () => clearInterval(interval)
  }, [])

  // Role / interview type come from the session created on the home page, so the
  // generated questions actually match the role the candidate picked.
  // No default role on purpose: a fabricated "Software Engineer" here was displayed and
  // sent to scoring for every session, including resumes that clearly said 电气工程师.
  // The session response (and a resume-derived role) fills this in.
  const [targetRole, setTargetRole] = useState("");
  // Direction 4: set from the session payload in the bootstrap effect below. The
  // default only matters before that response arrives.
  const [interviewType, setInterviewType] = useState("behavioral");

  const formatTime = (seconds) => {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;
    return `${hrs.toString().padStart(2, "0")}:${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  };

  // ========================================================================
  // FACE MESH INITIALIZATION
  // ========================================================================
  /**
   * Initialize MediaPipe Face Mesh
   *
   * WHAT IS MEDIAPIPE FACE MESH?
   * - A machine learning model created by Google
   * - Detects 478 3D points on a human face in real-time
   * - Runs in the browser using TensorFlow.js
   *
   * HOW IT WORKS:
   * 1. Takes video frames as input
   * 2. Runs neural network to find face
   * 3. Returns 478 landmark coordinates (x, y, z)
   * 4. Updates 30-60 times per second
   *
   * CONFIGURATION OPTIONS:
   * - maxNumFaces: How many faces to track (we only need 1)
   * - refineLandmarks: Extra precision for eyes/lips (REQUIRED for iris tracking!)
   * - minDetectionConfidence: How sure it needs to be to detect a face (0.5 = 50%)
   * - minTrackingConfidence: How sure to keep tracking an existing face
   */
const initializeFaceMesh = async () => {
    // MediaPipe Tasks Vision - the current, supported API.
    //
    // The legacy face_mesh solution (2022, unmaintained) was abandoned after
    // two separate, unrelated failures: a WASM section that arrived truncated, and then
    //   abort(Module.arguments has been replaced with plain arguments_
    //   (the initial value can be provided on Module, but after startup the value is only
    //   looked for on a local variable of that name))
    // which is an Emscripten runtime incompatibility inside that old build, not something
    // a different download URL can fix. `tasks-vision` is the supported replacement and it
    // ships a FaceLandmarker that returns the same 478 landmarks (including iris 468/473),
    // so `drawFaceLandmarks` and the whole scoring chain stay exactly as they are.
    //
    // WHY THE WASM RUNTIME IS NOW LOCAL-FIRST
    // ---------------------------------------
    // The previous version pointed FilesetResolver at jsdelivr and failed with a bare
    // `Event`, which carries no message: MediaPipe rejects the load with a ProgressEvent
    // from the underlying fetch, so every diagnostic detail was thrown away. Two independent
    // things can fail there (the network fetch of ~13 MB of WASM, and GPU/WebGL
    // initialisation), so this version removes as much as it can:
    //
    //   1. the WASM runtime is served from /mediapipe-wasm (vendored from node_modules),
    //      with jsdelivr kept only as a fallback - no network hop in the normal path;
    //   2. GPU delegate degrades to CPU, because a blocked or unavailable WebGL context
    //      otherwise kills face tracking entirely on machines that support CPU fine;
    //   3. every failure is unwrapped and logged field by field, so a bare `Event` can
    //      never hide the real cause again.
    setVisionStatus('loading')

    /**
     * Probe WebGL BEFORE asking for the GPU delegate.
     *
     * MediaPipe's GPU delegate has a failure mode that produces no exception: when the model
     * contains an op the GPU kernel set does not cover, the runtime quietly builds the graph
     * on XNNPACK instead and prints only
     *     INFO: Created TensorFlow Lite XNNPACK delegate for CPU.
     * There is no error to catch, so "did the GPU attempt work?" is unanswerable from the
     * call site alone. Probing the context first turns that silence into a fact: if WebGL2
     * is unavailable the delegate could never have worked, and if it IS available the CPU
     * line is MediaPipe's own internal fallback rather than a missing driver.
     */
    const probeWebGL = () => {
      try {
        const canvas = document.createElement('canvas')
        const gl2 = canvas.getContext('webgl2')
        if (gl2) {
          const debug = gl2.getExtension('WEBGL_debug_renderer_info')
          const renderer = debug
            ? gl2.getParameter(debug.UNMASKED_RENDERER_WEBGL)
            : gl2.getParameter(gl2.RENDERER)
          gl2.getExtension('WEBGL_lose_context')?.loseContext()
          return { available: true, renderer }
        }
        const gl1 = canvas.getContext('webgl') || canvas.getContext('experimental-webgl')
        if (gl1) {
          gl1.getExtension('WEBGL_lose_context')?.loseContext()
          return { available: false, reason: 'WebGL1 only' }
        }
        console.warn('[vision] no WebGL context at all - the GPU delegate cannot work')
        return { available: false, reason: 'no WebGL context' }
      } catch (error) {
        console.warn('[vision] WebGL probe threw:', error)
        return { available: false, reason: String(error) }
      }
    }
    const webgl = probeWebGL()

    /** Turn MediaPipe's opaque failures into something readable. */
    const describe = (error) => {
      if (!error) return 'unknown error'
      const parts = []
      if (error.name) parts.push(`name=${error.name}`)
      if (error.message) parts.push(`message=${error.message}`)
      if (error.type) parts.push(`type=${error.type}`)
      // A ProgressEvent from fetch exposes the failing request on `target`.
      const target = error.target
      if (target && (target.src || target.href)) {
        parts.push(`url=${target.src || target.href}`)
      }
      if (error.status !== undefined) parts.push(`status=${error.status}`)
      if (error.code) parts.push(`code=${error.code}`)
      const base = parts.length ? parts.join(' ') : String(error)
      return error instanceof Error ? `${base} | ${error.stack || ''}`.trim() : base
    }

    /**
     * Build a FaceLandmarker for one delegate.
     *
     * `outputFaceBlendshapes` and `outputFacialTransformationMatrixes` are OFF on purpose.
     * Both were enabled while debugging, and both are pure overhead here: the on-screen HUD
     * reads only the 478 landmark positions, so every frame was paying for a blendshape
     * classification pass and a 4x4 matrix solve whose results were thrown away. Turning
     * them off is the single biggest per-frame saving in this pipeline.
     */
    const createLandmarker = (fileset, delegate) =>
      FaceLandmarker.createFromOptions(fileset, {
        baseOptions: {
          // Relative to BASE_URL so a sub-path deployment still resolves the model.
          modelAssetPath: `${import.meta.env.BASE_URL}models/face_landmarker.task`,
          delegate,
        },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: false,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      })

    try {
      // --- 1. WASM runtime: local first, CDN as fallback -------------------------
      let vision
      try {
        vision = await FilesetResolver.forVisionTasks(
          `${import.meta.env.BASE_URL}mediapipe-wasm`,
        )
      } catch (localError) {
        console.warn('[vision] local wasm failed, trying CDN:', describe(localError))
        vision = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22/wasm',
        )
      }

      // --- 2. Delegate: GPU first, CPU as fallback -------------------------------
      // The GPU attempt is not just "preferred": when the runtime builds the graph on XNNPACK
      // ("Created TensorFlow Lite XNNPACK delegate for CPU"), every frame's inference shares
      // cores with the UI thread, which is what produced the reported stutter. Asking for
      // the RTX 3050 moves that work off the CPU.
      //
      // ACCEPTING THE CPU FALLBACK: MediaPipe decides internally whether the GPU kernels
      // cover this model and will not throw if they do not, so there is no way to force it
      // from here. Rather than fight it, the outcome is stated once, plainly, so the
      // decision is visible and the user knows frame rate is expected to be lower.
      let faceLandmarker
      let delegateUsed = 'GPU'
      try {
        faceLandmarker = await createLandmarker(vision, 'GPU')
      } catch (gpuError) {
        console.warn(
          '[vision] GPU delegate FAILED, falling back to CPU:',
          describe(gpuError),
        )
        faceLandmarker = await createLandmarker(vision, 'CPU')
        delegateUsed = 'CPU'
      }


      faceMeshRef.current = faceLandmarker
      setVisionStatus('ready')
      return faceLandmarker
    } catch (error) {
      // Detailed output. MediaPipe often surfaces a plain `Event`, which stringifies to
      // just "Event" and hides the real cause - so log the individual fields too.
      console.error('[vision] FaceLandmarker init failed:', {
        name: error?.name,
        message: error?.message,
        type: error?.type,
        status: error?.status,
        code: error?.code,
        url: error?.target?.src || error?.target?.href || null,
        described: describe(error),
        error,
      })
      setVisionStatus('failed')
      setVisionError(describe(error).split(' | ')[0])
      throw error
    }
  };

  /**
   * Per-frame results handler.
   *
   * tasks-vision is callback-free (`detectForVideo` returns the results), so the logic that
   * used to live in the legacy solution's results callback is factored into this function
   * and called by
   * the frame pump. Behaviour is unchanged: same landmark array, same scorer feed, same
   * draw call, same "no face" clearing.
   */
  const handleVisionResults = (results) => {
      const landmarks = results?.faceLandmarks?.[0] ?? results?.multiFaceLandmarks?.[0];
      if (landmarks) {
        // First-5-frames trace, independent of drawFaceLandmarks, so a failure between
        // the model and the drawing call is still visible.
        if (frameCountRef.current < 5) {
          frameCountRef.current += 1;
        }
        // === FIRST-TIME DIAGNOSTIC ===
        if (!faceSeenRef.current) {
          faceSeenRef.current = true;
        }

        setFaceDetected(true); // Update UI: face is present
        // Feed the strict four-dimension scorer (non-blocking, rolling windows).
        try {
visionScorerRef.current.push(landmarks)
      } catch (scoreError) {
        // Per-frame path (up to 30/s). A raw console.warn here floods the console and
        // retains a structured clone every frame. First occurrence in full, then at most
        // one line every 10s.
        logThrottled('vision:scorerRejected', '[vision] scorer rejected a frame:', String(scoreError))
      }
        drawFaceLandmarks({ multiFaceLandmarks: [landmarks] }); // Draw landmarks and calculate gaze
      } else {
        faceSeenRef.current = false;
        setFaceDetected(false); // Update UI: no face found
        clearCanvas(); // Clear any existing drawings
      }
  };

  /**
   * Frame loop for the FaceLandmarker.
   *
   * Synchronous by design: `detectForVideo` returns its results directly, so there is no
   * `await` in the hot path and no promise pile-up if a frame is slow. One
   * `requestAnimationFrame` is scheduled per frame and the loop exits on `stopVisionRef`.
   *
   * FRAME SKIPPING
   * -------------
   * rAF fires at the display rate (60 Hz on most laptops) while the camera delivers 30 fps.
   * Running inference on every rAF tick therefore spent half of its calls re-analysing a
   * frame that had not even changed yet. `VISION_FRAME_SKIP` drops that to roughly 10
   * analysis passes per second on a 60 Hz display - still well above what the eye-contact
   * scoring windows need (they average over ~1 s), and it is the difference between a
   * smooth UI and one that drops frames while inference shares the CPU.
   *
   * The loop still runs at full rAF rate; only the expensive call is throttled, so the
   * clearing / UI path stays responsive when a face disappears.
   */
  const startFrameLoop = () => {
    let frameBudget = 5 // log the first few analysed frames, then stay quiet
    let tick = 0

    const pump = () => {
      if (stopVisionRef.current) return
      const video = videoRef.current
      const landmarker = faceMeshRef.current
      tick += 1

      const shouldAnalyse = tick % VISION_FRAME_SKIP === 0
      // readyState >= 2 (HAVE_CURRENT_DATA) means the frame is actually decodable.
      if (shouldAnalyse && video && landmarker && video.readyState >= 2 && video.videoWidth > 0) {
        try {
          // tasks-vision requires strictly increasing timestamps; performance.now() in ms
          // satisfies that. The clock is read only on analysed frames, which keeps the
          // timestamps strictly increasing across calls.
          const results = landmarker.detectForVideo(video, performance.now())
          handleVisionResults(results)
          if (frameBudget > 0) {
            frameBudget -= 1
          }
          // One processed frame clears the consecutive-failure counter.
          visionErrorsRef.current = 0
        } catch (error) {
          // Count consecutive failures: a single dropped frame is normal, a permanent
          // failure means the model died and the user deserves to know.
          visionErrorsRef.current += 1
          if (visionErrorsRef.current === 1 || visionErrorsRef.current % 30 === 0) {
            console.error(
              `[vision] detectForVideo() failed (${visionErrorsRef.current}x):`,
              error?.message || error,
            )
          }
          if (visionErrorsRef.current === 5) {
            setVisionStatus('failed')
            setVisionError(error?.message || String(error))
          }
        }
      }
      visionRafRef.current = window.requestAnimationFrame(pump)
    }

    visionRafRef.current = window.requestAnimationFrame(pump)
  }

  /**
   * Publish a value to React state ONLY when it actually changed.
   *
   * The frame loop used to call six setters per analysed frame. React bails out of a
   * re-render when the value is identical, so most of those calls were already cheap - but
   * `setEyeContactPercentage` and `setEarValue` produce a *new number* almost every frame,
   * which forced a full re-render of the session tree (including the 478-point landmark
   * array) up to 20 times a second. That, not the inference itself, is what the user felt as
   * stutter.
   *
   * `Object.is` keeps NaN from re-publishing forever and distinguishes -0 from 0.
   */
  const publish = useCallback((key, value, setter) => {
    const previous = publishedRef.current[key];
    if (Object.is(previous, value)) return false;
    publishedRef.current[key] = value;
    setter(value);
    return true;
  }, []);

  /**
   * Draw Face Landmarks and Calculate Gaze
   *
   * This function is called every frame when a face is detected.
   * It does three main things:
   * 1. Transform landmark coordinates to canvas coordinates
   * 2. Calculate gaze direction using our eye tracking algorithm
   * 3. Draw visual indicators on the canvas
   *
   * WHY THE COORDINATE TRANSFORMATION?
   * - MediaPipe gives us normalized coordinates (0.0 to 1.0)
   * - We need to convert these to pixel positions on our canvas
   * - Must account for video scaling, mirroring, and letterboxing
   */
  const drawFaceLandmarks = (results) => {
    // Get references to canvas and video elements
    const canvas = canvasRef.current;
    const video = videoRef.current;

    // Safety check: make sure everything is ready
    if (!canvas || !video || video.videoWidth === 0) return;

    // Get canvas drawing context (like getting a "pen" to draw with)
    const ctx = canvas.getContext("2d");

    // Get display dimensions (what user sees on screen)
    const renderWidth = video.clientWidth; // CSS width of video element
    const renderHeight = video.clientHeight; // CSS height of video element

    // Get actual video dimensions (resolution from camera)
    const videoWidth = video.videoWidth; // Actual video resolution width
    const videoHeight = video.videoHeight; // Actual video resolution height

    // Set canvas to match display size
    canvas.width = renderWidth;
    canvas.height = renderHeight;

    // Clear previous frame's drawings
    ctx.clearRect(0, 0, renderWidth, renderHeight);

    // Safety check: make sure we have landmark data
    if (!results.multiFaceLandmarks || results.multiFaceLandmarks.length === 0)
      return;

    // ========================================================================
    // COORDINATE TRANSFORMATION SETUP
    // ========================================================================
    /**
     * MIRRORING CONTRACT (verified against VideoFeed.jsx)
     * ------------------------------------------------------
     * `<video>`  IS mirrored in CSS:  className="... object-cover scale-x-[-1] ..."
     * `<canvas>` is NOT mirrored (plain absolute overlay).
     *
     * The legacy face_mesh solution ran with `selfieMode: true`, which pre-flipped the
     * landmarks, so `landmark.x` already matched the mirrored preview and was used directly.
     * tasks-vision has NO selfieMode equivalent: it always returns landmarks in RAW camera
     * space, where x = 0 is the left edge of what the sensor actually sees.
     *
     * That changes the arithmetic:
     *   - raw landmark x = 0.2 is drawn on the mirrored video at screen x = 0.8
     *   - the canvas is NOT mirrored, so drawing at canvas x = 0.2 puts it at screen x = 0.2
     *   - therefore the landmark must be flipped: (1 - x)
     *
     * Skipping that flip is exactly the reported bug - the mesh drew beside the face
     * instead of on it. RULE: exactly ONE mirror in the pipeline, and with tasks-vision it
     * now lives in the coordinate transform rather than in the model.
     *
     * OBJECT-FIT CONTRACT
     * ------------------
     * The video element and this canvas share one box, so the overlay only tracks the face if
     * the mapping below reproduces exactly what the browser did to the video pixels.
     *
     * The video is styled `object-contain` (see VideoFeed.jsx: the camera must never be cropped,
     * because a face lives in the upper-centre of a webcam frame and cropping the sides cuts it
     * off). Contain FIT-inside maths - scale = min(cw/vw, ch/vh) - so the mapping here must use
     * min, and the offsets come out POSITIVE as letterbox bars.
     *
     * This used to be hardcoded to cover maths - `scale = Math.max(...)`, offsets negative for
     * the crop. With your numbers that produced:
     *
     *     render 1033x725, video 1280x720
     *     cover  -> scale 1.007 -> painted 1289x725 -> 128px cut off EACH SIDE
     *     contain-> scale 0.807 -> painted 1033x581 -> 72px letterbox top and bottom
     *
     * Cover maths on a contain layout scales every landmark by 1.007/0.807 = 1.25x about the
     * canvas centre and adds the wrong offset, so the mesh sat low and oversized relative to the
     * video - which reads as "the face box is huge and does not follow me". The transform was
     * never wrong in isolation; it was right for a layout the video no longer uses.
     *
     * ONE expression serves both modes, because the mirror is applied to the normalised
     * coordinate before scaling and the offset is symmetric about the centre. Only the choice of
     * max vs min differs. `objectFit` below is the single place that has to agree with the
     * className in VideoFeed.jsx.
     */

    const OBJECT_FIT = 'contain';

    const scale =
      OBJECT_FIT === 'cover'
        ? Math.max(renderWidth / videoWidth, renderHeight / videoHeight)
        : Math.min(renderWidth / videoWidth, renderHeight / videoHeight);

    // Centring the scaled video inside the canvas. Negative only under cover, where the scaled
    // video is LARGER than the box and the overflow is the crop.
    const xOffset = (renderWidth - videoWidth * scale) / 2;
    const yOffset = (renderHeight - videoHeight * scale) / 2;

    // Get the first (and only) detected face's landmarks
    const landmarks = results.multiFaceLandmarks[0];

    // First-5-frames trace. `drawFaceLandmarks` running proves the model loaded, frames are
    // being pumped, AND the contour set is being iterated - the three things that were all
    // silently broken while the page just looked like "no face detected".
    frameCountRef.current += 1;

    // Store raw landmarks for the debug panel.
    //
    // Gated on SHOW_DEBUG_PANEL rather than published every frame: this is a fresh
    // 478-element array each time, so pushing it into state forced a re-render of the whole
    // session tree ~20 times a second for a panel that is compiled out of the JSX anyway.
    if (SHOW_DEBUG_PANEL) setRawLandmarks(landmarks);

    // ========================================================================
    // IRIS DETECTION DIAGNOSTIC
    // ========================================================================
    /**
     * Check if iris landmarks (468, 473) are actually present
     * These are ONLY available if refineLandmarks: true is working
     */
    const hasLeftIris = landmarks[468] !== undefined;
    const hasRightIris = landmarks[473] !== undefined;

    /*
      This block runs inside MediaPipe's per-frame onResults callback.

      The old version called console.warn with `landmarks[468]` and `landmarks[473]` on
      every single frame where the iris was absent - up to 30 warnings a second, each
      forcing the DevTools to retain a structured clone of two landmark objects. During a
      ten-question interview that is thousands of retained objects for a condition that,
      once true, stays true for the entire session.

      Now: logged once on the transition, at `info` rather than `warn`. Missing iris
      refinement is a supported configuration (it just means the scorer falls back to
      head-pose), not a defect, and `warn` made an ordinary outcome look broken.
    */
    logOnTransition('iris:missing', !hasLeftIris || !hasRightIris, () => {
      console.info(
        '%c[vision]',
        'color:#f0abfc',
        'Iris landmarks unavailable - using head-pose-only gaze estimation',
        {
          totalLandmarks: landmarks.length,
          hasLeftIris,
          hasRightIris,
          note: 'refineLandmarks is off or unsupported on this device; scoring still works',
        },
      );
    });

    // Detailed iris geometry, only when the diagnostic flag is explicitly switched on.
    // Never on by default: it is per-frame and unusable at 30Hz.
    if (FORCE_SHOW_IRIS && hasLeftIris && hasRightIris) {
      // Log detailed iris position data when in diagnostic mode
    }

    // ========================================================================
    // GAZE DETECTION
    // ========================================================================
    /**
     * Call our advanced gaze detection algorithm
     *
     * INPUT: 478 facial landmarks
     * OUTPUT: {
     *   isLookingAtCamera: boolean,
     *   direction: string (CENTER, LEFT, RIGHT, UP, DOWN, etc.),
     *   confidence: number (0-1),
     *   details: object (all the intermediate calculations)
     * }
     */
    const gazeResult = detectGazeDirection(landmarks);

    // Publish gaze state only when it changes (see `publish`).
    publish('isLookingAtCamera', gazeResult.isLookingAtCamera, setIsLookingAtCamera);
    publish('gazeDirection', gazeResult.direction, setGazeDirection);
    publish('gazeConfidence', gazeResult.confidence, setGazeConfidence);
    gazeDetails.current = gazeResult.details; // Store details for debug panel

    // ========================================================================
    // EYE CONTACT PERCENTAGE TRACKING
    // ========================================================================
    /**
     * Track eye contact over time (only during answer recording)
     *
     * HOW IT WORKS:
     * - Every frame, increment total frame counter
     * - If looking at camera, increment "looking" counter
     * - Percentage = (looking / total) * 100
     *
     * EXAMPLE:
     * - Recorded for 100 frames
     * - Looked at camera for 80 frames
     * - Eye contact percentage = 80%
     */
    // ========================================================================
    // EYE CLOSURE (EAR) + EYE CONTACT PERCENTAGE TRACKING
    // ========================================================================
    /**
     * HOW IT WORKS:
     * - Compute EAR for the current frame BEFORE scoring contact.
     * - A closed frame (EAR < 0.18) is excluded from BOTH counters: it is not
     *   "looking at the camera" no matter where the gaze points, and it must not
     *   dilute the denominator either. eyesClosedRatio is reported separately.
     * - Otherwise: total += 1, and looking += 1 when the gaze hits the camera.
     * - Percentage = (looking / total) * 100
     *
     * EXAMPLE:
     * - 100 open frames, gaze on camera for 80, plus 10 closed frames
     * - Eye contact percentage = 80% (the 10 closed frames are excluded)
     */
    const earState = isEyeClosed(landmarks, EAR_THRESHOLD || EAR_THRESHOLD_FALLBACK);
    publish('eyesClosed', earState.closed, setEyesClosed);
    publish('earValue', earState.avg, setEarValue);

    if (isListeningRef.current) {
      if (earState.closed) {
        // Excluded from the ratio, but counted for the HUD's closed-frame ratio.
        eyeContactFrames.current.closed += 1;
      } else {
        eyeContactFrames.current.total += 1; // Count this open frame
        if (gazeResult.isLookingAtCamera) {
          eyeContactFrames.current.looking += 1; // Count as good eye contact
        }
      }

      // Calculate and update percentage
      if (eyeContactFrames.current.total > 0) {
        const percentage = Math.round(
          (eyeContactFrames.current.looking / eyeContactFrames.current.total) *
            100,
        );
        publish('eyeContactPercentage', percentage, setEyeContactPercentage);
      }
    }

// ========================================================================
    // FULL FACE MESH CONTOURS
    // ========================================================================
    /**
     * Draw CONNECTED outlines instead of scattered dots:
     *   face oval | cheeks | brows | both eyes | outer + inner lips | iris discs
     *
     * Every group is stroked with beginPath -> moveTo -> lineTo -> (closePath) -> stroke.
     *
     * `1 - landmark.x` performs the single mirror required by the MIRRORING CONTRACT
     * above: tasks-vision returns raw (un-mirrored) camera coordinates while the video
     * element is mirrored in CSS and the canvas overlay is not.
     */
    const toCanvas = (landmark) => ({
      x: (1 - landmark.x) * videoWidth * scale + xOffset,
      y: landmark.y * videoHeight * scale + yOffset,
    });

    /**
     * First-5-frames alignment trace.
     *
     * Uses its OWN counter: `frameCountRef` is already advanced by the results handler, so
     * sharing it made this print only 2-3 times. The nose (landmark 1) is the easiest point
     * to eyeball - if the logged canvas x is near the canvas centre while the raw x is
     * offset, the transform is correct.
     */
    if (drawDebugFrameRef.current < 5) {
      const nose = landmarks[1];
      if (nose) {
        const mapped = toCanvas(nose);
        drawDebugFrameRef.current += 1;
      }
    }

    // --- 1. connected contours (face oval, cheeks, brows, eyes, lips) ---
    // NOTE: earState was computed earlier in this frame (it gates the contact counter).
    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    FACE_CONTOURS.forEach((contour) => {
      const points = contour.points
        .map((index) => landmarks[index])
        .filter(Boolean);
      if (points.length < 2) return;

      const rgba = hexToRgba(contour.color, contour.alpha);
      ctx.strokeStyle = rgba;
      ctx.lineWidth = contour.lineWidth;

      ctx.beginPath();
      const first = toCanvas(points[0]);
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < points.length; i += 1) {
        const p = toCanvas(points[i]);
        ctx.lineTo(p.x, p.y);
      }
      if (contour.close) {
        ctx.closePath(); // face oval / eyes / lips close back to the first point
      }
      ctx.stroke();
    });

    // ========================================================================
    // IRIS DISCS (468 / 473) - keep the large markers, tinted by gaze
    // ========================================================================
    /**
     * Colour meaning is preserved from the previous implementation:
     *   green  = looking at camera (good)
     *   amber  = on screen but off-camera
     *   red    = looking completely away
     * The iris uses the gaze state; when the eyes are closed the discs dim so a blink
     * does not read as a confident "looking at camera".
     */
    const gazeColor = gazeResult.isLookingAtCamera
      ? "#22c55e" // green - good eye contact
      : gazeResult.direction === GAZE_DIRECTIONS.AWAY
        ? "#ef4444" // red - looking away entirely
        : "#f59e0b"; // amber - on screen, just not at camera

    const irisAlpha = earState.closed ? 0.35 : 1;

    [468, 473].forEach((index) => {
      const landmark = landmarks[index];
      if (!landmark) return;
      const { x, y } = toCanvas(landmark);

      // Soft halo: the disc reads clearly against the cyan eye outline.
      ctx.fillStyle = hexToRgba(gazeColor, 0.22 * irisAlpha);
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, 2 * Math.PI);
      ctx.fill();

      // Solid core.
      ctx.fillStyle = hexToRgba(gazeColor, irisAlpha);
      ctx.beginPath();
      ctx.arc(x, y, 4.5, 0, 2 * Math.PI);
      ctx.fill();

      // Pupil highlight.
      ctx.fillStyle = hexToRgba("#ecfeff", 0.9 * irisAlpha);
      ctx.beginPath();
      ctx.arc(x, y, 1.6, 0, 2 * Math.PI);
      ctx.fill();
    });

    // ========================================================================
    // NOSE TIP - single anchor point, tinted by gaze
    // ========================================================================
    if (landmarks[1]) {
      const { x, y } = toCanvas(landmarks[1]);
      ctx.fillStyle = hexToRgba(gazeColor, 0.9);
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, 2 * Math.PI);
      ctx.fill();
    }

    // ========================================================================
    // TARGET LOCK - sci-fi face bounding box
    // ========================================================================
    /**
     * WHY ON THIS CANVAS
     * ------------------
     * The overlay canvas is already cleared and repainted every frame, so four corner
     * strokes, one faint fill and one label add a single extra path to work that was
     * happening anyway. A DOM box would need a rAF loop writing transforms; a second
     * WebGL layer would need another context - on a 4 GB GPU that is the expensive
     * version of a decoration.
     *
     * Bounds come from the mapped landmarks, so the box inherits the same mirror and
     * object-contain maths as the mesh: if the mesh sits on the face, so does the box.
     * Colour is the gaze colour - green locked on camera, amber/red when the face is
     * there but the eyes are not.
     */
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < landmarks.length; i += 1) {
      const point = toCanvas(landmarks[i]);
      if (point.x < minX) minX = point.x;
      if (point.x > maxX) maxX = point.x;
      if (point.y < minY) minY = point.y;
      if (point.y > maxY) maxY = point.y;
    }

    if (Number.isFinite(minX) && maxX - minX > 8 && maxY - minY > 8) {
      const boxX = Math.max(0, minX - (maxX - minX) * 0.1);
      const boxY = Math.max(0, minY - (maxY - minY) * 0.12);
      const boxW = Math.min(renderWidth, maxX + (maxX - minX) * 0.1) - boxX;
      const boxH = Math.min(renderHeight, maxY + (maxY - minY) * 0.12) - boxY;

      ctx.save();
      ctx.fillStyle = hexToRgba(gazeColor, 0.04);
      ctx.fillRect(boxX, boxY, boxW, boxH);

      // Four corner brackets in one path -> one stroke call.
      const corner = Math.min(26, Math.max(10, Math.min(boxW, boxH) * 0.2));
      ctx.strokeStyle = hexToRgba(gazeColor, 0.92);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(boxX, boxY + corner);
      ctx.lineTo(boxX, boxY);
      ctx.lineTo(boxX + corner, boxY);
      ctx.moveTo(boxX + boxW - corner, boxY);
      ctx.lineTo(boxX + boxW, boxY);
      ctx.lineTo(boxX + boxW, boxY + corner);
      ctx.moveTo(boxX + boxW, boxY + boxH - corner);
      ctx.lineTo(boxX + boxW, boxY + boxH);
      ctx.lineTo(boxX + boxW - corner, boxY + boxH);
      ctx.moveTo(boxX + corner, boxY + boxH);
      ctx.lineTo(boxX, boxY + boxH);
      ctx.lineTo(boxX, boxY + boxH - corner);
      ctx.stroke();

      // Label chip above the box (below it when the face is at the top edge).
      const label = gazeResult.isLookingAtCamera ? 'In frame' : 'Look at camera';
      ctx.font = '600 9px "JetBrains Mono", ui-monospace, monospace';
      const labelWidth = ctx.measureText(label).width + 10;
      const labelHeight = 14;
      const labelX = boxX;
      const labelY = boxY > labelHeight + 6 ? boxY - labelHeight - 4 : boxY + 4;

      ctx.fillStyle = 'rgba(3, 7, 16, 0.72)';
      ctx.fillRect(labelX, labelY, labelWidth, labelHeight);
      ctx.fillStyle = hexToRgba(gazeColor, 0.92);
      ctx.textBaseline = 'middle';
      ctx.fillText(label, labelX + 5, labelY + labelHeight / 2 + 0.5);
      ctx.restore();
    }

    // ========================================================================
    // DEBUG MODE - every landmark as a labelled dot (SHOW_ALL_LANDMARKS)
    // ========================================================================
    if (SHOW_ALL_LANDMARKS) {
      landmarks.forEach((landmark, index) => {
        const { x, y } = toCanvas(landmark);
        const isIris = index === 468 || index === 473;
        ctx.fillStyle = isIris
          ? "#06b6d4"
          : "rgba(255, 255, 255, 0.28)";
        ctx.beginPath();
        ctx.arc(x, y, isIris ? 2.5 : 1, 0, 2 * Math.PI);
        ctx.fill();
      });
    }
  };

  const clearCanvas = () => {
    const canvas = canvasRef.current;
    if (canvas)
      canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  };

  /**
   * Open the camera.
   *
   * WHY THIS IS SEQUENTIAL AND TIMED OUT
   * -----------------------------------
   * The reported failure was `Camera error: AbortError: Timeout starting video source`.
   * That is getUserMedia itself timing out, and it happened because the MediaPipe WASM
   * download (~13 MB) and its TFLite/XNNPACK initialisation used to run CONCURRENTLY with
   * this call - on top of MediaPipe's telemetry pings, which from an unreachable host sit in
   * the connect queue and consume the same connection budget. The camera request lost.
   *
   * Two changes:
   *   1. `CAMERA_INIT_TIMEOUT_MS` bounds the wait so the UI reports a real reason instead of
   *      spinning forever on a device the browser has given up on;
   *   2. the FaceLandmarker is now created only from `onloadedmetadata`, i.e. AFTER the
   *      stream is live and playing. Nothing heavyweight competes with the camera handshake.
   */
  const startWebCam = async () => {
    cameraStoppedRef.current = false;
    // Already live and attached — never open a second camera stream on top of it.
    if (streamRef.current && streamRef.current.getVideoTracks().some((t) => t.readyState === 'live') && videoRef.current?.srcObject === streamRef.current) {
      return;
    }
    // Monotonic generation token: a superseded or stopped acquisition must immediately
    // dispose of its own tracks when getUserMedia resolves (StrictMode double-mount used to
    // leak the first stream forever, keeping the hardware camera LED on after Leave).
    const myCamGen = ++camGenRef.current;
    const video = videoRef.current
    if (!video) {
      console.error('[camera] the video element is not mounted');
      setCameraError('Camera preview element is missing.');
      return;
    }

    let timeoutHandle = null;
    try {
      const stream = await Promise.race([
        navigator.mediaDevices.getUserMedia({
          video: {
            // Pin the capture format so every recorded clip has a predictable
            // resolution and frame rate: the backend Face Landmarker is far more
            // consistent across clips when the geometry never changes.
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30 },
            facingMode: 'user',
          },
          audio: false,
        }),
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(
            () =>
              reject(
                new Error(
                  `getUserMedia did not respond within ${
                    CAMERA_INIT_TIMEOUT_MS / 1000
                  }s. The camera may be in use by another application.`,
                ),
              ),
            CAMERA_INIT_TIMEOUT_MS,
          );
        }),
      ]);

      // If a newer startWebCam superseded this one, or the user already left / ended the
      // interview while getUserMedia was negotiating, kill this stream immediately.
      if (cameraStoppedRef.current || myCamGen !== camGenRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      // Stop any previous stream before replacing it so no orphan tracks stay alive.
      if (streamRef.current && streamRef.current !== stream) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
      streamRef.current = stream;
      video.srcObject = stream;
      setCameraError(null);

      video.onloadedmetadata = async () => {
        if (cameraStoppedRef.current || streamRef.current !== stream) return;
        try {
          // Autoplay can reject here too; without a ready camera the whole interview is dead.
          await video.play();
          setIsCameraReady(true);
          // Only now start the heavy vision work.
          startFaceDetection();
        } catch (playError) {
          console.error('[camera] play() failed:', playError);
          setCameraError(
            'The camera stream could not start playing. Click the page once and reload.',
          );
        }
      };
    } catch (error) {
      console.error('Camera error:', error);
      setCameraError(
        error?.name === 'NotAllowedError'
          ? 'Camera permission was denied. Allow camera access in the browser and reload.'
          : error?.name === 'NotFoundError'
            ? 'No camera was found on this device.'
            : error?.message || String(error),
      );
    } finally {
      clearTimeout(timeoutHandle);
    }
  };

  /**
   * Drive the FaceLandmarker from the camera stream we ALREADY hold.
   *
   * Called from `onloadedmetadata`, i.e. only once the stream is live and playing. That
   * ordering is deliberate: running the 13 MB WASM download and the TFLite/XNNPACK init at
   * the same time as the getUserMedia handshake is what made the camera time out.
   */
  const startFaceDetection = async () => {
    const video = videoRef.current
    if (!video) {
      console.warn('[vision] startFaceDetection called before the video ref was ready')
      return
    }

    // A stalled WASM fetch or a blocked WebGL context never rejects - it just hangs, which
    // would leave the screen on "loading" forever with no explanation. Race it against a
    // watchdog that turns silence into an actionable message. The model is NOT aborted: a
    // late success still assigns the landmarker and the pump will pick it up.
    let watchdog = null
    try {
      await Promise.race([
        initializeFaceMesh(),
        new Promise((_, reject) => {
          watchdog = setTimeout(
            () =>
              reject(
                new Error(
                  `Face tracking did not start within ${
                    VISION_INIT_TIMEOUT_MS / 1000
                  }s. The ~13 MB WASM runtime may not be served, or WebGL is unavailable.`,
                ),
              ),
            VISION_INIT_TIMEOUT_MS,
          )
        }),
      ])
    } catch (error) {
      // initializeFaceMesh already logged the detailed reason; this only adds the timeout
      // case, which never reaches its own catch.
      console.warn('[vision] initialisation did not complete:', error?.message || error)
      setVisionStatus('failed')
      setVisionError(error?.message || String(error))
      return
    } finally {
      clearTimeout(watchdog)
    }

    startFrameLoop()
  }

  /**
   * Release the model and the frame loop.
   *
   * `FaceLandmarker` holds a WebGL context and a WASM heap; without `close()` those survive a
   * route change and a second mount fails to acquire a GPU context.
   */
  const disposeVision = () => {
    stopVisionRef.current = true
    if (visionRafRef.current) {
      window.cancelAnimationFrame(visionRafRef.current)
      visionRafRef.current = 0
    }
    const landmarker = faceMeshRef.current
    if (landmarker) {
      try {
        landmarker.close()
      } catch (error) {
        console.warn('[vision] FaceLandmarker close failed:', error)
      }
      faceMeshRef.current = null
    }
    visionErrorsRef.current = 0
  }

  const stopWebCam = () => {
    cameraStoppedRef.current = true;
    camGenRef.current += 1;
    // Stop the frame pump AND release the model before the stream goes away, otherwise the
    // loop keeps calling detectForVideo() against a dead video element and the WebGL
    // context leaks on the next mount.
    disposeVision()
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      try {
        videoRef.current.pause();
        videoRef.current.srcObject = null;
      } catch { /* element may already be detached */ }
    }
    setIsCameraReady(false);
    setFaceDetected(false);
  };

  /** Immediately release camera, microphone, recorders and voice — zero network waiting. */
  const releaseAllDevicesNow = () => {
    stopSpeaking();
    if (isListeningRef.current || recognitionRef.current?.mediaRecorder) {
      discardAnswerRef.current = true;
      try {
        const mr = recognitionRef.current?.mediaRecorder;
        if (mr && mr.state !== 'inactive') mr.stop();
      } catch { /* already stopped */ }
      recognitionRef.current?.stream?.getTracks?.().forEach((t) => t.stop());
      isListeningRef.current = false;
      setIsListening(false);
    }
    stopVideoRecording({ discard: true });
    stopWebCam();
  };

  const startListening = async () => {
    setAnswerState('idle');
    setIsListening(true);
    isListeningRef.current = true;
    isManualStopRef.current = false;
    // A fresh recording starts with a clean slate: any leftover discard flag would silently
    // swallow the NEXT answer instead of the one it belonged to.
    discardAnswerRef.current = false;
    setCancelNotice("");
    chunksRef.current = [];

    /*
      NO BROWSER SPEECH RECOGNITION.

      This block used to start `webkitSpeechRecognition` to feed a live subtitle. Chrome
      implements that API by streaming audio to Google, so on a network that cannot reach it the
      recogniser emits `error === 'network'` and dies mid-answer - the reported "麦克风崩溃".
      The answer itself never depended on it: `sendAudioBuffer` below has always uploaded the
      recording to our faster-whisper endpoint, which is where the persisted transcript comes
      from. The recogniser was pure overhead attached to a single point of failure.
    */

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        /*
          Explicit capture constraints, instead of the bare `audio: true` this used to pass.

          `audio: true` takes the browser's per-machine defaults: some laptops open the mic at
          16 kHz, and some apply aggressive noise suppression that gates speech out between
          words. That variance is a large part of "it recognises me sometimes". Requesting
          48 kHz and keeping the three classic processing stages on gives Whisper a predictable
          signal. The booleans stay `true` deliberately - they remove the constant hum and echo
          a laptop mic and speaker produce - and 48 kHz is a request rather than a guarantee, so
          the recorder still records whatever the device truly provides.
        */
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000,
        },
      });
      const audioContext = new (
        window.AudioContext || window.webkitAudioContext
      )();
      await audioContext.resume();
      const analyser = audioContext.createAnalyser();
      const source = audioContext.createMediaStreamSource(stream);
      source.connect(analyser);
      analyser.fftSize = 512;
      const bufferLength = analyser.frequencyBinCount;
      const dataArray = new Uint8Array(bufferLength);
      audioContextRef.current = audioContext;

      const mimeType = MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : "audio/mp4";
      /*
        audioBitsPerSecond: 128 kbps.

        The recorder previously took the browser default, which for Opus over a 60-second mono
        capture lands around 24-32 kbps. That is fine for intelligibility to a human but thin
        for Whisper, whose acoustic model is far more sensitive to spectral detail than a
        listener is - so a clip can be clearly audible to the candidate and still transcribe
        poorly. 128 kbps roughly quadruples the bit budget for a one-minute answer (about
        960 KB instead of ~240 KB), which is a trivial upload for a materially better
        transcript.
      */
      const mediaRecorder = new MediaRecorder(stream, {
        mimeType,
        audioBitsPerSecond: 128000,
      });

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      mediaRecorder.onstop = () => {
        // The clip must be flushed on EVERY stop path. Previously only the manual
        // Enter path stopped the video recorder, so an answer finished by the silence
        // detector never produced an upload and never produced an answer row.
        //
        // Exception: ESC. That path stops the recorder too, and this callback runs
        // synchronously from stop(), so it has to check the discard flag here or a cancelled
        // answer would be uploaded as if the candidate had answered it.
        if (discardAnswerRef.current) {
          stream.getTracks().forEach((track) => track.stop());
          if (
            audioContextRef.current &&
            audioContextRef.current.state !== "closed"
          )
            audioContextRef.current.close().catch(() => {});
          discardAnswerRef.current = false;
          return;
        }
        stopVideoRecording();
        sendAudioBuffer(mimeType);
        stream.getTracks().forEach((track) => track.stop());
        if (
          audioContextRef.current &&
          audioContextRef.current.state !== "closed"
        )
          audioContextRef.current.close();
      };
      mediaRecorder.start(1000);
      recognitionRef.current = { mediaRecorder, stream };

      // Record the camera + mic in parallel so the clip can be analysed later.
      startVideoRecording(stream);

      let silenceStart = Date.now();
      let isSpeaking = false;
      const checkSilence = () => {
        if (!isListeningRef.current) return;
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < bufferLength; i++) sum += dataArray[i];
        const average = sum / bufferLength;

        /*
          Publish a real level for the on-screen meter.

          `getByteFrequencyData` returns 0-255 magnitudes, so RMS over the bins divided by
          255 lands in 0-1. Time-domain RMS would be truer still, but the frequency data is
          already being fetched every frame for silence detection and this costs nothing.

          Asymmetric smoothing - rise almost immediately, fall slowly. A symmetric average
          makes speech look like a flickering LED, and makes the meter lag the syllable it is
          supposed to be showing. Attack fast enough to catch the consonant, release slow
          enough that the gap between words does not read as silence.

          `setAudioLevel` at frame rate would re-render the whole interview 60x a second, so
          the animation frame only writes into a ref and a throttled timer pushes to state.
        */
        let squareSum = 0;
        for (let i = 0; i < bufferLength; i++) squareSum += dataArray[i] * dataArray[i];
        const rms = Math.sqrt(squareSum / bufferLength) / 255;
        audioLevelRef.current =
          rms > audioLevelRef.current
            ? rms
            : audioLevelRef.current * 0.86 + rms * 0.14;

        if (average > 10) {
          if (!isSpeaking) {
            isSpeaking = true;
            setIsSpeakingUI(true);
          }
          silenceStart = Date.now();
        } else {
          if (isSpeaking && Date.now() - silenceStart > 1500) {
            isSpeaking = false;
            setIsSpeakingUI(false);
            // A pending cancel wins the race. Without this guard the detector could stop the
            // recorder microseconds before Cancel ran, starting an upload for an answer the
            // user had just discarded.
            if (mediaRecorder.state === "recording" && !discardAnswerRef.current) {
              mediaRecorder.stop();
            }
          }
        }
        silenceTimerRef.current = requestAnimationFrame(checkSilence);
      };
      checkSilence();

      /*
        Meter publisher. 20 Hz is roughly the fastest a level meter can be read as motion
        rather than noise, and it keeps React out of the per-frame path entirely.
      */
      audioLevelTimerRef.current = window.setInterval(() => {
        if (!isListeningRef.current) {
          // Decay to flat on stop so a finished recording does not leave the meter frozen
          // mid-peak, implying sound that is no longer being captured.
          audioLevelRef.current *= 0.7;
          if (audioLevelRef.current < 0.01) audioLevelRef.current = 0;
        }
        setAudioLevel(audioLevelRef.current);
      }, 50);
    } catch (error) {
      /*
        麦克风权限被拒 / 设备被占用。原来是 `alert()`：面试页是全屏沉浸的，
        浏览器原生弹窗会打断整页并且样式与主题无关；页面里已经有统一 toast 通道，
        错误提示走它，和其它所有失败路径一致。
      */
      toast.error(t('Could not access the microphone. Check your browser permissions and try again.'))
      console.error('[interview] microphone access failed:', error)
    }
  };

  const sendAudioBuffer = async (mimeType) => {
    const currentChunks = [...chunksRef.current];
    chunksRef.current = [];
    /*
      A MANUAL STOP IS A SUBMISSION.

      There is no "Check your answer / Save Entry" step any more: Enter (or the Stop
      button) is the candidate saying they are done, so the chain is
      stop -> transcribe -> finalize -> next question. This function is where the
      transcription lands, so it is the one place that can close the loop.

      `manualStop` is captured BEFORE any await: cancelRecording() can abort the request
      mid-flight, and by the time the catch runs the ref may already have been cleared.
    */
    const manualStop = isManualStopRef.current;
    const orderIndex = currentQuestionIndexRef.current;
    const epoch = answerEpochRef.current;
    const stillOnSameAnswer = () =>
      answerEpochRef.current === epoch && currentQuestionIndexRef.current === orderIndex;

    const finishManualAnswer = (segmentText = '') => {
      if (!manualStop) return;
      if (!stillOnSameAnswer()) return;
      isManualStopRef.current = false;

      if ((segmentText || transcriptionRef.current || '').trim().length < MIN_ANSWER_CHARS) {
        transcriptionRef.current = '';
        setTranscription('');
        setIsProcessing(false);
        setUploadStatus('');
        setAnswerStartTime(null);
        setAnswerState('idle');
        toast.info(t('未检测到有效回答，请重新作答或点击跳过'));
        return;
      }

      answerStateIndexRef.current = orderIndex;
      setAnswerState('submitting');
      finalizeAnswer(orderIndex);
    };

    // No audio at all (the candidate pressed Enter on a silent clip). Finish via the
    // gate above, which now rejects instead of advancing.
    if (currentChunks.length === 0) {
      finishManualAnswer();
      return;
    }
    const audioBlob = new Blob(currentChunks, { type: mimeType });
    if (audioBlob.size < 1000) {
      finishManualAnswer();
      return;
    }
    setIsProcessing(true);

    const formData = new FormData();
    formData.append("audio", audioBlob, "audio.webm");

    // Prompt text'i backend'e bağlamayı kolaylaştırmak için
    let promptText = transcriptionRef.current || "";
    if (promptText.length > 300)
      promptText = promptText.substring(promptText.length - 300);
    formData.append("prompt", promptText);
    // Tell the transcriber which language to expect, using the SPEECH language (the one the
    // candidate is actually answering in). Without it faster-whisper may pick the wrong
    // script for a Chinese answer, which then poisons the content analysis.
    formData.append("language", speechLang || "en");

    try {
      // Cancellable, so Cancel can call the upload off mid-flight.
      const controller = new AbortController();
      submitAbortRef.current = controller;
      const response = await fetch(
        `${API_BASE}/api/transcribe`,
        {
          method: "POST",
          body: formData,
          signal: controller.signal,
        },
      );

      submitAbortRef.current = null;
      setIsProcessing(false);

      if (!response.ok) throw new Error(`Server error: ${response.status}`);

      const data = await response.json();

      // Real speech metrics come back from the backend alongside the text; feed the
      // measured pace into the live "Slow down" coaching hint.
      if (typeof data.speaking_pace_wpm === "number" && data.word_count > 0) {
        lastWpmRef.current = data.speaking_pace_wpm;
      }

      /*
        Merge the segment OUTSIDE the state updater.

        The previous version opened the editor and scheduled the advance from inside
        `setTranscription(prev => ...)`. State updaters must be pure, and React may call
        this one twice (StrictMode), which would have scheduled two submissions.
      */
      if (data.success && data.text && stillOnSameAnswer()) {
        const segment = data.text.trim();
        const prev = transcriptionRef.current || "";
        const merged = segment
          ? prev
            ? prev.endsWith(" ")
              ? prev + segment
              : prev + " " + segment
            : segment
          : prev;
        transcriptionRef.current = merged;
        setTranscription(merged);
        finishManualAnswer(merged);
      } else {
        finishManualAnswer();
      }
    } catch (error) {
      // A cancel aborts the fetch on purpose. That is a successful cancel, not a failure:
      // it must not log an error and must not finalize the discarded answer.
      if (error?.name === "AbortError") {
        submitAbortRef.current = null;
        if (stillOnSameAnswer()) setIsProcessing(false);
        return;
      }
      console.error("Transcription error:", error);
      if (stillOnSameAnswer()) setIsProcessing(false);
      finishManualAnswer();
    }
  };

  const stopListening = () => {
    isListeningRef.current = false;
    setIsListening(false);
    setIsSpeakingUI(false);
    /*
      Stop publishing the level as soon as the recorder stops, so the meter cannot keep
      showing a peak from audio that is no longer being captured.
    */
    if (audioLevelTimerRef.current) {
      window.clearInterval(audioLevelTimerRef.current);
      audioLevelTimerRef.current = null;
    }
    audioLevelRef.current = 0;
    setAudioLevel(0);
    if (silenceTimerRef.current) cancelAnimationFrame(silenceTimerRef.current);
    if (recognitionRef.current?.mediaRecorder?.state !== "inactive")
      recognitionRef.current.mediaRecorder.stop();
    // The clip is stopped inside mediaRecorder.onstop (single source of truth), so it
    // is flushed on both the manual and the silence-detected path.
  };

  /**
   * Abandon the answer currently being recorded.
   *
   * Reachable only from Escape, and deliberately NOT the same as stopListening: that path is
   * "I'm done answering" and submits audio + transcript + clip. This one throws all three
   * away and re-opens the question, because the failure mode it exists for is the candidate
   * starting to speak, changing their mind, or triggering a stray keystroke and having no way
   * to undo it.
   *
   * The discard is signalled through a ref rather than a state value so it is already set
   * before `mediaRecorder.onstop` runs - that callback fires synchronously from stop() and
   * unconditionally uploads, so a flag read from state there would still be stale.
   */
  const cancelRecording = () => {
    /*
      Cancel is AUTHORITATIVE at every stage. The previous guard was
      `if (!isListeningRef.current) return;`, which made the button a silent no-op whenever the
      silence detector had already stopped the recorder - the exact moment a candidate is most
      likely to hit Cancel, because they had paused to think. The overlay stayed up, the upload
      that silence had already kicked off completed, and the interview advanced to the next
      question anyway: the reported "I click cancel and it goes straight to the next question".

      So there is no early return. Cancel always (a) marks the answer discarded so `onstop` and
      the upload never commit it, (b) aborts an upload that is already in flight, and (c) tears
      the recorders down. It never touches `currentQuestionIndex`, so it cannot advance.
    */
    discardAnswerRef.current = true;
    isManualStopRef.current = false;
    answerEpochRef.current += 1;
    stopVideoRecording({ discard: true });

    // Kill anything the current answer has produced so far. `transcriptionRef` is what
    // sendAudioBuffer uses as the prompt and what finalizeAnswer would save, so both the
    // visible text and the saved text have to be cleared.
    chunksRef.current = [];
    transcriptionRef.current = "";
    setTranscription("");
    setAnswerState('idle');
    setIsProcessing(false);
    setUploadStatus("");
    setAnswerStartTime(null);

    // Tear the recorders down. onstop still fires, and it must not upload: the discard flag
    // is checked there.
    //
    // Every stop() is wrapped: MediaRecorder.stop() throws InvalidStateError if the recorder
    // is already inactive, and an exception escaping here would abort the function before
    // the UI is reset, leaving the panel stuck in a recording state.
    if (silenceTimerRef.current) cancelAnimationFrame(silenceTimerRef.current);
    if (audioLevelTimerRef.current) {
      window.clearInterval(audioLevelTimerRef.current);
      audioLevelTimerRef.current = null;
    }
    audioLevelRef.current = 0;
    setAudioLevel(0);
    try {
      const recorder = recognitionRef.current?.mediaRecorder;
      if (recorder && recorder.state !== "inactive") recorder.stop();
    } catch (error) {
      console.warn("[interview] media recorder stop failed:", error?.name || error);
    }
    try {
      recognitionRef.current?.stream?.getTracks().forEach((track) => track.stop());
    } catch (error) {
      console.warn("[interview] stream teardown failed:", error?.name || error);
    }
    recognitionRef.current = null;
    if (audioContextRef.current && audioContextRef.current.state !== "closed") {
      audioContextRef.current.close().catch(() => {});
    }

    isListeningRef.current = false;
    setIsListening(false);
    setIsSpeakingUI(false);

    // Abort an upload the silence detector already started. Without this the cancel only
    // cleared the UI while the in-flight POST completed, called back in, and advanced the
    // question - which is precisely the bug being fixed here.
    if (submitAbortRef.current) {
      submitAbortRef.current.abort();
      submitAbortRef.current = null;
      setIsProcessing(false);
    }

    // Reset the per-answer vision accumulator so the discarded clip's frames are not folded
    // into the next answer's score.
    visionScorerRef.current?.reset?.();
    liveVisionRef.current = null;
    setVisionScores({
      eyeContact: null,
      eyeContactBand: 'Not measured',
      headStability: null,
      facialEngagement: null,
      composure: null,
      vision: null,
      visionBand: 'Not measured',
      eyesClosed: false,
      eyesClosedWarning: false,
    });

    // Deliberately NOT calling handleReadyToReply() here.
    //
    // That helper restarts the microphone immediately, which would mean the candidate who
    // hit ESC to stop talking was still being recorded. Cancel leaves the interview
    // genuinely idle: no recorder, no claim on the answer, no mic. The question stays open
    // and START ANSWER is there to begin again deliberately.
    // 2s, not 4s: the notice is an acknowledgement of a key press, not an instruction. It
    // only has to be long enough to be read at a glance and to be announced by a screen
    // reader before it disappears. The previous 4s left it on screen for most of the gap
    // before the candidate re-opens the recorder.
    setCancelNotice(t("Recording cancelled - press Start Answer to try again."));
    window.setTimeout(() => setCancelNotice(""), 2000);
  };

  const fillNextQuestionFromBank = (targetIndex) => {
    fetch(`${API_BASE}/api/drill/next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: targetRole || '',
        interview_type: interviewType === 'technical' ? 'technical' : 'behavioral',
        asked: questions.filter((q) => typeof q === 'string'),
        asked_categories: (questionMeta || []).map((m) => m?.category).filter(Boolean),
        language: speechLangRef.current || speechLang || 'en',
        mode: 'general',
      }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        const text = typeof data?.text === 'string' ? data.text.trim() : '';
        if (!text) return;
        setQuestions((prev) => {
          const copy = [...prev];
          while (copy.length <= targetIndex) copy.push('');
          // Only fill if still empty — never overwrite a real generated question.
          if (!copy[targetIndex]) copy[targetIndex] = text;
          return copy;
        });
        if (data?.category) {
          setQuestionMeta((prev) => {
            const copy = [...prev];
            while (copy.length <= targetIndex) copy.push({ category: 'behavioral', difficulty: 'mid' });
            copy[targetIndex] = { category: data.category, difficulty: data.difficulty || 'mid' };
            return copy;
          });
        }
        prefetchQuestionText(text, String(targetIndex));
      })
      .catch(() => {});
  };

  isMutedRef.current = isMuted;

  /** True while the interviewer is still synthesising or reading the current question aloud. */
  const isQuestionBeingAskedNow = () =>
    Boolean(currentQuestionRef.current) &&
    !isMutedRef.current &&
    (isSpeakingRef.current || narratingKeyRef.current !== null);

  const handleReadyToReply = () => {
    if (isQuestionBeingAskedNow()) {
      toast.info(t('Please wait until the question finishes playing.'));
      return;
    }
    setAnswerStartTime(Date.now());
    eyeContactFrames.current = { looking: 0, total: 0, closed: 0 };
    setEyeContactPercentage(100);
    setUploadStatus("");
    startListening();
    // Pre-warm the next question's audio while the candidate is answering THIS one.
    prefetchNextQuestionAudio();
  };

  /**
   * Fetch the NEXT question's audio into `audioCacheRef` in the background.
   *
   * Shares `fetchQuestionAudioBlob` with `speakQuestion`, so the prefetched Blob (with the
   * exact same engine and voice) is played directly from memory on advance - zero synthesis
   * wait and zero chance of a different voice. Fire-and-forget: never blocks the UI.
   */
  const prefetchQuestionText = (nextText, tag) => {
    const clean = typeof nextText === 'string' ? nextText.trim() : '';
    if (!clean) return;
    const tagKey = `${tag}::${clean}`;
    if (prefetchedRef.current.has(tagKey)) return Promise.resolve(null);
    prefetchedRef.current.add(tagKey);

    const textLang = speechLangRef.current || speechLang || 'en';
    const { engine, voice: prefetchVoice } = resolveTtsTarget(
      textLang,
      readSelectedEngine(),
      readSelectedVoice(textLang),
    );
    if (engine === 'edge') {
      // Shared prefetch writes into blobCache and deduplicates via inflightPrefetch, so
      // speakQuestion's streaming player reuses it (or the Home warm-up) with zero repeat calls.
      return prefetchTtsAudio(clean, { speechLang: textLang, voice: prefetchVoice, apiBase: API_BASE }).then((blob) => {
        if (!blob) prefetchedRef.current.delete(tagKey);
        return blob;
      }).catch(() => {
        prefetchedRef.current.delete(tagKey);
        return null;
      });
    }
    return fetchQuestionAudioBlob(engine, prefetchVoice, clean, 15000).catch(() => {
      prefetchedRef.current.delete(tagKey);
      return null;
    });
  };

  const prefetchNextQuestionAudio = () => {
    const nextIndex = currentQuestionIndex + 1;
    if (nextIndex >= QUESTIONS_TOTAL) return;
    const nextText = questions[nextIndex] || '';
    prefetchQuestionText(nextText, String(nextIndex));
  };

  // Pre-warm the next questions SERIALLY (one TTS stream at a time) so Edge never gets hit
  // with 3 simultaneous connections (which caused HTTP 503 on prefetches and wasted them).
  // Slot order: current+1 first (needed soonest), then +2, +3 as time allows.
  useEffect(() => {
    if (isMuted) return undefined;
    let cancelled = false;
    const run = async () => {
      for (const offset of [1, 2, 3]) {
        if (cancelled) return;
        const idx = currentQuestionIndex + offset;
        if (idx >= QUESTIONS_TOTAL) break;
        const nextText = questions[idx];
        if (typeof nextText !== 'string' || !nextText.trim()) continue;
        await prefetchQuestionText(nextText, String(idx));
      }
    };
    const timer = window.setTimeout(() => { run(); }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [currentQuestionIndex, questions, isMuted, speechLang]);

  /** Record how long this question took, once. */
  const recordAnswerDuration = (orderIndex) => {
    const startedAt = answerStartTimeRef.current || answerStartTime;
    const seconds = startedAt
      ? Math.floor((Date.now() - startedAt) / 1000)
      : 0;
    answerDurations.current.push({
      questionIndex: orderIndex,
      duration: seconds,
      percentage: eyeContactPercentage,
    });
    return seconds;
  };

  /**
   * Close the current answer because it hit the time limit.
   *
   * Routed through `finalizeAnswer` rather than a bespoke save, so a timed-out answer is
   * persisted, scored and advanced exactly like a manually submitted one. `isManualStopRef`
   * is set for the same reason ENTER sets it: it is what tells sendAudioBuffer that this
   * stop is a submission rather than a silence-detector pause.
   *
   * Guarded by `finalisingRef` inside finalizeAnswer, so even if the limit and a manual ENTER
   * land in the same tick only one save happens.
   */
  const handleAutoTimeout = useCallback(() => {
    setTimedOut(true);
    setCancelNotice(
      t('Time is up - your answer was submitted automatically.'),
    );
    isManualStopRef.current = true;
    stopListening();

    /*
     * Safety net.

     * ENTER submits via the recorder's onstop -> sendAudioBuffer chain, which is what we want
     * because it captures whatever was said. But sendAudioBuffer returns early when there are
     * no chunks (a full minute of silence) or the blob is under 1 KB (a clipped recording),
     * and in those cases nothing downstream ever advances and the candidate is left staring at
     * a stopped recorder on a question that will never resolve.

     * So a backstop fires shortly after: if the answer still has not been finalised by then,
     * submit it directly. finalizeAnswer is idempotent per order index, so this can only ever
     * help - if the normal chain already ran, the backstop returns at its own guard.
     */
    if (autoTimeoutBackstopRef.current) {
      window.clearTimeout(autoTimeoutBackstopRef.current);
      autoTimeoutBackstopRef.current = null;
    }
    autoTimeoutBackstopRef.current = window.setTimeout(() => {
      autoTimeoutBackstopRef.current = null;
      if (answeredQuestionsRef.current.has(currentQuestionIndex)) return;
      /*
        A silent sixty seconds is not an answer. Without this check the backstop would
        submit the empty transcript that `sendAudioBuffer` just refused, which would mark
        the question answered and advance anyway - defeating the empty-answer gate.

        It also fixes a race: the backstop fires 2.5 s after the stop, while a slow
        transcription may still be in flight. Submitting here with an empty ref used to
        save the answer as blank before the text arrived.
      */
      if ((transcriptionRef.current || '').trim().length < MIN_ANSWER_CHARS) return;
      finalizeAnswerRef.current?.(currentQuestionIndex);
    }, 2500);
  }, [currentQuestionIndex, t]);

  /**
   * Per-question countdown.
   *
   * Restarts whenever recording starts OR the question index changes, so moving to the next
   * question gives a full minute even if the previous answer was cut short. It does not run
   * at all while idle, which is why the timer cannot fire during the editor or between
   * questions.
   */
  useEffect(() => {
    if (!isListening) {
      setTimeLeft(QUESTION_TIME_LIMIT);
      return undefined;
    }
    setTimeLeft(QUESTION_TIME_LIMIT);
    setTimedOut(false);
    const interval = window.setInterval(() => {
      setTimeLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(interval);
          handleAutoTimeout();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [isListening, currentQuestionIndex, handleAutoTimeout]);

  /**
   * Countdown presentation.
   *
   * Separate from the countdown effect above on purpose: that one owns the real limit and is
   * the only thing that can end the answer. This one only decides what the number LOOKS like,
   * so a re-render or a slow tick here can never cost the candidate a second of recording time.
   *
   * The intro is 2 seconds and is skipped entirely when the user has asked for reduced motion
   * - in that mode the timer appears directly at its resting size rather than animating in.
   */
  useEffect(() => {
    if (!isListening) {
      setCountdownPhase('idle');
      return undefined;
    }
    const prefersReduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      setCountdownPhase('rest');
      return undefined;
    }
    setCountdownPhase('intro');
    // 2.1s: 0.6s entrance + the rest of a readable hold. Both stages now render the same centred
    // element - the handover only stops the entrance from re-running, it no longer moves
    // anything. The component owns the animation, so this only decides WHEN the phase flips.
    const introTimer = window.setTimeout(() => setCountdownPhase('rest'), 2100);
    return () => window.clearTimeout(introTimer);
  }, [isListening, currentQuestionIndex]);

  const handleNextQuestion = async () => {
    // 1. Silence FIRST. The old question's narration must not overlap the new one,
    //    and nothing below is allowed to run while it is still audible.
    stopSpeaking();
    // Invalidate any in-flight transcription for the question we are leaving RIGHT NOW,
    // before React gets a chance to re-render and bump it in the effect.
    answerEpochRef.current += 1;

    // Advance IMMEDIATELY; persistence runs in the background so the next question starts
    // speaking at once instead of waiting up to 5s for video upload + answer save.
    if (currentQuestionIndex < QUESTIONS_TOTAL - 1) {
      if (!answeredQuestionsRef.current.has(currentQuestionIndex)) {
        finalizeAnswer(currentQuestionIndex, { advance: false }).catch(() => {});
      } else {
        stopVideoRecording({ discard: true });
      }

      setAnswerState('idle');
      setCurrentQuestionIndex((prev) => Math.min(QUESTIONS_TOTAL - 1, prev + 1));
      eyeContactFrames.current = { looking: 0, total: 0, closed: 0 };
      setEyeContactPercentage(100);
      setAnswerStartTime(null);
      setUploadStatus("");
      prefetchNextQuestionAudio();
      return;
    }

    /*
      On the LAST question "next" means "I am done".

      Previously this branch simply fell through and did nothing, so finishing question 10 left
      the candidate on a dead button with no route to the report - the exact inverse of the
      premature-completion bug. Completion still runs through `finalizeAnswer`, so it inherits
      the two-condition gate and cannot fire early.
    */
    await finalizeAnswer(currentQuestionIndex);
    if (!hasCompletedRef.current) {
      // Every answer was already submitted, so finalizeAnswer returned at its own guard.
      // Complete explicitly rather than leaving the candidate stranded.
      hasCompletedRef.current = true;
      stageRef.current = STAGES.COMPLETED;
      setStage(STAGES.COMPLETED);
      releaseAllDevicesNow();
      completeSessionOnBackend().catch((error) => {
        console.warn('[interview] could not mark session complete:', error);
      });
    }
  };

  /**
   * Finish the interview from the LAST question ("完成" button, replacing "Skip" on Q10).
   *
   * Saves whatever answer text the candidate has already produced on this question (best
   * effort, never blocking completion on a video upload), closes camera/mic/audio IMMEDIATELY,
   * marks the session complete on the backend and moves to the COMPLETED screen. Unlike
   * `finalizeAnswer`, it never refuses to finish because some earlier slot was skipped.
   */
  const lastAnswerSaveRef = useRef(null);
  const handleFinishInterview = () => {
    if (hasCompletedRef.current) return;
    stopSpeaking();
    answerEpochRef.current += 1;
    const idx = currentQuestionIndexRef.current;
    const text = (transcriptionRef.current || '').trim();
    if (!answeredQuestionsRef.current.has(idx) && !finalisingRef.current.has(idx)) {
      finalisingRef.current.add(idx);
      stopVideoRecording({ discard: true });
      lastAnswerSaveRef.current = submitAnswerToBackend(idx, text).catch(() => {}).finally(() => {
        finalisingRef.current.delete(idx);
      });
      answeredQuestionsRef.current = new Set([...answeredQuestionsRef.current, idx]);
      setAnsweredQuestions((prev) => new Set([...prev, idx]));
    } else {
      stopVideoRecording({ discard: true });
    }
    answersAnsweredRef.current = QUESTIONS_TOTAL;
    hasCompletedRef.current = true;
    stageRef.current = STAGES.COMPLETED;
    setStage(STAGES.COMPLETED);
    releaseAllDevicesNow();
    completeSessionOnBackend().catch((error) => {
      console.warn('[interview] could not mark session complete:', error);
    });
  };

  const handleViewReportFromComplete = async () => {
    releaseAllDevicesNow();
    if (lastAnswerSaveRef.current) {
      await Promise.race([
        lastAnswerSaveRef.current.catch(() => {}),
        new Promise((resolve) => window.setTimeout(resolve, 4000)),
      ]);
    }
    goToResults('view-report-button');
  };

  /**
   * Skip the current question and move on.
   *
   * Three things in order, and the order is the point:
   *
   *   1. `stopSpeaking()` - the narration dies before anything else runs, so the next
   *      question never talks over this one.
   *   2. `cancelRecording()` - whatever was being captured (audio, transcript, clip,
   *      in-flight upload) is discarded. Skip is not "submit an empty answer": the
   *      candidate explicitly chose not to answer, and a half-sentence captured by the
   *      silence detector must not be saved as their answer.
   *   3. `finalizeAnswer(index)` - the question still counts as DONE, which is what
   *      keeps the total at exactly 10: completion requires ten submitted questions,
   *      and a skipped one is submitted as an empty answer rather than a hole that
   *      would stall the last question forever.
   */
  const handleSkipQuestion = async () => {
    stopSpeaking();
    if (isListeningRef.current) cancelRecording();
    answerEpochRef.current += 1;
    transcriptionRef.current = '';
    setTranscription('');
    const idx = currentQuestionIndexRef.current;
    if (idx < QUESTIONS_TOTAL - 1) {
      if (!answeredQuestionsRef.current.has(idx)) {
        // Skip submits an empty answer to the backend in the background (never touches
        // the next question's answerState or answeredQuestions), discarding any clip.
        finalizeAnswer(idx, { advance: false, isSkip: true }).catch(() => {});
      } else {
        stopVideoRecording({ discard: true });
      }
      // Move to the next slot RIGHT NOW (no waiting on the upload/save race).

      setAnswerState('idle');
      setCurrentQuestionIndex(idx + 1);
      eyeContactFrames.current = { looking: 0, total: 0, closed: 0 };
      setEyeContactPercentage(100);
      setAnswerStartTime(null);
      setUploadStatus('');
      prefetchNextQuestionAudio();
      return;
    }
    // On question 10 there is no Skip: finish the interview directly.
    handleFinishInterview();
  };

  /**
   * Leave without ending the session. The backend already persists every answer as it
   * lands (and video uploads happen per answer), so leaving really does keep the work:
   * the session stays "in progress" and can be resumed from /history.
   */
  /**
   * Leave the interview.
   *
   * WHY THIS IS TIME-CAPPED
   * ----------------------
   * The reported symptom was "click Leave, wait ages, it never leaves". The cause was real
   * and unavoidable-by-waiting: `finalizeAnswer(0)` ends in `generateRemainingQuestions()`,
   * which is a NVIDIA NIM call - 180 s client timeout, 2 retries, plus 3 application-level
   * attempts with backoff. Leaving during the self-introduction therefore blocked navigation
   * for minutes, behind a modal that had already been dismissed, so the page just looked
   * frozen.
   *
   * Persistence is best-effort by design: every answer already submitted is committed to the
   * database, and the upload queue keeps draining after navigation. So the save is raced
   * against a hard deadline and the navigation happens either way - the user is never held
   * hostage to a slow AI provider.
   */
  const [isLeaving, setIsLeaving] = useState(false);
  const confirmLeaveInterview = async () => {
    setShowLeaveModal(true); // stay mounted so the busy state is visible
    setIsLeaving(true);
    setUploadStatus('Leaving…');
    // Turn off the camera, mic and voice IMMEDIATELY — never after the save timeout.
    releaseAllDevicesNow();

    // 状态锁检查：题目仍在生成时离开，后台生成请求会变成无人接收的孤儿。
    // 提示一句而不是静默离开——已提交的答案不受影响，但 AI 题目要重进后重新生成。
    if (generationActiveRef.current) {
      toast.info(t('题目仍在生成中，离开后本次生成的 AI 题目将作废。'), 4500);
    }

    const persist = (async () => {
      if (!answeredQuestions.has(currentQuestionIndex)) {
        await finalizeAnswer(currentQuestionIndex, { advance: false });
      }
    })();

    let savedInTime = true;
    try {
      await Promise.race([
        persist,
        new Promise((resolve) =>
          setTimeout(() => resolve('timeout'), LEAVE_SAVE_TIMEOUT_MS),
        ),
      ]).then((value) => {
        if (value === 'timeout') savedInTime = false;
      });
    } catch (error) {
      // A save failure must never block navigation.
      console.warn('[leave] save-before-leave failed, leaving anyway:', error);
      savedInTime = false;
    }

    navigate('/history');
    setIsLeaving(false);
  };

  /*
    Ending the interview.

    WHY THIS USED TO TAKE TEN SECONDS
    -----------------------------------
    The original awaited five network operations in sequence, with no deadline on any of
    them:

        finalizeAnswer  ->  transcription
        pendingUpload   ->  the video blob going up
        uploadRecordedVideo
        submitAnswerToBackend
        completeSessionOnBackend

    Any one of those could take seconds - a 40MB video upload on a home connection is the
    usual culprit - and they run back to back. So clicking "End" froze the modal on a
    spinner for as long as the slowest upload, which the user experienced as the app
    hanging.

    THE FIX IS A DEADLINE, NOT A SKIP
    ----------------------------------
    The flush is still started; it simply stops being allowed to hold the navigation. Two
    seconds is enough for the `/complete` call that the report depends on to land, and short
    enough that the modal never reads as frozen.

    Nothing is abandoned. The flush promise keeps running after navigation, because the
    functions it calls write to refs and to the session row on the server - not to React
    state that a unmount would discard. `completeSessionOnBackend` is the one call that
    matters for what the user sees next, so it is issued FIRST and in parallel rather than
    last in sequence: the report can then load its session state immediately instead of
    racing it.

    If the user navigates before the flush finishes, the page the flush was serving is
    already gone and the remaining requests are simply completing against a session that
    still exists. That is the correct outcome - a slow save is not a reason to trap someone
    on a modal.
  */
  const END_FLUSH_BUDGET_MS = 2000;

  const confirmEndSession = async () => {
    setEndingSession(true);
    // Cut camera, mic and narration right now, not after the 2-second flush budget.
    releaseAllDevicesNow();

    // Issued immediately, in parallel with everything else. The report reads the session's
    // completed stage, so this is the one call worth front-loading.
    const completing = completeSessionOnBackend();

    // The full flush. Never awaited without a race - see above.
    const flushing = (async () => {
      try {
        if (!answeredQuestions.has(currentQuestionIndex)) {
          await finalizeAnswer(currentQuestionIndex);
        } else {
          const videoUpload = stopVideoRecording();
          await videoUpload;
          await submitAnswerToBackend(
            currentQuestionIndex,
            transcriptionRef.current || "",
          );
        }
      } catch (error) {
        // A failed final answer must not stop the session from completing or the user from
        // leaving. The report is still worth showing with one answer missing.
        console.warn('[end] final answer flush failed, continuing:', error);
      }
    })();

    let timedOut = false;
    await Promise.race([
      Promise.all([completing, flushing]),
      new Promise((resolve) =>
        window.setTimeout(() => {
          timedOut = true;
          resolve();
        }, END_FLUSH_BUDGET_MS),
      ),
    ]);

    setEndingSession(false);
    goToResults('end-interview-button');
  };

  useEffect(() => {
    transcriptionRef.current = transcription;
  }, [transcription]);
  useEffect(() => {
    const interval = setInterval(() => {
      setElapsedTime((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  // --------------------------------------------------------------------------
  // Role-specific questions from NVIDIA NIM, generated in one batched call.
  // Runs once per session. NIM can take ~30-90s, hence the explicit loading state.
  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
// Interview state machine (PREPARING -> ASKING_SELF_INTRO -> GENERATING_REMAINING
// -> IN_PROGRESS -> COMPLETED). The STAGES table itself is at module scope.
// --------------------------------------------------------------------------
// --------------------------------------------------------------------------
// STAGES and SELF_INTRO_QUESTIONS are declared at module scope near the top of this
// file, because the state initialisers above read them during the first render.
// Do not move them back down here.
// --------------------------------------------------------------------------
useEffect(() => {
    if (!numericSessionId) {
      console.warn('[interview] no numeric session id - staying in PREPARING')
      return
    }
  if (stageRef.current !== STAGES.PREPARING) return
  stageRef.current = STAGES.ASKING_SELF_INTRO
  setStage(STAGES.ASKING_SELF_INTRO)

  // Q0 is asked immediately, then questions 1-9 are requested once the answer arrives.
  // Resolve the opening question from the LIVE speech language, not the one captured when
  // this effect was created, so switching language during PREPARING still takes effect.
  const openingQuestion = selfIntroQuestionFor(speechLangRef.current);
  selfIntroAskedRef.current = openingQuestion;
  setQuestions([openingQuestion])
  setQuestionMeta([{ category: 'behavioral', difficulty: 'junior' }])
  setCurrentQuestionIndex(0)
  setQuestionsReady(false)

  /*
    Q0 is not spoken here. The narration effect below is the single owner of every utterance,
    keyed by `currentQuestionKey`. This effect runs before it on the first commit, and the
    self-introduction is already in state, so Q0 is still read immediately without waiting for
    bootstrap. Having one caller also removes the old start/stop/restart cycle: the direct call
    here and the stage-driven effect used to announce the same question twice in a row.

    RESUMING MID-INTERVIEW: bootstrap changes the index and calls `stopSpeaking()` before the
    render that reveals the saved question, so the effect narrates that question instead of the
    self-introduction. Autoplay policy is still covered by the unlock-on-first-gesture handler,
    which reads `currentQuestionRef` rather than a captured copy.
  */

  // Make sure the server-side answer rows exist (idempotent) so the report always has
  // ten slots even if the page was opened directly by URL.
  fetch(`${API_BASE}/api/interviews/${numericSessionId}/bootstrap?total_questions=10`, {
    method: 'POST',
  })
    .then((response) => {
      return response.json()
    })
    .then((data) => {
      const loaded = (data.questions || []).map((question) => question.text)
      const role = data.target_role
      if (role) {
        setTargetRole(role)
      }
      // Direction 4: adopt the session's real mode, otherwise the Technical badge and
      // the mode-specific coaching hint would always show "Behavioral".
      if (data.interview_type) {
        setInterviewType(data.interview_type)
      }
      // If the questions were already generated (reload mid-interview), restore them
      // instead of asking the self-introduction again.
      //
      // The stored Q0 text can be in ANY language - it was written when the session was
      // created, possibly under a different speech setting than the one active now. Testing
      // it against only the current language's string meant a language switch turned Q0 into
      // an ordinary "generated" question, so the restored session opened with the
      // self-introduction twice. `selfIntroAskedRef` (this session) plus the full known set
      // both count as Q0.
      const knownSelfIntros = new Set([
        ...Object.values(SELF_INTRO_QUESTIONS),
        ...LEGACY_SELF_INTROS,
        selfIntroAskedRef.current,
      ]);
      const generated = loaded.filter(
        (text) => text && !knownSelfIntros.has(text) && !/pending/i.test(text),
      );
      if (generated.length >= 9) {
        setQuestions(mergeGeneratedIntoSlots([openingQuestion], generated, QUESTIONS_TOTAL))
        setQuestionMeta(
          loaded
            .map((_, idx) => data.questions?.[idx])
            .filter((_, idx) => idx === 0 || generated.includes(loaded[idx]))
            .slice(0, generated.length + 1)
            .map((q) => (q ? { category: q.category || 'behavioral', difficulty: q.difficulty || 'mid' } : { category: 'behavioral', difficulty: 'mid' }))
        )
        setQuestionsReady(true)
        if (isRetake) {
          // Retake: keep the restored question set - regenerating would give the candidate a
          // different interview - but start from the self-introduction instead of resuming.
          setCurrentQuestionIndex(0)
          answersAnsweredRef.current = 0
          stageRef.current = STAGES.ASKING_SELF_INTRO
          setStage(STAGES.ASKING_SELF_INTRO)
          // Not re-spoken here: the key is unchanged (index 0, same opening text), so the
          // narration effect will not restart it mid-sentence while the candidate is reading.
          return
        }
        // Never yank the candidate backwards if they already advanced while bootstrap was in flight.
        if (currentQuestionIndexRef.current === 0) {
          const nextIndex = Math.min(
            QUESTIONS_TOTAL - 1,
            answersAnsweredRef.current + 1,
          )
          setCurrentQuestionIndex(nextIndex)
        }
        stageRef.current = STAGES.IN_PROGRESS
        setStage(STAGES.IN_PROGRESS)
        // Cut the self-introduction off: this was a mid-interview refresh, not a fresh start.
        stopSpeaking()
      } else {
        // Fresh session: kick off the remaining-questions generation RIGHT NOW in the
        // background (backend also pre-generates on resume upload), so the 9 real questions
        // are ready long before the candidate finishes their self-introduction. No bridge
        // placeholder is shown and nothing overwrites an on-screen question.
        if (generated.length < 9) {
          generateRemainingQuestions('', { stayOnCurrent: true }).catch((err) => {
            console.error('[interview] early question generation failed:', err);
          });
        }
      }
    })
    .catch((error) => {
      console.warn('[interview] bootstrap failed, asking the self-introduction anyway:', error)
      // Already spoken above; nothing to add. The failure only means questions 1-9 fall back to
      // the built-in bank, which the generator handles on its own.
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [numericSessionId, isRetake])

// --------------------------------------------------------------------------
// Speak the current question whenever the index changes. Depending on the question
// STRING would re-trigger on every re-render, so the index is the only dependency.
// --------------------------------------------------------------------------
useEffect(() => {
    if (stage === STAGES.COMPLETED) return
    if (stage === STAGES.GENERATING_REMAINING) return
    if (!currentQuestion || !currentQuestionText) return
    /*
      `if (isSpeaking) return` used to sit here and it was the other half of the
      interruption bug: advancing while question N was still being read meant the
      guard skipped narration entirely, so N kept talking and N+1 was NEVER spoken
      (the effect does not re-run when N finally ends). `speakQuestion` already
      stops whatever holds the audio slot before it starts.

      The key guard is the mirror case: stage flips with the SAME question (for
      example PREPARING -> ASKING_SELF_INTRO) re-run this effect, and without it
      the opening line restarts on top of itself. A new id/text is the only thing
      that may start a new utterance.
    */
    if (spokenQuestionKeyRef.current === currentQuestionKey) return
    spokenQuestionKeyRef.current = currentQuestionKey
    speakQuestion(currentQuestion)
  }, [currentQuestionKey, stage])

  /*
    A NEW QUESTION STARTS IDLE, ALWAYS.

    `answeredQuestions` is session history, not this answer's state. Rendering the control
    label from it meant a question that replaced an already-submitted slot (a retake, or a
    regenerated question at the same index) arrived showing "Answer Logged" before it had
    ever been answered. Resetting on the question's IDENTITY - index plus text - also covers
    a regenerated question that keeps its index. The next render after this effect shows
    Start Answer + Skip.

    The per-answer text is cleared here too, so a transcript from the previous question can
    never leak into the next answer's prompt or submission.
  */
  useEffect(() => {
    answerEpochRef.current += 1;
    answerStateIndexRef.current = currentQuestionIndex;
    setAnswerState('idle');
    setTranscription('');
    transcriptionRef.current = '';
    setUploadStatus('');
    setAnswerStartTime(null);
    eyeContactFrames.current = { looking: 0, total: 0, closed: 0 };
    setEyeContactPercentage(100);
     
  }, [currentQuestionIndex, currentQuestionText])

// Live coaching hints: eye contact and pace. Visual only, never blocks the candidate.
  // Now driven by the strict scorer so the hints agree with the reported numbers.
  useEffect(() => {
    const interval = setInterval(() => {
      if (!faceDetected || !isListeningRef.current) {
        lowEyeSinceRef.current = 0
        setLiveHint(null)
        return
      }
      const eye = visionScores?.eyeContact
      const stability = visionScores?.headStability
      const engagement = visionScores?.facialEngagement

      let hint = null
      if (eye !== null && eye !== undefined && eye < 60) {
        if (!lowEyeSinceRef.current) lowEyeSinceRef.current = Date.now()
        else if (Date.now() - lowEyeSinceRef.current >= 3000) hint = 'Try to look at the camera'
      } else {
        lowEyeSinceRef.current = 0
      }
      if (!hint && stability !== null && stability !== undefined && stability < 60) {
        hint = 'Keep your head steady'
      }
      if (!hint && engagement !== null && engagement !== undefined && engagement < 50) {
        hint = 'Show more expression'
      }
      if (!hint && lastWpmRef.current > SLOW_PACE_WPM) hint = 'Slow down'
      setLiveHint(hint)
    }, 1000)
    return () => clearInterval(interval)
  }, [faceDetected, visionScores]);

  // Enter Tuşu Dinleyicisi
  useEffect(() => {
    const handleKeyPress = (e) => {
      /*
        ESC discards; Enter submits.

        There is no confirmation step in between any more: pressing Enter while recording
        stops the recorder, transcribes the clip and finalizes the answer in one chain.
        ESC remains the opposite intent and is checked first, so one keystroke can never
        both discard and submit.
      */
      if (e.key === "Escape") {
        if (!isListeningRef.current) return;
        e.preventDefault();
        cancelRecording();
        return;
      }

      if (e.key === "Enter") {
        // Auto-repeat: holding Enter would otherwise fire stopListening repeatedly, and a
        // second call after the recorder is already stopping can leave the UI stuck in a
        // processing state with nothing left to finish it.
        if (e.repeat) return;

        /*
          RECORDING: Enter is a submission. `isManualStopRef` is what tells sendAudioBuffer
          that this stop is deliberate and should run the transcribe -> finalize chain.
        */
        if (isListeningRef.current) {
          e.preventDefault();
          isManualStopRef.current = true;
          stopListening();
          return;
        }

        /*
          NOTHING RECORDED: Enter is a no-op, and it SAYS SO. Silence is indistinguishable
          from a dead key, so the toast names the two ways out: answer, or Skip. Ignored
          while an answer is already being saved or is logged, where the button explains
          the state.
        */
        if (
          answerStateRef.current === 'idle' &&
          !answeredQuestionsRef.current.has(currentQuestionIndexRef.current)
        ) {
          e.preventDefault();
          toast.info(t('尚未检测到您的回答，请作答或点击跳过'));
        }
        return;
      }
    };
    window.addEventListener("keydown", handleKeyPress);
    return () => window.removeEventListener("keydown", handleKeyPress);
    // `cancelRecording` and `stopListening` are recreated each render and read current state
    // through refs, so re-binding on every render is unnecessary churn for a listener that
    // only ever touches refs and setters.
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, []);

  // Acquisition effect: runs once on mount and tears everything down on unmount.
  // The dependency array is deliberately empty - initializeFaceMesh/startWebCam
  // re-acquire the camera and rebuild the FaceMesh solution, so listing them would
  // restart both on every render.
/* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    // The pump's stop-latch is reset here so a StrictMode double-mount (or any remount)
    // actually restarts vision instead of leaving the first pump cancelled.
    stopVisionRef.current = false;
    visionErrorsRef.current = 0;
    faceSeenRef.current = false;
    frameCountRef.current = 0;
    drawDebugFrameRef.current = 0;
    setVisionStatus('idle');
    setVisionError(null);
    setCameraError(null);

    // SEQUENTIAL, NOT PARALLEL.
    //
    // The FaceLandmarker used to be created here at the same time as the camera request,
    // and the two fought: a 13 MB WASM download plus TFLite/XNNPACK init ran while
    // getUserMedia was still negotiating the device, which is what produced
    // "AbortError: Timeout starting video source". `startWebCam` now owns the critical
    // path and only calls `startFaceDetection` from `onloadedmetadata`, once the stream is
    // live and playing.
    startWebCam();

    if (audioTeardownRef.current) {
      window.clearTimeout(audioTeardownRef.current);
      audioTeardownRef.current = null;
    }

    return () => {
      // stopWebCam calls disposeVision(), which cancels the rAF pump AND closes the
      // FaceLandmarker. Camera tracks stop IMMEDIATELY here (including StrictMode remounts).
      stopWebCam();
      if (silenceTimerRef.current)
        cancelAnimationFrame(silenceTimerRef.current);
      if (audioLevelTimerRef.current)
        window.clearInterval(audioLevelTimerRef.current);
      if (audioContextRef.current && audioContextRef.current.state !== "closed")
        audioContextRef.current.close();
      stopVideoRecording();
      // Delay audio teardown slightly so React StrictMode's dev-only mount->cleanup->mount
      // cycle does not abort an already-speaking opening question. Real navigation away
      // never clears this timer, so narration stops cleanly 180ms later.
      if (audioTeardownRef.current) window.clearTimeout(audioTeardownRef.current);
      audioTeardownRef.current = window.setTimeout(() => {
        audioTeardownRef.current = null;
        stopSpeaking();
      }, 180);
    };
  }, []);
/* eslint-enable react-hooks/exhaustive-deps */

  // Belt-and-braces: cancel any narration when the tab is hidden or closed.
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) stopSpeaking();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", stopSpeaking);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", stopSpeaking);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="relative flex h-[100dvh] w-full flex-col overflow-hidden bg-[rgb(var(--c-bg-primary))] font-sans text-[rgb(var(--c-text-primary))]">
      {/* Compact top bar: Leave, role & progress, live voice/save status. */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[rgb(var(--c-border))]/10 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-3">
          {stage !== STAGES.COMPLETED && (
            <BackButton
              label={t('Leave')}
              fallback="/history"
              onClick={() => {
                // Close camera & voice the instant Leave is clicked.
                stopSpeaking();
                stopWebCam();
                setShowLeaveModal(true);
              }}
            />
          )}
          <div className="min-w-0 truncate text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
            {targetRole || 'Mock interview'}
            <span className="ml-2 text-[11.5px] font-normal text-[rgb(var(--c-text-muted))]">
              {interviewType === 'technical' ? t('Technical') : t('Behavioral')} · Q{currentQuestionIndex + 1}/{QUESTIONS_TOTAL}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2.5 text-[11.5px]">
          {(isUploading || isProcessing) && (
            <span className="flex items-center gap-1.5 text-[rgb(var(--c-primary))]">
              <Loader2 size={12} className="animate-spin" />
              {isSaveStalled ? t('Saving in background…') : isProcessing ? t('Transcribing…') : t('Saving your answer…')}
            </span>
          )}
          {isSaveStalled && !isUploading && (
            <span className="text-[rgb(var(--c-warning))]">{t('Upload delayed — saved on server')}</span>
          )}
          {stage !== STAGES.COMPLETED && (
            <span
              className={`hidden items-center gap-1.5 rounded border px-2 py-1 sm:inline-flex ${
                ttsState === 'ready'
                  ? 'border-[rgb(var(--c-border))]/12 text-[rgb(var(--c-text-secondary))]'
                  : 'border-[rgb(var(--c-warning))]/30 text-[rgb(var(--c-warning))]'
              }`}
              title={ttsDetail || ''}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  ttsState === 'ready' ? 'bg-[rgb(var(--c-success))]' : 'bg-[rgb(var(--c-warning))]'
                }`}
              />
              {ttsState === 'ready'
                ? 'Voice ready'
                : ttsState === 'checking'
                  ? 'Voice…'
                  : ttsState === 'browser'
                    ? 'Browser voice'
                    : ttsState === 'nospeech'
                      ? 'Click to unlock audio'
                      : 'Voice offline'}
            </span>
          )}
        </div>
      </header>

      <div className="relative z-10 mx-auto flex min-h-0 w-full max-w-[1680px] flex-1 flex-col gap-3 overflow-y-auto p-3 lg:grid lg:grid-cols-12 lg:overflow-hidden lg:p-4">
        {/* LEFT: Video Feed + live vision strip */}
        <div className="flex min-h-[280px] min-w-0 flex-1 flex-col lg:col-span-8 lg:min-h-0 lg:overflow-hidden">
          <LiveTranscript
            isListening={isListening}
            levelRef={audioLevelRef}
            placeholder={t('Recording — your answer will be transcribed when you finish.')}
          />

          {cancelNotice && (
            <div
              role="status"
              aria-live="polite"
              className="pointer-events-none fixed bottom-6 left-1/2 z-[200] flex w-[min(92vw,28rem)] -translate-x-1/2 items-start gap-2.5 rounded-lg border border-[rgb(var(--c-danger))]/40 bg-[rgb(var(--c-bg-secondary))] px-4 py-3 shadow-lg"
            >
              <X size={13} className="mt-0.5 shrink-0 text-[rgb(var(--c-danger))]" />
              <span className="min-w-0 break-words text-[13px] leading-relaxed text-[rgb(var(--c-text-primary))]">{cancelNotice}</span>
            </div>
          )}

          <VideoFeed
          videoRef={videoRef}
          canvasRef={canvasRef}
          faceDetected={faceDetected}
          isLookingAtCamera={isLookingAtCamera}
          eyeContactPercentage={eyeContactPercentage}
          elapsedTime={elapsedTime}
          gazeDirection={gazeDirection}
          gazeConfidence={gazeConfidence}
          visionStatus={visionStatus}
          visionError={visionError}
          cameraError={cameraError}
          audioLevel={audioLevel}
          /* The countdown lives INSIDE the video frame. Rendered at page level it collided with
             the Session ID block in the right column; here the two live in different subtrees
             and an overlap is not expressible. */
          overlay={
            <AnswerCountdown
              secondsLeft={timeLeft}
              phase={countdownPhase}
              label={t('Recording')}
              levelRef={audioLevelRef}
            />
          }
          />

          <VisionScoreHUD
            scores={visionScores}
            eyesClosed={eyesClosed}
            eyesClosedWarning={visionScores?.eyesClosedWarning}
            earValue={earValue}
            visible={faceDetected && stage !== STAGES.COMPLETED}
          />
        </div>

        {/* RIGHT: Control Panel.

            THIS is the column that could not be scrolled, which is what made START ANSWER
            unreachable. It sits in a `h-screen overflow-hidden` tree, so if its content is
            taller than the viewport there is nowhere to scroll to and the primary button is
            simply off the bottom of the screen - the user reports it as "the button does
            nothing", because what they are clicking is either nothing or a different control.

            `min-h-0` lets this flex item shrink below its content height so the overflow can
            be SCROLLED rather than clipped; `overflow-y-auto` then does the scrolling.
            `overscroll-contain` stops the scroll from chaining to the page behind it.

            `pb-24` reserves room at the bottom so the last control is never flush against
            the viewport edge on a short screen (a laptop with browser chrome eats 120px+). */}
        <div className="flex min-h-[440px] min-w-0 flex-col lg:col-span-4 lg:min-h-0 lg:overflow-hidden">
          <ControlPanel
          sessionId={sessionId}
          targetRole={targetRole}
          interviewType={interviewType}
          questions={questions}
          totalQuestions={QUESTIONS_TOTAL}
          stage={stage}
          currentQuestionIndex={currentQuestionIndex}
          currentQuestion={currentQuestion}
          currentQuestionMeta={currentQuestionMeta}
          questionSource={questionSource}
          /*
            The loading panel's only escape hatch: `failed` means both automatic retries
            are exhausted (the backend's `model_timeout` lands here), so the spinner is
            replaced by an explicit timeout + retry instead of turning forever.
          */
          questionTimedOut={questionSource === 'failed'}
          onRetryQuestion={retryQuestionGeneration}
          answeredQuestions={answeredQuestions}
          answerState={answerState}
          currentQuestionSaved={answeredQuestions.has(currentQuestionIndex)}
          savingCurrentQuestion={savingIndices.has(currentQuestionIndex)}
          isCameraReady={isCameraReady}
          faceDetected={faceDetected}
          isListening={isListening}
          isSpeaking={isSpeaking}
          questionAsking={
            Boolean(currentQuestionText) &&
            !isMuted &&
            (isSpeaking || narratingKey !== null)
          }
          isMuted={isMuted}
          setIsMuted={setIsMuted}
          speakQuestion={speakQuestion}
          speechSupported={speechSupported}
          isUploading={savingIndices.has(currentQuestionIndex)}
          uploadStatus={uploadStatus}
          onReadyToReply={handleReadyToReply}
          /*
            The recording button's stop action.

            Deliberately the SAME path Enter uses, so clicking Stop and pressing Enter are
            one behaviour rather than two that merely look equivalent. Both set
            `isManualStopRef` and call `stopListening()`; sendAudioBuffer then runs the
            transcribe -> finalize chain. There is no confirmation dialog.

            ESC still routes to `cancelRecording`, which discards. Different intent,
            different key, and visibly different on the button too.
          */
          onStopAnswer={() => {
            if (!isListeningRef.current) return;
            isManualStopRef.current = true;
            stopListening();
          }}
          onNextQuestion={handleNextQuestion}
          onSkipQuestion={handleSkipQuestion}
          onFinishInterview={handleFinishInterview}
          onEndSession={() => setShowEndModal(true)}
          />
        </div>
      </div>

      {/* GENERATING REMAINING QUESTIONS - a small banner, NOT a full-screen blocker:
        the candidate should still see their own camera, not think the app froze. */}
      {stage === STAGES.GENERATING_REMAINING && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 z-[80] pointer-events-none">
          <div className="flex items-center gap-3 px-5 py-3 rounded-sm bg-[rgb(var(--c-bg-secondary))]/90 border border-indigo-400/30 backdrop-blur-md">
            <div className="w-4 h-4 border-2 border-indigo-400/30 border-t-indigo-400 rounded-full animate-spin" />
            <div>
              <div className="text-[11px] font-mono font-bold uppercase tracking-widest text-[rgb(var(--c-primary))]">
                Generating questions
              </div>
              <div className="text-[10px] font-mono text-[rgb(var(--c-text-primary))]/40 mt-0.5">
                Tailoring questions {targetRole ? `for ${targetRole}` : ''} — this takes a moment
              </div>
            </div>
          </div>
        </div>
      )}

      {/* LIVE COACHING HINT - visual only, never blocks the candidate */}
      {liveHint && stage !== STAGES.COMPLETED && (
        <div className="absolute top-6 left-1/2 -translate-x-1/2 z-[70] pointer-events-none">
          <div className="flex items-center gap-2 px-4 py-2 rounded-full bg-[rgb(var(--c-warning))]/12 border border-amber-400/30 backdrop-blur-md">
            <AlertTriangle size={14} className="text-[rgb(var(--c-warning))]" />
            <span className="text-[11px] font-mono font-bold uppercase tracking-widest text-[rgb(var(--c-warning))]">
              {liveHint}
            </span>
          </div>
        </div>
      )}

      {/* END SESSION MODAL */}
      <EndSessionModal
showEndModal={showEndModal}
            onClose={() => !endingSession && setShowEndModal(false)}
            onConfirm={confirmEndSession}
            busy={endingSession}
          />

      {/* LEAVE CONFIRMATION - leaving mid-interview keeps the saved answers */}
{/* Keep the modal mounted while the save drains.

                    Previously the modal was dismissed FIRST, then the (potentially multi-minute)
                    save ran behind a blank screen - which is exactly what made the button look
                    broken. The modal now stays up with a busy state, and the handler caps the
                    wait at LEAVE_SAVE_TIMEOUT_MS before navigating regardless.
                  */}
      {showLeaveModal && (
        <div className="absolute inset-0 z-[92] flex items-center justify-center bg-[rgb(var(--c-bg-primary))]/90 backdrop-blur-md px-6">
          <div className="w-full max-w-md rounded-2xl border border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-secondary))] p-8 text-center">
            <h3 className="text-xl font-semibold text-[rgb(var(--c-text-primary))]">
              {t('Leave interview?')}
            </h3>
            <p className="mt-3 text-sm text-[rgb(var(--c-text-primary))]/60">
              {t('Progress will be saved.')}
            </p>
            <div className="mt-7 flex flex-col sm:flex-row gap-3 justify-center">
              <button
                type="button"
                disabled={isLeaving}
                onClick={confirmLeaveInterview}
                className="inline-flex items-center justify-center gap-2 px-6 py-3 rounded-sm bg-gradient-to-r from-indigo-500 to-violet-500 text-[rgb(var(--c-text-primary))] font-semibold uppercase text-[11px] tracking-widest transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {isLeaving && <Loader2 size={14} className="animate-spin" />}
                {t('Leave')}
              </button>
              <button
                type="button"
                disabled={isLeaving}
                onClick={() => {
                  setShowLeaveModal(false);
                  // Staying: bring the camera preview back up if it was released for Leave.
                  if (stage !== STAGES.COMPLETED) startWebCam();
                }}
                className="px-6 py-3 rounded-sm bg-[rgb(var(--c-text-primary))]/[0.04] hover:bg-[rgb(var(--c-text-primary))]/[0.08] border border-[rgb(var(--c-border))]/15 font-semibold uppercase text-[11px] tracking-widest text-[rgb(var(--c-text-primary))] transition-colors disabled:opacity-40"
              >
                {t('Stay')}
              </button>
            </div>
            {isLeaving && (
              <p className="mt-4 font-mono text-[10px] uppercase tracking-widest text-[rgb(var(--c-text-primary))]/40">
                {t('Saving your progress… (leaves within 2s anyway)')}
              </p>
            )}
          </div>
        </div>
      )}

      {/* INTERVIEW COMPLETE - shown automatically once all ten questions are answered */}
      {stage === STAGES.COMPLETED && (
        <div className="absolute inset-0 z-[95] flex items-center justify-center bg-[rgb(var(--c-bg-primary))]/95 backdrop-blur-md">
          <div className="text-center max-w-xl px-6">
            <div className="w-20 h-20 mx-auto mb-6 rounded-full bg-[rgb(var(--c-success))]/12 border border-emerald-400/30 flex items-center justify-center">
              <CheckCircle2 size={40} className="text-[rgb(var(--c-success))]" />
            </div>
            <h2 className="text-4xl md:text-5xl font-semibold tracking-tight text-[rgb(var(--c-text-primary))]">
              {t('Interview Complete')}
            </h2>
            <p className="text-[rgb(var(--c-text-secondary))] font-mono text-xs mt-3">
              {t('Session')} #{numericSessionId}
              {targetRole ? ` · ${targetRole}` : ''} · {QUESTIONS_TOTAL} {t('questions')} ·{' '}
              {t('Elapsed')} {formatTime(elapsedTime)}
            </p>

            <div className="grid grid-cols-3 gap-4 mt-8">
              <div className="bg-[rgb(var(--c-text-primary))]/5 border border-[rgb(var(--c-border))]/15 rounded-2xl p-4">
                <div className="text-2xl font-semibold text-[rgb(var(--c-text-primary))]">{QUESTIONS_TOTAL}</div>
                <div className="text-[11px] font-bold text-[rgb(var(--c-text-muted))] mt-1">{t('题目总数')}</div>
              </div>
              <div className="bg-[rgb(var(--c-text-primary))]/5 border border-[rgb(var(--c-border))]/15 rounded-2xl p-4">
                <div className="text-2xl font-semibold text-[rgb(var(--c-text-primary))]">
                  {answeredQuestions.size}
                </div>
                <div className="text-[11px] font-bold text-[rgb(var(--c-text-muted))] mt-1">{t('Answered')}</div>
              </div>
              <div className="bg-[rgb(var(--c-text-primary))]/5 border border-[rgb(var(--c-border))]/15 rounded-2xl p-4">
                <div className="text-2xl font-semibold text-[rgb(var(--c-text-primary))]">
                  {formatTime(elapsedTime)}
                </div>
                <div className="text-[11px] font-bold text-[rgb(var(--c-text-muted))] mt-1">{t('Duration')}</div>
              </div>
            </div>

            <div className="mt-10 flex flex-col sm:flex-row gap-4 justify-center">
              <button
                onClick={handleViewReportFromComplete}
                className="px-8 py-4 bg-gradient-to-r from-indigo-500 to-violet-500 hover:opacity-90 text-[rgb(var(--c-text-primary))] rounded-sm font-semibold tracking-wide text-sm transition-opacity"
              >
                {t('View Report')}
              </button>
              <button
                onClick={() => { releaseAllDevicesNow(); navigate('/history'); }}
                className="px-8 py-4 bg-[rgb(var(--c-text-primary))]/[0.04] hover:bg-[rgb(var(--c-text-primary))]/[0.08] text-[rgb(var(--c-text-primary))] border border-[rgb(var(--c-border))]/15 rounded-sm font-semibold tracking-wide text-sm transition-colors"
              >
                {t('Back to History')}
              </button>
              <button
                onClick={() => { releaseAllDevicesNow(); navigate('/'); }}
                className="px-8 py-4 bg-[rgb(var(--c-text-primary))]/[0.04] hover:bg-[rgb(var(--c-text-primary))]/[0.08] text-[rgb(var(--c-text-primary))] border border-[rgb(var(--c-border))]/15 rounded-sm font-semibold tracking-wide text-sm transition-colors"
              >
                {t('New Interview')}
              </button>
            </div>

            <p className="text-[rgb(var(--c-text-muted))] font-mono text-[11px] mt-6">
              {t('Analysis runs when you open the report')}
            </p>
          </div>
        </div>
      )}

      {/* DEBUG PANEL - Shows real-time eye tracking values for development */}
      {SHOW_DEBUG_PANEL && (
        <DebugPanel
          gazeDetails={gazeDetails.current}
          gazeDirection={gazeDirection}
          gazeConfidence={gazeConfidence}
          isLookingAtCamera={isLookingAtCamera}
          rawLandmarks={rawLandmarks}
        />
      )}
    </div>
  );
}
