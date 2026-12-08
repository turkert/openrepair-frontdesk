'use strict';
// The project website in site/: a static page with no scripts, no outside
// fonts and no tracking, that follows the public text rules and says the same
// things as docs/PRODUCT.md (supplier statement, honest costs, early status).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SITE = path.join(__dirname, '..', 'site');
const HTML = fs.readFileSync(path.join(SITE, 'index.html'), 'utf8');
const CSS = fs.readFileSync(path.join(SITE, 'style.css'), 'utf8');
const HEADERS = fs.readFileSync(path.join(SITE, '_headers'), 'utf8');
const textOf = (html) => html.replace(/<[^>]+>/g, ' ');

test('the website loads nothing from other sites and runs no script', () => {
  assert.doesNotMatch(HTML, /<script|<iframe|\son[a-z]+=/i);
  // A canonical link names the site's own address and loads nothing.
  const loading = HTML.replace(/<link rel="canonical"[^>]*>/g, '');
  for (const m of loading.matchAll(/<(?:link|img|source)[^>]+(?:href|src)="([^"]+)"/gi)) {
    assert.doesNotMatch(m[1], /^(https?:)?\/\//, 'loaded from another site: ' + m[1]);
  }
  assert.doesNotMatch(CSS, /@import|url\(\s*['"]?(https?:)?\/\//i);
  assert.doesNotMatch(HTML + CSS, /google-analytics|googletagmanager|gtag\(|plausible\.io|matomo|facebook\.net|sendBeacon/i);
  assert.match(HEADERS, /Content-Security-Policy: default-src 'none'/);
});

test('the website follows the public text rules', () => {
  const text = HTML + CSS;
  assert.ok(![0x2013, 0x2014].some((c) => text.includes(String.fromCharCode(c))), 'no en or em dashes');
  assert.doesNotMatch(text, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emojis');
  // No invented prices, numbers of customers, reviews or testimonials.
  assert.doesNotMatch(textOf(HTML), /[$€£₺]\s?\d|\d+\s?(shops|customers|users) (use|trust)|testimonial|rated \d|\bstars?\b/i);
});

test('the website states the supplier plainly, the honest costs and the early status', () => {
  const text = textOf(HTML).replace(/\s+/g, ' ');
  assert.match(text, /Parts4Cells is the built-in parts supplier/);
  assert.match(text, /cannot be switched off, hidden, replaced or joined by another supplier/);
  assert.doesNotMatch(text, /(sponsored|powered) by parts4cells/i);
  assert.match(text, /You pay your own providers directly/);
  assert.match(text, /Early version: 0\.1\.0 is the first release/);
  assert.match(text, /We're working on it/);
  assert.ok(HTML.includes('https://deploy.workers.cloudflare.com/?url=https://github.com/turkert/openrepair-frontdesk'));
});

test('every picture on the website exists, is small, and has a description', () => {
  const imgs = [...HTML.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(imgs.length >= 6, 'the website shows the product: ' + imgs.length);
  for (const tag of imgs) {
    const src = /src="([^"]+)"/.exec(tag)[1];
    const file = path.join(SITE, src);
    assert.ok(fs.existsSync(file), src);
    assert.ok(fs.statSync(file).size < 200 * 1024, src + ' is under 200 KB');
    assert.match(tag, /alt="[^"]{20,}"/, src + ' has a real description');
    assert.match(tag, /width="\d+" height="\d+"/, src + ' has its size, so the page does not jump');
  }
});
