/**
 * The signal-amber ramp, used to repoint the legacy `indigo-*` scale.
 *
 * Written as one shared constant because the 50-900 steps exist only so Tailwind's
 * `indigo-400`-style class names resolve to a sensible lightness; the app actually uses
 * three or four of them. 300/400/500 carry the accent, 600/700 are the pressed state, and
 * the extremes exist so a stray `indigo-200` or `indigo-900` renders as a tint or a shade
 * of the same hue rather than snapping back to blue.
 */
const SIGNAL = {
  50: 'rgb(var(--c-primary) / 0.05)',
  100: 'rgb(var(--c-primary) / 0.1)',
  200: 'rgb(var(--c-primary) / 0.2)',
  300: 'rgb(var(--c-primary) / 0.4)',
  400: 'rgb(var(--c-primary) / 0.7)',
  500: 'rgb(var(--c-primary) / <alpha-value>)',
  600: 'rgb(var(--c-primary-hover) / <alpha-value>)',
  700: 'rgb(var(--c-primary-hover) / <alpha-value>)',
  800: 'rgb(var(--c-primary-hover) / <alpha-value>)',
  900: 'rgb(var(--c-primary-hover) / <alpha-value>)',
}

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      /*
       * Type families now mirror the CSS tokens in design-system.css.
       *
       * `font-sans` was resolving to Tailwind's stock system stack, which silently
       * overrode the design system's body face on every page that used the class.
       * `font-hud` gives the instrument layer a named family instead of scattering
       * `font-[var(--font-hud)]` arbitrary values through JSX.
       */
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'sans-serif'],
        display: ['Orbitron', 'JetBrains Mono', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        hud: ['Orbitron', 'JetBrains Mono', 'ui-monospace', 'monospace'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SF Mono', 'Menlo', 'monospace'],
      },
      /*
       * The app writes colour opacity as `border-[rgb(var(--c-border))]/12`, but 12 is not in
       * Tailwind's default opacity scale - and an unknown modifier does not fall back to "no
       * opacity", it drops the colour entirely and leaves the preflight grey border. Those
       * "12/15/16" hairlines were rendering as opaque grey-200 lines, which is where the hard
       * card outlines came from. Declaring every fractional step the UI actually uses makes the
       * slash syntax resolve.
       */
      opacity: {
        12: '0.12',
        14: '0.14',
        15: '0.15',
        16: '0.16',
        18: '0.18',
        22: '0.22',
        28: '0.28',
        32: '0.32',
        35: '0.35',
        45: '0.45',
        55: '0.55',
        65: '0.65',
        85: '0.85',
      },
      colors: {
        /**
         * Semantic, theme-aware colours.
         *
         * Prefer these over `bg-[rgb(var(--c-...))]` in new code: they read better and
         * give the light/dark switch a single place to live. The underlying variables are
         * declared in index.css and re-declared under `[data-theme='light']`.
         */
        app: {
          bg: 'rgb(var(--c-bg-primary) / <alpha-value>)',
          surface: 'rgb(var(--c-bg-secondary) / <alpha-value>)',
          elevated: 'rgb(var(--c-bg-elevated) / <alpha-value>)',
          overlay: 'rgb(var(--c-bg-overlay) / <alpha-value>)',
          border: 'rgb(var(--c-border) / <alpha-value>)',
          'border-strong': 'rgb(var(--c-border-strong) / <alpha-value>)',
          text: {
            DEFAULT: 'rgb(var(--c-text-primary) / <alpha-value>)',
            secondary: 'rgb(var(--c-text-secondary) / <alpha-value>)',
            muted: 'rgb(var(--c-text-muted) / <alpha-value>)',
            inverse: 'rgb(var(--c-text-inverse) / <alpha-value>)',
          },
          accent: {
            DEFAULT: 'rgb(var(--c-primary) / <alpha-value>)',
            hover: 'rgb(var(--c-primary-hover) / <alpha-value>)',
            violet: 'rgb(var(--c-accent) / <alpha-value>)',
            cyan: 'rgb(var(--c-cyan) / <alpha-value>)',
            danger: 'rgb(var(--c-danger) / <alpha-value>)',
            success: 'rgb(var(--c-success) / <alpha-value>)',
            warning: 'rgb(var(--c-warning) / <alpha-value>)',
          },
        },
        primary: {
          50: '#f0f9ff',
          100: '#e0f2fe',
          200: '#bae6fd',
          300: '#7dd3fc',
          400: '#38bdf8',
          500: '#0ea5e9',
          600: '#0284c7',
          700: '#0369a1',
          800: '#075985',
          900: '#0c4a6e',
        },

        /**
         * MIGRATION BRIDGE - do not extend this pattern.
         *
         * ~140 call sites across 15 files still ask for `indigo-500` or `violet-600` by
         * name. Rewriting each one by hand is exactly the kind of sweeping find-and-replace
         * that leaves a straggler behind in a file nobody re-reads, and one straggler is
         * how a design system quietly stops being a design system.
         *
         * So the old names are repointed at the new palette here. `indigo-400` now renders
         * signal amber, which means every existing gradient, focus ring, badge and active
         * border moves to the new identity in one edit - and there is no window in which
         * half the app is amber and half is purple.
         *
         * New code should use the semantic `app.*` tokens instead, which are theme-aware.
         * When the last `indigo-`/`violet-` call site is gone, delete these two scales.
         */
        indigo: SIGNAL,
        violet: {
          ...SIGNAL,
          // Violet was the secondary hue in a gradient; amber has no distinct secondary,
          // so violet-500/600 map onto the same accent to keep those gradients coherent
          // rather than introducing a second accent hue the design does not use.
          500: 'rgb(var(--c-accent) / <alpha-value>)',
          600: 'rgb(var(--c-accent-hover) / <alpha-value>)',
        },
      },
      boxShadow: {
        app: 'var(--app-shadow)',
        'app-lg': 'var(--app-shadow-lg)',
      },
    },
  },
  plugins: [],
}
