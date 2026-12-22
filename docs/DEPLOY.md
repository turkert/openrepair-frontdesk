# Deploy OpenRepair Front Desk

You run OpenRepair Front Desk in your own Cloudflare account. The project has no server and never sees your data.

## What you need

- A free Cloudflare account.
- A free GitHub account. Cloudflare puts your copy of the code there.

## Steps

1. Click the Deploy to Cloudflare button in the README.
2. Sign in to Cloudflare. The deploy page asks for SETUP_CODE. Type a code that only you know. This is optional but recommended: setup asks for the code before it creates the first staff account, so nobody else can take over your fresh install.
3. Click Deploy. Cloudflare copies the project to your account and gives you a web address that ends in workers.dev.
4. Open that address and create the owner account. If you left SETUP_CODE empty, the first person to open the address becomes the admin, so do this right away. You can add or change SETUP_CODE later in Cloudflare (Workers, openrepair-frontdesk, Settings, Variables and Secrets).
5. In Settings, enter your shop name, time zone and opening hours.
6. Upload your price list as a CSV file. The format is in SETTINGS.md.
7. Check the AI model in Settings. Workers AI in your own account is the default and needs no key.
8. Read the first message customers see, the one that says it is an automated assistant, and save it. You can reword it.
9. Add the chat line to your website. See WIDGET.md.

Until steps 5 to 8 are done, the assistant only takes messages and passes every chat to staff. The inbox lists what is still missing. See SETTINGS.md.

## What Cloudflare creates

One Worker, one Durable Object that holds your data, a Workers AI binding for the assistant, and the files of the staff app and the chat widget. Nothing else. Cloudflare also copies the project into your GitHub account and builds it there with its own build service, so later updates deploy the same way.

No database, storage bucket or key has to be created first. The setup code is the only thing the deploy asks for.

The address /health shows whether the app and its built-in checks are fine.

## What it costs

The software is free. The app is designed for the Cloudflare free plan, which has daily limits. See COSTS.md for what you pay your own providers.

## Your own domain

In Cloudflare, open your Worker, go to Settings, then Domains and Routes, and add an address such as chat.yourshop.com.

## Phone features

Missed call text back works with your own Twilio account, which bills you directly. Read CONSENT.md first.

1. In Twilio, get a phone number that can take calls and send texts.
2. In the staff app, open Settings, Phone. Choose Twilio, and type your Account SID, auth token and Twilio number. Type the phone that should ring first, such as your shop phone or mobile, with + and the country code. Save.
3. The Phone card shows two addresses. In Twilio, open your number and set "A call comes in" to the first one and "A message comes in" to the second one, both with HTTP POST.
4. Call your Twilio number from another phone and let it ring out. You should get one text, and a missed call conversation shows in the inbox. Text back and your text shows there too.

Calls are passed to your phone for the number of seconds you set (20 by default). If nobody answers, the line is busy or the call fails, the caller gets the text. WhatsApp and voice calls are not built yet. We're working on it.

To let the assistant answer texts, finish steps 5 to 8 above, then set "Who answers texts" to the assistant on the same Phone card. Text your Twilio number from another phone to try it. If you only want texts and no calls, leave "A call comes in" in Twilio as it is.

## Updates

The deploy button makes a copy of this repository in your GitHub account. To update, sync that copy with the original on GitHub. Cloudflare then deploys the new version and your data stays where it is. Read CHANGELOG.md before you update. Automatic updates: we're working on it.

## Run it on your own computer

For testing and development you need Node.js 22.5 or newer.

- npm install
- npm test
- npx wrangler login (the Workers AI binding always reaches Cloudflare, so local runs need you signed in to your own account)
- npm run cf:dev (the app on the Cloudflare runtime at http://localhost:8787)

The wrangler tool sends no usage data from this project: wrangler.jsonc turns it off and the .env file turns it off for the commands that do not read that setting. Put no secrets in .env, it is public. Local secrets go in .dev.vars, which is never committed.

## Remove it

Download your conversations first (see PRIVACY.md). Then delete the Worker in Cloudflare. That deletes its data for good.
