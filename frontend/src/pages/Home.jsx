import { capturePageSnapshot, stashEntrySnapshot } from '../utils/entrySnapshot'
import { useState, useRef, useEffect, useCallback } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { interviewAPI } from '../services/api'
import { useLanguage, SPEECH_LANGUAGES } from '../contexts/LanguageContext'
import { prefetchTtsAudio, readSelectedEngine, readSelectedVoice, resolveTtsTarget } from '../utils/tts'
import ResumeInsights from '../components/resume/ResumeInsights'
import { BRAND_REPO_URL } from '../constants/brand'
import {
  ArrowRight,
  ChevronDown,
  Upload,
  FileText,
  X,
  Mic,
  Cpu,
  ShieldCheck,
  Clock,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  SlidersHorizontal,
} from 'lucide-react'

const MODES = [
  {
    key: 'behavioral',
    label: 'Behavioral',
    desc: 'STAR · teamwork, conflict, ownership',
    weights: 'Content 50% · Vision 30% · Voice 20%',
  },
  {
    key: 'technical',
    label: 'Technical',
    desc: 'Design, depth & trade-offs',
    weights: 'Content 60% · Vision 20% · Voice 20%',
  },
]

const PERSONAS = [
  { key: 'friendly', label: 'Friendly Coach', desc: 'Warm, encouraging follow-ups' },
  { key: 'technical', label: 'Tech Lead', desc: 'Probes architecture & trade-offs' },
  { key: 'formal', label: 'Strict Panel', desc: 'High-bar executive scrutiny' },
]

const ROLE_PRESETS = [
  'Senior Backend Engineer',
  'Frontend Engineer',
  'AI / ML Engineer',
  'Full-Stack Engineer',
  'Electrical Engineer',
  'Product Manager',
]

