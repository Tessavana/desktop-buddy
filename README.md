# Desktop Buddy (Taco)

Kids draw at home. Taco’s desk buddy shows it at the office.

**Taco’s Paint** is a classic Windows Paint–style page on the phone or laptop. Someone draws, types a name, hits **Send**. A small Wi-Fi screen on the desk — a Seeed XIAO ESP32-C6 with a 128×160 TFT — picks up the picture. Twist the rotary encoder to browse drawings; press it to refresh from the cloud.

Live drawing site: [https://tessavana.github.io/desktop-buddy/](https://tessavana.github.io/desktop-buddy/)

## Hardware

- Seeed Studio XIAO ESP32-C6  
- 1.8" 128×160 SPI TFT (ST7735B; J1 = 3.3 V)  
- EC11 rotary encoder + push switch  
- 3.7 V 500 mAh LiPo on the XIAO battery pads  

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

## How it feels day-to-day

**At home**

1. Open [Taco’s Paint](https://tessavana.github.io/desktop-buddy/).  
2. Draw (pencil, brush, eraser, fill, and friends).  
3. Enter a **Name**, tap **Send**.  
4. Scroll **Taco’s gallery** to see everything created (name, thumbnail, date).

No family code, no login, no file picker — drawing on the canvas is the point.

Upload is near-instant once the Worker is up to date. The gallery needs `GET /api/drawings` on that Worker (see deploy below).

**At the desk**

| On the screen | Meaning |
|---|---|
| Connecting Wi-Fi | Joining the network / waiting for a lease |
| Online | Connected; syncing drawings |
| No drawings yet | Library empty |
| `n/m` | Showing drawing *n* of *m* |
| Download failed | Will retry on the next poll or button press |
| Wi-Fi lost | Auto-reconnect |

- **Rotate** the encoder → previous / next drawing  
- **Press** the encoder → **refresh from the cloud immediately**  
- Auto-poll every **30 seconds** (demo setting in `config.h`)  

SSID for this project: **wifi-iot** (password only in local `secrets.h` — never commit it). Register the XIAO’s MAC with IT first (`wifi_mac_test` sketch prints it).

---

## Appendix: Build / software

**Repo layout**

```
firmware/wifi_mac_test/    # MAC + Wi-Fi smoke test
firmware/desktop_buddy/    # Full buddy firmware
web/                       # Taco’s Paint + gallery (GitHub Pages)
backend/cloudflare-worker  # Upload / gallery / device API
```

**Sites & API**

- Paint + gallery: [https://tessavana.github.io/desktop-buddy/](https://tessavana.github.io/desktop-buddy/)  
- API: [https://desktop-buddy-api.taco-buddy.workers.dev](https://desktop-buddy-api.taco-buddy.workers.dev)  

**1) Deploy Worker (required for gallery + PNG previews)**

Live health works today, but gallery returns 404 until you deploy latest `main`:

```bash
cd backend/cloudflare-worker
git pull
npx wrangler deploy
```

Reuse the same `DEVICE_TOKEN` you already set (`npx wrangler secret put DEVICE_TOKEN` only if you never set one). Optional CORS: `ALLOWED_ORIGIN=https://tessavana.github.io`.

Check:

```bash
curl https://desktop-buddy-api.taco-buddy.workers.dev/api/health
curl https://desktop-buddy-api.taco-buddy.workers.dev/api/drawings
```

**2) Flash the buddy**

1. Board: **esp32 by Espressif** → **Seeed XIAO ESP32-C6**  
2. Libraries: Adafruit GFX, Adafruit ST7735/ST7789, ArduinoJson  
3. Copy `firmware/desktop_buddy/secrets.h.example` → `secrets.h`  
4. Set password for `wifi-iot`; keep `DEVICE_ID` = `office-buddy-1`, `API_BASE_URL` = the taco-buddy Worker, and **`DEVICE_TOKEN` identical to the Wrangler secret**  
5. Flash `firmware/desktop_buddy/desktop_buddy.ino`  
6. On the desk: wait until Online, then **press the encoder** to pull drawings now  

Do not commit `secrets.h` or Wi-Fi passwords.
