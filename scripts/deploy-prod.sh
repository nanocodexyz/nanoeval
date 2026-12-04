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

if [ -r "$HOME/.config/nanoeval/deployed.env" ]; then
  set -a
  source "$HOME/.config/nanoeval/deployed.env"
  set +a
  version=$(curl -sSf -H "Authorization: Bearer $NANOEVAL_TOKEN" "$NANOEVAL_URL/v1/version")
  printf "version: %s\n" "$version"
  printf "%s" "$version" | grep -q "\"$sha\""
  printf "routes: %s\n" "$(curl -sSf -H "Authorization: Bearer $NANOEVAL_TOKEN" "$NANOEVAL_URL/v1/routes")"
  printf "plans: %s\n" "$(curl -sSf -H "Authorization: Bearer $NANOEVAL_TOKEN" "$NANOEVAL_URL/v1/plans")"
fi

if timeout 5 ./node_modules/.bin/wrangler tail nanoeval --status error --format pretty 2>/dev/null | grep -q "Exception Thrown"; then
  printf "live worker reported exceptions right after deploy\n" >&2
  exit 1
fi
