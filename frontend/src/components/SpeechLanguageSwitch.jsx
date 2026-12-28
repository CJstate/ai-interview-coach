import { useLanguage, SPEECH_LANGUAGES } from '../contexts/LanguageContext'

/**
 * Speech-language switch: English / 中文.
 *
 * WHY THIS IS SEPARATE FROM `LanguageSwitch`
 * ------------------------------------------
 * The interface language and the spoken language are two different decisions. A user can
 * read a Chinese interface while the interviewer speaks English, or the reverse. This
 * control therefore binds to `speechLang` / `changeSpeechLang`, NOT to `lang` / `setLang`,
 * and it persists under its own `speech_language` key.
 *
 * What `speechLang` drives:
 *   - the TTS voice and the `language` field sent to /api/tts
 *   - the `language` field sent to /generate-remaining-questions, so the questions are
 *     generated in the language that will actually be spoken
 *
 * What `speechLocale` (derived from `speechLang`) drives:
 *   - the Web Speech APIs (speechSynthesis / SpeechRecognition) for the browser fallback
 *
 * Visual separation is deliberate: the two switches sit side by side but use different
 * accents (indigo for the interface, cyan for speech) and the labels say which is which, so
 * they cannot be mistaken for one control.
 *
 * `compact` renders the small menu-bar variant; the default renders the full-width option
 * row used on the Setup page.
 */
export default function SpeechLanguageSwitch({ compact = false, className = '' }) {
  const { speechLang, changeSpeechLang } = useLanguage()

  const label = 'Speech language'

  if (compact) {
    return (
      <div
        role="group"
        aria-label={label}
        title="Language the interviewer speaks (independent of the interface language)"
        className={`flex items-center rounded-md border border-cyan-500/25 overflow-hidden ${className}`}
      >
        {SPEECH_LANGUAGES.map((option) => {
          const active = speechLang === option.code
          return (
            <button
              key={option.code}
              type="button"
              onClick={() => changeSpeechLang(option.code)}
              aria-pressed={active}
              title={`${label}: ${option.label}`}
              className={`px-2 h-6 font-mono text-[10px] tracking-wider transition-colors ${
                active
                  ? 'bg-cyan-500/20 text-[rgb(var(--c-cyan))]'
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
    <div className={`inline-flex flex-col gap-2 ${className}`}>
      <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-cyan))]/70">
        {label}
      </span>
      <div className="inline-flex items-center gap-2">
        {SPEECH_LANGUAGES.map((option) => {
          const active = speechLang === option.code
          return (
            <button
              key={option.code}
              type="button"
              onClick={() => changeSpeechLang(option.code)}
              aria-pressed={active}
              className={`min-w-[92px] px-4 py-2.5 rounded-sm border font-mono text-xs tracking-wider transition-all duration-200 ${
                active
                  ? 'border-cyan-400/60 bg-cyan-500/15 text-[rgb(var(--c-text-primary))]'
                  : 'border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-text-primary))]/[0.03] text-[rgb(var(--c-text-primary))]/50 hover:border-[rgb(var(--c-border))]/20 hover:text-[rgb(var(--c-text-primary))]/80'
              }`}
            >
              {option.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}