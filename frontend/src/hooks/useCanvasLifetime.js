import { useEffect, useRef, useState } from 'react'

/**
 * Keeps a decorative WebGL canvas from hoarding GPU contexts, and stops it rendering what
 * nobody can see.
 *
 * WHY THIS EXISTS
 * ---------------
 * `THREE.WebGLRenderer: Context Lost` is what the browser prints when it takes a WebGL context
 * away, and there are two ways a page like this walks into it:
 *
 * 1. A context is not released the instant a React component unmounts. @react-three/fiber
 *    tears its renderer down inside a `setTimeout(..., 500)` in its own source, so a route
 *    change that happens faster than that (Home -> Drill -> Home) mounts the next canvas while
 *    the previous context is still alive. Chrome allows roughly 16 live contexts per page;
 *    each cycle burns one more, and once the cap is hit the OLDEST context is lost - which is
 *    a canvas that was working a moment ago suddenly going black, the exact symptom reported.
 *    Here the renderer is disposed and force-lost synchronously in the unmount cleanup, so the
 *    slot is free before the next canvas asks for one.
 *
 * 2. A canvas that keeps rendering while the tab is hidden or after it has been scrolled out
 *    of view is pure GPU load for nothing - and a backgrounded WebGL page is the most common
 *    thing a driver reset kills. The render loop is stopped (`frameloop="never"`) whenever the
 *    tab is hidden or the canvas leaves the viewport, and resumed when either comes back.
 *    Stopping the loop does not clear the drawing buffer, so the last frame simply stays on
 *    screen - and in both cases the canvas is not being looked at anyway.
 *
 * `preserveDrawingBuffer` stays off, nothing is read back, and the pause is invisible: the
 * frame delta after a long pause is clamped by the components' own `useFrame`, so resuming
 * does not teleport the animation.
 *
 * @param {import('react').RefObject<HTMLElement>} ref ref to the element the canvas fills
 */
export default function useCanvasLifetime(ref) {
  const glRef = useRef(null)
  const inViewRef = useRef(true)
  const [running, setRunning] = useState(true)

  // 1. Deterministic teardown, on every unmount path including a full page teardown.
  useEffect(
    () => () => {
      const gl = glRef.current
      glRef.current = null
      if (!gl) return
      try {
        gl.dispose()
        // Frees the context in the GPU process now rather than when the GC gets around to it.
        gl.forceContextLoss?.()
      } catch {
        /* the context is already gone - nothing to release */
      }
    },
    [],
  )

  // 2. Render only what is on screen.
  useEffect(() => {
    const el = ref?.current
    const sync = () => setRunning(!document.hidden && inViewRef.current)
    document.addEventListener('visibilitychange', sync)

    let observer
    if (el && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        ([entry]) => {
          inViewRef.current = entry.isIntersecting
          sync()
        },
        // A little margin so the first visible frame is already drawn by the time it scrolls in.
        { rootMargin: '120px' },
      )
      observer.observe(el)
    }

    return () => {
      document.removeEventListener('visibilitychange', sync)
      observer?.disconnect()
    }
  }, [ref])

  return {
    /** Spread onto `<Canvas>`: carries `frameloop` and the renderer handle. */
    frameloop: running ? 'always' : 'never',
    onCreated: ({ gl }) => {
      glRef.current = gl
    },
  }
}
