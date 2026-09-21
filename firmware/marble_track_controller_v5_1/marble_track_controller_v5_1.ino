/*
 * Marble Downs — Track Controller v5.1 (ESP32)
 *
 * v5.1: two gates (start + finish) that open for 10 s then close on their own;
 *       finds the backend automatically on your network (no router settings).
 *
 * What's new vs v4:
 *   - Sensor reading runs on its own core and NEVER waits for WiFi (v4 froze during every
 *     HTTP call, so marbles crossing during a poll were missed).
 *   - Finish time = the moment the marble ARRIVES (v4 stamped it after the upload).
 *   - Two color sensors: A (bottom) + B (side). Both readings go in one "finish pass".
 *   - Sensor settings match calibration: gain 1x, 24 ms, SDA 27 / SCL 26 (v4 used 4x on 26/25).
 *   - Skips saturated (maxed-out) frames; sends gain + timing with every reading so the
 *     backend can refuse reads taken at the wrong settings.
 *   - Every pass has an ID, so a WiFi retry is never counted as an extra marble.
 *   - Prints ROLL,r,g,b,c per pass (same as the calibration sketch), so the SAME firmware
 *     can be used for calibration -> race and calibration data always match.
 *
 * Serial commands (115200 baud): 1 = open start gate, 2 = open finish gate (both auto-close),
 *                                c = close both, s = status, r = toggle RAW stream (Black test)
 * Needs library: ESP32Servo (already installed for v4).
 */
#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <HTTPClient.h>
#include <ESP32Servo.h>

// ============================ EDIT THESE ============================
const char* WIFI_SSID     = "YOUR_WIFI_NAME";      // copy from v4
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";  // copy from v4
const char* DEVICE_KEY    = "PUT_YOUR_DEVICE_KEY_HERE";  // must equal DEVICE_KEY in the backend .env
// Fallback only: the ESP32 normally finds the PC automatically (backend beacon on UDP 41234)
const char* BACKEND_FALLBACK_URL = "http://10.0.0.143:3000";
const uint16_t BEACON_PORT = 41234;

// Sensor A (bottom) — same wiring as the calibration sketch
const int SENSOR_A_SDA = 27, SENSOR_A_SCL = 26;
// Sensor B (side) — second I2C bus. Unplugged = runs on sensor A alone.
const int SENSOR_B_SDA = 21, SENSOR_B_SCL = 22;

// Gates: open when commanded, stay open GATE_OPEN_MS, then close by themselves
const int START_GATE_PIN  = 13;   // lifts when you press Start
const int FINISH_GATE_PIN = 14;   // lifts when the race is decided, releasing the marbles
const int GATE_CLOSED_ANGLE = 0, GATE_OPEN_ANGLE = 90;   // adjust per servo if needed
const uint32_t GATE_OPEN_MS = 10000;

// How a marble is detected at the finish:
//   DETECT_THRESHOLD : clear >= PRESENT_CLEAR (same as calibration sketch; cannot see Black at 1x)
//   DETECT_BASELINE  : clear moves BASELINE_DELTA away from the empty-chute level (can see dark marbles)
//   DETECT_BEAM      : IR break-beam on BEAM_PIN, LOW = blocked (sees every color)
#define DETECT_THRESHOLD 0
#define DETECT_BASELINE  1
#define DETECT_BEAM      2
#define DETECT_MODE DETECT_THRESHOLD   // <-- decide after the empty/Black test

const uint16_t PRESENT_CLEAR  = 600;   // THRESHOLD mode
const uint16_t GONE_CLEAR     = 400;
const uint16_t BASELINE_DELTA = 150;   // BASELINE mode (tune from the RAW stream)
const int      BEAM_PIN       = 33;    // BEAM mode (internal pull-up enabled)

const uint32_t PASS_END_QUIET_MS = 30;    // pass ends when every sensor is quiet this long
const uint32_t MAX_PASS_MS       = 1500;  // safety cap if a marble stops on the sensor
const uint32_t MIN_GAP_MS        = 20;    // ignore re-triggers right after a pass
// ====================================================================

// Sensor settings — MUST match calibration (backend rejects mismatches)
const uint8_t  REG_GAIN_1X   = 0x00;
const uint8_t  REG_ATIME_24  = 0xF6;
const int      SENSOR_GAIN   = 1;
const int      ATIME_MS      = 24;
const uint16_t MAX_COUNT     = 10240;   // 1024 * 10 cycles at 24 ms

