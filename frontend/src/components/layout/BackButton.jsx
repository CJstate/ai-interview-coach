import { useNavigate } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'

/**
 * Back control for the desktop shell.
 *
 * ALWAYS goes to the explicit list page, never `navigate(-1)`.
 *
 * History-based back looked correct and was not: after an interview, `-1` could land on an
 * intermediate state (a detail view, a redirect, or another report) instead of the list the
 * button promised. "Back to History" on the results page must mean /history, regardless of
 * how the user reached the report. Every caller already supplies the destination in
 * `fallback`, so using it unconditionally is both simpler and predictable.
 *
 * `onClick` overrides navigation entirely - InterviewSession uses it to open the
 * leave-confirmation dialog instead of leaving immediately.
 *
 * Every route except the landing page renders one.
 */
export default function BackButton({
  fallback = '/',
  label = 'Back',
  className = '',
  onClick,
}) {
  const navigate = useNavigate()

  const goBack = () => {
    if (onClick) {
      onClick()
      return
    }
    navigate(fallback)
  }

  return (
    <button
      type="button"
      onClick={goBack}
      aria-label={label}
      className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-[rgb(var(--c-border))]/15 bg-[rgb(var(--c-bg-secondary))] px-3 font-sans text-[12px] font-medium text-[rgb(var(--c-text-secondary))] transition-colors hover:border-[rgb(var(--c-border))]/30 hover:text-[rgb(var(--c-text-primary))] ${className}`}
    >
      <ArrowLeft size={12} />
      {label}
    </button>
  )
}