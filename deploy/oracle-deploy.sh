#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TARGET=${ORACLE_TARGET:-ubuntu@203.0.113.10}
SSH_KEY=${ORACLE_SSH_KEY:-$HOME/.ssh/oracle_assistant_rsa}
CREDENTIALS=${ORACLE_CREDENTIALS_FILE:-$HOME/.assistant-credentials/admin-credentials.txt}
REMOTE_DIR=/opt/clone-app
PUBLIC_URL=https://203-0-113-10.sslip.io
RELEASE=${APP_RELEASE:-manual}
[[ $RELEASE =~ ^[a-zA-Z0-9._-]+$ ]] || exit 2

[[ -r "$SSH_KEY" ]] || { echo "Clé SSH Oracle introuvable." >&2; exit 1; }
command -v ssh >/dev/null
command -v tar >/dev/null
command -v openssl >/dev/null

mkdir -p "$(dirname "$CREDENTIALS")"
if [[ ! -f "$CREDENTIALS" ]]; then
  umask 077
  password=$(openssl rand -base64 36 | tr -d '\n' | tr '/+' '_-')
  {
    printf '%s\n' 'owner@assistant.local'
    printf '%s\n' "$PUBLIC_URL"
    printf '%s\n' "$password"
  } > "$CREDENTIALS"
  chmod 600 "$CREDENTIALS"
  unset password
fi
[[ $(stat -f '%Lp' "$CREDENTIALS" 2>/dev/null || stat -c '%a' "$CREDENTIALS") == 600 ]] || chmod 600 "$CREDENTIALS"

OWNER_EMAIL=$(sed -n '1p' "$CREDENTIALS")
OWNER_PASSWORD=$(sed -n '3p' "$CREDENTIALS")
[[ $OWNER_EMAIL == *@* ]] || { echo "Fichier d’identifiants invalide." >&2; exit 1; }
[[ ${#OWNER_PASSWORD} -ge 24 ]] || { echo "Fichier d’identifiants invalide." >&2; exit 1; }

SSH=(ssh -i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new "$TARGET")

echo "Transfert sécurisé de l’application vers Oracle…"
"${SSH[@]}" "sudo mkdir -p '$REMOTE_DIR' && sudo chown ubuntu:ubuntu '$REMOTE_DIR'"
COPYFILE_DISABLE=1 tar --no-xattrs \
  --exclude=.git --exclude=.env --exclude=node_modules --exclude='*/node_modules' \
  --exclude=data --exclude='*/dist' --exclude='.local' --exclude='tests/out' \
  --exclude='graphify-out' --exclude='node_modules.previous-*' --exclude='*/DerivedData' --exclude='*/build' \
  -czf - -C "$ROOT_DIR" . | "${SSH[@]}" "tar -xzf - -C '$REMOTE_DIR'"

echo "Construction et démarrage des services…"
printf '%s\n%s\n' "$OWNER_EMAIL" "$OWNER_PASSWORD" | "${SSH[@]}" "sudo '$REMOTE_DIR/deploy/oracle-remote.sh' '$RELEASE'"
unset OWNER_PASSWORD

echo "Vérification HTTPS…"
for _ in $(seq 1 30); do
  if curl -fsS --max-time 10 "$PUBLIC_URL/api/health" | grep -Fq "\"release\":\"$RELEASE\""; then
    echo "Déploiement vérifié : $PUBLIC_URL"
    echo "Identifiants enregistrés dans $CREDENTIALS (mode 600)."
    exit 0
  fi
  sleep 5
done
echo "Les conteneurs ont démarré, mais HTTPS ne répond pas encore." >&2
exit 1
