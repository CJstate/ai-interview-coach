import {
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadarChart,
  ResponsiveContainer,
  Tooltip,
} from 'recharts'
import { useLanguage } from '../../contexts/LanguageContext'
import { useVisualPalette } from '../../utils/visualPalette'

/**
 * The five-dimension radar.
 *
 * WHY A RADAR AND NOT FIVE BARS
 * -----------------------------
 * The five dimensions are not independent readings; they describe a SHAPE. A candidate with
 * 90 content and 40 vision is a different interviewee from one with 65 / 65, and a bar chart
 * makes you hold five numbers in your head to see that. A radar draws the shape directly -
 * a leaning polygon is legible before you have read a single axis.
 *
 * The cost is that a radar is bad at exact values, which is why the axis labels carry their
 * own numbers: the polygon is the impression, the labels are the data.
 *
 * NOT MEASURED IS NOT ZERO
 * ------------------------
 * A dimension nobody measured (no camera -> no vision, a silent session -> no audio) draws at
 * zero, because a radar has no way to omit an axis - but it is labelled `—` rather than `0`,
 * and listed underneath as unmeasured. Drawing it as a zero would read as a judgement on the
 * candidate, which is exactly the failure the report already had to fix once for `vision_score`.
 *
 * Colours come from `useVisualPalette`, the same mirrored-token module the WebGL scenes use:
 * SVG `fill` cannot read `rgb(var(--c-*))` reliably as a presentation attribute, and hardcoding
 * a hex here is how the orb ended up neon orange on white paper.
 */
/*
  Labels are short on purpose. A radar axis label is drawn OUTSIDE the polygon, in a band
  the chart only owns if `outerRadius` leaves room for it; "Visual delivery" in that band
  was clipped to "Visual deli...". "Delivery" says the same thing in one word, and the
  numeric list below still carries the full Chinese hint.
*/
export const RADAR_AXES = [
  { key: 'content', label: 'Content', hint: '内容逻辑' },
  { key: 'vision', label: 'Delivery', hint: '视觉表现' },
  { key: 'audio', label: 'Speech fluency', hint: '语音流畅度' },
  { key: 'structure', label: 'STAR structure', hint: 'STAR 结构' },
  { key: 'confidence', label: 'Confidence', hint: '自信度' },
]

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v)

/*
  WHY AN AXIS IS BLANK, IN WORDS.

  "Not measured: Visual delivery" leaves the reader guessing whether the camera failed, the
  analysis failed, or they simply scored nothing - and next to a mostly-empty radar that
  ambiguity reads as a hole in the report. Each axis gets the honest reason instead. The
  wording stays deliberately causal-neutral ("no score was produced", not "you had no
  content") because a null can come from either a missing signal or a failed scorer.
*/
const UNMEASURED_REASON = {
  content: 'No content score was produced for this session.',
  vision: 'No visual signal was measured (camera unavailable or no face in frame).',
  audio: 'No speech-timing data was captured, so fluency could not be scored.',
  structure: 'STAR structure was not assessed for this session.',
  confidence: 'There was not enough delivery data to estimate confidence.',
}

/**
 * Custom vertex. Recharts' default dot is a flat 3px circle that disappears against the
 * polygon fill. This one is a bone core inside a violet halo: the active value is legible
 * at a glance, and the halo is the same material language as the rest of the report.
 */
function RadarDot({ cx, cy, index }) {
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null
  return (
    <g key={`radar-dot-${index}`}>
      <circle cx={cx} cy={cy} r={8} fill="rgb(138 108 255 / 0.14)" />
      <circle
        cx={cx}
        cy={cy}
        r={3.4}
        fill="#f5f2ec"
        stroke="rgb(138 108 255)"
        strokeWidth={1.5}
      />
    </g>
  )
}

/**
 * Liquid-glass tooltip. Recharts' default is a white box with a border - the one element on
 * the report that ignores the theme entirely. `content` replaces it wholesale; the inline
 * styles are unavoidable here because the tooltip is rendered in a portal outside the
 * component's Tailwind scope.
 */
function RadarTooltip({ active, payload, t }) {
  if (!active || !payload?.length) return null
  const datum = payload[0]?.payload
  if (!datum) return null
  return (
    <div
      className="liquid-glass rounded-xl px-3.5 py-2.5 text-left shadow-2xl"
      style={{ minWidth: 132 }}
    >
      <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[rgb(var(--c-text-muted))]">
        {datum.axis}
      </p>
      <p className="mt-1 flex items-baseline gap-1.5">
        <span className="figure text-[22px] leading-none text-[rgb(var(--c-text-primary))]">
          {datum.measured ? Math.round(datum.value) : '—'}
        </span>
        <span className="text-[11px] text-[rgb(var(--c-text-muted))]">
          {datum.measured ? '/ 100' : t('Not measured')}
        </span>
      </p>
    </div>
  )
}

