'use strict';
// Staff accounts and sign in, matched to OpenRepairPOS src/auth.js:
// PBKDF2-SHA256 password hashes with the iteration count stored in each hash,
// signed session tokens of the form userId.sessionVersion.expiry.signature,
// and a session_version per user so signing out, a new password, a role change
// or deactivation ends every session of that user at once.
//
// Differences from the POS: two roles (admin and staff), functions take the
// database as their first argument like the rest of Front Desk, and nothing
// here reads environment variables. The optional setup code and the hashing
// strength are handed in by the caller (src/worker.mjs reads SETUP_CODE and
// PASSWORD_ITERATIONS from the shop's own Cloudflare settings).
//
// Only node:crypto is used, so this runs on Node and on Cloudflare
// (nodejs_compat).

const crypto = require('node:crypto');

const ROLES = Object.freeze(['admin', 'staff']);
const SESSION_DAYS = 14;
const DEFAULT_ITERATIONS = 100000; // same as the POS wrangler.jsonc
const MIN_PASSWORD = 8;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class AuthError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const nowIso = (now) => new Date(now == null ? Date.now() : now).toISOString();
const timingEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function hashPassword(password, iterations = DEFAULT_ITERATIONS) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(String(password), salt, iterations, 32, 'sha256').toString('hex');
  return 'pbkdf2$' + iterations + '$' + salt + '$' + hash;
}

function checkPassword(password, stored) {
  const bits = String(stored || '').split('$');
  if (bits.length !== 4 || bits[0] !== 'pbkdf2') return false;
  const iterations = Number(bits[1]);
  if (!Number.isInteger(iterations) || iterations < 1) return false;
  const test = crypto.pbkdf2Sync(String(password), bits[2], iterations, 32, 'sha256');
  const want = Buffer.from(bits[3], 'hex');
  return want.length === test.length && crypto.timingSafeEqual(test, want);
}

const publicUser = (u) => (u ? Object.freeze({ id: u.id, name: u.name, email: u.email, role: u.role, active: !!u.active }) : null);

