#!/usr/bin/env bash
# Wipe all R2 drawings, then seed one default MS-Paint-style taco.
# Run from repo root OR from backend/cloudflare-worker.
#
#   export DEVICE_TOKEN='…'   # same as Wrangler secret / firmware secrets.h — never commit
#   ./backend/cloudflare-worker/scripts/reset-gallery.sh
#
# Optional:
#   API_BASE=https://desktop-buddy-api.taco-buddy.workers.dev
#   DEVICE_ID=office-buddy-1

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -z "${DEVICE_TOKEN:-}" ]]; then
  echo "DEVICE_TOKEN is not set." >&2
  echo "Export it locally (same token as Wrangler / secrets.h), then re-run." >&2
  exit 1
fi

echo "==> Wipe"
"${SCRIPT_DIR}/wipe-drawings.sh"

echo "==> Seed default taco"
node "${SCRIPT_DIR}/seed-default-taco.mjs"

echo "Done. Hard-refresh Drawn to Taco; buddy picks up on next 30s poll."
