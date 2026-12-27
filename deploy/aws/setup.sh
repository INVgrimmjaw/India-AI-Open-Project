#!/usr/bin/env bash
# Sets up Tomato Live on one Ubuntu server, such as an AWS EC2 instance, and updates it later.
# It installs Docker, adds swap, asks for the settings once, then builds and starts the app,
# PostgreSQL and Caddy (HTTPS) with deploy/aws/compose.yml.
#
#   First time, on the server:
#     git clone https://github.com/INVgrimmjaw/India-AI-Open-Project.git
#     sudo bash India-AI-Open-Project/deploy/aws/setup.sh
#   Deploy the latest code later:
#     sudo bash India-AI-Open-Project/deploy/aws/setup.sh update
#
# The settings are kept in deploy/aws/.env, readable by root only and ignored by git. The
# database password and the JWT secret are generated here. Secrets are never printed.
set -euo pipefail

cd "$(dirname "$0")"
COMPOSE=(docker compose --env-file .env -f compose.yml)

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "run it with sudo: sudo bash $0 ${1:-}"

public_ip() {
  local token
  token="$(curl -fsS -m 3 -X PUT http://169.254.169.254/latest/api/token \
    -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null || true)"
  if [ -n "$token" ]; then
    curl -fsS -m 3 -H "X-aws-ec2-metadata-token: $token" \
      http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null && return
  fi
  curl -fsS -m 5 https://checkip.amazonaws.com | tr -d '[:space:]'
}

# Everything runs from main, so bash has read the whole file before `git pull` can change it.
main() {
if [ "${1:-}" = "update" ]; then
  step "Getting the latest code"
  # As the checkout's owner: git refuses a repository owned by someone else.
  sudo -u "$(stat -c %U ../..)" git -C ../.. pull --ff-only
fi

if ! command -v docker >/dev/null 2>&1; then
  step "Installing Docker"
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null

# Small instances run out of memory while building the frontend without swap.
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  step "Adding 2 GB of swap"
  [ -f /swapfile ] || fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi

IP="$(public_ip || true)"

if [ ! -f .env ]; then
  step "Settings. Asked once and saved in deploy/aws/.env, readable by root only"
  echo "This server's public address is ${IP:-unknown}. Point your domain's A record at it first."
  read -rp "Domain for the site, for example tomato-live.duckdns.org: " SITE_DOMAIN
  read -rp "Payment webhook secret: " PAYMENT_WEBHOOK_SECRET
  read -rp "Password for the demo logins (8 or more characters; it goes in the README): " SEED_PASSWORD
  read -rsp "Groq API key (press Enter to skip; support then answers from rules): " GROQ_API_KEY; echo

  SITE_DOMAIN="$(printf %s "$SITE_DOMAIN" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  SITE_DOMAIN="${SITE_DOMAIN#https://}"; SITE_DOMAIN="${SITE_DOMAIN#http://}"; SITE_DOMAIN="${SITE_DOMAIN%/}"
  [[ "$SITE_DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
    fail "'$SITE_DOMAIN' is not a domain name"
  [ -n "$PAYMENT_WEBHOOK_SECRET" ] || fail "the payment webhook secret is required"
  [ "${#SEED_PASSWORD}" -ge 8 ] || fail "the demo password must be at least 8 characters"
  for value in "$PAYMENT_WEBHOOK_SECRET" "$SEED_PASSWORD" "$GROQ_API_KEY"; do
    case "$value" in *"'"* | *[[:space:]]*) fail "secrets cannot contain quotes or spaces" ;; esac
  done

  # Single quotes: Docker Compose reads these values literally, with no $ expansion.
  (
    umask 077
    cat >.env <<EOF
SITE_DOMAIN='$SITE_DOMAIN'
PAYMENT_WEBHOOK_SECRET='$PAYMENT_WEBHOOK_SECRET'
SEED_PASSWORD='$SEED_PASSWORD'
GROQ_API_KEY='$GROQ_API_KEY'
DB_PASSWORD='$(openssl rand -hex 24)'
JWT_SECRET='$(openssl rand -hex 48)'
EOF
  )
  echo "Saved. To change a setting later, edit deploy/aws/.env with sudo and run this script again."
fi

SITE_DOMAIN="$(sed -n "s/^SITE_DOMAIN='\(.*\)'$/\1/p" .env)"

step "Checking that $SITE_DOMAIN points to this server"
RESOLVED="$(getent ahostsv4 "$SITE_DOMAIN" | awk 'NR == 1 { print $1 }' || true)"
if [ -n "$IP" ] && [ "$RESOLVED" = "$IP" ]; then
  echo "Yes: $SITE_DOMAIN is $IP."
else
  echo "Warning: $SITE_DOMAIN is '${RESOLVED:-not found}' but this server is '${IP:-unknown}'."
  echo "HTTPS starts working once the domain points here. Caddy keeps retrying."
fi

step "Building and starting. The first build takes about 5 minutes"
"${COMPOSE[@]}" up -d --build --remove-orphans
docker image prune -f >/dev/null

step "Waiting for the app to answer"
local up=""
for _ in $(seq 1 60); do
  if "${COMPOSE[@]}" exec -T app node -e \
    "fetch('http://127.0.0.1:8080/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null; then
    up=yes
    echo "The app is up."
    break
  fi
  sleep 3
done
[ -n "$up" ] || fail "the app did not start. Logs: sudo docker compose -f $(pwd)/compose.yml logs --tail 80 app"

step "Checking https://$SITE_DOMAIN (the first certificate can take a minute)"
for _ in $(seq 1 30); do
  if curl -fsS -m 10 -o /dev/null "https://$SITE_DOMAIN/health"; then
    printf '\nLive: https://%s\nAPI docs: https://%s/docs\n' "$SITE_DOMAIN" "$SITE_DOMAIN"
    exit 0
  fi
  sleep 5
done

echo "HTTPS is not answering yet. Check that the domain points to ${IP:-this server} and that ports 80 and 443 are open."
echo "Logs: sudo docker compose -f $(pwd)/compose.yml logs --tail 50 caddy app"
exit 1
}

main "$@"
