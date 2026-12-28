/**
 * Backwards-compatible alias.
 *
 * The canonical control now lives in components/layout/ (it is part of the desktop shell).
 * This re-export keeps every existing `from '../components/BackButton'` import working.
 */
export { default } from './layout/BackButton'