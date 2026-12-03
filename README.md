# Desktop Buddy

Small Wi-Fi desk display for a colleague: kids draw in a classic Paint-style page and hit Send; a Seeed XIAO ESP32-C6 shows the drawing on a 128×160 ST7735 TFT. A rotary encoder scrolls; the button refreshes.

## Architecture (near-zero cost)

| Piece | Choice | Why |
|---|---|---|
| Drawing website | **GitHub Pages** (static Paint UI) | Free hosting; kids need no GitHub account |
| API + private storage | **Cloudflare Worker + R2** | Free tier is enough; drawings are not public URLs |
| Device | ESP32 polls HTTPS every few minutes | No inbound ports; works behind company IoT Wi-Fi |

### Auth model

- **Upload is open** on purpose: anyone with the Pages URL can draw, enter a name, and Send. No family upload code.
- **Device** sends `Authorization: Bearer <DEVICE_TOKEN>` and `X-Device-Id`. It can only list/download its own prefix in R2 (`devices/<DEVICE_ID>/…`).
- R2 objects are **not** publicly readable. Do not put Wi-Fi passwords or real secrets in Git.

### Why not “GitHub Pages alone”?

Pages cannot accept uploads or keep private blobs. Azure Blob + Functions also works if you prefer company Azure later; Cloudflare is simpler for a personal free-tier MVP.

### Free-tier limits (approx., check current Cloudflare docs)

- Workers: generous daily request quota on the free plan
- R2: 10 GB storage, 1 M Class A + 10 M Class B ops / month on the free allowance
- GitHub Pages: fine for a tiny static site

For a family uploading a few drawings a day, cost should stay **$0**.

### Company IoT Wi-Fi notes

- Register the XIAO’s **Wi-Fi MAC** with IT before expecting a DHCP lease. Use the `wifi_mac_test` sketch; Serial + TFT show the MAC.
- Outbound HTTPS to `*.workers.dev` (or your custom domain) must be allowed. If the network does TLS inspection, you may need to trust a corporate CA in firmware later (`setInsecure()` is used for the MVP).
- Do not put company Wi-Fi passwords in Git.

## Hardware

- Seeed Studio XIAO ESP32-C6  
- 1.8" 128×160 SPI TFT (ST7735B; J1 = 3.3 V)  
- EC11 rotary encoder + push switch  
- 3.7 V 500 mAh LiPo on XIAO battery pads  

### Wiring

| Component | XIAO pin |
|---|---|
| TFT RST | D2 |
| TFT CS | D3 |
| TFT D/C | D4 |
| TFT DIN / MOSI | D10 |
| TFT CLK / SCK | D8 |
| TFT VCC + BL | 3V3 |
| TFT GND | GND |
| Encoder A | D0 |
| Encoder B | D1 |
| Encoder common | GND |
| Encoder switch | D5 ↔ GND |

## Repository layout

```
firmware/wifi_mac_test/   # MAC + Wi-Fi connectivity smoke test
firmware/desktop_buddy/   # Full buddy firmware
web/                      # Classic Paint UI (GitHub Pages)
backend/cloudflare-worker # Upload/list/download API
```

## 1) Wi-Fi / MAC test (Arduino IDE)

1. Board package: **esp32 by Espressif** → board **Seeed XIAO ESP32-C6**
2. Libraries: **Adafruit GFX**, **Adafruit ST7735 and ST7789 Library**
3. Copy `firmware/wifi_mac_test/secrets.h.example` → `secrets.h`
4. Set `WIFI_SSID` / `WIFI_PASSWORD` locally (never commit `secrets.h`)
5. Open `wifi_mac_test.ino`, flash, open Serial Monitor 115200

If the panel looks wrong, change `tft.initR(INITR_BLACKTAB)` to `INITR_GREENTAB`, `INITR_REDTAB`, or `INITR_18GREENTAB`.

Give IT the printed MAC for IoT registration.

## 2) Cloudflare backend (you run these once)

Prerequisites: a free Cloudflare account, Node.js 18+.

```bash
cd backend/cloudflare-worker
npm install
npx wrangler login
npx wrangler r2 bucket create desktop-buddy-drawings
npx wrangler secret put DEVICE_TOKEN    # long random string for the ESP32
# optional CORS override (Worker already defaults to the Pages origin):
# npx wrangler secret put ALLOWED_ORIGIN
#   value: https://tessavana.github.io
npx wrangler deploy
```

