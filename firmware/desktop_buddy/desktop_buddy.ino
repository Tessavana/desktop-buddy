/*
 * Desktop Buddy — XIAO ESP32-C6 + ST7735 + EC11 encoder
 * Board: Seeed XIAO ESP32-C6
 * Libraries:
 *   - Adafruit GFX
 *   - Adafruit ST7735 and ST7789 Library
 *   - ArduinoJson (v7)
 *
 * Copy secrets.h.example -> secrets.h before building.
 *
 * Landscape TFT (160×128). Knob turns = carousel (1 detent = 1 drawing).
 * Knob press = display on/off via TFT_BL (D6) blanking pin — not sync.
 * Cloud sync is timer-only (POLL_INTERVAL_MS).
 *
 * UI: DOS-style connecting screen; Classic Mac chrome around drawings;
 * Mac alert "Psst, Taco…" when a new drawing arrives.
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <FS.h>
#include <LittleFS.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
#include <Fonts/TomThumb.h>
#include <ArduinoJson.h>
#include <esp_wifi.h>

#include "config.h"
#include "secrets.h"

// Classic typedefs — Arduino-ESP32 2.x is happier with these than inline C++ structs.
typedef struct {
  bool ok;
  int code;
  size_t bytes;
} HttpFileResult;

typedef struct {
  int code;
  String body;
} HttpTextResult;

Adafruit_ST7735 tft = Adafruit_ST7735(TFT_CS, TFT_DC, TFT_RST);

enum class UiState : uint8_t {
  Boot,
  Connecting,
  Online,
  NoDrawings,
  Showing,
  DownloadFailed,
  WifiLost,
  AlertNew,
  PowerOff
};

UiState uiState = UiState::Boot;
String statusDetail;

String drawingIds[MAX_DRAWINGS];
String drawingNames[MAX_DRAWINGS];
String drawingUploaded[MAX_DRAWINGS];  // ISO-ish timestamps from API
int drawingCount = 0;
int currentIndex = 0;

// Encoder: accumulate quadrature, emit ±1 per mechanical detent.
volatile int encQuadAcc = 0;
volatile int encDelta = 0;  // detents pending (signed)
volatile uint8_t encPrev = 0;
volatile uint32_t encLastDetentMs = 0;
volatile bool btnPressed = false;
uint32_t lastPollMs = 0;
uint32_t lastWifiAttemptMs = 0;
bool wifiWasConnected = false;
bool displayOff = false;
uint32_t alertUntilMs = 0;
int alertTargetIndex = -1;

typedef struct {
  const char* ssid;
  const char* password;
} WifiNetwork;

// Office first in the table; last successful index is preferred on the next attempt.
static const WifiNetwork WIFI_NETWORKS[] = {
  { WIFI_SSID, WIFI_PASSWORD },
#if defined(WIFI_SSID_HOME) && defined(WIFI_PASSWORD_HOME)
  { WIFI_SSID_HOME, WIFI_PASSWORD_HOME },
#endif
};
static const int WIFI_NETWORK_COUNT =
    (int)(sizeof(WIFI_NETWORKS) / sizeof(WIFI_NETWORKS[0]));
static int preferredWifiIndex = 0;

// --- DOS / CMD style helpers ---
void dosDotLeader(char* out, size_t outLen, const char* label, int col) {
  // "SSID . . . . . :" style, truncated to fit ST7735.
  if (!out || outLen < 4) return;
  size_t li = 0;
  while (label[li] && li + 1 < outLen) {
    out[li] = label[li];
    li++;
  }
  out[li] = '\0';
  int pos = (int)li;
  if (pos < col) {
    if (pos + 1 < (int)outLen) {
      out[pos++] = ' ';
    }
    while (pos < col - 2 && pos + 1 < (int)outLen) {
      out[pos++] = '.';
      if (pos + 1 < (int)outLen) out[pos++] = ' ';
    }
    if (pos + 1 < (int)outLen) out[pos++] = ':';
    if (pos + 1 < (int)outLen) out[pos++] = ' ';
    out[pos] = '\0';
  }
}

void paintDosScreen(const char* statusLine, const char* ssidLine, const char* macLine) {
  tft.fillScreen(ST77XX_BLACK);
  tft.setTextWrap(false);
  tft.setTextSize(1);
  tft.setTextColor(ST77XX_WHITE);

  int y = 2;
  tft.setCursor(2, y);
  tft.print("C:\\BUDDY>connect");
  y += 10;
  tft.setCursor(2, y);
  tft.print("Wi-Fi Configuration");
  y += 12;

  char line[28];
  dosDotLeader(line, sizeof(line), "SSID", 12);
  tft.setCursor(2, y);
  tft.print(line);
  tft.print(ssidLine && ssidLine[0] ? ssidLine : "-");
  y += 10;

  dosDotLeader(line, sizeof(line), "MAC", 12);
  tft.setCursor(2, y);
  tft.print(line);
  // Truncate MAC to fit (XX:XX:XX:XX:XX:XX = 17)
  if (macLine && macLine[0]) {
    char macShort[18];
    strncpy(macShort, macLine, 17);
    macShort[17] = '\0';
    tft.print(macShort);
  } else {
    tft.print("-");
  }
  y += 10;

  dosDotLeader(line, sizeof(line), "Status", 12);
  tft.setCursor(2, y);
  tft.print(line);
  tft.print(statusLine && statusLine[0] ? statusLine : "...");
  y += 12;

  tft.setCursor(2, y);
  tft.print("Trying home & office");
  y += 10;
  tft.setCursor(2, y);
  tft.print("Press knob = power");
}

void paintStatus(const char* title, const char* line2 = "", const char* line3 = "") {
  // Fallback non-DOS status (boot / errors) — still high-contrast mono.
  tft.fillScreen(ST77XX_BLACK);
  tft.setTextWrap(true);
  tft.setTextColor(ST77XX_WHITE);
  tft.setTextSize(1);
  tft.setCursor(4, 8);
  tft.println(title);
  tft.setCursor(4, 28);
  tft.println(line2);
  tft.setCursor(4, 48);
  tft.println(line3);
}

void paintDosNoWifi(const char* mac) {
  paintDosScreen("No Wi-Fi", "home/office", mac);
  tft.setCursor(2, 90);
  tft.print("Allowlist MAC on");
  tft.setCursor(2, 100);
  tft.print("wifi-iot if needed");
}

void paintDosOnline(const char* detail) {
  const char* ssid = "-";
  if (WIFI_NETWORK_COUNT > 0 && preferredWifiIndex >= 0 &&
      preferredWifiIndex < WIFI_NETWORK_COUNT) {
    ssid = WIFI_NETWORKS[preferredWifiIndex].ssid;
  }
  String ip = WiFi.localIP().toString();
  paintDosScreen(detail && detail[0] ? detail : "Online", ssid, WiFi.macAddress().c_str());
  tft.setCursor(2, 90);
  tft.print("IP . . . . : ");
  tft.print(ip);
}

// Accenture purple #A100FF → RGB565
static const uint16_t ACCENTURE_PURPLE = 0xA01F;

// Full-screen Psst flicker only — no DOS/connecting chrome on this path.
void paintPsstAlert(bool purplePhase) {
  const uint16_t bg = purplePhase ? ACCENTURE_PURPLE : ST77XX_WHITE;
  const uint16_t fg = purplePhase ? ST77XX_WHITE : ACCENTURE_PURPLE;
  tft.fillScreen(bg);
  tft.setTextWrap(false);
  tft.setTextSize(2);
  tft.setTextColor(fg);
  // Center-ish "Psst," / "Taco..."
  tft.setCursor(28, 44);
  tft.print("Psst,");
  tft.setCursor(22, 68);
  tft.print("Taco...");
}

void paintMacAlert() {
  paintPsstAlert(true);
}

void formatDateTimeParts(const String& iso, char* dateOut, size_t dateLen, char* timeOut, size_t timeLen) {
  // Expect mostly "2026-12-04T19:42:12.866Z" — show MM/DD and HH:MM.
  dateOut[0] = '\0';
  timeOut[0] = '\0';
  if (iso.length() >= 10) {
    snprintf(dateOut, dateLen, "%c%c/%c%c",
             iso.charAt(5), iso.charAt(6), iso.charAt(8), iso.charAt(9));
  } else {
    snprintf(dateOut, dateLen, "--/--");
  }
  if (iso.length() >= 16) {
    snprintf(timeOut, timeLen, "%c%c:%c%c",
             iso.charAt(11), iso.charAt(12), iso.charAt(14), iso.charAt(15));
  } else {
    snprintf(timeOut, timeLen, "--:--");
  }
}

void drawMacBottomBar(int index) {
  const int panelW = tft.width();
  const int panelH = tft.height();
  // Sit the caption a few pixels above the panel edge so the casing does not clip it.
  const int y0 = panelH - MAC_BOTTOM_H - MAC_BOTTOM_INSET;
  if (MAC_BOTTOM_INSET > 0) {
    // Paper strip under the raised bar (visible bezel gap).
    tft.fillRect(0, panelH - MAC_BOTTOM_INSET, panelW, MAC_BOTTOM_INSET, ST77XX_WHITE);
  }
  // Black bar + white letters (inverted chrome).
  tft.fillRect(0, y0, panelW, MAC_BOTTOM_H, ST77XX_BLACK);
  tft.drawFastHLine(0, y0, panelW, ST77XX_WHITE);

  // Meta: who made it + date/time. Empty name → Tessa. No product title on chrome.
  String name = drawingNames[index];
  if (name.isEmpty()) name = "Tessa";
  // TomThumb is ~4px wide; leave room for " MM/DD HH:MM" (~12 chars) on 160px.
  if (name.length() > 14) {
    name = name.substring(0, 13) + ".";
  }

  char dateBuf[8];
  char timeBuf[8];
  formatDateTimeParts(drawingUploaded[index], dateBuf, sizeof(dateBuf), timeBuf, sizeof(timeBuf));

  // Opaque white on black. TomThumb is a step below the built-in 6×8 font —
  // still readable at 160×128; default size 1 is already min.
  tft.setFont(&TomThumb);
  tft.setTextSize(1);
  tft.setTextColor(ST77XX_WHITE, ST77XX_BLACK);
  tft.setCursor(2, y0 + 7);  // TomThumb uses baseline, not top-left
  tft.printf("%s %s %s", name.c_str(), dateBuf, timeBuf);
  tft.setFont();  // restore default for DOS/status screens
}

void setState(UiState s, const String& detail = "") {
  uiState = s;
  statusDetail = detail;
  if (displayOff && s != UiState::PowerOff) {
    return;
  }
  switch (s) {
    case UiState::Boot:
      paintStatus("Drawn to Taco", "Booting...");
      break;
    case UiState::Connecting: {
      const char* ssid = detail.length() ? detail.c_str() : "-";
      paintDosScreen("Connecting", ssid, WiFi.macAddress().c_str());
      break;
    }
    case UiState::Online:
      paintDosOnline(detail.c_str());
      break;
    case UiState::NoDrawings:
      paintStatus("No drawings yet", "Send from Drawn to Taco", "Auto-sync every 30s");
      break;
    case UiState::DownloadFailed:
      paintStatus("Download failed", detail.c_str(), "Check DEVICE_TOKEN");
      break;
    case UiState::WifiLost:
      paintDosNoWifi(detail.c_str());
      break;
    case UiState::AlertNew:
      paintMacAlert();
      break;
    case UiState::PowerOff:
      break;
    case UiState::Showing:
      break;
  }
}

void setBacklight(bool on) {
  digitalWrite(TFT_BL, on ? TFT_BL_ON : TFT_BL_OFF);
}

void enterPowerOff() {
  displayOff = true;
  uiState = UiState::PowerOff;
  alertUntilMs = 0;
  noInterrupts();
  encDelta = 0;
  encQuadAcc = 0;
  interrupts();
  tft.fillScreen(ST77XX_BLACK);
  tft.enableDisplay(false);  // ST77XX_DISPOFF
  tft.enableSleep(true);     // ST77XX_SLPIN
  setBacklight(false);       // D6 blanking / backlight off
  Serial.println("Display power-off (D6 blank). Press knob to wake.");
}

void wakeFromPowerOff() {
  setBacklight(true);        // D6 blanking / backlight on
  tft.enableSleep(false);    // ST77XX_SLPOUT
  delay(120);
  tft.enableDisplay(true);   // ST77XX_DISPON
  displayOff = false;
  Serial.println("Display wake");
}

// --- Encoder: one mechanical detent → one drawing step ---
void IRAM_ATTR onEncoder() {
  const uint8_t a = digitalRead(ENC_A) ? 1 : 0;
  const uint8_t b = digitalRead(ENC_B) ? 1 : 0;
  const uint8_t curr = (a << 1) | b;
  const uint8_t sum = (encPrev << 2) | curr;
  int step = 0;
  if (sum == 0b0001 || sum == 0b0111 || sum == 0b1110 || sum == 0b1000) {
    step = 1;
  } else if (sum == 0b0010 || sum == 0b0100 || sum == 0b1101 || sum == 0b1011) {
    step = -1;
  }
  encPrev = curr;
  if (step == 0) return;

  encQuadAcc += step;
  if (encQuadAcc >= ENC_STEPS_PER_DETENT || encQuadAcc <= -ENC_STEPS_PER_DETENT) {
    const uint32_t now = millis();
    // Debounce rapid chatter around the detent notch.
    if ((now - encLastDetentMs) >= ENC_DETENT_DEBOUNCE_MS) {
      encDelta += (encQuadAcc > 0) ? 1 : -1;
      encLastDetentMs = now;
    }
    encQuadAcc = 0;
  }
}

// Power button is polled in loop() — more reliable than ISR-only on EC11.
void pollPowerButton() {
  static bool wasDown = false;
  static uint32_t lastEdgeMs = 0;
  const bool down = digitalRead(ENC_BTN) == LOW;
  const uint32_t now = millis();
  if (down && !wasDown && (now - lastEdgeMs) > 180) {
    btnPressed = true;
    lastEdgeMs = now;
  }
  wasDown = down;
}

void setupEncoder() {
  pinMode(ENC_A, INPUT_PULLUP);
  pinMode(ENC_B, INPUT_PULLUP);
  pinMode(ENC_BTN, INPUT_PULLUP);
  encPrev = ((digitalRead(ENC_A) ? 1 : 0) << 1) | (digitalRead(ENC_B) ? 1 : 0);
  attachInterrupt(digitalPinToInterrupt(ENC_A), onEncoder, CHANGE);
  attachInterrupt(digitalPinToInterrupt(ENC_B), onEncoder, CHANGE);
}

// --- Filesystem / drawings ---
String pathForId(const String& id) {
  return String(DRAWING_DIR) + "/" + id + ".rgb565";
}

bool loadManifest() {
  drawingCount = 0;
  if (!LittleFS.exists(MANIFEST_PATH)) {
    return true;
  }
  File f = LittleFS.open(MANIFEST_PATH, "r");
  if (!f) {
    return false;
  }
  JsonDocument doc;
  const DeserializationError err = deserializeJson(doc, f);
  f.close();
  if (err) {
    return false;
  }

  if (doc["items"].is<JsonArray>()) {
    JsonArray items = doc["items"].as<JsonArray>();
    for (JsonVariant v : items) {
      if (drawingCount >= MAX_DRAWINGS) break;
      const char* id = v["id"];
      if (!id) continue;
      drawingIds[drawingCount] = String(id);
      const char* name = v["name"];
      drawingNames[drawingCount] = name ? String(name) : String("");
      const char* uploaded = v["uploaded"];
      drawingUploaded[drawingCount] = uploaded ? String(uploaded) : String("");
      drawingCount++;
    }
  } else {
    // Legacy: { "ids": ["..."] }
    JsonArray arr = doc["ids"].as<JsonArray>();
    for (JsonVariant v : arr) {
      if (drawingCount >= MAX_DRAWINGS) break;
      drawingIds[drawingCount] = String(v.as<const char*>());
      drawingNames[drawingCount] = "";
      drawingUploaded[drawingCount] = "";
      drawingCount++;
    }
  }

  if (currentIndex >= drawingCount) {
    currentIndex = drawingCount > 0 ? drawingCount - 1 : 0;
  }
  return true;
}

bool saveManifest() {
  JsonDocument doc;
  JsonArray items = doc["items"].to<JsonArray>();
  for (int i = 0; i < drawingCount; i++) {
    JsonObject o = items.add<JsonObject>();
    o["id"] = drawingIds[i];
    o["name"] = drawingNames[i];
    o["uploaded"] = drawingUploaded[i];
  }
  File f = LittleFS.open(MANIFEST_PATH, "w");
  if (!f) {
    return false;
  }
  serializeJson(doc, f);
  f.close();
  return true;
}

// Render one drawing into viewW×viewH (letterbox if needed). Pixel-aligned when
// source is already 160×128 (or smaller and fits).
bool renderDrawingToBuffer(int index, uint16_t* frame, int viewW, int viewH) {
  const String path = pathForId(drawingIds[index]);
  File f = LittleFS.open(path, "r");
  if (!f) return false;

  char magic[8] = {0};
  if (f.readBytes(magic, 7) != 7 || strncmp(magic, DRAWING_MAGIC, 6) != 0) {
    f.close();
    return false;
  }
  uint16_t w = 0, h = 0;
  f.read((uint8_t*)&w, 2);
  f.read((uint8_t*)&h, 2);
  if (w == 0 || h == 0 || w > 160 || h > 160) {
    f.close();
    return false;
  }

  const size_t pixels = (size_t)viewW * (size_t)viewH;
  for (size_t i = 0; i < pixels; i++) frame[i] = 0xFFFF;  // white letterbox (Mac content)

  int dw = w;
  int dh = h;
  if (w > viewW || h > viewH) {
    const float sx = (float)viewW / (float)w;
    const float sy = (float)viewH / (float)h;
    const float scale = (sx < sy) ? sx : sy;
    dw = (int)(w * scale);
    dh = (int)(h * scale);
    if (dw < 1) dw = 1;
    if (dh < 1) dh = 1;
  }
  const int x0 = (viewW - dw) / 2;
  const int y0 = (viewH - dh) / 2;

  uint16_t row[160];
  for (uint16_t syi = 0; syi < h; syi++) {
    if (f.read((uint8_t*)row, w * 2) != (size_t)(w * 2)) break;
    int dy = y0 + (int)((syi * dh) / h);
    int dyNext = y0 + (int)(((syi + 1) * dh) / h);
    if (dyNext <= dy) dyNext = dy + 1;
    for (int yy = dy; yy < dyNext && yy < y0 + dh; yy++) {
      uint16_t* dst = frame + (size_t)yy * viewW + x0;
      if (dw == w) {
        memcpy(dst, row, w * 2);
      } else {
        for (int dx = 0; dx < dw; dx++) {
          dst[dx] = row[(dx * w) / dw];
        }
      }
    }
  }
  f.close();
  return true;
}

static int encoderPending() {
  noInterrupts();
  const int d = encDelta;
  interrupts();
  return d;
}

// Slow toilet-paper roll-in along the vertical axis (Classic desk-buddy paper feed).
// dir >= 0: unrolls downward from the top; dir < 0: rises upward from the bottom.
// Encoder stays responsive: another detent aborts mid-roll and snaps the frame.
void toiletPaperRoll(const uint16_t* frame, int viewW, int viewH, int dir, int destY) {
  if (encoderPending() != 0) {
    tft.drawRGBBitmap(0, destY, frame, viewW, viewH);
    return;
  }

  const int steps = 20;       // slow, visible paper feed
  const int stepDelayMs = 28;
  for (int s = 1; s <= steps; s++) {
    if (encoderPending() != 0) {
      tft.drawRGBBitmap(0, destY, frame, viewW, viewH);
      return;
    }
    const int show = (viewH * s) / steps;
    if (dir >= 0) {
      // Feed down from top: revealed band grows downward.
      if (show < viewH) {
        tft.fillRect(0, destY + show, viewW, viewH - show, ST77XX_WHITE);
      }
      tft.startWrite();
      for (int y = 0; y < show; y++) {
        tft.setAddrWindow(0, destY + y, viewW, 1);
        tft.writePixels((uint16_t*)(frame + (size_t)y * viewW), (uint32_t)viewW, true, false);
      }
      tft.endWrite();
    } else {
      // Feed up from bottom: revealed band grows upward.
      const int srcY = viewH - show;
      const int dstY = destY + srcY;
      if (srcY > 0) {
        tft.fillRect(0, destY, viewW, srcY, ST77XX_WHITE);
      }
      tft.startWrite();
      for (int y = 0; y < show; y++) {
        tft.setAddrWindow(0, dstY + y, viewW, 1);
        tft.writePixels((uint16_t*)(frame + (size_t)(srcY + y) * viewW), (uint32_t)viewW, true, false);
      }
      tft.endWrite();
    }
    delay(stepDelayMs);
  }
  tft.drawRGBBitmap(0, destY, frame, viewW, viewH);
}

bool showDrawingAt(int index, int slideDir = 0) {
  if (displayOff) return false;
  if (drawingCount <= 0 || index < 0 || index >= drawingCount) {
    setState(UiState::NoDrawings);
    return false;
  }

  const int panelW = tft.width();
  const int panelH = tft.height();
  const int viewW = panelW;
  const int viewH = panelH - MAC_TITLE_H - MAC_BOTTOM_H - MAC_BOTTOM_INSET;
  if (viewW < 1 || viewH < 1) {
    Serial.println("Mac chrome leaves no image area");
    return false;
  }

  uint16_t* frame = (uint16_t*)malloc((size_t)viewW * (size_t)viewH * sizeof(uint16_t));
  if (!frame) {
    setState(UiState::DownloadFailed, "Out of RAM");
    return false;
  }
  if (!renderDrawingToBuffer(index, frame, viewW, viewH)) {
    free(frame);
    setState(UiState::DownloadFailed, "Bad file");
    return false;
  }

  // Full-bleed image + slim bottom meta only (no top title / product name).
  tft.fillScreen(ST77XX_WHITE);
  const int imageY = 0;

  if (slideDir != 0) {
    toiletPaperRoll(frame, viewW, viewH, slideDir, imageY);
  } else {
    tft.drawRGBBitmap(0, imageY, frame, viewW, viewH);
  }
  free(frame);

  drawMacBottomBar(index);

  uiState = UiState::Showing;
  currentIndex = index;
  return true;
}

void beginNewDrawingAlert(int index) {
  if (displayOff) {
    // Still jump to the new drawing when woken.
    currentIndex = index;
    return;
  }
  alertTargetIndex = index;
  alertUntilMs = millis() + 2600;
  setState(UiState::AlertNew);
  paintPsstAlert(true);
}

void tickPsstAlertFlicker() {
  static uint32_t lastFlipMs = 0;
  static bool purplePhase = true;
  const uint32_t now = millis();
  if (now - lastFlipMs < 140) return;
  lastFlipMs = now;
  purplePhase = !purplePhase;
  paintPsstAlert(purplePhase);
}

void pruneOldestIfNeeded() {
  while (drawingCount > MAX_DRAWINGS) {
    const String oldPath = pathForId(drawingIds[0]);
    LittleFS.remove(oldPath);
    for (int i = 1; i < drawingCount; i++) {
      drawingIds[i - 1] = drawingIds[i];
      drawingNames[i - 1] = drawingNames[i];
      drawingUploaded[i - 1] = drawingUploaded[i];
    }
    drawingCount--;
    if (currentIndex > 0) {
      currentIndex--;
    }
  }
}

int indexOfDrawingId(const String& id) {
  for (int i = 0; i < drawingCount; i++) {
    if (drawingIds[i] == id) return i;
  }
  return -1;
}

void upsertDrawing(const String& id, const String& name, const String& uploaded) {
  const int idx = indexOfDrawingId(id);
  if (idx >= 0) {
    bool dirty = false;
    if (name.length() && drawingNames[idx] != name) {
      drawingNames[idx] = name;
      dirty = true;
    }
    if (uploaded.length() && drawingUploaded[idx] != uploaded) {
      drawingUploaded[idx] = uploaded;
      dirty = true;
    }
    if (dirty) saveManifest();
    return;
  }
  if (drawingCount < MAX_DRAWINGS) {
    drawingIds[drawingCount] = id;
    drawingNames[drawingCount] = name;
    drawingUploaded[drawingCount] = uploaded;
    drawingCount++;
  } else {
    LittleFS.remove(pathForId(drawingIds[0]));
    for (int i = 1; i < drawingCount; i++) {
      drawingIds[i - 1] = drawingIds[i];
      drawingNames[i - 1] = drawingNames[i];
      drawingUploaded[i - 1] = drawingUploaded[i];
    }
    drawingIds[drawingCount - 1] = id;
    drawingNames[drawingCount - 1] = name;
    drawingUploaded[drawingCount - 1] = uploaded;
  }
  saveManifest();
}

// Drop local drawings that are no longer on the server (e.g. after R2 wipe).
void reconcileLocalWithRemote(JsonArray items) {
  bool removed = false;
  for (int i = drawingCount - 1; i >= 0; i--) {
    bool found = false;
    for (JsonVariant v : items) {
      const char* id = v["id"];
      if (id && drawingIds[i] == id) {
        found = true;
        break;
      }
    }
    if (!found) {
      LittleFS.remove(pathForId(drawingIds[i]));
      for (int j = i + 1; j < drawingCount; j++) {
        drawingIds[j - 1] = drawingIds[j];
        drawingNames[j - 1] = drawingNames[j];
        drawingUploaded[j - 1] = drawingUploaded[j];
      }
      drawingCount--;
      removed = true;
    }
  }
  if (removed) {
    if (currentIndex >= drawingCount) {
      currentIndex = drawingCount > 0 ? drawingCount - 1 : 0;
    }
    saveManifest();
  }
}

// --- Networking ---
bool tryWifiNetwork(const WifiNetwork& net) {
  if (!displayOff) {
    setState(UiState::Connecting, net.ssid);
  }

  Serial.print("Wi-Fi try ");
  Serial.println(net.ssid);

  WiFi.disconnect(true, true);
  delay(50);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  WiFi.persistent(false);
  WiFi.begin(net.ssid, net.password);

  const uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED &&
         millis() - start < WIFI_CONNECT_TIMEOUT_MS) {
    delay(200);
  }
  return WiFi.status() == WL_CONNECTED;
}

bool ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) {
    wifiWasConnected = true;
    return true;
  }

  const String mac = WiFi.macAddress();
  if (!displayOff) {
    if (wifiWasConnected) {
      setState(UiState::WifiLost, mac);
    } else if (WIFI_NETWORK_COUNT > 0) {
      setState(UiState::Connecting, WIFI_NETWORKS[preferredWifiIndex].ssid);
    } else {
      setState(UiState::Connecting, "…");
    }
  }

  if (millis() - lastWifiAttemptMs < WIFI_RETRY_MS) {
    return false;
  }
  lastWifiAttemptMs = millis();

  if (WIFI_NETWORK_COUNT <= 0) {
    Serial.println("Wi-Fi: no networks configured in secrets.h");
    if (!displayOff) setState(UiState::WifiLost, mac);
    return false;
  }

  for (int offset = 0; offset < WIFI_NETWORK_COUNT; offset++) {
    const int idx = (preferredWifiIndex + offset) % WIFI_NETWORK_COUNT;
    if (tryWifiNetwork(WIFI_NETWORKS[idx])) {
      preferredWifiIndex = idx;
      wifiWasConnected = true;
      WiFi.setAutoReconnect(true);
      Serial.print("Wi-Fi OK ");
      Serial.print(WIFI_NETWORKS[idx].ssid);
      Serial.print(" ");
      Serial.println(WiFi.localIP());
      return true;
    }
  }

  Serial.println("Wi-Fi: home and office unavailable");
  if (!displayOff) setState(UiState::WifiLost, mac);
  return false;
}

HttpFileResult httpGetToFile(const String& url, const String& path) {
  HttpFileResult out;
  out.ok = false;
  out.code = -1;
  out.bytes = 0;
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setReuse(false);
  if (!http.begin(client, url)) {
    return out;
  }
  http.addHeader("Authorization", String("Bearer ") + DEVICE_TOKEN);
  http.addHeader("X-Device-Id", DEVICE_ID);

  out.code = http.GET();
  if (out.code != HTTP_CODE_OK) {
    Serial.printf("GET %s -> %d\n", url.c_str(), out.code);
    http.end();
    return out;
  }

  File f = LittleFS.open(path, "w");
  if (!f) {
    http.end();
    return out;
  }

  WiFiClient* stream = http.getStreamPtr();
  const int contentLength = http.getSize();
  uint8_t buf[512];
  const uint32_t started = millis();
  uint32_t lastDataMs = started;
  size_t total = 0;
  bool timedOut = false;

  while (true) {
    if (millis() - started > HTTP_TIMEOUT_MS) {
      timedOut = true;
      break;
    }

    const size_t n = stream->available();
    if (n) {
      const size_t want = n > sizeof(buf) ? sizeof(buf) : n;
      const size_t got = stream->readBytes(buf, want);
      if (got == 0) {
        delay(1);
        continue;
      }
      f.write(buf, got);
      total += got;
      lastDataMs = millis();
      if (total > HTTP_MAX_BODY) {
        timedOut = true;
        break;
      }
      if (contentLength > 0 && (int)total >= contentLength) {
        break;
      }
      continue;
    }

    if (!http.connected()) {
      break;
    }
    if (millis() - lastDataMs > HTTP_STALL_MS) {
      timedOut = true;
      break;
    }
    delay(1);
  }

  f.close();
  http.end();

  if (timedOut || total < 12) {
    LittleFS.remove(path);
    if (timedOut && out.code == HTTP_CODE_OK) {
      out.code = -2;
    }
    out.ok = false;
    out.bytes = total;
    return out;
  }

  File check = LittleFS.open(path, "r");
  if (!check) {
    out.ok = false;
    return out;
  }
  char magic[8] = {0};
  const bool magicOk = check.readBytes(magic, 7) == 7 && strncmp(magic, DRAWING_MAGIC, 6) == 0;
  check.close();
  if (!magicOk) {
    LittleFS.remove(path);
    out.code = -3;
    out.ok = false;
    out.bytes = total;
    return out;
  }

  out.ok = true;
  out.bytes = total;
  return out;
}

HttpTextResult httpGetString(const String& url) {
  HttpTextResult out;
  out.code = -1;
  out.body = "";
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  if (!http.begin(client, url)) {
    return out;
  }
  http.addHeader("Authorization", String("Bearer ") + DEVICE_TOKEN);
  http.addHeader("X-Device-Id", DEVICE_ID);
  out.code = http.GET();
  if (out.code == HTTP_CODE_OK) {
    out.body = http.getString();
  } else {
    Serial.printf("GET %s -> %d\n", url.c_str(), out.code);
  }
  http.end();
  return out;
}

bool syncDrawings() {
  if (!ensureWifi()) {
    return false;
  }

  const String listUrl = String(API_BASE_URL) + "/api/devices/" + DEVICE_ID + "/drawings";
  const HttpTextResult listed = httpGetString(listUrl);
  if (listed.body.isEmpty()) {
    if (displayOff) return false;
    if (listed.code == 401 || listed.code == 403) {
      setState(UiState::DownloadFailed, "Auth HTTP " + String(listed.code));
    } else if (listed.code > 0) {
      setState(UiState::DownloadFailed, "List HTTP " + String(listed.code));
    } else {
      setState(UiState::DownloadFailed, "List failed");
    }
    return false;
  }

  JsonDocument doc;
  if (deserializeJson(doc, listed.body)) {
    if (!displayOff) setState(UiState::DownloadFailed, "Bad list JSON");
    return false;
  }

  JsonArray items = doc["drawings"].as<JsonArray>();
  reconcileLocalWithRemote(items);

  bool downloadedAny = false;
  bool downloadError = false;
  String lastError;
  int newestNewIndex = -1;

  for (JsonVariant v : items) {
    const char* id = v["id"];
    if (!id) continue;
    const String sid = String(id);
    String name = "";
    if (v["name"].is<const char*>()) {
      name = String(v["name"].as<const char*>());
    }
    String uploaded = "";
    if (v["uploaded"].is<const char*>()) {
      uploaded = String(v["uploaded"].as<const char*>());
    } else if (v["uploaded"].is<String>()) {
      uploaded = v["uploaded"].as<String>();
    }

    const String localPath = pathForId(sid);
    if (LittleFS.exists(localPath) && indexOfDrawingId(sid) >= 0) {
      upsertDrawing(sid, name, uploaded);
      continue;
    }
    const String url = String(API_BASE_URL) + "/api/devices/" + DEVICE_ID + "/drawings/" + sid;
    Serial.print("Downloading ");
    Serial.println(sid);
    // New-art path: stay quiet (no DOS/back-end chrome) → Psst alert next.
    const HttpFileResult got = httpGetToFile(url, localPath);
    if (!got.ok) {
      LittleFS.remove(localPath);
      downloadError = true;
      if (got.code == -2) lastError = "Timeout " + sid;
      else if (got.code == -3) lastError = "Corrupt " + sid;
      else if (got.code > 0) lastError = "HTTP " + String(got.code);
      else lastError = "Fail " + sid;
      if (!displayOff) setState(UiState::DownloadFailed, lastError);
      continue;
    }
    upsertDrawing(sid, name, uploaded);
    downloadedAny = true;
    newestNewIndex = indexOfDrawingId(sid);
  }

  pruneOldestIfNeeded();
  saveManifest();
  lastPollMs = millis();

  if (displayOff) {
    return !downloadError;
  }

  if (drawingCount == 0) {
    if (downloadError) setState(UiState::DownloadFailed, lastError);
    else setState(UiState::NoDrawings);
    return !downloadError;
  }

  if (downloadedAny && newestNewIndex >= 0) {
    beginNewDrawingAlert(newestNewIndex);
  } else if (uiState != UiState::Showing && uiState != UiState::AlertNew) {
    showDrawingAt(currentIndex < drawingCount ? currentIndex : drawingCount - 1);
  } else if (downloadError && uiState != UiState::AlertNew) {
    // Keep showing current art; error already painted if needed.
  }
  return !downloadError;
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("Drawn to Taco boot");
  Serial.print("MAC ");
  Serial.println(WiFi.macAddress());

  pinMode(TFT_BL, OUTPUT);
  setBacklight(true);

  tft.initR(TFT_INIT_TAB);
  tft.setRotation(TFT_ROTATION);
  Serial.printf("TFT init tab=%d rot=%d size=%dx%d bl=D6\n",
                (int)TFT_INIT_TAB, (int)TFT_ROTATION, tft.width(), tft.height());
  setState(UiState::Boot);

  setupEncoder();

  bool fsRepaired = false;
  if (!LittleFS.begin(false)) {
    Serial.println("LittleFS mount failed — formatting");
    LittleFS.end();
    delay(20);
    if (!LittleFS.format() || !LittleFS.begin(false)) {
      LittleFS.end();
      if (!LittleFS.begin(true)) {
        paintStatus("FS error", "LittleFS mount failed", "Reflash / erase FS");
        while (true) delay(1000);
      }
    }
    fsRepaired = true;
  }

  if (!LittleFS.mkdir(DRAWING_DIR) && !LittleFS.exists(DRAWING_DIR)) {
    Serial.println("LittleFS dir create failed — reformatting");
    LittleFS.end();
    delay(20);
    if (!LittleFS.format() || !LittleFS.begin(false)) {
      paintStatus("FS error", "Format failed");
      while (true) delay(1000);
    }
    LittleFS.mkdir(DRAWING_DIR);
    fsRepaired = true;
  }

  if (fsRepaired) {
    paintStatus("FS repaired", "Storage was reset", "Syncing drawings...");
    delay(1200);
    drawingCount = 0;
    currentIndex = 0;
  } else {
    loadManifest();
  }

  setState(UiState::Connecting,
           WIFI_NETWORK_COUNT > 0 ? WIFI_NETWORKS[preferredWifiIndex].ssid
                                  : "…");
  if (ensureWifi()) {
    setState(UiState::Online, "Syncing");
    syncDrawings();
  }
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    ensureWifi();
  }

  pollPowerButton();

  // Finish purple/white "Psst, Taco…" flicker → roll in the new drawing.
  if (!displayOff && uiState == UiState::AlertNew) {
    tickPsstAlertFlicker();
    if (alertUntilMs != 0 && (int32_t)(millis() - alertUntilMs) >= 0) {
      alertUntilMs = 0;
      const int idx = (alertTargetIndex >= 0 && alertTargetIndex < drawingCount)
                          ? alertTargetIndex
                          : (drawingCount - 1);
      alertTargetIndex = -1;
      showDrawingAt(idx, 1);  // paper roll-in after Psst
    }
  }

  // Knob press = power toggle (not sync). While off, ignore encoder.
  if (btnPressed) {
    btnPressed = false;
    if (displayOff) {
      wakeFromPowerOff();
      if (drawingCount > 0) showDrawingAt(currentIndex);
      else setState(UiState::NoDrawings);
    } else {
      enterPowerOff();
    }
  }

  if (displayOff) {
    noInterrupts();
    encDelta = 0;
    encQuadAcc = 0;
    interrupts();
  } else if (uiState == UiState::AlertNew) {
    // Swallow encoder noise during the alert.
    noInterrupts();
    encDelta = 0;
    interrupts();
  } else {
    // One detent = one drawing. Drain at most one step per loop tick so
    // fast spins still advance one-by-one without skipping.
    int delta = 0;
    noInterrupts();
    if (encDelta > 0) {
      delta = 1;
      encDelta--;
    } else if (encDelta < 0) {
      delta = -1;
      encDelta++;
    }
    interrupts();
    if (delta != 0 && drawingCount > 0) {
      int next = currentIndex + delta;
      if (next < 0) next = drawingCount - 1;
      if (next >= drawingCount) next = 0;
      showDrawingAt(next, delta);
    }
  }

  // Timer sync only (still runs while blanked; does not paint over alert mid-frame)
  if (WiFi.status() == WL_CONNECTED && millis() - lastPollMs >= POLL_INTERVAL_MS) {
    if (uiState != UiState::AlertNew) {
      syncDrawings();
    }
  }

  delay(displayOff ? 40 : 4);
}
