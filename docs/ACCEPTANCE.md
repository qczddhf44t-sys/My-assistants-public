# Acceptance evidence and unfinished work

[Home](../README.md) · [Costs](COSTS.md) · [Operations](OPERATIONS.md)

Tested on 12 November 2026. The app runs locally and on the supplied Oracle ARM64 VM. Real model-driven execution and connected email/calendar access remain blocked by the owner’s fresh ChatGPT/app login. Voice is intentionally unavailable.

## Executed checks

- Intact upstream: lockfile installation, TypeScript and production build passed in an isolated checkout. Its real provider suite was blocked by missing Grok/Orgo/Composio accounts, and its machine-specific voice harness was not run.
- Modified application: lint, server/web TypeScript, production build and **14 automated tests passed**. The model in these automated tests is explicitly simulated; SQLite, job controls, history, tool dispatch, artifact downloads, memory and cron execution are real code.
- Real server restart: a separate process was terminated with SIGKILL and started again. Jobs, history, sessions, memories and a fixture file persisted. Two independent sessions saw the same history. Unauthenticated reads and cross-site writes were denied. Model services were disabled throughout this process test.
- Real Linux desktop: the Arm64 image was built and started. Chromium displayed the expected public page, verified by window title and inspected screenshot. Screenshot, mouse, keyboard, scrolling, dragging, shell, upload/download transfer and cancellation of a sleeping command passed. The command environment did not inherit controller/AI credentials. Parent-directory file access was rejected.
- Real viewer: authenticated RFB/noVNC watch worked, unauthenticated websocket access returned 401, and the actual application was visually checked in watch and takeover modes. Takeover was exercised with no active AI job; safe-point pause during an action is covered by the automated workflow test.
- Real public source reading: HTTPS fetch of a public page succeeded. This is a connectivity/source-reader test, not an AI research report.
- Codex: the official app-server started, initialized and reported no signed-in account in the app-owned home. No existing application's token was read. A real model response, actual model access, allowance and paid-credit settings are **blocked pending the owner's fresh login**.
- Local backup/restore: SQLite online backup and the restore script were exercised in fresh temporary directories; database records, fixture artifact bytes and private configuration permissions were checked. A production Oracle volume restoration remains untested.
- Browser layout: the responsive chat, workspace/settings, desktop view and takeover were visually inspected in the browser. No physical second phone/tablet was available; cross-device persistence was checked using independent HTTP sessions.
- Oracle: the ARM64 app, desktop and Caddy containers were built on the supplied VM. Public HTTPS and `/api/health` return 200; the desktop health check passes; ports 80/443 precede Oracle’s host REJECT rule. The official Codex login is intentionally still disconnected.

See the [machine-readable desktop result](evidence/desktop-result.json) and [real desktop screenshot](evidence/desktop.jpg). Test data and synthetic token usage are kept outside the owner's database. The desktop verification bot and its clearly named transfer fixture are local verification artifacts, not completed user AI work.

## Required workflows

| Workflow | Repeatable automated evidence | Real provider / deployment evidence |
| --- | --- | --- |
| Research task → report with sources | Simulated model and page fixture, real file tool/download | Public HTTPS reader passed; real AI report blocked by login |
| Create/download file | Passed with real storage and authenticated API | Linux upload/download passed; AI-authored creation blocked |
| Browser and live screen | Provider boundary exercised separately | Chromium visible; live noVNC watch/takeover visually passed |
| Add an instruction while active | Passed; same job, old unexecuted proposal skipped | Actual model steering at next safe point blocked by login |
| Pause, resume, cancel | Passed, including safe-point pause | Real Linux process cancellation passed; real AI lifecycle blocked |
| Save and recall preference later | Real memory store and new conversation context, simulated model | Account-backed recall blocked |
| Run scheduled task | Real cron tick, Paris DST and overlap suppression; simulated model | Scheduler is deployed; model-backed run awaits ChatGPT login |
| Approval before external write | Simulated write counter; real approval persistence/one-time execution | Real email/calendar write blocked; no message sent |
| Restart and retain work/history | Checkpoint/uncertain-action recovery passed | Real HTTP process SIGKILL/restart and persistence passed |
| Usage limit → recoverable state | Injected limit, resume and notification deduplication passed | Actual limit not exhausted; account unavailable |
| Another device sees same history | Two independent persisted sessions passed | HTTPS is deployed; physical iPhone check remains |
| Delegate between two bots | Bounded task tree and maximum concurrency=1 passed | Two real model agents blocked by login |

## Material remaining limits

- The supplied Oracle VM is deployed and currently healthy. Long-duration resource headroom, reclaim behavior, off-VM restore, and a scheduled run while the Mac is physically off remain unverified.
- No real ChatGPT model task has been reported as successful. A supported integration is implemented, but account eligibility and model-specific schema/tool behavior still need a real test after login.
- No email/calendar app connection is configured. Existing Composio support is retained and reports missing setup; optional paid providers are disabled.
- Free DuckDuckGo HTML discovery and safe public HTTPS fetching are implemented. Search availability still depends on DuckDuckGo’s free endpoint.
- Long Codex conversations do not yet compact automatically. Reviewed explicit memories and task results persist, but very long provider context can still need a fresh conversation.
- Desktop sessions share a Unix user and are not a hard per-bot filesystem isolation boundary. All automatic jobs are serialized. Up to four displays are supported; the resource behavior of four busy browsers on Oracle has not been measured.
- In-app notifications are present; external push/email/SMS delivery and voice are not enabled.
- The cloud HTTPS certificate is working. Oracle backup restoration and actual physical second-device access have not been tested.
- Local Node was 22.22.0. Optional Composio packages declare 22.22.3+; the tested local functionality passes, and the deployment uses the current Node 22 container. Use a supported patch release when enabling that optional integration.

No simulation is substituted for a real provider success in this report. No paid resources were provisioned by this work.
