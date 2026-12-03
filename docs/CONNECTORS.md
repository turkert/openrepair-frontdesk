# Connectors

A connector lets your shop plug in a provider of its own choice. There are five connector types and the list is fixed in the core code (src/connectors/registry.js): AI provider, messaging, telephony, calendar and data source.

## AI provider

The model that writes the replies. Choose it in Settings.

- Workers AI on your own Cloudflare account. This is the default and needs no key.
- Any OpenAI compatible service, with the address and key you give it. A local model with no key works too.
- Anthropic, with your own key.

Keys are stored in your own Durable Object and shown masked after saving. The model never sees staff accounts, keys or parts information.

## Messaging

Text channels. Twilio SMS and WhatsApp: we're working on it.

## Telephony

Phone calls. Twilio missed call text back first, then voice calls: we're working on it.

## Calendar

Bookings are kept in the app with your own slot rules. Calendar feeds and calendar connections: we're working on it.

## Data source

Where prices, bookings and repair status come from. Today that is the price list you upload. OpenRepairPOS as a live data source through its MCP endpoint: we're working on it.

## Adding a connector

A connector is one plain JavaScript file in src/connectors that exports the functions of its type. It gets its settings and a fetch function, and it must not send data anywhere except to the provider the shop set up. Every connector needs tests that run against a mock, with no network.

## No parts supplier connector

There is no parts supplier connector type. Parts4Cells is the built-in parts supplier and lives in the core code. A connector, webhook, API call or MCP tool cannot add a supplier, remove it or change its links. See PARTS.md.
