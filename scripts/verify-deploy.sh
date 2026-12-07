#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

export XDG_CONFIG_HOME="${NANOEVAL_WRANGLER_HOME:-$HOME/.config/nanocode-wrangler-tempo}"
export CLOUDFLARE_ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-0a39052b0a32ba8c8444345fe21b7595}"

expected_sha="${1:-${VERIFY_EXPECTED_SHA:-}}"
if [ "$expected_sha" = "--any-sha" ]; then
  expected_sha=""
elif [ -z "$expected_sha" ] && git rev-parse --short HEAD >/dev/null 2>&1; then
  expected_sha="$(git rev-parse --short HEAD)"
fi

if [ -z "${NANOEVAL_URL:-}" ] || [ -z "${NANOEVAL_TOKEN:-}" ]; then
  if [ -r "$HOME/.config/nanoeval/deployed.env" ]; then
    set -a
    source "$HOME/.config/nanoeval/deployed.env"
    set +a
  fi
fi

if [ -z "${NANOEVAL_URL:-}" ] || [ -z "${NANOEVAL_TOKEN:-}" ]; then
  printf "verify-deploy: NANOEVAL_URL and NANOEVAL_TOKEN are required\n" >&2
  exit 2
fi

base_url="${NANOEVAL_URL%/}"
min_ttl_min="${VERIFY_MIN_OAUTH_TTL_MIN:-30}"
tail_seconds="${VERIFY_TAIL_SECONDS:-15}"
worker_name="${VERIFY_WORKER_NAME:-nanoeval}"
wrangler_bin="${WRANGLER_BIN:-./node_modules/.bin/wrangler}"
allow_no_plans="${VERIFY_ALLOW_NO_PLANS:-0}"

version_json="$(curl -sSf -H "Authorization: Bearer $NANOEVAL_TOKEN" "$base_url/v1/version")"
printf "version: %s\n" "$version_json"
node -e '
const body = JSON.parse(process.argv[1]);
const expected = process.argv[2];
if (typeof body !== "object" || body === null) throw new Error("invalid /v1/version payload");
if (expected) {
  const commit = String(body.commit ?? body.sha ?? body.version ?? "");
  if (!commit.includes(expected)) {
    console.error("verify-deploy: version mismatch: expected " + expected + ", got " + JSON.stringify(body));
    process.exit(1);
  }
}
' "$version_json" "$expected_sha"

plans_json="$(curl -sSf -H "Authorization: Bearer $NANOEVAL_TOKEN" "$base_url/v1/plans")"
printf "plans: %s\n" "$plans_json"
node -e '
const payload = JSON.parse(process.argv[1]);
const minMinutes = Number(process.argv[2]);
const allowEmpty = process.argv[3] === "1";
const minMs = minMinutes * 60 * 1000;
const now = Date.now();
const entries = Object.entries(payload && typeof payload === "object" ? payload : {}).filter(
  ([, v]) => v && typeof v === "object" && !Array.isArray(v),
);
let authenticated = 0;
const failures = [];
for (const [provider, info] of entries) {
  const state = info.state;
  if (state === "authenticated" || info.signed_in === true) {
    authenticated++;
    const exp = Number(info.expires_at ?? info.expiresAt ?? 0);
    const remainingMs = exp - now;
    if (!Number.isFinite(exp) || remainingMs <= minMs) {
      failures.push(
        provider + " OAuth TTL " + Math.round(remainingMs / 60000) + "m <= " + minMinutes + "m",
      );
    }
  }
}
if (authenticated === 0 && !allowEmpty) {
  failures.push("no authenticated OAuth plans found");
}
if (failures.length > 0) {
  console.error("verify-deploy: /v1/plans check failed: " + failures.join("; "));
  process.exit(1);
}
' "$plans_json" "$min_ttl_min" "$allow_no_plans"

tail_file="$(mktemp)"
trap 'rm -f "$tail_file"' EXIT
set +e
timeout "${tail_seconds}s" "$wrangler_bin" tail "$worker_name" --status error --format json >"$tail_file" 2>/dev/null
tail_rc=$?
set -e
if [ "$tail_rc" -ne 0 ] && [ "$tail_rc" -ne 124 ]; then
  printf "verify-deploy: wrangler tail failed with exit code %s\n" "$tail_rc" >&2
  exit 1
fi

node -e '
const fs = require("node:fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
const violations = [];
for (const line of raw.split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) continue;
  let evt;
  try {
    evt = JSON.parse(trimmed);
  } catch {
    continue;
  }
  const outcome = String(evt.outcome ?? "");
  const status = Number(evt.event?.response?.status ?? 0);
  const exceptions = Array.isArray(evt.exceptions) ? evt.exceptions : [];
  const text = JSON.stringify(evt);
  if (outcome === "exceededMemory" || text.includes("exceededMemory")) {
    violations.push("exceededMemory: " + (evt.event?.request?.url ?? outcome));
  } else if (status >= 500) {
    violations.push("worker " + status + ": " + (evt.event?.request?.url ?? "unknown"));
  } else if (outcome === "exception" || exceptions.length > 0) {
    const msg = exceptions[0]?.message ?? outcome;
    violations.push("exception: " + msg);
  }
}
if (violations.length > 0) {
  console.error("verify-deploy: live worker errors detected:\n" + violations.join("\n"));
  process.exit(1);
}
console.log("verify-deploy: PASS (version, OAuth TTL > " + process.argv[2] + "m, " + process.argv[3] + "s tail clean)");
' "$tail_file" "$min_ttl_min" "$tail_seconds"