export default function Home() {
  const navigate = useNavigate()
  const { speechLang, changeSpeechLang, t } = useLanguage()

  const [selectedType, setSelectedType] = useState('behavioral')
  const [persona, setPersona] = useState('friendly')
  const [jobRole, setJobRole] = useState('')
  const [jobDescription, setJobDescription] = useState('')
  const [showJd, setShowJd] = useState(false)
  const [activeLlm, setActiveLlm] = useState(null)
  const [loading, setLoading] = useState(false)

  const [resumeFile, setResumeFile] = useState(null)
  const [resumeDragging, setResumeDragging] = useState(false)
  const [resumeStatus, setResumeStatus] = useState('idle') // idle|uploading|done|error
  const [resumeMeta, setResumeMeta] = useState(null)
  const [resumeError, setResumeError] = useState(null)
  const resumeInputRef = useRef(null)

  const [recent, setRecent] = useState([])

  useEffect(() => {
    const api = import.meta.env.VITE_API_URL || 'http://localhost:8000'
    let cancelled = false

    fetch(`${api}/api/llm/active`)
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (!cancelled && info) setActiveLlm(info)
      })
      .catch(() => {})

    fetch(`${api}/api/interviews/?limit=6`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows) => {
        if (cancelled) return
        const list = Array.isArray(rows) ? rows : []
        list.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))
        setRecent(list.slice(0, 5))
      })
      .catch(() => {})

    const onLlmChanged = () => {
      fetch(`${api}/api/llm/active`)
        .then((r) => (r.ok ? r.json() : null))
        .then((info) => {
          if (info) setActiveLlm(info)
        })
        .catch(() => {})
    }
    window.addEventListener('llm-active-changed', onLlmChanged)

    return () => {
      cancelled = true
      window.removeEventListener('llm-active-changed', onLlmChanged)
    }
  }, [])

  const sessionSignature = `${selectedType}|${persona}|${(jobRole || '').trim()}|${(jobDescription || '').trim().slice(0, 120)}|${speechLang}`

  const sessionSignatureRef = useRef(sessionSignature)
  const createSessionRef = useRef(null)
  const jobRoleRef = useRef(jobRole)
  const jobDescriptionRef = useRef(jobDescription)
  const personaRef = useRef(persona)
  const selectedTypeRef = useRef(selectedType)
  const speechLangRef = useRef(speechLang)

  sessionSignatureRef.current = sessionSignature
  jobRoleRef.current = jobRole
  jobDescriptionRef.current = jobDescription
  personaRef.current = persona
  selectedTypeRef.current = selectedType
  speechLangRef.current = speechLang

  const [pendingSession, setPendingSession] = useState(null) // { id, signature }

  const createSession = async () => {
    const session = await interviewAPI.startSession({
      interview_type: selectedType,
      persona,
      job_role: jobRole || null,
      job_description: jobDescription.trim() || null,
      language: speechLang,
    })
    return { id: session.id, signature: sessionSignature }
  }
  createSessionRef.current = createSession

  const uploadResumeTo = async (file, sessionId) => {
    const formData = new FormData()
    formData.append('file', file, file.name)
    const response = await fetch(
      `${import.meta.env.VITE_API_URL || 'http://localhost:8000'}/api/interviews/${sessionId}/resume`,
      { method: 'POST', body: formData },
    )
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  }

  const attachResume = useCallback(
    async (file) => {
      setResumeStatus('uploading')
      setResumeError(null)
      setResumeMeta(null)

      try {
        const reusable =
          pendingSession && pendingSession.signature === sessionSignatureRef.current
            ? pendingSession
            : null

        const typedRole = (jobRoleRef.current || '').trim()
        const session = reusable || (await createSessionRef.current())
        setPendingSession(session)

        const data = await uploadResumeTo(file, session.id)
        setResumeMeta({
          filename: file.name,
          length: data.resume_length ?? null,
          targetRole: data.target_role || null,
        })

        // Auto-fill role extracted from the resume, keeping the pending session signature in sync.
        if (data.target_role && !typedRole) {
          setJobRole(data.target_role)
          setPendingSession({
            id: session.id,
            signature: `${selectedTypeRef.current}|${personaRef.current}|${data.target_role.trim()}|${(jobDescriptionRef.current || '').trim().slice(0, 120)}|${speechLangRef.current}`,
          })
        }
        setResumeStatus('done')
      } catch (error) {
        console.warn('[resume] upload failed:', error)
        setResumeError(
          error?.message === 'HTTP 404'
            ? 'Backend rejected the upload. Check that the server is running on port 8000.'
            : `Upload failed: ${error?.message || error}. You can still start the interview.`,
        )
        setResumeStatus('error')
      }
    },
    [pendingSession],
  )

  const acceptResume = (file) => {
    if (!file) return
    const name = (file.name || '').toLowerCase()
    const ok = ['.pdf', '.txt', '.docx', '.md', '.text'].some((ext) => name.endsWith(ext))
    if (!ok) {
      setResumeError(`Unsupported file type: ${file.name}. Use PDF, DOCX or TXT.`)
      setResumeStatus('error')
      return
    }
    setResumeFile(file)
    attachResume(file)
  }

  const clearResume = () => {
    setResumeFile(null)
    setResumeStatus('idle')
    setResumeMeta(null)
    setResumeError(null)
    if (resumeInputRef.current) resumeInputRef.current.value = ''
  }

  const handleStartInterview = async () => {
    if (loading) return
    // Pre-warm the opening self-introduction audio on click and store it in the shared
    // tts blobCache + inflightPrefetch map, so InterviewSession's Q0 finds it ready (or joins
    // the in-flight synthesis) instead of issuing a second duplicate synthesis.
    try {
      const warmLang = speechLang || 'en'
      const isZhWarm = warmLang.toLowerCase().startsWith('zh')
      const warmText = warmLang === 'zh-TW'
        ? '請做一個簡短的自我介紹。'
        : isZhWarm
          ? '请做一个简短的自我介绍。'
          : 'Please give a brief self-introduction.'
      const target = resolveTtsTarget(warmLang, readSelectedEngine(), readSelectedVoice(warmLang))
      if (target.engine === 'edge') {
        prefetchTtsAudio(warmText, { speechLang: warmLang, voice: target.voice }).catch(() => {})
      }
    } catch {
      /* best-effort warm-up */
    }
    setLoading(true)
    setResumeError(null)
    try {
      const reusable =
        resumeFile && pendingSession && pendingSession.signature === sessionSignature
          ? pendingSession
          : null

      const session = reusable || (await createSession())

      if (resumeFile && !reusable) {
        try {
          const data = await uploadResumeTo(resumeFile, session.id)
          setResumeMeta({ filename: resumeFile.name, length: data.resume_length ?? null })
        } catch (err) {
          console.warn('[interview] resume upload failed, continuing without it:', err)
          setResumeError('Resume could not be uploaded. Continuing without it.')
        }
      }

      const snap = await capturePageSnapshot()
      stashEntrySnapshot(session.id, snap)
      navigate(`/interview/${session.id}`)
    } catch (error) {
      console.warn('[interview] could not start:', error)
      setResumeError(
        error?.message === 'Failed to fetch' || error?.code === 'ERR_NETWORK'
          ? 'Could not reach the backend. Start it with: python -m uvicorn backend_app.main:app --port 8000'
          : `Could not start the interview: ${error?.message || error}`,
      )
      setLoading(false)
    }
  }

  const bestScore = recent.reduce(
    (max, r) => (Number(r.overall_score) > max ? Number(r.overall_score) : max),
    0,
  )

  return (
    <div className="mx-auto w-full max-w-[1400px] px-4 py-4 sm:px-5">
      {/* Page heading: one line, no hero fluff. */}
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[19px] font-semibold tracking-tight text-[rgb(var(--c-text-primary))]">
            {t('Start a mock interview')}
          </h1>
          <p className="mt-0.5 text-[12px] text-[rgb(var(--c-text-muted))]">
            {t('10 questions tailored to your resume and role · local face & voice telemetry · private by default')}
          </p>
        </div>
        <Link
          to="/settings"
          className="flex items-center gap-2 rounded-md border border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-bg-secondary))] px-2.5 py-1.5 text-[11.5px] text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-primary))]/40 hover:text-[rgb(var(--c-text-primary))]"
        >
          <Cpu size={13} className="text-[rgb(var(--c-primary))]" />
          <span className="max-w-[240px] truncate font-mono text-[11px]">
            {activeLlm?.model || t('Configure model')}
          </span>
          <span className={activeLlm?.key_configured || activeLlm?.requires_key === false ? 'text-[rgb(var(--c-success))]' : 'text-[rgb(var(--c-warning))]'}>
            ●
          </span>
        </Link>
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        {/* LEFT (8 cols): Resume + Role + JD */}
        <div className="flex min-w-0 flex-col gap-3 lg:col-span-7 xl:col-span-8">
          {/* Resume */}
          <section className="cyber-panel p-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
                <FileText size={14} className="text-[rgb(var(--c-primary))]" />
                {t('Resume')}
                <span className="font-normal text-[11px] text-[rgb(var(--c-text-muted))]">{t('(optional — improves question targeting)')}</span>
              </h2>
              {resumeFile && (
                <button
                  type="button"
                  onClick={clearResume}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[rgb(var(--c-text-muted))] hover:text-[rgb(var(--c-danger))]"
                >
                  <X size={12} /> {t('Remove')}
                </button>
              )}
            </div>

            <input
              ref={resumeInputRef}
              type="file"
              accept=".pdf,.txt,.docx,.md,.text"
              className="hidden"
              onChange={(e) => acceptResume(e.target.files?.[0])}
            />

            {!resumeFile ? (
              <div
                role="button"
                tabIndex={0}
                onClick={() => resumeInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    resumeInputRef.current?.click()
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault()
                  setResumeDragging(true)
                }}
                onDragLeave={() => setResumeDragging(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setResumeDragging(false)
                  acceptResume(e.dataTransfer.files?.[0])
                }}
                className={`flex cursor-pointer items-center gap-3 rounded-lg border border-dashed px-3.5 py-3 transition-colors ${
                  resumeDragging
                    ? 'border-[rgb(var(--c-primary))] bg-[rgb(var(--c-primary))]/10'
                    : 'border-[rgb(var(--c-border))]/20 bg-[rgb(var(--c-bg-primary))]/60 hover:border-[rgb(var(--c-primary))]/50'
                }`}
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-[rgb(var(--c-primary))]/12 text-[rgb(var(--c-primary))]">
                  <Upload size={17} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[12.5px] font-medium text-[rgb(var(--c-text-primary))]">
                    {t('Drop resume here, or')} <span className="text-[rgb(var(--c-primary))]">{t('browse files')}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-[rgb(var(--c-text-muted))]">
                    {t('PDF · DOCX · TXT · MD — uploaded to local backend only; target role auto-detected')}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-bg-primary))]/60 px-3 py-2.5">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-[rgb(var(--c-primary))]/12 text-[rgb(var(--c-primary))]">
                  <FileText size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-[rgb(var(--c-text-primary))]">{resumeFile.name}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px]">
                    {resumeStatus === 'uploading' && (
                      <span className="flex items-center gap-1 text-[rgb(var(--c-primary))]">
                        <Loader2 size={11} className="animate-spin" /> {t('Parsing & uploading…')}
                      </span>
                    )}
                    {resumeStatus === 'done' && (
                      <>
                        <span className="flex items-center gap-1 text-[rgb(var(--c-success))]">
                          <CheckCircle2 size={11} /> {t('Ready')}
                        </span>
                        {resumeMeta?.length ? <span className="text-[rgb(var(--c-text-muted))]">{resumeMeta.length.toLocaleString()} chars</span> : null}
                        {resumeMeta?.targetRole && (
                          <span className="text-[rgb(var(--c-text-muted))]">{t('Detected:')} <strong className="font-medium text-[rgb(var(--c-text-primary))]">{resumeMeta.targetRole}</strong></span>
                        )}
                      </>
                    )}
                    {resumeStatus === 'error' && resumeError && (
                      <span className="text-[rgb(var(--c-danger))]">{resumeError}</span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => resumeInputRef.current?.click()}
                  className="rounded-md border border-[rgb(var(--c-border))]/15 px-2.5 py-1 text-[11px] text-[rgb(var(--c-text-secondary))] hover:text-[rgb(var(--c-text-primary))]"
                >
                  {t('Replace')}
                </button>
              </div>
            )}

            {resumeError && resumeStatus !== 'error' && (
              <p className="mt-2 text-[11.5px] text-[rgb(var(--c-danger))]">{resumeError}</p>
            )}

            <ResumeInsights
              enabled={resumeStatus === 'done' && Boolean(pendingSession?.id)}
              sessionId={pendingSession?.id ?? null}
              jobRole={jobRole}
              resumeText={null}
            />
          </section>

          {/* Role + JD */}
          <section className="cyber-panel p-3.5">
            <div className="mb-2.5 flex items-center justify-between">
              <label htmlFor="job-role-input" className="text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
                {t('Target role')}
              </label>
              <button
                type="button"
                onClick={() => setShowJd((v) => !v)}
                className="flex items-center gap-1 text-[11.5px] text-[rgb(var(--c-text-secondary))] hover:text-[rgb(var(--c-primary))]"
              >
                <SlidersHorizontal size={11} />
                {showJd ? t('Hide job description') : t('+ Paste job description (optional)')}
                <ChevronDown size={12} className={`transition-transform ${showJd ? 'rotate-180' : ''}`} />
              </button>
            </div>

            <input
              id="job-role-input"
              value={jobRole}
              onChange={(e) => setJobRole(e.target.value)}
              placeholder={t('e.g. Senior Backend Engineer')}
              className="h-9 w-full rounded-md border border-[rgb(var(--c-border))]/18 bg-[rgb(var(--c-bg-primary))] px-3 text-[13px] text-[rgb(var(--c-text-primary))] outline-none placeholder:text-[rgb(var(--c-text-muted))]/70 focus:border-[rgb(var(--c-primary))]/70"
            />

            <div className="mt-2 flex flex-wrap gap-1.5">
              {ROLE_PRESETS.map((preset) => {
                const selected = jobRole === preset
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setJobRole(selected ? '' : preset)}
                    className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${
                      selected
                        ? 'border-[rgb(var(--c-primary))]/60 bg-[rgb(var(--c-primary))]/15 text-[rgb(var(--c-primary))]'
                        : 'border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/50 text-[rgb(var(--c-text-secondary))] hover:border-[rgb(var(--c-border))]/30 hover:text-[rgb(var(--c-text-primary))]'
                    }`}
                  >
                    {preset}
                  </button>
                )
              })}
            </div>

            {showJd && (
              <textarea
                value={jobDescription}
                onChange={(e) => setJobDescription(e.target.value)}
                rows={4}
                placeholder={t('Paste the job description here. Questions and evaluation criteria will be aligned to it.')}
                className="mt-2.5 w-full rounded-md border border-[rgb(var(--c-border))]/18 bg-[rgb(var(--c-bg-primary))] p-2.5 text-[12px] leading-relaxed text-[rgb(var(--c-text-primary))] outline-none placeholder:text-[rgb(var(--c-text-muted))]/70 focus:border-[rgb(var(--c-primary))]/70"
              />
            )}
          </section>

          {/* Recent sessions — compact table */}
          <section className="cyber-panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[rgb(var(--c-border))]/10 px-3.5 py-2">
              <h2 className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[rgb(var(--c-text-primary))]">
                <Clock size={13} className="text-[rgb(var(--c-text-muted))]" />
                {t('Recent sessions')}
              </h2>
              <div className="flex items-center gap-3 text-[11.5px]">
                {bestScore > 0 && <span className="text-[rgb(var(--c-text-muted))]">{t('Best')} <strong className="text-[rgb(var(--c-primary))]">{Math.round(bestScore)}</strong></span>}
                <Link to="/history" className="text-[rgb(var(--c-primary))] hover:underline">{t('View all')}</Link>
              </div>
            </div>
            {recent.length === 0 ? (
              <div className="px-3.5 py-4 text-[12px] text-[rgb(var(--c-text-muted))]">
                {t('No sessions yet. Your completed interviews and scores will appear here.')}
              </div>
            ) : (
              <ul className="divide-y divide-[rgb(var(--c-border))]/[0.07]">
                {recent.map((item) => {
                  const completed = item.status === 'completed'
                  const to = completed ? `/results?session=${item.id}` : `/interview/${item.id}`
                  return (
                    <li key={item.id}>
                      <Link
                        to={to}
                        className="flex items-center justify-between gap-3 px-3.5 py-2 transition-colors hover:bg-[rgb(var(--c-text-primary))]/[0.03]"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              completed ? 'bg-[rgb(var(--c-success))]' : 'bg-[rgb(var(--c-warning))]'
                            }`}
                          />
                          <span className="truncate text-[12.5px] font-medium text-[rgb(var(--c-text-primary))]">
                            {item.target_role || item.job_role || t('General interview')}
                          </span>
                          <span className="shrink-0 rounded border border-[rgb(var(--c-border))]/12 px-1.5 py-0.5 font-mono text-[10px] text-[rgb(var(--c-text-muted))]">
                            {item.interview_type === 'technical' ? 'Tech' : 'Behav'}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-3 text-[11px] text-[rgb(var(--c-text-muted))]">
                          <span className="hidden sm:inline">
                            {item.created_at ? new Date(item.created_at).toLocaleDateString() : ''}
                          </span>
                          <span className="w-12 text-right font-mono text-[12px] font-semibold text-[rgb(var(--c-text-primary))]">
                            {item.overall_score > 0 ? Math.round(item.overall_score) : completed ? '0' : '—'}
                          </span>
                          <ArrowRight size={12} className="opacity-40" />
                        </div>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
          {/* Compact scoring breakdown — useful reference, no marketing copy */}
          <section className="cyber-panel p-3.5">
            <div className="mb-2.5 flex items-center justify-between">
              <h2 className="text-[12.5px] font-semibold text-[rgb(var(--c-text-primary))]">{t('How you are scored')}</h2>
              <span className="text-[11px] text-[rgb(var(--c-text-muted))]">
                {selectedType === 'technical' ? t('Technical rubric') : t('Behavioral rubric')}
              </span>
            </div>
            <div className="space-y-2">
              {(selectedType === 'technical'
                ? [
                    { label: t('Answer content'), pct: 60, tip: t('Technical accuracy, trade-offs and concrete solutions') },
                    { label: t('Eye contact & posture'), pct: 20, tip: t('Steady gaze into the camera, minimal head drift') },
                    { label: t('Voice delivery'), pct: 20, tip: t('Clear pace, low filler words, complete answers') },
                  ]
                : [
                    { label: t('Answer content'), pct: 50, tip: t('Clear STAR structure with concrete results') },
                    { label: t('Eye contact & posture'), pct: 30, tip: t('Steady gaze into the camera, calm posture') },
                    { label: t('Voice delivery'), pct: 20, tip: t('Clear pace and minimal filler words') },
                  ]).map((row) => (
                <div key={row.label} className="grid grid-cols-[140px_1fr_36px] items-center gap-2.5 text-[11.5px]">
                  <span className="truncate font-medium text-[rgb(var(--c-text-primary))]">{row.label}</span>
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[rgb(var(--c-text-primary))]/[0.08]">
                      <div className="h-full rounded-full bg-[rgb(var(--c-primary))]" style={{ width: `${row.pct}%` }} />
                    </div>
                  </div>
                  <span className="text-right font-mono text-[11px] font-semibold text-[rgb(var(--c-primary))]">{row.pct}%</span>
                  <span className="col-span-3 -mt-1 text-[10.5px] text-[rgb(var(--c-text-muted))] sm:col-span-3">{row.tip}</span>
                </div>
              ))}
            </div>
          </section>
        </div>

        {/* RIGHT (5 / 4 cols): Mode, Persona, Speech, Start */}
        <div className="flex min-w-0 flex-col gap-3 lg:col-span-5 xl:col-span-4">
          <section className="cyber-panel p-3.5">
            <h2 className="mb-2.5 text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Interview format')}</h2>
            <div className="grid grid-cols-2 gap-2">
              {MODES.map((mode) => {
                const active = selectedType === mode.key
                return (
                  <button
                    key={mode.key}
                    type="button"
                    onClick={() => setSelectedType(mode.key)}
                    className={`rounded-lg border p-2.5 text-left transition-colors ${
                      active
                        ? 'border-[rgb(var(--c-primary))] bg-[rgb(var(--c-primary))]/12'
                        : 'border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-bg-primary))]/50 hover:border-[rgb(var(--c-border))]/30'
                    }`}
                  >
                    <div className={`text-[12.5px] font-semibold ${active ? 'text-[rgb(var(--c-primary))]' : 'text-[rgb(var(--c-text-primary))]'}`}>
                      {t(mode.label)}
                    </div>
                    <div className="mt-1 text-[10.5px] leading-snug text-[rgb(var(--c-text-muted))]">{t(mode.desc)}</div>
                  </button>
                )
              })}
            </div>
            <p className="mt-2 font-mono text-[10.5px] text-[rgb(var(--c-text-muted))]">
              {MODES.find((m) => m.key === selectedType)?.weights}
            </p>
          </section>

          <section className="cyber-panel p-3.5">
            <h2 className="mb-2 text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">{t('Interviewer style')}</h2>
            <div className="flex flex-col gap-1.5">
              {PERSONAS.map((p) => {
                const active = persona === p.key
                return (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => setPersona(p.key)}
                    className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left transition-colors ${
                      active
                        ? 'border-[rgb(var(--c-primary))]/70 bg-[rgb(var(--c-primary))]/12'
                        : 'border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/40 hover:border-[rgb(var(--c-border))]/30'
                    }`}
                  >
                    <span className={`text-[12px] font-medium ${active ? 'text-[rgb(var(--c-text-primary))]' : 'text-[rgb(var(--c-text-secondary))]'}`}>
                      {t(p.label)}
                    </span>
                    <span className="truncate text-[11px] text-[rgb(var(--c-text-muted))]">{t(p.desc)}</span>
                  </button>
                )
              })}
            </div>
          </section>

          <section className="cyber-panel p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
                <Mic size={13} className="text-[rgb(var(--c-primary))]" />
                {t('Interview speech')}
              </h2>
              <Link to="/settings" className="text-[11px] text-[rgb(var(--c-primary))] hover:underline">
                {t('Voice settings')}
              </Link>
            </div>
            <div className="grid grid-cols-2 gap-1.5 rounded-md border border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-bg-primary))] p-1">
              {SPEECH_LANGUAGES.map((option) => {
                const active = speechLang === option.code
                return (
                  <button
                    key={option.code}
                    type="button"
                    onClick={() => changeSpeechLang(option.code)}
                    aria-pressed={active}
                    className={`rounded py-1.5 text-[12px] font-medium transition-colors ${
                      active
                        ? 'bg-[rgb(var(--c-bg-elevated))] text-[rgb(var(--c-primary))] shadow-sm'
                        : 'text-[rgb(var(--c-text-muted))] hover:text-[rgb(var(--c-text-primary))]'
                    }`}
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
          </section>

          {/* Start card */}
          <section className="cyber-panel p-3.5">
            <div className="mb-2.5 space-y-1 text-[11.5px] text-[rgb(var(--c-text-secondary))]">
              <div className="flex justify-between gap-2">
                <span className="text-[rgb(var(--c-text-muted))]">{t('Role')}</span>
                <span className="truncate font-medium text-[rgb(var(--c-text-primary))]">{jobRole || t('Auto from resume / general')}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[rgb(var(--c-text-muted))]">{t('Resume')}</span>
                <span className="font-medium text-[rgb(var(--c-text-primary))]">
                  {resumeStatus === 'done' ? t('Attached') : resumeStatus === 'uploading' ? t('Uploading…') : t('None (built-in bank)')}
                </span>
              </div>
            </div>

            {resumeStatus === 'error' && resumeError && (
              <p className="mb-2.5 flex items-start gap-1.5 rounded-md bg-[rgb(var(--c-danger))]/10 px-2.5 py-1.5 text-[11px] text-[rgb(var(--c-danger))]">
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                <span>{resumeError}</span>
              </p>
            )}

            <button
              type="button"
              onClick={handleStartInterview}
              disabled={loading || resumeStatus === 'uploading'}
              className="btn-cyber h-11 w-full text-[14px] font-semibold disabled:opacity-60"
            >
              {loading ? (
                <>
                  <Loader2 size={16} className="animate-spin" />
                  {t('Creating session…')}
                </>
              ) : (
                <>
                  {t('Begin interview')}
                  <ArrowRight size={16} />
                </>
              )}
            </button>

            <p className="mt-2.5 flex items-start gap-1.5 text-[11px] leading-relaxed text-[rgb(var(--c-text-muted))]">
              <ShieldCheck size={12} className="mt-0.5 shrink-0 text-[rgb(var(--c-success))]" />
              {t('Camera & microphone processed locally. Make sure no other app is using your webcam.')}
            </p>
          </section>

          <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-[rgb(var(--c-text-muted))]">
            <Link to="/drill" className="hover:text-[rgb(var(--c-primary))]">{t('Practice one question →')}</Link>
            <a href={BRAND_REPO_URL} target="_blank" rel="noreferrer" className="hover:text-[rgb(var(--c-primary))]">
              MIT Open Source · GitHub
            </a>
          </div>
        </div>
      </div>
    </div>
  )
}
