#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
PORT="${PORT:-8765}"
echo "배달 장부: http://127.0.0.1:${PORT}/"
echo "위치 기록은 localhost 또는 HTTPS에서만 동작합니다."
exec python3 -m http.server "$PORT" --bind 127.0.0.1
