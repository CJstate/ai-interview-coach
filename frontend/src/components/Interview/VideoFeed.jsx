import { Clock, ScanFace, Eye, Loader2, AlertTriangle } from 'lucide-react'
import { GAZE_DIRECTIONS } from '../../utils/eyeContactCalculator'

const AUDIO_BARS = [0.06, 0.13, 0.22, 0.34, 0.5]

export default function VideoFeed({
  videoRef,
  canvasRef,
  faceDetected,
  isLookingAtCamera,
  overlay,
  eyeContactPercentage,
  elapsedTime,
  gazeDirection,
  gazeConfidence,
  visionStatus = 'idle',
  visionError = null,
  cameraError = null,
  audioLevel = 0,
}) {
  const formatTime = (seconds) => {
    const hrs = Math.floor(seconds / 3600)
    const mins = Math.floor((seconds % 3600) / 60)
    const secs = seconds % 60
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-[10px] border border-[rgb(var(--c-border))]/12 bg-black lg:aspect-auto lg:min-h-0 lg:flex-1">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className="h-full w-full scale-x-[-1] object-contain"
        />
        <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />

        {/* Top bar: LIVE on the left, recording timer pill centred in its own column, face status on the right.
            A 3-column grid keeps the timer pill on the EXACT same horizontal line as the badges and
            guarantees the centre column can never overlap either badge at any width. */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-30 grid grid-cols-[1fr_auto_1fr] items-center gap-2 p-3">
          <span className="flex w-fit items-center gap-1.5 rounded bg-black/55 px-2 py-1 font-mono text-[10px] font-medium text-white/85 backdrop-blur-sm">
            <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
            LIVE
          </span>

          <div className="flex min-w-0 items-center justify-center">{overlay}</div>

          <span
            className={`flex items-center gap-1.5 justify-self-end rounded px-2 py-1 text-[10.5px] font-medium backdrop-blur-sm ${
              visionStatus === 'loading'
                ? 'bg-black/60 text-white/80'
                : visionStatus === 'failed' || !faceDetected
                  ? 'bg-red-950/75 text-red-200'
                  : 'bg-emerald-950/75 text-emerald-200'
            }`}
          >
            <ScanFace size={12} />
            {visionStatus === 'loading'
              ? 'Loading vision model…'
              : visionStatus === 'failed'
                ? 'Vision unavailable'
                : faceDetected
                  ? isLookingAtCamera ? 'Eye contact' : 'Looking away'
                  : 'No face in frame'}
          </span>
        </div>

        {cameraError && (
          <div className="absolute inset-x-0 top-1/2 z-20 -translate-y-1/2 px-6">
            <div className="mx-auto max-w-md rounded-lg border border-red-500/30 bg-[rgb(var(--c-bg-secondary))]/95 p-4 text-center">
              <div className="mb-1.5 flex items-center justify-center gap-2 text-[rgb(var(--c-danger))]">
                <AlertTriangle size={15} />
                <span className="text-xs font-semibold">Camera unavailable</span>
              </div>
              <p className="break-words text-xs text-[rgb(var(--c-text-secondary))]">{cameraError}</p>
              <p className="mt-2 text-[11px] text-[rgb(var(--c-text-muted))]">
                Close other apps using the camera, allow permission, then reload.
              </p>
            </div>
          </div>
        )}

        {visionStatus === 'failed' && (
          <div className="absolute inset-x-0 bottom-14 z-20 px-4">
            <div className="mx-auto max-w-md rounded-lg border border-[rgb(var(--c-warning))]/30 bg-[rgb(var(--c-bg-secondary))]/95 px-3.5 py-2.5 text-center">
              <p className="text-[11.5px] font-medium text-[rgb(var(--c-text-primary))]">
                Face tracking failed to start — video & audio still work, eye-contact score is off.
              </p>
              {visionError && <p className="mt-1 break-words font-mono text-[10px] text-[rgb(var(--c-danger))]">{visionError}</p>}
            </div>
          </div>
        )}

        {visionStatus === 'loading' && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/45">
            <div className="flex items-center gap-2.5 rounded-lg border border-white/10 bg-black/70 px-4 py-2.5 text-xs text-white/85">
              <Loader2 size={14} className="animate-spin text-[rgb(var(--c-primary))]" />
              Loading face model…
            </div>
          </div>
        )}

        {/* Bottom metric strip */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 flex items-center justify-between gap-2 bg-gradient-to-t from-black/75 to-transparent px-3 pb-2.5 pt-8 text-white">
          <div className="flex flex-wrap items-center gap-3 text-[11px]">
            <span className="flex items-center gap-1.5 font-mono text-[12px] tabular-nums text-white/90">
              <Clock size={12} className="opacity-65" />
              {formatTime(elapsedTime)}
            </span>

            {faceDetected && (
              <span className="flex items-center gap-1.5">
                <span className="text-white/55">Eye contact</span>
                <strong className={eyeContactPercentage > 70 ? 'text-emerald-300' : 'text-amber-300'}>
                  {eyeContactPercentage}%
                </strong>
              </span>
            )}

            {faceDetected && gazeDirection && (
              <span className="hidden items-center gap-1.5 sm:flex" title={`Gaze confidence ${Math.round(gazeConfidence * 100)}%`}>
                <Eye
                  size={12}
                  className={
                    gazeDirection === GAZE_DIRECTIONS.CENTER
                      ? 'text-emerald-300'
                      : gazeDirection === GAZE_DIRECTIONS.AWAY
                        ? 'text-red-300'
                        : 'text-amber-300'
                  }
                />
                <span className="text-white/80">{gazeDirection.replace('-', ' ')}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[10px] text-white/55">Mic</span>
            <div className="flex h-4 items-end gap-0.5" aria-label="Microphone level">
              {AUDIO_BARS.map((threshold, index) => {
                const lit = audioLevel >= threshold
                const partial = !lit && audioLevel >= AUDIO_BARS[index - 1]
                return (
                  <div
                    key={threshold}
                    className={`w-1 rounded-sm transition-[height,background-color] duration-75 ${
                      lit ? 'bg-emerald-400' : partial ? 'bg-emerald-400/50' : 'bg-white/25'
                    }`}
                    style={{ height: `${(lit || partial ? 100 : 30) * (0.55 + index * 0.11)}%` }}
                  />
                )
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
