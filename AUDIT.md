# Marble Downs — System Audit (after Phase 2 build)

Status key: BLOCKER = must fix before racing that lineup · MUST = before anyone else bets · TEST = verify on the track · LATER

## A. Blockers for your likely lineup (White, Black, Light Green, Light Blue, Orange, Red)
1. **Black can't be detected yet.** At 1x gain Black reads ~40, below the detection level. Run the empty-chute / Black test
   (v5 has it built in: type `r` in Serial Monitor), then set DETECT_MODE to BASELINE or add a $2 IR break-beam.
2. **Black has no 1x calibration.** Its only samples were taken at 16x and are excluded. Needs a 100-roll session at 1x.
3. **All calibration must be redone on the finished track.** The current model came from the bench setup. Mounting distance,
   angle, the chute walls and stream lighting all shift readings. Recalibrate every race marble with the sensors in their final
   position, under the lights you'll stream with. The side sensor needs its own session (it is ignored until calibrated).
4. **Flash v5.1 firmware.** v4 uses the wrong pins (26/25) and wrong gain (4x); with v4 every race is held for review by design.
5. ~~Network~~ **DONE.** Firewall rule added (port 3000). The backend now announces itself on the network and firmware
   v5.1 follows it, so a new PC address from the router no longer breaks anything (10.0.0.143 kept as fallback).
6. **Start procedure:** betting locks only when you press Start. If marbles are released before Start, the first finish
   read voids the race (safe, but wasted). Rule: press Start, then release — or let the servo release them.

## B. Must-have before other people bet (even play money)
7. ~~Admin UI gaps~~ **DONE.** `/admin` page: active race + status, "under review" banner with the reason, manual result
   entry, void with a required reason, calibration warnings.
8. **Security: admin password and device key DONE; user login still open.** Set `ADMIN_PASSWORD` and `DEVICE_KEY` in `.env`
   (empty = unprotected; the server warns at startup). Admin password: `/admin` and every action that changes a race. Device
   key: the ESP32's sensor/hardware calls (`X-Device-Key` header; must match `DEVICE_KEY` in the v5.1 firmware).
   Still open: anyone can bet as any user name (no user login), and there is no HTTPS or lockout after wrong guesses,
   so keep it on your home network until those are added.
9. **Remote access:** the backend is on your PC. Friends on your WiFi can use your PC's LAN address; anyone else needs a tunnel.
10. **Play-money bankroll:** no balance check — a user can bet without limit and go negative.
11. **Stream spoiler:** the betting UI shows the result before viewers see it on the delayed stream. Add a reveal delay (Phase 4).
12. **Backups:** the database lives in the `marble-postgres` Docker container. Confirm it uses a volume and add a nightly backup.

## C. Verify on the track (Phase 3: 50 races, no betting)
13. **Touching marbles:** two marbles crossing touching may register as one pass -> race ends one pass short -> voids at 3 min.
    Safe, but costs races. Measure; fix with a chute that spaces marbles or a low-mounted IR beam.
14. **Stuck marble:** held on the sensor >1.5 s produces repeated passes -> race held for review. Safe.
15. **Power:** a servo on the ESP32's supply can brown it out mid-race (lost reads -> void). Use a separate 5V for the servo,
    grounds joined.
16. **WiFi drop mid-race:** v5 queues up to 16 reads and retries; race resolves when WiFi returns; if down > 3 min it voids.
17. **Gate command loss:** if the command reply is lost the gate doesn't open -> race voids at 3 min. Rare; safe.

## D. Later
18. Totals markets stay off until Phase 5 timing data. Finish times on the overlay use server arrival time (+-0.1-0.2 s).
19. Odds assume equal marbles until 200+ races of results show otherwise.
20. Dark Green not calibrated. Automatic loading endpoint disabled (manual lanes).
21. Three copies of the backend exist in Downloads. Commit and push the real one (`marble-race-backend\marble-race`) to GitHub
    and archive the others so nobody edits the wrong copy.

## Safety net that already holds (tested)
- A race never auto-pays on a doubtful read: it is held for review (manual result from video) or voided with full refunds.
- Held when: a read doesn't match its marble, the finish order isn't decisive, a marble isn't calibrated, a read came from
  the wrong sensor settings, a marble not in the race crosses, an extra/missing pass, or a sensor dropout.
- Races under review wait 15 min for a manual result, then auto-void. Unresolved races void after 3 min.
