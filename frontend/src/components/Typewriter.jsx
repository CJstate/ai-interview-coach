import { useEffect, useRef } from 'react'

/**
 * Typewriter - 题目逐字落位，用来"吃掉"出题与朗读之间的等待。
 *
 * WHY THIS EXISTS
 * ---------------
 * 后端把题目生成完、Edge TTS 把音频取回来，这两段加起来常有 1-3 秒。这段时间里屏幕上
 * 原本是整句一次性出现的，读起来像"翻页"，中间的空白就暴露成"卡住了"。逐字落位把这
 * 段等待变成内容本身：字还在往外出，句子就已经开始被读了 —— 同步出发的 TTS 追上来时，
 * 视觉上正好是"面试官边写边念"。
 *
 * WHY THE FULL STRING IS ALWAYS IN THE LAYOUT
 * -------------------------------------------
 * 未落位的部分以 `invisible` 占据文档流，而不是不存在。否则每多一个字标题就重新折行、
 * 卡片高度逐帧变化，整个右侧栏都在抖 —— 这是打字机最经典的自伤。整串先占位，再逐字
 * 揭开，布局从第一帧到最后都是最终的。
 *
 * WHY rAF AND NOT setInterval + state
 * -----------------------------------
 * 一个 60 字的问题按 20ms/字 就是每秒 50 次 setState，而这条线程上同时跑着 MediaPipe、
 * 视频解码和录音。这里每帧只写两次 textContent（已落位 / 未落位），React 只渲染一次。
 *
 * WHY NO COMPLETION CALLBACK
 * --------------------------
 * 朗读不等待打字机。TTS 该什么时候响就什么时候响，这里只负责让等待有内容 —— 反过来做
 * （等打完再请求语音）会把网络延迟叠加到视觉延迟上，那才是真的慢。
 */

/** 整句的目标落位时长。1.1s 大体等于一次 TTS 请求的往返，等待被填满而不拖长。 */
const TARGET_TOTAL_MS = 1100
/** 单个字的上下限：太慢读不完，太快就等于没打字。 */
const MIN_PER_CHAR_MS = 12
const MAX_PER_CHAR_MS = 46

export default function Typewriter({ text = '', className = '' }) {
  const typedRef = useRef(null)
  const restRef = useRef(null)
  const caretRef = useRef(null)

  useEffect(() => {
    const typed = typedRef.current
    const rest = restRef.current
    const caret = caretRef.current
    if (!typed || !rest) return undefined

    // 按码点切，不按 UTF-16 单元：否则 emoji 和部分汉字会在中间裂开一帧。
    const chars = Array.from(text || '')

    const prefersReduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    if (prefersReduced || chars.length === 0) {
      typed.textContent = text || ''
      rest.textContent = ''
      if (caret) caret.style.display = 'none'
      return undefined
    }
    const perChar = Math.min(
      MAX_PER_CHAR_MS,
      Math.max(MIN_PER_CHAR_MS, TARGET_TOTAL_MS / chars.length),
    )

    let rafId = 0
    let shown = -1
    const start = performance.now()

    const step = (now) => {
      const count = Math.min(chars.length, Math.floor((now - start) / perChar))
      if (count !== shown) {
        shown = count
        typed.textContent = chars.slice(0, count).join('')
        rest.textContent = chars.slice(count).join('')
      }
      if (shown < chars.length) {
        rafId = window.requestAnimationFrame(step)
      } else if (caret) {
        /*
          打完不收笔。

          这里以前在最后一个字落下后隐藏光标，理由是"闪个不停的插入符是还在输入的
          谎话"。但 HUD 面板现在是一块终端：终端在等待下一条指令时，光标本来就该
          继续闪。它不再暗示"题目还在生成"——题面已经完整，光标只表示"轮到你了"。
          保留 `visibility` 的占位，避免最后一行的 2px 宽度突然消失。
        */
        caret.style.visibility = ''
      }
    }

    // 先复位成"一个字都还没落"，第一帧之前不显示整句 —— 否则首帧闪出全句再收缩。
    typed.textContent = ''
    rest.textContent = text || ''
    if (caret) caret.style.visibility = ''
    rafId = window.requestAnimationFrame(step)

    return () => window.cancelAnimationFrame(rafId)
  }, [text])

  return (
    /*
      `sr-only` 的原串 + `aria-hidden` 的动画副本：读屏器读到的是干净的一句话，
      而不是逐帧变化的半个词。StaggerText 用的是同一套约定。
    */
    <span className={className}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        <span ref={typedRef} />
        {/* 光标夹在"已落位"和"未落位"之间。放在整串末尾是错的：它会停在整句的右端，
            而不是停在这一帧正在写的那个字后面 —— 一个悬在半空的插入符。
            布局仍然由后面的 `invisible` 尾段占着，光标只是在打字头上多占 2px。 */}
        <span ref={caretRef} className="typewriter-caret" />
        <span ref={restRef} className="invisible">
          {text}
        </span>
      </span>
    </span>
  )
}
