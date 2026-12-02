#!/usr/bin/env bash
set -Eeuo pipefail

APP_DIR=/opt/clone-app
DOMAIN=YOUR_SERVER_HOST
PUBLIC_URL=https://$DOMAIN

[[ $(uname -m) == aarch64 || $(uname -m) == arm64 ]] || { echo "Oracle ARM64 requis." >&2; exit 1; }
read -r OWNER_EMAIL
read -r OWNER_PASSWORD
[[ $OWNER_EMAIL == *@* ]] || exit 1
[[ ${#OWNER_PASSWORD} -ge 24 ]] || exit 1

command -v docker >/dev/null || { echo "Docker n’est pas installé." >&2; exit 1; }
docker compose version >/dev/null
systemctl enable --now docker >/dev/null

ensure_web_rule() {
  local port=$1 reject_line accept_line
  reject_line=$(iptables -L INPUT --line-numbers -n | awk '$2 == "REJECT" {print $1; exit}')
  accept_line=$(iptables -L INPUT --line-numbers -n | awk -v p="$port" '$2 == "ACCEPT" && $0 ~ "tcp dpt:" p {print $1; exit}')
  if [[ -n ${accept_line:-} && ( -z ${reject_line:-} || $accept_line -lt $reject_line ) ]]; then return; fi
  while iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null; do
    iptables -D INPUT -p tcp --dport "$port" -j ACCEPT
  done
  reject_line=$(iptables -L INPUT --line-numbers -n | awk '$2 == "REJECT" {print $1; exit}')
  if [[ -n ${reject_line:-} ]]; then
    iptables -I INPUT "$reject_line" -p tcp --dport "$port" -j ACCEPT
  else
    iptables -A INPUT -p tcp --dport "$port" -j ACCEPT
  fi
}

ensure_web_rule 80
ensure_web_rule 443
netfilter-persistent save >/dev/null

cd "$APP_DIR"
umask 077
HONCHO_CLIENT_ENV=/opt/honcho/client.env
[[ -r $HONCHO_CLIENT_ENV ]] || { echo "Honcho client config is missing or unreadable." >&2; exit 1; }
HONCHO_TOKEN=''
while IFS= read -r line; do
  case "$line" in
    HONCHO_TOKEN=*) HONCHO_TOKEN=${line#HONCHO_TOKEN=}; break ;;
  esac
done < "$HONCHO_CLIENT_ENV"
case "$HONCHO_TOKEN" in
  \"*\") HONCHO_TOKEN=${HONCHO_TOKEN#\"}; HONCHO_TOKEN=${HONCHO_TOKEN%\"} ;;
  \'*\') HONCHO_TOKEN=${HONCHO_TOKEN#\'}; HONCHO_TOKEN=${HONCHO_TOKEN%\'} ;;
esac
[[ -n $HONCHO_TOKEN ]] || { echo "Honcho client token is missing." >&2; exit 1; }
export HONCHO_TOKEN

if [[ ! -f .env ]]; then
  SESSION_SECRET=$(openssl rand -hex 48)
  DESKTOP_TOKEN=$(openssl rand -hex 48)
  cat > .env <<EOF
HOST=0.0.0.0
PORT=8787
APP_URL=$PUBLIC_URL
SERVER_URL=$PUBLIC_URL
ASSISTANT_DOMAIN=$DOMAIN
SESSION_SECRET=$SESSION_SECRET
OWNER_EMAIL=$OWNER_EMAIL
OWNER_PASSWORD=$OWNER_PASSWORD
DEV_LOGIN=0
MODEL_PROVIDER=codex
COMPUTER_PROVIDER=self-hosted
DESKTOP_TOKEN=$DESKTOP_TOKEN
JOB_TIMEOUT_MS=600000
ENABLE_PAID_PROVIDERS=0
ENABLE_VOICE=0
KOKORO_URL=http://tts:8880
EOF
  chmod 600 .env
fi
unset OWNER_PASSWORD SESSION_SECRET DESKTOP_TOKEN

# Generate VAPID material once on the VM. Existing values and owner credentials are preserved.
if ! grep -q '^VAPID_PUBLIC_KEY=' .env || ! grep -q '^VAPID_PRIVATE_KEY=' .env; then
  vapid_lines=$(docker run --rm node:22-alpine node -e "const {generateKeyPairSync}=require('node:crypto');const {publicKey,privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});const p=publicKey.export({format:'jwk'}),s=privateKey.export({format:'jwk'});const b=x=>Buffer.from(x,'base64url');console.log('VAPID_PUBLIC_KEY='+Buffer.concat([Buffer.from([4]),b(p.x),b(p.y)]).toString('base64url'));console.log('VAPID_PRIVATE_KEY='+s.d)")
  printf '%s\n' "$vapid_lines" >> .env
  unset vapid_lines
  chmod 600 .env
fi

if ! grep -q '^KOKORO_URL=' .env; then
  printf '%s\n' 'KOKORO_URL=http://tts:8880' >> .env
  chmod 600 .env
fi

export APP_RELEASE=${1:-manual}
docker image prune -f >/dev/null 2>&1 || true
docker builder prune -f --keep-storage=1GB >/dev/null 2>&1 || true
docker compose --env-file .env -f deploy/compose.yml config --quiet
docker compose --env-file .env -f deploy/compose.yml up -d --build --remove-orphans
docker image prune -a -f >/dev/null 2>&1 || true
docker builder prune -f --keep-storage=1GB >/dev/null 2>&1 || true
if ! docker compose --env-file .env -f deploy/compose.yml exec -T https grep -q 'reverse_proxy app:8787' /etc/caddy/Caddyfile 2>/dev/null; then
  docker compose --env-file .env -f deploy/compose.yml up -d --force-recreate https
fi
docker compose --env-file .env -f deploy/compose.yml ps

reject_line=$(iptables -L INPUT --line-numbers -n | awk '$2 == "REJECT" {print $1; exit}')
for port in 80 443; do
  accept_line=$(iptables -L INPUT --line-numbers -n | awk -v p="$port" '$2 == "ACCEPT" && $0 ~ "tcp dpt:" p {print $1; exit}')
  [[ -n ${accept_line:-} && ( -z ${reject_line:-} || $accept_line -lt $reject_line ) ]] || { echo "Règle pare-feu $port mal placée." >&2; exit 1; }
done
