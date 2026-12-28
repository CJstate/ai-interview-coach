import { X } from 'lucide-react'

/**
 * A titled, closable panel — the building block of the desktop look.
 *
 * `as` lets a card become a <section>/<article>/<li> so the page keeps valid semantics.
 * `footer` renders the title-bar action slot on the right.
 */
export default function WindowCard({
  title,
  icon: Icon,
  actions,
  footer,
  onClose,
  children,
  className = '',
  bodyClassName = 'p-4',
  as: Tag = 'section',
  compact = false,
}) {
  return (
    <Tag
      className={`flex flex-col rounded-sm bg-[rgb(var(--c-bg-secondary))] border border-[rgb(var(--c-border))]/15 overflow-hidden ${className}`}
    >
      {(title || actions || onClose) && (
        <header
          className={`flex items-center gap-2 border-b border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-text-primary))]/[0.02] shrink-0 ${
            compact ? 'h-8 px-3' : 'h-10 px-4'
          }`}
        >
          {Icon && <Icon size={13} className="text-[rgb(var(--c-text-secondary))] shrink-0" />}
          {title && (
            <h2 className="font-mono text-[10px] uppercase tracking-[0.18em] text-[rgb(var(--c-text-primary))] truncate">
              {title}
            </h2>
          )}
          <div className="ml-auto flex items-center gap-1.5 shrink-0">
            {actions}
            {onClose && (
              <button
                onClick={onClose}
                title="Close panel"
                aria-label={`Close ${title || 'panel'}`}
                className="w-5 h-5 flex items-center justify-center rounded text-[rgb(var(--c-text-secondary))] hover:text-[#ef4444] hover:bg-[rgb(var(--c-text-primary))]/[0.06] transition-colors"
              >
                <X size={12} />
              </button>
            )}
          </div>
        </header>
      )}

      <div className={`flex-1 min-h-0 ${bodyClassName}`}>{children}</div>

      {footer && (
        <footer className="shrink-0 border-t border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-text-primary))]/[0.02] px-4 py-2.5 font-mono text-[10px] text-[rgb(var(--c-text-secondary))]">
          {footer}
        </footer>
      )}
    </Tag>
  )
}