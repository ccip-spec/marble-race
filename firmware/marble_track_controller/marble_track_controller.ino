/*
 * Marble Downs — Track Controller (ESP32)
 *
 * Hardware:
 *   - 1× TCS34725 color sensor at LOADING chute (start)
 *     -> Reads each marble as it drops into a lane
 *     -> Bus: Wire  (default, SDA=21 SCL=22)
 *   - 1× TCS34725 color sensor at FINISH chute
 *     -> Reads marbles as they pass the end in order
 *     -> Bus: Wire1 (custom,  SDA=16 SCL=17)
 *   - 1× servo for start gate (GPIO 13)
 *   - 1× servo for release door (GPIO 15)
 *   - 1× DC motor + L298N H-bridge for elevator (EN=23, DIR=32)
 *
 * Both TCS34725 boards share I2C address 0x29, so they MUST be on separate
 * buses. The ESP32's two hardware I²C controllers make this trivial.
 *
 * Libraries (Arduino Library Manager):
 *   Adafruit TCS34725, ESP32Servo, ArduinoJson
 */

#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <Adafruit_TCS34725.h>
#include <ESP32Servo.h>
#include <ArduinoJson.h>

// ============ CONFIG ============
const char* WIFI_SSID     = "YOUR_WIFI";
const char* WIFI_PASSWORD = "YOUR_PASSWORD";
const char* BACKEND_URL   = "http://192.168.1.100:3000";

String CURRENT_RACE_ID = "";

// Pins
const int LOAD_SDA  = 21;  // Wire (default I2C bus)
const int LOAD_SCL  = 22;
const int FIN_SDA   = 16;  // Wire1 (custom I2C bus)
const int FIN_SCL   = 17;

const int GATE_SERVO_PIN   = 13;
const int DOOR_SERVO_PIN   = 15;
const int ELEVATOR_EN_PIN  = 23;
const int ELEVATOR_DIR_PIN = 32;

// Detection tuning (calibrate by observing raw readings)
const uint16_t PRESENT_CLEAR = 600;  // "marble is over the sensor" threshold
const uint16_t GONE_CLEAR    = 400;  // "marble has left" threshold (hysteresis)
const uint32_t DEBOUNCE_MS   = 40;

const int NUM_LANES = 8;

// ============ STATE ============
Servo gateServo;
Servo doorServo;

Adafruit_TCS34725 loadSensor   = Adafruit_TCS34725(TCS34725_INTEGRATIONTIME_24MS, TCS34725_GAIN_4X);
Adafruit_TCS34725 finishSensor = Adafruit_TCS34725(TCS34725_INTEGRATIONTIME_24MS, TCS34725_GAIN_4X);

bool     loadPresent    = false;
uint32_t lastLoadAt     = 0;
int      marblesLoaded  = 0;

bool     finishPresent   = false;
uint32_t lastFinishAt    = 0;
int      marblesFinished = 0;

unsigned long lastCommandPoll = 0;
const unsigned long COMMAND_POLL_INTERVAL_MS = 500;

// ============ WIFI ============
void connectWifi() {
  Serial.print("Wi-Fi");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  while (WiFi.status() != WL_CONNECTED) { delay(400); Serial.print("."); }
  Serial.print(" IP="); Serial.println(WiFi.localIP());
}

// ============ SENSOR POLLING ============

// Read color from a specific sensor on a specific bus.
void readColor(Adafruit_TCS34725& sensor, TwoWire& bus, uint16_t& r, uint16_t& g, uint16_t& b, uint16_t& c) {
  // Adafruit_TCS34725 uses the global Wire by default; switching buses requires
  // either the dual-bus-aware fork of the lib OR manual I2C transactions.
  // Here we do manual reads to stay portable. Integration time drives data-ready.
  (void)sensor; // unused; we issue raw reads below
  bus.beginTransmission(0x29);
  bus.write(0x80 | 0x14);  // command + CDATAL (clear low)
  bus.endTransmission();
  bus.requestFrom(0x29, 8);
  if (bus.available() < 8) { r=g=b=c=0; return; }
  uint16_t cl = bus.read() | (bus.read() << 8);
  uint16_t rd = bus.read() | (bus.read() << 8);
  uint16_t gr = bus.read() | (bus.read() << 8);
  uint16_t bl = bus.read() | (bus.read() << 8);
  c = cl; r = rd; g = gr; b = bl;
}

