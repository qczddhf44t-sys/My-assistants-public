# Notes for AI coding tools and contributors

- Work on a branch and open a pull request against `main`; keep changes small and focused.
- Never commit secrets. Real values belong in your private `.env` (copy `.env.example` and fill in the `YOUR_...` placeholders); `.env`, `data/` and backups are git-ignored.
- Run `npm run typecheck` and `npm test` before opening a pull request.
- Upstream credit: this project builds on [nickvasilescu/grokbot-clone](https://github.com/nickvasilescu/grokbot-clone) (MIT). See `LICENSE` and `THIRD_PARTY_NOTICES.md`.
