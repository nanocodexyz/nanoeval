#!/bin/sh
set -eu
cat <<'JS' > solver.mjs
export function solve(values) {
  return values.reduce((acc, value) => acc + value, 0)
}
JS
printf '10,30,45
' > verified.txt