// Power on & configure a TCS34725 on a given bus.
bool initSensorOnBus(TwoWire& bus) {
  bus.beginTransmission(0x29);
  bus.write(0x80 | 0x12);  // ID register
  bus.endTransmission();
  bus.requestFrom(0x29, 1);
  if (bus.available() < 1) return false;
  uint8_t id = bus.read();
  if (id != 0x44 && id != 0x4D && id != 0x10) return false;  // known TCS3472x IDs
  // Enable (PON + AEN)
  bus.beginTransmission(0x29);
  bus.write(0x80 | 0x00);
  bus.write(0x03);  // PON=1, AEN=1
  bus.endTransmission();
  // Integration time (0xF6 = 24ms)
  bus.beginTransmission(0x29);
  bus.write(0x80 | 0x01);
  bus.write(0xF6);
  bus.endTransmission();
  // Gain = 4x
  bus.beginTransmission(0x29);
  bus.write(0x80 | 0x0F);
  bus.write(0x01);
  bus.endTransmission();
  return true;
}

// ============ LOADING ============
void pollLoadSensor() {
  if (CURRENT_RACE_ID == "" || marblesLoaded >= NUM_LANES) return;
  uint16_t r, g, b, c;
  readColor(loadSensor, Wire, r, g, b, c);

  if (!loadPresent && c >= PRESENT_CLEAR) {
    if (millis() - lastLoadAt < DEBOUNCE_MS) return;
    loadPresent = true;
    lastLoadAt  = millis();
    Serial.printf("LOAD r=%u g=%u b=%u c=%u\n", r, g, b, c);
    postLoadColor(r, g, b, c);
    marblesLoaded++;
  } else if (loadPresent && c <= GONE_CLEAR) {
    loadPresent = false;
  }
}

// ============ FINISHING ============
void pollFinishSensor() {
  if (CURRENT_RACE_ID == "" || marblesFinished >= NUM_LANES) return;
  uint16_t r, g, b, c;
  readColor(finishSensor, Wire1, r, g, b, c);

  if (!finishPresent && c >= PRESENT_CLEAR) {
    if (millis() - lastFinishAt < DEBOUNCE_MS) return;
    finishPresent = true;
    lastFinishAt  = millis();
    Serial.printf("FINISH r=%u g=%u b=%u c=%u\n", r, g, b, c);
    postFinishColor(r, g, b, c);
    marblesFinished++;
  } else if (finishPresent && c <= GONE_CLEAR) {
    finishPresent = false;
  }
}

void resetRaceState() {
  loadPresent = finishPresent = false;
  marblesLoaded = marblesFinished = 0;
  lastLoadAt = lastFinishAt = 0;
}

// ============ HTTP ============
void postLoadColor(uint16_t r, uint16_t g, uint16_t b, uint16_t c) {
  HTTPClient http;
  http.begin(String(BACKEND_URL) + "/sensors/load-color");
  http.addHeader("Content-Type", "application/json");
  StaticJsonDocument<256> doc;
  doc["raceId"] = CURRENT_RACE_ID;
  doc["r"] = r; doc["g"] = g; doc["b"] = b; doc["clear"] = c;
  doc["timestampMs"] = (long long)millis();
  String body; serializeJson(doc, body);
  int code = http.POST(body);
  Serial.printf("  /sensors/load-color -> %d\n", code);
  http.end();
}

