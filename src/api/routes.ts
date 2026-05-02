import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { raceService } from '../race/service';
import { betService } from '../bets/service';
import { computeOdds } from '../odds/engine';
import { config } from '../config';
import { wsHub } from './ws';

const CellSchema = z.object({ lane: z.number().int().min(1), position: z.number().int().min(1) });
const H2HPairSchema = z.object({ winnerLane: z.number().int().min(1), loserLane: z.number().int().min(1) });
const TotalsSchema = z.object({
  kind: z.enum(['race_time', 'margin']),
  side: z.enum(['over', 'under']),
  thresholdMs: z.number().int().min(0),
  decimalOdds: z.number().positive().optional(),
});
const SelectionSchema = z.object({
  cells: z.array(CellSchema).default([]),
  h2h: z.array(H2HPairSchema).optional(),
  totals: z.array(TotalsSchema).optional(),
}).refine(s => s.cells.length > 0 || (s.h2h && s.h2h.length > 0) || (s.totals && s.totals.length > 0), {
  message: 'Selection must have at least one cell, h2h pair, or totals bet',
});

function buildGrid(race: Awaited<ReturnType<typeof raceService.getRace>>) {
  const grid: Record<string, number> = {};
  if (!race) return grid;
  for (let lane = 1; lane <= config.numLanes; lane++) {
    for (let position = 1; position <= config.numLanes; position++) {
      const odds = computeOdds({ marbles: race.marbles, selection: { cells: [{ lane, position }] } });
      grid[`${lane}:${position}`] = odds.trueProbability;
    }
  }
  return grid;
}

