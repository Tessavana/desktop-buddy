#pragma once

// --- Display (easy to tweak for ST7735 variants) ---
#define TFT_CS   D3
#define TFT_DC   D4
#define TFT_RST  D2
// Hardware SPI: MOSI=D10, SCK=D8 on XIAO ESP32-C6

// initR options: INITR_BLACKTAB, INITR_GREENTAB, INITR_REDTAB, INITR_18GREENTAB
#define TFT_INIT_TAB INITR_BLACKTAB
#define TFT_ROTATION 0
#define TFT_WIDTH    128
#define TFT_HEIGHT   160

// --- Encoder ---
#define ENC_A   D0
#define ENC_B   D1
#define ENC_BTN D5

// --- Storage / polling ---
// Each drawing is RGB565: 128 * 160 * 2 = 40960 bytes (+ small header).
#define MAX_DRAWINGS       20
#define DRAWING_DIR        "/drawings"
#define MANIFEST_PATH      "/manifest.json"
#define POLL_INTERVAL_MS   (30UL * 1000UL)  // 30s for demo; press encoder for immediate refresh
#define WIFI_RETRY_MS      10000UL
#define HTTP_TIMEOUT_MS    15000
#define HTTP_STALL_MS      3000
#define HTTP_MAX_BODY      (48UL * 1024UL)  // rgb565 drawings are ~40KB

// RGB565 raw file: 8-byte header "DBUDY1\0" + w + h (uint16 LE) + pixels
#define DRAWING_MAGIC      "DBUDY1"
