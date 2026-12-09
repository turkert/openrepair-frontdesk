# Conversations and privacy

Every conversation lives in your own Cloudflare account, in the Durable Object of your own deployment. Nothing is sent to the OpenRepair Front Desk project. This page explains how to download, delete and automatically clean up conversations.

You are responsible for following the data protection and privacy rules that apply where your shop is. This page describes what the software does; it is not legal advice.

## Download

- One conversation: open it in the inbox and choose Download this conversation. Any staff account can do this. The file is JSON with the messages, the lookups the assistant made, the messages taken and the bookings made in that chat.
- All conversations: Settings, Conversations and privacy, Download. Admins only. Pick a date range or leave it empty for all. Choose JSON for everything, or CSV for one row per customer, assistant and staff message, ready for a spreadsheet. Each file holds up to 500 conversations; if there are more, start the next file from a later date.

CSV cells that start with `=`, `+`, `-` or `@` get a leading apostrophe, so a customer cannot plant a spreadsheet formula in your export.

Exports hold your shop's own data. The parts panel and the part link on each booking are staff screens built by the app; they are not stored and are not in the files.

## Delete

- One conversation: open it and choose Delete conversation (admins only). Its messages and the messages taken in it are deleted. Bookings made in it are kept as business records and simply no longer point to the chat. The customer's contact details are deleted too when nothing else refers to them. If the customer opens the chat widget again, they start a new chat.
- All conversations: Settings, Conversations and privacy, type DELETE ALL and confirm (admins only). Every conversation, message, message taken and staff test chat is deleted. Bookings, the price list, opening hours, settings and staff accounts stay.

Deleting cannot be undone. Download first if you need a copy. Each delete is noted in the app's own audit log with the conversation number only.

## Automatic clean up

Set "Delete conversations after this many days without a message" in Settings (7 to 3650 days, 365 by default). Once a day the app deletes:

- conversations with no message for longer than that, with their messages and the messages taken in them,
- handled messages taken outside a chat that are older than that,
- missed call records older than that,
- repair tickets marked picked up longer ago than that (tickets still in the shop are kept),
- contact details that nothing refers to any more, except a phone number that replied STOP: that number and its opt out are kept so no text is sent to it again.

Staff test chats are kept apart from customer conversations, are not in any download, and are deleted after a day without a message. Each staff member keeps at most five.

A conversation with a message taken that nobody has handled yet is kept until it is handled, unhandled messages taken are never removed by the clean up, and bookings are kept. Admins can run the clean up at once with Clean up now.

The clean up runs inside your own deployment on a Durable Object alarm, so it needs no extra service. Large backlogs are cleaned in batches a minute apart.

## API

All routes need a signed in staff session; the export of everything, deletes and the clean up need an admin.

```
GET  /api/staff/conversations/:id/export
POST /api/staff/conversations/:id/delete
GET  /api/staff/conversations/export?from=2026-12-01&to=2026-12-31&format=json|csv&after_id=
POST /api/staff/conversations/delete-all        {"confirm": "DELETE ALL"}
GET  /api/staff/retention
POST /api/staff/retention/run
```

A JSON export answers with `more` and `next_after_id`; pass `after_id` to get the next page. The headers `X-Export-More` and `X-Export-Next-After-Id` say the same for CSV.
