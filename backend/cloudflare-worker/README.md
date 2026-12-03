# desktop-buddy-api

Cloudflare Worker + R2 backend. See the root [README](../../README.md) for setup.

Quick deploy:

```bash
npm install
npx wrangler login
npx wrangler r2 bucket create desktop-buddy-drawings
npx wrangler secret put UPLOAD_CODE
npx wrangler secret put DEVICE_TOKEN
npx wrangler deploy
```
