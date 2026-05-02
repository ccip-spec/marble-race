# Marble Race Backend

Fixed-odds betting backend for an 8-lane marble racing track with start/finish sensors.

## Architecture

```
[Start sensor] ─┐
                ├─► POST /sensors/event ─► RaceService ─► Postgres
[Finish sensor]─┘                              │
                                               ├─► Odds engine (Plackett-Luce)
User UI  ◄─► REST API  ◄─────────────────► BetService ─► Ledger
```

**Components**
- `src/odds/engine.ts` — probability calc for arbitrary grid selections. Plackett-Luce model, validated against exact combinatorial results. 16 passing tests.
- `src/bets/settlement.ts` — evaluates winners against finish order.
- `src/race/service.ts` — race state machine: `IDLE → ARMED → STARTED → FINISHED → SETTLED`.
- `src/bets/service.ts` — bet placement + atomic settlement with ledger.
- `src/api/routes.ts` — HTTP endpoints.

## Bet grid semantics

Each cell = (lane, finishPosition). A selection is a set of cells. Rules:
- Cells sharing a position = **OR** (any of these lanes finishes Nth)
- Cells across different positions = **AND**
- Same lane in 2+ positions = invalid (impossible combo, rejected)

Examples for an 8-lane race with equal base probabilities:
| Selection                                                | True probability | Decimal odds (no edge) |
| -------------------------------------------------------- | ---------------: | ---------------------: |
| lane 1 → 1st                                             |              1/8 |                   8.00 |
| lane 1 **or** lane 2 → 1st                               |              2/8 |                   4.00 |
| lane 1 → 1st **AND** lane 2 → 2nd (exacta)               |        1/(8·7) ≈ |                  56.00 |
| lane 1/2/3 → 1st/2nd/3rd exact (trifecta)                |      1/(8·7·6) ≈ |                 336.00 |
| (lane 1 or 2) → 1st **AND** (lane 3 or 4) → 2nd          |          4/(8·7) |                  14.00 |

## Running locally

```bash
cp .env.example .env
# Spin up postgres + redis however you like (docker-compose recommended later)
npm install
npm run migrate
npm run dev
```

Run tests:
```bash
npx tsx src/odds/engine.test.ts
npx tsx src/bets/settlement.test.ts
```

## API

| Method | Path                          | Purpose                                 |
| ------ | ----------------------------- | --------------------------------------- |
| POST   | `/races`                      | Create race with 8 marbles              |
| GET    | `/races/:id`                  | Race state                              |
| POST   | `/races/:id/odds`             | Preview odds for a proposed selection   |
| GET    | `/races/:id/grid-odds`        | Full 8×8 straight-up odds grid          |
| POST   | `/races/:id/bets`             | Place a bet                             |
| POST   | `/sensors/event`              | Ingest sensor hit (start or finish)     |
| POST   | `/races/:id/settle`           | Settle all open bets                    |

Sample bet:
```json
POST /races/:id/bets
{
  "userId": "u_123",
  "stake": 1000,
  "selection": {
    "cells": [
      { "lane": 1, "position": 1 },
      { "lane": 2, "position": 2 },
      { "lane": 3, "position": 3 }
    ]
  }
}
```

## Config

All via env: `NUM_LANES`, `HOUSE_EDGE`, `MIN_DECIMAL_ODDS`, `MAX_DECIMAL_ODDS`. House edge is applied as `implied = true * (1 + edge)`.

## Next steps

1. **Sensor hardware** — TBD. Likely candidates: IR break-beam sensors (cheap, lane-per-beam) or a HuskyLens / Pixy2 camera doing lane detection at start and ranked crossing at finish. Pick after testing.
2. **WebSocket push** — broadcast race state + live odds on sensor events (scaffolded but not wired; use `@fastify/websocket`).
3. **Admin UI** — probability overrides per marble, house edge tuning, manual race voiding.
4. **Historical calibration** — once races accumulate, back out empirical win-by-lane frequencies and offer "data-driven" probability mode.
5. **Risk limits** — max stake per bet, max exposure per race, circuit breaker if book is too lopsided.
