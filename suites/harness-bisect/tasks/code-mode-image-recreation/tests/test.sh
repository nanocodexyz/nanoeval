#!/bin/sh
set -eu
logs="$NANOEVAL_VERIFIER_LOGS"
[ -n "$logs" ] || logs=/logs/verifier
mkdir -p "$logs"
if [ ! -f layout.json ]; then
  printf '0
' > "$logs/reward.txt"
  printf 'layout.json is missing
' >&2
  exit 1
fi
compact=$(tr -d ' 
	' < layout.json)
expected='{"width":64,"height":48,"quadrants":{"top_left":"#DC2626","top_right":"#2563EB","bottom_left":"#16A34A","bottom_right":"#EAB308"}}'
if [ "$compact" = "$expected" ]; then
  printf '1
' > "$logs/reward.txt"
  printf 'layout.json matches target-layout.png
'
else
  printf '0
' > "$logs/reward.txt"
  printf 'layout.json mismatch: %s
' "$compact" >&2
  exit 1
fi
