#!/bin/sh
# Development: starts (or restarts) Mercek from the source tree in the dev
# container, as a user service that outlives the shell that launched it.
# Open http://127.0.0.1:5199 afterwards.
set -eu
cd "$(dirname "$0")/.."
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/mercek-dev"
mkdir -p "$STATE"
chmod 700 "$STATE"
systemctl --user stop mercek-dev 2>/dev/null || true
podman rm -f mercek-dev >/dev/null 2>&1 || true
exec systemd-run --user --unit=mercek-dev --collect podman run --rm --init --name mercek-dev \
  -p 127.0.0.1:5199:5199 -p 127.0.0.1:5198:5198 \
  -v "$(pwd)":/workspace:z -v mercek-node-modules:/workspace/node_modules \
  -e MERCEK_HOST=0.0.0.0 -e MERCEK_STATE=/state -e MERCEK_OPEN=0 -v "$STATE":/state:z -w /workspace \
  localhost/mercek-dev bun run dev/server.ts
