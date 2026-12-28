import { useEffect, useRef, useState } from 'react'
import { useLanguage } from '../../contexts/LanguageContext'
import { playUiSound } from '../../utils/uiSound'

/**
 * "Resonant Chord" — entry transition into the interview room.
 *
 *  1. Inhale (p 0 → 0.5): the page you just clicked collapses column by column
 *     into a single glowing string (centre first, edges chasing in a wave),
 *     with mipmap-averaged blur and brightness compression.
 *  2. Resonance (p 0.12 → 0.95): 1x / 2x / 5x standing-wave harmonics ring on
 *     the chord with a white-hot core, three exponential halos, slight RGB
 *     dispersion, and fine voiceprint ticks riding the envelope. Move your
 *     cursor across it to pluck it; a Karplus-Strong pluck sounds softly.
 *  3. Parting (p 0.47 → 1): the real InterviewSession mounts and unclips along
 *     the exact curve of the string (`roomRef`), so the room emerges directly
 *     out of the vibrating light — zero hard cut, and camera / TTS / timers
 *     start at the moment it appears.
 */

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D tA;
uniform float uHasTex;
uniform float uP;
uniform float uAspect;
uniform vec3 uTint;
uniform vec3 uBg;
uniform vec3 uPluck;

float io(float t) {
  t = clamp(t, 0.0, 1.0);
  return t < 0.5 ? 16.0 * t * t * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 5.0) * 0.5;
}

float ramp(float a, float b, float x) { return smoothstep(a, b, x); }

float sA(float x, float q) {
  float d = abs(x - 0.5) * 2.0;
  float k = io((q - 0.01 - 0.14 * d - 0.008 * sin(x * 40.0)) / 0.30);
  return mix(1.0, 0.0018, k);
}

float disp(float x, float q) {
  float a = ramp(0.10, 0.36, q) * (1.0 - ramp(0.58, 0.95, q));
  float t = q * 16.0;
  float wave = a * (
    0.056 * sin(3.14159 * x) * cos(t * 1.0) +
    0.032 * sin(6.28318 * x + 0.4) * cos(t * 1.85 + 0.6) +
    0.015 * sin(15.7079 * x) * cos(t * 3.1)
  );
  float d = (x - uPluck.x) / 0.085;
  return wave + exp(-d * d) * uPluck.y;
}

vec3 texA(float x, float y, float lod) {
  if (uHasTex < 0.5) return uBg;
  return texture2D(tA, vec2(clamp(x, 0.001, 0.999), clamp(y, 0.001, 0.999)), lod).rgb;
}

