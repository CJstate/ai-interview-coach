/**
 * Backend identity check.
 *
 * WHY THIS EXISTS
 * ---------------
 * This repo contains two FastAPI applications that both bind port 8000 and both answer
 * `GET /api/health` with the same `{"status": "healthy"}` shape:
 *
 *     backend_app.main:app   the real one  - /api/interviews, /api/analysis, /api/reports
 *     app.main:app           a legacy app  - /api/questions, /api/sessions, /api/answers
 *
 * Nothing about a health probe distinguishes them. So when the wrong one is running, the app
 * loads, the status bar goes green, and then the session bootstraps, completes, analyses and
 * fetches its report - four requests, four 404s, no explanation anywhere. That is exactly the
 * failure this module exists to convert into a single sentence.
 *
 * WHAT IT DOES
 * ------------
 * Probes `/api/health` once per page load and checks the `service` identity field that
 * `backend_app.main` returns. It never blocks rendering and never throws: a backend that is
 * simply down is a different (and much more obvious) problem than a backend that is up and
 * wrong, so an unreachable API is left alone.
 *
 * Subscribers re-run the probe when the answer flips, so a server swap mid-session (killing
 * uvicorn and restarting it) is caught rather than cached forever.
 */

const HEALTH_URL = `${import.meta.env.VITE_API_URL || 'http://localhost:8000'}/api/health`
const REQUIRED_SERVICE = 'ai-interview-coach'

let cached = null
let inFlight = null
const listeners = new Set()

function publish(next) {
  const changed =
    (cached && cached.state) !== (next && next.state) ||
    (cached && cached.service) !== (next && next.service)
  cached = next
  if (changed) {
    for (const fn of listeners) {
      try {
        fn(next)
      } catch {
        /* a broken subscriber must not break the probe for everyone else */
      }
    }
  }
  return next
}

/**
 * Probe the backend once. Concurrent callers share a single in-flight request so a page with
 * several components asking at the same time produces one network call, not N.
 */
export function probeBackend() {
  if (inFlight) return inFlight

  inFlight = (async () => {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 4000)

      const res = await fetch(HEALTH_URL, { signal: controller.signal })
      clearTimeout(timer)

      // 404 here is itself diagnostic: neither app mounted /api/health the way we expect, or
      // something that is not this project's backend answered on port 8000.
      if (!res.ok) {
        return publish({ state: 'wrong', service: null, status: res.status, detail: 'health endpoint rejected' })
      }

      const data = await res.json()

      // The legacy app, or anything else on this port.
      if (data && data.service && data.service !== REQUIRED_SERVICE) {
        return publish({
          state: 'wrong',
          service: data.service,
          status: res.status,
          detail: `a different service ("${data.service}") answered on this port`,
        })
      }

      // The real app. Note `data.service === undefined` is accepted: a backend older than the
      // identity block still works, and refusing to trust it would be a worse failure.
      return publish({ state: 'ok', service: data?.service ?? REQUIRED_SERVICE, status: res.status })
    } catch {
      // Offline / server not started. Not our problem to diagnose loudly - the network
      // panel will already say "connection refused", and shouting about it here would
      // duplicate a message the user cannot act on any differently.
      return publish({ state: 'unreachable', service: null, status: 0 })
    } finally {
      inFlight = null
    }
  })()

  return inFlight
}

/** Current verdict without issuing a request. */
export function getBackendState() {
  return cached
}

export function subscribeBackend(fn) {
  listeners.add(fn)
  if (cached) fn(cached)
  return () => listeners.delete(fn)
}

/**
 * True when the API answered but is demonstrably not this project's backend.
 * Callers use this to decide whether a 404 deserves an explanation.
 */
export function isWrongBackend() {
  return Boolean(cached && cached.state === 'wrong')
}

/**
 * Human-readable remediation. Shown verbatim in the UI so the user is not asked to debug.
 */
export const BACKEND_REMEDY =
  'Port 8000 is serving the wrong application, so every /api/interviews, /api/analysis and /api/reports request returns 404. ' +
  'Stop the process holding that port and start the real backend: cd backend, then ' +
  '`python -m uvicorn backend_app.main:app --port 8000`. ' +
  'Verify with `curl -s localhost:8000/api/health` — the "service" field must read "ai-interview-coach".'