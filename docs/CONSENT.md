# Telling customers, and your local rules

The assistant tells every customer that it is an automated assistant. This is the first message of every chat. You can reword that line in Settings, but you cannot empty it.

Rules about chat records, text messages, automated calls and call recording are different from place to place. You are responsible for following the rules where your shop and your customers are. This project does not give legal advice and does not tell you what your local rules say.

Before you turn on missed call text back or any other phone or messaging feature, check what your local rules say about consent, opt-out and recording, and check your provider's own policies.

What the app does today:

- It says it is automated at the start of every chat.
- It keeps conversations only in your own Cloudflare account, and you choose how long. See PRIVACY.md.
- Missed call text back is off until you switch it on. It texts a caller only after a call to your Twilio number that nobody answered, at most once in the period you set.
- The standard missed call text says it is an automated text. If you write your own text, keep it honest about that where your rules ask for it.
- Every missed call text says how to stop texts. If your own wording has no STOP, the line "Reply STOP to stop texts." is added.
- A text that is only STOP (or STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, OPTOUT, REVOKE) marks the number. No text is sent to it again, missed call, assistant or staff reply, until the customer texts START (or UNSTOP, YES when texts were stopped). Each change is noted in the app's audit log, and the opt out is kept when conversations are cleaned up or deleted. Twilio also handles these words on its own side for most numbers; check your Twilio settings.
- The assistant answers texts only after you switch it on. It only answers people who texted your number, never writes first, and its first text in a conversation says it is automated and how to stop texts. It never answers a number that replied STOP. Check your local rules for automated texts before you switch it on.
- Calls are not recorded.

What we're working on:

- WhatsApp, booking confirmations and reminders.
- Voice calls. Call recording is not built.
