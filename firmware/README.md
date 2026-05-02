# Track Controller Firmware

ESP32 Arduino sketch. Two TCS34725 color sensors (start/loading + finish), two servos, one DC motor. No IR beams anywhere.

## Flow

1. Backend creates a race in `LOADING` state
2. Elevator drops marbles one at a time into the loading chute
3. **Load sensor** reads each marble's color → backend assigns it to next lane (1, 2, 3, ... 8)
4. After 8th marble → race → `ARMED` → betting opens
5. Operator (or timer) drops the gate → marbles race
6. **Finish sensor** reads each marble as it passes the single finish chute → finish order recorded
7. After 8th marble → race → `FINISHED` → bets settle → door opens → elevator runs → loop

## Wiring

### Loading color sensor (Wire / default I²C)
| Pin | ESP32 |
|-----|-------|
| VIN | 3.3V  |
| GND | GND   |
| SDA | GPIO 21 |
| SCL | GPIO 22 |

### Finish color sensor (Wire1 / secondary I²C)
| Pin | ESP32 |
|-----|-------|
| VIN | 3.3V  |
| GND | GND   |
| SDA | GPIO 16 |
| SCL | GPIO 17 |

Both sensors are same model (address 0x29). They work because each lives on its own I²C bus — the ESP32 has two hardware controllers. No multiplexer needed.

### Servos
| Device        | Pin     |
|---------------|---------|
| Start gate    | GPIO 13 |
| Release door  | GPIO 15 |

### Elevator motor (L298N H-bridge)
| L298N        | ESP32   |
|--------------|---------|
| ENA / PWM    | GPIO 23 |
| IN1 (dir)    | GPIO 32 |
| IN2          | GND     |
| 12V supply   | external wall wart |
| Motor out    | motor leads |

### Power
- **5V 3A** → ESP32 5V pin, both servos, color sensor LEDs
- **12V** → L298N motor supply only
- All grounds tied together

## Sensor placement

**Load sensor:** mount under or beside the loading chute, right where marbles drop from the elevator into the lanes. Each marble passes over it one at a time before sliding into its lane.

**Finish sensor:** mount under the finish chute — the single narrow track where all marbles funnel after free-rolling. Marbles pass over it single-file in finish order.

Both sensors should be in matte-black enclosures with only a small window facing the marble. The TCS34725 has a built-in white LED that illuminates the marble from below — consistent lighting regardless of the room.

## Installation

1. Arduino IDE → Preferences → Additional Boards Manager URLs:
   `https://raw.githubusercontent.com/espressif/arduino-esp32/gh-pages/package_esp32_index.json`
2. Tools → Board Manager → install "esp32" by Espressif
3. Library Manager → install:
   - Adafruit TCS34725
   - ESP32Servo
   - ArduinoJson
4. Edit the sketch top section:
   - `WIFI_SSID`, `WIFI_PASSWORD`
   - `BACKEND_URL` (e.g. `http://192.168.1.100:3000`)
5. Board → "ESP32 Dev Module" → Upload

## Calibration (one-time, for every marble color)

The backend has a `/marbles/:id/calibrate` endpoint. You'll want to run this for each of your 8 marbles once.

Easiest way: place the marble over the LOAD sensor, watch the Serial Monitor at 115200 baud for the R/G/B/C readout, then POST it:

```bash
# Get marble list
curl http://BACKEND/marbles

# For each marble (substitute its id and the reading you saw)
curl -X POST http://BACKEND/marbles/<id>/calibrate \
  -H "Content-Type: application/json" \
  -d '{"r": 250, "g": 40, "b": 30, "clear": 1200}'
```

A calibration UI will make this one-click — that's the next build.

## Tuning

- `PRESENT_CLEAR` / `GONE_CLEAR`: hysteresis thresholds. Start with the defaults, watch the serial output of the clear channel while racing a marble, adjust so the thresholds bracket "empty" and "marble over sensor."
- `DEBOUNCE_MS`: minimum gap between two consecutive marble detections on the same sensor. 40ms works for most designs; increase if marbles sometimes double-trigger.
- Elevator `delay(6000)` in `executeCommand` → set this to however long your lift actually takes plus a small buffer.

## Troubleshooting

- **"Load sensor NOT FOUND" / "Finish sensor NOT FOUND"**: wiring issue. I²C scanner sketch will confirm which bus each sensor is reachable on.
- **Readings are always zero**: sensor's built-in LED is off. It should default to on at power-up; check the small LED indicator on the board.
- **Colors matched incorrectly**: add more distinct marble colors, or recalibrate under current lighting.
- **Two marbles at once confuse the finish sensor**: taper the finish chute narrower. Only one marble should fit side-by-side.
