import { useRef } from 'react'
import gsap from 'gsap'
import { useGSAP } from '@gsap/react'
import {
  Mic, Square, CheckCircle2, ChevronRight, LogOut,
  Volume2, VolumeX, AlertTriangle, RotateCcw,
} from 'lucide-react'
import Typewriter from '../Typewriter'
import QuestionLoading from '../ui/QuestionLoading'
import { prefersReducedMotion } from '../../utils/deviceTier'
import { playUiSound, primeUiAudio } from '../../utils/uiSound'
import { useLanguage } from '../../contexts/LanguageContext'

const CATEGORY_LABEL_KEY = {
  technical: 'Technical',
  behavioral: 'Behavioral',
  situational: 'Situational',
  project: 'Project',
}
const DIFFICULTY_LABEL_KEY = {
  junior: 'Easy',
  easy: 'Easy',
  mid: 'Medium',
  medium: 'Medium',
  senior: 'Hard',
  hard: 'Hard',
}

export default function ControlPanel({
  sessionId,
  targetRole,
  interviewType,
  totalQuestions = 10,
  stage = 'PREPARING',
  currentQuestionIndex,
  currentQuestion,
  currentQuestionMeta,
  questionSource,
  questionTimedOut = false,
  onRetryQuestion,
  answeredQuestions,
  answerState = 'idle',
  currentQuestionSaved = false,
  savingCurrentQuestion = false,
  isCameraReady,
  faceDetected,
  isListening,
  isSpeaking,
  questionAsking = false,
  isMuted,
  setIsMuted,
  speakQuestion,
  speechSupported,
  isUploading,
  uploadStatus,
  onReadyToReply,
  onStopAnswer,
  onNextQuestion,
  onSkipQuestion,
  onFinishInterview,
  onEndSession,
}) {
  const { t } = useLanguage()
  const isLastQuestion = currentQuestionIndex >= totalQuestions - 1
  const ttsAvailable = speechSupported !== false
  const canAnswer = stage === 'ASKING_SELF_INTRO' || stage === 'IN_PROGRESS'
  const isSelfIntro = currentQuestionIndex === 0

  const questionText =
    currentQuestion && typeof currentQuestion === 'object' && typeof currentQuestion.text === 'string'
      ? currentQuestion.text.trim()
      : typeof currentQuestion === 'string'
        ? currentQuestion.trim()
        : ''

  // Loading wins over everything: if the question for this slot has not been written yet,
  // NEVER render "Answer saved" / "Start Answer" / "Next Question" on top of it.
  const isLoadingQuestion = !questionText
  // Derived per question index, never from a single mutable field another question's async
  // callback could overwrite.
  const isAnswered = !isLoadingQuestion && currentQuestionSaved && !isListening
  const isSaving = !isLoadingQuestion && savingCurrentQuestion && !isAnswered
  // Mic works independently of whether the camera can see a face — never lock the candidate
  // out of answering just because face detection lost them for a second.
  // While the interviewer is still asking the question aloud, answering is locked.
  const isAsking = questionAsking || isSpeaking
  const answerDisabled = isLoadingQuestion || (!isListening && (!canAnswer || !isCameraReady || isSaving || isAsking))

  const questionLength = questionText.length
  const questionFontClass =
    questionLength > 200 ? 'text-[19px]' : questionLength >= 120 ? 'text-[21px]' : 'text-[24px]'

  const questionSwapRef = useRef(null)
  useGSAP(
    () => {
      const el = questionSwapRef.current
      if (!el || isLoadingQuestion || prefersReducedMotion()) return
      gsap.fromTo(
        el,
        { y: 6, opacity: 0 },
        { y: 0, opacity: 1, duration: 0.28, ease: 'power2.out', clearProps: 'transform,opacity' },
      )
    },
    { dependencies: [currentQuestionIndex, questionText], scope: questionSwapRef },
  )

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-secondary))]">
        {/* Compact header */}
        <div className="shrink-0 border-b border-[rgb(var(--c-border))]/10 px-4 pb-3 pt-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-[13px] font-semibold tabular-nums text-[rgb(var(--c-text-primary))]">
                {t('Question')} {currentQuestionIndex + 1}
                <span className="font-normal text-[rgb(var(--c-text-muted))]"> / {totalQuestions}</span>
              </span>
              <span className="rounded bg-[rgb(var(--c-primary))]/12 px-1.5 py-0.5 text-[10.5px] font-medium text-[rgb(var(--c-primary))]">
                {interviewType === 'technical' ? t('Technical') : t('Behavioral')}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <span className="hidden font-mono text-[10.5px] text-[rgb(var(--c-text-muted))] sm:inline">
                #{sessionId}
              </span>
              <button
                type="button"
                onClick={onEndSession}
                title={t('End session early and view report')}
                aria-label={t('End session')}
                className="inline-flex items-center gap-1 rounded-md border border-[rgb(var(--c-border))]/14 px-2 py-1 text-[11px] text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-danger))]/40 hover:text-[rgb(var(--c-danger))]"
              >
                <LogOut size={12} />
                {t('End')}
              </button>
            </div>
          </div>

          {/* Segment progress */}
          <div className="mt-2.5 flex h-1 gap-1">
            {Array.from({ length: totalQuestions }).map((_, idx) => (
              <div
                key={idx}
                className={`flex-1 rounded-sm transition-colors ${
                  answeredQuestions.has(idx)
                    ? 'bg-[rgb(var(--c-primary))]/65'
                    : idx === currentQuestionIndex
                      ? 'bg-[rgb(var(--c-primary))]'
                      : 'bg-[rgb(var(--c-text-primary))]/[0.08]'
                }`}
              />
            ))}
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[rgb(var(--c-text-secondary))]">
            <span className="max-w-full truncate rounded border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))] px-2 py-0.5 font-medium text-[rgb(var(--c-text-primary))]">
              {targetRole || t('Not specified')}
            </span>
            {currentQuestionMeta?.category && (
              <span className="rounded border border-[rgb(var(--c-border))]/12 px-1.5 py-0.5 text-[10.5px] text-[rgb(var(--c-text-muted))]">
                {t(CATEGORY_LABEL_KEY[currentQuestionMeta.category] || currentQuestionMeta.category)}
                {currentQuestionMeta.difficulty
                  ? ` · ${t(DIFFICULTY_LABEL_KEY[currentQuestionMeta.difficulty] || currentQuestionMeta.difficulty)}`
                  : ''}
              </span>
            )}
            {questionSource === 'nim+resume' && (
              <span className="text-[10.5px] text-[rgb(var(--c-primary))]">{t('Resume grounded')}</span>
            )}
          </div>
        </div>

        {/* Question body */}
        {isLoadingQuestion ? (
          <div className="flex min-h-0 flex-1 flex-col px-4">
            {questionTimedOut ? (
              <div className="flex flex-1 flex-col items-center justify-center text-center" role="status" aria-live="polite">
                <AlertTriangle size={22} className="mb-2 text-[rgb(var(--c-warning))]" />
                <p className="text-[13px] font-medium text-[rgb(var(--c-text-primary))]">{t('Question generation timed out')}</p>
                <p className="mt-1 text-[12px] text-[rgb(var(--c-text-muted))]">{t('The model took too long to respond. Retry to keep going.')}</p>
                <button
                  type="button"
                  onClick={onRetryQuestion}
                  className="btn-cyber mt-4 h-8 px-4 text-xs"
                >
                  <RotateCcw size={12} /> {t('Retry')}
                </button>
              </div>
            ) : (
              <QuestionLoading
                className="min-h-0 flex-1"
                label={t('Preparing question') + ' ' + (currentQuestionIndex + 1)}
                hint={questionSource === 'pending'
                  ? t('Writing tailored questions from your resume. The next question will appear and play automatically.')
                  : t('Getting the next question ready. It will play aloud as soon as it arrives.')}
              />
            )}
          </div>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col px-4 pt-4">
            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto pr-1">
              <div className="mb-2 text-[11.5px] font-medium text-[rgb(var(--c-text-muted))]">
                {isSelfIntro ? t('Self introduction') : `${t('Interviewer question')} ${currentQuestionIndex + 1}`}
              </div>
              <div key={currentQuestionIndex} ref={questionSwapRef}>
                <h2 className={`${questionFontClass} font-semibold leading-[1.5] tracking-[-0.015em] text-[rgb(var(--c-text-primary))]`}>
                  <Typewriter text={questionText} />
                </h2>
              </div>

              {questionSource === 'failed' && (
                <div className="mt-3 rounded-md border border-[rgb(var(--c-danger))]/25 bg-[rgb(var(--c-danger))]/10 px-3 py-2">
                  <p className="flex items-start gap-2 text-[11.5px] leading-relaxed text-[rgb(var(--c-danger))]">
                    <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                    <span>{t('Model unavailable for upcoming questions. You can still answer this one, or retry now.')}</span>
                  </p>
                  <button
                    type="button"
                    onClick={onRetryQuestion}
                    className="mt-2 inline-flex items-center gap-1 rounded-md border border-[rgb(var(--c-danger))]/35 px-2.5 py-1 text-[11px] text-[rgb(var(--c-danger))] hover:bg-[rgb(var(--c-danger))]/15"
                  >
                    <RotateCcw size={11} /> {t('Retry generation')}
                  </button>
                </div>
              )}

              <p className="mt-4 rounded-md bg-[rgb(var(--c-bg-primary))]/70 px-3 py-2 text-[12px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                {interviewType === 'technical'
                  ? t('Suggested structure: constraints first, then trade-offs, then your design and how you would validate it.')
                  : t('Use STAR: Situation, Task, Action, Result.')}
              </p>

              {/* Voice controls */}
              <div className="mt-3 flex flex-wrap items-center gap-2 pb-2">
                <button
                  type="button"
                  onClick={() => questionText && speakQuestion(currentQuestion, { force: true })}
                  disabled={!ttsAvailable || isMuted || !questionText}
                  title={t('Read this question again')}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-primary))] px-2.5 py-1.5 text-[11.5px] font-medium text-[rgb(var(--c-text-primary))] transition-colors hover:border-[rgb(var(--c-primary))]/50 disabled:opacity-40"
                >
                  <Volume2 size={13} className="text-[rgb(var(--c-primary))]" />
                  {t('Read again')}
                </button>

                <button
                  type="button"
                  onClick={() => setIsMuted(!isMuted)}
                  disabled={!ttsAvailable}
                  title={t('Mute or unmute AI voice')}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors disabled:opacity-40 ${
                    isMuted
                      ? 'border-[rgb(var(--c-warning))]/40 bg-[rgb(var(--c-warning))]/10 text-[rgb(var(--c-warning))]'
                      : 'border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-primary))] text-[rgb(var(--c-text-secondary))] hover:text-[rgb(var(--c-text-primary))]'
                  }`}
                >
                  {isMuted ? <VolumeX size={13} /> : <Volume2 size={13} />}
                  {isMuted ? t('Unmute') : t('Mute')}
                </button>

                <span className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-[rgb(var(--c-text-muted))]">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      isSpeaking ? 'animate-pulse bg-[rgb(var(--c-primary))]' : canAnswer ? 'bg-[rgb(var(--c-success))]' : 'bg-[rgb(var(--c-text-muted))]'
                    }`}
                  />
                  {isSpeaking ? t('Speaking…') : canAnswer ? t('Ready to answer') : t('Starting…')}
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Fixed action footer — strictly one mutually exclusive state at a time */}
        <div className="shrink-0 border-t border-[rgb(var(--c-border))]/10 bg-[rgb(var(--c-bg-secondary))] px-4 pb-3.5 pt-3">
          {!isLoadingQuestion && !isAnswered && !isListening && isAsking && canAnswer && isCameraReady && (
            <p className="mb-2.5 flex items-center justify-center gap-1.5 text-[11.5px] text-[rgb(var(--c-primary))]">
              <Volume2 size={13} className="animate-pulse" />
              <span>{t('Question is being read aloud. Start answering after it finishes.')}</span>
            </p>
          )}
          {!isLoadingQuestion &&
            !isAnswered &&
            !isListening &&
            (!canAnswer || !isCameraReady) && (
              <p className="mb-2.5 flex items-start gap-1.5 text-[11.5px] leading-snug text-[rgb(var(--c-warning))]">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                <span>
                  {!isCameraReady
                    ? t('Waiting for camera. Allow camera access in your browser.')
                    : t('Not ready to record yet.')}
                </span>
              </p>
            )}

          {isLoadingQuestion ? (
            /* Loading state ONLY: no Start Answer, no Answer saved, no Next Question.
               Timeout state offers Retry instead of claiming it is still loading. */
            questionTimedOut ? (
              <button
                type="button"
                onClick={onRetryQuestion}
                className="flex h-11 w-full items-center justify-center gap-2 rounded-lg border border-[rgb(var(--c-primary))]/35 bg-[rgb(var(--c-primary))]/10 text-[13px] font-medium text-[rgb(var(--c-primary))] transition-colors hover:bg-[rgb(var(--c-primary))]/20"
              >
                <RotateCcw size={14} /> {t('Retry loading question')}
              </button>
            ) : (
            <div
              className="flex h-11 w-full items-center justify-center gap-2.5 rounded-lg border border-[rgb(var(--c-primary))]/20 bg-[rgb(var(--c-primary))]/[0.06] text-[13px] font-medium text-[rgb(var(--c-text-secondary))]"
              role="status"
              aria-live="polite"
            >
              <span className="flex items-end gap-1" aria-hidden="true">
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[rgb(var(--c-primary))] [animation-delay:0ms]" />
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[rgb(var(--c-primary))] [animation-delay:120ms]" />
                <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[rgb(var(--c-primary))] [animation-delay:240ms]" />
              </span>
              <span>{t('Loading question, please wait…')}</span>
            </div>
            )
          ) : isAnswered ? (
            /* Answered state: clear saved status + explicit Next Question action. */
            <>
              <div className="flex h-10 w-full items-center justify-center gap-1.5 rounded-lg border border-[rgb(var(--c-success))]/25 bg-[rgb(var(--c-success))]/[0.08] text-[12.5px] font-medium text-[rgb(var(--c-success))]">
                <CheckCircle2 size={15} /> {t('Answer saved')}
              </div>
              {!isLastQuestion ? (
                <button
                  type="button"
                  onClick={() => {
                    primeUiAudio()
                    playUiSound('click')
                    onNextQuestion?.()
                  }}
                  className="mt-2 flex h-10 w-full items-center justify-center gap-1.5 rounded-lg border border-[rgb(var(--c-border))]/20 text-[12.5px] font-semibold text-[rgb(var(--c-text-primary))] transition-colors hover:bg-[rgb(var(--c-text-primary))]/5"
                >
                  {t('Next Question')}
                  <ChevronRight size={15} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    primeUiAudio()
                    playUiSound('success')
                    onFinishInterview?.()
                  }}
                  className="mt-2 flex h-10 w-full items-center justify-center gap-1.5 rounded-lg bg-[rgb(var(--c-success))] text-[12.5px] font-semibold text-white transition-opacity hover:opacity-90"
                >
                  <CheckCircle2 size={15} />
                  {t('Complete interview')}
                </button>
              )}
            </>
          ) : (
            <>
              <div className="flex items-stretch gap-2">
                <button
                  type="button"
                  onClick={() => {
                    primeUiAudio()
                    playUiSound(isListening ? 'success' : 'click')
                    if (isListening) onStopAnswer?.()
                    else onReadyToReply?.()
                  }}
                  onPointerEnter={() => {
                    if (!answerDisabled) playUiSound('hover')
                  }}
                  title={
                    isListening
                      ? t('Stop recording and submit this answer (Esc discards)')
                      : t('Start recording your answer')
                  }
                  disabled={answerDisabled || isUploading}
                  className={`flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-lg text-[13.5px] font-semibold transition-colors ${
                    isListening
                      ? 'border border-[rgb(var(--c-primary))] bg-[rgb(var(--c-primary))]/18 text-[rgb(var(--c-primary))] hover:bg-[rgb(var(--c-primary))]/26'
                      : 'bg-[rgb(var(--c-primary))] text-white hover:bg-[rgb(var(--c-primary-hover))] disabled:cursor-not-allowed disabled:border disabled:border-[rgb(var(--c-border))]/15 disabled:bg-[rgb(var(--c-text-primary))]/[0.07] disabled:text-[rgb(var(--c-text-muted))]'
                  }`}
                >
                  {isListening ? (
                    <>
                      <Square size={14} fill="currentColor" /> {t('Stop & Submit')}
                    </>
                  ) : isSaving ? (
                    <>{t('Saving answer…')}</>
                  ) : isAsking ? (
                    <>
                      <Volume2 size={16} className="animate-pulse" /> {t('Asking question…')}
                    </>
                  ) : (
                    <>
                      <Mic size={17} /> {t('Start Answer')}
                    </>
                  )}
                </button>

                {!isSaving && !isUploading && !isLastQuestion && (
                  <button
                    type="button"
                    onClick={() => {
                      primeUiAudio()
                      playUiSound('click')
                      onSkipQuestion?.()
                    }}
                    title={t('Skip this question (recorded as unanswered)')}
                    className="shrink-0 rounded-lg border border-[rgb(var(--c-border))]/18 px-3.5 text-[12px] font-medium text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-border))]/40 hover:text-[rgb(var(--c-text-primary))]"
                  >
                    {t('Skip')}
                  </button>
                )}

                {!isSaving && !isUploading && isLastQuestion && (
                  <button
                    type="button"
                    onClick={() => {
                      primeUiAudio()
                      playUiSound('success')
                      onFinishInterview?.()
                    }}
                    title={t('Complete the interview now')}
                    className="shrink-0 flex items-center justify-center gap-1 rounded-lg bg-[rgb(var(--c-success))] px-3.5 text-[12.5px] font-semibold text-white transition-opacity hover:opacity-90"
                  >
                    <CheckCircle2 size={14} />
                    {t('Finish')}
                  </button>
                )}
              </div>
            </>
          )}

          {!isLoadingQuestion && isListening && (
            <p className="mt-2 text-center text-[11px] text-[rgb(var(--c-text-muted))]">
              {t('Click or press Enter to submit · Esc to cancel')}
            </p>
          )}
          {!isLoadingQuestion && uploadStatus && (
            <p className="mt-2 text-center text-[11px] text-[rgb(var(--c-primary))]">{uploadStatus}</p>
          )}
        </div>
      </div>
    </div>
  )
}
