import { createContext, useContext, useState, useEffect, useMemo } from 'react'

/**
 * Application theme: light / dark / follow-the-system.
 *
 * WHY CSS CLASSES AND NOT TAILWIND'S `dark:` PREFIX
 * -----------------------------------------------
 * The `dark:` variant is a two-state switch (on / off) hard-wired to the `.dark` class.
 * "Follow the system" is a third state, and it has to react to the OS flipping at sunset
 * without a reload. Resolving that down to exactly one of two values first, then exposing
 * ONE resolved class, keeps a single code path: everything downstream just reads
 * `data-theme` and never has to reason about what "system" means.
 *
 * Every colour in the UI is a CSS custom property (see index.css), so switching the theme
 * repaints the whole app without React re-rendering a single component.
 */
const ThemeContext = createContext(null)

/** localStorage keys are shared with the rest of the app's preferences. */
const STORAGE_KEY = 'app_theme'
const VALID = new Set(['light', 'dark', 'system'])

function readStored() {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)
    // v5: dark is the PRIMARY canvas, light is the derivative. A first-run user lands on
    // the designed-for surface instead of whatever the OS happens to prefer; the System
    // option is still one click away and still persists once chosen.
    return value && VALID.has(value) ? value : 'dark'
  } catch {
    // Private mode / disabled storage: use the primary canvas rather than crash.
    return 'dark'
  }
}

/** Resolve 'system' into the concrete scheme the OS is asking for right now. */
function resolveScheme(theme) {
  if (theme !== 'system') return theme
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'dark'
  }
}

export const THEME_OPTIONS = [
  { value: 'light', label: '白天', short: 'Light', icon: '☀' },
  { value: 'dark', label: '黑夜', short: 'Dark', icon: '☾' },
  { value: 'system', label: '跟随系统', short: 'System', icon: '⌘' },
]

export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState(readStored)

  // Paint the document. `data-theme` drives the CSS variables; the `light` / `dark` classes
  // exist for any third-party or future stylesheet that prefers a class hook.
  useEffect(() => {
    const root = document.documentElement
    const apply = () => {
      const resolved = resolveScheme(theme)
      root.setAttribute('data-theme', resolved)
      root.classList.remove('light', 'dark')
      root.classList.add(resolved)
      // Tells the browser which scrollbar/form-control palette to render, and stops it
      // from auto-inverting our colours.
      root.style.colorScheme = resolved
    }

    apply()

    // Only listen while following the OS. `addListener` is the deprecated spelling kept as
    // a fallback for older Safari, which still lacks addEventListener on MediaQueryList.
    if (theme === 'system') {
      let mq
      try {
        mq = window.matchMedia('(prefers-color-scheme: dark)')
      } catch {
        return undefined
      }
      const handler = () => apply()
      if (mq.addEventListener) {
        mq.addEventListener('change', handler)
        return () => mq.removeEventListener('change', handler)
      }
      mq.addListener(handler)
      return () => mq.removeListener(handler)
    }
    return undefined
  }, [theme])

  const changeTheme = (next) => {
    if (!VALID.has(next)) return
    setTheme(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      /* persistence is best-effort */
    }
  }

  const value = useMemo(
    () => ({ theme, resolvedTheme: resolveScheme(theme), changeTheme }),
    [theme],
  )

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  const ctx = useContext(ThemeContext)
  if (!ctx) {
    throw new Error('useTheme must be used inside <ThemeProvider>')
  }
  return ctx
}

export default ThemeContext