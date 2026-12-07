#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

export XDG_CONFIG_HOME="${NANOEVAL_WRANGLER_HOME:-$HOME/.config/nanocode-wrangler-tempo}"
export CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-0a39052b0a32ba8c8444345fe21b7595}"

npm run lint
npm run check:types
npm run smoke:worker
npm run python-assets

sha=$(git rev-parse --short HEAD)
./node_modules/.bin/wrangler deploy -c wrangler.python.jsonc
./node_modules/.bin/wrangler deploy -c wrangler.relay.jsonc --var "COMMIT:$sha"

bash scripts/verify-deploy.sh "$sha"
