/**
 * Minimal synthesised UI sound.
 *
 * No audio files: three short tones and one filtered-noise whoosh, all built from the Web
 * Audio API on the gesture that asks for them. That keeps the bundle empty and, more
 * importantly, keeps the sound design in one place - a hover, a commit and a success are
 * pitch relationships, not assets.
 *
 * Autoplay policy: a context created before any user gesture starts suspended, so
 * `primeUiAudio` is called from the portal's first pointer/key interaction. Calls that
 * arrive while suspended are not queued; the next gesture speaks.
 */

let context = null
let master = null
let noiseBuffer = null

function ensureContext() {
  if (typeof window === 'undefined') return null
  const AudioCtor = window.AudioContext || window.webkitAudioContext
  if (!AudioCtor) return null
  if (!context) {
    context = new AudioCtor()
    master = context.createGain()
    master.gain.value = 0.34
    master.connect(context.destination)
  }
  return context
}

/** Call from a click/pointerdown so the browser unlocks audio for the rest of the visit. */
export function primeUiAudio() {
  const ctx = ensureContext()
  if (!ctx) return
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})
}

function envelope(ctx, gainValue, duration, startAt = ctx.currentTime) {
  const gain = ctx.createGain()
  gain.gain.setValueAtTime(0.0001, startAt)
  gain.gain.exponentialRampToValueAtTime(gainValue, startAt + 0.008)
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration)
  gain.connect(master)
  return gain
}

function tone(ctx, { from, to, duration, gain, type = 'sine', delay = 0 }) {
  const at = ctx.currentTime + delay
  const osc = ctx.createOscillator()
  osc.type = type
  osc.frequency.setValueAtTime(from, at)
  osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), at + duration)
  osc.connect(envelope(ctx, gain, duration, at))
  osc.start(at)
  osc.stop(at + duration + 0.02)
}

function getNoise(ctx) {
  if (noiseBuffer) return noiseBuffer
  const length = Math.floor(ctx.sampleRate * 0.9)
  noiseBuffer = ctx.createBuffer(1, length, ctx.sampleRate)
  const data = noiseBuffer.getChannelData(0)
  for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1
  return noiseBuffer
}

/**
 * @param {'hover'|'click'|'success'|'whoosh'|'pluck'|'resolve'} kind
 */
export function playUiSound(kind = 'click') {
  const ctx = ensureContext()
  if (!ctx || ctx.state === 'closed') return
  /*
    Resume and PLAY in the same call. `primeUiAudio` resumes asynchronously, so the first
    sound of a visit (the portal's whoosh on keyboard Enter, or a click that creates the
    context) used to see `state === 'suspended'` and return silently. The nodes are scheduled
    against a frozen `currentTime`; they start as soon as the context resumes.
  */
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})

  if (kind === 'hover') {
    tone(ctx, { from: 760, to: 980, duration: 0.055, gain: 0.012 })
    return
  }

  if (kind === 'click') {
    tone(ctx, { from: 420, to: 240, duration: 0.09, gain: 0.035, type: 'triangle' })
    return
  }

  if (kind === 'success') {
    tone(ctx, { from: 520, to: 640, duration: 0.16, gain: 0.028 })
    tone(ctx, { from: 780, to: 980, duration: 0.24, gain: 0.022, delay: 0.06 })
    return
  }

  if (kind === 'pluck') {
    // Karplus-Strong plucked string: short noise burst fed through a delay-line feedback
    // filter. Sounds like a warm physical string, not a beep. Kept quiet so it is felt.
    try {
      const sr = ctx.sampleRate
      const dur = 1.1
      const len = Math.floor(sr * dur)
      const buf = ctx.createBuffer(2, len, sr)
      const base = 196 // G3 — low, warm, unobtrusive
      for (let ch = 0; ch < 2; ch += 1) {
        const freq = ch === 0 ? base : base * 1.5 // open fifth
        const period = Math.round(sr / freq)
        const out = buf.getChannelData(ch)
        const line = new Float32Array(period)
        for (let i = 0; i < period; i += 1) line[i] = Math.random() * 2 - 1
        let idx = 0
        for (let i = 0; i < len; i += 1) {
          const cur = line[idx]
          const next = line[(idx + 1) % period]
          const val = 0.996 * 0.5 * (cur + next)
          line[idx] = val
          out[i] = cur * Math.min(1, i / 32)
          idx = (idx + 1) % period
        }
      }
      const src = ctx.createBufferSource()
      src.buffer = buf
      const gain = ctx.createGain()
      gain.gain.setValueAtTime(0.0001, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.11, ctx.currentTime + 0.006)
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + dur)
      src.connect(gain)
      gain.connect(master)
      src.start()
      src.stop(ctx.currentTime + dur + 0.02)
    } catch {
      // Audio is purely atmospheric; never block entry on it.
    }
    return
  }

  if (kind === 'resolve') {
    tone(ctx, { from: 392, to: 392, duration: 0.5, gain: 0.024, type: 'sine' })
    tone(ctx, { from: 587.33, to: 587.33, duration: 0.55, gain: 0.02, type: 'sine', delay: 0.04 })
    tone(ctx, { from: 783.99, to: 784.5, duration: 0.65, gain: 0.015, type: 'sine', delay: 0.08 })
    return
  }

  if (kind === 'whoosh') {
    const at = ctx.currentTime
    const source = ctx.createBufferSource()
    source.buffer = getNoise(ctx)
    const band = ctx.createBiquadFilter()
    band.type = 'bandpass'
    band.Q.value = 0.85
    band.frequency.setValueAtTime(1350, at)
    band.frequency.exponentialRampToValueAtTime(180, at + 0.8)
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0.0001, at)
    gain.gain.exponentialRampToValueAtTime(0.075, at + 0.08)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.85)
    source.connect(band)
    band.connect(gain)
    gain.connect(master)
    source.start(at)
    source.stop(at + 0.9)
  }
}