struct Reading { uint16_t r, g, b, c; bool saturated; bool valid; };

struct Sensor {
  TwoWire* bus;
  const char* name;
  bool ok;
  bool active;          // marble currently seen by this sensor
  float baseline;       // empty-chute clear level (BASELINE/BEAM modes)
  bool  seen;           // contributed to the current pass
  Reading best;         // best frame this pass
  uint16_t bestScore;
  Reading last;
};

Sensor sensors[2] = {
  { &Wire,  "bottom", false, false, 0, false, {0,0,0,0,false,false}, 0, {0,0,0,0,false,false} },
  { &Wire1, "side",   false, false, 0, false, {0,0,0,0,false,false}, 0, {0,0,0,0,false,false} },
};

struct PassMsg {
  char raceId[40];
  uint32_t timestampMs;
  uint32_t passNo;
  uint8_t nReadings;
  char sensorName[2][8];
  Reading readings[2];
};

QueueHandle_t passQueue;
portMUX_TYPE raceMux = portMUX_INITIALIZER_UNLOCKED;
char currentRaceId[40] = "";
uint32_t bootId = 0;
volatile bool rawStream = false;
uint32_t passCount = 0, droppedPasses = 0, sentPasses = 0;   // each written by one task only
struct Gate {
  const char* name;
  int pin;
  Servo servo;
  volatile bool openReq;
  volatile bool closeReq;
  bool isOpen;
  uint32_t closeAt;
};
Gate gates[2] = {
  { "start",  START_GATE_PIN,  Servo(), false, false, false, 0 },
  { "finish", FINISH_GATE_PIN, Servo(), false, false, false, 0 },
};

// backend address (found by beacon); shared between tasks, so guarded
portMUX_TYPE urlMux = portMUX_INITIALIZER_UNLOCKED;
char backendUrl[64] = "";

// ---------------------------------------------------------------- sensors
bool writeReg(TwoWire* w, uint8_t reg, uint8_t val) {
  w->beginTransmission(0x29);
  w->write(0x80 | reg);
  w->write(val);
  return w->endTransmission() == 0;
}

bool initSensor(Sensor& s) {
  s.bus->beginTransmission(0x29);
  s.bus->write(0x80 | 0x12);
  if (s.bus->endTransmission() != 0) return false;
  s.bus->requestFrom(0x29, 1);
  if (s.bus->available() < 1) return false;
  uint8_t id = s.bus->read();
  if (id != 0x44 && id != 0x4D && id != 0x10) return false;
  return writeReg(s.bus, 0x00, 0x03)            // ENABLE: power on + ADC on
      && writeReg(s.bus, 0x01, REG_ATIME_24)    // 24 ms integration
      && writeReg(s.bus, 0x0F, REG_GAIN_1X);    // gain 1x
}

Reading readSensor(Sensor& s) {
  Reading x = {0, 0, 0, 0, false, false};
  s.bus->beginTransmission(0x29);
  s.bus->write(0x80 | 0x14);
  if (s.bus->endTransmission() != 0) return x;
  s.bus->requestFrom(0x29, 8);
  if (s.bus->available() < 8) return x;
  x.c = s.bus->read() | (s.bus->read() << 8);
  x.r = s.bus->read() | (s.bus->read() << 8);
  x.g = s.bus->read() | (s.bus->read() << 8);
  x.b = s.bus->read() | (s.bus->read() << 8);
  x.valid = true;
  x.saturated = max(max(x.r, x.g), max(x.b, x.c)) >= MAX_COUNT;
  return x;
}

// how strongly this frame "is the marble": brightest (threshold) or furthest from empty (baseline/beam)
uint16_t frameScore(const Sensor& s, const Reading& x) {
#if DETECT_MODE == DETECT_THRESHOLD
  return x.c;
#else
  float d = fabsf((float)x.c - s.baseline);
  return (uint16_t)min(d, 65535.0f);
#endif
}

void considerFrame(Sensor& s, const Reading& x) {
  if (!x.valid) return;
  uint16_t sc = frameScore(s, x);
  // prefer non-saturated frames; a saturated frame only wins if we have nothing better
  bool better = !s.seen
             || (s.best.saturated && !x.saturated)
             || (s.best.saturated == x.saturated && sc > s.bestScore);
  if (better) { s.best = x; s.bestScore = sc; }
  s.seen = true;
}

