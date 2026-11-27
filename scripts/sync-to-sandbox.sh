#!/usr/bin/env bash
# Sync the Miraje git repo (source of truth) into the sandbox's run project
# (/home/z/my-project), which is what the port-3000 dev server actually serves.
# Usage: bash scripts/sync-to-sandbox.sh
set -euo pipefail

REPO="/home/z/my-project/Miraje"
TARGET="/home/z/my-project"

if [ ! -d "$REPO/src" ]; then
  echo "repo not found at $REPO" >&2
  exit 1
fi

# Source code + app routes (the mirror the dev server compiles).
rsync -a --delete "$REPO/src/" "$TARGET/src/"
# Prisma schema + package manifest (deps must stay in lockstep).
cp "$REPO/prisma/schema.prisma" "$TARGET/prisma/schema.prisma"
cp "$REPO/package.json" "$TARGET/package.json"
# The repo's own env (miraje.db) stays untouched — the sandbox env points at
# its own db/custom.db, and public/ logos differ per environment. Never sync those.

echo "synced src, prisma schema and package.json -> $TARGET"
