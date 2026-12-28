/**
 * Cheap, synchronous capability probe for motion budgets.
 *
 * WHY NOT A BENCHMARK
 * -------------------
 * Running a real GPU benchmark before the first paint delays the first paint. The signals
 * the browser already exposes - logical cores, device memory, pointer type, reduced motion -
 * are enough to choose between "full field" and "reduced field". They are heuristics, not
 * measurements, so every consumer must treat them as a budget hint and keep a CSS fallback.
 *
 * The reduced-motion preference always wins: it is an explicit request from the person,
 * while core count is a guess about the machine.
 */
export function prefersReducedMotion() {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export function isLowPowerDevice() {
  if (typeof navigator === 'undefined') return false
  const cores = navigator.hardwareConcurrency || 4
  // deviceMemory is Chromium-only and capped at 8; undefined on Safari/Firefox.
  const memory = navigator.deviceMemory || 8
  const smallViewport =
    typeof window !== 'undefined' && window.matchMedia?.('(max-width: 640px)').matches
  return cores <= 4 || memory <= 4 || Boolean(smallViewport)
}

/**
 * Particle count for decorative WebGL. Full tier is the existing 2400; low tier drops to
 * 900, which is still a field rather than a handful of dots but cuts vertex work by 62%.
 */
export function particleBudget(full = 2400, low = 900) {
  // Reduced motion is handled by freezing the clock, not by deleting the scene: a static
  // field is still the hero's material. Removing it would turn the degradation into a
  // visibly different page.
  return isLowPowerDevice() ? low : full
}
