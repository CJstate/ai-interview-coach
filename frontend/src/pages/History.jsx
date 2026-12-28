/**
 * Interview History
 *
 * Lists every past session with its score, duration, progress and status, and offers the
 * three actions a candidate actually wants: open the report, retake it, or delete it.
 * The list endpoint already returns everything needed (target_role, interview_type,
 * overall_score, answer_count / total_questions, duration_seconds, resume_filename,
 * status), so there is no second detail call per row.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import Skeleton from '../components/ui/Skeleton'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import {
  ArrowUpRight,
  Check,
  Clock,
  History as HistoryIcon,
  Play,
  Plus,
  RotateCcw,
  Trash2,
  FileText,
} from 'lucide-react'
import BackButton from '../components/BackButton'
import WindowCard from '../components/layout/WindowCard'
import { BRAND_NAME, THEME } from '../constants/brand'
import { interviewAPI } from '../services/api'
import { useLanguage } from '../contexts/LanguageContext'

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'behavioral', label: 'Behavioral' },
  { key: 'technical', label: 'Technical' },
]

const SORTS = [
  { key: 'recent', label: 'Most recent' },
  { key: 'oldest', label: 'Oldest' },
  { key: 'score', label: 'Highest score' },
]

/** "Oct 8, 2026 · 15:30" */
function formatDateTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** 754 -> "12m 34s" */
function formatDuration(seconds) {
  if (!seconds || seconds <= 0) return '—'
  const mins = Math.floor(seconds / 60)
  const secs = Math.round(seconds % 60)
  if (mins === 0) return `${secs}s`
  return `${mins}m ${secs}s`
}

function scoreTone(score) {
  if (score === null || score === undefined || score <= 0) return 'text-[rgb(var(--c-text-primary))]/40'
  if (score >= 80) return 'text-[rgb(var(--c-primary))]'
  if (score >= 60) return 'text-[rgb(var(--c-cyan))]'
  return 'text-[rgb(var(--c-warning))]'
}

const STATUS_STYLES = {
  completed: 'bg-indigo-400/15 text-[rgb(var(--c-primary))] border-indigo-400/30',
  in_progress: 'bg-cyan-400/15 text-[rgb(var(--c-cyan))] border-cyan-400/30',
  abandoned: 'bg-orange-400/15 text-[rgb(var(--c-warning))] border-orange-400/30',
}

const STATUS_LABELS = {
  completed: 'Completed',
  in_progress: 'In Progress',
  abandoned: 'Abandoned',
}

export default function History() {
  // Interface language: every heading and button here follows the global switch.
  const { t, isZh } = useLanguage()

  const navigate = useNavigate()

  const [sessions, setSessions] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState('recent')
  const [busyId, setBusyId] = useState(null)
  const [confirmDelete, setConfirmDelete] = useState(null)
  /** Confirmation state for the destructive "Clear All" action. */
  const [confirmClearAll, setConfirmClearAll] = useState(false)
  /** Transient confirmation banner after a delete; self-clearing. */
  const [toast, setToast] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      // limit=200 keeps the whole practice history on one page.
      const data = await interviewAPI.listSessions(0, 200)
      setSessions(Array.isArray(data) ? data : [])
    } catch (err) {
      console.error('[history] load failed:', err)
      setError(err?.message || 'Could not load interview history.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const visible = useMemo(() => {
    let rows = sessions
    if (filter !== 'all') {
      rows = rows.filter(
        (item) => (item.interview_type || '').toLowerCase() === filter,
      )
    }
    const sorted = [...rows]
    if (sort === 'recent') {
      sorted.sort(
        (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0),
      )
    } else if (sort === 'oldest') {
      sorted.sort(
        (a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0),
      )
    } else {
      sorted.sort(
        (a, b) => (b.overall_score || 0) - (a.overall_score || 0),
      )
    }
    return sorted
  }, [sessions, filter, sort])

  /** Clear the entire history. Irreversible, so it is guarded by its own confirmation. */
  const handleClearAll = async () => {
    setBusyId('all');
    try {
      const result = await interviewAPI.deleteAllSessions();
      setSessions([]);
      setConfirmClearAll(false);
      setToast({
        kind: 'ok',
        text: `All deleted (${result?.deleted ?? 0})`,
      });
    } catch (err) {
      console.error('[history] clear all failed:', err);
      setError(err?.message || 'Could not clear the history.');
      setConfirmClearAll(false);
      setToast({ kind: 'error', text: 'Clear all failed' });
    } finally {
      setBusyId(null);
    }
  };

  /** Auto-dismiss the toast so a stale "deleted" banner cannot linger over the list. */
  useEffect(() => {
    if (!toast) return undefined
    const id = window.setTimeout(() => setToast(null), 3200)
    return () => window.clearTimeout(id)
  }, [toast])

