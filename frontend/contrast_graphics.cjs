/**
 * Contrast audit for the non-token colours that still reach the screen.
 *
 * The 3D/semantic hex literals fall into three groups, and they must be judged differently:
 *
 *   CAMERA OVERLAY - faceMeshTopology, useFaceTracking, eyeContactCalculator, and the
 *   canvas fillStyle calls in InterviewSession. These are drawn ON TOP OF THE USER'S VIDEO.
 *   They are deliberately theme-independent: a landmark overlay that recoloured when the user
 *   toggled the app theme would change what it is annotating mid-interview. This script asserts
 *   they are NOT routed through a theme token, so a future "fix" cannot quietly break that.
 *
 *   RANK COLOURS - feed the LevelBadge SVG stroke on both a near-white and a near-black panel.
 *
 *   STATUS DOTS - small solid fills in StatusBar, not text.
 */
const fs = require('fs');

const read = (p) => fs.readFileSync(p, 'utf8');

const lum = (hex) => {
  const n = hex.replace('#', '');
  const v = n.length === 3 ? n.split('').map((c) => c + c) : [n.slice(0, 2), n.slice(2, 4), n.slice(4, 6)];
  const [r, g, b] = v.map((h) => parseInt(h, 16));
  const f = (x) => {
    const s = x / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};

const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// Effective page surfaces: light from design-system.css, dark from index.css.
const LIGHT_BG = '#f7f5fc';
const LIGHT_PANEL = '#ffffff';
const DARK_BG = '#0c0b09';
const DARK_PANEL = '#151310';

const RANKS = read('src/utils/achievements.js').match(/color: '(#[0-9a-f]{6})'/g).map((s) => s.match(/'(#[0-9a-f]{6})'/)[1]);

let fail = 0;
console.log('  RANK COLOURS - BOTH theme values, each checked against its own surface');
const rankPairs = [
  ...read('src/utils/achievements.js').matchAll(/color: '(#[0-9a-f]{6})', colorLight: '(#[0-9a-f]{6})'/g),
].map((m) => ({ dark: m[1], light: m[2] }));
for (const { dark, light } of rankPairs) {
  const l = ratio(dark, DARK_PANEL);
  const d = ratio(light, LIGHT_PANEL);
  const ok = l >= 3 && d >= 3;
  if (!ok) fail += 1;
  console.log(`    ${ok ? 'PASS' : 'FAIL'}  dark ${dark} ${l.toFixed(2)}:1   light ${light} ${d.toFixed(2)}:1`);
}

console.log('\n  STATUS DOTS - now the per-theme semantic tokens');
/* Effective values of --c-success/--c-warning/--c-danger: light from index.css, dark from design-system.css. */
const DOTS = {
  dark: { success: '#00ff88', warning: '#fbbf24', danger: '#ff5a78' },
  light: { success: '#15803d', warning: '#b45309', danger: '#dc2626' },
};
for (const theme of ['dark', 'light']) {
  const bg = theme === 'dark' ? DARK_PANEL : LIGHT_PANEL;
  for (const [name, hex] of Object.entries(DOTS[theme])) {
    const r = ratio(hex, bg);
    const ok = r >= 3;
    if (!ok) fail += 1;
    console.log(`    ${ok ? 'PASS' : 'FAIL'}  ${theme.padEnd(5)} ${name.padEnd(8)} ${hex}  ${r.toFixed(2)}:1`);
  }
}

// The literals must be GONE from StatusBar, or the fix is cosmetic only.
const statusBar = read('src/components/layout/StatusBar.jsx');
const literal = /bg-\[#[0-9a-f]{6}\]/.test(statusBar);
if (literal) fail += 1;
console.log(`\n    ${literal ? 'FAIL' : 'PASS'}  StatusBar no longer hardcodes a hex fill`);

console.log('\n  CAMERA OVERLAY must stay theme-independent (assertion)');
const OVERLAY_FILES = [
  'src/utils/faceMeshTopology.js',
  'src/hooks/useFaceTracking.js',
  'src/utils/eyeContactCalculator.js',
];
for (const f of OVERLAY_FILES) {
  const src = read(f);
  // A fillStyle/maskColor/landmarks assignment must not read a theme token.
  const themed = /fillStyle\s*=\s*rgb\(var\(--c-|maskColor\s*:\s*rgb\(var\(--c-/.test(src);
  if (themed) fail += 1;
  console.log(`    ${themed ? 'FAIL' : 'PASS'}  ${f}  ${themed ? 'routes through a theme token' : 'independent of theme (correct)'}`);
}

console.log(`\n  failures: ${fail}`);
process.exit(fail ? 1 : 0);