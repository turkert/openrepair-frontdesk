# Changelog

All notable changes to OpenRepair Front Desk. Newest first.

## Unreleased

- The assistant can answer texts to your Twilio number. It is off until you switch it on in Settings, Phone. It quotes, books, checks repairs and takes messages by text with the same reply check as the website chat, says it is automated in its first text, and goes quiet when a person is needed or staff take over. You can limit it to opening hours. STOP is honoured, and a reply that could not be sent shows in the inbox. Each text is billed by Twilio.
- Repair tickets for shops without a POS. Staff add a ticket when a device comes in, or check in a booking with one click, and give the customer the tracking code. They change the status and ready date as the repair moves on, mark it picked up, and find tickets by code, name, phone or device. When a customer asks with the code, the assistant tells them the status and ready date only. Picked up tickets are deleted by the daily clean up after your retention period. Shops on OpenRepairPOS keep their tickets in the POS.

## 0.1.0 (2026-12-08)

The first release.

- One-click deploy checked from a clean copy: the Deploy to Cloudflare page now asks for an optional SETUP_CODE, so a fresh install can be locked before anyone opens it. Nothing else has to be set up first.
- The wrangler tool sends no usage data on any command. Some commands ignored the setting in wrangler.jsonc, so .env now turns it off too.
- The developer guide says local runs need a Cloudflare sign in, because the Workers AI binding always reaches Cloudflare.
- Project website in site/: one static page with screens from the app (sample shop, no prices), a diagram of how it fits together, no scripts and no tracking, ready for Cloudflare Pages or GitHub Pages.
- Missed call text back with your own Twilio account: calls ring your phone first, a caller nobody answered gets one text (at most once in the period you set), texts from customers come to the inbox and staff answer them by text. STOP and START are honoured, and the opt out is kept through clean up. Settings has a Phone card with the Twilio addresses to paste.
- Connect your OpenRepairPOS: the assistant quotes live POS prices, books into POS appointments and checks repairs by tracking code. Settings has a Test connection button. If the POS does not answer, the assistant offers to take a message.
- Repair status now returns only the status and the ready date.
- Test chat for staff: try the assistant as a customer would, see what it looked up and what the reply check blocked, with nothing sent to customers and nothing saved as a booking or message. Works before going live.
- Go-live check: the assistant only takes messages and passes chats to staff until an AI model, a price list, opening hours and the first message are saved. The inbox and Settings list what is missing.
- Website chat widget that quotes from the shop's price list, offers booking times, books repairs, takes messages and hands chats to staff, with a progress line while it looks things up.
- Reply check on every reply: prices, times and dates must come from the shop's own data.
- The assistant says it is automated in the first message of every chat.
- Staff app: sign in, inbox, take over, reply, hand back, messages taken, bookings with the part needed and its order link, parts panel, staff accounts.
- Settings screens for shop details, hours, closed dates, price list upload, assistant texts, booking rules and the AI provider.
- AI providers: Workers AI, OpenAI compatible services and Anthropic.
- Conversation download as JSON or CSV, delete, and automatic clean up.
- Built-in parts supplier module with startup and health checks.
- Deploy to Cloudflare button, wrangler config with wrangler usage reporting turned off, and the docs set.
