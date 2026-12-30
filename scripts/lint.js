'use strict';
/* Deterministic syntax lint for this plain-JS Electron project. Type checking is
   separate (tsconfig.json); generated files and downloaded dependencies excluded. */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const root = path.join(__dirname, '..');
const roots = ['main.js', 'preload.js', 'src', 'renderer', 'scripts', 'tests'];
const files = [];
function walk(p) {
  if (!fs.existsSync(p)) return;
  const st = fs.statSync(p);
  if (st.isFile()) { if (/\.js$/i.test(p)) files.push(p); return; }
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'release' || e.name.startsWith('.')) continue;
    walk(path.join(p, e.name));
  }
}
for (const entry of roots) walk(path.join(root, entry));
let failed = 0;
for (const file of files) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status !== 0) { failed++; process.stderr.write(`${path.relative(root, file)}\n${r.stderr || r.stdout}`); }
}
console.log(failed ? `✗ syntax lint: ${failed}/${files.length} failed` : `✓ syntax lint: ${files.length} JavaScript files`);
process.exit(failed ? 1 : 0);
