#!/usr/bin/env bash
# Run the Addie LiveKit worker on this machine (e.g. against production for a
# rehearsal). Loads two private env files into this process only:
#   ~/.config/addie/livekit.env         LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
#   ~/.config/addie/livekit-worker.env  everything else (see README)
# Override the paths with ADDIE_LIVEKIT_ENV_FILE / ADDIE_WORKER_ENV_FILE.
# Usage: npm run voice-agent:local [-- start|dev]
set -euo pipefail
cd "$(dirname "$0")/.."

for file in "${ADDIE_LIVEKIT_ENV_FILE:-$HOME/.config/addie/livekit.env}" \
            "${ADDIE_WORKER_ENV_FILE:-$HOME/.config/addie/livekit-worker.env}"; do
  if [ ! -f "$file" ]; then
    echo "[addie-voice-agent] missing env file: $file" >&2
    exit 1
  fi
  mode=$(stat -c %a "$file" 2>/dev/null || stat -f %Lp "$file")
  if [ "$mode" != "600" ]; then
    echo "[addie-voice-agent] $file must be mode 600 (chmod 600 $file); it is $mode" >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1090
  . "$file"
  set +a
done

[ -d node_modules ] || npm ci
npm run build
exec node dist/livekit-worker.js "${1:-start}"