void postFinishColor(uint16_t r, uint16_t g, uint16_t b, uint16_t c) {
  HTTPClient http;
  http.begin(String(BACKEND_URL) + "/sensors/finish-color");
  http.addHeader("Content-Type", "application/json");
  StaticJsonDocument<256> doc;
  doc["raceId"]     = CURRENT_RACE_ID;
  doc["finishLane"] = 1;  // single chute
  doc["r"] = r; doc["g"] = g; doc["b"] = b; doc["clear"] = c;
  doc["timestampMs"] = (long long)millis();
  String body; serializeJson(doc, body);
  int code = http.POST(body);
  Serial.printf("  /sensors/finish-color -> %d\n", code);
  http.end();
}

// ============ HARDWARE COMMAND QUEUE ============
void pollCommands() {
  if (millis() - lastCommandPoll < COMMAND_POLL_INTERVAL_MS) return;
  lastCommandPoll = millis();

  HTTPClient http;
  http.begin(String(BACKEND_URL) + "/hardware/pending");
  int code = http.GET();
  if (code != 200) { http.end(); return; }
  String payload = http.getString();
  http.end();

  StaticJsonDocument<1024> doc;
  if (deserializeJson(doc, payload)) return;

  for (JsonObject cmd : doc.as<JsonArray>()) {
    int id = cmd["id"];
    const char* command = cmd["command"];
    const char* raceId  = cmd["raceId"];
    Serial.printf("CMD %d: %s (race=%s)\n", id, command, raceId ? raceId : "none");
    executeCommand(command);
    confirmCommand(id);
    if (raceId) CURRENT_RACE_ID = String(raceId);
  }
}

void executeCommand(const char* cmd) {
  if (strcmp(cmd, "DROP_GATE") == 0) {
    gateServo.write(90);      // release
    delay(300);
    gateServo.write(0);       // re-arm
  } else if (strcmp(cmd, "OPEN_DOOR") == 0) {
    doorServo.write(90);
  } else if (strcmp(cmd, "RUN_ELEVATOR") == 0) {
    digitalWrite(ELEVATOR_DIR_PIN, HIGH);
    digitalWrite(ELEVATOR_EN_PIN, HIGH);
    delay(6000);              // tune to actual lift time
    digitalWrite(ELEVATOR_EN_PIN, LOW);
  } else if (strcmp(cmd, "CLOSE_DOOR") == 0) {
    doorServo.write(0);
  } else if (strcmp(cmd, "RESET_RACE") == 0) {
    resetRaceState();
  }
}

void confirmCommand(int id) {
  HTTPClient http;
  http.begin(String(BACKEND_URL) + "/hardware/" + String(id) + "/confirm");
  http.POST("");
  http.end();
}

// ============ SETUP / LOOP ============
void setup() {
  Serial.begin(115200);
  delay(200);

  Wire.begin(LOAD_SDA, LOAD_SCL);
  Wire1.begin(FIN_SDA, FIN_SCL);

  if (initSensorOnBus(Wire))  Serial.println("Load sensor:   OK"); else Serial.println("Load sensor:   NOT FOUND");
  if (initSensorOnBus(Wire1)) Serial.println("Finish sensor: OK"); else Serial.println("Finish sensor: NOT FOUND");

  gateServo.attach(GATE_SERVO_PIN);  gateServo.write(0);
  doorServo.attach(DOOR_SERVO_PIN);  doorServo.write(0);
  pinMode(ELEVATOR_EN_PIN, OUTPUT);  digitalWrite(ELEVATOR_EN_PIN, LOW);
  pinMode(ELEVATOR_DIR_PIN, OUTPUT); digitalWrite(ELEVATOR_DIR_PIN, LOW);

  connectWifi();
  Serial.println("Ready.");
}

void loop() {
  pollLoadSensor();
  pollFinishSensor();
  pollCommands();
  delay(5);
}
