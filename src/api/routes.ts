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

async function calibrationWarnings(names: string[]): Promise<string[]> {
  const { getColorModel } = await import('../sensors/model');
  const { isCalibrated } = await import('../sensors/classifier');
  const model = getColorModel();
  return names.filter(n => !isCalibrated(model, n))
    .map(n => `${n} has no color calibration — races with it will be held for review at the finish`);
}

export async function registerRoutes(app: FastifyInstance) {
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Password, X-Device-Key');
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
    const race = await raceService.createRace(marbles);
    await raceService.setActiveRaceId(race.id);
    return { ...race, calibrationWarnings: await calibrationWarnings(race.marbles.map(m => m.name)) };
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
    const ts = body.timestampMs ?? Date.now();
    const { race } = body.sensor === 'START'
      ? await raceService.recordStart(body.raceId, body.lane, ts)
      : await raceService.recordFinish(body.raceId, body.lane, ts);
    wsHub.broadcastRaceUpdate(race);
    return race;
  });

  // Loading-chute sensor: a marble was just dropped into the next lane.
  // Reads the color, matches to a known marble, assigns it to the next lane.
  app.post('/sensors/load-color', async (_req, reply) => {
    // Disabled: it used the old fingerprint matcher (52% accurate on current calibration data).
    // Lanes are assigned manually via /races/with-lanes. Re-enable on the new classifier if an
    // automatic loading chute is built.
    return reply.code(410).send({ error: 'Automatic loading is disabled. Assign lanes with /races/with-lanes.' });
  });

  // Create an empty race that will be filled by the loading sensor
  app.post('/races/empty', async () => {
    const race = await raceService.createEmptyRace();
    await raceService.setActiveRaceId(race.id);
    return race;
  });

  // ===== FINISH PASSES (v5 firmware) =====
  // One marble crossed the finish. readings = one per sensor (e.g. bottom + side).
  // Identity is resolved for the whole race once every marble has crossed.
  const ReadingSchema = z.object({
    sensor: z.string().max(20).optional(),
    r: z.number().int().min(0), g: z.number().int().min(0), b: z.number().int().min(0), c: z.number().int().min(0),
    saturated: z.boolean().optional(),
    gain: z.number().optional(),
    atimeMs: z.number().optional(),
  });
  const finishPassHandler = async (raceId: string, timestampMs: number, readings: z.infer<typeof ReadingSchema>[], passId?: string) => {
    const result = await raceService.recordFinishPass(raceId, timestampMs, readings, passId);
    wsHub.broadcastRaceUpdate(result.race);
    // finish gate release is queued by settlement/void itself (exactly once per race)
    return {
      status: result.race.status,
      heldForReview: result.heldForReview,
      reviewReason: result.race.reviewReason ?? null,
      voided: result.voided,
      duplicate: !!result.duplicate,
      finishingOrder: result.race.finishingOrder ?? [],
    };
  };

  app.post('/sensors/finish-pass', async (req, reply) => {
    const body = z.object({
      raceId: z.string().uuid(),
      timestampMs: z.number().int().min(0),
      passId: z.string().max(64).optional(),
      readings: z.array(ReadingSchema).min(1).max(4),
    }).parse(req.body);
    try {
      return await finishPassHandler(body.raceId, body.timestampMs, body.readings, body.passId);
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  // Legacy v4 firmware endpoint. v4 runs its sensor at 4x gain, which doesn't match the
  // 1x calibration, so these reads are tagged 4x and any race using them is held for
  // review instead of settling on a wrong identification. Upgrade the ESP32 to v5.
  app.post('/sensors/finish-color', async (req, reply) => {
    const body = z.object({
      raceId: z.string().uuid(),
      finishLane: z.number().int().optional(),
      r: z.number(), g: z.number(), b: z.number(), clear: z.number().optional(),
      timestampMs: z.number().int().optional(),
    }).parse(req.body);
    try {
      return await finishPassHandler(body.raceId, body.timestampMs ?? Date.now(), [{
        sensor: 'v4', r: Math.round(body.r), g: Math.round(body.g), b: Math.round(body.b),
        c: Math.round(body.clear ?? body.r + body.g + body.b), gain: 4, atimeMs: 24,
      }]);
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  // Which marbles the color model can identify, and at what sensor settings
  app.get('/classifier/status', async () => {
    const { getColorModel } = await import('../sensors/model');
    const m = getColorModel();
    return {
      settings: m.settings, trainedAt: m.trainedAt, aliases: m.aliases,
      marbles: Object.entries(m.marbles).map(([name, st]) => ({ name, samples: st.n })),
    };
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
  app.post('/races/:id/start', async (req, reply) => {
    const { id } = req.params as any;
    try {
      // Betting closes BEFORE the gate command is queued
      const started = await raceService.startRace(id);
      if (!started) {
        const race = await raceService.getRace(id);
        return reply.code(400).send({ error: `Race not ready to start (status: ${race?.status})` });
      }
      const { hardwareService } = await import('../sensors/hardware');
      await hardwareService.enqueue(id, 'DROP_GATE');
      const race = await raceService.getRace(id);
      if (race) wsHub.broadcastRaceUpdate(race);
      return { ok: true, status: race?.status };
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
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

  // Force-finish (legacy button) now VOIDS the race and refunds every bet.
  // Padding missing lanes into an invented order and paying on it was unsafe.
  // If the result is clear on video, use /races/:id/manual-result instead.
  app.post('/races/:id/force-finish', async (req, reply) => {
    const { id } = req.params as any;
    try {
      const result = await betService.voidRace(id, 'Operator force-finish (sensor miss)');
      const race = await raceService.getRace(id);
      if (race) wsHub.broadcastRaceUpdate(race);
      return { ...race, voidResult: result };
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  app.post('/races/:id/void', async (req, reply) => {
    const { id } = req.params as any;
    const body = z.object({ reason: z.string().min(1).default('Operator void') }).parse(req.body ?? {});
    try {
      const result = await betService.voidRace(id, body.reason);
      const race = await raceService.getRace(id);
      if (race) wsHub.broadcastRaceUpdate(race);
      return { race, ...result };
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  // Steward's decision: full finish order entered by the operator from video
  app.post('/races/:id/manual-result', async (req, reply) => {
    const { id } = req.params as any;
    const body = z.object({ order: z.array(z.number().int().min(1)) }).parse(req.body);
    try {
      const race = await raceService.manualResult(id, body.order);
      wsHub.broadcastRaceUpdate(race);
      return race;
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  // Stream overlay feed (OBS browser source polls this)
  app.get('/api/race/current', async () => raceService.overlayView());

  app.post('/races/:id/marbles/:lane/probability', async (req, reply) => {
    const { id, lane } = req.params as any;
    const body = z.object({ baseProbability: z.number().min(0).max(1) }).parse(req.body);
    const current = await raceService.getRace(id);
    if (!current) return reply.code(404).send({ error: 'not found' });
    if (!['LOADING', 'ARMED', 'IDLE'].includes(current.status)) {
      return reply.code(400).send({ error: `Cannot change probabilities (status: ${current.status})` });
    }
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
  app.get('/hardware/active-race', async () => {
    return { raceId: await raceService.getActiveRaceId() };
  });

  app.post('/hardware/active-race', async (req) => {
    const body = z.object({ raceId: z.string().uuid().nullable() }).parse(req.body);
    await raceService.setActiveRaceId(body.raceId);
    return { raceId: body.raceId };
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
      await raceService.setActiveRaceId(raceId);
      const race = await raceService.getRace(raceId);
      if (race) wsHub.broadcastRaceUpdate(race);
      return race && { ...race, calibrationWarnings: await calibrationWarnings(race.marbles.map(m => m.name)) };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  // ===== USER STATS / LEADERBOARD =====
  app.get('/admin/stats', async () => {
    const { pool } = await import('../db/pool');
    // House P&L is the inverse of total user P&L on settled bets:
    // house earns when users lose (stakes kept), loses when users win (payout > stake).
    // House P&L = -1 * sum of users' net_pnl on settled bets.
    const res = await pool.query(
      `SELECT
         COALESCE(-SUM(l.amount) FILTER (
           WHERE l.bet_id IS NULL OR b.status IN ('WON','LOST','VOIDED')
         ), 0) AS house_pnl,
         COUNT(DISTINCT l.user_id) FILTER (WHERE l.kind = 'STAKE') AS unique_users,
         COUNT(*) FILTER (WHERE l.kind = 'STAKE') AS total_bets,
         COUNT(*) FILTER (WHERE l.kind = 'STAKE' AND b.status = 'OPEN') AS open_bets,
         COALESCE(-SUM(l.amount) FILTER (WHERE l.kind = 'STAKE'), 0) AS total_staked,
         COALESCE(SUM(l.amount) FILTER (WHERE l.kind = 'PAYOUT'), 0) AS total_paid_out
       FROM ledger l
       LEFT JOIN bets b ON b.id = l.bet_id`
    );
    const row = res.rows[0];
    return {
      housePnl: Number(row.house_pnl),
      uniqueUsers: Number(row.unique_users),
      totalBets: Number(row.total_bets),
      openBets: Number(row.open_bets),
      totalStaked: Number(row.total_staked),
      totalPaidOut: Number(row.total_paid_out),
    };
  });

  app.get('/users/:userId/stats', async (req) => {
    const { userId } = req.params as any;
    const { pool } = await import('../db/pool');
    // P&L only includes SETTLED bets (WON or LOST). OPEN bets' stakes are excluded
    // until the bet settles.
    const res = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE kind = 'STAKE')   AS bets_placed,
         COUNT(*) FILTER (WHERE kind = 'PAYOUT')  AS bets_won,
         COALESCE(SUM(l.amount) FILTER (
           WHERE l.bet_id IS NULL OR b.status IN ('WON','LOST','VOIDED')
         ), 0) AS net_pnl,
         COALESCE(-SUM(l.amount) FILTER (WHERE l.kind = 'STAKE'), 0) AS total_staked,
         COALESCE(SUM(l.amount) FILTER (WHERE l.kind = 'PAYOUT'), 0) AS total_won,
         COUNT(*) FILTER (WHERE l.kind = 'STAKE' AND b.status = 'OPEN') AS bets_open,
         COALESCE(-SUM(l.amount) FILTER (WHERE l.kind = 'STAKE' AND b.status = 'OPEN'), 0) AS staked_open
       FROM ledger l
       LEFT JOIN bets b ON b.id = l.bet_id
       WHERE l.user_id = $1`,
      [userId],
    );
    const row = res.rows[0];
    return {
      userId,
      betsPlaced: Number(row.bets_placed),
      betsWon: Number(row.bets_won),
      betsOpen: Number(row.bets_open),
      netPnl: Number(row.net_pnl),
      totalStaked: Number(row.total_staked),
      totalWon: Number(row.total_won),
      stakedOpen: Number(row.staked_open),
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

  // ===== ADMIN: ALL BETS IN A RACE =====
  app.get('/races/:id/all-bets', async (req, reply) => {
    const { id } = req.params as any;
    const { pool } = await import('../db/pool');
    const race = await raceService.getRace(id);
    if (!race) return reply.code(404).send({ error: 'not found' });
    const bets = await pool.query(
      `SELECT id, user_id, selection, stake, decimal_odds, potential_payout, status, placed_at, settled_at
         FROM bets WHERE race_id = $1 ORDER BY placed_at DESC`, [id],
    );
    const events = await pool.query(
      `SELECT sensor, lane, timestamp_ms, received_at
         FROM sensor_events WHERE race_id = $1 ORDER BY timestamp_ms`, [id],
    );
    return {
      race,
      bets: bets.rows.map(b => ({
        id: b.id,
        userId: b.user_id,
        selection: b.selection,
        stake: Number(b.stake),
        decimalOdds: Number(b.decimal_odds),
        potentialPayout: Number(b.potential_payout),
        status: b.status,
        placedAt: new Date(b.placed_at).getTime(),
        settledAt: b.settled_at ? new Date(b.settled_at).getTime() : null,
      })),
      events: events.rows,
      totals: {
        totalStake: bets.rows.reduce((s, b) => s + Number(b.stake), 0),
        totalPayout: bets.rows.filter(b => b.status === 'WON').reduce((s, b) => s + Number(b.potential_payout), 0),
        betCount: bets.rows.length,
        userCount: new Set(bets.rows.map(b => b.user_id)).size,
      },
    };
  });

  // ===== USER: MY BET HISTORY =====
  app.get('/users/:userId/bets', async (req) => {
    const { userId } = req.params as any;
    const { pool } = await import('../db/pool');
    const res = await pool.query(
      `SELECT b.id, b.race_id, b.selection, b.stake, b.decimal_odds,
              b.potential_payout, b.status, b.placed_at, b.settled_at,
              r.race_number, r.status AS race_status, r.finishing_order
         FROM bets b JOIN races r ON r.id = b.race_id
        WHERE b.user_id = $1
        ORDER BY b.placed_at DESC LIMIT 100`,
      [userId],
    );
    return res.rows.map(b => ({
      id: b.id,
      raceId: b.race_id,
      raceNumber: b.race_number,
      selection: b.selection,
      stake: Number(b.stake),
      decimalOdds: Number(b.decimal_odds),
      potentialPayout: Number(b.potential_payout),
      status: b.status,
      placedAt: new Date(b.placed_at).getTime(),
      settledAt: b.settled_at ? new Date(b.settled_at).getTime() : null,
      raceStatus: b.race_status,
      finishingOrder: b.finishing_order,
    }));
  });

  app.get('/health', async () => ({ ok: true }));
}
