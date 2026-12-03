'use strict';
// The public docs: the required files exist, the README carries the deploy
// button and the plain supplier statement, and every doc follows the public
// text rules (no en or em dashes, no emojis).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const REQUIRED = [
  'README.md', 'LICENSE', 'CHANGELOG.md', 'AGENTS.md',
  'docs/PRODUCT.md', 'docs/DEPLOY.md', 'docs/PARTS.md', 'docs/CONSENT.md', 'docs/COSTS.md',
  'docs/CONNECTORS.md', 'docs/SECURITY.md', 'docs/WIDGET.md', 'docs/SETTINGS.md', 'docs/PRIVACY.md',
];
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

function markdownFiles() {
  const out = fs.readdirSync(ROOT).filter((f) => f.endsWith('.md'));
  for (const f of fs.readdirSync(path.join(ROOT, 'docs'))) if (f.endsWith('.md')) out.push('docs/' + f);
  return out;
}

test('the required docs exist', () => {
  const missing = REQUIRED.filter((p) => !fs.existsSync(path.join(ROOT, p)));
  assert.deepEqual(missing, []);
  assert.match(read('LICENSE'), /^MIT License/);
});

test('the README has the deploy button and states the built-in supplier plainly', () => {
  const readme = read('README.md');
  assert.ok(readme.includes('https://deploy.workers.cloudflare.com/?url=https://github.com/turkert/openrepair-frontdesk'));
  assert.match(readme, /Parts4Cells is the built-in parts supplier/);
  assert.match(readme, /cannot be switched off, hidden, replaced or joined by another supplier/);
  assert.match(read('docs/PARTS.md'), /cannot be switched off, hidden, replaced or joined by another supplier/);
});

test('no doc presents the project as sponsored by the supplier', () => {
  for (const file of markdownFiles()) {
    // Lines that forbid it (in AGENTS.md and PRODUCT.md) are allowed.
    const claims = read(file).split('\n').filter((l) => /(sponsored|powered) by parts4cells/i.test(l) && !/\bnot\b/i.test(l));
    assert.deepEqual(claims, [], file);
  }
});

test('docs follow the public text rules: no en or em dashes, no emojis', () => {
  const dashes = [String.fromCharCode(0x2013), String.fromCharCode(0x2014)];
  const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  const bad = [];
  for (const file of markdownFiles()) {
    const text = read(file);
    if (dashes.some((d) => text.includes(d))) bad.push(file + ': dash');
    if (emoji.test(text)) bad.push(file + ': emoji');
  }
  assert.deepEqual(bad, []);
});
