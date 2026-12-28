/**
 * Global mount point for achievement toasts.
 *
 * The toast needs the session list, and every page would otherwise fetch it again just to
 * show a notification. This fetches once at the app level and derives the stats that
 * `utils/achievements` evaluates, so the sidebar badge, the Home panel and the toast all
 * read the same numbers from the same request.
 */
import { useEffect, useMemo, useState } from 'react'
// `./AchievementToastUI`, NOT `./AchievementToast`. This file is AchievementToast - importing
// './AchievementToast' from inside it resolves to THIS module, so `AchievementToastUI` was
// bound to this same component and `<AchievementToastUI stats={...} />` rendered
// `<AchievementToast stats={...} />`, which rendered itself, and so on until the fiber tree
// overflowed the stack in React's commit phase. It hid until `derived` became non-null, i.e.
// until the /api/interviews/ fetch resolved, which is why it appeared to be triggered by
// navigating rather than by loading.
import AchievementToastUI from './AchievementToastUI'
import { deriveStats, reconcileStore } from '../../utils/achievements'

export default function AchievementToast() {
  const [stats, setStats] = useState(null)

  useEffect(() => {
    const api = import.meta.env.VITE_API_URL || 'http://localhost:8000'
    let cancelled = false

    // The full history, not the endpoint's default ten rows: `reconcileStore` decides whether
    // the store is justifiable from these stats, and a truncated window would make a
    // legitimate store look unjustified.
    fetch(`${api}/api/interviews/?limit=200`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows) => {
        if (cancelled) return
        const derived = deriveStats(Array.isArray(rows) ? rows : [])
        /*
          Reconcile BEFORE anything can toast.

          This is the "I never did an interview and it gave me a trophy" fix. Two guarantees,
          both of which must happen before `unacknowledged()` is consulted by the toast:
            - a store claiming achievements the stats cannot justify is discarded;
            - achievements earned in a PREVIOUS session are acknowledged rather than
              announced, so opening the app never looks like a reward for logging in.
        */
        reconcileStore(derived)
        setStats(derived)
      })
      .catch(() => {
        /* no stats -> no toasts. Never an error state for a decoration. */
      })

    return () => {
      cancelled = true
    }
  }, [])

  // `deriveStats` returns a new object each call; memoising on `stats` keeps the toast's
  // internal effect (which keys on completed/streak/bestOverall) from re-running on every
  // unrelated render.
  const derived = useMemo(() => stats, [stats]);

  if (!derived) return null;
  return <AchievementToastUI stats={derived} />
}
