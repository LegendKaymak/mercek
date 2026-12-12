#!/bin/sh
# Typecheck and rebuild dist/mercek.html in the dev container.
set -eu
cd "$(dirname "$0")/.."
exec podman run --rm -v "$(pwd)":/workspace:z -v mercek-node-modules:/workspace/node_modules -w /workspace localhost/mercek-dev sh -c "bun install --frozen-lockfile && bunx tsc --noEmit && bun run build"
