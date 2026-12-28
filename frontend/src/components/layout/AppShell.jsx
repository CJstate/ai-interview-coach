import { useEffect } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { ArrowUpRight, Cpu } from 'lucide-react'
import { useLanguage } from '../../contexts/LanguageContext'
import Sidebar from './Sidebar'
import StatusBar from './StatusBar'
import ErrorBoundary from './ErrorBoundary'

const ROUTE_META = [
  { match: (p) => p === '/', title: 'New Interview', hint: 'Resume · role · mode — ready in one screen' },
  { match: (p) => p.startsWith('/settings'), title: 'Settings', hint: 'Models, providers and voice' },
  { match: (p) => p.startsWith('/dashboard'), title: 'Dashboard', hint: 'Progress and score trends' },
  { match: (p) => p.startsWith('/history'), title: 'History', hint: 'Past sessions and reports' },
  { match: (p) => p.startsWith('/drill'), title: 'Drill', hint: 'Single-question practice without camera' },
  { match: (p) => p.startsWith('/results') || p.startsWith('/report'), title: 'Report', hint: 'Interview analysis and feedback' },
  { match: (p) => p.startsWith('/open-source'), title: 'Open Source', hint: 'MIT licensed · local-first' },
]

export default function AppShell({ children, model, chrome = true }) {
  const location = useLocation()
  const { t } = useLanguage()

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const main = document.querySelector('main[data-shell-scroll]')
      if (!main) return
      main.scrollTop = 0
      void main.offsetHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [location.pathname])

  if (!chrome) {
    return (
      <div data-fullbleed="true" className="min-h-screen bg-[rgb(var(--c-bg-primary))] text-[rgb(var(--c-text-primary))]">
        {children}
      </div>
    )
  }

  const meta = ROUTE_META.find((m) => m.match(location.pathname)) || ROUTE_META[0]

  return (
    <div className="app-shell-bg flex h-[100dvh] w-full overflow-hidden bg-[rgb(var(--c-bg-primary))] text-[rgb(var(--c-text-primary))]">
      <Sidebar />

      <div className="flex min-w-0 flex-1 flex-col pb-16 md:pb-0">
        {/* Compact 46px workspace bar: location on the left, live model + backend on the right. */}
        <header className="shell-topbar flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-[rgb(var(--c-border))]/12 px-4 sm:px-5">
          <div className="flex min-w-0 items-baseline gap-3">
            <h2 className="w-[108px] shrink-0 truncate text-[14px] font-semibold tracking-tight text-[rgb(var(--c-text-primary))]">{t(meta.title)}</h2>
            <span className="hidden w-[320px] shrink-0 truncate text-[12px] text-[rgb(var(--c-text-muted))] lg:inline-block">{t(meta.hint)}</span>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            <Link
              to="/settings"
              title="Configure active model"
              className="hidden items-center gap-1.5 rounded-md border border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-bg-secondary))] px-2.5 py-1 text-[11.5px] text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-primary))]/50 hover:text-[rgb(var(--c-text-primary))] sm:flex"
            >
              <Cpu size={12} className="text-[rgb(var(--c-primary))]" />
              <span className="max-w-[200px] truncate font-mono text-[11px]">{model || t('Select model')}</span>
              <ArrowUpRight size={11} className="opacity-50" />
            </Link>
            <StatusBar model={model} compact />
          </div>
        </header>

        <main
          data-shell-scroll="true"
          className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
          style={{ scrollbarColor: 'rgb(var(--c-border) / 0.2) transparent' }}
        >
          <ErrorBoundary resetKey={location.pathname} label="This page failed to render">
            {children}
          </ErrorBoundary>
        </main>
      </div>
    </div>
  )
}
