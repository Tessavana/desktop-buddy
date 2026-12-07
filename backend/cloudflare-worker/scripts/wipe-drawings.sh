#!/usr/bin/env bash
# Wipe all R2 drawings for the buddy device (auth required).
# Does NOT print or commit secrets. Pass DEVICE_TOKEN via env.
#
# Usage:
#   export DEVICE_TOKEN='…'   # same value as Wrangler secret / firmware secrets.h
#   ./scripts/wipe-drawings.sh
#
# Optional:
#   API_BASE=https://desktop-buddy-api.taco-buddy.workers.dev
#   DEVICE_ID=office-buddy-1

set -euo pipefail

API_BASE="${API_BASE:-https://desktop-buddy-api.taco-buddy.workers.dev}"
DEVICE_ID="${DEVICE_ID:-office-buddy-1}"

if [[ -z "${DEVICE_TOKEN:-}" ]]; then
  echo "DEVICE_TOKEN is not set." >&2
  echo "Export it locally (same token as Wrangler / secrets.h), then re-run." >&2
  echo "Example: DEVICE_TOKEN='…' $0" >&2
  exit 1
fi

API_BASE="${API_BASE%/}"

echo "Wiping drawings for device ${DEVICE_ID} via ${API_BASE} …"
# Prefer public path; device path also works.
resp="$(curl -sS -X DELETE \
  -H "Authorization: Bearer ${DEVICE_TOKEN}" \
  -H "X-Device-Id: ${DEVICE_ID}" \
  "${API_BASE}/api/drawings")"

echo "${resp}"
echo "Done. Hard-refresh Paint gallery; buddy clears on next 30s poll."