/**
 * Retake = answer the SAME session again.
 *
 * This used to clone the session's parameters into a brand-new session and jump there, which
 * meant every retake added another row to History. The user's complaint was exact: "点击 retake
 * 又来一个新的面试" - a retake that creates a new interview is not a retake, it is a second
 * interview, and it quietly doubles the history list each time somebody wants a second go.
 *
 * Reusing the session is possible without any new backend endpoint because answers are keyed
 * on (session_id, order_index) and OVERWRITTEN on submit. Re-answering question 1 therefore
 * replaces question 1's transcript and its scores in place rather than appending a row.
 *
 * `?retake=1` tells the interview screen to start from the self-introduction instead of
 * resuming where the previous attempt stopped, which is the one behaviour that otherwise
 * cannot be expressed on the client.
 */
const handleRetake = (session) => {
  setBusyId(session.id)
  try {
    navigate(`/interview/${session.id}?retake=1`)
  } finally {
    setBusyId(null)
  }
}

  /**
   * One-click delete, with a confirmation because the operation is permanent (it also
   * removes the recorded clips and the generated report on disk).
   *
   * "One-click" means a single button per row plus a single confirm click - no navigating
   * into a detail page first. The confirm dialog names the session so the user cannot
   * delete the wrong row by accident.
   */
  const handleDelete = async (session) => {
    setBusyId(session.id)
    try {
      const result = await interviewAPI.deleteSession(session.id)
      setSessions((prev) => prev.filter((item) => item.id !== session.id))
      setToast({ kind: 'ok', text: 'Interview deleted' })
      setConfirmDelete(null)
    } catch (err) {
      console.error('[history] delete failed:', err)
      setError(err?.message || 'Could not delete this session.')
      setConfirmDelete(null)
      setToast({ kind: 'error', text: 'Delete failed' })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div
      className="min-h-screen font-sans text-[rgb(var(--c-text-primary))]"
      style={{ backgroundColor: THEME.bg }}
    >
      {/* `max-w-[1500px]` not `max-w-5xl`: on a 2560px display a 1024px column leaves half
          the screen empty, which made the list look broken rather than restrained. */}
      <main className="mx-auto w-full min-w-0 max-w-[1440px] px-4 pb-8 pt-4 sm:px-5">
        {/* Header row */}
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3 border-b border-[rgb(var(--c-border))]/12 pb-3">
          <div className="flex min-w-0 items-start gap-2.5 items-center">
            <BackButton fallback="/" />
            <div className="min-w-0">
              <h1 className="text-[20px] font-semibold tracking-tight text-[rgb(var(--c-text-primary))]">
                {t('Interview History')}
              </h1>
              <p className="text-[11.5px] mt-0.5 text-[rgb(var(--c-text-muted))]">
                {sessions.length === 0
                  ? `${BRAND_NAME}`
                  : `${sessions.length} session${sessions.length === 1 ? '' : 's'} on record`}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {/* Clear All: one click + one confirm, no navigation into a detail page. */}
            <button
              type="button"
              disabled={sessions.length === 0 || busyId === 'all'}
              onClick={() => setConfirmClearAll(true)}
              className="inline-flex h-[42px] w-[118px] items-center justify-center gap-2 whitespace-nowrap border border-[rgb(var(--c-danger))]/30 px-3 font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-danger))] transition-colors hover:border-[rgb(var(--c-danger))]/50 disabled:cursor-not-allowed disabled:opacity-30"
            >
              <Trash2 size={13} />
              {t('Clear All')}
            </button>

            <button
              type="button"
              onClick={() => navigate('/')}
              className="btn-cyber inline-flex h-[42px] w-[196px] items-center justify-center whitespace-nowrap px-4 text-xs"
            >
              <Plus size={13} />
              {t('Start New Interview')}
            </button>
          </div>
        </div>

        {/* Filters + sort */}
        <div className="mb-6 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1 border border-[rgb(var(--c-border))]/20 bg-[rgb(var(--c-bg-secondary))] p-1">
            {FILTERS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.15em] transition-colors ${
                  filter === key
                    ? 'bg-[rgb(var(--c-primary))]/15 text-[rgb(var(--c-primary))]'
                    : 'text-[rgb(var(--c-text-primary))]/45 hover:text-[rgb(var(--c-text-primary))]/70'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="ml-auto flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-text-primary))]/40">
            Sort
            <select
              value={sort}
              onChange={(event) => setSort(event.target.value)}
              className="border border-[rgb(var(--c-border))]/20 bg-[rgb(var(--c-bg-secondary))] px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.15em] text-[rgb(var(--c-text-primary))]/70 outline-none focus:border-[rgb(var(--c-primary))]/40"
            >
              {SORTS.map(({ key, label }) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {error && (
          <div className="mb-6 rounded-sm border border-orange-400/30 bg-orange-400/10 px-4 py-3 text-sm text-[rgb(var(--c-warning))]">
            {error}
          </div>
        )}

        {loading ? (
          /*
            骨架屏 = 已知形状的等待。

            列表的行高是固定的（一条会话 = 一行 `px-6 py-5`），所以占位可以画得
            和真实行一模一样：日期、徽章、岗位一行，右侧三个数字一列。数据到达时
            行不跳、卡片不换高度，用户看到的是"内容填进来"而不是"页面重排一次"。
            行数取 5 —— 首屏一屏大约就是这么多，再多只会把滚动条撑出来。
          */
          <WindowCard title="Saved Sessions" icon={HistoryIcon} compact bodyClassName="p-3">
            <div className="flex flex-col gap-2" aria-busy="true" aria-label={t('Loading history')}>
              {[0, 1, 2, 3, 4].map((i) => (
                <div key={i} className="cyber-panel px-3.5 py-3">
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2.5">
                        <Skeleton className="h-4 w-32" />
                        <Skeleton className="h-4 w-20 rounded-sm" />
                        <Skeleton className="h-4 w-16 rounded-sm" />
                      </div>
                      <Skeleton className="mt-2 h-3 w-40 max-w-full" />
                    </div>
                    <div className="flex items-center gap-x-6">
                      {[0, 1, 2].map((n) => (
                        <div key={n}>
                          <Skeleton className="h-3 w-12" />
                          <Skeleton className="mt-2 h-2.5 w-9" />
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </WindowCard>
        ) : visible.length === 0 ? (
          <div className="panel px-4 py-10 text-center">
            <HistoryIcon size={34} className="mx-auto mb-5 text-[rgb(var(--c-text-primary))]/20" />
            <p className="text-[rgb(var(--c-text-primary))]/50 text-sm">
              {sessions.length === 0
                ? 'No interviews yet. Start your first one.'
                : 'No interviews match this filter.'}
            </p>
            <button
              type="button"
              onClick={() => navigate('/')}
              className="btn btn-primary mt-7 px-6 py-3 text-[rgb(var(--c-text-primary))] font-semibold text-xs uppercase tracking-widest transition-opacity hover:opacity-90"
            >
              <Play size={14} />
              Start Practice
            </button>
          </div>
        ) : (
          <WindowCard
            title="Saved Sessions"
            icon={HistoryIcon}
            compact
            bodyClassName="p-3"
            footer={`${visible.length} of ${sessions.length} session${sessions.length === 1 ? '' : 's'} shown`}
          >
          <ul className="flex flex-col gap-2">
            {visible.map((session) => {
              const status = session.status || 'in_progress'
              const answered = session.answer_count ?? 0
              const total = session.total_questions ?? 10
              const busy = busyId === session.id

              return (
                <li
                  key={session.id}
                  /*
                    A row that lifts.

                    v3 used `panel panel-hover` plus a border-colour change on hover, which
                    changed the colour of a box and nothing else - it read as "this link is
                    clickable" rather than as an object being picked up. It now translates
                    4px and gains the brand glow, so the affordance is spatial, which is what
                    a pointer actually promises.
                  */
                  className="cyber-panel px-3.5 py-3"
                >
                  {/*
                    `flex-wrap` on the row plus `min-w-0` on both children: the row is allowed
                    to wrap onto a second line, and the text column is allowed to shrink below
                    its content width. Without min-w-0 the left column's min-width:auto is set
                    by the longest unbreakable run (a long role or a file name), the row cannot
                    wrap it away, and the stats on the right get pushed off the card.
                  */}
                  <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
                    {/* Left: date, role, badges */}
                    <div className="min-w-[210px] min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                        <span className="text-sm text-[rgb(var(--c-text-primary))]/80 font-mono">
                          {formatDateTime(session.created_at)}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded border text-[9px] font-mono uppercase tracking-widest ${
                            STATUS_STYLES[status] || STATUS_STYLES.in_progress
                          }`}
                        >
                          {STATUS_LABELS[status] || status}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded border text-[9px] font-mono uppercase tracking-widest ${
                            (session.interview_type || '').toLowerCase() === 'technical'
                              ? 'bg-cyan-400/10 text-[rgb(var(--c-cyan))] border-cyan-400/25'
                              : 'bg-[rgb(var(--c-text-primary))]/[0.04] text-[rgb(var(--c-text-primary))]/50 border-[rgb(var(--c-border))]/15'
                          }`}
                        >
                          {session.interview_type || 'general'}
                        </span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-[rgb(var(--c-text-primary))]/40 min-w-0">
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          <ArrowUpRight size={11} className="shrink-0" />
                          <span className="truncate">
                            {session.target_role || session.job_role || 'Role not set'}
                          </span>
                        </span>
                        {session.resume_filename && (
                          <span className="inline-flex items-center gap-1.5 truncate max-w-[180px] min-w-0">
                            <FileText size={11} className="shrink-0" />
                            <span className="truncate">{session.resume_filename}</span>
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Middle: duration, progress, score.
                        `label-micro` under each figure and `tabular-nums` on the figure
                        itself: three numbers stacked in a column only align as a column if
                        the digits are tabular and the labels share one type spec. */}
                    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 min-w-0">
                      <div className="min-w-0 text-left">
                        <div className="flex items-center gap-1.5 font-mono text-xs text-[rgb(var(--c-text-primary))]/60">
                          <Clock size={11} className="shrink-0" />
                          <span className="tabular">
                            {formatDuration(session.duration_seconds ?? session.duration)}
                          </span>
                        </div>
                        <div className="label-micro mt-1.5 text-[rgb(var(--c-text-primary))]/30">
                          Duration
                        </div>
                      </div>

                      <div className="min-w-0 text-left">
                        <div className="tabular font-mono text-xs text-[rgb(var(--c-text-primary))]/60">
                          {answered}/{total}
                        </div>
                        <div className="label-micro mt-1.5 text-[rgb(var(--c-text-primary))]/30">
                          Answered
                        </div>
                      </div>

                      <div className="min-w-0 text-left">
                        <div
                          className={`font-display text-2xl leading-none ${scoreTone(
                            session.overall_score,
                          )}`}
                        >
                          {session.overall_score > 0 ? Math.round(session.overall_score) : '—'}
                        </div>
                        <div className="label-micro mt-1.5 text-[rgb(var(--c-text-primary))]/30">
                          Overall
                        </div>
                      </div>
                    </div>

                    {/* Right: actions */}
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          navigate(`/results?session=${session.id}`)
                        }
                        className="inline-flex items-center gap-1.5 border border-[rgb(var(--c-border))]/12 px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.15em] text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-border))]/30 hover:text-[rgb(var(--c-text-primary))] disabled:opacity-40"
                      >
                        <FileText size={12} />
                        {t('View Report')}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleRetake(session)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-sm bg-[rgb(var(--c-text-primary))]/[0.04] hover:bg-[rgb(var(--c-text-primary))]/[0.08] border border-[rgb(var(--c-border))]/15 text-[10px] font-mono uppercase tracking-widest transition-colors disabled:opacity-40"
                      >
                        <RotateCcw size={12} />
                        {t('Retake')}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmDelete(session)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-sm bg-[rgb(var(--c-text-primary))]/[0.04] hover:bg-orange-400/15 border border-[rgb(var(--c-border))]/15 hover:border-orange-400/30 text-[10px] font-mono uppercase tracking-widest text-[rgb(var(--c-text-primary))]/60 hover:text-[rgb(var(--c-warning))] transition-colors disabled:opacity-40"
                      >
                        <Trash2 size={12} />
                        {t('Delete')}
                      </button>
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>
          </WindowCard>
        )}
      </main>

      {/* Delete confirmation */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-[110] inline-flex items-center gap-2 rounded-sm border px-5 py-3 font-mono text-[11px] uppercase tracking-widest shadow-lg backdrop-blur-md ${
            toast.kind === 'ok'
              ? 'border-emerald-500/30 bg-[rgb(var(--c-bg-primary))]/95 text-[rgb(var(--c-success))]'
              : 'border-red-500/30 bg-[rgb(var(--c-bg-primary))]/95 text-[rgb(var(--c-danger))]'
          }`}
        >
          {toast.kind === 'ok' ? <Check size={13} /> : <Trash2 size={13} />}
          {toast.text}
        </div>
      )}

      {/*
        两个内联确认框收进 ConfirmDialog。

        它们此前是两段几乎逐字重复的 JSX，而且都缺 Escape 关闭、缺"焦点落在取消键"，
        危险按钮还是 `bg-red-500` 配 `text-[rgb(var(--c-text-primary))]` —— 深色主题下
        等于白字压红底（约 2.8:1），偏巧它要读的是"永久删除"。组件里一次性解决。
      */}
      {confirmClearAll && (
        <ConfirmDialog
          title={
            isZh
              ? `删除全部 ${sessions.length} 场面试记录？此操作不可撤销。`
              : `Delete all ${sessions.length} interview${sessions.length === 1 ? '' : 's'}? This cannot be undone.`
          }
          body={t('Every report, answer transcript and recorded clip is removed permanently.')}
          confirmLabel={t('Delete Everything')}
          cancelLabel={t('Cancel')}
          busy={busyId === 'all'}
          onConfirm={handleClearAll}
          onCancel={() => setConfirmClearAll(false)}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={t('Delete this session?')}
          body={`${confirmDelete.target_role || confirmDelete.job_role || 'This interview'} · ${formatDateTime(confirmDelete.created_at)}`}
          detail={t('The report, answers and recorded clips are removed permanently.')}
          confirmLabel={t('Delete Permanently')}
          cancelLabel={t('Cancel')}
          busy={busyId === confirmDelete.id}
          onConfirm={() => handleDelete(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </div>
  )
}