void updateActive(Sensor& s, const Reading& x) {
  if (!x.valid) { s.active = false; return; }
#if DETECT_MODE == DETECT_THRESHOLD
  if (!s.active && x.c >= PRESENT_CLEAR) s.active = true;
  else if (s.active && x.c <= GONE_CLEAR) s.active = false;
#elif DETECT_MODE == DETECT_BASELINE
  float d = fabsf((float)x.c - s.baseline);
  if (!s.active && d >= BASELINE_DELTA) s.active = true;
  else if (s.active && d < BASELINE_DELTA / 2) s.active = false;
#else
  s.active = false;   // BEAM mode: the beam decides presence
#endif
}

// ---------------------------------------------------------------- sensor task (core 1)
void finishPass(uint32_t startMs) {
  PassMsg m;
  memset(&m, 0, sizeof(m));
  portENTER_CRITICAL(&raceMux);
  strncpy(m.raceId, currentRaceId, sizeof(m.raceId) - 1);
  portEXIT_CRITICAL(&raceMux);
  m.timestampMs = startMs;
  m.passNo = ++passCount;
  for (int i = 0; i < 2; i++) {
    Sensor& s = sensors[i];
    if (!s.ok || !s.seen) continue;
    strncpy(m.sensorName[m.nReadings], s.name, 7);
    m.readings[m.nReadings++] = s.best;
  }
  // Same line format as the calibration sketch (sensor A) so this firmware can calibrate too
  if (sensors[0].seen) {
    const Reading& a = sensors[0].best;
    Serial.printf("ROLL,%u,%u,%u,%u\n", a.r, a.g, a.b, a.c);
  }
  if (sensors[1].ok && sensors[1].seen) {
    const Reading& b = sensors[1].best;
    Serial.printf("ROLLB,%u,%u,%u,%u\n", b.r, b.g, b.b, b.c);
  }
  if (m.nReadings == 0) { Serial.println("# pass with no readings (skipped)"); return; }
  if (m.raceId[0] == 0) { Serial.printf("# pass %lu: no active race, not sent\n", (unsigned long)m.passNo); return; }
  if (xQueueSend(passQueue, &m, 0) != pdTRUE) {
    droppedPasses++;
    Serial.println("# WARNING: send queue full, pass dropped (race will time out -> void)");
  }
}

void sensorTask(void*) {
  bool inPass = false;
  uint32_t passStart = 0, lastActive = 0, lastPassEnd = 0, lastRaw = 0;
  for (;;) {
    uint32_t now = millis();
    bool anyActive = false;
    for (int i = 0; i < 2; i++) {
      Sensor& s = sensors[i];
      if (!s.ok) continue;
      s.last = readSensor(s);
      updateActive(s, s.last);
      anyActive |= s.active;
    }
#if DETECT_MODE == DETECT_BEAM
    anyActive = digitalRead(BEAM_PIN) == LOW;
#endif

    if (rawStream && now - lastRaw >= 50) {
      lastRaw = now;
      for (int i = 0; i < 2; i++) if (sensors[i].ok)
        Serial.printf("RAW,%s,%u,%u,%u,%u%s\n", sensors[i].name, sensors[i].last.r, sensors[i].last.g,
                      sensors[i].last.b, sensors[i].last.c, sensors[i].active ? ",ACTIVE" : "");
    }

    if (!inPass) {
      // track the empty-chute level while nothing is passing
      for (int i = 0; i < 2; i++) {
        Sensor& s = sensors[i];
        if (s.ok && s.last.valid && !s.active) {
          if (s.baseline == 0) s.baseline = s.last.c;
          else s.baseline += ((float)s.last.c - s.baseline) / 32.0f;
        }
      }
      if (anyActive && now - lastPassEnd >= MIN_GAP_MS) {
        inPass = true;
        passStart = now;
        lastActive = now;
        for (int i = 0; i < 2; i++) { sensors[i].seen = false; sensors[i].bestScore = 0; }
      }
    }

    if (inPass) {
      for (int i = 0; i < 2; i++) {
        Sensor& s = sensors[i];
#if DETECT_MODE == DETECT_BEAM
        if (s.ok) considerFrame(s, s.last);
#else
        if (s.ok && s.active) considerFrame(s, s.last);
#endif
      }
      if (anyActive) lastActive = now;
      bool quiet = !anyActive && (now - lastActive >= PASS_END_QUIET_MS);
      bool tooLong = now - passStart > MAX_PASS_MS;
      if (quiet || tooLong) {
        if (tooLong) Serial.println("# pass exceeded MAX_PASS_MS (marble stuck on sensor?)");
        finishPass(passStart);
        inPass = false;
        lastPassEnd = now;
      }
    }
    vTaskDelay(pdMS_TO_TICKS(2));
  }
}

