import { useEffect, useRef, useState } from 'react'
import { Award, X } from 'lucide-react'
import { ACHIEVEMENT_UNITS, acknowledge, unacknowledged } from '../../utils/achievements'
import { useLanguage } from '../../contexts/LanguageContext'

/** One decimal at most: scores are floats, counts are not. */
const fmt = (n) => Math.round(n * 10) / 10

/**
 * The toast itself. Presentational - the data comes from `AchievementToast`, which fetches
 * it once at the app level.
 *
 * WHY THE NUMBER MATTERS
 * ----------------------
 * A toast reading "Achievement unlocked" tells the user nothing they did not already know.
 * Every achievement here carries the measured value that crossed its threshold - "Content 86",
 * "3 days" - and the toast shows that instead, so the recognition is specific. That is the
 * entire difference between gamification that motivates and gamification that feels like a
 * sticker.
 *
 * WHY IT IS SEQUENCED, NOT STACKED
 * --------------------------------
 * A first interview can easily unlock three achievements at once. Rendered as three
 * simultaneous toasts that is an interruption covering the interface; queued, it resolves
 * into a short sequence the user can dismiss.
 */
const VISIBLE_MS = 4200;

export default function AchievementToastUI({ stats }) {
  const { t } = useLanguage();
  const [queue, setQueue] = useState([]);
  const [current, setCurrent] = useState(null);
  const timerRef = useRef(null);
  const seenFor = useRef(null);

  useEffect(() => {
    if (!stats) return;
    /*
      Keyed on the values the achievements are defined against, not on object identity:
      `stats` is a fresh object on every derive, and depending on that would re-run this
      effect (and re-toast) on every parent render.

      Every metric that can unlock something is in the key. A key missing one (drill answers
      pushing the total over 20, say) would leave that achievement queued until the next
      remount instead of announcing it when it was earned.
    */
    const key = [
      stats.completedInterviews,
      stats.streak,
      stats.totalAnswered,
      Math.round(stats.bestOverall),
      Math.round(stats.bestContent),
      stats.eyeFocusInterviews,
    ].join(':');
    if (seenFor.current === key) return;
    seenFor.current = key;

    const fresh = unacknowledged(stats);
    if (fresh.length) setQueue(fresh);
  }, [stats]);

  useEffect(() => {
    if (!queue.length || current) return undefined;

    setCurrent(queue[0]);

    timerRef.current = window.setTimeout(() => {
      setCurrent(null);
      setQueue((q) => {
        // Acknowledge as it is dismissed, not when it is queued - so a toast the user
        // navigates away from still counts as seen next time.
        if (q[0]) acknowledge([q[0].id]);
        return q.slice(1);
      });
    }, VISIBLE_MS);

    return () => window.clearTimeout(timerRef.current);
  }, [queue, current]);

  if (!current) return null;

  /*
    The proof line, from the same `progress` the panel uses: the measured number that crossed
    the threshold ("91 points", "3 full interviews"), translated. Falls back to the condition
    if a stats object ever arrives without the metric.
  */
  const p = current.progress?.(stats);
  const detail = p ? `${fmt(p.current)} ${t(ACHIEVEMENT_UNITS[p.unit])}` : t(current.hint);

  const dismiss = () => {
    window.clearTimeout(timerRef.current);
    acknowledge([current.id]);
    const rest = queue.slice(1);
    setCurrent(null);
    setQueue(rest);
    if (rest.length) window.setTimeout(() => setCurrent(rest[0]), 220);
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed bottom-6 left-1/2 z-[400] w-[min(24rem,calc(100vw-2rem))] -translate-x-1/2"
    >
      <div className="achievement-in pointer-events-auto flex items-center gap-4 rounded-[var(--r-lg)] border border-[rgb(var(--c-primary))]/45 bg-[rgb(var(--c-bg-elevated)]/[0.92] px-5 py-4 backdrop-blur-2xl shadow-[0_8px_40px_-8px_rgb(0_0_0/0.7),0_0_48px_-12px_rgb(var(--c-primary)/0.8)]">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-[rgb(var(--c-primary))]/40 bg-[rgb(var(--c-primary))]/[0.16]">
          <Award size={19} className="text-[rgb(var(--c-primary))]" />
        </span>

        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[rgb(var(--c-neon-cyan))]">
            {t(current.name)}
          </p>
          {/* The proof, not a generic "unlocked". This is the part that reads as recognition. */}
          <p className="mt-1 truncate text-[13px] font-semibold text-[rgb(var(--c-text-primary))]">
            {detail}
          </p>
        </div>

        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss"
          className="shrink-0 rounded p-1 text-[rgb(var(--c-text-muted))] transition-colors hover:text-[rgb(var(--c-text-primary))]"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}