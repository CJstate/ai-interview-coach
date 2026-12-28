import { useMemo } from 'react'
import { Trophy, Zap, Flame } from 'lucide-react'
import { levelFor, levelProgress, rankColor } from '../../utils/achievements'
import { useVisualPalette } from '../../utils/visualPalette'

/**
 * Level badge with a progress ring.
 *
 * WHY A RING AND NOT A BAR
 * A horizontal bar is unreadable at the size this lives in the sidebar. A ring encodes the
 * same value as an angle, which is legible from a 28px circle - and it doubles as the level
 * glyph, so the component costs one element instead of two.
 *
 * The ring is drawn with `conic-gradient` rather than SVG: it is one background image, no
 * extra DOM, and it animates by transitioning the gradient stop rather than by repainting
 * paths.
 *
 * @param {number} count completed sessions
 * @param {boolean} compact icon-only, for the collapsed sidebar
 */
export default function LevelBadge({ xp = 0, compact = false, rail = false }) {
  const palette = useVisualPalette()
  const level = useMemo(() => levelFor(xp), [xp]);

  const { to, ratio } = useMemo(() => levelProgress(xp), [xp]);

  // `rail` is the sidebar's icon slot: 18px, exactly the size of the lucide icons beside it.
  // The previous 40px compact ring started at the same left padding but centred 11px to the
  // right, so Rank looked like a second, misaligned column rather than part of the rail.
  // `compact` stays at 40px for any wider badge use.
  const RING = rail ? 7 : compact ? 16 : 26;
  const BOX = rail ? 18 : RING * 2 + 8;
  const CIRC = 2 * Math.PI * RING;

  /*
    Rank hue for THIS theme. Silver, Gold and Platinum are light neons - 1.82:1, 1.67:1 and
    1.41:1 against a white panel, i.e. invisible on the light theme. The ladder carries a
    second, darker value per rank so the ring is legible on both surfaces.
  */
  const tone = rankColor(level, palette.isDark);

  return (
    <div
      className={`flex items-center gap-3 ${compact || rail ? '' : 'rounded-[var(--r-md)] border border-[rgb(var(--c-border))]/14 bg-[rgb(var(--c-border))]/[0.035] px-3 py-2.5'}`}
      title={
        to
          ? `${level.name} - ${to.min - xp} XP to ${to.name}`
          : `${level.name} - top rank reached`
      }
    >
      <div className="relative shrink-0" style={{ width: BOX, height: BOX }}>
        {/* Track */}
        <svg width={BOX} height={BOX} className="-rotate-90" aria-hidden="true">
          <circle
            cx={BOX / 2}
            cy={BOX / 2}
            r={RING}
            fill="none"
            stroke="rgb(var(--c-border) / 0.18)"
            strokeWidth={rail ? 2 : 3}
          />
          <circle
            cx={BOX / 2}
            cy={BOX / 2}
            r={RING}
            fill="none"
            stroke={tone}
            strokeWidth={rail ? 2 : 3}
            strokeLinecap="round"
            strokeDasharray={CIRC}
            strokeDashoffset={CIRC * (1 - ratio)}
            style={{ transition: 'stroke-dashoffset 700ms cubic-bezier(0.22,1,0.36,1)' }}
          />
        </svg>
        <Trophy
          size={rail ? 8 : compact ? 12 : 15}
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
          style={{ color: tone }}
          aria-hidden="true"
        />
      </div>

      {/* The rail is an 18px icon slot. The level name and XP block are wider than the whole
          collapsed capsule, so they used to spill out under it as a stray "0". The sidebar
          row supplies its own "Rank" label on hover; the badge only draws the ring. */}
      {!compact && !rail && (
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold leading-tight text-[rgb(var(--c-text-primary))]">
            {level.name}
          </p>
          <p className="mt-0.5 flex items-center gap-1 text-[11px] text-[rgb(var(--c-text-muted))]">
            {/* XP is always shown, including at 0. A badge that hides its own number leaves the
                user unable to tell "no progress yet" from "broken". */}
            <span className="figure shrink-0 font-semibold">{xp} XP</span>
            {to ? (
              <>
                <Zap size={10} className="shrink-0" />
                <span className="truncate">
                  {Math.max(0, to.min - xp)} to {to.name}
                </span>
              </>
            ) : (
              <span>Top rank</span>
            )}
          </p>
        </div>
      )}
    </div>
  )
}

/**
 * Streak chip.
 *
 * Rendered only at streak >= 1. A "0 day streak" chip is a small daily punishment for
 * opening the app on the wrong day, which is the wrong thing to reward.
 */
export function StreakChip({ streak = 0 }) {
  if (streak < 1) return null;
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border border-[rgb(var(--c-warning))]/35 bg-[rgb(var(--c-warning))]/[0.10] px-2.5 py-1 text-[11px] font-semibold text-[rgb(var(--c-warning))]"
      title={`${streak} consecutive day${streak === 1 ? '' : 's'} with a completed interview`}
    >
      <Flame size={11} />
      {streak}d
    </span>
  );
}