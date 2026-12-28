import { useState, useEffect, useRef, useMemo } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useGSAP } from '@gsap/react'
import {
AlertCircle, Download, Loader2,
    RefreshCcw, Eye, EyeOff, Mic, MessageSquare, Check, X, Award, Sparkles, Lightbulb
  } from 'lucide-react'
import BackButton from '../components/BackButton'
import { useLanguage, LANGUAGES } from '../contexts/LanguageContext'
import DimensionRadar from '../components/charts/DimensionRadar'
import { tweenFromTo, tweenSet } from '../utils/gsapSafe'

const API_BASE_URL =
  import.meta.env.VITE_API_URL || 'http://localhost:8000'

/**
 * Backend `vision_error` codes -> something a candidate can act on.
 *
 * Kept next to the report rather than pushed through i18n because these are diagnostic
 * strings about the recording pipeline, not interface copy; unknown codes fall back to
 * showing the raw code so a new backend reason is never silently swallowed.
 */
const REASON_TEXT = {
  no_face_detected:
    'No face was found in any frame of the recording. The camera may not have been recording, or you were out of frame.',
  video_decode_failed:
    'The recorded clip could not be decoded, so no frames could be analysed.',
  video_missing:
    'The recorded clip was not found on the server, so no frames could be analysed.',
  face_visible_in_most_frames:
    'A face was detected, but in too few frames to measure reliably.',
  audio_decode_failed:
    'The recording could not be decoded as audio, so there is no transcript and the speech scores are missing.',
  content_score_failed:
    'This answer could not be scored this time. The metrics above are unaffected.',
  missing_api_key:
    'Answer scoring is off because no AI provider is connected. Connect one in Settings to score answers.',
  analysis_failed:
    'This answer could not be analysed. The rest of the report is unaffected.',
  vision_failed:
    'The video analysis stopped unexpectedly, so the camera-based scores are missing for this answer.',
  no_media_or_transcript:
    'Nothing was recorded for this answer, so there is nothing to score.',
}

/**
 * A backend reason code -> a sentence a candidate can read.
 *
 * The backend used to send `"vision: opencv_decode_failed: <PyAV traceback, with absolute
 * paths>"` and this page printed it verbatim, in red, uppercase - so a missing score looked
 * like a crash and named internals the reader has never heard of. Errors now travel as codes
 * (`"<source>: <code>"`), and this is the one place that turns them back into language.
 *
 * A non-string is coerced to ''. That matters more than it looks: this value reaches JSX,
 * and rendering an object there throws "Objects are not valid as a React child" and takes the
 * whole report down with it. A row written by an older build is exactly how an object ends up
 * in a text column, so the guard is at the render, not only at the source.
 */
const reasonText = (raw) => {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return ''
  // "vision: video_decode_failed" -> "video_decode_failed". A bare code is unchanged.
  const code = text.replace(/^[a-z_]+:\s*/i, '').split(':')[0].trim()
  return REASON_TEXT[code] || text
}

/** A question cell must never render a non-string. Older rows can hold one. */
const questionText = (value, index) =>
  typeof value === 'string' && value.trim() && value.trim() !== '[object Object]'
    ? value
    : `Question ${index + 1}`

/**
 * Report panel.
 *
 * This was a cursor-tracking radial glow: every mousemove wrote to React state, so moving
 * a mouse across the report re-rendered the subtree on every pixel. On the page holding the
  * full per-question transcript that is a lot of reconciliation for an effect nobody asked for,
 * and it is the exact interaction this redesign is moving away from.
 *
 * It is now a static hairline panel. No listeners, no state, no re-render.
 */
const SpotlightCard = ({ children, className = '' }) => (
  /*
    v4: glass, and it lifts on hover.

    Every panel on the report is now the same material, so the page reads as one object with
    internal structure rather than as a stack of unrelated white boxes. `lift` is the only
    affordance a static report needs - it tells you these are distinct regions you can read
    independently, without needing borders heavier than the content deserves.
  */
  <div className={`glass-panel relative min-w-0 p-4 ${className}`}>
    {children}
  </div>
)

/*
  How observations are grouped on the report.

  Ordered by what a candidate needs first: what went well is the answer to "was this worth
  doing", so it leads; then what to work on, which is the only section anyone returns to; then
  the neutral notes, which are context rather than judgement.

  Keeping the order in data rather than sorting at render time means a future backend field
  lands in the right group without touching this component.
*/
const FEEDBACK_GROUPS = [
  {
    type: 'good',
    title: 'What worked',
    icon: Check,
    tone: 'text-[rgb(var(--c-success))]',
  },
  {
    type: 'bad',
    title: 'What to work on',
    icon: X,
    tone: 'text-[rgb(var(--c-danger))]',
  },
  {
    type: 'info',
    title: 'Notes',
    icon: AlertCircle,
    tone: 'text-[rgb(var(--c-text-muted))]',
  },
]

const formatDuration = (totalSeconds = 0) => {
  const mins = Math.floor(totalSeconds / 60)
  const secs = Math.floor(totalSeconds % 60)
  return `${mins}m ${String(secs).padStart(2, '0')}s`
}

const asNumber = (value, fallback = 0) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

