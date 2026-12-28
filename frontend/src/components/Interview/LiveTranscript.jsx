import { useEffect, useRef, useState } from 'react'
import { useLanguage } from '../../contexts/LanguageContext'
import VoiceWaveform from './VoiceWaveform'

/**
 * LiveTranscript - the recording line: waveform plus whatever text is worth showing.
 *
 * WHY IT EXISTS
 * -------------
 * With interim results disabled the interview showed a waveform and nothing else. A waveform
 * proves the microphone is picking up *sound*; it cannot prove the speech is being *heard*.
 * The reported "I don't know whether it's recognising me" is precisely the doubt a silent
 * recogniser creates, and it is the kind of doubt that makes people speak too quietly and
 * therefore get an even worse transcript. Showing the words back closes the loop.
 *
 * THAT LOOP IS NOW ONE STEP LONGER. Transcription moved to the backend (faster-whisper), which
 * only ever sees a complete clip - so there is no interim text to show while the candidate is
 * speaking. Both callers pass a `placeholder` that says what actually happens ("the answer will
 * be transcribed when you stop") instead of promising words as you speak. The `text` prop and
 * its throttle stay for the case where a caller DOES have text - after the upload lands, and
 * in the Drill review step.
 *
 * WHY THE TRANSCRIPT HAS NO BOX
 * -----------------------------
 * It used to be a bordered, blurred card with a "Live transcript" header - a panel that sat on
 * top of the candidate's own video feed. A panel says "this is a document"; the thing being
 * shown is the candidate's voice, in the moment, and the honest score for that is a subtitle.
 * So the words stay unboxed, centred, with a black text shadow doing the one job the box used
 * to do - keeping them legible over whatever the video shows.
 *
 * The recording state gets ONE frosted capsule, holding the liquid voice orb, the waveform and
 * a status dot. The orb is the only object on screen that moves with the microphone level, so
 * "am I being heard?" is answered pre-attentively. The capsule disappears with recording; a
 * transcript left on screen is just text again.
 *
 * THE LINE IS DELIBERATELY NARROW. `min(90vw, 40rem)` is around 65 characters of CJK at this
 * size: long enough not to break mid-clause, short enough that the eye never has to sweep the
 * whole screen to follow a sentence. A subtitle that spans the viewport is unreadable while
 * you are still talking, which is the only time this text matters.
 *
 * COST
 * ----
 * The Web Speech API emits interim results several times a second. Rendering each one directly
 * would be a React render per event, on the same thread as MediaPipe face tracking and a video
 * decode. So the text is collected here and committed to state on a fixed 200 ms tick - fast
 * enough to read as continuous, slow enough to be irrelevant next to a 30 fps vision loop.
 */
/**
 * How often the displayed text is allowed to change.
 *
 * 200ms, not 400ms. Web Speech fires `onresult` several times a second during continuous
 * interim recognition, and every one of those carries the full transcript so far - so at 400ms
 * the line visibly lagged behind the speaker by up to half a second, which is the difference
 * between "the app is writing this down" and "the app is a quarter second behind me".
 *
 * 200ms is still a 5x reduction from the raw event rate, which is what keeps this affordable:
 * the throttle exists to stop React re-rendering at 30Hz, not to make the transcript laggy.
 * Throttled by wall clock rather than frame count so it behaves the same on any display.
 */
const COMMIT_INTERVAL_MS = 200

export default function LiveTranscript({
  text = '',
  isListening = false,
  placeholder,
  label,
  levelRef,
}) {
  // The two strings here used to be hardcoded English. A Chinese session therefore showed an
  // English "Live transcript" header above an English placeholder while every other label on the
  // screen was translated - which reads as a page that has not finished loading rather than as
  // an oversight. Both now go through `t`, with the English text as the fallback key.
  const { t } = useLanguage()
  const [display, setDisplay] = useState('')
  const pendingRef = useRef('')
  const shownRef = useRef('')
  const scrollRef = useRef(null)

  pendingRef.current = text || ''

  useEffect(() => {
    // The ticker is gated on LISTENING, not on the text.
    //
    // It used to be `[display]` with an early return while the display was still empty - a
    // deadlock: the interval is the only thing that ever sets `display`, so with an empty
    // display the effect returned before creating it, the dependency never changed, and the
    // ticker was never installed. The component then sat on its placeholder for the whole
    // answer, which is exactly what the live transcript looked like from the outside: a box
    // that says "your words will appear here" and never shows any.
    if (!isListening) return undefined
    const id = window.setInterval(() => {
      if (pendingRef.current !== shownRef.current) {
        shownRef.current = pendingRef.current
        setDisplay(pendingRef.current)
      }
    }, COMMIT_INTERVAL_MS)
    return () => window.clearInterval(id)
  }, [isListening])

  // Reset the instant recording stops, so a stale sentence cannot linger over the editor.
  useEffect(() => {
    if (!isListening) {
      pendingRef.current = ''
      shownRef.current = ''
      setDisplay('')
    }
  }, [isListening])

  /*
    Subtitle behaviour: new words push the older ones up rather than the block growing upward
    over the question. Smooth, and only when it is actually needed - a scroll per 200ms tick
    that is already at the bottom is pure work.
  */
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const distance = el.scrollHeight - el.clientHeight - el.scrollTop
    if (distance > 1) el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' })
  }, [display])

  const hasText = Boolean(display.trim())
  const idle = !isListening && !hasText
  if (idle) return null

  /*
    One place for the subtitle look. The shadow is layered rather than single: a tight dark
    edge for the glyph outlines over a bright frame, a mid blur for the mid-tones, and a wide
    soft one so the line still reads when the video behind it is light as well as dark.
    Inline because it is a one-off stack of three shadows, and a utility class for it would be
    longer than the value.
  */
  const subtitleShadow =
    '0 1px 2px rgba(0,0,0,0.95), 0 2px 10px rgba(0,0,0,0.72), 0 0 28px rgba(0,0,0,0.5)'

  return (
    /*
      Low, centred, and nothing else.

      `bottom-24` was there to clear the recording bar (bottom-6 plus its own height), which has
      since been removed - the waveform and the caption are now the only recording indicator on
      screen, so the clearance went from "above the bar" to a 40px float with nothing under it.
      `bottom-10` keeps the pair just clear of the viewport edge without leaving a gap where a
      control used to be.

      The wrapper stays pointer-events-none: the caption is an overlay, and it must never
      intercept a click meant for the page behind it.
    */
    <div
      className="pointer-events-none fixed bottom-20 left-1/2 md:bottom-14 z-40 flex w-[min(88vw,38rem)] -translate-x-1/2 flex-col items-center md:bottom-10"
      aria-live="polite"
      aria-atomic="true"
      aria-label={label || t('Live transcript')}
    >
      {hasText ? (
        /*
          `max-h-[4.5em]` ≈ three lines at this leading. Beyond that the transcript scrolls
          instead of climbing the screen: a subtitle block that grows without bound would end
          up covering the question it is answering.
        */
        <p
          ref={scrollRef}
          className="max-h-[4.5em] overflow-y-auto text-center text-[clamp(1rem,1.5vw,1.3rem)] leading-[1.5] text-[rgb(var(--c-text-primary))] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          style={{ textShadow: subtitleShadow }}
        >
          {display}
          <span className="animate-blink ml-1 inline-block h-[0.86em] w-[2px] translate-y-[0.08em] bg-[rgb(var(--c-text-primary))] align-middle" />
        </p>
      ) : null}
    </div>
  )
}
