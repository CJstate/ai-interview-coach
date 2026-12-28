import { Link } from 'react-router-dom'
import {
  Check, Sparkles, Shield, Cpu, Infinity as InfinityIcon, Wallet, ArrowRight, Star, Github, Settings, Activity
} from 'lucide-react'
import {
  BRAND_COPYRIGHT,
  BRAND_NAME,
  BRAND_TAGLINE,
  BRAND_REPO_URL,
  BRAND_ISSUES_URL,
} from '../constants/brand'
import { useLanguage } from '../contexts/LanguageContext'

/**
 * Open-source architecture & manifesto page (/open-source).
 */
const included = [
  'Unlimited local interview sessions & full transcript archives',
  'Real-time 468-point MediaPipe Face Landmarker & 4-dimension vision scoring',
  'Local faster-whisper speech transcription, WPM pacing & filler-word telemetry',
  'Natural interviewer voice via Microsoft Edge Neural TTS (English, Mandarin, Cantonese)',
  'Resume-driven & Job-Description-targeted question generation',
  'STAR-rubric LLM scoring + 95+ AI Ideal Answer Rewrite per question',
  '22+ built-in LLM providers (Magpie, NVIDIA NIM, OpenAI, Claude, Gemini, DeepSeek, Qwen, Ollama…) + unlimited custom endpoints',
  'Zero telemetry, MIT open source, bring your own cloud or local LLM',
]

const principles = [
  {
    icon: InfinityIcon,
    title: 'Free & Open Forever',
    body: 'No paywalls, no credit packs, no artificial limits. Fork it, customize the scoring rubrics, and deploy it anywhere.',
  },
  {
    icon: Shield,
    title: 'Privacy-First Local Pipeline',
    body: 'Video clips and facial landmarks are processed on your machine. Question text goes to Microsoft Edge TTS to be spoken aloud; answer prompts go only to the LLM provider you choose.',
  },
  {
    icon: Wallet,
    title: 'Bring Any Model or Gateway',
    body: 'Connect local gateways like Magpie, Ollama, or LM Studio with zero API fees, or route to frontier cloud providers via OpenAI-compatible endpoints.',
  },
]

const stack = [
  'React 18 + Vite + Tailwind',
  'Three.js + GSAP + Recharts',
  'FastAPI + SQLAlchemy + SQLite',
  'MediaPipe Face Landmarker (468 pts)',
  'faster-whisper (CTranslate2)',
  'Microsoft Edge Neural TTS',
  'OpenAI-Compatible LLM Router',
]

export default function OpenSource() {
  const { t } = useLanguage()

  return (
    <div className="min-h-screen bg-[rgb(var(--c-bg-primary))] font-sans text-[rgb(var(--c-text-primary))] overflow-x-hidden">
      {/* Header */}
      <section className="relative overflow-hidden border-b border-[rgb(var(--hud-cyan))]/15 px-6 pb-6 pt-6 sm:pt-8">
        

        <div className="relative z-10 mx-auto max-w-6xl text-center">
          <div className="cyber-chip mb-6">
            <Star size={12} className="text-[rgb(var(--c-warning))]" />
            MIT Licensed · Local-First Architecture
          </div>

          <h1 className="display text-[clamp(1.75rem,3.5vw,2.75rem)] font-bold tracking-tight text-[rgb(var(--c-text-primary))]">
            Everything Included.
            <br />
            <span className="display-grad">Zero Lock-In.</span>
          </h1>

          <p className="mx-auto mt-5 max-w-2xl text-base leading-relaxed text-[rgb(var(--c-text-secondary))]">
            {BRAND_TAGLINE} Built as a complete, extensible AI interview operating system — clone it,
            inspect every metric, and connect your own models.
          </p>

          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <Link to="/settings" className="btn-cyber px-4 py-2 text-xs">
              <Settings size={15} />
              {t('Configure AI Provider')}
              <ArrowRight size={14} />
            </Link>
            <Link to="/dashboard" className="btn btn-ghost px-4 py-2 text-xs">
              <Activity size={15} className="text-[rgb(var(--c-primary))]" />
              {t('Command Center')}
            </Link>
            <a
              href={BRAND_REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="btn btn-ghost px-4 py-2 text-xs"
            >
              <Github size={15} />
              GitHub
            </a>
          </div>
        </div>
      </section>

      {/* Capabilities + Principles */}
      <section className="px-4 py-4 sm:px-5">
        <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="cyber-panel p-4 lg:col-span-7">
            
            <div className="mb-6 flex items-center gap-3">
              <span className="grid h-10 w-10 place-items-center rounded-xl border border-[rgb(var(--hud-cyan))]/25 bg-[rgb(var(--hud-cyan))]/10 text-[rgb(var(--c-primary))]">
                <Cpu size={20} />
              </span>
              <div>
                <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-[rgb(var(--c-text-muted))]">
                  Full-Stack Capabilities
                </p>
                <h2 className="display text-xl text-[rgb(var(--c-text-primary))]">
                  Production Telemetry Suite
                </h2>
              </div>
            </div>

            <ul className="space-y-3.5">
              {included.map((item) => (
                <li key={item} className="flex items-start gap-3 text-[rgb(var(--c-text-secondary))]">
                  <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[rgb(var(--c-success))]/30 bg-[rgb(var(--c-success))]/12 text-[rgb(var(--c-success))]">
                    <Check size={12} strokeWidth={3} />
                  </span>
                  <span className="text-sm leading-relaxed">{item}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="space-y-5 lg:col-span-5">
            {principles.map(({ icon: Icon, title, body }) => (
              <div key={title} className="cyber-panel p-4">
                <div className="mb-2.5 flex items-center gap-3">
                  <span className="grid h-9 w-9 place-items-center rounded-xl border border-[rgb(var(--c-accent))]/30 bg-[rgb(var(--c-accent))]/12 text-[rgb(var(--c-accent))]">
                    <Icon size={17} />
                  </span>
                  <h3 className="display text-base text-[rgb(var(--c-text-primary))]">{title}</h3>
                </div>
                <p className="text-sm leading-relaxed text-[rgb(var(--c-text-secondary))]">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Tech Stack */}
      <section className="border-t border-[rgb(var(--c-border))]/12 px-4 py-6 sm:px-5">
        <div className="mx-auto max-w-6xl text-center">
          <div className="mb-5 flex items-center justify-center gap-2">
            <Sparkles size={15} className="text-[rgb(var(--c-primary))]" />
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.2em] text-[rgb(var(--c-text-muted))]">
              Core Architecture Stack
            </span>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            {stack.map((tech) => (
              <span key={tech} className="cyber-chip">
                {tech}
              </span>
            ))}
          </div>
          <p className="mt-8 font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-text-muted))]">
            {BRAND_NAME} · {BRAND_COPYRIGHT} ·{' '}
            <a href={BRAND_ISSUES_URL} target="_blank" rel="noreferrer" className="underline hover:text-[rgb(var(--c-primary))]">
              Issues & Contributions
            </a>
          </p>
        </div>
      </section>
    </div>
  )
}
