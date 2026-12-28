/**
 * 骨架屏占位块。
 *
 * 尺寸完全由调用处的 Tailwind 类决定（`h-3 w-2/3 rounded-full`），本组件只提供
 * `.skeleton` 的基色 + 扫光（定义在 index.css）。刻意不做 `<Skeleton variant="card">`
 * 这类预设：每个加载态的轮廓都不同，预设出来的形状迟早要在调用处被覆盖掉。
 *
 * `aria-hidden` 由外壳负责 —— 读屏器不该念出一串占位方块，需要播报的地方在外层加
 * `aria-busy="true"` 配一句文案。
 */
export default function Skeleton({ className = '', as: Tag = 'div' }) {
  return <Tag className={`skeleton ${className}`} aria-hidden="true" />
}

/**
 * 多行文字占位。最后一行按惯例短一截，否则一眼就看得出是占位而不是文字。
 */
export function SkeletonText({ lines = 3, className = '', lineClassName = 'h-3' }) {
  return (
    <div className={`space-y-2.5 ${className}`}>
      {Array.from({ length: lines }).map((_, i) => (
        <Skeleton
          key={i}
          className={`${lineClassName} rounded-full ${i === lines - 1 ? 'w-[62%]' : 'w-full'}`}
        />
      ))}
    </div>
  )
}
