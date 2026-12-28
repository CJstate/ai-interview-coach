import { useId } from 'react'
import { useLanguage } from '../../contexts/LanguageContext'

const QBOT_STYLES = `
.ql-bob { animation: ql-bob 2.4s ease-in-out infinite; }
.ql-antenna { animation: ql-antenna 2.4s ease-in-out infinite; transform-origin: 60px 38px; }
.ql-bulb { animation: ql-glow 1.4s ease-in-out infinite; }
.ql-eyes { animation: ql-blink 3.6s ease-in-out infinite; transform-origin: center; transform-box: fill-box; }
.ql-ears { animation: ql-ears 2.4s ease-in-out infinite; transform-origin: center; transform-box: fill-box; }
.ql-shadow { animation: ql-shadow 2.4s ease-in-out infinite; transform-origin: center; transform-box: fill-box; }
.ql-halo { animation: ql-halo 2.4s ease-out infinite; transform-origin: center; transform-box: fill-box; }
.ql-bubble-1 { animation: ql-bubble 2.1s ease-in-out infinite; }
.ql-bubble-2 { animation: ql-bubble 2.1s ease-in-out 0.35s infinite; }
.ql-bubble-3 { animation: ql-bubble 2.1s ease-in-out 0.7s infinite; }
.ql-dot-1 { animation: ql-dot 1.2s ease-in-out infinite; }
.ql-dot-2 { animation: ql-dot 1.2s ease-in-out 0.15s infinite; }
.ql-dot-3 { animation: ql-dot 1.2s ease-in-out 0.3s infinite; }

@keyframes ql-bob {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-5px); }
}
@keyframes ql-antenna {
  0%, 100% { transform: rotate(0deg); }
  25% { transform: rotate(-7deg); }
  75% { transform: rotate(7deg); }
}
@keyframes ql-glow {
  0%, 100% { opacity: 0.75; }
  50% { opacity: 1; }
}
@keyframes ql-blink {
  0%, 42%, 48%, 100% { transform: scaleY(1); }
  45% { transform: scaleY(0.12); }
}
@keyframes ql-ears {
  0%, 100% { transform: scaleY(1); }
  50% { transform: scaleY(1.08); }
}
@keyframes ql-shadow {
  0%, 100% { transform: scaleX(1); opacity: 0.22; }
  50% { transform: scaleX(0.82); opacity: 0.14; }
}
@keyframes ql-halo {
  0% { transform: scale(0.85); opacity: 0.5; }
  100% { transform: scale(1.22); opacity: 0; }
}
@keyframes ql-bubble {
  0% { opacity: 0; transform: translateY(4px); }
  30% { opacity: 1; transform: translateY(0); }
  80% { opacity: 0.85; transform: translateY(-3px); }
  100% { opacity: 0; transform: translateY(-7px); }
}
@keyframes ql-dot {
  0%, 60%, 100% { transform: translateY(0); opacity: 0.45; }
  30% { transform: translateY(-4px); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .ql-bob, .ql-antenna, .ql-bulb, .ql-eyes, .ql-ears, .ql-shadow, .ql-halo,
  .ql-bubble-1, .ql-bubble-2, .ql-bubble-3, .ql-dot-1, .ql-dot-2, .ql-dot-3 { animation: none !important; }
}
`

