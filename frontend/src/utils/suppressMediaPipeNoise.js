/*
  MediaPipe WASM console noise suppression.

  Installed as the FIRST executable code in this module, deliberately ahead of the fetch /
  XHR / sendBeacon patches below. Those patches are separate concerns, and if one of them ever
  throws (an exotic browser, a stubbed XMLHttpRequest in a test harness), a filter placed after
  it would silently never install - which is exactly the failure mode that shipped twice: the
  code was present, in the right file, in the right import order, and the noise still appeared.

  WHY A PLAIN console.log WRAPPER WAS NOT ENOUGH
  ----------------------------------------------
  The first attempt matched only `args[0]`. Chrome renders

      console.info('INFO: ', 'Created TensorFlow Lite XNNPACK delegate for CPU.')

  as a single line reading

      INFO: Created TensorFlow Lite XNNPACK delegate for CPU.

  because adjacent string arguments are joined with a space for display. Emscripten's
  `printErr`/MediaPipe's logging shim pass the level prefix and the message as SEPARATE
  arguments, so `args[0]` was the string "INFO: " and every pattern missed. That is why the
  filter looked correct, was correctly ordered, and did nothing.

  So: every string argument is tested, not just the first, and the joined form is tested too.

  WHAT THIS NEVER TOUCHES
  ---------------------
  Every pattern is anchored to MediaPipe / TensorFlow Lite's own phrasing, so a user-facing
  message that merely contains similar words is not swallowed, and a genuine exception - any
  stack, any type error, any app failure - passes through untouched. Application logs
  (`[vision]`, `[tts]`, `[interview]`, `[upload]`, `[telemetry]`) are never matched, on any
  method including `error`.

  Restoring the originals is one call: Object.assign(console, rawConsole).
*/

const MEDIA_PIPE_NOISE = [
  /Created TensorFlow Lite XNNPACK delegate for CPU/i,
  /Created TensorFlow Lite delegate for CPU/i,
  /Sets FaceBlendshapesGraph acceleration to xnnpack/i,
  /Created TensorFlow Lite XNNPACK delegate/i,
  /XNNPACK delegate for CPU/i,
  /OpenGL error checking is disabled/i,
  /GL version: 3\./i,
  /Graph successfully started running/i,
  /Graph finished closing successfully/i,
  /Successfully destroyed WebGL context/i,

  /*
    v36 - per-frame vision diagnostics.

    These are rate-limited at the SOURCE now (`utils/logThrottled.js`), which is the real
    fix: it stops the 30Hz flood AND stops the DevTools retaining a structured clone per
    frame. But the first occurrence of each still prints, and two of these fire from inside
    MediaPipe's onResults callback where a single browser session can trigger them
    repeatedly across route changes.

    Matching them here as well is belt-and-braces: even if some future code path reintroduces
    an unthrottled call, it cannot flood. Note these require the EXACT marker strings - a
    message that merely mentions vision or iris is not swallowed, and every app log
    (`[vision]`, `[tts]`, ...) still passes through.
  */
  /IRIS POSITIONS UNRELIABLE/i,
  /IRIS LANDMARKS MISSING/i,
  /IRIS POSITION DATA/i,
  /scorer rejected a frame/i,
]

// The level prefixes MediaPipe passes as their own argument, matched only in combination with
// a real pattern, so a bare "INFO:" from anything else is never enough on its own to be hidden.
const _isNoise = (value) =>
  typeof value === 'string' && MEDIA_PIPE_NOISE.some((pattern) => pattern.test(value))

const isMediaPipeNoise = (args) => {
  if (!args || args.length === 0) return false
  for (let i = 0; i < args.length; i += 1) {
    if (_isNoise(args[i])) return true
  }
  // Some builds interpolate the whole line into a single argument instead.
  return args.length > 1 && _isNoise(args.join(' '))
}

// Bind BEFORE replacing. Capturing afterwards would capture our own wrapper and recurse.
//
// `error` IS wrapped, and that is a deliberate change from the previous version. Three earlier
// attempts failed, and this is the reason, with the evidence to hand.
//
// `public/mediapipe-wasm/vision_wasm_internal.js`, near the top of the Emscripten shell:
//
//     var out = console.log.bind(console);
//     var err = console.error.bind(console);
//
// and at instantiation:
//
//     if (Module["print"])    out = Module["print"];
//     if (Module["printErr"]) err = Module["printErr"];
//
// TensorFlow Lite - the runtime MediaPipe's graph is built on - logs through native stderr. In
// a WASM build stderr is `Module.printErr`, which is `err`, which is `console.error`.
//
// So "INFO: Created TensorFlow Lite XNNPACK delegate for CPU." is an INFO-level message that
// arrives on the ERROR channel. Every earlier version wrapped log/info/warn/debug and left
// error alone, on the reasonable-sounding grounds that a real failure must stay visible, and
// so never matched this one line. Filtering by severity could never have worked: the channel
// was wrong, not the level.
//
// Wrapping `error` is still safe, for a stronger reason than the one it replaces: the wrapper
// drops a message only when an argument matches one of MediaPipe's own exact phrasings. A
// genuine exception, any stack, any app error, and every `[vision]` / `[tts]` / `[interview]`
// log match nothing and pass straight through. Severity is no longer the discriminator; the
// wording is, which is the only thing specific enough to be safe.
const rawConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  debug: console.debug.bind(console),
  error: console.error.bind(console),
}

for (const method of ['log', 'info', 'warn', 'debug', 'error']) {
  console[method] = (...args) => {
    if (isMediaPipeNoise(args)) return
    rawConsole[method](...args)
  }
}

/*
  Second line of defence: the WASM glue.

  Emscripten builds a `print` / `printErr` pair inside vision_wasm_internal.js and points them
  at the console. Overriding those on the module object, when it is reachable, stops the
  message before it ever reaches a console method - which matters if a future MediaPipe build
  captures a console reference at WASM-instantiation time instead of calling `console.log` at
  print time, a difference no amount of console patching can cover.

  Wrapped in try/catch and a feature check because the module object is not exposed by every
  build, and reaching for it must never be able to break the app.
*/
const installWasmPrintFilter = () => {
  try {
    const candidates = [globalThis.Module, globalThis.__mediapipeModule].filter(Boolean)
    for (const mod of candidates) {
      for (const key of ['print', 'printErr']) {
        if (typeof mod[key] === 'function') {
          mod[key] = (...args) => {
            if (isMediaPipeNoise(args)) return
            // printErr is stderr, so it maps to error, not warn. Routing it to warn would
            // silently downgrade every genuine MediaPipe fault to a warning.
            const passthrough = rawConsole[key === 'printErr' ? 'error' : 'log']
            passthrough(...args)
          }
        }
      }
    }
  } catch {
    /* the module object is not exposed in this build; the console filter above still applies */
  }
}

installWasmPrintFilter()