/**
 * Single source of truth for all brand strings and design tokens.
 *
 * Nothing in the UI should hard-code the product name: import from here instead, so a
 * re-brand is a one-file change.
 */

/**
 * Read a theme colour as a CSS value string.
 *
 * The tokens in `THEME` and `TUI` are consumed in two different ways:
 *
 *   - as class fragments (THEME_CLASSES / TUI_CLASSES), where the `rgb(var(--c-x))`
 *     form is what Tailwind needs;
 *   - as inline style values (`style={{ backgroundColor: THEME.bg }}`), where a full
 *     `rgb()` colour is needed instead.
 *
 * A CSS variable can satisfy both: `var(--c-bg-primary)` resolves to "10 10 15" in CSS,
 * and `rgb(var(--c-bg-primary))` composes it into a real colour. That is why the variables
 * are declared as RGB channel triples in index.css.
 *
 * Calling this at module-evaluation time is safe: `getComputedStyle` resolves the value
 * immediately, and because every call site re-runs on re-render the tokens track a theme
 * change. Call sites should not memoise the result.
 */
export const THEME_VAR = (name) => `rgb(var(${name}))`

// --- Brand ---------------------------------------------------------------------
export const BRAND_NAME = 'AI INTERVIEW COACH'

/** Short mark used where a full word does not fit (favicon, logo badge). */
export const BRAND_SHORT = 'AIC'

export const BRAND_TAGLINE = 'Neural Telemetry. Real-Time Feedback. Zero Cloud Lock-in.'

export const BRAND_DESCRIPTION =
  'Open-source, local-first sci-fi AI interview simulator with 468-point facial telemetry, Whisper ASR, STAR grading, and multi-provider LLM routing.'

export const BRAND_COPYRIGHT = '© 2026 AI Interview Coach · MIT Open Source'

/** Links surfaced in the UI (open-source project, no paywall). */
export const BRAND_REPO_URL = 'https://github.com/CJstate/ai-interview-coach'
export const BRAND_ISSUES_URL = `${BRAND_REPO_URL}/issues`
export const BRAND_CONTRIBUTING_URL = `${BRAND_REPO_URL}/blob/main/CONTRIBUTING.md`

// --- Design language ------------------------------------------------------------
/**
 * The visual identity moved deliberately away from the previous indigo/violet, heavy
 * glow, very-round-card look. Everything is teal/cyan on a deep slate background with
 * crisp 1px borders and restrained shadows.
 *
 * Use these through Tailwind class strings in components; the raw values live here so
 * the palette can be retuned in one place.
 */
export const THEME = {
  // Indigo + violet primary (restored per explicit user preference), cyan for sparing
  // highlights, warm orange kept for the filler-word / caution accents.
  teal: THEME_VAR('--c-primary'), // legacy key name, now indigo so existing call sites follow the new identity
  violet: THEME_VAR('--c-accent'),
  cyan: THEME_VAR('--c-cyan'),
  orange: THEME_VAR('--c-warning'),
  // Surfaces: slightly purple-tinted near-black, softer borders.
  bg: THEME_VAR('--c-bg-primary'),
  surface: THEME_VAR('--c-bg-secondary'),
  surfaceAlt: THEME_VAR('--c-bg-elevated'),
  border: THEME_VAR('--c-border'),
  borderStrong: 'rgba(255,255,255,0.14)',
  // Text.
  text: THEME_VAR('--c-text-primary'),
  textMuted: THEME_VAR('--c-text-secondary'),
  textFaint: 'rgba(245,245,247,0.35)',
  // Typography. The CJK entries are deliberate: the loaded webfonts (Inter, JetBrains Mono)
  // contain no Chinese glyphs, so without these fallbacks the browser picks an arbitrary
  // system font for the translated UI and it looks inconsistent.
  fontDisplay:
    '"Inter Tight", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", ' +
    '"Noto Sans SC", ui-sans-serif, system-ui, sans-serif',
  fontBody:
    '"Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", ' +
    'ui-sans-serif, system-ui, sans-serif',
  fontMono:
    '"JetBrains Mono", ui-monospace, SFMono-Regular, "Microsoft YaHei", monospace',
  // Shape: soft 12px corners read as premium at these surface sizes; the previous 8px
  // looked utilitarian next to the new palette.
  radius: '0.75rem',
  radiusLg: '1rem',
}

