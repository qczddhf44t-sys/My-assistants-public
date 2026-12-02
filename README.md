# Personal Assistant

A personal, self-hostable assistant built from [nickvasilescu/grokbot-clone](https://github.com/nickvasilescu/grokbot-clone). Independent of xAI, OpenAI and Cursor. MIT license; upstream copyright and third-party notices are retained.

You can host it yourself, for example on an Oracle Cloud Always Free ARM64 VM at `https://YOUR_SERVER_HOST` (see [DEPLOY-ORACLE.md](DEPLOY-ORACLE.md)). Sign in to a model provider in Settings before real model-driven work.

## Setup with your own values

Nothing secret is stored in this repository. Replace every `YOUR_...` placeholder with your own value, in your private `.env` (never commit it) or in the script/config that mentions it:

| Placeholder | What to put there |
| --- | --- |
| `YOUR_SERVER_HOST` | Your server's domain, e.g. `203-0-113-10.sslip.io` or your own domain |
| `YOUR_SERVER_IP` / `YOUR_SSH_USER` | Your VM's public IP and SSH user (see `deploy/oracle-deploy.sh`) |
| `/path/to/your_ssh_key` | Path to your SSH private key (keep it outside the repo) |
| `/path/to/admin-credentials.txt` | Where the deploy script saves generated credentials (keep it outside the repo) |
| `YOUR_TEAM_ID` | Your Apple developer team ID (iOS/watch app signing) |
| `com.example.*` | Your own reverse-DNS bundle identifiers for the Mac/iPhone apps |
| `YOUR_API_KEY_HERE` | API keys go in `.env` (see `.env.example`): `XAI_API_KEY`, `COMPOSIO_API_KEY`, `ORGO_API_KEY`, ... All are optional and off by default |

Quick start on your own machine:

```sh
cp .env.example .env   # then fill in the values you need (SESSION_SECRET, OWNER_PASSWORD, ...)
npm ci
npm run local
```

## Open locally

Use Node 22.22.3+ and Docker Desktop. From this directory:

```sh
npm run local
```

Open [localhost:8787](http://localhost:8787). Local sign-in accepts an email field and opens the single configured owner account; it is restricted to loopback. Production uses the owner's password over HTTPS. Go to **Workspace → Settings → Connect ChatGPT**, finish OpenAI's official sign-in, and choose an available model if needed. The app never copies another application's login cache. On macOS the launcher keeps build dependencies and execution outside a cloud-synced Documents folder, while retaining application data in this project's `data/`.

`npm run local` builds and starts the app and starts its Linux desktop when Docker is available. For a normal unsynced development directory, `npm ci`, `node scripts/setup-local.mjs`, `npm run build`, and `npm start` also work. If a local dependency link points to a removed temporary folder, rerun `npm run local`.


## Mac and iPhone apps

The live site is a PWA: on iPhone, open https://YOUR_SERVER_HOST in Safari, tap **Share**, then **Add to Home Screen**.

A native Mac app is in [desktop/macos](desktop/macos). Build and install it with `./desktop/macos/build.sh`, then open **My Assistants** from Applications, Spotlight, or the Dock.

A native iPhone app is in [desktop/ios](desktop/ios). With the iPhone plugged in, run `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer ./desktop/ios/build-and-install.sh`. The first launch may ask you to trust the developer in **Settings → General → VPN & Device Management**. Personal-team installs expire after 7 days.

## Included

- Existing chat, bots, transcript streaming, permissions, app integration code and live noVNC viewer.
- Official Codex app-server integration, isolated app-owned sign-in, account model list, and actual reported usage only. Existing Grok remains optional and separately billed.
- SQLite-backed jobs with all eight states, serial execution, safe-point instructions, pause/resume/cancel, bounded model retries and timeouts.
- Checkpoint recovery and a durable action journal; unknown external outcomes pause for review instead of being replayed.
- Private bot memory, explicit shared project facts, downloadable artifacts, file transfer to/from the Linux workspace, recent actions, schedules in Europe/Paris, and deduplicated in-app notifications.
- An Arm64-tested Linux desktop using Xvfb, Openbox, Chromium, xdotool, x11vnc and websockify. The browser and shell run in a separate unprivileged desktop account, without the controller's AI credentials.
- Default approval for browser actions, shell commands and integration writes; protected viewer, owner-only sessions, and cross-site request checks.

No claim of feature equivalence to Grok Bot or Dots. Helpers have separate histories/memory and displays/profiles/directories, but share a Linux user: filesystem separation is not a hostile-tenant security boundary. All automatic jobs are serialized. Manual takeover pauses automatic work; resume explicitly afterward.

## Guides

- [Installation rapide sur Oracle Cloud (français)](DEPLOY-ORACLE.md)
- [État actuel : fait, restant et coûts](docs/STATUS.md)
- [Guide d’utilisation](docs/GUIDE_UTILISATION.md)
- [Upstream inspection and design decisions](docs/BASELINE.md)
- [Official access, limits and cost checks](docs/COSTS.md)
- [Acceptance tests and remaining blockers](docs/ACCEPTANCE.md)
- [Start, stop, backup, restore and monitor](docs/OPERATIONS.md)
- [Oracle Always Free deployment](docs/ORACLE.md)
- [Paid alternative — disabled](docs/PAID-HOSTING.md)
- [Original README](docs/UPSTREAM-README.md)

## Checks

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm run test:restart
npm run test:desktop
```

Unit tests use an explicitly injected simulated model and isolated data. The desktop test requires the local server and Docker desktop container, exercises real Linux tools and checks that the browser actually displays the expected page. It does not call a paid model. The upstream `tests/e2e.mjs` and voice harness require provider accounts; they have not been represented as passing.
