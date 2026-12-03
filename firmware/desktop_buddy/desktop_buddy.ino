/*
 * Desktop Buddy — XIAO ESP32-C6 + ST7735 + EC11 encoder
 * Board: Seeed XIAO ESP32-C6
 * Libraries:
 *   - Adafruit GFX
 *   - Adafruit ST7735 and ST7789 Library
 *   - ArduinoJson (v7)
 *
 * Copy secrets.h.example -> secrets.h before building.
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

Adafruit_ST7735 tft = Adafruit_ST7735(TFT_CS, TFT_DC, TFT_RST);

enum class UiState : uint8_t {
  Boot,
  Connecting,
  Online,
  NoDrawings,
  Showing,
  DownloadFailed,
  WifiLost
};

UiState uiState = UiState::Boot;
String statusDetail;

String drawingIds[MAX_DRAWINGS];
int drawingCount = 0;
int currentIndex = 0;

volatile int encDelta = 0;
volatile uint8_t encPrev = 0;
volatile bool btnPressed = false;
uint32_t lastPollMs = 0;
uint32_t lastWifiAttemptMs = 0;
bool wifiWasConnected = false;

// --- UI helpers ---
void paintStatus(const char* title, const char* line2 = "", const char* line3 = "") {
  tft.fillScreen(ST77XX_BLACK);
  tft.setTextWrap(true);
  tft.setTextColor(ST77XX_CYAN);
  tft.setTextSize(1);
  tft.setCursor(4, 10);
  tft.println(title);
  tft.setTextColor(ST77XX_WHITE);
  tft.setCursor(4, 36);
  tft.println(line2);
  tft.setCursor(4, 56);
  tft.println(line3);
}

void setState(UiState s, const String& detail = "") {
  uiState = s;
  statusDetail = detail;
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
      paintStatus("No drawings yet", "Send from Taco Paint", "Press knob to sync");
      break;
    case UiState::DownloadFailed:
      paintStatus("Download failed", detail.c_str(), "Check DEVICE_TOKEN");
      break;
    case UiState::WifiLost:
      paintStatus("WIFI FAIL", "Allowlist this MAC:", detail.c_str());
      break;
    case UiState::Showing:
      break;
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
  JsonArray arr = doc["ids"].as<JsonArray>();
  for (JsonVariant v : arr) {
    if (drawingCount >= MAX_DRAWINGS) {
      break;
    }
    drawingIds[drawingCount++] = String(v.as<const char*>());
  }
  if (currentIndex >= drawingCount) {
    currentIndex = drawingCount > 0 ? drawingCount - 1 : 0;
  }
  return true;
}

bool saveManifest() {
  JsonDocument doc;
  JsonArray arr = doc["ids"].to<JsonArray>();
  for (int i = 0; i < drawingCount; i++) {
    arr.add(drawingIds[i]);
  }
  File f = LittleFS.open(MANIFEST_PATH, "w");
  if (!f) {
    return false;
  }
  serializeJson(doc, f);
  f.close();
  return true;
}

bool showDrawingAt(int index) {
  if (drawingCount <= 0 || index < 0 || index >= drawingCount) {
    setState(UiState::NoDrawings);
    return false;
  }
  const String path = pathForId(drawingIds[index]);
  File f = LittleFS.open(path, "r");
  if (!f) {
    setState(UiState::DownloadFailed, "Missing file");
    return false;
  }

  char magic[8] = {0};
  if (f.readBytes(magic, 7) != 7 || strncmp(magic, DRAWING_MAGIC, 6) != 0) {
    f.close();
    setState(UiState::DownloadFailed, "Bad file");
    return false;
  }
  uint16_t w = 0, h = 0;
  f.read((uint8_t*)&w, 2);
  f.read((uint8_t*)&h, 2);
  if (w == 0 || h == 0 || w > TFT_WIDTH || h > TFT_HEIGHT) {
    f.close();
    setState(UiState::DownloadFailed, "Bad size");
    return false;
  }

  const int x0 = (TFT_WIDTH - w) / 2;
  const int y0 = (TFT_HEIGHT - h) / 2;
  tft.fillScreen(ST77XX_BLACK);

  // Stream rows to limit RAM use
  uint16_t row[TFT_WIDTH];
  for (uint16_t y = 0; y < h; y++) {
    const size_t need = w * 2;
    if (f.read((uint8_t*)row, need) != need) {
      break;
    }
    tft.drawRGBBitmap(x0, y0 + y, row, w, 1);
  }
  f.close();

  // Tiny index + sync hint
  tft.fillRect(0, TFT_HEIGHT - 10, TFT_WIDTH, 10, ST77XX_BLACK);
  tft.setTextColor(ST77XX_WHITE);
  tft.setCursor(2, TFT_HEIGHT - 9);
  tft.printf("%d/%d press=sync", index + 1, drawingCount);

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
    }
    drawingCount--;
    if (currentIndex > 0) {
      currentIndex--;
    }
  }
}

bool hasDrawingId(const String& id) {
  for (int i = 0; i < drawingCount; i++) {
    if (drawingIds[i] == id) {
      return true;
    }
  }
  return false;
}

void addDrawingId(const String& id) {
  if (hasDrawingId(id)) {
    return;
  }
  if (drawingCount < MAX_DRAWINGS) {
    drawingIds[drawingCount++] = id;
  } else {
    // Drop oldest
    LittleFS.remove(pathForId(drawingIds[0]));
    for (int i = 1; i < drawingCount; i++) {
      drawingIds[i - 1] = drawingIds[i];
    }
    drawingIds[drawingCount - 1] = id;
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
  // Always show MAC so IT allowlisting is obvious on failure / reconnect.
  if (wifiWasConnected) {
    setState(UiState::WifiLost, mac);
  } else {
    setState(UiState::Connecting, mac);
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
  setState(UiState::WifiLost, mac);
  return false;
}

struct HttpFileResult {
  bool ok = false;
  int code = -1;
  size_t bytes = 0;
};

HttpFileResult httpGetToFile(const String& url, const String& path) {
  HttpFileResult out;
  WiFiClientSecure client;
  client.setInsecure();  // company MITM / simple setup; tighten later with root CA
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
  const int contentLength = http.getSize();  // -1 if unknown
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

    // No bytes available: stop if connection closed, or stall too long.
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
      out.code = -2;  // stall/timeout while reading body
    }
    out.ok = false;
    out.bytes = total;
    return out;
  }

  // Quick magic check so we don't keep corrupt files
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

struct HttpTextResult {
  int code = -1;
  String body;
};

HttpTextResult httpGetString(const String& url) {
  HttpTextResult out;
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
    setState(UiState::DownloadFailed, "Bad list JSON");
    return false;
  }

  JsonArray items = doc["drawings"].as<JsonArray>();
  bool downloadedAny = false;
  bool downloadError = false;
  String lastError;
  for (JsonVariant v : items) {
    const char* id = v["id"];
    if (!id) {
      continue;
    }
    const String sid = String(id);
    const String localPath = pathForId(sid);
    if (LittleFS.exists(localPath) && hasDrawingId(sid)) {
      continue;
    }
    const String url = String(API_BASE_URL) + "/api/devices/" + DEVICE_ID + "/drawings/" + sid;
    Serial.print("Downloading ");
    Serial.println(sid);
    paintStatus("Downloading...", sid.c_str(), "press=sync later");
    const HttpFileResult got = httpGetToFile(url, localPath);
    if (!got.ok) {
      LittleFS.remove(localPath);
      downloadError = true;
      if (got.code == -2) {
        lastError = "Timeout " + sid;
      } else if (got.code == -3) {
        lastError = "Corrupt " + sid;
      } else if (got.code > 0) {
        lastError = "HTTP " + String(got.code);
      } else {
        lastError = "Fail " + sid;
      }
      setState(UiState::DownloadFailed, lastError);
      // Skip bad file; keep trying the rest
      continue;
    }
    addDrawingId(sid);
    downloadedAny = true;
  }

  pruneOldestIfNeeded();
  saveManifest();
  lastPollMs = millis();

  if (drawingCount == 0) {
    if (downloadError) {
      setState(UiState::DownloadFailed, lastError);
    } else {
      setState(UiState::NoDrawings);
    }
    return !downloadError;
  }
  if (downloadedAny || uiState != UiState::Showing || downloadError) {
    showDrawingAt(drawingCount - 1);  // newest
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

  // Prefer a clean mount; on corruption (e.g. "Corrupted dir pair") format + remount.
  bool fsRepaired = false;
  if (!LittleFS.begin(false)) {
    Serial.println("LittleFS mount failed — formatting");
    LittleFS.end();
    delay(20);
    if (!LittleFS.format() || !LittleFS.begin(false)) {
      // Last resort: begin(true) asks the FS to auto-format on mount failure
      LittleFS.end();
      if (!LittleFS.begin(true)) {
        paintStatus("FS error", "LittleFS mount failed", "Reflash / erase FS");
        while (true) {
          delay(1000);
        }
      }
    }
    fsRepaired = true;
  }

  // Sanity: ensure drawings dir is usable; repair again if not.
  if (!LittleFS.mkdir(DRAWING_DIR) && !LittleFS.exists(DRAWING_DIR)) {
    Serial.println("LittleFS dir create failed — reformatting");
    LittleFS.end();
    delay(20);
    if (!LittleFS.format() || !LittleFS.begin(false)) {
      paintStatus("FS error", "Format failed");
      while (true) {
        delay(1000);
      }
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
  // Wi-Fi recovery (retry with MAC allowlist hint on screen)
  if (WiFi.status() != WL_CONNECTED) {
    ensureWifi();
  }

  // Encoder navigation
  int delta = 0;
  noInterrupts();
  delta = encDelta;
  encDelta = 0;
  interrupts();
  if (delta != 0 && drawingCount > 0) {
    // Detent often yields ±2; normalize to ±1 steps
    const int step = (delta > 0) ? 1 : -1;
    int next = currentIndex + step;
    if (next < 0) {
      next = drawingCount - 1;
    }
    if (next >= drawingCount) {
      next = 0;
    }
    showDrawingAt(next);
  }

  // Button = immediate cloud sync
  if (btnPressed) {
    btnPressed = false;
    setState(UiState::Online, "Syncing... press=sync");
    syncDrawings();
  }

  // Periodic poll (30s demo default in config.h)
  if (WiFi.status() == WL_CONNECTED && millis() - lastPollMs >= POLL_INTERVAL_MS) {
    syncDrawings();
  }

  delay(5);
}