/** Tailwind class fragments reused across pages so the language stays consistent. */
export const THEME_CLASSES = {
  page: 'bg-[rgb(var(--c-bg-primary))] text-[rgb(var(--c-text-primary))]',
  // Cards gain a hover lift so the new palette reads as interactive rather than flat.
  card:
    'bg-[rgb(var(--c-bg-secondary))] border border-[rgb(var(--c-border))]/[0.08] rounded-xl transition-colors ' +
    'hover:border-indigo-400/30 hover:shadow-[0_8px_32px_rgba(0,0,0,0.35)]',
  cardHover: 'hover:border-indigo-400/30 transition-colors',
  primaryButton:
    'bg-[rgb(var(--c-primary))] text-[rgb(var(--c-bg-primary))] ' +
    'hover:from-indigo-600 hover:to-violet-600 shadow-[0_8px_24px_rgba(99,102,241,0.25)]',
  accent: 'text-indigo-400',
  accentSoft: 'bg-indigo-400/10 text-indigo-300 border border-indigo-400/25',
  muted: 'text-[rgb(var(--c-text-primary))]/55',
  faint: 'text-[rgb(var(--c-text-primary))]/35',
  monoLabel: 'font-mono text-[10px] uppercase tracking-[0.2em]',
}

// --- Web TUI application shell ---------------------------------------------------
/**
 * Tokens for the desktop-application shell (menu bar / sidebar / status bar).
 *
 * Deliberately separate from `THEME`: the shell borrows GitHub-dark's neutral scale so it
 * reads as a *window* sitting on top of the product content, while the content keeps the
 * established teal identity. The requested spec listed indigo #4f46e5 as the primary; that
 * conflicts with the deliberate move away from the previous indigo/violet look (see the
 * THEME comment above), so teal is retained as the single accent. Switching the whole app
 * to indigo is a one-value change here plus one swap in THEME_CLASSES.
 */
export const TUI = {
  // Indigo + violet is the primary: the earlier teal identity was explicitly rejected as
  // "not as good looking". Cyan is reserved for sparing highlights; it is not an accent.
  bg: THEME_VAR('--c-bg-primary'),
  card: THEME_VAR('--c-bg-secondary'),
  cardAlt: THEME_VAR('--c-bg-elevated'),
  border: THEME_VAR('--c-border'),
  borderStrong: 'rgba(255,255,255,0.14)',

  primary: THEME_VAR('--c-primary'), // indigo
  primaryHover: THEME_VAR('--c-primary-hover'), // indigo 600
  secondary: THEME_VAR('--c-accent'), // violet 500
  secondaryHover: THEME_VAR('--c-accent-hover'), // violet 600
  accent: THEME_VAR('--c-cyan'), // sparing highlights only

  text: THEME_VAR('--c-text-primary'),
  textMuted: THEME_VAR('--c-text-secondary'),
  textFaint: 'rgba(245,245,247,0.35)',

  success: THEME_VAR('--c-success'),
  warning: THEME_VAR('--c-warning'),
  danger: THEME_VAR('--c-danger'),

  // Layout metrics. The 48px bar and 240px rail were the explicit sizing request; the
  // collapsed rail is wide enough (64px) for a 18px icon plus comfortable padding.
  barHeight: '48px',
  statusHeight: '26px',
  sidebarWidth: '240px',
  sidebarCollapsed: '64px',
  radius: '0.75rem',
  radiusLg: '1rem',
}

export const TUI_CLASSES = {
  chrome: 'bg-[rgb(var(--c-bg-primary))]/80 backdrop-blur-md',
  chromeBorder: 'border-[rgb(var(--c-border))]/[0.08]',
  workspace: 'bg-[rgb(var(--c-bg-primary))]',
  pane: 'bg-[rgb(var(--c-bg-secondary))] border border-[rgb(var(--c-border))]/[0.08]',
  text: 'text-[rgb(var(--c-text-primary))]',
  muted: 'text-[rgb(var(--c-text-secondary))]',
  label: 'font-mono text-[10px] uppercase tracking-[0.18em]',
}

/** Shown in the status bar / About dialog. Keep in sync with package.json. */
export const APP_VERSION = '1.0.0'