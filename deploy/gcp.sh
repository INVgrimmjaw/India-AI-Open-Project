#!/usr/bin/env bash
# Deploys Tomato Live to Google Cloud: Cloud Run runs the API, the dispatch worker, the tracking
# streams and the React frontend; Cloud SQL runs PostgreSQL; Secret Manager holds the secrets. Run it from the repository
# root, in Git Bash or any POSIX shell, after `gcloud auth login`.
#
#   One-time setup (safe to run again, it skips what exists):
#     PROJECT_ID=my-project PAYMENT_WEBHOOK_SECRET=... SEED_PASSWORD=... GROQ_API_KEY=... deploy/gcp.sh setup
#   Build and deploy the current code:
#     PROJECT_ID=my-project deploy/gcp.sh deploy
#   Print the service URL:
#     PROJECT_ID=my-project deploy/gcp.sh url
#
# Secrets are read from the environment and sent straight to Secret Manager. Nothing secret is
# written to disk or printed. The JWT secret and the database password are generated here.
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project id}"
REGION="${REGION:-asia-south1}"
SERVICE="${SERVICE:-tomato-live}"
INSTANCE="${DB_INSTANCE:-tomato-db}"
# db-f1-micro is the cheapest tier. If the live load test is slow, move up with:
#   gcloud sql instances patch tomato-db --tier=db-g1-small
TIER="${DB_TIER:-db-f1-micro}"
DB_NAME=tomato
DB_USER=tomato
RUNTIME_SA="${SERVICE}@${PROJECT_ID}.iam.gserviceaccount.com"

gc() { gcloud --project "$PROJECT_ID" --quiet "$@"; }
exists() { "$@" >/dev/null 2>&1; }
step() { printf '\n== %s\n' "$*"; }

# Creates a secret holding VALUE, or adds VALUE as its newest version.
put_secret() {
  if exists gc secrets describe "$1"; then
    printf %s "$2" | gc secrets versions add "$1" --data-file=- >/dev/null
  else
    printf %s "$2" | gc secrets create "$1" --replication-policy=automatic --data-file=- >/dev/null
  fi
  echo "secret $1 stored"
}

setup() {
  : "${PAYMENT_WEBHOOK_SECRET:?Set PAYMENT_WEBHOOK_SECRET (the evaluation uses the value given in the brief)}"
  : "${SEED_PASSWORD:?Set SEED_PASSWORD, the password for the demo logins (at least 8 characters)}"

  step "Enabling APIs"
  gc services enable run.googleapis.com sqladmin.googleapis.com secretmanager.googleapis.com \
    cloudbuild.googleapis.com artifactregistry.googleapis.com

  step "Cloud SQL instance $INSTANCE ($TIER, PostgreSQL 17, $REGION). Creating one takes about 10 minutes"
  if ! exists gc sql instances describe "$INSTANCE"; then
    # Shared-core tiers need the Enterprise edition. 50 connections leaves room for two instances
    # during a rollout: each uses DATABASE_POOL_SIZE + DISPATCH_CONCURRENCY + 2 = 16.
    gc sql instances create "$INSTANCE" --database-version=POSTGRES_17 --edition=ENTERPRISE \
      --tier="$TIER" --region="$REGION" --storage-type=SSD --storage-size=10 \
      --database-flags=max_connections=50
  fi
  exists gc sql databases describe "$DB_NAME" --instance="$INSTANCE" ||
    gc sql databases create "$DB_NAME" --instance="$INSTANCE"

  step "Database user and connection secret"
  if ! exists gc secrets describe tomato-database-url; then
    local password
    password="$(openssl rand -hex 24)"
    if exists gc sql users describe "$DB_USER" --instance="$INSTANCE"; then
      gc sql users set-password "$DB_USER" --instance="$INSTANCE" --password="$password"
    else
      gc sql users create "$DB_USER" --instance="$INSTANCE" --password="$password"
    fi
    # Cloud Run reaches Cloud SQL through a Unix socket that --add-cloudsql-instances mounts.
    put_secret tomato-database-url \
      "postgres://${DB_USER}:${password}@/${DB_NAME}?host=/cloudsql/${PROJECT_ID}:${REGION}:${INSTANCE}"
  fi

  step "Application secrets"
  exists gc secrets describe tomato-jwt-secret ||
    put_secret tomato-jwt-secret "$(openssl rand -base64 48 | tr '+/' '-_' | tr -d '=\n')"
  put_secret tomato-webhook-secret "$PAYMENT_WEBHOOK_SECRET"
  put_secret tomato-seed-password "$SEED_PASSWORD"
  if [ -n "${GROQ_API_KEY:-}" ]; then put_secret tomato-groq-api-key "$GROQ_API_KEY"; fi

  step "Service accounts"
  exists gc iam service-accounts describe "$RUNTIME_SA" ||
    gc iam service-accounts create "$SERVICE" --display-name="Tomato Live (Cloud Run)"
  for role in roles/cloudsql.client roles/secretmanager.secretAccessor; do
    gc projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${RUNTIME_SA}" \
      --role="$role" --condition=None >/dev/null
  done
  # Source deploys are built by Cloud Build as the Compute Engine default service account.
  local number
  number="$(gc projects describe "$PROJECT_ID" --format='value(projectNumber)')"
  gc projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${number}-compute@developer.gserviceaccount.com" \
    --role=roles/run.builder --condition=None >/dev/null
  echo "Setup done. Next: PROJECT_ID=$PROJECT_ID deploy/gcp.sh deploy"
}

deploy() {
  local secrets="DATABASE_URL=tomato-database-url:latest,JWT_SECRET=tomato-jwt-secret:latest"
  secrets+=",PAYMENT_WEBHOOK_SECRET=tomato-webhook-secret:latest,SEED_PASSWORD=tomato-seed-password:latest"
  if exists gc secrets describe tomato-groq-api-key; then secrets+=",GROQ_API_KEY=tomato-groq-api-key:latest"; fi

  step "Building the Dockerfile with Cloud Build and deploying $SERVICE to Cloud Run"
  # --no-cpu-throttling and one warm instance: the dispatch worker and the tracking streams run
  # between requests, so the CPU must stay on. --timeout 3600 lets a stream stay open an hour.
  gc run deploy "$SERVICE" --source . --region "$REGION" --service-account "$RUNTIME_SA" \
    --add-cloudsql-instances "${PROJECT_ID}:${REGION}:${INSTANCE}" \
    --no-cpu-throttling --min-instances 1 --max-instances 1 --cpu 1 --memory 512Mi \
    --concurrency 500 --timeout 3600 --allow-unauthenticated \
    --set-env-vars "EVAL_HOOKS_ENABLED=true,MOCK_PAYMENTS_ENABLED=true,TRUST_PROXY=true,DATABASE_POOL_SIZE=8,DISPATCH_CONCURRENCY=6,LOG_LEVEL=info" \
    --set-secrets "$secrets"

  local base
  base="$(url)"
  step "Checking $base"
  curl -fsS "$base/health" && echo
  curl -fsS -o /dev/null -w "docs %{http_code}\n" "$base/docs/json"
  curl -fsS -o /dev/null -w "frontend %{http_code}\n" "$base/"
}

url() { gc run services describe "$SERVICE" --region "$REGION" --format='value(status.url)'; }

case "${1:-}" in
  setup) setup ;;
  deploy) deploy ;;
  url) url ;;
  *) echo "usage: deploy/gcp.sh setup|deploy|url" >&2; exit 2 ;;
esac
