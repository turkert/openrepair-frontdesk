# OpenRepair Front Desk: product truth

The single source of truth for what OpenRepair Front Desk is and does. The README, guides and anything else said about the product must agree with this file. If a feature is not listed under "What it does today", do not claim it.

- Version described: 0.1.0 (first release)
- Source code: https://github.com/turkert/openrepair-frontdesk
- License: MIT
- Made by: OpenRepair Front Desk, an independent open source project. The app has a built-in parts supplier, Parts4Cells, that cannot be changed. See PARTS.md.

## In one sentence

OpenRepair Front Desk is a free, open source AI receptionist for independent phone repair shops that answers customers from the shop's own price list and hours, and runs in the shop's own Cloudflare account.

## Who it is for

Independent phone, tablet and computer repair shops, from one technician to a small team. It is not built for chains with many locations.

## What it costs

| | Cost |
|---|---|
| The software | Free. No paid plan and no paid add-ons |
| Cloudflare | The app is designed for the free plan. Cloudflare's daily limits apply, including a daily free allowance for the AI model |
| What the shop pays its own providers | Any AI model usage beyond the free allowance or from another provider, and Twilio numbers, minutes and texts when missed call text back or texting is used. See COSTS.md |

The project does not host shops, store their data or charge for anything.

## What it does today

- Website chat widget: one script line on the shop's website. Quotes from the shop's price list, asks which model when a device name is unclear, offers free booking times from the shop's hours and slot rules, books a repair, takes a message, hands the chat to staff on request or after unanswered questions. Shows a progress line while it looks things up.
- Reply check on every reply: prices, times, dates, phone numbers, stock and booking claims must come from the shop's data in that chat, or the reply is blocked and a safe reply is sent.
- Go-live check: until the shop has an AI model, a price list, opening hours and a saved first message, the assistant does not answer questions. It takes a message and passes the chat to staff, and the staff app lists what is missing.
- Staff test chat: staff ask the assistant what a customer would ask, as often as they like, with the shop's own data, settings and AI model, before or after going live. Each answer shows what was looked up and what the reply check blocked. Nothing reaches customers, test bookings and messages are not saved, and test chats are deleted after a day. Each person sees only their own.
- Disclosure: the first message says it is an automated assistant. The shop can reword it but not empty it.
- Staff app: sign in, owner setup with an optional setup code, inbox with filters, take over, reply, hand back, close, messages taken, bookings with the part needed and its order link, parts panel, staff accounts with admin and staff roles, health banner.
- Repair tickets for shops without a POS: staff add a ticket (device, repair, customer name and phone, status, ready date, staff note) or check in a booking with one click. Each ticket gets a tracking code made of clear letters and digits, or the shop's own code. Staff change the status and ready date, mark it picked up, reopen it, and find tickets by code, name, phone or device; admins delete. The assistant's status check reads these tickets by exact code and tells only the status and ready date. With OpenRepairPOS connected, tickets stay in the POS and this page says so.
- Settings: shop details, opening hours with split days, closed dates, price list CSV upload with preview and CSV download, greeting, disclosure, tone, ready answers, extra instructions, handoff words and topics, after hours behaviour, booking rules, AI provider, model and key, phone (Twilio keys, the phone that rings first, ring time, missed call text and how often, who answers texts and when), conversation retention.
- AI providers: Workers AI (default), any OpenAI compatible service, Anthropic.
- OpenRepairPOS as the data source, chosen in Settings: live prices, bookings into POS appointments, and repair status by tracking code (status and ready date only). If the POS does not answer, the assistant offers to take a message. See docs/CONNECTORS.md.
- Missed call text back with the shop's own Twilio account: calls to the Twilio number ring the shop's phone; a caller nobody answered gets one text, at most once in the period the shop sets. Texts from customers land in the inbox as SMS conversations and staff reply by text, or the assistant does (next point). STOP and START replies are honoured and kept. Every Twilio request is checked with its signature. See docs/CONNECTORS.md and docs/CONSENT.md.
- The assistant answering texts, off until the shop switches it on in Settings: it answers texts to the Twilio number with the same tools, go-live check and reply check as the website chat. Its first text in a conversation says it is automated and how to stop texts. It uses the number the customer texts from for a booking. Two quick texts get one reply. It goes quiet when a person is needed or staff take over, until staff hand the conversation back, and it can be limited to opening hours. It never answers a number that replied STOP, and it sends at most 40 texts per conversation a day. A reply that could not be sent shows in the inbox and the conversation waits for staff.
- Conversations: download one or all as JSON or CSV, delete one or all, daily automatic clean up after the chosen number of days.
- Health check at /health and /api/health.

## What we're working on (not available yet)

Do not claim these as available. Public wording: "We're working on it." Never give dates.

- WhatsApp, booking confirmations and reminders.
- Webhooks, an API and an MCP server.
- Knowledge base from documents, calendar connectors.
- Voice calls with transfer to a person.
- Analytics, more than one location, social messages.

## The parts supplier

Parts4Cells is the built-in parts supplier, the same as in OpenRepairPOS. It cannot be switched off, hidden, replaced or joined by another supplier. It shows only to staff. The assistant never mentions a supplier to customers.

## Security and data

Each shop's data is in its own Cloudflare account. The app sends no analytics or usage data to the project or anyone else.

## Rules for the shop to know

The assistant tells customers it is automated. Rules about messages, automated calls and recording differ by place, and the shop must follow its local rules. See CONSENT.md.

## Wording rules

- Say "free and open source". Always add that the shop pays its own providers for usage.
- Do not present the project as a Parts4Cells product or as sponsored by Parts4Cells. Do say plainly that Parts4Cells is the built-in supplier and cannot be changed.
- Do not name competitors in the product or its docs. Never use their logos, screenshots or wording.
- No invented prices, numbers, reviews or testimonials.
