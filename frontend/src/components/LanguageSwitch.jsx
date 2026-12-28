// INTERFACE_LANGUAGES, not LANGUAGES: the table also holds speech-only variants such as
// zh-TW that the interface has no translation set for. Offering them here would produce a
// half-translated page, so the interface switch only lists fully translated languages.
import { useLanguage, INTERFACE_LANGUAGES } from '../contexts/LanguageContext'

/**
 * English / 中文 toggle.
 *
 * `compact` renders the small menu-bar variant; the default renders the segmented control
 * used in the session configurator.
 *
 * Selection is immediate and persisted (see LanguageContext), so it also drives the TTS
 * voice and the question-generation prompt without any extra plumbing at the call site.
 */
export default function LanguageSwitch({ compact = false, className = '' }) {
  const { lang, setLang } = useLanguage()

  if (compact) {
    return (
      <div
        role="group"
        aria-label="Language"
        className={`flex items-center rounded-md border border-[rgb(var(--c-border))]/15 overflow-hidden ${className}`}
      >
        {INTERFACE_LANGUAGES.map((option) => {
          const active = lang === option.code
          return (
            <button
              key={option.code}
              type="button"
              onClick={() => setLang(option.code)}
              aria-pressed={active}
              title={option.label}
              className={`px-2 h-6 font-mono text-[10px] tracking-wider transition-colors ${
                active
                  ? 'bg-indigo-500/20 text-[rgb(var(--c-primary))]'
                  : 'text-[rgb(var(--c-text-secondary))] hover:text-[rgb(var(--c-text-primary))] hover:bg-[rgb(var(--c-text-primary))]/[0.05]'
              }`}
            >
              {option.short}
            </button>
          )
        })}
      </div>
    )
  }

  return (
    <div className={`inline-flex items-center gap-2 ${className}`}>
      {INTERFACE_LANGUAGES.map((option) => {
        const active = lang === option.code
        return (
          <button
            key={option.code}
            type="button"
            onClick={() => setLang(option.code)}
            aria-pressed={active}
            className={`min-w-[92px] px-4 py-2.5 rounded-sm border font-mono text-xs tracking-wider transition-all duration-200 ${
              active
                ? 'border-indigo-400/60 bg-indigo-500/15 text-[rgb(var(--c-text-primary))]'
                : 'border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-text-primary))]/[0.03] text-[rgb(var(--c-text-primary))]/50 hover:border-[rgb(var(--c-border))]/20 hover:text-[rgb(var(--c-text-primary))]/80'
            }`}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}