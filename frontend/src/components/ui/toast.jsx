import { useEffect, useState } from 'react'
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react'

/**
 * 全局 Toast 提示。

 * WHY
 * ---
 * 此前错误分散在各自的页面里：Drill 用内联红字、VoiceSettings 用 role="alert" 段落、
 * 面试页只有 console。没有一个统一的、能从任何模块触发的提示通道。这个模块提供：
 *
 *   toast.success('已保存')          —— 绿色，2.5s 自动消失
 *   toast.error('无法连接后端服务')   —— 红色，4s 自动消失
 *   toast.info('正在重新生成…')      —— 蓝色，3s 自动消失
 *
 * 无 Provider：模块级监听器数组，任何文件 import { toast } 即可调用，
 * <ToastHost /> 在 App.jsx 挂载一次，覆盖所有路由（含面试全屏页之外）。
 *
 * 约定：所有面向用户的错误必须是中文，绝不允许 "Failed to fetch" 之类的
 * 英文内部错误直接暴露。
 */

let listeners = []
let idCounter = 0

function emit(type, message, duration) {
  const item = { id: ++idCounter, type, message: String(message || ''), duration }
  listeners.forEach((fn) => fn(item))
}

export const toast = {
  success: (message, duration = 2500) => emit('success', message, duration),
  error: (message, duration = 4000) => emit('error', message, duration),
  info: (message, duration = 3000) => emit('info', message, duration),
}

/*
  颜色语义化，正文不再是彩色的。

  原来正文用 `text-emerald-300` / `text-red-300` —— 那是深色主题下的色值，在浅色
  主题上等于浅绿字压白底（约 1.7:1，读不清）。现在正文一律用 `--c-text-primary`，
  颜色只由图标和一圈描边承载：深浅两套主题都过 AA，而且更像"系统提示"而不是
  "彩色贴纸"。表面换成中性玻璃（--c-bg-secondary/92）而不是 12% 的色块，
  因为提示是浮在任意页面内容之上的，底色必须自己保证对比度，不能靠后面碰巧
  是深色。
*/
const STYLES = {
  success: {
    icon: CheckCircle2,
    cls: 'border-[rgb(var(--c-success))]/40',
    accent: 'text-[rgb(var(--c-success))]',
  },
  error: {
    icon: AlertCircle,
    cls: 'border-[rgb(var(--c-danger))]/40',
    accent: 'text-[rgb(var(--c-danger))]',
  },
  info: {
    icon: Info,
    cls: 'border-[rgb(var(--c-primary))]/40',
    accent: 'text-[rgb(var(--c-primary))]',
  },
}

function ToastItem({ item, onDismiss }) {
  const [leaving, setLeaving] = useState(false)

  useEffect(() => {
    const hideTimer = setTimeout(() => setLeaving(true), item.duration)
    const removeTimer = setTimeout(() => onDismiss(item.id), item.duration + 250)
    return () => {
      clearTimeout(hideTimer)
      clearTimeout(removeTimer)
    }
  }, [item, onDismiss])

  const { icon: Icon, cls, accent } = STYLES[item.type] || STYLES.info

  return (
    <div
      role="status"
      /* `duration-200`：原来写的 `duration-250` 不在 Tailwind 的默认时长表里，
         那个类根本不存在 —— 退场实际用的是 transition 的 150ms 默认值。 */
      className={`pointer-events-auto flex items-center gap-2.5 rounded-[var(--r-md,10px)] border bg-[rgb(var(--c-bg-secondary))]/[0.94] px-4 py-3 text-[13px] leading-snug text-[rgb(var(--c-text-primary))] backdrop-blur-xl transition-all duration-200 ${cls} ${
        leaving ? 'translate-x-4 opacity-0' : 'translate-x-0 opacity-100'
      }`}
    >
      <Icon size={15} className={`shrink-0 ${accent}`} />
      <span className="min-w-0 flex-1 break-words">{item.message}</span>
      <button
        type="button"
        onClick={() => {
          setLeaving(true)
          setTimeout(() => onDismiss(item.id), 200)
        }}
        aria-label="关闭"
        className="shrink-0 rounded p-0.5 opacity-50 transition-opacity hover:opacity-100"
      >
        <X size={13} />
      </button>
    </div>
  )
}

export default function ToastHost() {
  const [items, setItems] = useState([])

  useEffect(() => {
    const handler = (item) => setItems((prev) => [...prev.slice(-4), item]) // 最多同时 5 条
    listeners.push(handler)
    return () => {
      listeners = listeners.filter((fn) => fn !== handler)
    }
  }, [])

  const dismiss = (id) => setItems((prev) => prev.filter((i) => i.id !== id))

  if (!items.length) return null

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-5 right-5 z-[200] flex w-[min(360px,calc(100vw-2.5rem))] flex-col gap-2"
    >
      {items.map((item) => (
        <ToastItem key={item.id} item={item} onDismiss={dismiss} />
      ))}
    </div>
  )
}
