import { useEffect, useState } from 'react'
import { AlertTriangle, Terminal, X } from 'lucide-react'
import { probeBackend, subscribeBackend, BACKEND_REMEDY } from '../utils/backendIdentity'

/**
 * Renders only when the API answered but identified as something other than this project's
 * backend. Deliberately modal-ish and deliberately loud: the alternative is a page of dead
 * buttons with no explanation, which is the single most expensive failure mode in a product
 * whose entire value depends on the backend.
 *
 * An unreachable backend is NOT shown here. "Failed to fetch" is self-explanatory and already
 * reported by the network panel; adding a red banner on top of a browser-level error is noise.
 */
export default function BackendMismatchBanner() {
  const [state, setState] = useState(null)

  useEffect(() => {
    probeBackend()
    return subscribeBackend(setState)
  }, [])

  const [dismissed, setDismissed] = useState(false)
  useEffect(() => {
    setDismissed(false)
  }, [state?.status])

  if (!state || state.state !== 'wrong' || dismissed) return null

  return (
    <div
      role="alert"
      className="relative z-[300] flex items-start gap-3 border-b border-[rgb(var(--c-danger))]/35 bg-[rgb(var(--c-danger))]/[0.08] px-5 py-3.5 backdrop-blur-xl"
    >
      <AlertTriangle size={17} className="mt-0.5 shrink-0 text-[rgb(var(--c-danger))]" />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold text-[rgb(var(--c-danger))]">
          Wrong backend on port 8000 — requests are failing with 404
        </p>
        <p className="mt-1 text-[12px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
          {BACKEND_REMEDY}
        </p>
      </div>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss"
        className="shrink-0 rounded p-1 text-[rgb(var(--c-text-muted))] transition-colors hover:text-[rgb(var(--c-text-primary))]"
      >
        <X size={14} />
      </button>
    </div>
  )
}

/** Small inline pill for the status bar. */
export function BackendIdentityPill() {
  const [state, setState] = useState(null)

  useEffect(() => {
    probeBackend()
    return subscribeBackend(setState)
  }, [])

  if (!state || state.state === 'unreachable') return null

  const wrong = state.state === 'wrong'
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] tracking-wide ${
        wrong
          ? 'border-[rgb(var(--c-danger))]/40 text-[rgb(var(--c-danger))]'
          : 'border-emerald-500/30 text-emerald-400'
      }`}
      title={wrong ? BACKEND_REMEDY : 'Connected to backend_app'}
    >
      <Terminal size={10} />
      {wrong ? 'wrong API' : 'API Connected'}
    </span>
  )
}