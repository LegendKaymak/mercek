#!/bin/sh
# Builds the release downloads into release/ with the Debian (glibc) build of
# Bun, at the same version as the dev image (dev/Containerfile). See dev/release.ts.
set -eu
cd "$(dirname "$0")/.."
exec podman run --rm -v "$(pwd)":/workspace:z -v mercek-node-modules:/workspace/node_modules -w /workspace \
  docker.io/oven/bun:1.4.5 sh -c 'bun install --frozen-lockfile && bun run dev/release.ts'
