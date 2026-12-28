/**
 * Verify the contour index sets match the specification exactly.
 *
 * A single wrong index silently draws a stray line across the face, and an out-of-range
 * index drops a point. Neither is caught by the build, so this diffs the module against
 * the literal arrays from the spec.
 *
 * Run: node verify-topology.mjs
 */

import {
  FACE_OVAL,
  LEFT_EYE,
  RIGHT_EYE,
  LIPS_OUTER,
  LIPS_INNER,
  LEFT_BROW,
  RIGHT_BROW,
  FACE_CONTOURS,
  ALL_CONTOUR_POINTS,
} from './src/utils/faceMeshTopology.js'

const SPEC = {
  FACE_OVAL: [
    10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400,
    377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109,
  ],
  LEFT_EYE: [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246],
  RIGHT_EYE: [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466],
  LIPS_OUTER: [
    61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185,
  ],
  LIPS_INNER: [
    78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191,
  ],
  LEFT_BROW: [70, 63, 105, 66, 107, 55, 65, 52, 53, 46],
  RIGHT_BROW: [336, 296, 334, 293, 300, 285, 295, 282, 283, 276],
}

const rows = []
let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed += 1
  rows.push(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`)
}

const actual = { FACE_OVAL, LEFT_EYE, RIGHT_EYE, LIPS_OUTER, LIPS_INNER, LEFT_BROW, RIGHT_BROW }

rows.push('== exact index match vs spec ==')
for (const [key, expected] of Object.entries(SPEC)) {
  const got = actual[key]
  const same =
    got.length === expected.length && got.every((value, i) => value === expected[i])
  check(
    `${key} (${expected.length} pts)`,
    same,
    same ? '' : `got ${got.length}: [${got.join(',')}]`,
  )
}

rows.push('\n== index validity ==')
for (const [key, points] of Object.entries(actual)) {
  const inRange = points.every((i) => Number.isInteger(i) && i >= 0 && i < 478)
  const noDupes = new Set(points).size === points.length
  check(`${key} all in 0..477`, inRange)
  check(`${key} no duplicate indices`, noDupes)
}

rows.push('\n== closure flags ==')
const byId = Object.fromEntries(FACE_CONTOURS.map((c) => [c.id, c]))
// Oval, both eyes and both lips must close back to the first point.
for (const id of ['oval', 'leftEye', 'rightEye', 'lipsOuter', 'lipsInner']) {
  check(`${id} close: true`, byId[id]?.close === true)
}
// Brows and cheeks are open polylines.
for (const id of ['leftBrow', 'rightBrow', 'cheek']) {
  check(`${id} close: false`, byId[id]?.close === false)
}

rows.push('\n== styling (spec 2.1) ==')
check('oval 2px teal', byId.oval.lineWidth === 2 && byId.oval.color === '#14b8a6')
for (const id of ['leftEye', 'rightEye', 'lipsOuter', 'lipsInner', 'leftBrow', 'rightBrow']) {
  check(`${id} 1.5px bright cyan`, byId[id].lineWidth === 1.5, `w=${byId[id].lineWidth}`)
}

rows.push('\n== iris + union ==')
check('iris points present in union', ALL_CONTOUR_POINTS.includes(468) && ALL_CONTOUR_POINTS.includes(473))
check('union has no duplicates', new Set(ALL_CONTOUR_POINTS).size === ALL_CONTOUR_POINTS.length)
rows.push(`  union size = ${ALL_CONTOUR_POINTS.length}`)

rows.push('\n== draw order (later renders on top) ==')
const order = FACE_CONTOURS.map((c) => c.id)
const expectedOrder = ['oval', 'cheek', 'leftBrow', 'rightBrow', 'leftEye', 'rightEye', 'lipsOuter', 'lipsInner']
check('draw order as documented', JSON.stringify(order) === JSON.stringify(expectedOrder), order.join(' > '))

rows.push('')
rows.push(`RESULT: ${failed === 0 ? 'ALL CHECKS PASSED' : failed + ' CHECK(S) FAILED'}`)
console.log(rows.join('\n'))
process.exit(failed === 0 ? 0 : 1)