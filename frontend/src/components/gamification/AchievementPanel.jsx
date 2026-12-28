import { useMemo } from 'react'
import { Award, Check, Lock } from 'lucide-react'
import {
  ACHIEVEMENTS,
  ACHIEVEMENT_GAPS,
  ACHIEVEMENT_UNITS,
  evaluateAchievements,
  getUnlockedAt,
} from '../../utils/achievements'
import { useLanguage } from '../../contexts/LanguageContext'

/** One decimal at most: scores are floats, counts are not, and "86.0 / 86" reads as noise. */
const fmt = (n) => Math.round(n * 10) / 10
/** Ceiling, so a locked bar never says "0 more" while one more unit is still owed. */
const gapOf = (p) => Math.ceil((p.target - p.current) * 10) / 10

/**
 * The achievements sheet.
 *
 * Locked achievements are SHOWN, not hidden - and now they carry their real progress. Hiding
 * them means the user never learns what the product is asking of them; showing every one with
 * its condition turns the panel into the actual content of the game, and a visible near-miss
 * ("2 of 3 interviews") is worth more than an invisible reward. A locked badge with no numbers
 * is the worst of both: it states a bar the user cannot see themselves approaching.
 */
export default function AchievementPanel({ stats }) {
  const { t } = useLanguage()
  // Memoised on `stats` itself, not on a fresh `{}` fallback - otherwise the evaluated list
  // (and the unlocked-at read below) would be recomputed on every unrelated render.
  const earned = useMemo(() => evaluateAchievements(stats || {}), [stats]);
  const earnedIds = useMemo(() => new Set(earned.map((a) => a.id)), [earned]);
  const unlockedAt = useMemo(() => getUnlockedAt(), [earned.length]);
  const s = stats || {};

  return (
    <section className="glass-panel p-[var(--sp-card-lg)]">
      <header className="mb-6 flex items-baseline justify-between gap-4">
        <h2 className="display text-[var(--text-display-sm)] text-[rgb(var(--c-text-primary))]">
          {t('Achievements')}
        </h2>
        <span className="figure text-[12px] text-[rgb(var(--c-text-muted))]">
          {earned.length} / {ACHIEVEMENTS.length}
        </span>
      </header>

      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {ACHIEVEMENTS.map((a) => {
          const hit = earnedIds.has(a.id);
          // `progress` is the single source of the numbers, so a locked badge cannot drift
          // from the predicate that unlocks it.
          const p = a.progress?.(s);
          /*
            WHEN it was earned, not just that it happened.

            An award with no date is indistinguishable from one handed out on login, which is
            precisely the "why do I already have this" reaction. A real timestamp is what makes
            it read as a record of something that occurred.
          */
          const when = hit ? unlockedAt[a.id] : null;
          const pct = p ? Math.max(0, Math.min(1, p.current / p.target)) * 100 : 0;
          return (
            <li
              key={a.id}
              className={`lift flex items-start gap-3 rounded-[var(--r-md)] border p-4 transition-all duration-200 ${
                hit
                  ? 'border-[rgb(var(--c-accent))]/40 bg-[rgb(var(--c-accent))]/[0.07]'
                  : 'border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-border))]/[0.025]'
              }`}
            >
              <span
                className={`grid h-9 w-9 shrink-0 place-items-center rounded-full border ${
                  hit
                    ? 'border-[rgb(var(--c-accent))]/50 bg-[rgb(var(--c-accent))]/[0.14]'
                    : 'border-[rgb(var(--c-border))]/14'
                }`}
              >
                {hit ? (
                  <Check size={15} className="text-[rgb(var(--c-accent))]" />
                ) : (
                  <Lock size={13} className="text-[rgb(var(--c-text-muted))]/70" />
                )}
              </span>

              <div className="min-w-0 flex-1">
                <p
                  className={`truncate text-[13.5px] font-semibold ${
                    hit ? 'text-[rgb(var(--c-text-primary))]' : 'text-[rgb(var(--c-text-muted))]'
                  }`}
                >
                  {t(a.name)}
                </p>
                {/* Earned: the measured number that earned it. Locked: the condition, in full. */}
                <p className="mt-0.5 text-[12px] leading-snug text-[rgb(var(--c-text-muted))]">
                  {hit && p ? `${fmt(p.current)} ${t(ACHIEVEMENT_UNITS[p.unit])}` : t(a.hint)}
                </p>
                {when && (
                  <p className="mt-1 text-[11px] text-[rgb(var(--c-text-muted))]/70">
                    {new Date(when).toLocaleDateString(undefined, {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric',
                    })}
                  </p>
                )}

                {!hit && p && (
                  /*
                    Progress toward the locked badge: the filled bar, the numbers, and the gap
                    in words. All three, because a bar alone cannot be read to a value and a
                    value alone does not show how much of the way there the user already is.
                  */
                  <div className="mt-2.5">
                    <div
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={p.target}
                      aria-valuenow={p.current}
                      aria-label={t(a.hint)}
                      className="h-1 w-full overflow-hidden rounded-full bg-[rgb(var(--c-border))]/15"
                    >
                      <div
                        className="h-full rounded-full bg-[rgb(var(--c-accent))]/85 transition-[width] duration-500"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="figure mt-1.5 flex items-baseline justify-between gap-2 text-[10.5px] text-[rgb(var(--c-text-muted))]">
                      <span>
                        {fmt(p.current)} / {p.target} {t(ACHIEVEMENT_UNITS[p.unit])}
                      </span>
                      <span>
                        {t(ACHIEVEMENT_GAPS[p.unit]).replace('{n}', fmt(gapOf(p)))}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {/*
        Stated rather than hidden. Progress lives in this browser, so a user who clears
        site data should know that is why their level went back to Bronze.
      */}
      <p className="mt-6 flex items-start gap-2 text-[11.5px] leading-relaxed text-[rgb(var(--c-text-muted))]/85">
        <Award size={12} className="mt-0.5 shrink-0" />
        {t(
          'Progress is stored in this browser. Clearing site data resets your level and achievements.',
        )}
      </p>
    </section>
  );
}
