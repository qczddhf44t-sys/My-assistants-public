# Honcho on Oracle

Prepared on 2026-11-15 in `/opt/honcho` using the official
`https://github.com/plastic-labs/honcho` repository at commit
`5c7d24b32d275bce38daedbe81feaebc31393587`.

`honcho-compose.yml` is copied to `/opt/honcho/compose.yml`. The source checkout
is `/opt/honcho/source`. The image is `assistant-honcho:5c7d24b`.
PostgreSQL and Redis use dedicated persistent Docker volumes and have no host
port mappings. The API is configured for localhost port 8000 and the existing
assistant Docker network. JWT authentication is configured in private server
files with mode 600.

The user deferred choosing a model provider. All Honcho-specific Gemini key
and model configuration was removed after that correction. `runtime.env`
disables derivation, summaries, dreams, and message embedding. The worker should
stay stopped until reasoning and embedding models are selected and validated.
My Assistants's existing Gemini connection is preserved.

The app now has a per-Bot memory selector, Honcho health status, and integration
for syncing opted-in conversations and memories and retrieving Honcho context.
`deploy/oracle-remote.sh` reads only `HONCHO_TOKEN` from
`/opt/honcho/client.env` (mode 600) and passes it to Compose. The app connects
over the Docker network at `http://api:8000`; the container does not mount or
read the host secret file.

To start only Honcho's API and its database dependencies, without starting the
model-processing worker, run on the Oracle host:

```sh
cd /opt/honcho
docker compose --profile configured -f compose.yml up -d database redis api
docker compose -f compose.yml ps
curl -fsS http://127.0.0.1:8000/health
```

This starts the API and runs its startup/schema initialization. Then deploy
My Assistants with the updated `deploy/compose.yml`. Confirm the Memory settings
page reports Honcho reachable before selecting Honcho for a Bot. Leave the
`deriver` stopped until both model providers are configured and cost is agreed.
Keep private environment files on the server.

End-to-end memory verification still remains pending. Before the correction,
four synthetic Gemini API requests were sent: one generation request failed
because the old model was unavailable, one generation request succeeded, and
two embedding requests succeeded. No conversation content was sent by those
probes. No billing configuration was changed.

Inspect prepared services with:

```sh
cd /opt/honcho
docker compose -f compose.yml ps
```

Before the correction, four synthetic Gemini API requests were sent: one
generation request failed because the old model was unavailable, one generation
request succeeded, and two embedding requests succeeded. No conversation content
was sent by those probes. No billing configuration was changed.
