/**
 * Canonical MediaPipe Face Mesh contours.
 *
 * These are the official 468-point topology loops (subset), used to draw connected
 * outlines instead of scattered dots: face oval, both eyes, outer/inner lips, both
 * brows, plus the iris centres which get their own treatment.
 *
 * Indices are stable across the 0.10.x FaceMesh / FaceLandmarker models.
 */

export const FACE_OVAL = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379,
  378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127,
  162, 21, 54, 103, 67, 109,
]

export const LEFT_EYE = [
  33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246,
]

export const RIGHT_EYE = [
  263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466,
]

export const LIPS_OUTER = [
  61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0,
  37, 39, 40, 185,
]

export const LIPS_INNER = [
  78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13,
  82, 81, 80, 191,
]

export const LEFT_BROW = [70, 63, 105, 66, 107, 55, 65, 52, 53, 46]

export const RIGHT_BROW = [336, 296, 334, 293, 300, 285, 295, 282, 283, 276]

/** Iris centres - drawn as filled discs rather than outlines. */
export const IRIS = [468, 473]

/** Cheek / jaw landmarks that make the lower face readable when tracking is lost. */
export const CHEEK = [50, 280, 425, 205, 36, 266]

/**
 * Draw order matters: later groups render on top.
 * `close` wraps the polyline back to its first point.
 */
export const FACE_CONTOURS = [
  { id: 'oval', points: FACE_OVAL, color: '#14b8a6', lineWidth: 2, alpha: 0.55, close: true },
  { id: 'cheek', points: CHEEK, color: '#14b8a6', lineWidth: 1.2, alpha: 0.3, close: false },
  { id: 'leftBrow', points: LEFT_BROW, color: '#06b6d4', lineWidth: 1.5, alpha: 0.85, close: false },
  { id: 'rightBrow', points: RIGHT_BROW, color: '#06b6d4', lineWidth: 1.5, alpha: 0.85, close: false },
  { id: 'leftEye', points: LEFT_EYE, color: '#22d3ee', lineWidth: 1.5, alpha: 0.95, close: true },
  { id: 'rightEye', points: RIGHT_EYE, color: '#22d3ee', lineWidth: 1.5, alpha: 0.95, close: true },
  { id: 'lipsOuter', points: LIPS_OUTER, color: '#f97316', lineWidth: 1.5, alpha: 0.8, close: true },
  { id: 'lipsInner', points: LIPS_INNER, color: '#fb923c', lineWidth: 1.5, alpha: 0.6, close: true },
]

/** Every contour index in one flat array, for the "show all landmarks" debug mode. */
export const ALL_CONTOUR_POINTS = Array.from(
  new Set([
    ...FACE_OVAL,
    ...CHEEK,
    ...LEFT_BROW,
    ...RIGHT_BROW,
    ...LEFT_EYE,
    ...RIGHT_EYE,
    ...LIPS_OUTER,
    ...LIPS_INNER,
    ...IRIS,
  ])
)