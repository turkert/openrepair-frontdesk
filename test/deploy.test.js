'use strict';
// The one-click deploy. The Deploy to Cloudflare button copies this repository
// and runs npx wrangler deploy in the shop's own account with nothing set up
// beforehand. These tests keep the config deployable from that clean state and
// keep the wrangler tool from sending usage data.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(ROOT, p));

// Strips // and /* */ comments outside strings, then parses. Enough for our own
// wrangler.jsonc, which has no trailing commas.
function parseJsonc(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') { out += text[++i]; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && text[i + 1] === '*') { i = text.indexOf('*/', i + 2) + 1; continue; }
    out += c;
  }
  return JSON.parse(out);
}

function dotenvKeys(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    out[t.slice(0, eq).trim()] = t.slice(eq + 1).replace(/\s+#.*$/, '').trim();
  }
  return out;
}

const cfg = parseJsonc(read('wrangler.jsonc'));
const pkg = JSON.parse(read('package.json'));

test('wrangler.jsonc names an entry that exists and a sane compatibility date', () => {
  assert.equal(cfg.name, 'openrepair-frontdesk');
  assert.ok(exists(cfg.main), cfg.main + ' is missing');
  assert.match(cfg.compatibility_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(new Date(cfg.compatibility_date) <= new Date(), 'compatibility date is in the future');
  assert.ok(cfg.compatibility_flags.includes('nodejs_compat'));
});

test('the shop database is a SQLite Durable Object the free plan can create', () => {
  const b = cfg.durable_objects.bindings;
  assert.deepEqual(b, [{ name: 'SHOP', class_name: 'Shop' }]);
  assert.match(read(cfg.main), /export class Shop\b/);
  const tags = cfg.migrations.map((m) => m.tag);
  assert.equal(new Set(tags).size, tags.length, 'migration tags must be unique');
  assert.ok(cfg.migrations[0].new_sqlite_classes.includes('Shop'), 'first migration must create Shop with SQLite');
  for (const m of cfg.migrations) assert.equal(m.new_classes, undefined, 'key-value Durable Objects are not on the free plan');
});

test('Workers AI and the staff app files are bound', () => {
  assert.equal(cfg.ai.binding, 'AI');
  assert.equal(cfg.ai.remote, undefined);
  assert.equal(cfg.assets.binding, 'ASSETS');
  assert.equal(cfg.assets.run_worker_first, true);
  for (const f of ['index.html', 'app.js', 'widget.js']) assert.ok(exists(path.join(cfg.assets.directory, f)), f + ' missing from assets');
});

test('nothing in the config ties it to one account or needs setting up first', () => {
  for (const key of ['account_id', 'routes', 'route', 'kv_namespaces', 'd1_databases', 'r2_buckets', 'services', 'env', 'build']) {
    assert.equal(cfg[key], undefined, key + ' would break a clean one-click deploy');
  }
  assert.deepEqual(Object.keys(cfg.vars), ['PASSWORD_ITERATIONS']);
  for (const k of Object.keys(cfg.vars)) assert.doesNotMatch(k, /KEY|TOKEN|SECRET|CODE|PASSWORD$/, 'secrets never go in vars');
});

test('the deploy asks for the optional setup code and explains it', () => {
  const ex = dotenvKeys(read('.dev.vars.example'));
  assert.deepEqual(Object.keys(ex), ['SETUP_CODE']);
  assert.equal(ex.SETUP_CODE, '', 'no sample value that a shop might keep');
  const d = pkg.cloudflare.bindings.SETUP_CODE.description;
  assert.match(d, /first staff account/);
  assert.doesNotMatch(d, /[–—]/);
  assert.match(read('.gitignore'), /^\.dev\.vars$/m);
});

test('the wrangler tool sends no usage data, also where send_metrics is not read', () => {
  assert.equal(cfg.send_metrics, false);
  // Wrangler 4.170 still posts some events (dev command events, deploy
  // autoconfig events) with send_metrics false. The variable below stops them
  // and wrangler reads .env for every command, including npx wrangler deploy
  // in Cloudflare's own build.
  assert.equal(dotenvKeys(read('.env')).WRANGLER_SEND_METRICS, 'false');
  assert.doesNotMatch(read('.gitignore'), /^\.env$/m, '.env must stay in the repository');
});

test('package.json installs cleanly in Cloudflare builds', () => {
  assert.equal(pkg.dependencies, undefined, 'no runtime dependencies');
  assert.ok(pkg.devDependencies.wrangler);
  assert.ok(exists('package-lock.json'));
  assert.equal(pkg.scripts.deploy, 'wrangler deploy');
  assert.equal(pkg.scripts.build, undefined, 'no build step');
  assert.equal(pkg.repository.url, 'https://github.com/turkert/openrepair-frontdesk.git');
  assert.ok(read('README.md').includes('https://deploy.workers.cloudflare.com/?url=https://github.com/turkert/openrepair-frontdesk)'));
});

test('the version is the same in package.json, PRODUCT.md and the changelog', () => {
  const v = pkg.version;
  assert.match(v, /^\d+\.\d+\.\d+$/);
  assert.ok(read('docs/PRODUCT.md').includes('- Version described: ' + v + ' '), 'PRODUCT.md describes another version');
  const firstSection = read('CHANGELOG.md').match(/^## (.+)$/m)[1];
  assert.ok(firstSection === 'Unreleased' || firstSection.startsWith(v + ' '), 'CHANGELOG.md top section: ' + firstSection);
});
