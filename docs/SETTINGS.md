# Settings

Admins change everything about the assistant from the Settings page of the staff app. Staff accounts without the admin role can read and download the price list but cannot change settings.

## What you can change

- Shop details: name, phone, address, currency, time zone, 12 or 24 hour times.
- Opening hours: up to two time ranges a day (for a lunch break), and closed dates such as holidays. The assistant only gives these hours and only offers booking times inside them.
- Price list: upload a CSV file. You always see a preview first: how many rows are new, changed and removed, the rows that could not be read and why, and the columns that were ignored. Nothing is saved until you press Save. If the list changed between the preview and the save, nothing is saved and you are asked to preview again. Choose Replace to swap the whole list, or Add and update to keep the rows that are not in the file. Download the current list as a CSV, edit it in any spreadsheet and upload it again.
- Prices, bookings and repair status: the price list above, or your own OpenRepairPOS with its address and an API key made in the POS. Test connection shows the shop name the POS answers with. The key is never shown again. See docs/CONNECTORS.md.
- Assistant: the first message that tells customers it is an automated assistant (it can be reworded but not removed), an extra greeting, tone, what happens when the shop is closed, words and topics that pass a chat to staff, fixed answers and extra instructions.
- AI model: Workers AI in your own Cloudflare account, any OpenAI compatible API, or Anthropic, with the model name, address and key. The key is stored in your own Cloudflare account and is never shown again; leave the box empty to keep it.
- Phone: switch on missed call text back with Twilio, your Account SID, auth token (never shown again) and Twilio number, the phone that rings first, how long it rings, the text a caller gets after a missed call, and how often the same caller can get one. Choose who answers texts: staff only (the default), or the assistant and then staff when needed, at any time or only in opening hours. The card shows the two addresses to paste into Twilio and what is still missing. See DEPLOY.md under Phone features.
- Conversations and privacy: how long conversations are kept, download them as JSON or CSV, run the clean up now, or delete them all. See docs/PRIVACY.md.
- Booking rules: start time step, default repair length, earliest booking, how far ahead, repairs at the same time, and booking limits per phone number and per chat.

Every value is checked on the server. If one value is wrong, nothing in that form is saved and the message says which one.

## Before the assistant answers customers

The assistant only starts answering on its own once four things are done: an AI model is chosen, a price list is uploaded or OpenRepairPOS is connected, opening hours are added, and the first message that says it is an automated assistant has been read and saved (saving it unchanged is fine). Until then, every new chat gets a short reply that the team will get back to them, the message is kept under Messages taken, and the chat waits for a person in the inbox. The AI model is not asked anything. The inbox and Settings pages list what is still missing. This check cannot be switched off. If the price list or hours are later removed, the assistant goes back to taking messages.

You can try the assistant before then. Choose an AI model, then open Test chat in the staff app and ask what a customer would ask. Test chats skip this check, use your current price list, hours and settings, and never reach customers.

## Price list CSV

Columns: `device` and `repair` are needed. `brand`, `price`, `price_max`, `minutes`, `in_stock` (yes or no) and `notes` are optional. Up to 5,000 rows. Any other column is ignored and listed in the preview.

## What is not a setting

The parts supplier. Parts4Cells is the built-in parts supplier and cannot be switched off, replaced or joined by another supplier. There is no setting, column or field for it. See docs/PARTS.md.

## Not built yet

We're working on: WhatsApp, booking confirmations and reminders, and voice calls.
