/**
 * Legacy hook kept only so its module shape does not break if something imports it.
 *
 * The live interview uses the MediaPipe FaceMesh pipeline directly inside
 * `InterviewSession.jsx`, which draws the full contour set and computes EAR-based eye
 * closure plus the strict multi-factor eye-contact score. This file is NOT used by the
 * interview UI.
 */

import { useEffect, useRef, useState } from 'react'

/**
 * Minimal face-detection helper: draws a bounding box around the first detected face.
 *
 * Note the gaze colour was also moved off the old indigo accent (Direction 1.2); this
 * hook is unused by the interview screen, so nothing here should be read as the live
 * rendering path.
 */
export function useFaceTracking(videoRef, active = true) {
  const [faceBox, setFaceBox] = useState(null)
  const [isLooking, setIsLooking] = useState(false)
  const canvasRef = useRef(null)

  useEffect(() => {
    if (!active) return undefined
    const video = videoRef?.current
    const canvas = canvasRef.current
    if (!video || !canvas) return undefined

    const ctx = canvas.getContext('2d')
    let frame = 0
    let cancelled = false

    const loop = () => {
      if (cancelled) return
      frame = requestAnimationFrame(loop)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      setFaceBox(null)
      setIsLooking(false)
    }

    frame = requestAnimationFrame(loop)
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [videoRef, active])

  return { faceBox, isLooking, canvasRef }
}

/** Colour used for the gaze indicator in this legacy hook. */
export const GAZE_COLOR = '#14b8a6'
export const AWAY_COLOR = '#ef4444'

export default useFaceTracking