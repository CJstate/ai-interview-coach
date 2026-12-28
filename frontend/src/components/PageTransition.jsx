import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import gsap from 'gsap'

/**
 * Minimal route arrival: a 10px rise + fade on the incoming page only.
 * No overlay, no light sweep, no exit state that can get stuck.
 */
export default function PageTransition({ children }) {
  const location = useLocation()
  const ref = useRef(null)
  const firstRender = useRef(true)
  const key = location.pathname

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    const el = ref.current
    if (!el) return
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return
    }

    const ctx = gsap.context(() => {
      gsap.fromTo(
        el,
        { opacity: 0, y: 8 },
        { opacity: 1, y: 0, duration: 0.24, ease: 'power2.out', clearProps: 'transform,opacity' },
      )
    }, ref)
    return () => ctx.revert()
  }, [key])

  return (
    <div ref={ref} className="min-w-0">
      {children}
    </div>
  )
}