export default function QuestionLoading({ className = '', label, hint, compact = false }) {
  const { t } = useLanguage()
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const bodyGrad = `ql-body-grad-${uid}`
  const visorGrad = `ql-visor-grad-${uid}`
  const glowGrad = `ql-glow-grad-${uid}`
  const title = label || t('Preparing your question')
  const subtitle = hint || t('Writing it against your resume and target role. It will be read aloud automatically.')

  return (
    <div
      className={`ql-root flex flex-col items-center justify-center text-center ${compact ? 'gap-3 py-6' : 'min-h-[280px] gap-4 py-8'} ${className}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={title}
    >
      <style>{QBOT_STYLES}</style>

      <div className={`relative flex items-center justify-center ${compact ? 'h-[104px]' : 'h-[132px]'}`}>
        <svg
          viewBox="0 0 160 128"
          className={compact ? 'h-[104px] w-[130px]' : 'h-[132px] w-[165px]'}
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={bodyGrad} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="100%" stopColor="#e9efff" />
            </linearGradient>
            <linearGradient id={visorGrad} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#1f2b46" />
              <stop offset="100%" stopColor="#2f3d63" />
            </linearGradient>
            <radialGradient id={glowGrad} cx="0.5" cy="0.5" r="0.5">
              <stop offset="0%" stopColor="rgb(var(--c-primary))" stopOpacity="0.28" />
              <stop offset="100%" stopColor="rgb(var(--c-primary))" stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* Ambient halo */}
          <circle cx="60" cy="68" r="52" fill={`url(#${glowGrad})`} className="ql-bulb" />
          <circle cx="60" cy="66" r="46" fill="none" stroke="rgb(var(--c-primary))" strokeOpacity="0.22" strokeWidth="1.2" strokeDasharray="4 5" className="ql-halo" />

          {/* Thinking bubbles rising on the right */}
          <g fill="rgb(var(--c-primary))">
            <circle cx="100" cy="32" r="2.5" className="ql-bubble-1" />
            <circle cx="109" cy="23" r="3.6" className="ql-bubble-2" />
            <circle cx="120" cy="13" r="4.8" className="ql-bubble-3" fillOpacity="0.85" />
          </g>

          {/* Ground shadow */}
          <ellipse cx="60" cy="116" rx="32" ry="5.5" fill="rgb(var(--c-text-primary))" className="ql-shadow" />

          <g className="ql-bob">
            {/* Antenna */}
            <g className="ql-antenna">
              <line x1="60" y1="38" x2="60" y2="22" stroke="#7c8cff" strokeWidth="3.5" strokeLinecap="round" />
              <circle cx="60" cy="19" r="5.5" fill="rgb(var(--c-primary))" className="ql-bulb" />
              <circle cx="58.3" cy="17.3" r="1.7" fill="#ffffff" fillOpacity="0.9" />
            </g>

            {/* Side ears */}
            <g className="ql-ears">
              <rect x="17" y="58" width="8" height="20" rx="4" fill="#c7d4ff" stroke="#8ea4ff" strokeWidth="1.4" />
              <rect x="95" y="58" width="8" height="20" rx="4" fill="#c7d4ff" stroke="#8ea4ff" strokeWidth="1.4" />
            </g>

            {/* Little feet */}
            <rect x="36" y="106" width="14" height="9" rx="4.5" fill="#c7d4ff" stroke="#8ea4ff" strokeWidth="1.3" />
            <rect x="70" y="106" width="14" height="9" rx="4.5" fill="#c7d4ff" stroke="#8ea4ff" strokeWidth="1.3" />

            {/* Body */}
            <rect x="23" y="38" width="74" height="72" rx="23" fill={`url(#${bodyGrad})`} stroke="#b4c5ff" strokeWidth="1.8" />
            {/* Little highlight arc on shell */}
            <path d="M32 46 Q38 41 50 41" fill="none" stroke="#ffffff" strokeWidth="2.5" strokeLinecap="round" />

            {/* Face visor */}
            <rect x="31" y="49" width="58" height="36" rx="15" fill={`url(#${visorGrad})`} />

            {/* Eyes + cheeks */}
            <g className="ql-eyes">
              <circle cx="49" cy="64" r="4.6" fill="#7dd3fc" />
              <circle cx="71" cy="64" r="4.6" fill="#7dd3fc" />
              <circle cx="50.4" cy="62.5" r="1.5" fill="#ffffff" />
              <circle cx="72.4" cy="62.5" r="1.5" fill="#ffffff" />
            </g>
            <ellipse cx="40" cy="72.5" rx="3.8" ry="2" fill="#fb7185" fillOpacity="0.55" />
            <ellipse cx="80" cy="72.5" rx="3.8" ry="2" fill="#fb7185" fillOpacity="0.55" />

            {/* Smile */}
            <path d="M54 73.5 Q60 78.5 66 73.5" fill="none" stroke="#7dd3fc" strokeWidth="2.2" strokeLinecap="round" />

            {/* Belly badge */}
            <rect x="46" y="93" width="28" height="8" rx="4" fill="#dbe6ff" />
            <circle cx="53" cy="97" r="2" fill="rgb(var(--c-primary))" className="ql-bulb" />
            <circle cx="60" cy="97" r="2" fill="rgb(var(--c-primary))" fillOpacity="0.55" className="ql-dot-2" />
            <circle cx="67" cy="97" r="2" fill="rgb(var(--c-primary))" fillOpacity="0.3" className="ql-dot-3" />
          </g>
        </svg>
      </div>

      <div>
        <p className={`font-medium tracking-wide text-[rgb(var(--c-text-primary))] ${compact ? 'text-[13.5px]' : 'text-[14.5px]'}`}>
          {title}
          <span className="inline-flex w-5 text-left" aria-hidden="true">
            <span className="ql-dot-1">.</span>
            <span className="ql-dot-2">.</span>
            <span className="ql-dot-3">.</span>
          </span>
        </p>
        {subtitle && !compact && (
          <p className="mx-auto mt-1.5 max-w-sm text-[12px] leading-relaxed text-[rgb(var(--c-text-muted))]">
            {subtitle}
          </p>
        )}
      </div>
    </div>
  )
}