export default function DimensionRadar({ dimensions, className = '', note }) {
  const { t } = useLanguage()
  const palette = useVisualPalette()

  // Reads both shapes the payload can arrive in: the explicit `{content, vision, ...}` object
  // the analysis returns, and a plain `{ dimensions }` wrapper.
  const source = dimensions?.dimensions || dimensions || {}
  const unmeasured = RADAR_AXES.filter((axis) => !isNumber(source[axis.key]))

  const data = RADAR_AXES.map((axis) => ({
    axis: t(axis.label),
    // Clamped: a model that answers 105 would otherwise draw outside the 0-100 ring.
    value: isNumber(source[axis.key])
      ? Math.max(0, Math.min(100, source[axis.key]))
      : 0,
    measured: isNumber(source[axis.key]),
  }))

  const line = palette.isDark ? palette.score.accent : palette.score.high
  const grid = palette.isDark ? 'rgba(255,255,255,0.16)' : 'rgba(15,23,42,0.14)'
  const tick = palette.isDark ? 'rgba(233,236,245,0.78)' : 'rgba(15,23,42,0.72)'

  return (
    <div className={className}>
      <div className="radar-draw h-[300px] w-full sm:h-[340px]">
        <ResponsiveContainer width="100%" height="100%">
          {/*
            `margin` reserves the label band, and 68% (down from 72%) leaves room for the
            longest axis label inside the 300-340px box. Without both, labels overflow the
            SVG and get cut at the edge rather than wrapped.
          */}
          <RadarChart
            data={data}
            outerRadius="68%"
            margin={{ top: 16, right: 30, bottom: 8, left: 30 }}
          >
            <PolarGrid stroke={grid} strokeDasharray="2 4" />
            <PolarAngleAxis
              dataKey="axis"
              tick={{ fill: tick, fontSize: 12 }}
              tickLine={false}
            />
            {/*
              The scale is FIXED at 0-100 and hidden. An auto-scaled radar redraws the same
              performance as a different shape depending on the session's range, which turns
              the one thing this chart is good at - comparison - into a lie.
            */}
            <PolarRadiusAxis domain={[0, 100]} tick={false} axisLine={false} />
            <Radar
              dataKey="value"
              stroke={line}
              strokeWidth={2}
              fill={line}
              fillOpacity={0.22}
              dot={<RadarDot />}
              isAnimationActive={false}
            />
            <Tooltip
              content={<RadarTooltip t={t} />}
              cursor={{ stroke: line, strokeOpacity: 0.25, strokeDasharray: '3 4' }}
              wrapperStyle={{ outline: 'none' }}
            />
          </RadarChart>
        </ResponsiveContainer>
      </div>

      {/* The exact numbers. The polygon is the impression; these are the data. */}
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-3">
        {RADAR_AXES.map((axis) => {
          const value = source[axis.key]
          return (
            <div key={axis.key} className="flex items-baseline justify-between gap-2">
              <dt className="truncate text-[11.5px] text-[rgb(var(--c-text-secondary))]">
                {t(axis.label)}
              </dt>
              <dd className="tabular font-mono text-[12.5px] text-[rgb(var(--c-text-primary))]">
                {isNumber(value) ? Math.round(value) : '—'}
              </dd>
            </div>
          )
        })}
      </dl>

      {unmeasured.length > 0 && (
        <div className="mt-4 space-y-1.5 border-t border-[rgb(var(--c-border))]/12 pt-3.5">
          <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[rgb(var(--c-text-muted))]">
            {t('Not measured this session')}
          </p>
          <ul className="space-y-1">
            {unmeasured.map((axis) => (
              <li
                key={axis.key}
                className="min-h-[35px] text-[11px] leading-relaxed text-[rgb(var(--c-text-muted))]"
              >
                <span className="text-[rgb(var(--c-text-secondary))]">{t(axis.label)}</span>
                {' — '}
                {t(UNMEASURED_REASON[axis.key])}
              </li>
            ))}
          </ul>
        </div>
      )}

      {note && (
        <p className="mt-3 min-h-[36px] text-[11px] leading-relaxed text-[rgb(var(--c-text-muted))]">
          {note}
        </p>
      )}
    </div>
  )
}
