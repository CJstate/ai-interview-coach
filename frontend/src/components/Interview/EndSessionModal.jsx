import { AlertTriangle, Loader2 } from 'lucide-react'
import { useLanguage } from '../../contexts/LanguageContext'

/**
 * Confirmation shown before aborting a session.
 *
 * Note: `animate-in` / `fade-in` are not defined in this project (no tailwindcss-animate
 * plugin), so they were silently doing nothing. The fade is done with a real transition.
 *
 * `busy` is the visible half of the end-session fix. The flush behind this dialog races a
 * 2-second deadline and navigates regardless, but a dialog whose confirm button looks
 * identical before and after the click reads as a hang for those two seconds - so the
 * button says what is happening.
 */
export default function EndSessionModal({ showEndModal, onClose, onConfirm, busy = false }) {
  const { t } = useLanguage()
  if (!showEndModal) return null

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[rgb(var(--c-bg-primary))]/90 backdrop-blur-sm transition-opacity">
      <div className="bg-[rgb(var(--c-bg-secondary))] border border-[rgb(var(--c-border))]/15 rounded-sm p-8 max-w-sm w-full text-center">
        <div className="w-14 h-14 bg-orange-500/10 rounded-sm flex items-center justify-center mx-auto mb-6 text-[rgb(var(--c-warning))]">
          <AlertTriangle size={28} />
        </div>

        <h3 className="text-xl font-semibold text-[rgb(var(--c-text-primary))] mb-2">{t('End this session?')}</h3>
        <p className="text-[rgb(var(--c-text-primary))]/50 text-sm mb-8">
          {t('Every answer already recorded is saved and this session stays in your history.')}
        </p>

        <div className="flex gap-3">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="flex-1 py-3 rounded-sm bg-[rgb(var(--c-text-primary))]/[0.04] hover:bg-[rgb(var(--c-text-primary))]/[0.08] border border-[rgb(var(--c-border))]/15 text-[rgb(var(--c-text-primary))] font-mono text-[11px] uppercase tracking-widest transition-colors disabled:opacity-50"
          >
            {t('Keep going')}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="flex-1 items-center justify-center gap-2 py-3 rounded-sm bg-orange-500 hover:bg-orange-400 text-[rgb(var(--c-text-primary))] font-mono text-[11px] uppercase tracking-widest transition-colors disabled:opacity-70"
          >
            {/* Without this the dialog just sits there for the flush duration, which is
                exactly what reads as a crash. */}
            {busy ? (
              <>
                <Loader2 size={12} className="animate-spin" />
                {t('Saving answer…')}
              </>
            ) : (
              t('End & Report')
            )}
          </button>
        </div>

        {busy && (
          <p className="mt-4 text-[11px] leading-relaxed text-[rgb(var(--c-text-muted))]">
            {t('Finishing up. Any remaining video saves in the background.')}
          </p>
        )}
      </div>
    </div>
  )
}