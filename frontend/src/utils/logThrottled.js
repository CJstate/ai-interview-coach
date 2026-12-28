/**
 * Rate-limited console logging for per-frame code paths.
 *
 * WHY THIS EXISTS
 * ---------------
 * Several warnings in this app sit inside MediaPipe's `onResults` callback, which runs up
 * to 30x/second. A `console.warn` there does not just look bad:
 *
 *   1. It floods the console, which buries the ONE line that matters.
 *   2. Each call with a structured object forces the DevTools to retain a structured clone
 *      of that object. At 30fps for a 60-second answer that is ~1800 retained clones -
 *      a real, measurable memory cost, not just noise.
 *
 * `console` is genuinely the right place for diagnostics - a developer debugging iris
 * tracking needs them. The problem is the RATE, not the existence.
 *
 * WHY A SHARED MODULE RATHER THAN THREE LOCAL COUNTERS
 * v35 fixed the `IRIS POSITIONS UNRELIABLE` warning by adding a module-scoped timestamp
 * directly in `eyeContactCalculator.js`. That worked, and then two more per-frame warnings
 * were found - `IRIS LANDMARKS MISSING` and `scorer rejected a frame` - each of which needed
 * the same counter. Copying the pattern three more times is how the next one gets missed.
 *
 * So: one throttle, keyed per call site.
 */

/** Default window. Long enough that a stable condition logs once, short enough that a
 *  genuine transition is still visible within one answer. */
const DEFAULT_WINDOW_MS = 10_000

/** @type {Map<string, number>} */
const lastAt = new Map()

/**
 * Log at most once per `windowMs` for this `key`.
 *
 * @param {string} key      stable identity for the call site (the message works)
 * @param {string} message  what to print
 * @param {*}      [detail] optional structured payload - SKIPPED entirely when throttled,
 *                          so the serialisation cost is never paid on a suppressed call
 * @param {{ windowMs?: number, level?: 'warn'|'info'|'log' }} [opts]
 * @returns {boolean} true if this call actually logged
 */
export function logThrottled(key, message, detail, opts = {}) {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS
  const level = opts.level ?? 'warn'

  const now = Date.now()
  const last = lastAt.get(key)

  if (last !== undefined && now - last < windowMs) return false

  lastAt.set(key, now)
  const fn = console[level] ?? console.log
  if (detail === undefined) fn(message)
  else fn(message, detail)
  return true
}

/**
 * Log only on a STATE CHANGE, then never again until the state flips back.
 *
 * This is the right tool for a condition that is stable for a whole session - "iris
 * landmarks are missing" is either true for the entire interview or false for it. A time
 * window would still print every 10s forever; a transition log prints once.
 *
 * @param {string} key   stable identity, including the state, e.g. 'iris:missing'
 * @param {boolean} isActive current value of the condition
 * @param {() => void} emit called only on a transition
 */
export function logOnTransition(key, isActive, emit) {
  const flagKey = `${key}:active`
  const wasActive = lastAt.get(flagKey) === 1

  if (isActive === wasActive) return false
  lastAt.set(flagKey, isActive ? 1 : 0)

  emit()
  return true
}

/** Test/reset hook - clears every throttle. Used by nothing in production. */
export function __resetThrottles() {
  lastAt.clear()
}