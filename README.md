# Desktop Buddy (Taco)

Kids draw at home. Taco’s desk buddy shows it at the office.

**Taco’s Paint** embeds [JS Paint](https://github.com/1j01/jspaint) (MIT) — a full classic MS Paint remake — on the phone or laptop. Someone draws with real brushes/shapes/effects, types a name, hits **Send**. A small Wi-Fi screen on the desk — a Seeed XIAO ESP32-C6 with a landscape **160×128** ST7735 — shows the picture with the drawer’s name underneath. Twist the rotary encoder to carousel drawings; press it to power the display on/off (cloud sync is automatic every 30s).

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

1. Open [Taco’s Paint](https://tessavana.github.io/desktop-buddy/).  
2. Draw with the full Paint toolbox (Send scales to **160×128** for the buddy).  
3. Enter a **Name**, tap **Send**.  
4. Scroll **Taco’s gallery** to see everything created (name, thumbnail, date).

No family code, no login — drawing is the point. Tools come from JS Paint; see `web/ATTRIBUTION.txt`.

Upload is near-instant once the Worker is up to date. The gallery needs `GET /api/drawings` on that Worker (see deploy below).

**At the desk**

Landscape TFT (**160×128**). Drawings letterbox to fit; the drawer **name** shows under the picture.

| On the screen | Meaning |
|---|---|
| Connecting Wi-Fi | Joining the network (shows MAC) |
| Online | Connected; syncing |
| No drawings yet | Empty — send from Paint; auto-sync every 30s |
| `n/m Name` | Carousel slide *n* of *m* with drawer name |
| Download failed | Check `DEVICE_TOKEN` matches Wrangler secret |
| No Wi-Fi yet | Tried home & office; auto-retry. Allowlist the shown MAC on **wifi-iot** if needed |
| Black screen | Powered off — **press knob to wake** |

- **Rotate** the encoder → quick landscape paper wipe per click (catches up if you spin fast)  
- **Press** the encoder → **power on/off** (drives **D6** backlight blanking + ST7735 sleep; press again to wake; never sync)  
- Auto-poll every **30 seconds** for new drawings; Wi-Fi reconnects automatically  
- Panel: `INITR_BLACKTAB`, `TFT_ROTATION 3`, landscape **160×128**  

Networks (passwords only in local `secrets.h` — never commit them):

- Office: `WIFI_SSID` / `WIFI_PASSWORD` (SSID **wifi-iot**)
- Home: `WIFI_SSID_HOME` / `WIFI_PASSWORD_HOME`

Firmware tries both and remembers which one worked last so moving between desk and home stays snappy.

---

## Appendix: Build / software

**Repo layout**

```
firmware/wifi_mac_test/    # MAC + Wi-Fi smoke test
firmware/desktop_buddy/    # Full buddy firmware
web/                       # Taco’s Paint shell + vendored JS Paint + gallery (GitHub Pages)
backend/cloudflare-worker  # Upload / gallery / device API
```

**Sites & API**

- Paint + gallery: [https://tessavana.github.io/desktop-buddy/](https://tessavana.github.io/desktop-buddy/)  
- API: [https://desktop-buddy-api.taco-buddy.workers.dev](https://desktop-buddy-api.taco-buddy.workers.dev)  

**1) Deploy Worker first (gallery + device list need it)**

Must deploy before gallery previews / device downloads work correctly:

```bash
cd backend/cloudflare-worker && git pull && npx wrangler deploy
```

Then hard-refresh the Paint page. On the buddy, wait for the 30s poll (knob press is power, not sync).

Reuse the same `DEVICE_TOKEN` already in Wrangler (`npx wrangler secret put DEVICE_TOKEN` only if unset). Optional CORS: `ALLOWED_ORIGIN=https://tessavana.github.io`.

```bash
curl -s https://desktop-buddy-api.taco-buddy.workers.dev/api/health
curl -s https://desktop-buddy-api.taco-buddy.workers.dev/api/drawings   # must not be 404
```

**2) Flash the buddy**

1. Board: **esp32 by Espressif** → **Seeed XIAO ESP32-C6**  
2. Libraries: Adafruit GFX, Adafruit ST7735/ST7789, ArduinoJson  
3. Copy `firmware/desktop_buddy/secrets.h.example` → `secrets.h`  
4. Fill office (`WIFI_SSID` / `WIFI_PASSWORD`) and home (`WIFI_SSID_HOME` / `WIFI_PASSWORD_HOME`) passwords locally; keep `DEVICE_ID` = `office-buddy-1`, `API_BASE_URL` = the taco-buddy Worker, and **`DEVICE_TOKEN` identical to the Wrangler secret**  
5. Flash `firmware/desktop_buddy/desktop_buddy.ino` (+ `config.h`)  
6. On the desk or at home: wait until Online (screen shows the SSID it is trying). New drawings arrive on the **30s poll**. Knob press blanks/wakes the screen. If the image looks mirrored, set `TFT_ROTATION` to `3` in `config.h`.  

Do not commit `secrets.h` or Wi-Fi passwords.
