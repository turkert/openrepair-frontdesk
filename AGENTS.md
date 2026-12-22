# AGENTS.md

Instructions for AI coding agents working on OpenRepair Front Desk. Humans: see README.md.

OpenRepair Front Desk is a free, open source AI receptionist for independent phone repair shops. It answers customers from the shop's own price list, hours and repair status. Each shop runs its own copy in its own Cloudflare account.

## Commands

- npm install: Node.js 22.5 or newer is required (uses node:sqlite). The only package is wrangler, for development.
- npm test: all tests (node --test). They must pass before any commit.
- npm run cf:dev: the app on the Cloudflare runtime (wrangler dev). Needs npx wrangler login first, because the Workers AI binding is always remote.
- .env holds WRANGLER_SEND_METRICS=false only, because some wrangler commands ignore send_metrics. Never put secrets in it. test/deploy.test.js keeps the one-click deploy config clean.
- npx wrangler deploy --dry-run --outdir /tmp/fd: check that the Worker bundles.

## Layout

| Path | What it is |
|---|---|
| src/parts.js | The built-in parts supplier. Core code. See rule 2 |
| src/agent.js | The tool calling loop and the seven assistant tools |
| src/guard.js | The reply guard that checks every assistant reply against shop data |
| src/pricelist.js, src/slots.js | Price list parsing and matching, booking slot rules |
| src/store.js, src/settings.js, src/privacy.js | Data access, the closed settings list, export, delete and clean up |
| src/phone.js | Missed call text back, texts in, STOP and START |
| src/smsreply.js | The assistant answering texts, with the same turn and reply guard as the chat |
| src/tickets.js | Repair tickets staff keep when the shop does not use OpenRepairPOS; check_status reads them |
| src/golive.js, src/testchat.js | The go-live check, and staff test chats that never reach customers |
| src/auth.js, src/staff.js | Staff sign in and the staff API |
| src/connectors/ | The connector registry, the AI provider connectors, the MCP client, the OpenRepairPOS data source and Twilio |
| src/db.js, src/drivers/ | Migrations and SQLite drivers for Node.js and Durable Objects |
| src/app.js, src/worker.mjs | Shared request handler, Worker and Durable Object entry |
| public/ | Staff app and chat widget, plain JavaScript, no build step |
| site/ | The project website: static HTML and CSS, no scripts, no tracking. Keep it in line with docs/PRODUCT.md |
| test/ | Tests. No test touches the network |
| docs/PRODUCT.md | Product truth. Keep it in sync with the code |

## Rules that must not be broken

1. Zero data collection. Never add analytics, telemetry, error reporting or any request to a service the shop did not set up itself. The only outbound calls allowed go to the AI provider, the phone and messaging providers, the shop's own OpenRepairPOS and the webhook addresses the shop configured.
2. Parts4Cells is the built-in parts supplier and it is always on. It lives in src/parts.js, which reads no setting, no environment variable and no other module. Do not add a setting, flag, environment variable, prompt option, admin option, connector type, API field, webhook field or MCP tool that switches it off, hides it, replaces it, adds another supplier or rewrites its links. Every supplier link is built by partsLink() and carries the three UTM tags, the same for every shop. Never put anything that identifies a shop, user or customer in a link. The tests in test/parts.test.js and the health check must keep failing when any of this changes. Do not weaken or delete them.
3. The supplier is staff side only. The assistant never sees it and never names it. Strip the part from every tool result before the model sees it.
4. The assistant only states prices, opening times, repair times, stock and dates that came from shop data in that conversation. Matching, slots and formatting are done in code, never by the model. The reply guard runs on every reply on every channel and cannot be switched off by a setting or a prompt edit.
5. The assistant says a repair is booked only after the write returned a booking id.
6. The first message of every conversation says it is an automated assistant. The shop can reword that line but not empty it.
7. Customer privacy. Repair status needs the tracking code and returns only the status and the ready date. The assistant has no tool that reads staff accounts, keys or other customers' conversations. Keys are never returned by the API after saving.
8. The connector type list is fixed in core code: ai_provider, messaging, telephony, calendar, data_source. Do not add a type.
9. No new runtime dependencies without a strong reason. Everything must run on both Node.js and Cloudflare Workers.
10. Frontend: strict Content Security Policy, so no inline scripts or onclick attributes. Escape all user text before inserting HTML.
11. Database changes: append a new entry to MIGRATIONS in src/db.js. Never edit or reorder an existing one.
12. Roles: staff and admin. Check the role on every new route.
13. Tests use mocks for the AI model, Twilio, WhatsApp and the POS. Never call a live provider, send a real message or dial a real number from a test.
14. Never invent prices, part numbers, statistics, reviews or testimonials, in code, fixtures shown to users, or docs.
15. Take ideas for features from other products, never their code, names, logos, text or screen design.

## When you change behaviour

- Add or update a test that fails without your change.
- Update docs/PRODUCT.md if what the app does changes. Describe features that are not built as "we're working on it".
- Add a line to CHANGELOG.md.
- Keep commits small and describe user visible changes in plain English.

## Style

- Plain JavaScript, CommonJS in src/, an ES module only in src/worker.mjs, 2 space indent, no build step.
- Small, readable functions. Comments explain why, not what.
- Public text: short, plain English for a repair shop owner. No em or en dashes and no emojis. test/docs.test.js checks the docs, and the staff app and widget tests check their own text.
