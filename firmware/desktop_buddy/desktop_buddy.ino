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
 * Landscape TFT (160×128). Knob turns = carousel.
 * Knob press = display on/off via TFT_BL (D6) blanking pin — not sync.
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
      paintStatus("Connecting Wi-Fi", detail.c_str(), WiFi.macAddress().c_str());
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
      paintStatus("No Wi-Fi yet", "Tried home & office", detail.c_str());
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
  noInterrupts();
  encDelta = 0;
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
  const int panelW = tft.width();
  const int panelH = tft.height();
  tft.fillRect(0, panelH - CAPTION_H, panelW, CAPTION_H, ST77XX_BLACK);
  tft.setTextColor(ST77XX_WHITE);
  tft.setTextSize(1);
  tft.setCursor(2, panelH - CAPTION_H + 2);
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

static int encoderPending() {
  noInterrupts();
  const int d = encDelta;
  interrupts();
  return d;
}

// Near-instant toilet-paper wipe along the long (landscape) axis.
// dir > 0: paper feeds from the right; dir < 0: from the left.
// Skips remaining frames if more encoder turns are already queued.
void toiletPaperRoll(const uint16_t* frame, int viewW, int viewH, int dir) {
  if (encoderPending() != 0) {
    tft.drawRGBBitmap(0, 0, frame, viewW, viewH);
    return;
  }

  const int steps = 3;  // few large strips, no delays
  for (int s = 1; s <= steps; s++) {
    if (encoderPending() != 0) break;
    const int show = (viewW * s) / steps;
    if (dir >= 0) {
      const int dstX = viewW - show;
      if (dstX > 0) tft.fillRect(0, 0, dstX, viewH, ST77XX_BLACK);
      tft.startWrite();
      for (int y = 0; y < viewH; y++) {
        tft.setAddrWindow(dstX, y, show, 1);
        tft.writePixels((uint16_t*)(frame + (size_t)y * viewW), (uint32_t)show, true, false);
      }
      tft.endWrite();
    } else {
      tft.startWrite();
      for (int y = 0; y < viewH; y++) {
        tft.setAddrWindow(0, y, show, 1);
        tft.writePixels((uint16_t*)(frame + (size_t)y * viewW), (uint32_t)show, true, false);
      }
      tft.endWrite();
      if (show < viewW) tft.fillRect(show, 0, viewW - show, viewH, ST77XX_BLACK);
    }
  }
  tft.drawRGBBitmap(0, 0, frame, viewW, viewH);
}

bool showDrawingAt(int index, int slideDir = 0) {
  if (displayOff) return false;
  if (drawingCount <= 0 || index < 0 || index >= drawingCount) {
    setState(UiState::NoDrawings);
    return false;
  }

  // Use live panel size after setRotation so wipe follows the long 160 axis.
  const int panelW = tft.width();
  const int panelH = tft.height();
  const int viewW = panelW;
  const int viewH = panelH - CAPTION_H;
  if (viewW < viewH) {
    // Portrait would wipe the short side — refuse and log (config/rotation bug).
    Serial.printf("TFT not landscape (%dx%d); check TFT_ROTATION\n", panelW, panelH);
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

  if (slideDir != 0) {
    toiletPaperRoll(frame, viewW, viewH, slideDir);
  } else {
    tft.drawRGBBitmap(0, 0, frame, viewW, viewH);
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

  // Prefer the last network that worked, then walk the rest (home ↔ office).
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
    setState(UiState::Online, "Syncing...");
    syncDrawings();
  }
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    ensureWifi();
  }

  pollPowerButton();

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
    // Drop any encoder noise while blanked.
    noInterrupts();
    encDelta = 0;
    interrupts();
  } else {
    // Drain the whole encoder queue so we stay responsive under fast twists.
    int delta = 0;
    noInterrupts();
    delta = encDelta;
    encDelta = 0;
    interrupts();
    if (delta != 0 && drawingCount > 0) {
      const int step = (delta > 0) ? 1 : -1;
      const int moves = abs(delta);
      int next = currentIndex;
      for (int i = 0; i < moves; i++) {
        next += step;
        if (next < 0) next = drawingCount - 1;
        if (next >= drawingCount) next = 0;
      }
      // Single detent → quick paper wipe; multi-detent → snap to final.
      showDrawingAt(next, moves == 1 ? step : 0);
    }
  }

  // Timer sync only (still runs while blanked; does not paint)
  if (WiFi.status() == WL_CONNECTED && millis() - lastPollMs >= POLL_INTERVAL_MS) {
    syncDrawings();
  }

  delay(displayOff ? 40 : 4);
}
