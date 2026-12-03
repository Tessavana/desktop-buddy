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
 * Landscape TFT (160×128). Knob turns = carousel. Knob press = power.
 * Cloud sync is timer-only (POLL_INTERVAL_MS).
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <FS.h>
#include <LittleFS.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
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
  PowerOff
};

UiState uiState = UiState::Boot;
String statusDetail;

String drawingIds[MAX_DRAWINGS];
String drawingNames[MAX_DRAWINGS];
int drawingCount = 0;
int currentIndex = 0;

volatile int encDelta = 0;
volatile uint8_t encPrev = 0;
volatile bool btnPressed = false;
uint32_t lastPollMs = 0;
uint32_t lastWifiAttemptMs = 0;
bool wifiWasConnected = false;
bool displayOff = false;

// --- UI helpers ---
void paintStatus(const char* title, const char* line2 = "", const char* line3 = "") {
  tft.fillScreen(ST77XX_BLACK);
  tft.setTextWrap(true);
  tft.setTextColor(ST77XX_CYAN);
  tft.setTextSize(1);
  tft.setCursor(4, 8);
  tft.println(title);
  tft.setTextColor(ST77XX_WHITE);
  tft.setCursor(4, 28);
  tft.println(line2);
  tft.setCursor(4, 48);
  tft.println(line3);
}

void setState(UiState s, const String& detail = "") {
  uiState = s;
  statusDetail = detail;
  if (displayOff && s != UiState::PowerOff) {
    return;
  }
  switch (s) {
    case UiState::Boot:
      paintStatus("Taco Buddy", "Booting...");
      break;
    case UiState::Connecting:
      paintStatus("Connecting Wi-Fi", WIFI_SSID, detail.c_str());
      break;
    case UiState::Online:
      paintStatus("Online", WiFi.localIP().toString().c_str(), detail.c_str());
      break;
    case UiState::NoDrawings:
      paintStatus("No drawings yet", "Send from Taco Paint", "Auto-sync every 30s");
      break;
    case UiState::DownloadFailed:
      paintStatus("Download failed", detail.c_str(), "Check DEVICE_TOKEN");
      break;
    case UiState::WifiLost:
      paintStatus("WIFI FAIL", "Allowlist this MAC:", detail.c_str());
      break;
    case UiState::PowerOff:
      break;
    case UiState::Showing:
      break;
  }
}

void enterPowerOff() {
  displayOff = true;
  uiState = UiState::PowerOff;
  tft.fillScreen(ST77XX_BLACK);
  // Best-effort blank; many ST7735 boards hard-wire BL to 3V3.
  Serial.println("Display power-off (blank). Press knob to wake.");
}

void wakeFromPowerOff() {
  displayOff = false;
  Serial.println("Display wake");
  if (drawingCount > 0) {
    // showDrawingAt defined below
  } else {
    setState(UiState::Online, "Waking...");
  }
}

// --- Encoder (simple ISR quadrature) ---
void IRAM_ATTR onEncoder() {
  const uint8_t a = digitalRead(ENC_A) ? 1 : 0;
  const uint8_t b = digitalRead(ENC_B) ? 1 : 0;
  const uint8_t curr = (a << 1) | b;
  const uint8_t sum = (encPrev << 2) | curr;
  if (sum == 0b0001 || sum == 0b0111 || sum == 0b1110 || sum == 0b1000) {
    encDelta++;
  } else if (sum == 0b0010 || sum == 0b0100 || sum == 0b1101 || sum == 0b1011) {
    encDelta--;
  }
  encPrev = curr;
}

void IRAM_ATTR onButton() {
  static uint32_t last = 0;
  const uint32_t now = millis();
  if (now - last < 40) {
    return;
  }
  last = now;
  if (digitalRead(ENC_BTN) == LOW) {
    btnPressed = true;
  }
}

