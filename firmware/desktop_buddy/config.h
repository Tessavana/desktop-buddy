#pragma once

// --- Display (easy to tweak for ST7735 variants) ---
// XIAO ESP32-C6 Arduino pins (see variants/XIAO_ESP32C6/pins_arduino.h):
//   D0=GPIO0  D1=GPIO1  D2=GPIO2  D3=GPIO21  D4=GPIO22  D5=GPIO23
//   D6=GPIO16 D8=GPIO19 D10=GPIO18
#define TFT_CS   D3
#define TFT_DC   D4
#define TFT_RST  D2
// Backlight / blanking control (rewired off hard 3V3 onto D6).
// HIGH = lit, LOW = blank. Knob press toggles this.
#define TFT_BL   D6
#define TFT_BL_ON  HIGH
#define TFT_BL_OFF LOW
// Hardware SPI: MOSI=D10, SCK=D8 on XIAO ESP32-C6

// initR options: INITR_BLACKTAB, INITR_GREENTAB, INITR_REDTAB, INITR_18GREENTAB
// BLACKTAB matches the working wifi_mac_test sketch (avoids greentab color cast).
#define TFT_INIT_TAB INITR_BLACKTAB
// Landscape: 160 wide × 128 tall. Rotation 1 keeps drawings + chrome right-side up
// on this panel mount (rotation 3 was upside-down).
#define TFT_ROTATION 1
#define TFT_WIDTH    160
#define TFT_HEIGHT   128
// Drawing view: no top title bar; slim bottom meta (name + date/time).
#define MAC_TITLE_H  0
#define MAC_BOTTOM_H 10
// Leave pixels below the caption clear of the physical bezel/casing crop.
#define MAC_BOTTOM_INSET 4
#define MAC_BORDER   1
// Image area height = panelH - bottom chrome - bezel inset (see showDrawingAt).
#define CAPTION_H    (MAC_TITLE_H + MAC_BOTTOM_H + MAC_BOTTOM_INSET)

// --- Encoder ---
#define ENC_A   D0
#define ENC_B   D1
#define ENC_BTN D5  // push = display power/blank (not sync)
// EC11 typically emits 4 quadrature steps per mechanical detent.
#define ENC_STEPS_PER_DETENT 4
#define ENC_DETENT_DEBOUNCE_MS 40

// --- Storage / polling ---
// RGB565 fit inside 160×128 ≈ 40KB (+ small header).
// Local rolling cache (flash-limited). Gallery/API keep up to 1000 on Worker.
#define MAX_DRAWINGS       48
#define DRAWING_DIR        "/drawings"
#define MANIFEST_PATH      "/manifest.json"
#define POLL_INTERVAL_MS   (30UL * 1000UL)  // 30s; button is power, not sync
#define WIFI_RETRY_MS      10000UL
// Per-SSID join wait; dual home/office keeps total blocking reasonable.
#define WIFI_CONNECT_TIMEOUT_MS 8000UL
#define HTTP_TIMEOUT_MS    15000
#define HTTP_STALL_MS      3000
#define HTTP_MAX_BODY      (48UL * 1024UL)

// RGB565 raw file: "DBUDY1\0" + w + h (uint16 LE) + pixels
#define DRAWING_MAGIC      "DBUDY1"