void main() {
  float x = vUv.x;
  float p = uP;
  float pxUv = 1.0 / 900.0;
  float y1 = 0.5 + disp(x, p);

  vec3 rgb = uBg;

  // Residual page smear is fully gone by p = 0.45, before the seam opens at 0.47.
  if (p < 0.47) {
    vec3 sumC = vec3(0.0);
    float covSum = 0.0;
    for (int i = 0; i < 6; i++) {
      float q = max(0.0, p - 0.018 * (float(i) / 5.0));
      float s = sA(x, q);
      float pull = 1.0 - ramp(0.4, 1.0, s);
      float yc = mix(0.5, 0.5 + disp(x, q), pull);
      float y = (vUv.y - yc) / max(s, 0.0018) + 0.5;
      float cov = clamp((min(y, 1.0 - y) * s) / pxUv + 0.5, 0.0, 1.0);
      float m = 1.0 / max(s, 0.0018);
      float lod = clamp(log2(m * 0.004), 0.0, 6.0);
      vec3 c = texA(x, y, lod);
      float gain = 1.0 + 1.4 * pow(1.0 - s, 6.0);
      sumC += c * gain * cov;
      covSum += cov;
    }
    vec3 avgC = covSum > 0.0001 ? sumC / covSum : uBg;
    float cover = clamp(covSum / 6.0, 0.0, 1.0) * (1.0 - ramp(0.34, 0.45, p));
    rgb = mix(uBg, avgC, cover);
  }

  float hold = ramp(0.14, 0.34, p) * (1.0 - ramp(0.62, 0.97, p));
  vec3 glow = vec3(0.0);
  float alpha = 1.0;
  if (hold > 0.001) {
    float slope = (disp(x + 0.002, p) - disp(x - 0.002, p)) / 0.004 / uAspect;
    float dy = abs(vUv.y - y1) / sqrt(1.0 + slope * slope);

    float w = mix(0.0040, 0.0013, ramp(0.2, 0.45, p));
    float core = 1.0 - ramp(w * 0.55, w * 0.55 + pxUv * 1.3, dy);
    float h1 = exp(-dy * 105.0) * 0.55;
    float h2 = exp(-dy * 24.0) * 0.18;
    float h3 = exp(-dy * 5.5) * 0.055;
    float shimmer = 0.92 + 0.08 * sin(x * 26.0 - p * 70.0) * sin(x * 7.0 + p * 33.0);

    float energy = min(abs(disp(x, p)) * 30.0, 1.0);
    float fringe = exp(-dy * 30.0) * 0.06 * energy;

    // Fine voiceprint ticks only while the string is ringing, gone before it parts.
    float tickMask = 1.0 - ramp(0.04, 0.10, abs(fract(x * 88.0) - 0.5));
    float tickLen = 0.0022 + energy * 0.018;
    float tickBand = (1.0 - step(tickLen, dy)) * step(w * 1.5, dy);
    float ticks = tickMask * tickBand * exp(-dy * 34.0) * 0.34
      * ramp(0.20, 0.34, p) * (1.0 - ramp(0.38, 0.47, p));

    vec3 haloCol = mix(uTint, vec3(0.82, 0.90, 1.0), 0.32);
    float sheet = exp(-dy * 22.0) * 0.10 * ramp(0.47, 0.56, p);
    glow = (haloCol * (h1 + h2 + h3 + sheet) * shimmer + vec3(0.96, 0.98, 1.0) * core * 1.5 + haloCol * ticks) * hold;
    glow.r += fringe * hold;
    glow.b += fringe * 2.2 * hold;
    alpha = clamp(core + h1 * 0.75 + h2 * 0.3 + sheet * 1.4, 0.0, 1.0) * hold;
  }

  if (p < 0.47) {
    // Opaque inhale curtain; room clip area is still zero at the 0.47 handoff.
    gl_FragColor = vec4(min(rgb + glow, vec3(1.0)), 1.0);
  } else {
    // Premultiplied light overlay above the parting room (CSS bg matches uBg).
    gl_FragColor = vec4(min(glow, vec3(1.0)), alpha);
  }
}
`

function compile(gl, type, src) {
  const s = gl.createShader(type)
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s)
    return null
  }
  return s
}

export default function InterviewEntry({ snapshot, roomRef, onRevealStart, onComplete, onCancel }) {
  const { t } = useLanguage()
  const canvasRef = useRef(null)
  const doneRef = useRef(false)
  const revealCalledRef = useRef(false)
  const timersRef = useRef([])
  const [hintVisible, setHintVisible] = useState(true)
  const [skipping, setSkipping] = useState(false)

  const finish = (fast = false) => {
    if (doneRef.current) return
    doneRef.current = true
    timersRef.current.forEach(clearTimeout)

    if (!revealCalledRef.current) {
      revealCalledRef.current = true
      onRevealStart?.()
    }
    if (roomRef?.current) roomRef.current.style.clipPath = 'none'

    if (fast) {
      playUiSound('resolve')
      setSkipping(true)
      const timer = setTimeout(() => onComplete?.(), 180)
      timersRef.current = [timer]
      return
    }
    onComplete?.()
  }

  useEffect(() => {
    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    if (reduced) {
      const timer = setTimeout(() => finish(true), 100)
      timersRef.current = [timer]
      return () => clearTimeout(timer)
    }

    const canvas = canvasRef.current
    const gl = canvas.getContext('webgl', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
    })

    let raf = 0
    let cleanupGL = () => {}

    const onKey = (e) => {
      if (e.key === 'Escape') onCancel?.()
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        finish(true)
      }
    }
    window.addEventListener('keydown', onKey)

    const fallbackToRoom = (ms) => {
      if (!revealCalledRef.current) {
        revealCalledRef.current = true
        onRevealStart?.()
      }
      if (roomRef?.current) roomRef.current.style.clipPath = 'none'
      setSkipping(true)
      const timer = setTimeout(() => finish(false), ms)
      timersRef.current = [timer]
    }

    if (!gl) {
      fallbackToRoom(120)
      return () => {
        window.removeEventListener('keydown', onKey)
        timersRef.current.forEach(clearTimeout)
      }
    }

    const vs = compile(gl, gl.VERTEX_SHADER, VERT)
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG)
    let prog = null
    if (vs && fs) {
      prog = gl.createProgram()
      gl.attachShader(prog, vs)
      gl.attachShader(prog, fs)
      gl.linkProgram(prog)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) prog = null
    }
    if (!prog) {
      fallbackToRoom(120)
      return () => {
        window.removeEventListener('keydown', onKey)
        timersRef.current.forEach(clearTimeout)
      }
    }

    gl.useProgram(prog)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

    const buf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    )
    const loc = gl.getAttribLocation(prog, 'aPos')
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)

    const tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([11, 14, 20, 255]))

    const isLight = document.documentElement.getAttribute('data-theme') === 'light'
    const bgCol = isLight ? [0.957, 0.961, 0.973] : [0.043, 0.055, 0.078]

    let hasTex = false
    let cancelledTex = false
    const applySnapshot = (source) => {
      if (cancelledTex) return
      const pot = document.createElement('canvas')
      pot.width = 1024
      pot.height = 1024
      pot.getContext('2d').drawImage(source, 0, 0, 1024, 1024)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pot)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      gl.generateMipmap(gl.TEXTURE_2D)
      hasTex = true
    }
    if (snapshot) {
      if (typeof snapshot === 'string') {
        const img = new Image()
        img.onload = () => applySnapshot(img)
        img.src = snapshot
      } else {
        applySnapshot(snapshot)
      }
    }

    const uP = gl.getUniformLocation(prog, 'uP')
    const uAspect = gl.getUniformLocation(prog, 'uAspect')
    const uTint = gl.getUniformLocation(prog, 'uTint')
    const uBg = gl.getUniformLocation(prog, 'uBg')
    const uHasTex = gl.getUniformLocation(prog, 'uHasTex')
    const uPluck = gl.getUniformLocation(prog, 'uPluck')

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
      canvas.width = Math.round(canvas.clientWidth * dpr) || Math.round(window.innerWidth * dpr)
      canvas.height = Math.round(canvas.clientHeight * dpr) || Math.round(window.innerHeight * dpr)
      gl.viewport(0, 0, canvas.width, canvas.height)
    }
    resize()
    window.addEventListener('resize', resize)

    let pointerX = 0.5
    let pullUv = 0
    let pullVel = 0
    let lastPluckSound = 0
    const onPointerMove = (e) => {
      pointerX = e.clientX / Math.max(1, document.documentElement.clientWidth)
      const vh = window.innerHeight / (document.documentElement.style.zoom ? Number(document.documentElement.style.zoom) || 1 : 1)
      const dyUv = (e.clientY - vh / 2) / Math.max(1, vh)
      if (Math.abs(dyUv) < 0.16) {
        pullVel += (dyUv - pullUv) * 0.2
        const now = performance.now()
        if (now - lastPluckSound > 420 && Math.abs(dyUv - pullUv) > 0.02) {
          lastPluckSound = now
          playUiSound('pluck')
        }
      } else {
        pullUv *= 0.92
      }
    }
    window.addEventListener('pointermove', onPointerMove, { passive: true })

    const pluckTimer = setTimeout(() => playUiSound('pluck'), 240)
    timersRef.current.push(pluckTimer)

    const DURATION = 1950
    const t0 = performance.now()

    const dispJs = (x, q) => {
      const ramp = (a, b, v) => {
        const u = Math.min(1, Math.max(0, (v - a) / (b - a)))
        return u * u * (3 - 2 * u)
      }
      const a = ramp(0.1, 0.36, q) * (1 - ramp(0.58, 0.95, q))
      const t = q * 16.0
      return (
        a *
        (0.056 * Math.sin(Math.PI * x) * Math.cos(t) +
          0.032 * Math.sin(2 * Math.PI * x + 0.4) * Math.cos(t * 1.85 + 0.6) +
          0.015 * Math.sin(5 * Math.PI * x) * Math.cos(t * 3.1))
      )
    }

    const updateRoomClip = (p) => {
      const el = roomRef?.current
      if (!el || p < 0.47) return
      const H = el.clientHeight || window.innerHeight
      const u = Math.max(0, Math.min(1, (p - 0.47) / 0.45))
      const ease = 1 - Math.pow(1 - u, 3)
      const N = 32
      const upper = []
      const lower = []
      for (let i = 0; i <= N; i += 1) {
        const x = i / N
        const wavePx = dispJs(x, p) * H * (1 - ease * 0.65)
        const colDelay = 0.12 * Math.pow(Math.abs(x - 0.5) * 2, 1.6)
        const localOpen = Math.max(0, Math.min(1, (ease - colDelay) / (1 - colDelay)))
        const halfGap = H * 0.58 * localOpen * localOpen
        const cy = H * 0.5 + wavePx
        const yt = Math.max(0, cy - halfGap)
        const yb = Math.min(H, cy + halfGap)
        upper.push(`${(x * 100).toFixed(2)}% ${((yt / H) * 100).toFixed(2)}%`)
        lower.unshift(`${(x * 100).toFixed(2)}% ${((yb / H) * 100).toFixed(2)}%`)
      }
      el.style.clipPath = u >= 1 ? 'none' : `polygon(${upper.join(', ')}, ${lower.join(', ')})`
    }

    const frame = (now) => {
      if (doneRef.current) return
      const elapsed = now - t0
      const p = Math.min(1, elapsed / DURATION)

      if (p >= 0.2) setHintVisible(false)
      if (p >= 0.47 && !revealCalledRef.current) {
        revealCalledRef.current = true
        playUiSound('resolve')
        onRevealStart?.()
      }

      pullVel += -pullUv * 0.09
      pullVel *= 0.86
      pullUv += pullVel
      const pullActive = Math.min(1, Math.max(0, (p - 0.14) / 0.08)) * Math.min(1, Math.max(0, (0.58 - p) / 0.1))
      const appliedPull = Math.max(-0.08, Math.min(0.08, pullUv)) * pullActive

      updateRoomClip(p)

      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.uniform1f(uP, p)
      gl.uniform1f(uAspect, canvas.width / Math.max(1, canvas.height))
      gl.uniform3f(uTint, isLight ? 0.17 : 0.42, isLight ? 0.36 : 0.6, 1.0)
      gl.uniform3f(uBg, bgCol[0], bgCol[1], bgCol[2])
      gl.uniform1f(uHasTex, hasTex ? 1 : 0)
      gl.uniform3f(uPluck, pointerX, appliedPull, 0)
      gl.drawArrays(gl.TRIANGLES, 0, 6)

      if (elapsed >= DURATION) {
        if (roomRef?.current) roomRef.current.style.clipPath = 'none'
        if (!doneRef.current) {
          doneRef.current = true
          onComplete?.()
        }
        return
      }
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)

    cleanupGL = () => {
      cancelledTex = true
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', resize)
      window.removeEventListener('pointermove', onPointerMove)
      gl.deleteTexture(tex)
      gl.deleteBuffer(buf)
      gl.deleteProgram(prog)
      if (vs) gl.deleteShader(vs)
      if (fs) gl.deleteShader(fs)
    }

    return () => {
      window.removeEventListener('keydown', onKey)
      timersRef.current.forEach(clearTimeout)
      cleanupGL()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div
      className="resonant-entry fixed inset-0 z-[120] cursor-pointer overflow-hidden"
      onClick={() => finish(true)}
    >
      <canvas
        ref={canvasRef}
        className="pointer-events-none absolute inset-0 h-full w-full transition-opacity duration-150"
        style={{ opacity: skipping ? 0 : 1 }}
        aria-hidden="true"
      />

      <div
        className="pointer-events-none absolute bottom-7 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-[rgb(var(--c-border))]/12 bg-[rgb(var(--c-bg-secondary))]/70 px-3.5 py-1.5 text-[11px] text-[rgb(var(--c-text-muted))] backdrop-blur-md transition-opacity duration-300"
        style={{ opacity: hintVisible && !skipping ? 0.95 : 0 }}
      >
        {t('Move across the string to pluck it · Enter to skip · Esc to cancel')}
      </div>
    </div>
  )
}
