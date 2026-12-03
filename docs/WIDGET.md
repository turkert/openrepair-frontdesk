# Chat widget

The chat widget puts a "Chat" button on your own website. Customers ask about prices, opening hours, bookings and repair status, and the assistant answers from your own data. When it does not know, it says so and takes a message for your team.

## Add it to your website

After you deploy OpenRepair Front Desk to your Cloudflare account, copy this line into your website, just before the closing body tag. Replace YOUR-APP with the address of your own app.

```html
<script src="https://YOUR-APP.workers.dev/widget.js" defer></script>
```

Most website builders (WordPress, Wix, Squarespace, Shopify) have a place for "custom code" or "footer scripts". Paste the line there.

## Options

Add any of these to the same script tag.

| Option | What it does | Default |
| --- | --- | --- |
| data-title | Heading of the chat window | Chat with us |
| data-label | Text on the open button | Chat |
| data-color | Accent colour, as a hex value such as #0b6e4f | #1f5fae |
| data-position | right or left | right |

Example:

```html
<script src="https://YOUR-APP.workers.dev/widget.js" data-title="Fix It Corner" data-color="#0b6e4f" defer></script>
```

## What the customer sees

- A line under the heading that says it is an automated assistant and that a person from the shop can take over.
- Replies from the assistant, and replies from your staff after a handoff. Staff replies show up in the open chat within about ten seconds. The staff inbox where your team writes those replies: we're working on it.
- While the assistant works, a short line says what it is doing, for example "Checking the price list..." or "Checking free times...". These lines are fixed words only: they never show a price, a time or anything else from your data.
- The reply then appears in one piece. The assistant's words are not shown while they are being written, because every reply is checked against your price list, hours and bookings first, and only a checked reply is shown.
- If the connection drops while the assistant is working, the reply is still saved and shows when the chat checks again.
- After a page reload, the same chat comes back.

## Privacy

- The widget talks only to your own app. It sends nothing to us or to anyone else.
- It sets no cookies. It keeps one random chat code in the visitor's browser so a reload can resume the chat. If the browser blocks storage, the chat still works but starts fresh after a reload.
- Customer messages are stored in your own Cloudflare account and sent to the AI provider you chose so it can write replies.
- Your website may need its own privacy notice to mention the chat. Follow the rules that apply where your shop is.

## Accessibility

- Works with a keyboard: Tab to the button, Enter to open, Enter to send, Shift and Enter for a new line, Escape to close.
- Screen readers hear new messages as they arrive, and hear the progress line as it changes.
- Follows the visitor's dark mode and reduced motion settings.
- Your website's styles do not change the widget, and the widget's styles do not change your website.

## Limits

To protect your AI allowance, each visitor address can start 20 chats and send 60 messages an hour, and each chat can have 100 messages a day. Making these limits editable: we're working on it.

## If your website uses a Content Security Policy

Add your app's address to script-src and connect-src, for example `https://YOUR-APP.workers.dev`.

## Not built yet

File and photo upload, and settings for the widget in the staff app: we're working on it.
