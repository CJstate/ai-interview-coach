import { Eye, EyeOff } from 'lucide-react'
import { VISION_WEIGHTS } from '../../utils/eyeContactCalculator'

const DIMENSIONS = [
  { key: 'eyeContact', label: 'Eye contact', weight: VISION_WEIGHTS.eyeContact, threshold: 60 },
  { key: 'headStability', label: 'Head stability', weight: VISION_WEIGHTS.headStability, threshold: 60 },
  { key: 'facialEngagement', label: 'Engagement', weight: VISION_WEIGHTS.facialEngagement, threshold: 50 },
  { key: 'composure', label: 'Composure', weight: VISION_WEIGHTS.composure, threshold: 50 },
]

const clampScore = (value) =>
  Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null

/**
 * Compact live vision strip rendered below the camera frame (never over it).
 * Pure presentation — values are pushed in once a second by InterviewSession.
 */
export default function VisionScoreHUD({
  scores,
  eyesClosed = false,
  eyesClosedWarning = false,
  earValue = null,
  visible = true,
}) {
  if (!visible) return null

  const warn = eyesClosedWarning
  const visionValue = clampScore(scores?.vision)

  return (
    <div className="mt-2 shrink-0 rounded-[10px] border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-secondary))] px-3 py-2">
      <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-5 sm:items-center">
        <div className="col-span-2 flex items-baseline justify-between gap-2 sm:col-span-1 sm:block sm:border-r sm:border-[rgb(var(--c-border))]/10 sm:pr-3">
          <span className="text-[11px] font-medium text-[rgb(var(--c-text-muted))]">Vision score</span>
          <span className="font-mono text-[16px] font-semibold tabular-nums text-[rgb(var(--c-primary))]">
            {visionValue === null ? '—' : Math.round(visionValue)}
          </span>
        </div>

        {DIMENSIONS.map((dim) => {
          const value = clampScore(scores?.[dim.key])
          const below = value !== null && value < dim.threshold
          return (
            <div key={dim.key} title={`${dim.label} · ${Math.round(dim.weight * 100)}% weight`}>
              <div className="flex items-baseline justify-between gap-1 text-[10.5px]">
                <span className="truncate text-[rgb(var(--c-text-muted))]">{dim.label}</span>
                <span className={`font-mono font-semibold tabular-nums ${below ? 'text-[rgb(var(--c-warning))]' : 'text-[rgb(var(--c-text-primary))]'}`}>
                  {value === null ? '—' : Math.round(value)}
                </span>
              </div>
              <div className="mt-1 h-1 overflow-hidden rounded-full bg-[rgb(var(--c-text-primary))]/[0.07]">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${below ? 'bg-[rgb(var(--c-warning))]' : 'bg-[rgb(var(--c-primary))]'}`}
                  style={{ width: `${value ?? 0}%` }}
                />
              </div>
            </div>
          )
        })}
      </div>

      {warn && (
        <div className="mt-1.5 flex items-center gap-1.5 text-[10.5px] font-medium text-[rgb(var(--c-warning))]">
          {eyesClosed ? <EyeOff size={11} /> : <Eye size={11} />}
          Open your eyes {earValue != null ? `(EAR ${earValue.toFixed(2)})` : ''}
        </div>
      )}
    </div>
  )
}
