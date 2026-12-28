/**
 * Guarded GSAP targets.
 *
 * WHY THIS EXISTS
 * ---------------
 * GSAP logs a warning for every call whose target resolves to nothing:
 *
 *     GSAP target [object NodeList] not found.   <- a NodeList that matched 0 elements
 *     GSAP target  not found.                    <- a selector string that matched 0 elements
 *
 * Both are easy to produce and easy to miss, because the call "works": it just animates
 * nothing and prints noise on every navigation. Three separate causes showed up here:
 *
 *   1. `querySelectorAll(...)` returning an empty NodeList. A raw NodeList is not a valid
 *      GSAP target in the first place - GSAP wants elements or a selector string. Passing
 *      one is the specific thing that produces the `[object NodeList]` wording.
 *   2. A selector for a class that was removed from the markup in an earlier refactor,
 *      with the query left behind pointing at nothing.
 *   3. A selector scoped to a container that has not rendered yet, so the selector is
 *      empty at effect time and only becomes valid later.
 *
 * The fix is not "add a null check at each call site" - that is exactly how one gets
 * missed the next time. It is one function that normalises the input to a real array, and
 * thin wrappers that no-op when it comes back empty, so a missing target is silent instead
 * of a console warning.
 */
import { gsap } from 'gsap'

/**
 * @param {string|Element|Element[]|NodeList|null|undefined} target
 * @param {Element|Document|null} [scope] limits a selector search to this root
 * @returns {Element[]} a real array; empty when nothing matched
 */
export function resolveTargets(target, scope) {
  if (target == null) return []

  // A NodeList (or HTMLCollection) is the specific input that yields the
  // `[object NodeList]` message - convert it before GSAP ever sees it.
  if (typeof NodeList !== 'undefined' && target instanceof NodeList) return Array.from(target)
  if (typeof HTMLCollection !== 'undefined' && target instanceof HTMLCollection) return Array.from(target)

  if (typeof target === 'string') {
    // A blank selector is the `GSAP target  not found.` case. `querySelectorAll('')`
    // throws, so guard explicitly instead of relying on either path.
    const trimmed = target.trim()
    if (!trimmed) return []
    const root = scope || document
    try {
      return Array.from(root.querySelectorAll(trimmed))
    } catch {
      // An invalid selector (e.g. built from an unescaped id) must not take the page
      // down; it is a cosmetic animation and there is simply nothing to animate.
      return []
    }
  }

  if (Array.isArray(target)) return target.filter(Boolean)

  if (typeof Element !== 'undefined' && target instanceof Element) return [target]

  return [target].filter(Boolean)
}

export function tweenTo(targets, vars, scope) {
  const list = resolveTargets(targets, scope)
  return list.length ? gsap.to(list, vars) : null
}

export function tweenFrom(targets, vars, scope) {
  const list = resolveTargets(targets, scope)
  return list.length ? gsap.from(list, vars) : null
}

/** `fromTo` with an explicit end state - never `from`, which derives its end value from
 *  the element's current computed style and so silently animates 0 -> 0 whenever CSS is
 *  also hiding the target. */
export function tweenFromTo(targets, from, to, scope) {
  const list = resolveTargets(targets, scope)
  return list.length ? gsap.fromTo(list, from, to) : null
}

export function tweenSet(targets, vars, scope) {
  const list = resolveTargets(targets, scope)
  return list.length ? gsap.set(list, vars) : null
}