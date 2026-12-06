#!/bin/sh
set -eu
cat <<'CSV' > totals.csv
bucket,total
a,40
b,60
c,50
CSV
