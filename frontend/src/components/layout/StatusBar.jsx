import { useEffect, useState } from 'react'
import { useLanguage } from '../../contexts/LanguageContext'
import { BackendIdentityPill } from '../BackendMismatchBanner'
import { API_STATUS_EVENT } from '../../services/api'

const HEALTH_INTERVAL_MS = 30000

/** Compact backend health indicator, embedded in the workspace top bar. */
export default function StatusBar() {
  const { t } = useLanguage()
  const [backend, setBackend] = useState('checking')
  const [transport, setTransport] = useState('ok')

  useEffect(() => {
    let cancelled = false
    const ping = async () => {
      const base = import.meta.env.VITE_API_URL || 'http://localhost:8000'
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 4000)
        const response = await fetch(`${base}/api/health`, { signal: controller.signal })
        clearTimeout(timer)
        if (!cancelled) setBackend(response.ok ? 'online' : 'degraded')
      } catch {
        if (!cancelled) setBackend('offline')
      }
    }
    ping()
    const id = setInterval(ping, HEALTH_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [])

  useEffect(() => {
    const onStatus = (event) => setTransport(event.detail?.status || 'ok')
    window.addEventListener(API_STATUS_EVENT, onStatus)
    return () => window.removeEventListener(API_STATUS_EVENT, onStatus)
  }, [])

  const reconnecting = transport === 'retrying'
  const dot = reconnecting || backend === 'checking'
    ? 'bg-[rgb(var(--c-warning))] animate-pulse'
    : backend === 'online'
      ? 'bg-[rgb(var(--c-success))]'
      : 'bg-[rgb(var(--c-danger))]'

  const label = reconnecting
    ? t('Reconnecting…')
    : backend === 'online'
      ? t('Backend online')
      : backend === 'checking'
        ? 'Checking…'
        : t('Disconnected')

  return (
    <span className="flex items-center gap-2 text-[11px] text-[rgb(var(--c-text-secondary))]" aria-label="Backend status">
      <BackendIdentityPill />
      <span className="flex items-center gap-1.5 whitespace-nowrap" title={label}>
        <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
        <span className="hidden md:inline">{label}</span>
      </span>
    </span>
  )
}