void setupEncoder() {
  pinMode(ENC_A, INPUT_PULLUP);
  pinMode(ENC_B, INPUT_PULLUP);
  pinMode(ENC_BTN, INPUT_PULLUP);
  encPrev = ((digitalRead(ENC_A) ? 1 : 0) << 1) | (digitalRead(ENC_B) ? 1 : 0);
  attachInterrupt(digitalPinToInterrupt(ENC_A), onEncoder, CHANGE);
  attachInterrupt(digitalPinToInterrupt(ENC_B), onEncoder, CHANGE);
  attachInterrupt(digitalPinToInterrupt(ENC_BTN), onButton, FALLING);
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
      drawingCount++;
    }
  } else {
    // Legacy: { "ids": ["..."] }
    JsonArray arr = doc["ids"].as<JsonArray>();
    for (JsonVariant v : arr) {
      if (drawingCount >= MAX_DRAWINGS) break;
      drawingIds[drawingCount] = String(v.as<const char*>());
      drawingNames[drawingCount] = "";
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
  }
  File f = LittleFS.open(MANIFEST_PATH, "w");
  if (!f) {
    return false;
  }
  serializeJson(doc, f);
  f.close();
  return true;
}

void drawCaption(int index) {
  tft.fillRect(0, TFT_HEIGHT - CAPTION_H, TFT_WIDTH, CAPTION_H, ST77XX_BLACK);
  tft.setTextColor(ST77XX_WHITE);
  tft.setTextSize(1);
  tft.setCursor(2, TFT_HEIGHT - CAPTION_H + 2);
  String name = drawingNames[index];
  if (name.isEmpty()) name = "untitled";
  if (name.length() > 18) {
    name = name.substring(0, 17) + ".";
  }
  tft.printf("%d/%d %s", index + 1, drawingCount, name.c_str());
}

