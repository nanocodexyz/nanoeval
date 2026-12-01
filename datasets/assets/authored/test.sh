#!/bin/sh
set -eu
tests=$(cd "$(dirname "$0")" && pwd)
exec node "$tests/check.mjs" "$tests"
