import { useEffect, useRef } from 'react'
import { AlertTriangle } from 'lucide-react'

/**
 * 破坏性操作的确认框。
 *
 * WHY THIS EXISTS
 * ---------------
 * 项目里此前有两种确认方式：`window.confirm`（Drill 的清空全部，浏览器原生弹窗，
 * 和页面风格完全无关，且移动端会显示成域名 + "确定/取消"）和 History 里两段几乎
 * 逐字重复的内联 modal。这里收成一个组件。
 *
 * 默认焦点落在"取消"上，不落在危险按钮上：打开确认框的人里，绝大多数是在
 * 检查自己点对了没有 —— 焦点停在确认按钮上，等于把 Enter 键变成一个删除键。
 * 同理，Escape 和点遮罩都只做取消。
 *
 * ponytail: 没做 Tab 焦点囚笼（只在两个按钮之间），要多一步才值得。
 */
export default function ConfirmDialog({
  title,
  body,
  detail,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  busy = false,
  onConfirm,
  onCancel,
}) {
  const cancelRef = useRef(null)

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') onCancel?.()
    }
    window.addEventListener('keydown', onKey)
    cancelRef.current?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onCancel}
      className="fixed inset-0 z-[130] flex items-center justify-center bg-[rgb(var(--c-bg-primary))]/85 px-6 backdrop-blur-md"
    >
      <div onClick={(e) => e.stopPropagation()} className="glass-panel w-full max-w-md p-8 text-center">
        <span className="mx-auto mb-4 grid h-11 w-11 place-items-center rounded-full bg-[rgb(var(--c-danger))]/12 text-[rgb(var(--c-danger))]">
          <AlertTriangle size={20} />
        </span>

        <h2 className="text-[17px] font-semibold text-[rgb(var(--c-text-primary))]">{title}</h2>
        {body && <p className="mt-3 text-sm leading-relaxed text-[rgb(var(--c-text-secondary))]">{body}</p>}
        {detail && <p className="mt-2 text-xs leading-relaxed text-[rgb(var(--c-text-muted))]">{detail}</p>}

        <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:justify-center">
          {/*
            危险按钮用令牌色而不是 `bg-red-500 text-white`。
            History 里原来的写法是 `bg-red-500 text-[rgb(var(--c-text-primary))]` ——
            深色主题下 text-primary 是近白色，白字压在 #ef4444 上只有约 2.8:1，
            而这里要读的是"永久删除"这种必须看清的词。--c-danger 两套主题都已按
            对底色做过选择，配 --c-text-inverse 两边都过 4.5:1。
          */}
          <button type="button" disabled={busy} onClick={onConfirm} className="btn btn-danger">
            {busy ? '…' : confirmLabel}
          </button>
          <button type="button" ref={cancelRef} onClick={onCancel} className="btn btn-ghost">
            {cancelLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
