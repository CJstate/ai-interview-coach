/**
 * WCAG contrast audit for the theme tokens.
 *
 * The report was "on the dark theme everything is readable but the numbers are not" and "some
 * things vanish on the light theme". Both are contrast failures, and guessing at them from the
 * hex values by eye is exactly how they got shipped. This computes the real ratio for every
 * text token against the surface it is actually drawn on.
 *
 * WCAG AA: 4.5:1 for body text, 3:1 for large text (>=24px, or >=18.66px bold) and UI borders.
 */
const fs = require('fs');

const css = fs.readFileSync('src/index.css', 'utf8') + '\n' + fs.readFileSync('src/styles/design-system.css', 'utf8');

/** Pull the LAST definition of each token inside one `:root[data-theme='x']` block. */
function blockFor(theme) {
  const re = new RegExp(`:root\\[data-theme='${theme}'\\]\\s*\\{`, 'g');
  const blocks = [];
  let m;
  while ((m = re.exec(css)) !== null) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    blocks.push(css.slice(start, i - 1));
  }
  return blocks;
}

/** Later blocks override earlier ones for equal specificity, so merge in source order. */
function tokensFor(theme) {
  const merged = {};
  for (const body of blockFor(theme)) {
    const re = /(--c-[a-z0-9-]+)\s*:\s*([^;]+);/g;
    let m;
    while ((m = re.exec(body)) !== null) {
      merged[m[1]] = m[2].trim();
    }
  }
  return merged;
}

/** "12 11 9" or "12 11 9 / 0.5" -> [r,g,b] */
function rgb(value) {
  const core = String(value).split('/')[0].trim();
  const n = core.match(/-?\d+(\.\d+)?/g);
  if (!n || n.length < 3) return null;
  return [Number(n[0]), Number(n[1]), Number(n[2])];
}

/** WCAG relative luminance. */
function lum([r, g, b]) {
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function ratio(a, b) {
  const l1 = lum(a);
  const l2 = lum(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

const PAIRS = [
  ['--c-text-primary', '--c-bg-primary', 'body text on page', 4.5],
  ['--c-text-secondary', '--c-bg-primary', 'secondary text on page', 4.5],
  ['--c-text-muted', '--c-bg-primary', 'muted text on page', 4.5],
  ['--c-text-primary', '--c-bg-secondary', 'body text on panel', 4.5],
  ['--c-text-secondary', '--c-bg-secondary', 'secondary text on panel', 4.5],
  ['--c-text-muted', '--c-bg-secondary', 'muted text on panel', 4.5],
  ['--c-text-primary', '--c-bg-elevated', 'body text on raised', 4.5],
  ['--c-text-muted', '--c-bg-elevated', 'muted text on raised', 4.5],
  ['--c-primary', '--c-bg-primary', 'accent text on page', 4.5],
  ['--c-primary', '--c-bg-secondary', 'accent text on panel', 4.5],
  ['--c-accent', '--c-bg-primary', 'accent2 text on page', 4.5],
];

let failures = 0;
for (const theme of ['dark', 'light']) {
  const t = tokensFor(theme);
  console.log(`\n  === ${theme.toUpperCase()} ===`);
  for (const [fg, bg, label, min] of PAIRS) {
    const a = rgb(t[fg]);
    const b = rgb(t[bg]);
    if (!a || !b) {
      console.log(`  ??  ${label}: token missing (${fg} or ${bg})`);
      continue;
    }
    const r = ratio(a, b);
    const pass = r >= min;
    if (!pass) failures += 1;
    console.log(
      `  ${pass ? 'PASS' : 'FAIL'}  ${r.toFixed(2).padStart(5)}:1  (min ${min})  ${label}`,
    );
  }
}

console.log(`\n  contrast failures: ${failures}`);
process.exit(failures ? 1 : 0);