export async function registerRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    reply.header('Access-Control-Allow-Headers', 'Content-Type');
  });
  app.options('*', async (_req, reply) => reply.code(204).send());

  app.get('/races/:id/stream', { websocket: true }, (socket, req) => {
    const { id } = req.params as any;
    wsHub.subscribe(socket as any, id);
    raceService.getRace(id).then(race => {
      if (race) {
        (socket as any).send(JSON.stringify({ event: 'race.snapshot', raceId: id, payload: race, ts: Date.now() }));
        (socket as any).send(JSON.stringify({ event: 'odds.update', raceId: id, payload: { grid: buildGrid(race) }, ts: Date.now() }));
      }
    });
  });

  app.post('/races', async (req) => {
    const body = z.object({
      marbles: z.array(z.object({
        name: z.string(),
        lane: z.number().int().min(1).max(config.numLanes),
        baseProbability: z.number().min(0).max(1).optional(),
      })).length(config.numLanes),
    }).parse(req.body);
    const equal = 1 / config.numLanes;
    const marbles = body.marbles.map(m => ({ ...m, baseProbability: m.baseProbability ?? equal }));
    return raceService.createRace(marbles);
  });

  app.get('/races/:id', async (req, reply) => {
    const { id } = req.params as any;
    const race = await raceService.getRace(id);
    if (!race) return reply.code(404).send({ error: 'not found' });
    return race;
  });

  app.post('/races/:id/odds', async (req, reply) => {
    const { id } = req.params as any;
    const selection = SelectionSchema.parse(req.body);
    const race = await raceService.getRace(id);
    if (!race) return reply.code(404).send({ error: 'not found' });
    return computeOdds({ marbles: race.marbles, selection });
  });

  app.get('/races/:id/grid-odds', async (req, reply) => {
    const { id } = req.params as any;
    const race = await raceService.getRace(id);
    if (!race) return reply.code(404).send({ error: 'not found' });
    return { raceId: id, grid: buildGrid(race) };
  });

  app.post('/races/:id/bets', async (req, reply) => {
    const { id } = req.params as any;
    const body = z.object({
      userId: z.string(),
      selection: SelectionSchema,
      stake: z.number().int().positive(),
    }).parse(req.body);
    try {
      return await betService.placeBet({ raceId: id, ...body });
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  app.post('/sensors/event', async (req) => {
    const body = z.object({
      raceId: z.string().uuid(),
      sensor: z.enum(['START', 'FINISH']),
      lane: z.number().int().min(1).max(config.numLanes),
      timestampMs: z.number().int().optional(),
    }).parse(req.body);
    const race = await raceService.onSensorEvent({
      raceId: body.raceId, sensor: body.sensor, lane: body.lane,
      timestampMs: body.timestampMs ?? Date.now(),
    });
    wsHub.broadcastRaceUpdate(race);
    return race;
  });

  // Loading-chute sensor: a marble was just dropped into the next lane.
  // Reads the color, matches to a known marble, assigns it to the next lane.
  app.post('/sensors/load-color', async (req, reply) => {
    const body = z.object({
      raceId: z.string().uuid(),
      r: z.number(), g: z.number(), b: z.number(), clear: z.number().optional(),
      timestampMs: z.number().int().optional(),
    }).parse(req.body);
    const { loadFingerprintsGlobal, matchColor } = await import('../sensors/color');
    const fps = await loadFingerprintsGlobal();
    const match = matchColor({ r: body.r, g: body.g, b: body.b }, fps);
    if (!match) {
      return reply.code(422).send({ error: 'No confident color match', reading: { r: body.r, g: body.g, b: body.b } });
    }
    try {
      const { lane, raceArmed } = await raceService.assignMarbleToNextLane(body.raceId, match.marbleId);
      const race = await raceService.getRace(body.raceId);
      if (race) {
        wsHub.broadcastRaceUpdate(race);
        if (raceArmed) wsHub.broadcastOddsUpdate(body.raceId, buildGrid(race));
      }
      return { assigned: { lane, marble: match.marbleName, marbleId: match.marbleId }, raceArmed, race };
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  // Create an empty race that will be filled by the loading sensor
  app.post('/races/empty', async () => {
    return raceService.createEmptyRace();
  });

  // Finish event with raw color reading - backend resolves which marble it was
  app.post('/sensors/finish-color', async (req, reply) => {
    const body = z.object({
      raceId: z.string().uuid(),
      finishLane: z.number().int().min(1).max(config.numLanes),
      r: z.number(), g: z.number(), b: z.number(), clear: z.number().optional(),
      timestampMs: z.number().int().optional(),
    }).parse(req.body);
    const { loadFingerprints, matchColor } = await import('../sensors/color');
    const fps = await loadFingerprints(body.raceId);
    const match = matchColor({ r: body.r, g: body.g, b: body.b }, fps);
    if (!match) {
      return reply.code(422).send({ error: 'No confident color match', reading: { r: body.r, g: body.g, b: body.b } });
    }
    // Look up the marble's starting lane for this race
    const { pool } = await import('../db/pool');
    const res = await pool.query(
      `SELECT lane FROM race_marbles WHERE race_id = $1 AND marble_id = $2`,
      [body.raceId, match.marbleId],
    );
    if (res.rows.length === 0) return reply.code(404).send({ error: 'Marble not in this race' });
    const startingLane = Number(res.rows[0].lane);
    const ts = body.timestampMs ?? Date.now();
    await raceService.onFinishByLane(body.raceId, startingLane, body.finishLane, ts);
    const race = await raceService.onSensorEvent({
      raceId: body.raceId, sensor: 'FINISH', lane: startingLane, timestampMs: ts,
    });
    wsHub.broadcastRaceUpdate(race);
    // If all 8 finished, auto-queue release sequence
    if (race.status === 'FINISHED') {
      const { hardwareService } = await import('../sensors/hardware');
      await hardwareService.enqueue(body.raceId, 'OPEN_DOOR');
      await hardwareService.enqueue(body.raceId, 'RUN_ELEVATOR');
      await hardwareService.enqueue(body.raceId, 'CLOSE_DOOR');
    }
    return { matched: match, startingLane, race };
  });

  // Calibration: capture an RGB reading and bind it to a marble
  app.post('/marbles/:id/calibrate', async (req, reply) => {
    const { id } = req.params as any;
    const body = z.object({
      r: z.number(), g: z.number(), b: z.number(), clear: z.number().default(0),
    }).parse(req.body);
    const { saveFingerprint } = await import('../sensors/color');
    await saveFingerprint(id, body.r, body.g, body.b, body.clear);
    return { ok: true };
  });

  app.get('/marbles', async () => {
    const { pool } = await import('../db/pool');
    const res = await pool.query(
      `SELECT m.id, m.name, cf.r, cf.g, cf.b, cf.updated_at AS calibrated_at
         FROM marbles m LEFT JOIN color_fingerprints cf ON cf.marble_id = m.id
        ORDER BY m.name`,
    );
    return res.rows;
  });

  // Hardware command queue - ESP32 long-polls this to receive actions
  app.get('/hardware/pending', async () => {
    const { hardwareService } = await import('../sensors/hardware');
    return hardwareService.claimPending();
  });

  app.post('/hardware/:id/confirm', async (req) => {
    const { id } = req.params as any;
    const { hardwareService } = await import('../sensors/hardware');
    await hardwareService.confirm(Number(id));
    return { ok: true };
  });

  // Manual override: drop the gate to start a race
  app.post('/races/:id/start', async (req) => {
    const { id } = req.params as any;
    const { hardwareService } = await import('../sensors/hardware');
    await hardwareService.enqueue(id, 'DROP_GATE');
    return { ok: true };
  });

  app.post('/races/:id/settle', async (req, reply) => {
    const { id } = req.params as any;
    try {
      const result = await betService.settleRace(id);
      const race = await raceService.getRace(id);
      if (race) wsHub.broadcastRaceUpdate(race);
      return result;
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  app.post('/races/:id/marbles/:lane/probability', async (req, reply) => {
    const { id, lane } = req.params as any;
    const body = z.object({ baseProbability: z.number().min(0).max(1) }).parse(req.body);
    const { pool } = await import('../db/pool');
    await pool.query(
      `UPDATE race_marbles SET base_probability = $1 WHERE race_id = $2 AND lane = $3`,
      [body.baseProbability, id, Number(lane)],
    );
    const race = await raceService.getRace(id);
    if (!race) return reply.code(404).send({ error: 'not found' });
    wsHub.broadcastRaceUpdate(race);
    wsHub.broadcastOddsUpdate(id, buildGrid(race));
    return race;
  });

  // ===== HISTORY / AUDIT =====
  app.get('/races/history', async (req) => {
    const q = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const { pool } = await import('../db/pool');
    const res = await pool.query(
      `SELECT r.id, r.status, r.created_at, r.started_at, r.finished_at, r.settled_at,
              r.finishing_order, r.house_edge,
              (SELECT COUNT(*) FROM bets WHERE race_id = r.id) AS bet_count,
              (SELECT COALESCE(SUM(stake), 0) FROM bets WHERE race_id = r.id) AS total_stake,
              (SELECT COALESCE(SUM(CASE WHEN status='WON' THEN potential_payout ELSE 0 END), 0)
                 FROM bets WHERE race_id = r.id) AS total_payout
         FROM races r
        ORDER BY r.created_at DESC
        LIMIT $1 OFFSET $2`,
      [q.limit, q.offset],
    );
    return res.rows;
  });

  app.get('/races/:id/detail', async (req, reply) => {
    const { id } = req.params as any;
    const { pool } = await import('../db/pool');
    const race = await raceService.getRace(id);
    if (!race) return reply.code(404).send({ error: 'not found' });
    const bets = await pool.query(
      `SELECT id, user_id, selection, stake, decimal_odds, potential_payout, status, placed_at, settled_at
         FROM bets WHERE race_id = $1 ORDER BY placed_at`, [id],
    );
    const events = await pool.query(
      `SELECT sensor, lane, timestamp_ms, received_at
         FROM sensor_events WHERE race_id = $1 ORDER BY timestamp_ms`, [id],
    );
    return { race, bets: bets.rows, events: events.rows };
  });

  app.get('/bets/history', async (req) => {
    const q = z.object({
      userId: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const { pool } = await import('../db/pool');
    const where = q.userId ? `WHERE user_id = $3` : ``;
    const params: any[] = [q.limit, q.offset];
    if (q.userId) params.push(q.userId);
    const res = await pool.query(
      `SELECT b.id, b.race_id, b.user_id, b.selection, b.stake, b.decimal_odds,
              b.potential_payout, b.status, b.placed_at, b.settled_at,
              r.finishing_order, r.status AS race_status
         FROM bets b JOIN races r ON r.id = b.race_id
         ${where}
        ORDER BY b.placed_at DESC
        LIMIT $1 OFFSET $2`,
      params,
    );
    return res.rows;
  });

  app.get('/ledger/:userId', async (req) => {
    const { userId } = req.params as any;
    const { pool } = await import('../db/pool');
    const res = await pool.query(
      `SELECT id, bet_id, kind, amount, created_at FROM ledger
        WHERE user_id = $1 ORDER BY created_at DESC LIMIT 500`,
      [userId],
    );
    const balance = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS balance FROM ledger WHERE user_id = $1`, [userId],
    );
    return { balance: Number(balance.rows[0].balance), entries: res.rows };
  });

  // ===== ACTIVE RACE TRACKING (for ESP32 polling) =====
  // Backend stores the "currently active" race so ESP32 can poll without UI involvement
  let activeRaceId: string | null = null;

  app.get('/hardware/active-race', async () => {
    return { raceId: activeRaceId };
  });

  app.post('/hardware/active-race', async (req, reply) => {
    const body = z.object({ raceId: z.string().uuid().nullable() }).parse(req.body);
    activeRaceId = body.raceId;
    return { raceId: activeRaceId };
  });

  // ===== CREATE RACE WITH EXPLICIT LANE ASSIGNMENTS =====
  // Used by admin UI: pick which marble goes in which lane, then start
  app.post('/races/with-lanes', async (req, reply) => {
    const body = z.object({
      lanes: z.array(z.object({
        lane: z.number().int().min(1).max(config.numLanes),
        marbleName: z.string(),
      })).length(config.numLanes),
    }).parse(req.body);

    const { pool } = await import('../db/pool');

    // Look up all marbles by name
    const marbleLookup = new Map<string, string>();
    for (const l of body.lanes) {
      const r = await pool.query(`SELECT id FROM marbles WHERE name = $1`, [l.marbleName]);
      if (r.rows.length === 0) {
        return reply.code(400).send({ error: `Marble "${l.marbleName}" not found. Run /marbles/seed first.` });
      }
      marbleLookup.set(l.marbleName, r.rows[0].id);
    }

    // Validate no duplicate marbles
    const seen = new Set<string>();
    for (const l of body.lanes) {
      if (seen.has(l.marbleName)) {
        return reply.code(400).send({ error: `Marble "${l.marbleName}" assigned to multiple lanes` });
      }
      seen.add(l.marbleName);
    }

    // Create race + lane assignments in one transaction
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const raceRes = await client.query(
        `INSERT INTO races (status, num_lanes, house_edge) VALUES ('ARMED', $1, $2) RETURNING id`,
        [config.numLanes, config.houseEdge],
      );
      const raceId = raceRes.rows[0].id as string;
      const equalProb = 1 / config.numLanes;
      for (const l of body.lanes) {
        await client.query(
          `INSERT INTO race_marbles (race_id, lane, marble_id, base_probability) VALUES ($1, $2, $3, $4)`,
          [raceId, l.lane, marbleLookup.get(l.marbleName), equalProb],
        );
      }
      await client.query('COMMIT');
      activeRaceId = raceId;
      const race = await raceService.getRace(raceId);
      if (race) wsHub.broadcastRaceUpdate(race);
      return race;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  // ===== USER STATS / LEADERBOARD =====
  app.get('/users/:userId/stats', async (req) => {
    const { userId } = req.params as any;
    const { pool } = await import('../db/pool');
    const res = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE kind = 'STAKE')   AS bets_placed,
         COUNT(*) FILTER (WHERE kind = 'PAYOUT')  AS bets_won,
         COALESCE(SUM(amount), 0) AS net_pnl,
         COALESCE(-SUM(amount) FILTER (WHERE kind = 'STAKE'), 0) AS total_staked,
         COALESCE(SUM(amount) FILTER (WHERE kind = 'PAYOUT'), 0) AS total_won
       FROM ledger WHERE user_id = $1`,
      [userId],
    );
    const row = res.rows[0];
    return {
      userId,
      betsPlaced: Number(row.bets_placed),
      betsWon: Number(row.bets_won),
      netPnl: Number(row.net_pnl),
      totalStaked: Number(row.total_staked),
      totalWon: Number(row.total_won),
    };
  });

  app.get('/leaderboard', async () => {
    const { pool } = await import('../db/pool');
    const res = await pool.query(
      `SELECT user_id,
              COUNT(*) FILTER (WHERE kind = 'STAKE')   AS bets_placed,
              COUNT(*) FILTER (WHERE kind = 'PAYOUT')  AS bets_won,
              COALESCE(SUM(amount), 0) AS net_pnl
         FROM ledger
        GROUP BY user_id
        ORDER BY net_pnl DESC`
    );
    return res.rows.map(r => ({
      userId: r.user_id,
      betsPlaced: Number(r.bets_placed),
      betsWon: Number(r.bets_won),
      netPnl: Number(r.net_pnl),
    }));
  });

  app.get('/health', async () => ({ ok: true }));
}
