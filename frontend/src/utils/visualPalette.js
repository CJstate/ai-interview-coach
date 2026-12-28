/**
 * Theme-aware colour palettes for the WebGL scenes.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `ScoreOrb` built its colours from hardcoded hex literals:
 * `#f87171` / `#fbbf24` / `#2dd4bf` in the orb, `#818cf8` / `#a78bfa` / `#2dd4bf` in the
 * background. That produced two failures at once:
 *
 *   1. The orb ignored the theme entirely, so a light-mode page rendered a glowing neon orb on
 *      a near-white background - unreadable, and reported as "I only see orange" because the
 *      mid-band colour `#fbbf24` is amber and dominated the surface.
 *   2. Those hues were chosen against a DARK background. On white they have roughly 2:1
 *      contrast against the page.
 *
 * WebGL cannot read CSS custom properties, so the values here mirror the design tokens. They
 * are deliberately split into two palettes rather than one brightness-shifted palette:
 *
 *   dark  - neon / luminous. The page behind is near-black, so saturation carries the shape.
 *   light - deep / saturated. The page behind is near-white, so a light neon would vanish, so
 *           the hues are darkened and the glow is replaced with a darker rim for contrast.
 *
 * `useTheme().resolvedTheme` is used rather than `theme`, because `theme` can be `'system'` and
 * resolving it here would mean duplicating the matchMedia logic the context already owns.
 */
import { useMemo } from 'react';
import { useTheme } from '../contexts/ThemeContext';

/** Score bands, darkest-to-brightest enough to stay legible on the theme's own background. */
/*
  v5: one accent family. The old low/mid/high ramp (red -> amber -> teal) turned the score
  orb into a traffic light and put three decorative hues on a page that is supposed to have
  one. Danger red survives ONLY at the low end as a semantic warning; mid and high are two
  luminances of the same violet, so an 88 and a 55 read as the same instrument at different
  intensity rather than as two unrelated objects.
*/
const DARK_SCORE = {
  low: '#ff5a78',
  mid: '#a78bfa',
  high: '#ece7ff',
  accent: '#8a6cff',
  field: '#c0b2ff',
};

const LIGHT_SCORE = {
  // Lightness pulled down hard: pale violet on white is ~2:1, unusable as a score readout.
  low: '#c81e3c',
  mid: '#6d4de0',
  high: '#3b2394',
  accent: '#5b3dd9',
  field: '#7c5ceb',
};

/*
  The particle-tint trio, kept in step with the CSS tokens.

  `c` was teal (#2dd4bf / #0d9488) and is now the accent itself - `--c-accent` is
  56 189 248 (#38bdf8) in dark and 124 58 237 (#7c3aed) in light, while `--c-primary`
  is 0 47 167 (#002fa7) in light. The three WebGL scenes tint individual particles and
  vertices with these, so leaving the old hue behind meant the 3D kept a colour the rest
  of the interface no longer has - which reads as a rendering bug, not as a palette.
*/
const DARK_FIELD = {
  a: '#8a6cff',
  b: '#b8a7ff',
  c: '#ece7ff',
};

const LIGHT_FIELD = {
  a: '#5b3dd9',
  b: '#7c5ceb',
  c: '#3b2394',
};

/**
 * @returns {{ isDark: boolean, score: object, field: object }}
 *   `score` is keyed low/mid/high/accent/field; `field` is the particle-tint trio.
 */
export function useVisualPalette() {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme !== 'light';
  return useMemo(
    () => ({
      isDark,
      score: isDark ? DARK_SCORE : LIGHT_SCORE,
      field: isDark ? DARK_FIELD : LIGHT_FIELD,
    }),
    [isDark],
  );
}

export { DARK_SCORE, LIGHT_SCORE, DARK_FIELD, LIGHT_FIELD };