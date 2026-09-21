# Phase 1 — Race controller + settlement (tested)

## Bugs found in the code on disk, and fixed
| # | Bug | Proven by | Fix |
|---|-----|-----------|-----|
| 1 | `/start` only queued the gate; race stayed ARMED, so **bets were accepted during the race** | live repro | `/start` locks betting (ARMED->STARTED) *before* queuing DROP_GATE |
| 2 | Bet check and insert weren't locked — a bet could slip in as the race started | forced-interleaving test | race row is share-locked for the whole bet; start waits for in-flight bets, later bets are rejected |
| 3 | FORCE FINISH invented an order for missing marbles (by lane number) **and paid it out** | live repro | now VOIDS + refunds; new `/races/:id/manual-result` for results confirmed on video |
| 4 | Settlement not atomic: concurrent settles paid 10x | mutation test | locked, idempotent settle; DB unique guard on (bet, ledger kind) |
| 5 | No void/refund path at all | code | `/races/:id/void`, auto-void on timeout and on finish-before-start |
| 6 | Min-odds clamp raised short odds -> **bettor +EV** (found a 1.0125 EV H2H bet) | property test | short-odds bets rejected instead of clamped up |
| 7 | Totals legs silently ignored (priced & settled as if absent) | repro | rejected with "Totals markets are not open yet" |
| 8 | Active race ID in memory — lost on restart | test | stored in DB (`app_state`) |
| 9 | `/users/:id/bets` crashed (race_number column missing) | HTTP 500 repro | column added |
| 10 | Pricing and settlement had two separate copies of the win logic | — | settlement now calls the engine's matcher (one source of truth) |
| 11 | Late/duplicate finish reads re-ran settlement and re-queued the release door | test | only the read that completes the race settles/releases |

## Race lifecycle
LOADING -> ARMED (betting open) -> STARTED -> FINISHED -> SETTLED, and any of those (before SETTLED) -> VOIDED with full refunds.
Auto-void: finish seen before start; STARTED longer than RACE_TIMEOUT_MS (default 180000).

## New endpoints
- `POST /races/:id/void` `{ "reason": "..." }`
- `POST /races/:id/manual-result` `{ "order": [3,1,6,2,5,4] }` — every lane exactly once, only while STARTED
- `GET /api/race/current` — stream overlay feed

## Tests
- `npm run test:pure` — no database: pricing/settlement agreement over every finish order, house-never-+EV, state machine, 5,000-race ledger sim
- `npm run test:db` — real Postgres, uses a separate `<db>_test` database (your data untouched)
- `npm test` — everything