// Render one drawing letterboxed into a full-width RGB565 view buffer (viewW × viewH).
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

  // Black letterbox background
  const size_t pixels = (size_t)viewW * (size_t)viewH;
  for (size_t i = 0; i < pixels; i++) frame[i] = 0x0000;

  const float sx = (float)viewW / (float)w;
  const float sy = (float)viewH / (float)h;
  const float scale = (sx < sy) ? sx : sy;
  int dw = (int)(w * scale);
  int dh = (int)(h * scale);
  if (dw < 1) dw = 1;
  if (dh < 1) dh = 1;
  if (w <= viewW && h <= viewH) {
    dw = w;
    dh = h;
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

// Toilet-paper unroll: full-width horizontal roll of the new frame.
// dir > 0: paper feeds from the right (new enters right → left).
// dir < 0: paper feeds from the left  (new enters left → right).
void toiletPaperRoll(const uint16_t* frame, int viewW, int viewH, int dir) {
  const int strip = 8;  // columns per tick — readable unroll across 160px
  for (int revealed = strip; revealed <= viewW; revealed += strip) {
    const int show = (revealed > viewW) ? viewW : revealed;
    if (dir >= 0) {
      // Incoming from right: left side black (old scrolled off), right = new[0..show)
      if (show < viewW) {
        tft.fillRect(0, 0, viewW - show, viewH, ST77XX_BLACK);
      }
      for (int y = 0; y < viewH; y++) {
        tft.drawRGBBitmap(viewW - show, y, frame + (size_t)y * viewW, show, 1);
      }
    } else {
      // Incoming from left: left = new[0..show), right black
      for (int y = 0; y < viewH; y++) {
        tft.drawRGBBitmap(0, y, frame + (size_t)y * viewW, show, 1);
      }
      if (show < viewW) {
        tft.fillRect(show, 0, viewW - show, viewH, ST77XX_BLACK);
      }
    }
    delay(6);
  }
  // Final full paint (exact)
  for (int y = 0; y < viewH; y++) {
    tft.drawRGBBitmap(0, y, frame + (size_t)y * viewW, viewW, 1);
  }
}

bool showDrawingAt(int index, int slideDir = 0) {
  if (displayOff) return false;
  if (drawingCount <= 0 || index < 0 || index >= drawingCount) {
    setState(UiState::NoDrawings);
    return false;
  }

  const int viewW = TFT_WIDTH;
  const int viewH = TFT_HEIGHT - CAPTION_H;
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

  if (slideDir != 0) {
    toiletPaperRoll(frame, viewW, viewH, slideDir);
  } else {
    for (int y = 0; y < viewH; y++) {
      tft.drawRGBBitmap(0, y, frame + (size_t)y * viewW, viewW, 1);
    }
  }
  free(frame);

  drawCaption(index);

  uiState = UiState::Showing;
  currentIndex = index;
  return true;
}

void pruneOldestIfNeeded() {
  while (drawingCount > MAX_DRAWINGS) {
    const String oldPath = pathForId(drawingIds[0]);
    LittleFS.remove(oldPath);
    for (int i = 1; i < drawingCount; i++) {
      drawingIds[i - 1] = drawingIds[i];
      drawingNames[i - 1] = drawingNames[i];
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

void upsertDrawing(const String& id, const String& name) {
  const int idx = indexOfDrawingId(id);
  if (idx >= 0) {
    if (name.length() && drawingNames[idx] != name) {
      drawingNames[idx] = name;
      saveManifest();
    }
    return;
  }
  if (drawingCount < MAX_DRAWINGS) {
    drawingIds[drawingCount] = id;
    drawingNames[drawingCount] = name;
    drawingCount++;
  } else {
    LittleFS.remove(pathForId(drawingIds[0]));
    for (int i = 1; i < drawingCount; i++) {
      drawingIds[i - 1] = drawingIds[i];
      drawingNames[i - 1] = drawingNames[i];
    }
    drawingIds[drawingCount - 1] = id;
    drawingNames[drawingCount - 1] = name;
  }
  saveManifest();
}

// --- Networking ---
bool ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) {
    wifiWasConnected = true;
    return true;
  }

  const String mac = WiFi.macAddress();
  if (!displayOff) {
    if (wifiWasConnected) {
      setState(UiState::WifiLost, mac);
    } else {
      setState(UiState::Connecting, mac);
    }
  }

  if (millis() - lastWifiAttemptMs < WIFI_RETRY_MS) {
    return false;
  }
  lastWifiAttemptMs = millis();

  WiFi.disconnect(true, true);
  delay(50);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.persistent(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  const uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000) {
    delay(200);
  }
  if (WiFi.status() == WL_CONNECTED) {
    wifiWasConnected = true;
    Serial.print("Wi-Fi OK ");
    Serial.println(WiFi.localIP());
    return true;
  }

  Serial.println("Wi-Fi connect failed");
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
  bool downloadedAny = false;
  bool downloadError = false;
  String lastError;
  for (JsonVariant v : items) {
    const char* id = v["id"];
    if (!id) continue;
    const String sid = String(id);
    String name = "";
    if (v["name"].is<const char*>()) {
      name = String(v["name"].as<const char*>());
    }
    const String localPath = pathForId(sid);
    if (LittleFS.exists(localPath) && indexOfDrawingId(sid) >= 0) {
      upsertDrawing(sid, name);
      continue;
    }
    const String url = String(API_BASE_URL) + "/api/devices/" + DEVICE_ID + "/drawings/" + sid;
    Serial.print("Downloading ");
    Serial.println(sid);
    if (!displayOff) {
      paintStatus("Downloading...", sid.c_str(), name.c_str());
    }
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
    upsertDrawing(sid, name);
    downloadedAny = true;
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
  if (downloadedAny || uiState != UiState::Showing || downloadError) {
    showDrawingAt(drawingCount - 1);
  }
  return !downloadError;
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("Desktop Buddy boot");
  Serial.print("MAC ");
  Serial.println(WiFi.macAddress());

  tft.initR(TFT_INIT_TAB);
  tft.setRotation(TFT_ROTATION);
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

  setState(UiState::Connecting, WiFi.macAddress());
  if (ensureWifi()) {
    setState(UiState::Online, "Syncing...");
    syncDrawings();
  }
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    ensureWifi();
  }

  // Knob press = power toggle (not sync)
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

  // Carousel: one toilet-paper roll per encoder detent/click
  int delta = 0;
  noInterrupts();
  delta = encDelta;
  if (delta > 1) {
    encDelta = delta - 1;
    delta = 1;
  } else if (delta < -1) {
    encDelta = delta + 1;
    delta = -1;
  } else {
    encDelta = 0;
  }
  interrupts();
  if (!displayOff && delta != 0 && drawingCount > 0) {
    const int step = (delta > 0) ? 1 : -1;
    int next = currentIndex + step;
    if (next < 0) next = drawingCount - 1;
    if (next >= drawingCount) next = 0;
    showDrawingAt(next, step);  // full-width horizontal unroll in turn direction
  }

  // Timer sync only
  if (WiFi.status() == WL_CONNECTED && millis() - lastPollMs >= POLL_INTERVAL_MS) {
    syncDrawings();
  }

  // Light idle when screen is off
  delay(displayOff ? 50 : 5);
}
