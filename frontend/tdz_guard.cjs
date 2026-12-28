/**
 * Temporal Dead Zone guard.
 *
 * WHY THIS EXISTS
 * ---------------
 * A `const` is in the temporal dead zone from the start of its block until the declaration
 * executes. A render-time statement that touches it first throws
 * `ReferenceError: Cannot access 'x' before initialization`.
 *
 * ESLint, Vite and `npm run build` ALL accept this code. It is legal syntax that explodes only
 * when the browser runs it - which is exactly how `scoreRef.current = scoreAnswer` shipped in
 * Drill.jsx and made the page impossible to open. An ordering check like this one is the only
 * static check that catches it.
 *
 * SCOPE, DELIBERATELY NARROW
 * -------------------------
 * A reference inside a function body is harmless (it runs later, after the declaration). A
 * reference at component top level is fatal (it runs during render). So this only flags
 * EXECUTABLE top-level references, and ignores anything nested inside a callback.
 *
 * Two earlier versions of this file reported zero hazards on a file that provably contained the
 * bug - one because the indent was hardcoded to 4-6 spaces while component bodies use 2, and
 * one because an operator character class was written in an invalid range order and threw.
 * It now derives the indent from the code and is verified against an injected fault.
 */
const fs = require('fs');
const path = require('path');

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.jsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Leading-whitespace width of a line. */
const indentOf = (l) => (l.match(/^[ \t]*/) || [''])[0].length;

/**
 * For each line, the stack of enclosing `{` character offsets.
 *
 * Depth is NOT enough: two sibling functions both sit at depth 1, so a depth-based grouping
 * compares a reference in one function against a declaration in another and invents hazards that
 * do not exist. The full offset chain is a true scope identity - only lines with an identical
 * chain are in the same block.
 */
function scopeSignatures(lines) {
  const sigs = [];
  const stack = [];
  let quote = null;
  let lineStart = 0;
  for (const line of lines) {
    sigs.push(stack.join(','));
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (quote) {
        if (c === '\\') i += 1;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === '`') quote = c;
      else if (c === '{') stack.push(lineStart + i);
      else if (c === '}') stack.pop();
    }
    lineStart += line.length + 1;
  }
  return sigs;
}

/** Does this line start a new `const|let|class NAME` binding? */
function declares(line) {
  // Skip destructuring: `const [a, b] = ...` and `const {a} = ...` bind several names at once
  // and are not tracked here.
  if (/^\s*(?:const|let)\s*[[{]/.test(line)) return null;
  const m = line.match(/^\s*(?:const|let|class)\s+([A-Za-z_$][\w$]*)\s*=/);
  return m ? m[1] : null;
}

/** Does this line merely REFERENCE `name` in an executable statement? */
function references(line, name) {
  // Must actually touch it, not just mention it inside a string literal.
  const stripped = line
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, '``');

  const re = new RegExp(`\\b${name}\\b`, 'g');
  let m;
  while ((m = re.exec(stripped)) !== null) {
    /*
      A property KEY is not a reference. In `{ en: [], zh: [] }` the `zh` is a literal key and
      has nothing to do with an unrelated `const zh` elsewhere in the file - matching it was the
      last false positive this produced. A key is always immediately followed by `:`; a genuine
      variable reference is not.
    */
    const after = stripped[m.index + name.length];
    if (after === ':') continue;
    return true;
  }
  return false;
}

const files = walk(process.argv[2] || 'src');
let hazards = 0;
let bodies = 0;

for (const f of files) {
  const lines = stripComments(fs.readFileSync(f, 'utf8')).split(/\r?\n/);
  const sig = scopeSignatures(lines);

// name -> { line, sig }. Sibling blocks each declare their own names, so a declaration is
    // recorded WITH its scope; comparing across siblings invents hazards that do not exist.
    const decls = new Map();
    lines.forEach((l, i) => {
      const n = declares(l);
      if (n && !decls.has(n)) decls.set(n, { line: i, sig: sig[i] });
    });

  // Group line indices by exact scope identity, preserving order.
  const groups = new Map();
  lines.forEach((_, i) => {
    if (!groups.has(sig[i])) groups.set(sig[i], []);
    groups.get(sig[i]).push(i);
  });

  for (const [scopeSig, idxs] of groups) {
    if (!scopeSig || idxs.length < 4) continue;
    bodies += 1;

    // Indent of the body = the smallest non-zero indent among its lines.
    const indents = idxs.map((i) => indentOf(lines[i])).filter((n) => n > 0);
    if (!indents.length) continue;
    const indent = Math.min(...indents);

    for (const i of idxs) {
      const line = lines[i];
      if (indentOf(line) !== indent) continue;
      if (declares(line)) continue;
      // Declarations of destructured params etc. are not statements; skip control flow.
      if (/^\s*(?:return|if|for|while|switch|catch|export|import)\b/.test(line)) continue;
      // Must contain an assignment, a compound assignment, or an update.
      if (!/[+\-*/]?=(?![=>])|(?:\+\+|--)/.test(line)) continue;

for (const [name, decl] of decls) {
          /*
            Visible only in its own block or a nested one. A declaration in a SIBLING block is
            a different binding entirely and must never be compared against this reference.
            Because signatures are comma-joined offset chains, "enclosing" is exactly the
            prefix test.
          */
          const enclosing = decl.sig === scopeSig || scopeSig.startsWith(`${decl.sig},`);
          if (!enclosing) continue;
          if (i >= decl.line) continue;
          if (!references(line, name)) continue;
          console.log(`  TDZ  ${f}:${i + 1}  touches '${name}' declared at line ${decl.line + 1}`);
          console.log(`         ${line.trim().slice(0, 88)}`);
          hazards += 1;
        }
    }
  }
}

console.log(`\n  files: ${files.length}   bodies: ${bodies}   TDZ hazards: ${hazards}`);
process.exit(hazards ? 1 : 0);