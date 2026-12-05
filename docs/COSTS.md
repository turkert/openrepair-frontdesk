# What it costs

The software is free forever. There is no paid plan and no paid add-on. You run it on your own Cloudflare account and you pay your own providers directly for what you use. We receive nothing and see nothing.

## Cloudflare

The app is designed for the Cloudflare free plan. The free plan has daily limits for requests, Durable Objects and Workers AI. Current limits are on Cloudflare's own pages:

- Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- Workers AI pricing and the free daily allowance: https://developers.cloudflare.com/workers-ai/platform/pricing/

When the free AI allowance runs out for the day, the assistant cannot write replies. The customer gets the safe reply, the error shows in your staff inbox, and after the number of unanswered messages set in Settings the chat is passed to your staff. This lasts until the allowance resets, unless you are on a paid Cloudflare plan or use another AI provider with your own key.

Staff test chats use the same AI model and the same allowance as customer chats. Each staff member can send up to 100 test messages an hour.

How many chats the free allowance covers depends on the model and on how long the chats are. We have not measured it on real shop traffic yet, so we do not give a number here.

## AI model

Workers AI in your own account is the default. If you choose another provider in Settings, that provider bills you for its usage. See its own price page.

## Phone and messages

Missed call text back, SMS, WhatsApp and voice are not built yet. When they are, they will use your own Twilio or WhatsApp account, and those providers bill you for numbers, minutes and messages:

- Twilio pricing: https://www.twilio.com/en-us/pricing
- WhatsApp Business pricing: https://developers.facebook.com/docs/whatsapp/pricing
