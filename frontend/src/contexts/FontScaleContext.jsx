import { createContext, useContext, useEffect, useState } from 'react'

const STORAGE_KEY = 'ui_font_scale'
const DEFAULT_SCALE = 1.12

export const FONT_SCALES = [
  { value: 1, label: 'Compact' },
  { value: 1.12, label: 'Standard' },
  { value: 1.24, label: 'Large' },
  { value: 1.36, label: 'Extra large' },
]

const FontScaleContext = createContext({ scale: DEFAULT_SCALE, setScale: () => {} })

export function FontScaleProvider({ children }) {
  const [scale, setScaleState] = useState(() => {
    try {
      const raw = Number(window.localStorage.getItem(STORAGE_KEY))
      return FONT_SCALES.some((o) => o.value === raw) ? raw : DEFAULT_SCALE
    } catch {
      return DEFAULT_SCALE
    }
  })

  useEffect(() => {
    document.documentElement.style.zoom = String(scale)
    document.documentElement.style.setProperty('--ui-scale', String(scale))
    try {
      window.localStorage.setItem(STORAGE_KEY, String(scale))
    } catch {
      /* ignore storage quota errors */
    }
  }, [scale])

  return (
    <FontScaleContext.Provider value={{ scale, setScale: setScaleState }}>
      {children}
    </FontScaleContext.Provider>
  )
}

export const useFontScale = () => useContext(FontScaleContext)