// ---------------------------------------------------------------- network task (core 0)
void setRaceId(const String& id) {
  portENTER_CRITICAL(&raceMux);
  strncpy(currentRaceId, id.c_str(), sizeof(currentRaceId) - 1);
  currentRaceId[sizeof(currentRaceId) - 1] = 0;
  portEXIT_CRITICAL(&raceMux);
}

String getRaceId() {
  char buf[40];
  portENTER_CRITICAL(&raceMux);
  memcpy(buf, currentRaceId, sizeof(buf));
  portEXIT_CRITICAL(&raceMux);
  return String(buf);
}

// Gate requests can come from the network task or serial; only loop() moves the servos.
void requestOpen(int i)  { gates[i].openReq = true; }
void requestClose(int i) { gates[i].closeReq = true; }

void serviceGates() {
  uint32_t now = millis();
  for (int i = 0; i < 2; i++) {
    Gate& g = gates[i];
    if (g.openReq) {
      g.openReq = false;
      g.servo.write(GATE_OPEN_ANGLE);
      g.isOpen = true;
      g.closeAt = now + GATE_OPEN_MS;
      Serial.printf("-> %s gate OPEN (closes in %lu s)\n", g.name, (unsigned long)(GATE_OPEN_MS / 1000));
    }
    bool timeUp = g.isOpen && (int32_t)(now - g.closeAt) >= 0;
    if (g.closeReq || timeUp) {
      g.closeReq = false;
      if (g.isOpen) Serial.printf("-> %s gate CLOSED\n", g.name);
      g.servo.write(GATE_CLOSED_ANGLE);
      g.isOpen = false;
    }
  }
}

String getBackendUrl() {
  char buf[64];
  portENTER_CRITICAL(&urlMux);
  memcpy(buf, backendUrl, sizeof(buf));
  portEXIT_CRITICAL(&urlMux);
  return String(buf);
}

void setBackendUrl(const String& u) {
  portENTER_CRITICAL(&urlMux);
  strncpy(backendUrl, u.c_str(), sizeof(backendUrl) - 1);
  backendUrl[sizeof(backendUrl) - 1] = 0;
  portEXIT_CRITICAL(&urlMux);
}

// Listen for "MARBLEDOWNS <port>" broadcasts from the backend and follow its address
WiFiUDP beacon;
bool beaconListening = false;
void checkBeacon() {
  if (!beaconListening) beaconListening = beacon.begin(BEACON_PORT);
  if (!beaconListening) return;
  for (int k = 0; k < 4; k++) {
    int n = beacon.parsePacket();
    if (n <= 0) break;
    char buf[48];
    int len = beacon.read(buf, sizeof(buf) - 1);
    if (len <= 0) continue;
    buf[len] = 0;
    if (strncmp(buf, "MARBLEDOWNS ", 12) != 0) continue;
    int port = atoi(buf + 12);
    if (port <= 0 || port > 65535) continue;
    String url = "http://" + beacon.remoteIP().toString() + ":" + String(port);
    if (url != getBackendUrl()) {
      setBackendUrl(url);
      Serial.printf("# backend found at %s\n", url.c_str());
    }
  }
}

