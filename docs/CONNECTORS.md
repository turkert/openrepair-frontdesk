# Connectors

A connector lets your shop plug in a provider of its own choice. There are five connector types and the list is fixed in the core code (src/connectors/registry.js): AI provider, messaging, telephony, calendar and data source.

## AI provider

The model that writes the replies. Choose it in Settings.

- Workers AI on your own Cloudflare account. This is the default and needs no key.
- Any OpenAI compatible service, with the address and key you give it. A local model with no key works too.
- Anthropic, with your own key.

Keys are stored in your own Durable Object and shown masked after saving. The model never sees staff accounts, keys or parts information.

## Messaging

Text channels.

- Twilio SMS (twilio_sms). Texts from customers land in the staff inbox as SMS conversations, and staff replies go out as texts from your Twilio number. The assistant can answer texts too when you switch it on in Settings, under Phone. Its replies go out the same way.
- WhatsApp: we're working on it.

## Telephony

Phone calls.

- Twilio (twilio_voice), for missed call text back. A call to your Twilio number rings the phone you choose. If nobody answers, or the line is busy, the caller gets one text. The same caller gets at most one text in the period you set (24 hours by default).
- Voice calls answered by the assistant: we're working on it.

Both Twilio connectors use your own Account SID, auth token and Twilio number, typed in Settings under Phone. Twilio bills you directly. Every request from Twilio is checked with its signature, made with your auth token, and refused if it does not match. Setup steps are in DEPLOY.md under Phone features.

## Calendar

Bookings are kept in the app with your own slot rules. Calendar feeds and calendar connections: we're working on it.

## Data source

Where prices, bookings and repair status come from. There are two to choose from in Settings, under Prices, bookings and repair status.

- The price list you upload (the default). Repair status then comes from the repair tickets your staff keep in the staff app, under Repair tickets.
- Your own [OpenRepairPOS](https://github.com/turkert/openrepairpos). Type the address you open your POS at and an API key made in OpenRepairPOS under Settings, AI and API, save, then press Test connection. It should show your shop name.

With OpenRepairPOS connected:

- Prices come live from the POS price list. The POS narrows the list, then the same matching and formatting as an uploaded price list picks the answer, so the AI model never matches or writes a price itself.
- Booking times follow the opening hours and booking rules in Front Desk, and appointments already in the POS take their place in a slot. A booking is made in the POS and also shows in Front Desk with the part needed. If the POS refuses it or does not answer, nothing is booked and the customer is not told it is.
- Repair status uses the tracking code from the POS tracking link. Only the status and the ready date are used.
- If the POS does not answer, the assistant says it cannot check right now and offers to take a message. It never guesses.
- A staff test chat checks bookings against the POS but books nothing there.

How it talks to the POS: prices, appointments and the connection test go through the POS MCP endpoint (/mcp) with the key in a header. Repair status uses the POS public tracking address (/api/track/ followed by the code), the same one your customers use on the POS tracking page, because the MCP tools look tickets up by number and return customer details the assistant must never see. Nothing else is read: from the shop information the POS sends, only the name, phone, address, hours and currency are kept.

Known limits: the POS sends at most 10 price rows per question, so a model with very many listed repairs may need the customer to name the repair. Opening hours are not read from the POS, because the POS keeps them as free text; add them in Front Desk.

## Adding a connector

A connector is one plain JavaScript file in src/connectors that exports the functions of its type. It gets its settings and a fetch function, and it must not send data anywhere except to the provider the shop set up. Every connector needs tests that run against a mock, with no network.

## No parts supplier connector

There is no parts supplier connector type. Parts4Cells is the built-in parts supplier and lives in the core code. A connector, webhook, API call or MCP tool cannot add a supplier, remove it or change its links. See PARTS.md.
