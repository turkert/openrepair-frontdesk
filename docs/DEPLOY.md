# Deploy OpenRepair Front Desk

You run OpenRepair Front Desk in your own Cloudflare account. The project has no server and never sees your data.

## What you need

- A free Cloudflare account.
- A free GitHub account. Cloudflare puts your copy of the code there.

## Steps

1. Click the Deploy to Cloudflare button in the README.
2. Sign in to Cloudflare and click Deploy. Cloudflare copies the project to your account and gives you a web address that ends in workers.dev.
3. Open that address right away and create the owner account. The first person to open a fresh install becomes its admin. To lock that down, add a secret named SETUP_CODE in Cloudflare before you open the address (Workers, openrepair-frontdesk, Settings, Variables and Secrets). Setup then asks for that code.
4. In Settings, enter your shop name, time zone and opening hours.
5. Upload your price list as a CSV file. The format is in SETTINGS.md.
6. Check the AI model in Settings. Workers AI in your own account is the default and needs no key.
7. Read the first message customers see, the one that says it is an automated assistant, and save it. You can reword it.
8. Add the chat line to your website. See WIDGET.md.

Until steps 4 to 7 are done, the assistant only takes messages and passes every chat to staff. The inbox lists what is still missing. See SETTINGS.md.

## What Cloudflare creates

One Worker, one Durable Object that holds your data, a Workers AI binding for the assistant, and the files of the staff app and the chat widget. Nothing else.

The address /health shows whether the app and its built-in checks are fine.

## What it costs

The software is free. The app is designed for the Cloudflare free plan, which has daily limits. See COSTS.md for what you pay your own providers.

## Your own domain

In Cloudflare, open your Worker, go to Settings, then Domains and Routes, and add an address such as chat.yourshop.com.

## Phone features

Missed call text back, SMS, WhatsApp and voice are not built yet. We're working on it. They will use your own Twilio or WhatsApp account, which bills you directly. Read CONSENT.md first.

## Updates

The deploy button makes a copy of this repository in your GitHub account. To update, sync that copy with the original on GitHub. Cloudflare then deploys the new version and your data stays where it is. Read CHANGELOG.md before you update. Automatic updates: we're working on it.

## Run it on your own computer

For testing and development you need Node.js 22.5 or newer.

- npm install
- npm test
- npm run cf:dev (the app on the Cloudflare runtime at http://localhost:8787)

## Remove it

Download your conversations first (see PRIVACY.md). Then delete the Worker in Cloudflare. That deletes its data for good.
