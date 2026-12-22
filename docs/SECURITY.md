# Security and data

## Where your data lives

Everything is stored in your own Cloudflare account, in one Durable Object. The project runs no server and receives no data. There is no telemetry, and the wrangler config turns off the wrangler tool's own usage reporting too.

## What is stored

Your settings, price list, opening hours and closed dates, conversations, messages taken for staff, bookings, staff accounts and an audit log of staff account changes and deletions. Provider keys you type into Settings are stored in your Durable Object and are shown masked after saving.

## What leaves your account

Customer messages go to the AI provider you chose so it can write a reply. With Workers AI that stays inside your own Cloudflare account. If you switch on missed call text back or texting, texts go to Twilio with your own account so it can deliver them. Nothing else is sent. Parts order links open only when someone on your team clicks them.

## Access

- The first visitor creates the owner account. The deploy page asks for a SETUP_CODE; type one and setup asks for it before anyone can create that account. If you leave it empty, open your app right after you deploy it.
- Passwords are stored as PBKDF2 hashes. Sessions use a signed cookie that scripts cannot read and that is only sent to your own app.
- Ten failed sign ins for one email or address within 15 minutes lock further tries for a while.
- Two roles: admin and staff. Settings, staff accounts and bulk download or delete are admin only.
- The staff app runs under a strict Content Security Policy.

## Customers

- The chat widget has message limits per visitor address and per chat.
- The assistant can use only a small fixed set of tools. It never sees staff accounts, keys or other customers' conversations.
- Repair status needs the tracking code and returns only the status and the ready date. A customer's name, phone and the staff note on a repair ticket never reach the AI model. Codes the app makes are six random letters and digits from a 31 character set. With OpenRepairPOS connected, it uses the POS public tracking address, never the POS ticket tools, which return customer details.
- Calls and texts from Twilio are accepted only with a valid X-Twilio-Signature made with your own auth token. Anything else is refused before it is read or stored. Texts from one number are capped at 30 an hour, and a text Twilio sends twice is stored once.
- The Twilio auth token is stored like the AI key: never shown again after saving, and sent only to Twilio.
- The OpenRepairPOS API key is stored like the AI key: never shown again after saving, and sent only to the POS address the shop typed, in a header, never in the address.

## Limits to know

An AI model can be tricked by clever messages. The app limits the damage by checking prices, times and dates in every reply against your own data, and by giving the assistant no tool that can read private data.

The reply check looks at numbers and at a fixed list of claim words. The claim word lists are in English for now. Prices, times and dates written in digits are checked in any language, and word lists for other languages are something we're working on. A false statement with no number and no listed word is not caught by the check.

## Keeping data

You choose how long conversations are kept, and you can download or delete them at any time. See PRIVACY.md.

## What we're working on

API keys, signature checks for WhatsApp, and Cloudflare Turnstile for the chat widget.

## Reporting a problem

Open a private security advisory on the GitHub repository. Please do not post security problems in public issues.
