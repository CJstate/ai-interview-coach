/**
 * Capture the current DOM into a canvas for the entry "line" transition, and
 * hand it from the page that started the interview to InterviewGate.
 *
 * Stored in a module map (not sessionStorage — multi-megabyte bitmaps do not
 * belong there) and keyed by sessionId so React StrictMode double-render can
 * read it safely without consuming it on the throwaway first render.
 */
const snapshots = new Map()

export function capturePageSnapshot() {
  try {
    const w = window.innerWidth
    const h = window.innerHeight
    let css = ''
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) css += `${rule.cssText}\n`
      } catch {
        // Cross-origin stylesheet (fonts) — skip, fallback fonts are fine.
      }
    }
    const clone = document.documentElement.cloneNode(true)
    clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
    // Canvas/video elements inside the clone have no serialized bitmap; give them a
    // solid fill matching the page surface so nothing renders as transparent black.
    const st = document.createElement('style')
    st.textContent = `${css}\ncanvas, video { background: rgb(var(--c-bg-primary)) !important; }\n`
    clone.querySelector('head')?.appendChild(st)

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject width="100%" height="100%">${new XMLSerializer().serializeToString(clone)}</foreignObject></svg>`
    const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    return new Promise((resolve) => {
      const img = new Image()
      img.onload = () => {
        canvas.getContext('2d').drawImage(img, 0, 0, w, h)
        resolve(canvas)
      }
      img.onerror = () => resolve(null)
      img.src = url
    })
  } catch {
    return Promise.resolve(null)
  }
}

export function stashEntrySnapshot(sessionId, canvas) {
  for (const key of snapshots.keys()) {
    if (key !== String(sessionId)) snapshots.delete(key)
  }
  if (canvas) snapshots.set(String(sessionId), canvas)
}

export function peekEntrySnapshot(sessionId) {
  return snapshots.get(String(sessionId)) || null
}

export function clearEntrySnapshot(sessionId) {
  snapshots.delete(String(sessionId))
}
