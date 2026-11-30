#!/bin/sh
logs=${NANOEVAL_VERIFIER_LOGS:-/logs/verifier}
mkdir -p "$logs"
reward=1
for file in /shared/seen /app/answer; do
  if [ "$(cat "$file" 2>/dev/null)" = pong ]; then
    printf 'ok: %s says pong\n' "$file"
  else
    printf 'failed: %s does not say pong\n' "$file"
    reward=0
  fi
done
printf '%s\n' "$reward" >"$logs/reward.txt"
