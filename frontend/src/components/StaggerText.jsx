import { useEffect, useRef, useState } from 'react'
import { gsap } from 'gsap'

/**
 * Per-character stagger reveal.
 *
 * WHY NOT THE SplitText PLUGIN
 * ----------------------------
 * SplitText is a Club GSAP plugin; this project uses the free distribution. The thing it
 * would be used for here is about fifteen lines of DOM work.
 *
 * THE HARD PART IS NOT THE SPLIT, IT IS THE ACCESSIBILITY
 * ------------------------------------------------------
 * Wrapping every character in a `<span>` destroys the text for assistive technology and
 * for selection: a screen reader announces each glyph separately, and double-click stops
 * selecting a word.
 *
 * So this reconstructs the DOM rather than decorating it:
 *
 *   - The ORIGINAL string is rendered once into a visually-hidden element, which is the
 *     only thing in the accessibility tree.
 *   - The animated per-character copy is `aria-hidden`.
 *
 * The result: the eye reads a stagger, a screen reader reads a sentence, and a text
 * selection still works because the real characters exist in normal flow.
 *
 * WHY THE ANIMATION IS NOT DONE IN CSS HERE
 * CSS could do this with `animation-delay: calc(var(--i) * 30ms)`. GSAP is used instead
 * because the entrance has to be interruptible - if the component unmounts mid-stagger,
 * GSAP's `gsap.context` revert takes the inline styles with it, where a running CSS
 * animation would be left applying delays to elements that no longer belong to anything.
 */
export default function StaggerText({
  text = '',
  className = '',
  delay = 0,
  stagger = 0.022,
  duration = 0.5,
  as: Tag = 'span',
}) {
  const rootRef = useRef(null)
  // Characters are only produced after mount, so the server-rendered (and no-JS) output is
  // plain text. Rendering spans during SSR would also mean a hydration mismatch on the
  // first client render.
  const [chars, setChars] = useState(null)

  useEffect(() => {
    setChars(Array.from(text))
  }, [text])

  useEffect(() => {
    if (!chars || !chars.length) return undefined
    const root = rootRef.current
    if (!root) return undefined

    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    // Scoped to `root`, so every tween below is reverted on unmount. No cleanup list to
    // keep in sync, and no way to leak an interrupted tween onto a dead element.
    const ctx = gsap.context(() => {
      const targets = root.querySelectorAll('.stagger-char')
      if (!targets.length) return

      if (reduced) {
        // Collapse to the final state rather than skipping: a tween left mid-flight under
        // reduced motion would strand characters at opacity 0, which reads as broken text.
        gsap.set(targets, { opacity: 1, y: 0, rotateX: 0 })
        return
      }

      gsap.fromTo(
        targets,
        { opacity: 0, y: '0.55em', rotateX: -72 },
        {
          opacity: 1,
          y: '0em',
          rotateX: 0,
          duration,
          delay,
          stagger,
          ease: 'power3.out',
          clearProps: 'transform,opacity',
          /*
            `will-change` 是入场期间的临时提升，不是元素的长期属性。

            动画跑完就把类撤掉：一句 60 字的面试题目会留下 60 个被提升的合成层，
            而面试页同时还在解码摄像头画面、跑人脸关键点 —— 那些层在动画结束后
            唯一的作用就是占显存。hero 上一直没暴露这个问题，是因为那里只有两行短句。
          */
          onComplete: () => {
            targets.forEach((el) => el.classList.remove('will-change-transform'))
          },
        },
      )
    }, rootRef)

    return () => ctx.revert()
  }, [chars, delay, stagger, duration])

  // Before mount (and with JS disabled) this renders the plain string - which is correct,
  // not a fallback.
  if (!chars) {
    return (
      <>
        <span className="sr-only">{text}</span>
        <Tag className={className} aria-hidden="true">
          {text}
        </Tag>
      </>
    )
  }

  return (
    <>
      {/* The only copy in the accessibility tree. `sr-only` clips it visually but keeps it
          selectable-by-assistive-tech and out of the visual layout entirely. */}
      <span className="sr-only">{text}</span>
      <Tag className={className} aria-hidden="true" ref={rootRef}>
        {chars.map((ch, i) => (
          <span
            // Characters repeat ("ll", "oo"), so the index - not the character - is the
            // only stable key available here.
            key={`${ch}-${i}`}
            className="stagger-char inline-block will-change-transform"
            style={{ perspective: '600px' }}
          >
            {ch === ' ' ? ' ' : ch}
          </span>
        ))}
      </Tag>
    </>
  )
}