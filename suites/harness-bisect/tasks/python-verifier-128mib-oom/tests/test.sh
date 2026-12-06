#!/bin/sh
set -eu
logs="$NANOEVAL_VERIFIER_LOGS"
[ -n "$logs" ] || logs=/logs/verifier
mkdir -p "$logs"
if [ ! -f totals.csv ]; then
  printf '0
' > "$logs/reward.txt"
  printf 'totals.csv is missing
' >&2
  exit 1
fi
expected=$(printf 'bucket,total
a,40
b,60
c,50')
actual=$(cat totals.csv)
if [ "$actual" = "$expected" ]; then
  printf '1
' > "$logs/reward.txt"
  printf 'totals.csv verified within 128 MiB verifier budget
'
else
  printf '0
' > "$logs/reward.txt"
  printf 'totals.csv mismatch
' >&2
  exit 1
fi
