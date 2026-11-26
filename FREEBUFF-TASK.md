# Freebuff task: finish the owner's "clone" app (personal assistant, Grok Bot-style)

Project folder: ~/Documents/Frip Lovry/mobile/cllone 101/assistant  (work ONLY inside this folder; the surrounding Expo app is unrelated)
Original request: see original-request.txt (copied from ~/.codex/attachments/4916482a-*/Pasted text.txt) - follow it.
Copy this file into the project as FREEBUFF-TASK.md when you start.

## Extra requirements (from owner)
- Simple and user friendly. French UI text is fine (existing docs are French).
- Usable on Mac AND iPhone: desktop web app + installable PWA, same backend.
- Hosting: Oracle Cloud Always Free. VM "clone-app", public IP 203.0.113.10, user `ubuntu`, SSH key ~/.ssh/oracle_assistant_rsa (never print/copy the key), Ubuntu 24.04 aarch64.
  - ARM64 docker compose; one-command deploy script (deploy/oracle-deploy.sh);
  - Caddy HTTPS at https://203-0-113-10.sslip.io;
  - open host iptables 80/443 BEFORE the REJECT rule (insert at correct position, not just -I 1 blindly if already ok) + `netfilter-persistent save`;
  - plain-language DEPLOY-ORACLE.md.
  - No paid resources, no paid fallbacks.
- TOP PRIORITY: feature parity with Grok Bot while staying simple:
  chat assistant with memory; routines/scheduled tasks & reminders; skills; web search + web fetch tools; file handling (upload/produce files);
  connectors/integrations; background jobs/subagents; multiple agents/bots with roles; notifications; settings; mobile + desktop.
  Extras: Daily brief (morning summary), etc.

## What is already done (per Codex sessions, 12 Nov 2026 02:34-04:40 Paris)
- Based on github.com/nickvasilescu/grokbot-clone; provider interfaces (model: codex/ChatGPT subscription; computer: self-hosted Linux desktop container, Orgo optional).
- Persistent tasks with states, pause/resume/cancel, memory, files, routines, integrated Linux desktop (personal-assistant-desktop container), backup/restore.
- 14 automated tests pass (mocked AI); lint, typecheck, production build pass.
- Last session added: installable PWA (manifest + icons from existing SVG), iPhone safe-area mobile layout, Daily brief at 08:00 with "run now" button, "Advanced details" settings section, deploy/oracle-deploy.sh (asks only email+password, generates secrets, sslip.io HTTPS, iptables 80/443 + netfilter-persistent), deploy/compose.yml validated, bash -n OK.
- Docs: docs/GUIDE_UTILISATION.md, docs/ACCEPTANCE.md, docs/OPERATIONS.md, DEPLOY-ORACLE.md.
- Local run: `npm run local` -> http://localhost:8787

## What remains
1. Verify mobile layout at 390px (Codex's Playwright run failed: Chromium sandbox permission error). Fix any issues.
2. Check the iptables rule really lands before Oracle's default REJECT rule (Ubuntu images have `-A INPUT -j REJECT`); `-I INPUT 1` is fine but verify idempotency.
3. Gap analysis vs Grok Bot list above; implement missing pieces simply: skills, web search/fetch tools (free: e.g. SearXNG self-hosted or DuckDuckGo HTML), connectors (one email/calendar if possible), subagents, multiple bots, notifications (web push / ntfy, no spam), reminders.
4. Real AI test requires the owner to connect ChatGPT in Settings -> mark as pending, don't fake.
5. Do NOT deploy to Oracle without leaving a clear note; deploy script must stay one command.

## Rules
- After each change: `npm run build`, typecheck, lint, tests; start `npm run local` and check http://localhost:8787.
- Keep implementing gaps until done; write a summary of done/remaining in docs/STATUS.md.
- Never print or commit secrets/passwords/private keys. No paid services.

