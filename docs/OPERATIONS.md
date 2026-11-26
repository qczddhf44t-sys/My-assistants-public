# Operation, backup and restore

[Home](../README.md) · [Oracle deployment](ORACLE.md) · [Test evidence](ACCEPTANCE.md)

## Local operation

Use `npm run local`. It creates a private `.env` if one does not exist, builds from the lockfile, starts the desktop if Docker is available, and serves the application at [localhost:8787](http://localhost:8787). On macOS its temporary runtime avoids cloud-offloaded dependency files and unrelated ancestor project dependencies. Application data remains in `data/` beside the source; dependency/runtime caches can be regenerated. This does not install a login item or a background system service on the Mac.

Ctrl+C in the launching terminal stops the web server. To stop the current desktop, preserving its files:

```sh
docker compose --env-file .env -f deploy/compose.local.yml stop
```

`npm run local` starts it again. Do not use `down -v` unless you intend to remove the desktop's persistent files. The self-hosted desktop stays running until its deployment is stopped; Orgo's optional idle suspension is a separate provider feature.

Inspect `GET /api/health`, `npm run monitor`, or `docker compose ... ps`. The monitor reports reachability and actual Docker CPU/RAM/disk I/O. Compose caps each JSON log file at 10 MB with three rotations. Local foreground logs belong to the terminal; redirect through an OS log rotation policy if installing a local service. Logs do not intentionally contain keys or authentication responses.

## Local backup

```sh
npm run backup -- /absolute/private/path/assistant-backup.tar.gz
```

The supplied script uses SQLite's online backup API for a consistent snapshot, copies the application data and `.env`, and writes a mode-600 archive. It includes the assistant's own login/session credentials if connected. Store it privately; encrypt it before using external storage. Do not upload it into an assistant conversation, website or source repository.

A local backup test restored into a fresh temporary checkout and checked the database and artifact bytes. The separately stored Docker desktop volume is not included by `backup.mjs`; back it up as described below if browser sessions or desktop files matter.

## Local restore

Stop the service. Restore into a **fresh checkout**, which must not contain `.env` or `data/`:

```sh
node scripts/restore.mjs /absolute/private/path/assistant-backup.tar.gz
npm run local
```

The script refuses to overwrite existing data or credentials and rejects parent-directory/absolute archive paths. Only restore your own trusted archives produced by the backup script. Review interrupted actions before resuming. A changed computer/path may require updating explicit provider binary/path overrides in `.env`; the default launcher selects its own installed CLI. You may need to sign in again if a saved provider session has expired.

## Container operation and backups

### Sauvegarde automatique Oracle

Le serveur crée automatiquement une archive cohérente après 2 h (heure de Paris), une fois par nuit, dans le volume applicatif sous `/app/data/backups`. La rotation conserve les 7 archives les plus récentes. **Settings → Account → Download a backup** crée et télécharge aussi une archive à la demande. Ces archives contiennent la base SQLite, les fichiers, la session Codex et les connecteurs chiffrés : gardez-les hors du dépôt et dans un stockage privé chiffré. Le `.env` de la VM n’est pas inclus et doit être conservé séparément.

### Procédure de restauration Oracle testée

La procédure ci-dessous a été testée automatiquement en extrayant une archive vers un répertoire neuf, puis en rouvrant la base SQLite et en comparant un fichier. Sur la VM, ne restaurez jamais par-dessus un conteneur actif :

1. Copiez l’archive privée sur la VM, par exemple dans `/opt/clone-app/restore/assistant-backup.tar.gz`, et vérifiez qu’elle provient bien de cette application.
2. Depuis `/opt/clone-app`, arrêtez uniquement l’application : `docker compose --env-file .env -f deploy/compose.yml stop app`.
3. Sauvegardez le volume actuel avant toute manipulation : `docker run --rm -v personal-assistant_app-data:/source:ro -v /opt/clone-app/restore:/backup debian:bookworm-slim sh -c 'tar czf /backup/pre-restore-app-data.tar.gz -C /source .'`.
4. Videz puis restaurez le volume avec une image temporaire : `docker run --rm -v personal-assistant_app-data:/data -v /opt/clone-app/restore:/restore debian:bookworm-slim sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + && tar xzf /restore/assistant-backup.tar.gz -C /tmp && cp -a /tmp/data/. /data/ && chown -R 1000:1000 /data'`.
5. Redémarrez : `docker compose --env-file .env -f deploy/compose.yml up -d app`, puis contrôlez `curl -fsS https://203-0-113-10.sslip.io/api/health`.
6. Connectez-vous, vérifiez une conversation, un souvenir et un fichier connus, puis examinez les tâches interrompues avant de les reprendre.

Si le contrôle échoue, arrêtez l’app et restaurez `pre-restore-app-data.tar.gz` avec la même méthode. Le `.env` existant et le mot de passe administrateur ne sont ni remplacés ni régénérés.

Production commands use `docker compose --env-file .env -f deploy/compose.yml`. `stop` halts services while retaining volumes; `up -d` restarts them, and `logs --tail=100 app` inspects recent controller logs. Named volumes contain application data, desktop files and Caddy certificates. `restart: unless-stopped` and health checks are supplied; the VM must still exist and Docker must start with the OS.

For a simple consistent volume backup, stop the app and desktop first. Create a private backup directory and archive `personal-assistant_app-data` and `personal-assistant_desktop-data` separately. For example, from the project root:

```sh
mkdir -p backups
chmod 700 backups
docker compose --env-file .env -f deploy/compose.yml stop app desktop
docker run --rm -v personal-assistant_app-data:/source:ro -v "$PWD/backups":/backup debian:bookworm-slim sh -c 'umask 077; tar czf /backup/app-data.tar.gz -C /source .'
docker run --rm -v personal-assistant_desktop-data:/source:ro -v "$PWD/backups":/backup debian:bookworm-slim sh -c 'umask 077; tar czf /backup/desktop-data.tar.gz -C /source .'
docker compose --env-file .env -f deploy/compose.yml up -d
```

Preserve `.env` separately in private encrypted storage. Caddy can renew certificates, but its volumes may also be backed up privately. Local Docker testing validated application/desktop volume persistence and a restart; a complete production volume restoration on Oracle remains untested.

To restore production, stop the stack, create fresh named volumes, and extract the corresponding trusted archive into each volume using a one-off container. Preserve numeric ownership (the application uses uid 1000). Restore the private configuration, start the stack, check health, sign in, verify known memories/artifacts and inspect interrupted actions. Do not restore over a live database. Rehearse this on a separate host before relying on it.

## Limits to know

Only one controller process/replica may own a database. The worker is intentionally serial; it is not a distributed queue. Model retries are bounded and external writes are not automatically retried after unknown outcomes. An Orgo request may continue remotely if its API does not support cancellation; the tested prompt cancellation path is the self-hosted Linux provider. Pause and takeover wait for safe stopping points.

The UI gives additional instructions to the current job. Missing login, unavailable models and provider limits create recoverable waiting states. Usage totals are recorded only when reported by the provider. Token totals in automated tests are simulated fixtures and are never inserted into the owner's database.

Long Codex histories currently have no automatic compaction: the database retains them, and an overly large provider context can require a fresh conversation with reviewed memory. No external notification transport is configured. No voice service is enabled.
