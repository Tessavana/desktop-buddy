# Drawn to Taco

Kids draw at home. Taco’s desk buddy shows it at the office.

**Drawn to Taco** is a Classic Mac–styled shell around [JS Paint](https://github.com/1j01/jspaint) (MIT). Thick brushes on an exact **160×128** buddy canvas (shown ~3× on screen — not full-browser width), Name + Send. The desk buddy — Seeed XIAO ESP32-C6 + landscape **160×128** ST7735 — shows art with the drawer’s name + time. One encoder detent = one drawing with a slow paper roll-in; a new piece flashes **Psst, Taco…** in Accenture purple + white.

Live site: [https://tessavana.github.io/drawn-to-taco/](https://tessavana.github.io/drawn-to-taco/)  
Repo: [Tessavana/drawn-to-taco](https://github.com/Tessavana/drawn-to-taco)

## Hardware

- Seeed Studio XIAO ESP32-C6  
- 1.8" 128×160 SPI TFT (ST7735B; J1 = 3.3 V) — bezel opening ~**33.4 × 25.90 mm**  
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

## Day-to-day

**At home**

1. Open Drawn to Taco (Win95 shell).  
2. Pick a mode (Psst / appreciation / Christmas tree / free draw), then paint on the **160×128** canvas (shown ~3×).  
3. Clip art, portraits, and stickers paste as **selections** — move them, or Delete/Backspace / Clear stickers to remove (they flatten on Send). Matching a colleague **From:** name stamps their portrait.  
4. Enter **From:**, tap **Send to Taco**. Desk preview shows what lands on the buddy.  
5. Browse the gallery (Worker keeps up to **1000** drawings).

**At the desk**

| Screen | Meaning |
|---|---|
| DOS connect | Wi-Fi join (SSID / MAC / Status) |
| **Psst, Taco…** | Purple ↔ white flicker — something new arrived (no DOS chrome) |
| Drawing view | Full image + bottom meta = **name + date/time** (empty name → Tessa) |
| No drawings yet | Empty gallery |
| Black | Powered off — press knob |

- Encoder: slow toilet-paper roll between drawings; still responsive if you spin  
- Press: D6 backlight blank + sleep (never sync)  
- Poll every 30s  

Networks (local `secrets.h` only): office `WIFI_SSID` / `WIFI_PASSWORD` (**wifi-iot**), home `WIFI_SSID_HOME` / `WIFI_PASSWORD_HOME`.

---

## Build / deploy

```
firmware/desktop_buddy/     Buddy firmware
web/                        Drawn to Taco (GitHub Pages)
backend/cloudflare-worker   Upload / gallery / wipe / seed
```

### Pages

Repo is **`Tessavana/drawn-to-taco`**. Site: https://tessavana.github.io/drawn-to-taco/  
(Assets are relative — no `base` href required.) CORS already allows `https://tessavana.github.io`. After merging to `main`, wait for the Pages Action, then hard-refresh.

### Worker

```bash
cd backend/cloudflare-worker
npx wrangler deploy
```

### Wipe old drawings + seed default taco

Needs the same `DEVICE_TOKEN` as Wrangler / `secrets.h` (never commit it):

```bash
export DEVICE_TOKEN='…'
./backend/cloudflare-worker/scripts/reset-gallery.sh
```

Or step by step:

```bash
export DEVICE_TOKEN='…'
./backend/cloudflare-worker/scripts/wipe-drawings.sh
node backend/cloudflare-worker/scripts/seed-default-taco.mjs
```

Seed upload is open (no token); wipe requires `DEVICE_TOKEN`.

### Flash buddy

1. Board: **esp32 by Espressif** → **Seeed XIAO ESP32-C6**  
2. Libraries: Adafruit GFX, Adafruit ST7735/ST7789, ArduinoJson  
3. Copy `firmware/desktop_buddy/secrets.h.example` → `secrets.h` (local only)  
4. Fill office + home Wi-Fi; match `DEVICE_TOKEN` to Wrangler  
5. Flash `firmware/desktop_buddy/desktop_buddy.ino` (+ `config.h`)  
6. BL on **D6** if not already  

Do not commit `secrets.h` or Wi-Fi passwords.
