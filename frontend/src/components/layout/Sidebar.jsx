import { NavLink } from 'react-router-dom'
import {
  Home as HomeIcon,
  Activity,
  Clock,
  Settings as SettingsIcon,
  Dumbbell,
  Cpu,
  Github,
  Sun,
  Moon,
  Monitor,
} from 'lucide-react'
import { BRAND_REPO_URL } from '../../constants/brand'
import { useLanguage } from '../../contexts/LanguageContext'
import { useTheme, THEME_OPTIONS } from '../../contexts/ThemeContext'
import BrandMark from '../BrandMark'

const ITEMS = [
  { key: 'home', label: 'New Interview', short: 'Home', to: '/', icon: HomeIcon, end: true },
  { key: 'drill', label: 'Drill', short: 'Drill', to: '/drill', icon: Dumbbell },
  { key: 'history', label: 'History', short: 'History', to: '/history', icon: Clock },
  { key: 'dashboard', label: 'Dashboard', short: 'Stats', to: '/dashboard', icon: Activity },
  { key: 'settings', label: 'Models & Settings', short: 'Models', to: '/settings', icon: SettingsIcon },
  { key: 'open-source', label: 'Open Source', short: 'OSS', to: '/open-source', icon: Cpu },
]

const THEME_ICON = { light: Sun, dark: Moon, system: Monitor }

export default function Sidebar() {
  const { t } = useLanguage()
  const { theme, changeTheme } = useTheme()
  const ThemeIcon = THEME_ICON[theme] || Monitor

  const cycleTheme = () => {
    const index = THEME_OPTIONS.findIndex((option) => option.value === theme)
    changeTheme(THEME_OPTIONS[(index + 1) % THEME_OPTIONS.length].value)
  }

  return (
    <>
      <aside
        className="sidebar-surface flex h-full w-[216px] shrink-0 flex-col border-r border-[rgb(var(--c-border))]/12 max-md:hidden"
        aria-label={t('Primary navigation')}
      >
        <NavLink
          to="/"
          className="group flex h-[58px] shrink-0 items-center gap-3 border-b border-[rgb(var(--c-border))]/10 px-4 transition-colors hover:bg-[rgb(var(--c-text-primary))]/[0.03]"
        >
          <BrandMark size={32} className="shadow-[0_0_20px_rgba(92,138,255,0.28)] transition-transform duration-300 group-hover:scale-105" />
          <span className="min-w-0">
            <span className="block truncate text-[14.5px] font-semibold leading-tight tracking-tight text-[rgb(var(--c-text-primary))]">
              Interview Coach
            </span>
            <span className="mt-0.5 block truncate text-[10.5px] font-medium tracking-wide text-[rgb(var(--c-text-muted))]">
              {t('AI Mock Interview')}
            </span>
          </span>
        </NavLink>

        <div className="px-4 pb-1.5 pt-4 text-[11.5px] font-medium text-[rgb(var(--c-text-muted))]">
          {t('Workspace')}
        </div>

        <nav className="flex flex-col gap-1 px-2.5">
          {ITEMS.map((item) => (
            <NavLink
              key={item.key}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                [
                  'nav-item relative flex h-10 items-center gap-3 rounded-lg px-3 text-[13.5px] transition-all duration-150',
                  isActive
                    ? 'nav-item-active font-semibold text-[rgb(var(--c-primary))]'
                    : 'font-medium text-[rgb(var(--c-text-secondary))] hover:bg-[rgb(var(--c-text-primary))]/[0.05] hover:text-[rgb(var(--c-text-primary))]',
                ].join(' ')
              }
            >
              {({ isActive }) => (
                <>
                  <item.icon
                    size={17}
                    strokeWidth={isActive ? 2.1 : 1.8}
                    className="shrink-0"
                  />
                  <span className="truncate">{t(item.label)}</span>
                </>
              )}
            </NavLink>
          ))}
        </nav>

        <div className="mt-auto flex flex-col gap-1 border-t border-[rgb(var(--c-border))]/10 p-2.5">
          <button
            type="button"
            onClick={cycleTheme}
            className="flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-[13px] text-[rgb(var(--c-text-secondary))] transition-colors hover:bg-[rgb(var(--c-text-primary))]/[0.05] hover:text-[rgb(var(--c-text-primary))]"
          >
            <ThemeIcon size={16} />
            <span className="capitalize">{t('Theme')} · {theme}</span>
          </button>
          <a
            href={BRAND_REPO_URL}
            target="_blank"
            rel="noreferrer"
            className="flex h-9 items-center gap-2.5 rounded-lg px-3 text-[13px] text-[rgb(var(--c-text-secondary))] transition-colors hover:bg-[rgb(var(--c-text-primary))]/[0.05] hover:text-[rgb(var(--c-text-primary))]"
          >
            <Github size={16} />
            <span>GitHub</span>
          </a>
        </div>
      </aside>

      {/* Mobile bottom bar */}
      <nav
        className="fixed inset-x-0 bottom-0 z-[100] flex h-14 items-center justify-around border-t border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-secondary))] px-1 md:hidden"
        aria-label={t('Primary navigation')}
      >
        {ITEMS.map((item) => (
          <NavLink
            key={item.key}
            to={item.to}
            end={item.end}
            className={({ isActive }) =>
              [
                'flex flex-col items-center justify-center gap-0.5 rounded-md px-2 py-1 text-[11px]',
                isActive ? 'text-[rgb(var(--c-primary))]' : 'text-[rgb(var(--c-text-secondary))]',
              ].join(' ')
            }
          >
            <item.icon size={18} strokeWidth={1.8} />
            <span>{t(item.short)}</span>
          </NavLink>
        ))}
      </nav>
    </>
  )
}
