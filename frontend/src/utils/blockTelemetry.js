/*
  The MediaPipe console filter has to be installed before anything else in this module, so it
  lives in its own file and is imported first. See suppressMediaPipeNoise.js for why - the
  short version is that a filter placed after the fetch/XHR patches silently fails to install
  if any of them throws, and a filter that matches only `args[0]` silently misses MediaPipe
  because it passes its level prefix as a separate argument.
*/
import './suppressMediaPipeNoise'

/**
 * Block MediaPipe's telemetry endpoint.
 *
 * WHY
 * ---
 * MediaPipe's runtime posts anonymous usage pings to `odml.pa.googleapis.com`. From a
 * network where that host is unreachable - which is the case here - every ping sits in the
 * connect queue until it times out. The console shows
 *
 *   odml.pa.googleapis.com/v1/log:1  Failed to load resource: net::ERR_CONNECTION_TIMED_OUT
 *
 * and, because the runtime fires them during initialisation and after inference, the
 * pending requests compete with the WASM download and with `getUserMedia` for the same
 * connection budget. That is a measurable part of the reported "everything is slow" and
 * "camera timed out".
 *
 * WHAT IT DOES
 * ------------
 * Wraps `fetch`, `XMLHttpRequest` and `sendBeacon` to short-circuit the known telemetry
 * hosts with an instant, successful no-op response. The runtime treats the ping as
 * delivered and never retries, and nothing leaves the machine.
 *
 * This is a local, first-party decision about the user's own machine - it disables a
 * third party's analytics pings, it does not add any.
 *
 * Scope is deliberately narrow: only the three known MediaPipe telemetry hosts are
 * matched, so a real API call to this app's own backend is never intercepted.
 */

const TELEMETRY_HOSTS = [
  'odml.pa.googleapis.com',
  'mediapipe-telemetry.googleapis.com',
  'stats.gstatic.com',
]

const matchesTelemetry = (url) => {
  if (typeof url !== 'string') return false
  return TELEMETRY_HOSTS.some((host) => url.includes(host))
}

/** Minimal Response the runtime will accept as a successful ping. */
const okResponse = () =>
  typeof Response === 'function'
    ? new Response('', { status: 200, statusText: 'OK' })
    : { ok: true, status: 200, json: async () => ({}), text: async () => '' }

// --- fetch ----------------------------------------------------------------------
const originalFetch = window.fetch?.bind(window)
if (originalFetch) {
  window.fetch = function patchedFetch(input, init) {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input?.url ?? '')
    if (matchesTelemetry(url)) {
      console.debug('[telemetry] blocked fetch to', url)
      return Promise.resolve(okResponse())
    }
    return originalFetch(input, init)
  }
}

// --- XMLHttpRequest -------------------------------------------------------------
const originalOpen = XMLHttpRequest.prototype.open
XMLHttpRequest.prototype.open = function patchedOpen(method, url, ...rest) {
  if (matchesTelemetry(url)) {
    console.debug('[telemetry] blocked xhr to', url)
    // Report a completed, successful request without touching the network.
    Object.defineProperty(this, 'readyState', { value: 4, configurable: true })
    Object.defineProperty(this, 'status', { value: 200, configurable: true })
    this.responseText = ''
    this.response = ''
    this._telemetryBlocked = true
    // Still invoke the original so callers that rely on the instance keep working.
    try {
      return originalOpen.call(this, method, 'about:blank', ...rest)
    } catch {
      return undefined
    }
  }
  return originalOpen.call(this, method, url, ...rest)
}

const originalSend = XMLHttpRequest.prototype.send
XMLHttpRequest.prototype.send = function patchedSend(body) {
  if (this._telemetryBlocked) {
    try {
      this.dispatchEvent(new Event('readystatechange'))
      this.dispatchEvent(new Event('load'))
      this.dispatchEvent(new Event('loadend'))
    } catch {
      /* a caller listening on nothing unusual; nothing to recover */
    }
    return undefined
  }
  return originalSend.call(this, body)
}

// --- sendBeacon -----------------------------------------------------------------
if (navigator.sendBeacon) {
  const originalBeacon = navigator.sendBeacon.bind(navigator)
  navigator.sendBeacon = function patchedBeacon(url, data) {
    if (matchesTelemetry(url)) {
      console.debug('[telemetry] blocked beacon to', url)
      return true // claim success so the caller does not retry
    }
    return originalBeacon(url, data)
  }
}

// 启动日志已移除：降噪（prod 下 logQuiet 也会静默，这里直接删掉）
