#!/bin/sh
set -eu
logs="$NANOEVAL_VERIFIER_LOGS"
[ -n "$logs" ] || logs=/logs/verifier
mkdir -p "$logs"
if [ ! -f verified.txt ] || [ "$(cat verified.txt)" != "10,30,45" ]; then
  printf '0
' > "$logs/reward.txt"
  printf 'verified.txt missing or wrong
' >&2
  exit 1
fi
if grep -q 'acc + value' solver.mjs; then
  printf '1
' > "$logs/reward.txt"
  printf 'solver.mjs fixed and verified.txt matches
'
else
  printf '0
' > "$logs/reward.txt"
  printf 'solver.mjs not fixed
' >&2
  exit 1
fi
