/*
 * XIAO ESP32-C6 — Wi-Fi MAC + connectivity test
 * Board: Seeed XIAO ESP32-C6
 * Libraries: Adafruit GFX, Adafruit ST7735 and ST7789 Library
 *
 * Wiring (existing):
 *   TFT RST=D2  CS=D3  DC=D4  MOSI=D10  SCK=D8  VCC/BL=3V3  GND=GND
 *
 * Copy secrets.h.example -> secrets.h and set Wi-Fi credentials locally.
 */

#include <WiFi.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
#include "secrets.h"

#define TFT_CS  D3
#define TFT_DC  D4
#define TFT_RST D2

// Change initR(...) if colors/orientation are wrong for your panel.
Adafruit_ST7735 tft = Adafruit_ST7735(TFT_CS, TFT_DC, TFT_RST);

void showLines(const char* a, const char* b = "", const char* c = "", const char* d = "") {
  tft.fillScreen(ST77XX_BLACK);
  tft.setTextColor(ST77XX_WHITE);
  tft.setTextSize(1);
  tft.setCursor(4, 8);
  tft.println(a);
  tft.setCursor(4, 28);
  tft.println(b);
  tft.setCursor(4, 48);
  tft.println(c);
  tft.setCursor(4, 68);
  tft.println(d);
}

void setup() {
  Serial.begin(115200);
  delay(300);

  tft.initR(INITR_BLACKTAB);  // try INITR_GREENTAB / INITR_REDTAB / INITR_18GREENTAB
  tft.setRotation(0);
  tft.fillScreen(ST77XX_BLACK);

  showLines("Wi-Fi test", "Connecting...");

  WiFi.mode(WIFI_STA);
  WiFi.disconnect(true, true);
  delay(100);

  String mac = WiFi.macAddress();
  Serial.println();
  Serial.println("=== XIAO ESP32-C6 Wi-Fi test ===");
  Serial.print("Wi-Fi MAC: ");
  Serial.println(mac);
  Serial.print("Connecting to: ");
  Serial.println(WIFI_SSID);

  showLines("MAC:", mac.c_str(), "Connecting...", WIFI_SSID);

  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  const uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
    delay(250);
    Serial.print('.');
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    IPAddress ip = WiFi.localIP();
    Serial.print("Connected. IP: ");
    Serial.println(ip);
    showLines("ONLINE", mac.c_str(), ip.toString().c_str(), WIFI_SSID);
  } else {
    Serial.println("FAILED — check SSID/password / IoT registration");
    showLines("WIFI FAIL", mac.c_str(), "Check SSID/pass", "or IoT register");
  }
}

void loop() {
  static uint32_t last = 0;
  if (millis() - last < 5000) {
    return;
  }
  last = millis();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("Still online. RSSI=");
    Serial.print(WiFi.RSSI());
    Serial.print(" IP=");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("Wi-Fi dropped — reconnecting...");
    showLines("RECONNECT", WiFi.macAddress().c_str());
    WiFi.reconnect();
  }
}