Worker URL for this project: `https://desktop-buddy-api.taco-buddy.workers.dev`.

Edit `wrangler.toml` `[vars] DEVICE_ID` if you want a different id (must match firmware).

**CORS:** The Worker defaults `Access-Control-Allow-Origin` to `https://tessavana.github.io`. If uploads fail in the browser with a CORS error, set the secret explicitly:

```bash
npx wrangler secret put ALLOWED_ORIGIN
# paste: https://tessavana.github.io
```

Then redeploy (`npx wrangler deploy`) so the code default (or secret) is live.

## 3) Paint website

Live site: **https://tessavana.github.io/desktop-buddy/**

Kids see **Taco's Paint** — a classic Windows 95/98 Paint–style page: draw on the canvas, enter a **Name**, hit **Send**, then browse **Taco's gallery** of everything created. No upload code, no API URL field, no file picker.

### API base URL

`web/config.js` is set to:

```js
const API_BASE = "https://desktop-buddy-api.taco-buddy.workers.dev";
```

Change that one line if the Worker URL ever moves, then push to `main` so Pages redeploys.

On Send, the browser resizes the drawing to fit **128×160**, packs **RGB565 / DBUDY1** for the desk device, and also uploads a **PNG preview**. The Worker stores both in R2 (`*.rgb565` + `*.preview.png`) with the drawer name in `customMetadata`.

Public gallery API (after Worker deploy):

- `GET /api/drawings` → `{ drawings: [{ id, name, uploaded, previewUrl }] }`
- `GET /api/drawings/:id/preview` → PNG thumbnail

**After pulling Worker changes**, redeploy from your machine:

```bash
cd backend/cloudflare-worker
git pull
npx wrangler deploy
```

## 4) Buddy firmware

1. Extra library: **ArduinoJson** (v7)
2. Copy `firmware/desktop_buddy/secrets.h.example` → `secrets.h`
3. Fill Wi-Fi, `DEVICE_ID`, `DEVICE_TOKEN`, `API_BASE_URL`
4. Flash `desktop_buddy.ino`

### Device behaviour

| State | Meaning |
|---|---|
| Connecting Wi-Fi | Associating / waiting for lease |
| Online | Connected; syncing |
| No drawings yet | Empty library |
| `n/m` caption | Showing drawing n of m |
| Download failed | Will retry on next poll / button |
| Wi-Fi lost | Auto-reconnect |

- **Rotate** encoder: previous / next drawing  
- **Press** encoder: refresh from cloud now  
- Poll interval: 5 minutes (`POLL_INTERVAL_MS` in `config.h`)  
- Keeps up to **20** drawings in LittleFS (~40 KB each RGB565 ≈ 800 KB). Cloud R2 keeps up to **50** (Worker prunes older).

## What I need from you (before Azure / public go-live)

Nothing in this repo changes company Azure. To go live you only need to:

1. Confirm IoT Wi-Fi registration for MAC `9C:CC:01:18:9A:4C` (from your flash log).
2. Create Cloudflare account + run the Wrangler commands above (or ask me after `wrangler login` on a machine I can use).
3. Put real values in local `secrets.h` / Wrangler secrets — **not** in chat if you can avoid it.
4. Confirm `web/config.js` `API_BASE` matches the Worker URL (already set for taco-buddy).
5. After pulling CORS default changes, redeploy the Worker (`npx wrangler deploy`) so Pages uploads are allowed from `https://tessavana.github.io`.
6. Enable GitHub Pages for `web/` if not already live.
7. Optional later: custom domain, corporate TLS CA pinning, Azure Blob instead of R2.

## Security checklist

- [ ] `secrets.h` gitignored  
- [ ] Device token only on the device + Worker secret store  
- [ ] R2 bucket has no public access  
- [ ] Drawings not linked from a public CDN  
- [ ] No Wi-Fi passwords or real secrets committed  

## Testing without hardware

- Worker: `npm run dev` then `curl` health/upload  
- Web: open Paint UI, draw, enter a name, Send  
- Firmware compile: Arduino IDE / cli on your Mac with the board package installed (not available in this cloud agent)
