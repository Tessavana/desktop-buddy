# desktop-buddy-api

Cloudflare Worker + R2 backend. See the root [README](../../README.md).

## Deploy (do this after pulling `main`)

Paint uploads **160×128** landscape DBUDY1. Older Workers that only allow
`w ≤ 128` will return `Invalid rgb565 payload` — redeploy after every pull:

```bash
cd backend/cloudflare-worker
git pull
npm install   # first time
npx wrangler deploy
node test-rgb565.mjs   # optional local header/length checks
```

`DEVICE_TOKEN` must already exist as a Worker secret (same value as firmware `secrets.h`). First time only:

```bash
npx wrangler r2 bucket create desktop-buddy-drawings
npx wrangler secret put DEVICE_TOKEN
```

Verify:

```bash
curl -s https://desktop-buddy-api.taco-buddy.workers.dev/api/health
curl -s https://desktop-buddy-api.taco-buddy.workers.dev/api/drawings
```

Gallery should return JSON `{ "drawings": [ ... ] }`, not `404`.

## API

- `POST /api/upload` — open; multipart `file` (rgb565) + optional `preview` (PNG) + `name`
- `GET /api/drawings` — public list
- `GET /api/drawings/:id/preview` — public PNG (synthesizes from rgb565 if `.preview.png` missing)
- `DELETE /api/drawings` — wipe all R2 drawings for the device (**auth**: `DEVICE_TOKEN` + `X-Device-Id`)
- Device list/download still require `DEVICE_TOKEN` + `X-Device-Id`

### Wipe gallery (start fresh for Mac format)

```bash
export DEVICE_TOKEN='…'   # never commit
./scripts/wipe-drawings.sh
```

Agent environments usually lack Wrangler login / the token — run this locally after `npx wrangler deploy`.
