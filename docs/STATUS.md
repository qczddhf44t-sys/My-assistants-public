# Project status

Updated November 12, 2026 after building and checking on the Oracle ARM64 VM. The interface is now in English; the assistant replies in the language you write in (English by default).

## Ready and verified

- App online: `https://203-0-113-10.sslip.io`; `/api/health` answers over HTTPS.
- Owner login with a password, secrets kept out of the repo, Caddy HTTPS, automatic restart and persistent volumes.
- Chat and SQLite history shared across devices, private memory per bot and explicit project memory. The **What I know about you** screen lets you view, search, add, edit and forget facts; asking "forget…" in the chat uses the same memory and refuses ambiguous deletions.
- Persistent tasks with a queue, eight states, instructions added mid-task, pause, resume, cancel, timeouts, recovery after restart and an action log.
- Routines in Paris time with daylight saving, on/off, editing, run now and overlap protection.
- One-off reminders created from the chat in natural language (for example "in 10 min" or "tomorrow at 9 AM"), kept across restarts and delivered once in the chat and by Web Push. The list and cancel button are in **My tasks → Routines**.
- Optional **Daily brief** at 8 AM with a run-now button.
- Free DuckDuckGo HTML search and safe reading of public HTTPS pages.
- Downloadable output files and transfer to/from the Linux desktop. The composer also accepts up to four images, PDFs or text files of up to 5 MB from the iPhone photo/camera picker; PDFs/text are extracted locally and passed to the bot, images are attached to the multimodal model, and all files appear in **Results**.
- Private calendar via an HTTPS ICS URL, read-only, used by the `agenda` tool and the daily brief. Optional email connector over IMAP/SMTP with an app password: header reading, local drafts and sending only after an explicit approval card. These connectors are off by default, encrypted on the server, and their secrets are never returned by the API.
- Three-step first-run guide (ChatGPT, notifications, Add to Home Screen), full-text search across conversations and private Markdown export of a conversation.
- Automatic nightly backup of the database and files on the VM, keeping the last 7 archives, download from **Settings → Account → Download a backup**, and an Oracle restore procedure tested and documented in `docs/OPERATIONS.md`.
- Stronger isolation: memories, files and tasks stay with each bot. Sharing with another bot is explicit, read-only and needs an approval card.
- Share links for output files, with a random token stored only as a hash and a 7-day expiry, plus two quick actions in the chat: **Summarize this link** and **Plan my week**.
- Editable skills, several bots with roles, bounded delegation and serialized automatic runs.
- Self-hosted Linux desktop with Chromium, terminal, screenshots, keyboard, mouse and a protected noVNC view.
- In-app notifications and Web Push (VAPID) for done, failed, approval and input needed, with de-duplication. Turn on, turn off and test are in **Settings → General**.
- Installable PWA, iPhone safe areas and layout checked at 390 px with no overflow.
- Free **Talk** mode, composer dictation and read-aloud. Spoken replies use a self-hosted Kokoro TTS service on the Oracle VM (not exposed publicly), with a fallback to the native Mac/iPhone speech bridge or the best installed browser voice. Choose **Natural (Kokoro)** or **Device voice** in Settings → General (Natural is the default, including for existing users). Each bot has its own Kokoro voice in Bot settings. Talk and read-aloud show whether the natural or device voice is playing. No paid voice service is used.
- Typecheck, lint, build and the automated tests pass, including a real PDF, backup extraction/restore, cross-bot boundaries, encrypted connectors and expiring share links.

## Owner to-do

1. Open the app and log in with the private password kept in `~/.assistant-credentials/admin-credentials.txt`.
2. Go to **My tasks → Settings → Connect ChatGPT** and finish the official sign-in. Until then, AI tasks wait with an explanation; no fake answer is produced.
3. Run a real research task and check the model/quota your account actually offers.
4. Open the address in Safari on the iPhone, then **Share → Add to Home Screen**. Open the app from its icon and choose **Settings → General → Turn on notifications**, then **Test** (iOS 16.4 minimum).

## Remaining limits

- The ICS and IMAP/SMTP connectors still need to be filled in by the owner in **Settings → Calendar & email**. Some providers require two-factor authentication before you can create an app password.
- Paid live real-time voice calls are still off. Free Talk / dictation / read-aloud use self-hosted Kokoro when it is running, otherwise the device voice. Download a Premium voice in iOS Settings → Accessibility → Spoken Content → Voices for a better on-device fallback.
- Web Push needs permission on each device. iOS only offers it in a PWA added to the Home Screen, from iOS 16.4.
- Bot app resources are isolated, but their desktops still share one Linux user and computer actions are serialized; this isn't strong isolation between hostile tenants.
- `npm audit --omit=dev` reports 0 vulnerabilities. The full audit flags a moderate `minimatch` advisory only in the lint toolchain; no compatible official fix exists yet and the app doesn't use the vulnerable glob mode.
- Physically receiving a reminder on the iPhone (after Push consent) and a full manual restore on the production VM are still to be observed; archive → database + file restore is covered automatically and the Oracle procedure is documented.

## Opening the app

- Mac: open **My Assistants** from Applications, or `https://203-0-113-10.sslip.io` in the browser.
- iPhone: open the **My Assistants** app, or the same address in Safari, log in, then add it to the Home Screen.
- Tap **Talk** for a live conversation, or the microphone in the composer to dictate. The first time, allow the microphone and speech recognition. The speaker under a reply reads it aloud.
- To attach a file, tap **+ → Add a photo or file**. Received and output files stay downloadable in **My tasks → Results**.
- Local development: in `~/clone-app`, run `npm run local`, then open `http://localhost:8787`.

## Costs

- No purchase or paid resource was created by this work.
- The VM is used as Oracle Always Free; check its label regularly in the Oracle console.
- The AI path uses the owner's official ChatGPT/Codex sign-in. It uses no paid API key, but stays subject to the plan, models and limits OpenAI shows for that account.
- DuckDuckGo, sslip.io, Caddy, Web Push/VAPID, free PDF extraction and the self-hosted Linux desktop add no service bill.
- Grok, Orgo, paid Composio, the OpenAI API, voice, a backup VM and a purchased domain stay off.

- Claude and Gemini can be connected with official API keys in Settings → Connections (no consumer OAuth exists for third-party apps). Keys are encrypted at rest. Bots can pick a connected provider; ChatGPT is the fallback.
