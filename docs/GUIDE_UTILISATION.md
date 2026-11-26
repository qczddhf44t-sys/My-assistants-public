# Using your assistant

[Home](../README.md) · [Tests and limits](ACCEPTANCE.md) · [Operations](OPERATIONS.md)

After the Oracle install, open the HTTPS address shown by the script. On iPhone, use Safari, then **Share → Add to Home Screen** to install it as an app. The Mac and the iPhone use the same assistant and see the same history. The local address `http://localhost:8787` is only for testing on the Mac.

In **My tasks → Settings**, choose **Connect ChatGPT** and finish signing in on OpenAI's official site. This app gets its own sign-in. Never copy a token from another app, and never put a password in the chat. The models offered depend on your account.

Pick Quinn or create a bot, then send a task. For a first try: "Read https://example.com and create a Markdown file with a summary and a link to the source." This checks the connection; it's not deep research.

While a task is running, any new message is added to that task. It's taken into account at the next safe point, and actions proposed before the new instruction are reconsidered. To start a separate task, wait for the current one to finish or cancel it.

**My tasks → Tasks** shows the state, result, recent actions and control buttons. Pause waits for the current action to finish; Cancel stops generation and the Linux commands managed by the app. An action already done on an outside site isn't undone automatically. After a restart, an action with an unknown result stays paused so you can check it.

Confirmations appear in the conversation before the actions they cover. Check the proposed command or action. "Always allow" remembers a permission for that tool; remove it in settings if you want it to ask again. Content from websites, emails and files is always treated as untrusted; it can't approve an action.

**Results** keeps deliverables you can download, and **Share** copies a private link that expires after 7 days. **Memory** lets you view, edit or delete a bot's private preferences, and explicitly share project facts with the team. Never save secrets there.

**Routines** use Paris time, including daylight-saving changes. You can create, edit, turn on, turn off and run a routine right away. The **Daily brief** is optional: run it in one click from the home screen or schedule it every morning at 8 AM. It gathers tasks, reminders, routines and recent results.

In the chat, the quick actions **Summarize this link** and **Plan my week** fill in a ready-made request. The microphone button dictates a message you can edit before sending. **Talk** starts a live conversation: it listens, sends when you pause, reads the reply aloud, then listens again. Tap the bar to interrupt a spoken reply, and **End** to leave the conversation. The speaker under a reply also reads that message aloud. Read-aloud and **Talk** use a natural free voice (Kokoro) running on your server, and fall back to the device voice if that service is unavailable. You can choose **Natural (Kokoro)** or **Device voice** in **Settings → General**. Each bot also has its own natural voice in **Bot settings** (Heart, Bella, Michael, Emma, or Siwis for French). While a reply is being spoken, the app shows **Natural voice** or **Device voice** so a fallback is obvious. In the **My Assistants** apps, the device fallback uses the built-in speech voice. For an even better on-device fallback on iPhone or iPad, download a Premium or Enhanced voice in **Settings → Accessibility → Spoken Content → Voices**.

Open **Computer** to watch the Linux desktop. **Take control** pauses automatic tasks; if an action has to finish first, wait, then reconnect. After you're done, resume the tasks in **Tasks**. The desktop bar can transfer files up to 5 MB; paths refer to the bot's working folder. Files downloaded on the desktop are also kept in the library.

Connected apps aren't set up yet. Paid live voice calls are off; the free **Talk** mode in the chat uses on-device speech recognition in the My Assistants apps, or your browser's speech recognition and spoken replies on the web. The Oracle server is online at `https://203-0-113-10.sslip.io` and keeps running when the Mac is off. A real AI task first needs an AI connection. Connect ChatGPT in **Settings → General**, or add a Claude or Gemini API key in **Settings → Connections**. Anthropic and Google do not offer consumer-account sign-in for third-party apps, so those two use official API keys (AI Studio keys have a free tier). Keys are encrypted on the server and never shown again. Each bot can choose ChatGPT, Claude or Gemini in Bot settings; if that provider is missing or errors, the bot falls back to ChatGPT.
