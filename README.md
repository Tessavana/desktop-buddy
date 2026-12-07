# Desktop Buddy (Taco)

Kids draw at home. Taco’s desk buddy shows it at the office.

**Taco’s Paint** is a Classic Mac–styled shell around [JS Paint](https://github.com/1j01/jspaint) (MIT). Someone draws on a **160×128** (ST7735) aspect canvas, types a name, hits **Send**. The desk buddy — a Seeed XIAO ESP32-C6 with a landscape **160×128** ST7735 — shows the picture in Classic Mac window chrome with date, time, and drawer name. Twist the rotary encoder one click per drawing; press it to power the display on/off (cloud sync every 30s).

Live drawing site: [https://tessavana.github.io/desktop-buddy/](https://tessavana.github.io/desktop-buddy/)

## Hardware

- Seeed Studio XIAO ESP32-C6  
- 1.8" 128×160 SPI TFT (ST7735B; J1 = 3.3 V) — workable area ~**35×28 mm** = **160×128**  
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
| TFT VCC | 3V3 |
| TFT BL (blanking) | **D6** (GPIO16; HIGH=on, LOW=blank) |
| TFT GND | GND |
| Encoder A | D0 |
| Encoder B | D1 |
| Encoder common | GND |
| Encoder switch | D5 ↔ GND (press = display on/off, not sync) |

Pin names match the Seeed XIAO ESP32-C6 Arduino map (`D6` = GPIO16).

## How it feels day-to-day

**At home**

1. Open [Taco’s Paint](https://tessavana.github.io/desktop-buddy/) (Classic Mac menu bar + dithered desk).  
2. Draw on the **160×128** aspect canvas (Send encodes exact buddy pixels; thin ink is preserved).  
3. Enter a **Name**, tap **Send to Taco**.  
4. Scroll **Taco’s gallery** to see everything created.

No family code, no login — drawing is the point. Tools come from JS Paint; see `web/ATTRIBUTION.txt`.

**At the desk**

| On the screen | Meaning |
|---|---|
| DOS / CMD connect | Black terminal with SSID, MAC, Status (home & office) |
| Online | Connected; syncing |
| **Psst, Taco…** | Mac alert — a new drawing just arrived |
| Mac window + bottom bar | Drawing with date, time, drawer name |
| No drawings yet | Empty — send from Paint; auto-sync every 30s |
| Download failed | Check `DEVICE_TOKEN` matches Wrangler secret |
| No Wi-Fi yet | Tried home & office; allowlist MAC on **wifi-iot** if needed |
| Black screen | Powered off — **press knob to wake** |

- **Rotate** the encoder → **one detent = one drawing** (debounced quadrature)  
- **Press** the encoder → **power on/off** (**D6** backlight + ST7735 sleep; never sync)  
- Auto-poll every **30 seconds**; local gallery drops drawings wiped from R2  
- Panel: `INITR_BLACKTAB`, `TFT_ROTATION 3`, landscape **160×128**  

Networks (passwords only in local `secrets.h` — never commit them):

- Office: `WIFI_SSID` / `WIFI_PASSWORD` (SSID **wifi-iot**)
- Home: `WIFI_SSID_HOME` / `WIFI_PASSWORD_HOME`

---

## Appendix: Build / software

**Repo layout**

```
firmware/wifi_mac_test/    # MAC + Wi-Fi smoke test
firmware/desktop_buddy/    # Full buddy firmware
web/                       # Classic Mac Paint shell + JS Paint + gallery (GitHub Pages)
backend/cloudflare-worker  # Upload / gallery / wipe / device API
```

**Sites & API**

- Paint + gallery: [https://tessavana.github.io/desktop-buddy/](https://tessavana.github.io/desktop-buddy/)  
- API: [https://desktop-buddy-api.taco-buddy.workers.dev](https://desktop-buddy-api.taco-buddy.workers.dev)  

**1) Deploy Worker**

```bash
cd backend/cloudflare-worker && git pull && npx wrangler deploy
```

Reuse the same `DEVICE_TOKEN` already in Wrangler. Optional CORS: `ALLOWED_ORIGIN=https://tessavana.github.io`.

```bash
curl -s https://desktop-buddy-api.taco-buddy.workers.dev/api/health
curl -s https://desktop-buddy-api.taco-buddy.workers.dev/api/drawings
```

**Wipe old drawings (new Mac format start)**

After deploy, clear legacy R2 objects so the gallery starts fresh:

```bash
cd backend/cloudflare-worker
export DEVICE_TOKEN='…'   # same as Wrangler secret — do not commit
./scripts/wipe-drawings.sh
```

Or:

```bash
curl -s -X DELETE \
  -H "Authorization: Bearer $DEVICE_TOKEN" \
  -H "X-Device-Id: office-buddy-1" \
  https://desktop-buddy-api.taco-buddy.workers.dev/api/drawings
```

**2) Flash the buddy**

1. Board: **esp32 by Espressif** → **Seeed XIAO ESP32-C6**  
2. Libraries: Adafruit GFX, Adafruit ST7735/ST7789, ArduinoJson  
3. Copy `firmware/desktop_buddy/secrets.h.example` → `secrets.h`  
4. Fill office + home Wi-Fi macros; keep `DEVICE_ID` = `office-buddy-1`, `API_BASE_URL` = the taco-buddy Worker, and **`DEVICE_TOKEN` identical to Wrangler**  
5. Flash `firmware/desktop_buddy/desktop_buddy.ino` (+ `config.h`)  
6. Rewire panel **BL** onto **D6** if still hard-wired to 3V3  
7. Wait for DOS connect → Online; new drawings show **Psst, Taco…** then the Mac window  

Do not commit `secrets.h` or Wi-Fi passwords.
