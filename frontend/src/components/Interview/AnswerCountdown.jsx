import { useEffect, useRef } from 'react'
import { useLanguage } from '../../contexts/LanguageContext'

/**
 * Recording timer pill.
 *
 * Replaces the old centre-of-viewport overlay (a floating sentence, a small label dot and a
 * ring that kept shrinking over the candidate's face). Everything now lives in ONE quiet
 * frosted capsule pinned to the top-centre of the camera frame — the same visual tier as the
 * LIVE and face-status badges, never covering the face or moving around.
 */

const RING = 22
const RADIUS = 8.5
const CIRCUMFERENCE = 2 * Math.PI * RADIUS
const BAR_COUNT = 12

export default function AnswerCountdown({ secondsLeft, phase = 'idle', label, levelRef }) {
  const { t } = useLanguage()
  const totalRef = useRef(0)
  const barRefs = useRef([])
  const barsVisible = phase !== 'idle'

  useEffect(() => {
    if (phase === 'idle') {
      totalRef.current = 0
      return
    }
    totalRef.current = Math.max(totalRef.current, Number(secondsLeft) || 0)
  }, [phase, secondsLeft])

  // Smooth mic-level bars driven by rAF directly on DOM nodes (no React re-render per frame).
  useEffect(() => {
    if (!barsVisible) return undefined
    let rafId = 0
    const smoothed = new Array(BAR_COUNT).fill(0)
    const tick = (now) => {
      const level = levelRef?.current ? Math.min(1, Number(levelRef.current) || 0) : 0
      for (let i = 0; i < BAR_COUNT; i += 1) {
        const bar = barRefs.current[i]
        if (!bar) continue
        const envelope = 0.35 + 0.65 * Math.cos(((i - (BAR_COUNT - 1) / 2) / (BAR_COUNT - 1)) * Math.PI)
        const breath = 0.08 + 0.05 * Math.sin(now / 480 + i * 0.7)
        const target = Math.max(breath, level * envelope * 1.6)
        smoothed[i] = target > smoothed[i]
          ? smoothed[i] + (target - smoothed[i]) * 0.45
          : smoothed[i] * 0.86 + target * 0.14
        bar.style.transform = `scaleY(${Math.max(0.12, Math.min(1, smoothed[i] * 2.4))})`
      }
      rafId = window.requestAnimationFrame(tick)
    }
    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [barsVisible, levelRef])

  if (phase === 'idle') return null

  const remaining = Math.max(0, Math.ceil(Number(secondsLeft) || 0))
  const total = totalRef.current || remaining || 1
  const progress = Math.min(1, Math.max(0, remaining / total))
  const mm = String(Math.floor(remaining / 60)).padStart(2, '0')
  const ss = String(remaining % 60).padStart(2, '0')
  const isUrgent = remaining <= 5
  const isWarning = remaining <= 15

  const ringColor = isUrgent ? '#f87171' : isWarning ? '#fbbf24' : 'rgb(var(--c-primary))'

  return (
    <div className="pointer-events-none flex w-full justify-center">
      <div
        role="status"
        aria-live={isUrgent ? 'assertive' : 'off'}
        aria-label={`${remaining}s`}
        className="flex items-center gap-3 rounded-full border border-white/15 bg-black/65 px-3 py-1 text-white shadow-lg shadow-black/25 backdrop-blur-md"
      >
        {/* Recording dot + label */}
        <span className="flex items-center gap-1.5">
          <span
            className={`h-2 w-2 rounded-full ${isUrgent ? 'bg-red-500' : 'bg-red-400 animate-pulse'}`}
            aria-hidden="true"
          />
          <span className="whitespace-nowrap text-[11.5px] font-medium text-white/85">
            {label || t('Recording')}
          </span>
        </span>

        {/* Thin divider */}
        <span className="h-3.5 w-px bg-white/15" aria-hidden="true" />

        {/* Mic waveform */}
        <span className="flex h-4 w-[46px] items-center justify-between" aria-hidden="true">
          {Array.from({ length: BAR_COUNT }).map((_, i) => (
            <span
              key={i}
              ref={(el) => {
                barRefs.current[i] = el
              }}
              className="h-3.5 w-[2px] origin-center rounded-full bg-white/75"
              style={{ transform: 'scaleY(0.15)' }}
            />
          ))}
        </span>

        {/* Thin progress ring */}
        <span className="relative flex h-[22px] w-[22px] items-center justify-center" aria-hidden="true">
          <svg width={RING} height={RING} viewBox={`0 0 ${RING} ${RING}`} className="-rotate-90">
            <circle cx={RING / 2} cy={RING / 2} r={RADIUS} fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth={2} />
            <circle
              cx={RING / 2}
              cy={RING / 2}
              r={RADIUS}
              fill="none"
              stroke={ringColor}
              strokeWidth={2}
              strokeLinecap="round"
              strokeDasharray={CIRCUMFERENCE}
              strokeDashoffset={CIRCUMFERENCE * (1 - progress)}
              style={{ transition: 'stroke-dashoffset 0.9s linear, stroke 0.3s ease' }}
            />
          </svg>
        </span>

        {/* Monospace countdown */}
        <span
          className={`font-mono text-[14px] font-semibold tabular-nums leading-none ${
            isUrgent ? 'text-red-300' : isWarning ? 'text-amber-200' : 'text-white'
          }`}
        >
          {mm}:{ss}
        </span>
      </div>
    </div>
  )
}
