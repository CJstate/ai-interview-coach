/*
  FIRST, before every other import.

  ES module imports are hoisted and evaluated in source order, so this file's patches to
  `console`, `window.fetch` and `XMLHttpRequest` are only installed once every import above it
  has already run. MediaPipe's WASM graphs are built from a dynamic import inside the vision
  module, so in practice the noise arrives after this - but "in practice" is not a guarantee,
  and a single import reorder later in the file would silently reintroduce the flood. The
  telemetry blockers are cheap, idempotent and have no dependencies, so they go first.
*/
import './utils/logQuiet'
import './utils/blockTelemetry'
import { healTtsStorage } from './utils/ttsSelfHeal'

/*
  Before the first render, and before any component reads the TTS settings.

  `healTtsStorage` repairs stored engine/voice pairs that contradict each other - the state
  that made a Chinese session report `engine: kokoro` while speaking with an Edge voice id, and
  that let a single failed request demote an Edge setup permanently. It is idempotent and only
  ever clears or corrects an ambiguous pair, so running it on every load is safe.
*/
healTtsStorage()

import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import './index.css'
/*
  Imported AFTER index.css on purpose.

  index.css still carries the v3 token block and the component classes that every existing
  page references. Loading the v4 sheet second means its `:root` tokens win the cascade, so
  every already-styled element re-skins itself without a single file being rewritten - which
  is also why this redesign can land as one sheet instead of 400 edits.
*/
import './styles/design-system.css'
/* Dense, neutral workspace skin. Imported last so its tokens and component rules
   override the legacy card/button skin without touching behaviour. */
import './styles/app.css'

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
