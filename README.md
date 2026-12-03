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
4. Scroll **Taco’s gallery** to see everything that has been created (name, thumbnail, date).

No family code, no login, no file picker — drawing on the canvas is the point.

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
- **Press** the encoder → refresh from the cloud now  
- The buddy polls about every 5 minutes and keeps recent drawings locally  

Company IoT Wi-Fi: register the XIAO’s MAC with IT first (`wifi_mac_test` sketch prints it). Do not put Wi-Fi passwords in Git.

---

## Appendix: Build / software

Short notes only — the product story is above.

**Repo layout**

```
firmware/wifi_mac_test/    # MAC + Wi-Fi smoke test
firmware/desktop_buddy/    # Full buddy firmware
web/                       # Taco’s Paint + gallery (GitHub Pages)
backend/cloudflare-worker  # Upload / gallery / device API
```

**Flash the buddy (Arduino IDE)**

1. Board: **esp32 by Espressif** → **Seeed XIAO ESP32-C6**  
2. Libraries: Adafruit GFX, Adafruit ST7735/ST7789, ArduinoJson  
3. Copy `secrets.h.example` → `secrets.h` (Wi-Fi, `DEVICE_ID`, `DEVICE_TOKEN`, `API_BASE_URL`) — never commit `secrets.h`  
4. Flash `firmware/desktop_buddy/desktop_buddy.ino`  
5. For MAC registration only: flash `firmware/wifi_mac_test/` first  

**Sites & API**

- Paint + gallery: [https://tessavana.github.io/desktop-buddy/](https://tessavana.github.io/desktop-buddy/)  
- API: [https://desktop-buddy-api.taco-buddy.workers.dev](https://desktop-buddy-api.taco-buddy.workers.dev)  
- `web/config.js` already points at that Worker  

**Worker one-liner (after API code changes)**

```bash
cd backend/cloudflare-worker && git pull && npx wrangler deploy
```

First-time setup (bucket + `DEVICE_TOKEN` secret) is documented under `backend/cloudflare-worker/`. Uploads are open; the device still uses a bearer token to download. Optional CORS: `npx wrangler secret put ALLOWED_ORIGIN` with `https://tessavana.github.io`.
