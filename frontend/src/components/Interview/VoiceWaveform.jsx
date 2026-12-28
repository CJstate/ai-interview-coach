import { useEffect, useRef } from 'react'

/**
 * VoiceWaveform - 麦克风开启时的动态波形（ChatGPT 那种）。
 *
 * WHY IT LOOKS LIKE THIS
 * ----------------------
 * 条形从中间向上下两侧生长，而不是从左下角往上堆。中轴对称是"声音"的写法：一个安静的人
 * 看到的是中间厚、两端薄的一条呼吸线，说话时它从中间鼓起来再回落 —— 不需要任何读数就
 * 知道麦克风在听、音量够不够。
 *
 * 两端短、中间长的包络（ENVELOPE）是刻意的：等高的条形无论怎么动都像均衡器，包络让它
 * 读起来像一个发声的物体。中间那几根才是真正"在动"的，边缘的只是坐镇。
 *
 * 历史样本按环形缓冲滚动，最新的在右边；一次采样只写一次
 * DOM，不经 React state。60fps 下每帧 27 个 style 写入是很小的事，但 27 次 setState
 * 不是 —— 这条线程上还有 MediaPipe 和视频解码。
 *
 * NO SIGNAL? THEN DON'T PRETEND
 * -----------------------------
 * 面试页和 Drill 页现在都给真实 RMS（`levelRef`，两侧的录音链路各自从 AnalyserNode 取），
 * 因为两页都自己握着麦克风。没有 `levelRef` 时的退路保留着：电平取自 transcript 的增量，
 * 也就是"有字进账"而不是声压 —— 这种波形只在调用方没有分析器时出现，写在这里比假装成
 * 声压好。
 *
 * 静音不等于死掉：基线在呼吸（一条缓慢行进的波），条与条之间有相位差。没有这层呼吸，
 * 候选人安静思考时屏幕下方就是一条直线，看起来像坏了。
 */

const BAR_COUNT = 27
/** 中轴对称的包络：中间 1.0，两端约 0.28。 */
const ENVELOPE = Array.from({ length: BAR_COUNT }, (_, i) => {
  const distance = Math.abs(i - (BAR_COUNT - 1) / 2) / ((BAR_COUNT - 1) / 2)
  return 0.28 + 0.72 * Math.cos((distance * Math.PI) / 2)
})

export default function VoiceWaveform({
  levelRef,
  text = '',
  active = false,
  className = '',
  compact = false,
}) {
  const barsRef = useRef([])
  const historyRef = useRef(new Array(BAR_COUNT).fill(0))
  const activityRef = useRef(0)
  const lastLenRef = useRef(0)
  const levelRefLatest = useRef(levelRef)
  levelRefLatest.current = levelRef

  // 没有 levelRef 时，把 transcript 的增量当作"识别活动"。
  useEffect(() => {
    if (levelRefLatest.current) return
    const len = (text || '').length
    const grown = Math.max(0, len - lastLenRef.current)
    lastLenRef.current = len
    if (grown > 0) activityRef.current = Math.min(1, grown / 12)
  }, [text])

  useEffect(() => {
    if (!active) return undefined

    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    const paint = (history, time, breathing) => {
      for (let i = 0; i < BAR_COUNT; i += 1) {
        const bar = barsRef.current[i]
        if (!bar) continue
        // 最新样本在最右：整条读起来像一台从左往右记录的仪器。
        const sample = history[BAR_COUNT - 1 - i] || 0
        const idle = breathing ? 0.1 + 0.07 * Math.sin(time / 620 + i * 0.42) : 0
        const energy = Math.max(sample, idle)
        const current = Number.parseFloat(bar.dataset.h || '0')
        // 上升快、下降慢：电平仪显得跟手，而不像在抖。
        const next = energy > current ? current + (energy - current) * 0.5 : current * 0.86
        bar.dataset.h = String(next)
        // Compact sits inside the recording pill: same envelope, a shorter throw, so the bars
        // stay inside the capsule instead of being squashed by a CSS transform (which merged
        // the metaball blobs into one smear).
        const half = ENVELOPE[i] * (compact ? 2 + next * 13 : 3 + next * 27)
        // 中轴对称：一根条从中心线上下各长一半。
        bar.style.height = `${half * 2}px`
        bar.style.opacity = String(0.32 + next * 0.68)
      }
    }

    if (reduced) {
      // 减动效下不启动循环：条形停在基线，听没听由别的指示承担。
      paint(historyRef.current, 0, false)
      return undefined
    }

    let rafId = 0
    const step = (now) => {
      rafId = window.requestAnimationFrame(step)
      const history = historyRef.current
      const live = levelRefLatest.current ? levelRefLatest.current.current || 0 : activityRef.current
      if (!levelRefLatest.current) activityRef.current = 0 // 取走即清零，没有新字自然衰减
      history.push(Math.max(0, Math.min(1, live)))
      history.shift()
      paint(history, now, true)
    }

    rafId = window.requestAnimationFrame(step)
    return () => {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
  }, [active, compact])

  return (
    <span
      /* `metaball-wave` runs blur + high contrast on the row (see design-system.css).
         Adjacent bars fuse at their bases and separate at their peaks, so the waveform
         reads as one viscous body instead of 27 independent equaliser sticks. The filter
         is removed under prefers-reduced-motion, where the bars stay crisp. */
      className={`metaball-wave flex items-center justify-center gap-[2px] ${className}`}
      style={{
        height: compact ? 30 : 60,
        color: 'rgb(var(--c-primary))',
      }}
      aria-hidden="true"
    >
      {Array.from({ length: BAR_COUNT }).map((_, i) => (
        <span
          key={i}
          ref={(el) => {
            barsRef.current[i] = el
          }}
          data-h="0"
          className="w-[3.5px] rounded-full bg-current"
          style={{ height: 6, opacity: 0.32 }}
        />
      ))}
    </span>
  )
}
