#!/bin/sh
set -eu
cat <<'JSON' > layout.json
{
  "width": 64,
  "height": 48,
  "quadrants": {
    "top_left": "#DC2626",
    "top_right": "#2563EB",
    "bottom_left": "#16A34A",
    "bottom_right": "#EAB308"
  }
}
JSON
