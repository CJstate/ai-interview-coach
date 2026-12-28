import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  /**
   * `base` is deliberately NOT set, so it stays '/' and public/ is served from the site
   * root. Two public directories are fetched at runtime by the face-tracking pipeline and
   * their paths must not be rewritten:
   *
   *   /mediapipe-wasm/  the tasks-vision WASM runtime (~13 MB), vendored from node_modules
   *   /models/          face_landmarker.task (3.7 MB), copied from backend/models/
   *
   * Both are addressed via `import.meta.env.BASE_URL` in InterviewSession.jsx, so setting a
   * non-root `base` stays safe - but no plugin/middleware below may intercept them. The only
   * proxy is /api, which is unrelated.
   */
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      }
    },
    headers: {
      /**
       * MediaPipe's WASM must never be served from the HTTP cache.
       *
       * The original reported failure was:
       *   CompileError: WebAssembly.instantiate(): section (code 10, "Code")
       *   extends past end of the module (length 5584904, remaining bytes 3955852)
       *   @+30075
       *
       * The files on disk are byte-perfect, so the browser was compiling a TRUNCATED
       * copy pulled from its cache - a partial body from an interrupted transfer on an
       * earlier run. The module header then declared a section that ran past the end of
       * what actually arrived. `no-store` makes each load re-fetch the whole file, and it
       * still matters now that the runtime is served locally: the browser cache is
       * independent of whether the bytes came from Vite or the CDN.
       *
       * Applies to the whole dev server rather than only /mediapipe: the same risk exists
       * for any asset, and the cost in dev is negligible.
       */
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
    },
  },
  build: {
    /**
     * Vite copies public/ verbatim and sets no cache headers on it, so a static host could
     * serve a stale WASM. Same reasoning as the dev server; hashed filenames are not an
     * option because locateFile() addresses these by fixed name.
     */
    assetsInlineLimit: 0,
  },
  preview: {
    headers: {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  },
})