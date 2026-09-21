# Phase 2 — Color classifier + v5 firmware

## Classifier (backend)
- New per-marble model (color shape + brightness) + race-level rule (each marble finishes exactly once).
- Tested on 747 real held-out reads: 99.87% per read; 0 wrong finish orders in 3,000 simulated races; ~1.4% held for review.
- Old fingerprints scored 52% on current data and are no longer used for finishes.
- Each marble crossing = a "finish pass" (raw readings stored). Order resolved when all marbles have crossed.
- Held for review (never auto-paid) on any doubtful read; manual result or auto-void after 15 min.
- Per-sensor models: side sensor readings are ignored until the side sensor is calibrated.
- Reads must carry the gain they were taken at; wrong settings -> review. Legacy v4 endpoint tagged 4x -> review.
- Firmware retries recognized (passId) — never counted as an extra marble.

## Commands
- `npm run fit-colors -- <samples.ndjson>` rebuilds `src/sensors/color-model.json` (1x / 24 ms by default).
- `GET /classifier/status` lists calibrated marbles. Race creation returns `calibrationWarnings`.

## Firmware v5 (compiled against ESP32 core 2.0.17 and 3.0.7, all 3 detection modes, 0 warnings)
- Sensor loop on its own core, never blocked by WiFi. Finish time = arrival time.
- Bottom sensor SDA 27/SCL 26 (matches calibration), side sensor SDA 21/SCL 22, gate servo GPIO 13.
- Gain 1x / 24 ms (matches calibration). Skips saturated frames.
- Serial: g/c gate, s status, r raw stream (for the Black test). Prints ROLL/ROLLB lines for calibration.

## Calibration tool (marble-calibrate.js)
- 9 marbles; records sensor (bottom/side), gain and integration time on every sample (read from the firmware's boot line).
- samples.ndjson corrected: Green->Light Green, Blue->Light Blue, old Black session tagged 16x (excluded from 1x model).
