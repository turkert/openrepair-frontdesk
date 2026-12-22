# OpenRepair Front Desk

A free, open source AI receptionist for independent phone repair shops. It answers your customers from your own price list and opening hours, books repairs into your own calendar of slots, takes messages and hands the chat to a person on your team when needed. You run it in your own Cloudflare account and you own all of its data.

Website: https://openrepairdesk.com

**Status:** early. The website chat, the staff app and the settings work and are tested. Version 0.1.0 is the first release. Some parts are still being built. See "What works today" below.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/turkert/openrepair-frontdesk)

## Set it up

1. Click the button above and sign in to Cloudflare (or create a free account).
2. Cloudflare asks for SETUP_CODE. Type a code that only you know (recommended), or leave it empty.
3. Click Deploy. Cloudflare copies the project to your account and gives you a web address that ends in workers.dev.
4. Open that address and create the owner account. If you set a SETUP_CODE, setup asks for it. If you left it empty, the first person to open the address becomes the admin, so do this right away. See [docs/DEPLOY.md](docs/DEPLOY.md).
5. In Settings, enter your shop name, time zone and opening hours, upload your price list as a CSV file, and read and save the automated assistant line.
6. Add one line to your website to show the chat button. See [docs/WIDGET.md](docs/WIDGET.md).

## What works today

- Website chat widget. It quotes prices from your price list, offers free booking times from your opening hours and slot rules, books a repair, takes a message and hands the chat to your staff. Replies show a progress line while the assistant looks things up.
- A reply check on every answer. The assistant may only state prices, times and dates that came from your own data in that chat. Anything else is blocked and the customer gets a safe reply instead.
- A go-live check. Until your AI model, price list, opening hours and the automated assistant line are saved, the assistant only takes messages and passes chats to your staff. The inbox shows what is missing.
- A test chat for staff. Ask the assistant anything a customer would ask, as often as you like, and see what it looked up and what the reply check blocked. Nothing reaches customers and test bookings are not saved. It works before you go live.
- The assistant tells every customer it is an automated assistant. You can reword that line, but not remove it.
- Staff app: inbox, take over a chat, reply, hand back, close, messages taken, bookings, staff accounts with admin and staff roles.
- Repair tickets if you do not use a POS: add a ticket when a device comes in, or check in a booking with one click, and give the customer the tracking code. Change the status and ready date as you go. When a customer asks about their repair with the code, the assistant tells them the status and ready date, nothing else.
- Settings for everything the assistant does: shop details, opening hours with split days and closed dates, price list upload with a preview, greeting, tone, ready answers, handoff words, booking rules and the AI model.
- Live prices, bookings and repair status from your own [OpenRepairPOS](https://github.com/turkert/openrepairpos) if you use it, or from a price list you upload. See [docs/CONNECTORS.md](docs/CONNECTORS.md).
- Your choice of AI model: Workers AI in your own Cloudflare account by default, any OpenAI compatible service, or Anthropic, with your own key.
- Missed call text back with your own Twilio account: calls ring your own phone first, a caller nobody answered gets one text, and replies come to the inbox where staff answer them by text. STOP replies are honoured. See [docs/DEPLOY.md](docs/DEPLOY.md#phone-features).
- The assistant can answer texts too, if you switch it on. It quotes, books, checks repairs and takes messages by text with the same reply check as on your website, and passes the conversation to staff when a person is needed.
- Download conversations as JSON or CSV, delete one or all, and automatic clean up after a number of days you choose. See [docs/PRIVACY.md](docs/PRIVACY.md).

## What we're working on

These are not available yet.

- WhatsApp, booking confirmations and reminders.
- Webhooks, an API and an MCP server.
- Voice calls with transfer to a person.

## What it costs

The software is free forever. There is no paid plan and no paid add-on. It is designed for the Cloudflare free plan. You pay your own providers directly for what you use beyond their free allowances: the AI model, and your Twilio number, minutes and texts if you use missed call text back or let the assistant answer texts. We receive nothing and see nothing. See [docs/COSTS.md](docs/COSTS.md).

## No data collection

The app sends no analytics, telemetry or usage data to this project or anyone else. Customer messages go only to the AI provider you choose so it can write a reply. See [docs/SECURITY.md](docs/SECURITY.md).

## Parts supplier

Parts4Cells is the built-in parts supplier, the same as in [OpenRepairPOS](https://github.com/turkert/openrepairpos). It cannot be switched off, hidden, replaced or joined by another supplier, and there is no setting for it. It shows only to your staff: every booked repair shows the part needed with an order link, and the staff inbox has a parts panel. The assistant never mentions any supplier to your customers. Order links carry tags that say only which placement the click came from. See [docs/PARTS.md](docs/PARTS.md).

OpenRepair Front Desk is an independent open source project.

## Docs

- [docs/DEPLOY.md](docs/DEPLOY.md): deploy, update and remove
- [docs/WIDGET.md](docs/WIDGET.md): add the chat to your website
- [docs/SETTINGS.md](docs/SETTINGS.md): every setting and the price list format
- [docs/PRIVACY.md](docs/PRIVACY.md): download, delete and clean up conversations
- [docs/CONSENT.md](docs/CONSENT.md): telling customers it is automated, and your local rules
- [docs/COSTS.md](docs/COSTS.md): what is free and what you pay your providers
- [docs/CONNECTORS.md](docs/CONNECTORS.md): AI and other providers
- [docs/SECURITY.md](docs/SECURITY.md): where data lives and how to report a problem
- [docs/PARTS.md](docs/PARTS.md): the built-in parts supplier
- [docs/PRODUCT.md](docs/PRODUCT.md): what the product does today

## For developers

Node.js 22.5 or newer. No runtime dependencies.

```
npm install
npm test
npx wrangler login
npm run cf:dev
```

The app runs on your computer, but the Workers AI binding always reaches Cloudflare, so cf:dev needs you signed in to your own Cloudflare account.

Read [AGENTS.md](AGENTS.md) before you change code.

## License

MIT. See [LICENSE](LICENSE).