function createAuth(db, { setupCode = '', iterations = DEFAULT_ITERATIONS, now } = {}) {
  if (!db) throw new Error('createAuth needs a database');
  const rounds = Number.isInteger(Number(iterations)) && Number(iterations) >= 10000 ? Number(iterations) : DEFAULT_ITERATIONS;
  const clock = () => (now ? new Date(now()).getTime() : Date.now());
  const code = String(setupCode || '');
  const dummyHash = 'pbkdf2$' + rounds + '$' + '0'.repeat(32) + '$' + '0'.repeat(64);

  // The signing key is made once per shop and kept in its own database.
  let secret = null;
  function key() {
    if (secret) return secret;
    const row = db.get("SELECT value FROM app_secrets WHERE key = 'session'");
    if (row) secret = row.value;
    else {
      secret = crypto.randomBytes(32).toString('hex');
      db.run("INSERT INTO app_secrets (key, value) VALUES ('session', ?) ON CONFLICT(key) DO NOTHING", secret);
      secret = db.get("SELECT value FROM app_secrets WHERE key = 'session'").value;
    }
    return secret;
  }
  const sign = (payload) => crypto.createHmac('sha256', key()).update(payload).digest('base64url');

  function audit(actor, action, detail) {
    db.run('INSERT INTO audit (at, actor, action, detail) VALUES (?, ?, ?, ?)', nowIso(clock()), String(actor || ''), action, String(detail || ''));
  }

  // Brute force protection as in the POS: 10 failed sign ins per email and
  // address per 15 minutes, counted in the counters table of this shop.
  function failures(email, ip) {
    const k = 'login:' + String(email).toLowerCase() + '|' + String(ip || '');
    const since = new Date(clock() - 15 * 60000).toISOString();
    db.run("DELETE FROM counters WHERE key LIKE 'login:%' AND window_start < ?", since);
    const n = db.get('SELECT COALESCE(SUM(count), 0) AS n FROM counters WHERE key = ? AND window_start >= ?', k, since).n;
    return {
      n,
      add() {
        db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key, window_start) DO UPDATE SET count = count + 1', k, nowIso(clock()));
      },
    };
  }

  const needsSetup = () => db.get('SELECT COUNT(*) AS n FROM users').n === 0;
  const status = () => ({ setup_required: needsSetup(), setup_code_required: needsSetup() && code !== '' });

  function checkFields({ name, email, password, role }, creating) {
    if (creating && (!String(name || '').trim() || !email || !password)) throw new AuthError(400, 'Name, email and password are required.');
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 80)) throw new AuthError(400, 'Enter a name of up to 80 characters.');
    if (email !== undefined && (typeof email !== 'string' || !EMAIL_RE.test(email) || email.length > 200)) throw new AuthError(400, 'Enter a valid email address.');
    if (password !== undefined && (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > 200)) {
      throw new AuthError(400, 'Password must be at least ' + MIN_PASSWORD + ' characters.');
    }
    if (role !== undefined && !ROLES.includes(role)) throw new AuthError(400, 'Role must be one of ' + ROLES.join(', ') + '.');
  }

  function addUser({ name, email, password, role = 'staff' }, actor) {
    checkFields({ name, email, password, role }, true);
    if (db.get('SELECT 1 FROM users WHERE email = ?', email)) throw new AuthError(400, 'That email is already in use.');
    const r = db.run('INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)',
      name.trim(), email.trim(), hashPassword(password, rounds), role, nowIso(clock()));
    audit(actor, 'user.add', r.lastInsertRowid + ' ' + role);
    return publicUser(db.get('SELECT * FROM users WHERE id = ?', r.lastInsertRowid));
  }

  // The first visitor creates the owner account, as in the POS. When the shop
  // has set a setup code, it must be given.
  function setup({ name, email, password, setup_code }) {
    return db.tx(() => {
      if (!needsSetup()) throw new AuthError(403, 'Already set up.');
      if (code !== '' && !timingEqual(String(setup_code || ''), code)) throw new AuthError(403, 'Wrong setup code.');
      return addUser({ name, email, password, role: 'admin' }, 'setup');
    });
  }

  function login(email, password, ip) {
    const e = String(email || '').slice(0, 200);
    const f = failures(e, ip);
    if (f.n >= 10) throw new AuthError(429, 'Too many attempts. Try again in 15 minutes.');
    const u = db.get('SELECT * FROM users WHERE email = ? AND active = 1', e);
    // Always hash, so the answer time does not tell which emails have accounts.
    const ok = checkPassword(String(password || ''), u ? u.password_hash : dummyHash);
    if (!u || !ok) { f.add(); throw new AuthError(401, 'Wrong email or password.'); }
    return publicUser(u);
  }

  function makeSession(userId) {
    const u = db.get('SELECT session_version FROM users WHERE id = ?', userId);
    if (!u) throw new AuthError(404, 'User not found.');
    const payload = userId + '.' + u.session_version + '.' + (clock() + SESSION_DAYS * 86400000);
    return payload + '.' + sign(payload);
  }

  function readSession(token) {
    if (typeof token !== 'string' || token.length > 300) return null;
    const bits = token.split('.');
    if (bits.length !== 4 || !bits.slice(0, 3).every((b) => /^\d+$/.test(b))) return null;
    const payload = bits.slice(0, 3).join('.');
    if (!timingEqual(sign(payload), bits[3])) return null;
    if (Number(bits[2]) < clock()) return null;
    const u = db.get('SELECT * FROM users WHERE id = ? AND active = 1', Number(bits[0]));
    if (!u || u.session_version !== Number(bits[1])) return null;
    return publicUser(u);
  }

  const endSessions = (userId) => db.run('UPDATE users SET session_version = session_version + 1 WHERE id = ?', userId);

  const listUsers = () => db.all('SELECT * FROM users ORDER BY id').map(publicUser);

  function updateUser(id, patch, actor) {
    const allowed = ['name', 'email', 'password', 'role', 'active'];
    const unknown = Object.keys(patch || {}).filter((k) => !allowed.includes(k));
    if (unknown.length) throw new AuthError(400, 'Unknown field: ' + unknown.join(', '));
    const { name, email, password, role, active } = patch;
    checkFields({ name, email, password, role }, false);
    if (active !== undefined && typeof active !== 'boolean') throw new AuthError(400, 'active must be true or false.');
    return db.tx(() => {
      const cur = db.get('SELECT * FROM users WHERE id = ?', id);
      if (!cur) throw new AuthError(404, 'User not found.');
      if (email !== undefined && db.get('SELECT 1 FROM users WHERE email = ? AND id != ?', email, id)) throw new AuthError(400, 'That email is already in use.');
      const losingAdmin = cur.role === 'admin' && cur.active && ((role && role !== 'admin') || active === false);
      if (losingAdmin && db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").n <= 1) {
        throw new AuthError(400, 'The shop needs at least one active admin.');
      }
      const sets = [];
      const vals = [];
      if (name !== undefined) { sets.push('name = ?'); vals.push(name.trim()); }
      if (email !== undefined) { sets.push('email = ?'); vals.push(email.trim()); }
      if (role !== undefined) { sets.push('role = ?'); vals.push(role); }
      if (active !== undefined) { sets.push('active = ?'); vals.push(active ? 1 : 0); }
      if (password !== undefined) { sets.push('password_hash = ?'); vals.push(hashPassword(password, rounds)); }
      // Sign out everywhere when what a session stands for has changed.
      if (password !== undefined || (role !== undefined && role !== cur.role) || (active !== undefined && active !== !!cur.active)) {
        sets.push('session_version = session_version + 1');
      }
      if (sets.length) {
        db.run('UPDATE users SET ' + sets.join(', ') + ' WHERE id = ?', ...vals, id);
        audit(actor, 'user.update', id + ' ' + Object.keys(patch).filter((k) => k !== 'password').concat(password !== undefined ? ['password'] : []).join(','));
      }
      return publicUser(db.get('SELECT * FROM users WHERE id = ?', id));
    });
  }

  return Object.freeze({ status, needsSetup, setup, login, makeSession, readSession, endSessions, addUser, listUsers, updateUser });
}

module.exports = Object.freeze({ ROLES, SESSION_DAYS, AuthError, hashPassword, checkPassword, createAuth });
