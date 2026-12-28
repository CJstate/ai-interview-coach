import { useRef } from 'react'
import gsap from 'gsap'
import { useGSAP } from '@gsap/react'
import { prefersReducedMotion } from '../../utils/deviceTier'

/**
 * Rolling-digit number.
 *
 * Each decimal place is a vertical strip of 0-9 inside a one-line window. The strip is
 * translated by `-10% * digit`, so the final digit lands in the window; GSAP animates
 * that transform from 0. Because every digit is a transform on a composited strip, the
 * number never reflows and the width never jitters.
 *
 * FAIL-SAFE: the visible strips are aria-hidden and the true value is rendered in an
 * sr-only node. If GSAP never runs, the strips still contain all ten digits and the
 * screen reader still hears the correct score. The score headline is never dependent on
 * an animation completing.
 */
export default function Odometer({ value, className = '', duration = 1.35 }) {
  const ref = useRef(null)
  const target = Number.isFinite(Number(value)) ? Math.round(Number(value)) : 0
  const digits = String(target).split('')

  useGSAP(
    () => {
      const tracks = ref.current?.querySelectorAll('.odo-track')
      if (!tracks?.length) return

      const finals = digits.map((d) => -10 * Number(d))

      if (prefersReducedMotion()) {
        tracks.forEach((track, i) => gsap.set(track, { yPercent: finals[i] }))
        return
      }

      // Stagger from the right: the ones column settles last, which reads as a counter
      // coming to rest rather than all place values stopping at once.
      tracks.forEach((track, i) => {
        const fromRight = digits.length - 1 - i
        gsap.fromTo(
          track,
          { yPercent: 0 },
          {
            yPercent: finals[i],
            duration: duration + fromRight * 0.08,
            ease: 'expo.out',
            delay: fromRight * 0.05,
          },
        )
      })
    },
    { scope: ref, dependencies: [target] },
  )

  return (
    <span ref={ref} className={`odo ${className}`}>
      <span className="sr-only">{target}</span>
      <span className="odo-digits" aria-hidden="true">
        {digits.map((digit, index) => (
          <span className="odo-window" key={`${index}-${digit}`}>
            <span className="odo-track">
              {Array.from({ length: 10 }, (_, n) => (
                <span key={n}>{n}</span>
              ))}
            </span>
          </span>
        ))}
      </span>
    </span>
  )
}
