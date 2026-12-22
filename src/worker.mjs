// OpenRepair Front Desk on Cloudflare (the one-click "Deploy to Cloudflare" version).
// All data lives in one Durable Object with built-in SQLite, one shop per
// deployment, in the shop's own Cloudflare account. Nothing is sent to us.
import { DurableObject } from 'cloudflare:workers';
import { createDb } from './db.js';
import { durableDriver } from './drivers/durable.js';
import { createApp } from './app.js';
import { getSettings } from './settings.js';
import { providerFor } from './connectors/ai.js';

const CLEANUP_FIRST_MS = 60 * 1000;
const CLEANUP_RETRY_MS = 60 * 60 * 1000;
const CLEANUP_EVERY_MS = 24 * 60 * 60 * 1000;

export class Shop extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const db = createDb(durableDriver(ctx.storage)).migrate();
    // The AI provider is the one chosen in Settings (Workers AI in this account
    // by default), read again for every message. If it is not set up, the
    // assistant gives its safe reply and passes chats to staff.
    // The parts self check runs inside createApp, once per start.
    const ai = env.AI;
    // SETUP_CODE (optional secret) and PASSWORD_ITERATIONS are the shop's own
    // Cloudflare settings, as in OpenRepairPOS. Neither has anything to do with parts.
    // The staff app script (public/app.js) is read once at start so the parts
    // self check can confirm both placement markers are still in it. No request
    // is handled until this is done.
    ctx.blockConcurrencyWhile(async () => {
      let appScript = '';
      try {
        const res = env.ASSETS ? await env.ASSETS.fetch(new Request('https://assets.local/app.js')) : null;
        appScript = res && res.ok ? await res.text() : '';
      } catch (e) {
        appScript = '';
      }
      this.app = createApp({
        db,
        appScript,
        provider: () => providerFor(getSettings(db), { ai }),
        // The assistant answers a text after Twilio has had its response.
        background: (promise) => ctx.waitUntil(promise),
        setupCode: env.SETUP_CODE || '',
        passwordIterations: Number(env.PASSWORD_ITERATIONS) || undefined,
      });
      // The daily clean up of old conversations (retention_days in Settings).
      if ((await ctx.storage.getAlarm()) == null) await ctx.storage.setAlarm(Date.now() + CLEANUP_FIRST_MS);
    });
  }

  // Durable Object alarm: delete what is older than the shop's retention
  // setting, then come back tomorrow, or in a minute when more is left.
  async alarm() {
    let next = CLEANUP_EVERY_MS;
    try {
      const r = this.app.housekeeping(Date.now());
      if (r.more) next = CLEANUP_FIRST_MS;
    } catch (e) {
      next = CLEANUP_RETRY_MS;
    }
    await this.ctx.storage.setAlarm(Date.now() + next);
  }

  fetch(request) {
    const serveAsset = this.env.ASSETS
      ? (pathname) => this.env.ASSETS.fetch(new URL(pathname, request.url))
      : null;
    return this.app.handle(request, serveAsset, request.headers.get('cf-connecting-ip') || '');
  }
}

export default {
  fetch(request, env) {
    return env.SHOP.get(env.SHOP.idFromName('shop')).fetch(request);
  },
};