bool ensureWiFi() {
  if (WiFi.status() == WL_CONNECTED) return true;
  static uint32_t lastTry = 0;
  if (millis() - lastTry > 5000) {
    lastTry = millis();
    Serial.println("# WiFi down, reconnecting...");
    if (beaconListening) { beacon.stop(); beaconListening = false; }
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
  return false;
}

// returns true when the backend has the pass (or rejected it permanently); false = retry later
bool sendPass(const PassMsg& m) {
  char body[640];
  int n = snprintf(body, sizeof(body),
    "{\"raceId\":\"%s\",\"timestampMs\":%lu,\"passId\":\"%08lx-%lu\",\"readings\":[",
    m.raceId, (unsigned long)m.timestampMs, (unsigned long)bootId, (unsigned long)m.passNo);
  for (int i = 0; i < m.nReadings; i++) {
    const Reading& x = m.readings[i];
    n += snprintf(body + n, sizeof(body) - n,
      "%s{\"sensor\":\"%s\",\"r\":%u,\"g\":%u,\"b\":%u,\"c\":%u,\"saturated\":%s,\"gain\":%d,\"atimeMs\":%d}",
      i ? "," : "", m.sensorName[i], x.r, x.g, x.b, x.c, x.saturated ? "true" : "false", SENSOR_GAIN, ATIME_MS);
  }
  snprintf(body + n, sizeof(body) - n, "]}");

  HTTPClient http;
  http.setConnectTimeout(2000);
  http.setTimeout(3000);
  http.begin(getBackendUrl() + "/sensors/finish-pass");
  http.addHeader("X-Device-Key", DEVICE_KEY);
  http.addHeader("Content-Type", "application/json");
  int code = http.POST((uint8_t*)body, strlen(body));
  String resp = code > 0 ? http.getString() : "";
  http.end();
  if (code >= 200 && code < 300) {
    sentPasses++;
    Serial.printf("# pass %lu sent (t=%lu ms) -> %s\n", (unsigned long)m.passNo, (unsigned long)m.timestampMs, resp.c_str());
    return true;
  }
  if (code >= 400 && code < 500) {   // backend refused (e.g. race not found) - retrying won't help
    Serial.printf("# pass %lu rejected %d: %s\n", (unsigned long)m.passNo, code, resp.c_str());
    return true;
  }
  Serial.printf("# pass %lu send failed (%d), will retry\n", (unsigned long)m.passNo, code);
  return false;
}

void pollActiveRace() {
  HTTPClient http;
  http.setConnectTimeout(2000);
  http.setTimeout(3000);
  http.begin(getBackendUrl() + "/hardware/active-race");
  if (http.GET() == 200) {
    String resp = http.getString();
    String id = "";
    int idx = resp.indexOf("\"raceId\":\"");
    if (idx >= 0) {
      int start = idx + 10, end = resp.indexOf("\"", start);
      if (end > start) id = resp.substring(start, end);
    }
    if (id != getRaceId()) {
      setRaceId(id);
      Serial.println(id.length() ? "Active race: " + id : "No active race");
    }
  }
  http.end();
}

void confirmCommand(int id) {
  HTTPClient http;
  http.setConnectTimeout(2000);
  http.setTimeout(3000);
  http.begin(getBackendUrl() + "/hardware/" + String(id) + "/confirm");
  http.addHeader("X-Device-Key", DEVICE_KEY);
  http.addHeader("Content-Type", "application/json");
  http.POST("{}");
  http.end();
}

void pollCommands() {
  HTTPClient http;
  http.setConnectTimeout(2000);
  http.setTimeout(3000);
  http.begin(getBackendUrl() + "/hardware/pending");
  http.addHeader("X-Device-Key", DEVICE_KEY);
  if (http.GET() != 200) { http.end(); return; }
  String resp = http.getString();
  http.end();
  int from = 0;
  while (true) {
    int objStart = resp.indexOf('{', from);
    if (objStart < 0) break;
    int objEnd = resp.indexOf('}', objStart);
    if (objEnd < 0) break;
    String obj = resp.substring(objStart, objEnd + 1);
    from = objEnd + 1;
    int ci = obj.indexOf("\"command\":\"");
    int ii = obj.indexOf("\"id\":");
    if (ci < 0 || ii < 0) continue;
    String cmd = obj.substring(ci + 11, obj.indexOf('"', ci + 11));
    int id = obj.substring(ii + 5).toInt();
    Serial.printf("CMD #%d: %s\n", id, cmd.c_str());
    if (cmd == "DROP_GATE") requestOpen(0);          // start gate
    else if (cmd == "OPEN_DOOR") requestOpen(1);     // finish gate (closes itself after GATE_OPEN_MS)
    else Serial.println("  (nothing to do for this command; acknowledged)");
    if (id > 0) confirmCommand(id);
  }
}

void networkTask(void*) {
  uint32_t lastRacePoll = 0, lastCmdPoll = 0, failStreak = 0, nextTry = 0;
  for (;;) {
    if (ensureWiFi()) {
      checkBeacon();
      uint32_t now = millis();
      PassMsg m;
      // deliver queued passes first, oldest first; keep them if the backend is unreachable
      while (now >= nextTry && xQueuePeek(passQueue, &m, 0) == pdTRUE) {
        if (sendPass(m)) { xQueueReceive(passQueue, &m, 0); failStreak = 0; }
        else { failStreak++; nextTry = millis() + min<uint32_t>(200 * failStreak, 2000); break; }
      }
      if (now - lastRacePoll >= 2000) { lastRacePoll = now; pollActiveRace(); }
      if (now - lastCmdPoll >= 500)   { lastCmdPoll = now;  pollCommands(); }
    }
    vTaskDelay(pdMS_TO_TICKS(20));
  }
}

// ---------------------------------------------------------------- setup / serial
void printStatus() {
  Serial.println("---- status ----");
  Serial.printf("race: %s\n", getRaceId().length() ? getRaceId().c_str() : "(none)");
  Serial.printf("wifi: %s  ip: %s\n", WiFi.status() == WL_CONNECTED ? "connected" : "DOWN", WiFi.localIP().toString().c_str());
  Serial.printf("backend: %s\n", getBackendUrl().c_str());
  for (int i = 0; i < 2; i++) Serial.printf("gate %s (GPIO %d): %s\n", gates[i].name, gates[i].pin, gates[i].isOpen ? "OPEN" : "closed");
  for (int i = 0; i < 2; i++)
    Serial.printf("sensor %s: %s  baseline %.0f\n", sensors[i].name, sensors[i].ok ? "OK" : "not found", sensors[i].baseline);
  Serial.printf("detect mode: %s\n", DETECT_MODE == DETECT_THRESHOLD ? "THRESHOLD" : DETECT_MODE == DETECT_BASELINE ? "BASELINE" : "BEAM");
  Serial.printf("passes: %lu seen, %lu sent, %lu dropped, %u queued\n", (unsigned long)passCount,
                (unsigned long)sentPasses, (unsigned long)droppedPasses, (unsigned)uxQueueMessagesWaiting(passQueue));
}

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\n=== Marble Downs Track Controller v5.1 ===");
  bootId = esp_random();

  Wire.begin(SENSOR_A_SDA, SENSOR_A_SCL, 400000);
  Wire1.begin(SENSOR_B_SDA, SENSOR_B_SCL, 400000);
  for (int i = 0; i < 2; i++) {
    sensors[i].ok = initSensor(sensors[i]);
    Serial.printf("# sensor %s: %s\n", sensors[i].name, sensors[i].ok ? "OK (gain 1x, 24ms)" : "not found");
  }
  if (!sensors[0].ok && !sensors[1].ok) Serial.println("# ERROR: no color sensors found - check wiring");
#if DETECT_MODE == DETECT_BEAM
  pinMode(BEAM_PIN, INPUT_PULLUP);
#endif

  setBackendUrl(BACKEND_FALLBACK_URL);
  for (int i = 0; i < 2; i++) { gates[i].servo.attach(gates[i].pin); gates[i].servo.write(GATE_CLOSED_ANGLE); }
  Serial.println("# gates: start GPIO 13, finish GPIO 14 (closed)");

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);   // lower, steadier latency
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("# connecting WiFi");
  for (int i = 0; i < 30 && WiFi.status() != WL_CONNECTED; i++) { delay(500); Serial.print("."); }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) Serial.printf("# WiFi OK, ESP32 IP %s\n", WiFi.localIP().toString().c_str());
  else Serial.println("# WiFi not connected yet - will keep retrying");

  passQueue = xQueueCreate(16, sizeof(PassMsg));
  xTaskCreatePinnedToCore(sensorTask,  "sensors", 6144, nullptr, 3, nullptr, 1);
  xTaskCreatePinnedToCore(networkTask, "network", 8192, nullptr, 1, nullptr, 0);
  Serial.println("# ready. Commands: 1=start gate  2=finish gate  c=close both  s=status  r=raw stream");
}

void loop() {
  if (Serial.available()) {
    String line = Serial.readStringUntil('\n');
    line.trim();
    if (line == "1") requestOpen(0);
    else if (line == "2") requestOpen(1);
    else if (line == "c") { requestClose(0); requestClose(1); }
    else if (line == "s") printStatus();
    else if (line == "r") { rawStream = !rawStream; Serial.printf("# raw stream %s\n", rawStream ? "ON" : "OFF"); }
  }
  serviceGates();
  delay(20);
}
