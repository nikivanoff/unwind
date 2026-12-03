'use strict';
// Source files hold no control characters. A backspace byte written where a regex
// meant \b silently disabled Ask's follow-up detection from its first commit until
// the Ask eval found it (2026-12-02); the same slip had weakened a UI test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
// Every source folder, docs too: a heredoc edit once turned a path into a bell byte in a doc (2026-12-03).
// Skipped: build output, downloaded runtimes and dependencies, nothing written by hand.
const SKIP = /^(\.git|\.venv|venv|node_modules|runtime|models|dist-ui|release.*|build-config|test-results|sessions|site-kit|tools)$/;
const DIRS = fs.readdirSync(ROOT, { withFileTypes: true }).filter(e => e.isDirectory() && !SKIP.test(e.name)).map(e => e.name);
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function* files(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!['node_modules', '__pycache__', 'fixtures'].includes(entry.name)) yield* files(p); }
    else if (/\.(cjs|mjs|js|ts|tsx|css|html|json|md)$/.test(entry.name)) yield p;
  }
}

test('no control characters in JavaScript, TypeScript, CSS or docs sources', () => {
  const bad = [];
  for (const dir of DIRS) for (const file of files(path.join(ROOT, dir))) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const m = line.match(CONTROL);
      if (m) bad.push(`${path.relative(ROOT, file)}:${i + 1} (0x${m[0].charCodeAt(0).toString(16).padStart(2, '0')})`);
    });
  }
  assert.deepEqual(bad, []);
});