export default function Results() {
  const containerRef = useRef(null)
  const [searchParams] = useSearchParams()
  const sessionParam = searchParams.get('session') || searchParams.get('sessionId')
  const sessionId = /^\d+$/.test(sessionParam || '') ? Number(sessionParam) : null

  const [report, setReport] = useState(null)
  const [status, setStatus] = useState(sessionId ? 'loading' : 'no-session')
  // Report prose (labels and the AI narrative) follows the selected language.
  const { t, lang, changeSpeechLang } = useLanguage()
  const [error, setError] = useState(null)
  const [rewrites, setRewrites] = useState({})
  const [rewriteBusy, setRewriteBusy] = useState({})

  // --- Load the REAL debrief: run the AI pipeline, then read the report -----------
  const loadResults = async () => {
    if (!sessionId) {
      setStatus('no-session')
      return
    }
    setStatus('loading')
    setError(null)
    try {
      await fetch(`${API_BASE_URL}/api/analysis/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId }),
      })
      window.dispatchEvent(new CustomEvent('interview-history-changed'))
      try { window.localStorage.setItem('interview_history_version', String(Date.now())) } catch { /* ignore */ }
      const response = await fetch(`${API_BASE_URL}/api/reports/${sessionId}`)
      if (!response.ok) throw new Error(`report request failed (${response.status})`)
      const data = await response.json()
// Restore the interview language from the session so a report opened later (or after a
      // refresh) matches how the interview was actually conducted.
      if (data.language && LANGUAGES[data.language]) {
        changeSpeechLang(data.language)
      }
      setReport(data)
      // `answer_count` is the field the backend actually sends. Guard against it being
      // absent: `undefined > 0` is false, which would wrongly land on the empty state and
      // hide a perfectly good report.
      const count = Number.isFinite(Number(data.answer_count))
        ? Number(data.answer_count)
        : (Array.isArray(data.answers) ? data.answers.length : 0)
      setStatus(count > 0 ? 'ready' : 'empty')
    } catch (err) {
      console.error('[report] load failed:', err)
      setError(err.message || 'Could not reach the analysis backend')
      setStatus('error')
    }
  }

  useEffect(() => {
    loadResults()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  const requestRewrite = async (entry) => {
    if (!sessionId) return
    setRewriteBusy((prev) => ({ ...prev, [entry.order]: true }))
    try {
      const res = await fetch(`${API_BASE_URL}/api/reports/${sessionId}/coach-rewrite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question_text: entry.question,
          transcript: entry.transcript || '',
          language: lang,
        }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      setRewrites((prev) => ({ ...prev, [entry.order]: data }))
    } catch (err) {
      setRewrites((prev) => ({
        ...prev,
        [entry.order]: { available: false, ideal_answer: `Could not generate rewrite: ${err.message}` },
      }))
    } finally {
      setRewriteBusy((prev) => ({ ...prev, [entry.order]: false }))
    }
  }

  const downloadBlob = (content, filename, type) => {
    const blob = new Blob([content], { type })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  const exportMarkdown = () => {
    if (!report) return
    const lines = [
      `# Interview Dossier — Session #${sessionId}`,
      '',
      `- **Role:** ${resultData.role}`,
      `- **Type:** ${resultData.interviewType || 'general'}`,
      `- **Overall Score:** ${Math.round(resultData.score)} / 100 (${resultData.grade || 'N/A'})`,
      `- **Eye Contact:** ${Math.round(resultData.metrics.eyeContact)}%`,
      `- **Speaking Pace:** ${Math.round(resultData.metrics.pacing)} WPM · **Words:** ${resultData.metrics.words} · **Fillers:** ${resultData.metrics.fillerWords}`,
      '',
      '## Strengths',
      ...(resultData.strengths.length ? resultData.strengths.map((s) => `- ${s}`) : ['- None recorded']),
      '',
      '## Areas for Improvement',
      ...(resultData.improvements.length ? resultData.improvements.map((s) => `- ${s}`) : ['- None recorded']),
      '',
      '## Transcript & Scores',
      ...resultData.transcript.flatMap((e) => [
        `### Q${e.order + 1}: ${e.question}`,
        '',
        e.transcript ? `> ${e.transcript}` : '> _(No speech transcribed)_',
        '',
        `- Content: ${e.content ?? 'n/a'} | Eye Contact: ${e.eyeContact ?? 'n/a'}% | STAR: ${e.stars ?? 'n/a'}`,
        '',
      ]),
    ]
    downloadBlob(lines.join('\n'), `interview-report-${sessionId}.md`, 'text/markdown;charset=utf-8')
  }

  const exportJson = () => {
    if (!report) return
    downloadBlob(JSON.stringify(report, null, 2), `interview-report-${sessionId}.json`, 'application/json')
  }

  // --- Map the real API payload onto the existing UI fields -----------------------
  const resultData = useMemo(() => {
    const r = report || {}
    const answers = Array.isArray(r.answers) ? r.answers : []

    const feedback = []
    ;(r.strengths || []).forEach((text) => feedback.push({ type: 'good', text }))
    ;(r.areas_for_improvement || []).forEach((text) =>
      feedback.push({ type: 'bad', text }),
    )
;(r.relevance_notes || []).forEach((text) =>
        feedback.push({ type: 'info', text }),
      )

      /*
        Attention findings, as a `bad` item so they land in the existing "needs work" list
        rather than needing a new section.

        The vision dimension reports four scores, and "eye contact 45" is unreadable on its
        own - it could mean a hundred scattered glances or one long stare at the desk. These
        sentences name the behaviour, and they are marked `bad` rather than `info` because a
        candidate who was not looking is something to fix, not a neutral observation.
      */
      ;(r.attention_findings || []).forEach((text) =>
        feedback.push({ type: 'bad', text }),
      )

    const spoken = asNumber(r.total_words)
    if (spoken === 0) {
      feedback.push({
        type: 'info',
        text: 'No speech was detected in the recording, so pacing and content scores are zero.',
      })
    }
    if (r.vision_warning) {
      feedback.push({
        type: 'info',
        text: 'A face was not visible in more than half of the recorded frames, so eye contact could not be scored.',
      })
    }
    if (r.content_error) {
      feedback.push({
        type: 'info',
        text: reasonText(r.content_error) || 'Content scoring is unavailable for this session.',
      })
    }


    // Full Q&A transcript for the report body: question, what was said, and the scores
    // produced for that specific answer.
    const transcript = answers
      .map((answer, index) => ({
        index,
        order: asNumber(answer.order_index, index),
        question: questionText(answer.question_text, index),
        transcript: answer.transcript || '',
        answered: Boolean(answer.transcript || answer.video_path),
        eyeContact: answer.eye_contact_score,
        headPose: answer.head_pose_forward_ratio,
        content: answer.content_quality_score,
        stars: answer.star_rating,
        category: '',
        strengths: answer.strengths || [],
        suggestions: answer.suggestions || [],
        visionWarning: Boolean(answer.vision_warning),
        visionSource: answer.vision_source || null,
        error: answer.analysis_error || answer.content_error || null,
      }))
      .sort((a, b) => a.order - b.order)

    return {
      score: asNumber(r.overall_score),
      grade: r.grade && r.grade !== 'N/A' ? r.grade : '—',
      role: r.job_role || 'Unspecified role',
      persona: r.persona || '',
      // The report payload carries `answer_count`, not `total_questions` - the hero read a
      // field that was never mapped and printed "0 questions" on a ten-answer session.
      totalQuestions: asNumber(r.answer_count, answers.length),
      duration: formatDuration(asNumber(r.duration)),
      metrics: {
        eyeContact: asNumber(r.eye_contact_score),
        eyeContactBand: r.eye_contact_band || 'Not measured',
        headStability: r.head_stability_score,
        facialEngagement: r.facial_engagement_score,
        composure: r.composure_score,
        vision: r.vision_score,
        visionBand: r.vision_band || 'Not measured',
        // Provenance per dimension; lets the UI say "measured live" vs "from recorded clip".
        visionSource: r.vision_source || null,
        visionSources: r.vision_sources || {},
        // Legacy field kept so the existing UI does not break.
        headStabilityLegacy: asNumber(r.head_pose_forward_ratio) * 100,
        pacing: asNumber(r.speaking_pace),
        clarity: asNumber(r.content_quality_score, asNumber(r.answer_quality_score)),
        confidence: asNumber(r.confidence_score),
        fillerWords: asNumber(r.filler_word_count),
        words: asNumber(r.total_words),
      },
      scoreBreakdown: r.score_breakdown || {},

      /*
        THE DEEP-ANALYSIS BAND: five-dimension radar + the two advice lists.

        `dimensions` prefers the structured key the analysis returns. The fallback is only the
        part that can be derived honestly from numbers already on the page - three of the five
        axes - and leaves the other two as "not measured" rather than inventing a value. A radar
        that quietly guesses is worse than a radar with two gaps.
      */
      dimensions:
        r.dimensions ||
        r.radar || {
          content: asNumber(r.content_quality_score, asNumber(r.answer_quality_score)),
          vision: r.vision_score,
          // The backend weights this session's audio dimension by `confidence_score`.
          audio: r.confidence_score,
        },
      strengths: (r.strengths || []).filter(Boolean),
      /*
        Session-level improvements when the analysis produced them; otherwise the per-answer
        suggestions, deduplicated and capped. Same sentences, just lifted out of the transcript
        into the place a candidate actually reads first.
      */
      improvements: (
        r.improvements && r.improvements.length
          ? r.improvements
          : [...new Set(answers.flatMap((a) => a.suggestions || []))]
      )
        .filter(Boolean)
        // 8 matches the backend's dedupe ceiling; the old cap of 5 cut analysis the
        // candidate had already paid a model call for.
        .slice(0, 8),
      // Direction 4: the weighting depends on the interview type. Prefer the weights
      // the backend actually applied, and fall back to the documented per-mode split.
      weights: r.weights || (() => {
        const type = (r.interview_type || '').toLowerCase()
        if (type === 'behavioral') return { content: 0.5, vision: 0.3, audio: 0.2 }
        if (type === 'technical') return { content: 0.6, vision: 0.2, audio: 0.2 }
        return { content: 0.4, vision: 0.35, audio: 0.25 }
      })(),
      interviewType: (r.interview_type || '').toLowerCase(),
      starRating: r.star_rating || '—',
      feedback,

      transcript,
      aiFeedback: r.ai_feedback || '',
    }
  }, [report])

  /*
    The two delivery sentences under the Audio tiles.

    Numbers alone ("132" and "4") make the reader do the interpretation. The backend
    already implies the band in `pace_score`; saying it in words - "inside the ideal
    100–160 band", "replace fillers with a pause" - is the feedback the card was missing,
    and it is what fills the lower half instead of stretching four tiles into a void.
  */
  const paceNow = Math.round(resultData.metrics.pacing)
  const fillersNow = Math.round(resultData.metrics.fillerWords)
  const paceNote =
    paceNow <= 0
      ? t('No speech was detected, so pacing could not be assessed.')
      : paceNow < 100
        ? `${paceNow} WPM — ${t('slower than the ideal 100–160 conversational band.')}`
        : paceNow > 160
          ? `${paceNow} WPM — ${t('faster than the ideal 100–160 conversational band.')}`
          : `${paceNow} WPM — ${t('comfortably inside the ideal 100–160 conversational band.')}`
  const fillerNote =
    fillersNow === 0
      ? t('No filler words detected.')
      : `${fillersNow} ${t('filler words detected — replace them with a short pause.')}`

  /*
    The strongest answered question, for the gold highlight.

    Null unless something was actually answered AND scored, so a session where nothing was
    answered does not mark an arbitrary card as "best". Ties resolve to the earliest question,
    which is the one worth re-reading first anyway.
  */
  const bestAnswerOrder = (() => {
    // The per-answer content score is `entry.content`, not `entry.score` - `score` is the
    // session total and belongs to the headline, not to a card.
    const scored = (resultData.transcript || []).filter(
      (entry) => entry.answered && typeof entry.content === 'number',
    );
    if (!scored.length) return null;
    return scored.reduce((best, entry) => (entry.content > best.content ? entry : best)).order;
  })()


  useGSAP(() => {
    /*
      The count-up moved into <Odometer>. It owns its own per-digit tracks, so this block
      only handles the arrival of the score block as a whole - no element textContent is
      rewritten by GSAP any more, which removes the "React rendered 82, GSAP wrote 0"
      class of failure entirely.
    */

    /*
      The scale/settle on the score block.

      NOTE: the selector below used to be `.score-value`, a class that lived on the old
      in-card score. v4 moved the number into the full-width hero and that class went with
      it - but the query stayed behind. `querySelectorAll` then returned an empty NodeList,
      and passing a raw NodeList to GSAP is what produces
      `GSAP target [object NodeList] not found.` on every report load.

      It now animates `.score-hero` (the actual class on the hero number), through the
      guarded helpers - so even a future selector miss is a silent no-op instead of noise.
    */

    tweenFromTo(
      '.reveal-card',
      { y: 40, opacity: 0 },
      {
        y: 0,
        opacity: 1,
        duration: 0.8,
        stagger: 0.1,
        ease: 'back.out(1.2)',
        clearProps: 'opacity,transform',
      },
      containerRef.current,
    )
  }, { scope: containerRef, dependencies: [resultData.score] })

  // Fail-safe: if the reveal tween above is interrupted (unmount, route change, reduced
  // motion, a context revert) the cards must never be left mid-fade. Nudge anything
  // still transparent back to fully visible.
  useEffect(() => {
    if (status !== 'ready') return undefined
    const guard = window.setTimeout(() => {
      containerRef.current
        ?.querySelectorAll('.reveal-card, .reveal-up')
        ?.forEach((el) => {
          if (Number(getComputedStyle(el).opacity) < 0.99) {
            tweenSet(el, { opacity: 1, y: 0, clearProps: 'opacity,transform' })
          }
        })
    }, 1400)
    return () => window.clearTimeout(guard)
  }, [status])

  /*
    THE REPORT IS NOT RENDERED UNTIL IT EXISTS.

    The page used to render its full hero and three metric cards during the analysis
    request, with `report` still null - so the candidate saw a huge "0 /100" while the
    model was working, then watched every number jump. A zero is a claim about the
    performance, and there is no performance to describe yet: this is the one state
    where the honest thing to show is the wait itself.
  */
  if (status === 'loading') {
    return (
      <div className="flex min-h-screen flex-col bg-[rgb(var(--c-bg-primary))] font-sans text-[rgb(var(--c-text-primary))]">
        <div className="mx-auto w-full max-w-6xl px-6 pt-10">
          <BackButton fallback="/history" label="Back to History" />
        </div>
        <div
          className="mx-auto flex w-full max-w-6xl flex-1 flex-col items-center justify-center gap-7 px-6 pb-24 text-center"
          role="status"
          aria-live="polite"
        >
          <span className="relative grid h-20 w-20 place-items-center">
            <span
              aria-hidden="true"
              className="absolute inset-0 rounded-full border border-[rgb(var(--c-primary))]/20"
            />
            <Loader2
              size={34}
              className="animate-spin text-[rgb(var(--c-primary))]"
              aria-hidden="true"
            />
          </span>
          <div>
            <p className="display text-[18px] font-semibold">
              {t('Generating your interview report…')}
            </p>
            <p className="mt-2 text-[13px] text-[rgb(var(--c-text-muted))]">
              {t('Analysis usually takes 30–90 seconds. Please keep this tab open.')}
            </p>
          </div>
          <div className="progress-indeterminate w-56" aria-hidden="true" />
        </div>
      </div>
    )
  }

  return (
    <div ref={containerRef} className="bg-[rgb(var(--c-bg-primary))] text-[rgb(var(--c-text-primary))] min-h-screen font-sans selection:bg-indigo-400/30 selection:text-[rgb(var(--c-text-primary))] overflow-x-hidden pb-12">

      {/* HEADER */}
      {/* Report header: a masthead, not a hero banner. The status is a readout with a lamp,
          the title is set in the display serif, and the metadata is one mono line of
          identifiers - which is what a report header actually contains. */}
      <header className="mx-auto w-full max-w-6xl px-4 pt-4 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <BackButton fallback="/history" label={t('Back to History')} className="w-[142px]" />
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={loadResults} disabled={!sessionId || status === 'loading'}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[rgb(var(--c-border))]/15 px-3 text-[12px] font-medium text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-border))]/30 hover:text-[rgb(var(--c-text-primary))] disabled:cursor-not-allowed disabled:opacity-40">
              <RefreshCcw size={12} className={status === 'loading' ? 'animate-spin' : ''} /> {t('Re-run')}
            </button>
            <button onClick={exportMarkdown} disabled={!report}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[rgb(var(--c-border))]/15 px-3 text-[12px] font-medium text-[rgb(var(--c-text-secondary))] transition-colors hover:text-[rgb(var(--c-text-primary))] disabled:cursor-not-allowed disabled:opacity-40">
              <Download size={12} /> MD
            </button>
            <button onClick={exportJson} disabled={!report}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[rgb(var(--c-border))]/15 px-3 text-[12px] font-medium text-[rgb(var(--c-text-secondary))] transition-colors hover:text-[rgb(var(--c-text-primary))] disabled:cursor-not-allowed disabled:opacity-40">
              <Download size={12} /> JSON
            </button>
            <button onClick={() => window.print()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[rgb(var(--c-primary))] px-3.5 text-[12px] font-semibold text-white transition-colors hover:bg-[rgb(var(--c-primary-hover))]">
              <Download size={12} /> {t('Print / PDF')}
            </button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-4 rounded-[10px] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-secondary))] px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[11.5px] font-medium text-[rgb(var(--c-text-muted))]">
              <span className={`h-1.5 w-1.5 rounded-full ${
                status === 'ready' ? 'bg-[rgb(var(--c-success))]' : status === 'loading' ? 'bg-[rgb(var(--c-warning))]' : 'bg-[rgb(var(--c-danger))]'
              }`} />
              <span>
                {status === 'loading' && t('Running AI analysis…')}
                {status === 'ready' && t('Analysis Complete')}
                {status === 'empty' && t('No Answers Recorded')}
                {status === 'no-session' && t('No Session Selected')}
                {status === 'error' && t('Analysis Unavailable')}
              </span>
            </div>
            <h1 className="mt-1.5 text-[22px] font-semibold tracking-tight text-[rgb(var(--c-text-primary))]">
              {t('Interview report')} · {t(resultData.role || 'Unspecified role')}
            </h1>
            <p className="mt-1 truncate text-[12px] text-[rgb(var(--c-text-muted))]">
              {t('Session')} #{sessionId ?? 'N/A'}
              {resultData.persona ? ` · ${resultData.persona}` : ''}
              {resultData.interviewType ? ` · ${resultData.interviewType === 'technical' ? t('Technical') : t('Behavioural')}` : ''}
              {resultData.totalQuestions ? ` · ${resultData.totalQuestions} ${t('questions')}` : ''}
            </p>
          </div>
          <div className="flex items-center gap-4">
            {resultData.grade && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[rgb(var(--c-primary))]/30 bg-[rgb(var(--c-primary))]/10 px-3 py-1.5 text-[13px] font-semibold text-[rgb(var(--c-primary))]">
                <Award size={14} /> {t(resultData.grade)}
              </span>
            )}
            <div className="flex items-baseline gap-1.5">
              <span className="figure text-4xl font-bold leading-none tracking-tight text-[rgb(var(--c-text-primary))]">{resultData.score}</span>
              <span className="text-lg font-medium text-[rgb(var(--c-text-muted))]">/100</span>
            </div>
          </div>
        </div>
      </header>

      {/* MAIN GRID
          `max-w-6xl` (1152px): a report reads as one document, not as a dashboard stretched
          across the window. The wider 1500px cap pulled the score hero and the three metric
          cards apart until the eye had to travel between them; 1152px keeps related blocks
          inside one comfortable field of view on a normal desktop. */}
      {/*
        ==========================================================
        THE SCORE HERO - the visual climax of the page
        ==========================================================

        In a product whose entire output is one number, the number should be what you see
        when the page loads. v3 put it in a 4-column card sharing a row with Vision and Audio,
        which made the score compete with two other things and gave it the same visual weight
        as a metric list.

        It now spans the full width, sits at display scale in the brand gradient, and is the
        only object on the page allowed to use the gradient treatment. Everything below it is
        deliberately quieter, which is what creates the peak.
      */}
      <div className="mx-auto w-full min-w-0 max-w-6xl px-4 py-3.5 sm:px-5">
        {/*
          12-column grid, every child of which is a `min-w-0` item.

          Grid and flex items default to `min-width: auto`, i.e. they refuse to shrink below
          their own widest unbreakable content. One wide sibling therefore pushes the whole
          track wider, and the track that gives way is the narrow one - which collapses until
          every word in it wraps one character per line. That is the "No answer were record
          for this sessio" vertical-text report: not a font bug, a squeezed grid track.

          `min-w-0` lets each track shrink to its share and let the text wrap normally.
        */}
        {/* Three cards, one row, one height: Total Score / Vision / Audio.
            `items-stretch` (the grid default) plus `h-full flex flex-col justify-between`
            inside each card is what stops a short metric list from leaving a ragged bottom
            edge next to a tall one. */}
        <div className="grid grid-cols-1 items-stretch gap-3 lg:grid-cols-3">

            {/* 1. THE VERDICT
                ------------------------------------------------------------------------------
                This used to be a centred card: a fat capsule progress bar, a 7xl number, a
                pill-shaped grade badge and a second three-tone bar underneath, all stacked on
                an axis of symmetry. It was the most decorative object on the report and it
                carried almost no information - a bar and a number say the same thing twice,
                and a gradient split into thirds is harder to read than three labelled rows.

                It is now a ledger: the score set large in the display serif, and the three
                weighted components as explicit rows with their own value, weight and share.
                Everything the old card showed is still here; it is just arranged so the eye
                reads it in one pass instead of decoding a gradient. */}
            <div className="reveal-card min-w-0">
              <div className="glass-panel lift flex h-full min-w-0 flex-col gap-3 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
                    {t('Score breakdown')}
                  </span>
                  {resultData.interviewType && (
                    <span className="text-[11.5px] text-[rgb(var(--c-primary))]">
                      {resultData.interviewType === 'technical' ? t('Technical') : t('Behavioural')}
                    </span>
                  )}
                </div>

                {(resultData.interviewType || Object.keys(resultData.scoreBreakdown || {}).length > 0) && (
                  <div className="border-t border-[rgb(var(--c-border))]/12 pt-2">
                    <dl className="flex min-w-0 flex-col">
                      {[
                        { key: 'content', label: t('Content') },
                        { key: 'vision', label: t('Vision') },
                        { key: 'audio', label: t('Audio') },
                      ].map(({ key, label }) => {
                        const has = Object.keys(resultData.scoreBreakdown || {}).length > 0;
                        const value = has ? Math.round(asNumber(resultData.scoreBreakdown[key])) : null;
                        const weight = Math.round(resultData.weights[key] * 100);
                        return (
                          <div
                            key={key}
                            className="flex min-w-0 items-center gap-3 border-b border-[rgb(var(--c-border))]/10 py-2.5 last:border-b-0"
                          >
                            <dt className="w-[4.5rem] shrink-0 whitespace-nowrap text-[12px] text-[rgb(var(--c-text-secondary))]">
                              {label}
                            </dt>
                            <dd className="flex min-w-0 flex-1 items-center gap-3">
                              <span
                                aria-hidden="true"
                                className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[rgb(var(--c-border))]/12"
                              >
                                <span
                                  className="block h-full rounded-full bg-[rgb(var(--c-primary))]/80 transition-[width] duration-1000 ease-out"
                                  style={{ width: `${weight}%` }}
                                />
                              </span>
                              <span className="tabular w-8 shrink-0 text-right font-mono text-[11px] text-[rgb(var(--c-text-muted))]">
                                {weight}%
                              </span>
                              <span className="tabular w-7 shrink-0 text-right font-mono text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
                                {value === null ? '—' : value}
                              </span>
                            </dd>
                          </div>
                        )
                      })}
                    </dl>
                  </div>
                )}

                <div className="mt-auto rounded-lg border border-[rgb(var(--c-border))]/10 bg-[rgb(var(--c-bg-primary))]/50 p-3 min-h-[132px] flex flex-col">
                  <p className="text-[11.5px] text-[rgb(var(--c-text-muted))]">{t('How this score is weighted')}</p>
                  <div className="mt-2 flex h-1.5 w-full gap-1 overflow-hidden rounded-full">
                    {[
                      { k: 'content', c: 'bg-[rgb(var(--c-primary))]' },
                      { k: 'vision', c: 'bg-[rgb(var(--c-primary))]/60' },
                      { k: 'audio', c: 'bg-[rgb(var(--c-primary))]/35' },
                    ].map((seg) => (
                      <span key={seg.k} className={`h-full ${seg.c}`} style={{ flexGrow: resultData.weights[seg.k] }} />
                    ))}
                  </div>
                  <p className="mt-2.5 min-h-[62px] text-[11.5px] leading-relaxed text-[rgb(var(--c-text-muted))]">
                    {t('Weights adapt to the interview format. Unmeasured dimensions do not reduce content scoring.')}
                  </p>
                </div>

                <dl className="mt-auto grid grid-cols-2 gap-2 border-t border-[rgb(var(--c-border))]/12 pt-3">
                  {[
                    { label: t('STAR rating'), value: resultData.starRating },
                    { label: t('Duration'), value: resultData.duration || '—' },
                    { label: t('Answered'), value: `${resultData.transcript.filter((e) => e.answered).length}/${resultData.transcript.length || resultData.totalQuestions}` },
                    { label: t('Weight split'), value: `${Math.round(resultData.weights.content * 100)}/${Math.round(resultData.weights.vision * 100)}/${Math.round(resultData.weights.audio * 100)}` },
                  ].map((item) => (
                    <div key={item.label} className="min-w-0 rounded-md border border-[rgb(var(--c-border))]/10 bg-[rgb(var(--c-bg-primary))]/50 px-2.5 py-2">
                      <dt className="text-[11px] text-[rgb(var(--c-text-muted))]">{item.label}</dt>
                      <dd className="mt-0.5 truncate font-mono text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">{item.value}</dd>
                    </div>
                  ))}
                </dl>

                {status === 'error' && (
                  <div className="mt-8 border-t border-[rgb(var(--c-border))]/20 pt-6">
                    <p className="break-words font-mono text-xs text-[rgb(var(--c-danger))]">
                      {error}. Is the backend running on port 8000?
                    </p>
                    <button
                      onClick={loadResults}
                      className="mt-4 border border-[rgb(var(--c-border))]/15 px-4 py-2 font-mono text-xs uppercase tracking-[0.18em] text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-border))]/30 hover:text-[rgb(var(--c-text-primary))]"
                    >
                      Retry
                    </button>
                  </div>
                )}
                {status === 'no-session' && (
                  <p className="mt-8 break-words border-t border-[rgb(var(--c-border))]/20 pt-6 font-mono text-xs text-[rgb(var(--c-text-primary))]/40">
                    Start an interview from the home page — this page renders live analysis for
                    that session only.
                  </p>
                )}
                {status === 'empty' && (
                  <div className="mt-8 min-w-0 border-t border-[rgb(var(--c-border))]/20 pt-6">
                    <p className="break-words font-mono text-xs text-[rgb(var(--c-warning))]">
                      No answers were recorded for session #{sessionId}.
                    </p>
                    <button
                      onClick={loadResults}
                      className="mt-4 border border-[rgb(var(--c-border))]/15 px-4 py-2 font-mono text-xs uppercase tracking-[0.18em] text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-border))]/30 hover:text-[rgb(var(--c-text-primary))]"
                    >
                      Re-check
                    </button>
                  </div>
                )}
              </div>
            </div>

                {/* 2. Vision Metrics - strict four-dimension scoring, 2x2 card grid.
                    Sits directly in the three-card row now: equal width, equal height. */}
                <SpotlightCard className="reveal-card flex h-full min-w-0 flex-col gap-3">
                    <div className="mb-1 flex items-center gap-2.5">
                        <div className="rounded-md bg-[rgb(var(--c-primary))]/10 p-2 text-[rgb(var(--c-primary))]"><Eye size={18} /></div>
                        <div className="min-w-0">
                            <h3 className="text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Vision Logic')}</h3>
                            <p className="truncate text-[11.5px] text-[rgb(var(--c-text-muted))]">
                                MediaPipe · {t(resultData.metrics.visionBand)}
                            </p>
                        </div>
                    </div>

                    {/* Direction 6.4: the four dimensions become a 2x2 grid of cards.
                        `min-w-0` on every item and on the sub-grid itself: each card holds a
                        long metric name ("Facial Engagement") next to its score, and without
                        it the pair is unbreakable and squeezes the sub-grid track. */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                        {[
{
                            label: 'Eye Contact',
                            value: resultData.metrics.eyeContact,
                            band: resultData.metrics.eyeContactBand,
                            weight: 40,
                            gradient: 'from-[rgb(var(--c-primary))] to-[rgb(var(--c-accent))]',
                            source: resultData.metrics.visionSources?.eye_contact,
                        },
                        {
                            label: 'Head Stability',
                            value: resultData.metrics.headStability,
                            band: 'Stability',
                            weight: 25,
                            gradient: 'from-[rgb(var(--c-primary))] to-[rgb(var(--c-accent))]',
                            source: resultData.metrics.visionSources?.head_stability,
                        },
                        {
                            label: 'Facial Engagement',
                            value: resultData.metrics.facialEngagement,
                            band: 'Engagement',
                            weight: 20,
                            gradient: 'from-[rgb(var(--c-primary))] to-[rgb(var(--c-accent))]',
                            source: resultData.metrics.visionSources?.facial_engagement,
                        },
                        {
                            label: 'Composure',
                            value: resultData.metrics.composure,
                            band: 'Composure',
                            weight: 15,
                            gradient: 'from-[rgb(var(--c-primary))] to-[rgb(var(--c-accent))]',
                            source: resultData.metrics.visionSources?.composure,
                        },
                    ].map((dim) => {
                        const measured = dim.value !== null && dim.value !== undefined
                        const width = measured ? Math.max(0, Math.min(100, dim.value)) : 0
                        const SOURCE_LABEL = {
                            client: 'measured live',
                            server: 'from recorded clip',
                            mixed: 'partly live',
                        }
                        return (
                                <div
                                    key={dim.label}
                                    className="min-w-0 rounded-lg border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/50 p-3"
                                >
                                    <div className="mb-2">
                                        <span className="block truncate text-[11.5px] font-medium text-[rgb(var(--c-text-secondary))]">
                                            {t(dim.label)}
                                        </span>
                                        <span className="mt-1 flex items-baseline gap-1.5">
                                            <span className="text-[20px] font-semibold leading-none text-[rgb(var(--c-text-primary))]">
                                                {measured ? Math.round(dim.value) : '—'}
                                            </span>
                                            <span className="text-[11px] font-mono text-[rgb(var(--c-text-muted))]">
                                                / {dim.weight}%
                                            </span>
                                        </span>
                                    </div>
                                    <div className="h-1 w-full overflow-hidden rounded-full bg-[rgb(var(--c-text-primary))]/[0.07]">
                                        <div
                                            className={`h-full rounded-full bg-gradient-to-r ${dim.gradient} transition-all duration-700`}
                                            style={{ width: `${width}%` }}
                                        />
                                    </div>
                                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-[rgb(var(--c-text-muted))]">
                                        <span className="truncate">{measured ? t(dim.band) : t('Not measured')}</span>
                                        {/*
                                          Where the number came from. Without this a live
                                          measurement and a post-hoc clip measurement are
                                          indistinguishable, which is what made a report of 0
                                          look like a judgement rather than a measurement.
                                        */}
                                        {measured && SOURCE_LABEL[dim.source] && (
                                            <span className="normal-case tracking-normal text-[rgb(var(--c-text-muted))]/80">
                                                {SOURCE_LABEL[dim.source]}
                                            </span>
                                        )}
                                    </div>
                                </div>
                            )
                        })}
                    </div>

                    <div className="mt-3 flex items-center justify-between border-t border-[rgb(var(--c-border))]/12 pt-3">
                        <span className="text-[12px] text-[rgb(var(--c-text-muted))]">
                            {t('Composite vision score')}
                        </span>
                        <span className="text-[18px] font-semibold text-[rgb(var(--c-primary))]">
                            {resultData.metrics.vision === null || resultData.metrics.vision === undefined
                                ? 'n/a'
                                : Math.round(resultData.metrics.vision)}
                        </span>
                    </div>

                    {(report?.vision_warning ||
                        (resultData.metrics.vision === null || resultData.metrics.vision === undefined)) && (
                        /*
                          ACTIONABLE, NOT A DIAGNOSIS.
                          The old copy - "Face not visible in most frames - vision not
                          measurable" - reads like a verdict about the candidate's face and
                          tells them nothing they can act on. This lists the actual causes
                          in the order they usually happen, including the two that are the
                          app's fault rather than the candidate's: the camera never opened
                          (no video was recorded at all) and the clip failed to decode.

                          The trigger used to be `eyeContact === 0`, which was a proxy for
                          "unmeasured". That is now wrong in both directions: a genuine
                          measured 0 hides the warning, and an unmeasured eye contact with a
                          healthy live vision score shows it. It keys off whether any vision
                          number exists.
                        */
                        /*
                            An empty state, not a warning.

                            Amber fill plus a warning triangle told the candidate they had done
                            something wrong, when in fact one optional input was absent and every
                            other section of the report is still valid. It now reads as a neutral
                            "not collected" note: muted icon, no fill, reason stated before the
                            checklist.
                          */
                        /* COMPACT ON PURPOSE. This block sets the height of the whole row -
                           it is the longest prose in the three cards and it wraps badly at a
                           third of the page width, so three paragraphs of explanation here
                           stretched the score card into a mostly-empty column. Same content,
                           tight spacing and shorter sentences. */
                        <div className="mt-3 flex min-h-[308px] gap-3 rounded-lg border border-[rgb(var(--c-border))]/10 bg-[rgb(var(--c-border))]/[0.03] p-3.5">
                            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-[rgb(var(--c-border))]/12 text-[rgb(var(--c-text-muted))]">
                                <EyeOff size={15} />
                            </span>
                            <div className="min-w-0">
                                <p className="text-[13.5px] font-semibold text-[rgb(var(--c-text-primary))]">
                                    {t('Vision not measured')}
                                </p>
                                <p className="mt-1 min-h-[64px] text-[12px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                                    {t('Body-language scoring needs your face in the clip — it cannot be scored live.')}
                                </p>
                                <ul className="mt-2.5 min-h-[146px] space-y-1 text-[11.5px] leading-snug text-[rgb(var(--c-text-muted))]">
                                    <li>{t('Face not visible in most frames — sit facing the camera, in even light.')}</li>
                                    <li>{t('The camera may not have started — check for a camera error at session start.')}</li>
                                    <li>{t('The clip may have been too short, or it failed to decode.')}</li>
                                </ul>
                                <p className="mt-2.5 min-h-[34px] text-[11.5px] leading-snug text-[rgb(var(--c-text-secondary))]">
                                    {t('Content, speech and pacing are unaffected.')}
                                </p>
                            {/*
                                  The machine code alone ("no_face_detected") is not something a
                                  candidate can act on, so it is translated here. The generic
                                  checklist below stays as a fallback for codes added later.
                                */}
                            {report?.vision_error && (
                                /* `reasonText` strips the backend's "<source>: " prefix, which is
                                   what used to make every lookup here miss: the stored value is
                                   "vision: no_face_detected", and `REASON_TEXT[...]` was being
                                   indexed with the whole string. */
                                <p className="mt-3 rounded-[var(--r-sm)] border border-[rgb(var(--c-border))]/10 bg-[rgb(var(--c-border))]/[0.03] px-4 py-2.5 text-[12px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                                    {reasonText(report.vision_error) ||
                                        `${t('Reason')}: ${report.vision_error}`}
                                </p>
                            )}
                            {typeof report?.details?.face_ratio === 'number' && (
                                <p className="mt-1 font-mono text-xs text-[rgb(var(--c-text-primary))]/35">
                                    {t('Face detected in')} {Math.round(report.details.face_ratio * 100)}%{' '}
                                    {t('of sampled frames')}
                                    {typeof report?.frames_total === 'number' &&
                                        ` · ${report.frames_with_face ?? 0}/${report.frames_total} frames`}
</p>
                                )}
                            </div>
                        </div>
                      )}
                </SpotlightCard>

                {/* Speech Metrics */}
                <SpotlightCard className="reveal-card flex h-full min-w-0 flex-col gap-3">
                    <div className="mb-1 flex items-center gap-2.5">
                        <div className="rounded-md bg-[rgb(var(--c-success))]/10 p-2 text-[rgb(var(--c-success))]"><Mic size={18} /></div>
                        <div className="min-w-0">
                            <h3 className="text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Audio Prosody')}</h3>
                            <p className="truncate text-[11.5px] text-[rgb(var(--c-text-muted))]">faster-whisper · {t('Delivery & fluency')}</p>
                        </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2.5">
                        {[
                            { value: Math.round(resultData.metrics.pacing), label: t('Words per minute') },
                            { value: `${Math.round(resultData.metrics.clarity)}%`, label: t('Content score') },
                            { value: resultData.metrics.fillerWords, label: t('Filler words') },
                            { value: resultData.metrics.words, label: t('Words spoken') },
                        ].map((tile) => (
                            <div key={tile.label} className="min-w-0 rounded-lg border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/50 p-3">
                                <div className="text-[20px] font-semibold leading-tight text-[rgb(var(--c-text-primary))]">{tile.value}</div>
                                <div className="mt-1 text-[11.5px] text-[rgb(var(--c-text-muted))]">{tile.label}</div>
                            </div>
                        ))}
                    </div>

                    <div className="mt-auto min-h-[88px] space-y-1.5 border-t border-[rgb(var(--c-border))]/12 pt-3 text-[12px] leading-relaxed">
                        <p className="flex min-h-[38px] items-start gap-2 text-[rgb(var(--c-text-secondary))]">
                            <span aria-hidden="true" className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-[rgb(var(--c-primary))]" />
                            {paceNote}
                        </p>
                        <p className="flex min-h-[38px] items-start gap-2 text-[rgb(var(--c-text-secondary))]">
                            <span aria-hidden="true" className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-[rgb(var(--c-accent))]" />
                            {fillerNote}
                        </p>
                    </div>
                </SpotlightCard>

        </div>

        {/*
          THE DEEP-ANALYSIS BAND.

          Radar on the left, the two advice lists on the right. It sits directly above the
          transcript because it is the answer to the question a candidate actually opens this
          page with - "how did I do and what do I fix" - and the transcript below is the
          evidence for it.

          Both advice cards render only when they have something to say. An empty "您的优势"
          box is worse than no box: it reads as a verdict.
        */}
        {(resultData.dimensions || resultData.strengths.length > 0 || resultData.improvements.length > 0) && (
          <div className="mx-auto mt-3 grid w-full min-w-0 max-w-6xl grid-cols-1 gap-3 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
            <div className="min-w-0 reveal-card panel p-4">
              <h3 className="mb-3 flex items-center gap-2 text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">
                <Award size={16} className="text-[rgb(var(--c-primary))]" />
                {t('Capability radar')}
              </h3>
              <DimensionRadar
                dimensions={resultData.dimensions}
                note={t('Each axis is scored 0-100. An axis with no measurement is left blank rather than scored zero.')}
              />
            </div>

            <div className="grid min-w-0 grid-cols-1 gap-6 sm:grid-cols-2">
              {/*
                Both cards render even when their list is empty. They are the other half of
                the radar: the polygon says "where", these say "what". Hiding one used to
                leave a blank column beside the chart, which reads as missing analysis rather
                than as "no finding" - so the empty case states that in words.
              */}
              <div className="reveal-card lift flex min-w-0 flex-col gap-3 rounded-[10px] border border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-secondary))] p-4">
                <h3 className="mb-4 flex items-center gap-2.5 text-[15px] font-semibold text-[rgb(var(--c-text-primary))]">
                  <Sparkles size={17} className="text-[rgb(var(--c-primary))]" />
                  {t('Your strengths')}
                </h3>
                {resultData.strengths.length > 0 ? (
                  <ul className="space-y-3">
                    {resultData.strengths.map((item, index) => (
                      <li
                        key={index}
                        className="flex min-w-0 items-start gap-2.5 text-[13.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]"
                      >
                        <Check size={14} className="mt-1 shrink-0 text-[rgb(var(--c-success))]" />
                        <span className="min-w-0">{item}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="min-h-[66px] text-[12.5px] leading-relaxed text-[rgb(var(--c-text-muted))]">
                    {t('This analysis did not return any strengths. If the answers were very short, there may be too little material to judge.')}
                  </p>
                )}
              </div>

              <div className="reveal-card lift flex min-w-0 flex-col gap-3 rounded-[10px] border border-[rgb(var(--c-primary))]/25 bg-[rgb(var(--c-primary))]/[0.06] p-4">
                <h3 className="mb-4 flex items-center gap-2.5 text-[15px] font-semibold text-[rgb(var(--c-text-primary))]">
                  <Lightbulb size={17} className="text-[rgb(var(--c-primary))]" />
                  {t('Improvements')}
                </h3>
                {resultData.improvements.length > 0 ? (
                  <ul className="space-y-3">
                    {resultData.improvements.map((item, index) => (
                      <li
                        key={index}
                        className="flex min-w-0 items-start gap-2.5 text-[13.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]"
                      >
                        <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-[rgb(var(--c-primary))]" />
                        <span className="min-w-0">{item}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="min-h-[66px] text-[12.5px] leading-relaxed text-[rgb(var(--c-text-muted))]">
                    {t('No specific improvement was returned for this session.')}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* FULL TRANSCRIPT - every question, what was said, and the scores for it */}
        <div className="max-w-6xl mx-auto mt-3">
          <div className="min-w-0 bg-[rgb(var(--c-bg-secondary))] border border-[rgb(var(--c-border))]/12 rounded-xl p-4 reveal-card">
            <h3 className="mb-3 flex items-center gap-2 text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">
              <MessageSquare size={16} className="text-[rgb(var(--c-primary))]" />
              {t('Full interview transcript')}
              <span className="ml-1 font-mono text-[11.5px] font-normal text-[rgb(var(--c-text-muted))]">
                {resultData.transcript.filter((entry) => entry.answered).length} / {resultData.transcript.length} {t('answered').toLowerCase()}
              </span>
            </h3>

            {resultData.transcript.length === 0 ? (
              <p className="py-4 text-[13px] text-[rgb(var(--c-text-muted))]">
                {t('No questions were recorded for this session.')}
              </p>
            ) : (
              <div className="mt-2 space-y-2.5">
                {resultData.transcript.map((entry) => (
                  <div
                    key={entry.order}
                    id={`answer-${entry.order}`}
                    className={`min-w-0 scroll-mt-24 rounded-lg border p-3.5 transition-colors ${
                      entry.order === bestAnswerOrder ? 'best-answer ' : ''
                    }${
                      entry.answered
                        ? 'border-[rgb(var(--c-border))]/20 bg-[rgb(var(--c-bg-secondary))]'
                        : 'border-dashed border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-primary))]'
                    }`}
                  >
                    <div className="mb-3 flex min-w-0 items-start justify-between gap-4">
                      <div className="flex min-w-0 items-start gap-3">
                        <span className="eyebrow mt-0.5 shrink-0 border border-[rgb(var(--c-primary))]/30 bg-[rgb(var(--c-primary))]/10 px-2 py-1 text-[rgb(var(--c-primary))]">
                          Q{entry.order + 1}
                        </span>
                        <p className="min-w-0 max-w-[62ch] break-words text-[15px] font-semibold leading-snug text-[rgb(var(--c-text-primary))]">
                          {entry.question}
                        </p>
                      </div>
                      {entry.answered ? (
                        <Check size={16} className="mt-0.5 shrink-0 text-[rgb(var(--c-success))]" />
                      ) : (
                        <span className="mt-0.5 shrink-0 font-mono text-xs uppercase tracking-[0.15em] text-[rgb(var(--c-text-muted))]">
                          Not answered
                        </span>
                      )}
                    </div>

                    {entry.answered && (
                      <>
                        {/*
                          THE ANSWER TEXT.

                          This was `bg-black/30` - a hardcoded 30% black box - with the text
                          colour set to `--c-text-secondary`, which is #57534e on paper. Dark
                          grey on near-black is roughly 1.4:1, and that is the reported "the
                          text is so pale you cannot read it". It survived review because it
                          looks correct in the DARK theme, where the same declaration is a
                          light grey on a slightly darker box - a hardcoded colour that only
                          works in one of the two themes is invisible in review and obvious in
                          use.

                          A left rule does the same job - it separates the answer from the
                          question - without introducing a second surface for the contrast to go
                          wrong on again. The measure is capped so the transcript stays readable
                          as prose rather than running the full 1500px.
                        */}
                        <p className="mb-4 max-w-[68ch] break-words border-l-2 border-[rgb(var(--c-primary))]/40 pl-4 text-[14px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                          {entry.transcript || (
                            <span className="italic text-[rgb(var(--c-text-muted))]">
                              No speech was transcribed for this answer.
                            </span>
                          )}
                        </p>

                        {/*
                          Score badges.

                          Built from one array rather than four hand-copied spans. The four
                          copies had already drifted apart in their own colours, and the
                          n/a handling was written four times - which is how a missing score
                          ends up styled differently depending on which metric it is.

                          A measured value gets a solid token border and the accent colour; a
                          missing one gets a DASHED border and the muted colour. That is the
                          honest distinction: "we measured this and it was low" must never look
                          like "we could not measure this".
                        */}
                        <div className="flex flex-wrap gap-2">
                          {[
                            { label: 'Eye contact', value: entry.eyeContact, suffix: '%' },
                            {
                              label: 'Head',
                              value:
                                entry.headPose === null || entry.headPose === undefined
                                  ? null
                                  : entry.headPose * 100,
                              suffix: '%',
                            },
                            { label: 'Content', value: entry.content, suffix: '' },
                            { label: 'STAR', value: entry.stars, raw: true },
                          ].map((badge) => {
                            const missing =
                              badge.value === null ||
                              badge.value === undefined ||
                              badge.value === '';

  return (
                              <span
                                key={badge.label}
                                className={`inline-flex items-center gap-1.5 border px-2.5 py-1 font-mono text-xs uppercase tracking-[0.12em] ${
                                  missing
                                    ? 'border-dashed border-[rgb(var(--c-border))]/20 text-[rgb(var(--c-text-muted))]'
                                    : 'border-[rgb(var(--c-primary))]/30 bg-[rgb(var(--c-primary))]/[0.07] text-[rgb(var(--c-text-secondary))]'
                                }`}
                              >
                                {badge.label}
                                <span
                                  className={
                                    missing
                                      ? 'text-[rgb(var(--c-text-muted))]'
                                      : 'font-bold text-[rgb(var(--c-primary))]'
                                  }
                                >
                                  {missing
                                    ? 'n/a'
                                    : badge.raw
                                      ? badge.value
                                      : `${Math.round(badge.value)}${badge.suffix}`}
                                </span>
                              </span>
                            );
                          })}
                        </div>

                        {entry.visionWarning && (
                          <p className="text-xs font-mono text-[rgb(var(--c-warning))]/70 mt-2 uppercase tracking-wider">
                            Face not visible for most of the clip — vision score unavailable
                          </p>
                        )}
                        {/* A missing score is a note, not a red alarm: the candidate did not
                            break anything and there is nothing for them to fix. It used to
                            print the raw exception here, which named the decoder and the
                            file path that failed. */}
                        {entry.error && (
                          <p className="mt-2 text-xs leading-relaxed text-[rgb(var(--c-text-secondary))]">
                            {reasonText(entry.error)}
                          </p>
                        )}

                        {/* AI Ideal Answer Coach Rewrite */}
                        <div className="mt-4 border-t border-[rgb(var(--c-border))]/10 pt-3.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => requestRewrite(entry)}
                              disabled={Boolean(rewriteBusy[entry.order])}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-[rgb(var(--c-accent))]/35 bg-[rgb(var(--c-accent))]/10 px-3 py-1.5 font-mono text-[11px] font-semibold text-[rgb(var(--c-accent-soft))] transition-colors hover:bg-[rgb(var(--c-accent))]/20 disabled:opacity-50"
                            >
                              {rewriteBusy[entry.order] ? (
                                <Loader2 size={12} className="animate-spin" />
                              ) : (
                                <Sparkles size={12} />
                              )}
                              {rewriteBusy[entry.order]
                                ? t('Generating benchmark…')
                                : rewrites[entry.order]
                                  ? t('AI Ideal Answer Rewrite')
                                  : t('Generate 95+ Rewrite')}
                            </button>
                          </div>

                          {rewrites[entry.order] && (
                            <div className="mt-3 rounded-xl border border-[rgb(var(--c-accent))]/25 bg-[rgb(var(--c-bg-primary))]/65 p-4 text-xs">
                              <div className="mb-2 flex items-center justify-between gap-2">
                                <span className="font-mono text-[10px] font-bold uppercase tracking-[0.16em] text-[rgb(var(--c-accent))]">
                                  {t('AI Ideal Answer Rewrite')}
                                </span>
                                {!rewrites[entry.order].available && (
                                  <span className="font-mono text-[10px] text-[rgb(var(--c-text-muted))]">
                                    Framework Mode
                                  </span>
                                )}
                              </div>
                              <p className="whitespace-pre-line text-[13px] leading-relaxed text-[rgb(var(--c-text-primary))]">
                                {rewrites[entry.order].ideal_answer}
                              </p>
                              {rewrites[entry.order].star_breakdown && (
                                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                                  {['situation', 'task', 'action', 'result'].map((k) => (
                                    <div
                                      key={k}
                                      className="rounded-lg border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-secondary))]/70 px-3 py-2"
                                    >
                                      <span className="font-mono text-[9px] font-bold uppercase tracking-widest text-[rgb(var(--c-primary))]">
                                        {k}
                                      </span>
                                      <p className="mt-0.5 text-[11.5px] leading-snug text-[rgb(var(--c-text-secondary))]">
                                        {rewrites[entry.order].star_breakdown[k]}
                                      </p>
                                    </div>
                                  ))}
                                </div>
                              )}
                              {Array.isArray(rewrites[entry.order].key_upgrades) &&
                                rewrites[entry.order].key_upgrades.length > 0 && (
                                  <ul className="mt-3 space-y-1 border-t border-[rgb(var(--c-border))]/10 pt-2.5 text-[11.5px] text-[rgb(var(--c-text-secondary))]">
                                    {rewrites[entry.order].key_upgrades.map((u, idx) => (
                                      <li key={idx} className="flex items-start gap-2">
                                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[rgb(var(--c-primary))]" />
                                        <span>{u}</span>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* KEY OBSERVATIONS & NOTES
            Strengths and improvement points already live in the radar section above.
            Showing `Observations` as a half-width column (next to an empty column, because
            Next Steps spanned 12 columns) repeated the same sentences and left half the row
            blank. Here we render ONLY the observations not already shown above — attention
            cues, relevance notes and measurement caveats — in a balanced card that uses its
            full width, plus the measured summary and a tidy full-width closing action bar. */}
        {(() => {
          const covered = new Set([
            ...resultData.strengths.map((s) => String(s).trim()),
            ...resultData.improvements.map((s) => String(s).trim()),
          ])
          const extraItems = resultData.feedback.filter(
            (item) => item.text && !covered.has(String(item.text).trim()),
          )
          const hasNotes = extraItems.length > 0 || Boolean(resultData.aiFeedback)
          return (
            <div className="mx-auto mt-3 flex w-full min-w-0 max-w-6xl flex-col gap-3">
              {hasNotes && (
                <section className="min-w-0 rounded-[10px] border border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-secondary))] p-5 reveal-card">
                  <h3 className="mb-4 flex items-center gap-2 text-[14px] font-semibold text-[rgb(var(--c-text-primary))]">
                    <MessageSquare size={16} className="text-[rgb(var(--c-primary))]" />
                    {t('Key observations')}
                  </h3>

                  {extraItems.length > 0 && (
                    <div className={`grid grid-cols-1 gap-5 ${extraItems.some((i) => i.type !== 'bad') && extraItems.some((i) => i.type === 'bad') ? 'md:grid-cols-2' : ''}`}>
                      {FEEDBACK_GROUPS.map((group) => {
                        const items = extraItems.filter((item) => item.type === group.type)
                        if (!items.length) return null
                        const Icon = group.icon
                        return (
                          <div key={group.type} className="min-w-0 rounded-lg border border-[rgb(var(--c-border))]/10 bg-[rgb(var(--c-bg-primary))]/50 p-3.5">
                            <p className="mb-2.5 flex items-center gap-1.5 text-[12.5px] font-medium text-[rgb(var(--c-text-primary))]">
                              <Icon size={14} className={group.tone} />
                              <span>{t(group.title)}</span>
                              <span className="figure ml-auto text-[11px] text-[rgb(var(--c-text-muted))]">{items.length}</span>
                            </p>
                            <ul className="space-y-2">
                              {items.map((item, i) => (
                                <li
                                  key={i}
                                  className="flex min-w-0 items-start gap-2 text-[12.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]"
                                >
                                  <span className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-current ${group.tone}`} />
                                  <span className="min-w-0 break-words">{item.text}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {resultData.aiFeedback && (
                    <div className={`${extraItems.length > 0 ? 'mt-4 border-t border-[rgb(var(--c-border))]/10 pt-3.5' : ''}`}>
                      <p className="mb-1 text-[11.5px] font-medium text-[rgb(var(--c-text-muted))]">{t('Measured summary')}</p>
                      <p className="break-words text-[13px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                        {resultData.aiFeedback}
                      </p>
                    </div>
                  )}
                </section>
              )}

              <section className="min-w-0 rounded-[10px] border border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-secondary))] p-4 reveal-card">
                <div className="flex min-w-0 flex-col gap-4 md:flex-row md:items-center md:justify-between">
                  <div className="min-w-0">
                    <p className="mb-1.5 text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Practice again')}</p>
                    <p className="text-[12.5px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                      {t('This session scored')}{' '}
                      <span className="font-mono font-semibold text-[rgb(var(--c-text-primary))]">{Math.round(resultData.score)}</span>/100 ·{' '}
                      {t('eye contact')}{' '}
                      <span className="font-mono font-semibold text-[rgb(var(--c-text-primary))]">{Math.round(resultData.metrics.eyeContact)}%</span> ·{' '}
                      <span className="font-mono font-semibold text-[rgb(var(--c-text-primary))]">{resultData.metrics.words}</span>{' '}
                      {t('words spoken')}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2.5">
                    <Link
                      to="/"
                      className="inline-flex h-[36px] w-[116px] items-center justify-center whitespace-nowrap rounded-lg bg-[rgb(var(--c-primary))] px-4 py-2 text-[12.5px] font-semibold text-white transition-colors hover:bg-[rgb(var(--c-primary-hover))]"
                    >
                      {t('New session')}
                    </Link>
                    <Link
                      to="/history"
                      className="inline-flex h-[36px] w-[160px] items-center justify-center whitespace-nowrap rounded-lg border border-[rgb(var(--c-border))]/20 px-4 py-2 text-[12.5px] font-medium text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-border))]/40 hover:text-[rgb(var(--c-text-primary))]"
                    >
                      {t('Compare in history')}
                    </Link>
                  </div>
                </div>
              </section>
            </div>
          )
        })()}

      </div>

    </div>
  )
}