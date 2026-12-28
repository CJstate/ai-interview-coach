import { useEffect } from 'react'
import gsap from 'gsap'
import { prefersReducedMotion } from '../utils/deviceTier'

/**
 * Magnetic pointer attraction for a single element.
 *
 * The element leans toward the cursor while it is within `radius` of the element's edge,
 * then returns on leave. It is applied to a WRAPPER, never to the button itself: the button
 * already owns a CSS hover transform, and two systems writing `transform` on one node is
 * how the hover state ends up cancelled.
 *
 * Disabled on coarse pointers (there is no hover to respond to) and under reduced motion
 * (unsolicited movement is exactly what the preference is for).
 */
export default function useMagnetic(ref, { strength = 0.22, radius = 90, max = 12 } = {}) {
  useEffect(() => {
    const el = ref?.current
    if (!el) return undefined
    if (prefersReducedMotion()) return undefined
    if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) {
      return undefined
    }

    const xTo = gsap.quickTo(el, 'x', { duration: 0.4, ease: 'power4.out' })
    const yTo = gsap.quickTo(el, 'y', { duration: 0.4, ease: 'power4.out' })
    let inside = false

    const onMove = (event) => {
      const rect = el.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const dx = event.clientX - cx
      const dy = event.clientY - cy
      const near =
        Math.abs(dx) < rect.width / 2 + radius && Math.abs(dy) < rect.height / 2 + radius

      if (!near) {
        if (inside) {
          inside = false
          xTo(0)
          yTo(0)
        }
        return
      }

      inside = true
      xTo(gsap.utils.clamp(-max, max, dx * strength))
      yTo(gsap.utils.clamp(-max, max, dy * strength))
    }

    const onLeave = () => {
      inside = false
      xTo(0)
      yTo(0)
    }

    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerleave', onLeave, { passive: true })
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerleave', onLeave)
      gsap.killTweensOf(el)
      gsap.set(el, { x: 0, y: 0 })
    }
  }, [ref, strength, radius, max])
}
