import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'

export default function ScrollToTop() {
  const { pathname } = useLocation()

  useEffect(() => {
    // URL (pathname) her değiştiğinde pencereyi en tepeye (0,0) kaydır
    window.scrollTo(0, 0)
    // The desktop shell scrolls `<main>`, not the window. Resetting only the window left
    // every route change inheriting the previous page's scroll position, which made a
    // transition into Home start halfway down the hero. Reset both; whichever one is not
    // the active scroller is a no-op.
    const main = document.querySelector('main[data-shell-scroll]')
    if (main) main.scrollTop = 0
  }, [pathname])

  return null // Bu bileşen ekranda hiçbir şey göstermez, sadece lojik çalıştırır
}