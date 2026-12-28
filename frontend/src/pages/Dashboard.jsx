import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Clock,
  Cpu,
  Dumbbell,
  Eye,
  Flame,
  Lightbulb,
  Play,
  RefreshCw,
  Target,
  TrendingUp,
} from 'lucide-react'
import DimensionRadar from '../components/charts/DimensionRadar'
import { useLanguage } from '../contexts/LanguageContext'
import { API_BASE_URL, INTERVIEW_HISTORY_EVENT } from '../services/api'
import { useVisualPalette } from '../utils/visualPalette'

const EMPTY_ANALYTICS = {
  total_sessions: 0,
  completed_sessions: 0,
  scored_sessions: 0,
  average_score: 0,
  best_score: 0,
  latest_score: 0,
  improvement: 0,
  readiness_index: 0,
  total_duration_minutes: 0,
  avg_eye_contact: 0,
  avg_wpm: 0,
  total_fillers: 0,
  trajectory: [],
  radar_average: {},
  top_improvements: [],
  top_strengths: [],
}

function TrajectoryTooltip({ active, payload }) {
  if (!active || !payload?.length) return null
  const row = payload[0]?.payload
  if (!row) return null
  return (
    <div className="cyber-panel px-3.5 py-2.5 text-xs shadow-2xl">
      <div className="font-mono text-[10px] uppercase tracking-widest text-[rgb(var(--c-primary))]">
        {row.label} · {row.role}
      </div>
      <div className="mt-1.5 space-y-1 font-mono">
        {payload.map((entry) => (
          <div key={entry.dataKey} className="flex items-center justify-between gap-4">
            <span className="text-[rgb(var(--c-text-muted))]">{entry.name}</span>
            <span className="font-bold text-[rgb(var(--c-text-primary))]">
              {Math.round(entry.value)}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

export default function Dashboard() {
  const { t, isZh } = useLanguage()
  const palette = useVisualPalette()
  const navigate = useNavigate()

  const [analytics, setAnalytics] = useState(null)
  const [recentSessions, setRecentSessions] = useState([])
  const [loading, setLoading] = useState(true)
  const inflightRef = useRef(false)

  // `silent` keeps current numbers on screen while refreshing in the background (no spinner flash).
  const loadData = useCallback(async (silent = false) => {
    if (inflightRef.current) return
    inflightRef.current = true
    if (!silent) setLoading(true)
    try {
      const ts = Date.now()
      const [overviewRes, listRes] = await Promise.all([
        fetch(`${API_BASE_URL}/api/reports/analytics/overview?ts=${ts}`, { cache: 'no-store' }),
        fetch(`${API_BASE_URL}/api/interviews/?limit=8&skip=0&ts=${ts}`, { cache: 'no-store' }),
      ])
      const overview = overviewRes.ok ? await overviewRes.json() : null
      const rows = listRes.ok ? await listRes.json() : []
      if (overview) setAnalytics(overview)
      if (Array.isArray(rows)) setRecentSessions(rows)
    } catch (err) {
      console.warn('[dashboard] failed to load analytics:', err)
    } finally {
      inflightRef.current = false
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadData(false)
    // Real-time sync with History (delete single / clear all), interview completion & scoring:
    // 1) in-tab CustomEvent, 2) cross-tab `storage` event, 3) window focus / tab visibility,
    // 4) lightweight 4s polling while the tab is visible.
    const onChange = () => { loadData(true) }
    const onStorage = (e) => {
      if (!e.key || e.key === 'interview_history_version') loadData(true)
    }
    const onVisible = () => {
      if (!document.hidden) loadData(true)
    }
    window.addEventListener(INTERVIEW_HISTORY_EVENT, onChange)
    window.addEventListener('storage', onStorage)
    window.addEventListener('focus', onChange)
    document.addEventListener('visibilitychange', onVisible)
    const timer = window.setInterval(() => {
      if (!document.hidden) loadData(true)
    }, 4000)
    return () => {
      window.removeEventListener(INTERVIEW_HISTORY_EVENT, onChange)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('focus', onChange)
      document.removeEventListener('visibilitychange', onVisible)
      window.clearInterval(timer)
    }
  }, [loadData])

  const activeData = analytics || EMPTY_ANALYTICS
  const activeSessions = recentSessions
  const hasRealScores = Number(activeData.scored_sessions || 0) > 0

  const kpis = useMemo(() => {
    const delta = Number(activeData.improvement || 0)
    return [
      {
        label: t('Total Sessions'),
        value: String(activeData.total_sessions ?? 0),
        sub: isZh ? `已完成 ${activeData.completed_sessions ?? 0} 场` : `${activeData.completed_sessions ?? 0} completed`,
        icon: Activity,
        tone: 'text-[rgb(var(--c-primary))]',
      },
      {
        label: t('Average Score'),
        value: hasRealScores ? `${Math.round(activeData.average_score ?? 0)}%` : '—',
        sub: hasRealScores ? (isZh ? `最高 ${Math.round(activeData.best_score ?? 0)}` : `Peak ${Math.round(activeData.best_score ?? 0)}`) : (isZh ? '暂无已评分记录' : 'No scored sessions'),
        icon: Target,
        tone: 'text-[rgb(var(--c-accent))]',
      },
      {
        label: t('Readiness Index'),
        value: hasRealScores ? `${Math.round(activeData.readiness_index ?? 0)}` : '—',
        sub: hasRealScores ? (delta >= 0 ? `+${delta.toFixed(1)} trajectory` : `${delta.toFixed(1)} trajectory`) : (isZh ? '完成面试后生成' : 'After a completed session'),
        icon: TrendingUp,
        tone: 'text-[rgb(var(--c-success))]',
      },
      {
        label: t('Avg Eye Contact'),
        value: hasRealScores ? `${Math.round(activeData.avg_eye_contact ?? 0)}%` : '—',
        sub: hasRealScores ? `${Math.round(activeData.avg_wpm ?? 0)} WPM avg` : (isZh ? '暂无语音数据' : 'No speech data'),
        icon: Eye,
        tone: 'text-[rgb(var(--c-primary))]',
      },
      {
        label: t('Practice Time'),
        value: `${activeData.total_duration_minutes ?? 0}m`,
        sub: isZh ? `口头禅共 ${activeData.total_fillers ?? 0} 次` : `${activeData.total_fillers ?? 0} fillers total`,
        icon: Clock,
        tone: 'text-[rgb(var(--c-warning))]',
      },
    ]
  }, [activeData, t, isZh, hasRealScores])

  const primaryStroke = palette.isDark ? '#00e0ff' : '#5b3dd9'
  const secondaryStroke = palette.isDark ? '#a86eff' : '#0891b2'
  const gridStroke = palette.isDark ? 'rgba(176,226,255,0.09)' : 'rgba(15,23,42,0.09)'
  const axisColor = palette.isDark ? 'rgba(158,182,204,0.75)' : 'rgba(63,63,70,0.75)'

  return (
    <div className="bg-[rgb(var(--c-bg-primary))] px-4 pb-8 pt-4 sm:px-5 text-[rgb(var(--c-text-primary))]">
      <div className="mx-auto w-full max-w-[1500px]">
        {/* Header */}
        <header className="mb-3.5 flex flex-wrap items-center justify-between gap-3 border-b border-[rgb(var(--c-border))]/12 pb-3">
          <div>
            <div className="cyber-chip mb-1.5">
              <span className="hud-pulse-dot" />
              {isZh ? '实时真实数据' : 'Live Telemetry'}
            </div>
            <h1 className="text-[20px] font-semibold tracking-tight text-[rgb(var(--c-text-primary))]">
              {t('Command Center')}
            </h1>
            <p className="mt-0.5 text-xs text-[rgb(var(--c-text-muted))]">
              {isZh
                ? '数据与历史面试记录实时同步，删除历史后这里会立即移除。'
                : 'Synced live with your interview history. Deleting history updates these numbers immediately.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => loadData(false)}
              className="btn btn-ghost px-4 py-2 text-xs"
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              {t('Refresh')}
            </button>
            <Link to="/" className="btn-cyber px-5 py-2.5 text-xs">
              <Play size={13} />
              {t('Start Practice')}
            </Link>
          </div>
        </header>

        {/* KPI Strip */}
        <div className="mb-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
          {kpis.map((kpi) => (
            <div key={kpi.label} className="cyber-panel p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-[rgb(var(--c-text-muted))]">
                  {kpi.label}
                </span>
                <kpi.icon size={15} className={kpi.tone} />
              </div>
              <div className="figure display mt-1.5 text-2xl font-semibold text-[rgb(var(--c-text-primary))]">
                {kpi.value}
              </div>
              <div className="mt-1 text-[11px] text-[rgb(var(--c-text-secondary))]">
                {kpi.sub}
              </div>
            </div>
          ))}
        </div>

        {/* Trajectory + Radar */}
        <div className="mb-3 grid grid-cols-1 gap-3 lg:grid-cols-12">
          <section className="cyber-panel p-4 lg:col-span-7">
            
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-text-muted))]">
                  Temporal Progression
                </p>
                <h2 className="display mt-1 text-xl text-[rgb(var(--c-text-primary))]">
                  {t('Score Trajectory')}
                </h2>
              </div>
              <div className="flex items-center gap-4 font-mono text-[11px] text-[rgb(var(--c-text-secondary))]">
                <span className="flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: primaryStroke }} />
                  Overall
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full" style={{ background: secondaryStroke }} />
                  Content
                </span>
              </div>
            </div>

            <div className="h-[248px] w-full">
              {(activeData.trajectory || []).length === 0 ? (
                <div className="flex h-full w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[rgb(var(--c-border))]/20 text-center">
                  <TrendingUp size={22} className="text-[rgb(var(--c-text-muted))]" />
                  <p className="text-sm text-[rgb(var(--c-text-secondary))]">
                    {isZh ? '暂无已评分的面试记录' : 'No scored interview sessions yet'}
                  </p>
                  <p className="text-xs text-[rgb(var(--c-text-muted))]">
                    {isZh ? '完成一场面试并生成 AI 评分后，这里会展示真实成绩走势。' : 'Complete an interview with AI scoring to see your real score trend.'}
                  </p>
                </div>
              ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={activeData.trajectory || []}
                  margin={{ top: 10, right: 16, left: -12, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="dashOverallGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={primaryStroke} stopOpacity={0.35} />
                      <stop offset="95%" stopColor={primaryStroke} stopOpacity={0.0} />
                    </linearGradient>
                    <linearGradient id="dashContentGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={secondaryStroke} stopOpacity={0.22} />
                      <stop offset="95%" stopColor={secondaryStroke} stopOpacity={0.0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke={gridStroke} strokeDasharray="3 4" />
                  <XAxis
                    dataKey="label"
                    tick={{ fill: axisColor, fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    domain={[0, 100]}
                    tick={{ fill: axisColor, fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip content={<TrajectoryTooltip />} />
                  <Area
                    type="monotone"
                    dataKey="overall"
                    name="Overall"
                    stroke={primaryStroke}
                    strokeWidth={2.5}
                    fill="url(#dashOverallGrad)"
                  />
                  <Area
                    type="monotone"
                    dataKey="content"
                    name="Content"
                    stroke={secondaryStroke}
                    strokeWidth={2}
                    fill="url(#dashContentGrad)"
                    connectNulls
                  />
                </AreaChart>
              </ResponsiveContainer>
              )}
            </div>
          </section>

          <section className="cyber-panel p-4 lg:col-span-5">
            
            <div className="mb-2">
              <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-text-muted))]">
                5-Axis Profile
              </p>
              <h2 className="display mt-1 text-xl text-[rgb(var(--c-text-primary))]">
                {t('Skill Competency Matrix')}
              </h2>
            </div>
            <DimensionRadar dimensions={activeData.radar_average} />
          </section>
        </div>

        {/* Coaching Focus + Recent Sessions */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <section className="cyber-panel p-6 lg:col-span-6">
            <div className="mb-5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="grid h-9 w-9 place-items-center rounded-xl border border-[rgb(var(--c-warning))]/30 bg-[rgb(var(--c-warning))]/12 text-[rgb(var(--c-warning))]">
                  <Lightbulb size={17} />
                </span>
                <div>
                  <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-text-muted))]">
                    Priority Upgrades
                  </p>
                  <h2 className="display text-lg text-[rgb(var(--c-text-primary))]">
                    {t('AI Coaching Focus')}
                  </h2>
                </div>
              </div>
              <button
                type="button"
                onClick={() => navigate('/drill')}
                className="btn-cyber px-3.5 py-2 text-[11px]"
              >
                <Dumbbell size={13} />
                {t('Launch Targeted Drill')}
              </button>
            </div>

            <div className="space-y-2.5">
              {(activeData.top_improvements || []).length > 0 ? (
                activeData.top_improvements.map((item, idx) => (
                  <div
                    key={idx}
                    className="flex items-start justify-between gap-3 rounded-xl border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/45 px-4 py-3"
                  >
                    <div className="flex items-start gap-2.5">
                      <Flame size={14} className="mt-0.5 shrink-0 text-[rgb(var(--c-warning))]" />
                      <span className="text-[13px] leading-relaxed text-[rgb(var(--c-text-secondary))]">
                        {item.text}
                      </span>
                    </div>
                    <span className="shrink-0 rounded-full border border-[rgb(var(--c-border))]/15 px-2 py-0.5 font-mono text-[10px] text-[rgb(var(--c-text-muted))]">
                      ×{item.count}
                    </span>
                  </div>
                ))
              ) : (
                <p className="rounded-xl border border-dashed border-[rgb(var(--c-border))]/16 p-5 text-sm text-[rgb(var(--c-text-muted))]">
                  Complete a session with LLM scoring enabled to surface recurring coaching patterns.
                </p>
              )}
            </div>
          </section>

          <section className="cyber-panel p-6 lg:col-span-6">
            <div className="mb-5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="grid h-9 w-9 place-items-center rounded-xl border border-[rgb(var(--hud-cyan))]/25 bg-[rgb(var(--hud-cyan))]/10 text-[rgb(var(--c-primary))]">
                  <Cpu size={17} />
                </span>
                <div>
                  <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-text-muted))]">
                    Session Log
                  </p>
                  <h2 className="display text-lg text-[rgb(var(--c-text-primary))]">
                    {t('Recent Sessions')}
                  </h2>
                </div>
              </div>
              <Link
                to="/history"
                className="inline-flex items-center gap-1 font-mono text-xs text-[rgb(var(--c-primary))] hover:underline"
              >
                All History
                <ArrowRight size={13} />
              </Link>
            </div>

            <div className="space-y-2.5">
              {activeSessions.length > 0 ? (
                activeSessions.slice(0, 5).map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-4 rounded-xl border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-primary))]/45 px-4 py-3 transition-colors hover:border-[rgb(var(--hud-cyan))]/35"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-[rgb(var(--c-text-primary))]">
                          {s.job_role || s.target_role || 'General Interview'}
                        </span>
                        <span className="rounded-full border border-[rgb(var(--c-border))]/15 px-2 py-0.5 font-mono text-[9px] uppercase text-[rgb(var(--c-text-muted))]">
                          {s.interview_type || 'general'}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-[rgb(var(--c-text-muted))]">
                        Session #{s.id} · {s.created_at ? new Date(s.created_at).toLocaleDateString() : '—'}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <span className="figure display text-lg text-[rgb(var(--c-primary))]">
                        {s.overall_score > 0 ? `${Math.round(s.overall_score)}` : '—'}
                      </span>
                      {(
                        <Link
                          to={`/results?session=${s.id}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-[rgb(var(--c-border))]/18 px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider text-[rgb(var(--c-text-secondary))] hover:border-[rgb(var(--c-primary))]/50 hover:text-[rgb(var(--c-primary))]"
                        >
                          Report
                          <ArrowUpRight size={12} />
                        </Link>
                      )}
                    </div>
                  </div>
                ))
              ) : (
                <p className="rounded-xl border border-dashed border-[rgb(var(--c-border))]/16 p-5 text-sm text-[rgb(var(--c-text-muted))]">
                  {isZh ? '暂无面试记录，完成一场面试后会显示在这里。' : 'No sessions recorded yet.'}
                </p>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
