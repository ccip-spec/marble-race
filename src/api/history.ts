import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from '../db/pool';

/**
 * Admin / history endpoints. Read-only queries over the race ledger.
 *
 * These return the raw record of what happened: every race, every bet, every
 * sensor event, every payout. For a real product this is what regulators and
 * operators will need — auditable and queryable.
 */
export async function registerHistoryRoutes(app: FastifyInstance) {
  // List races with summary info
  app.get('/history/races', async (req) => {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
      status: z.string().optional(),
    }).parse(req.query);

    const params: any[] = [query.limit, query.offset];
    let whereClause = '';
    if (query.status) {
      whereClause = `WHERE status = $3`;
      params.push(query.status);
    }

    const res = await pool.query(
      `SELECT r.id, r.status, r.num_lanes, r.house_edge, r.created_at,
              r.started_at, r.finished_at, r.settled_at, r.finishing_order,
              (SELECT COUNT(*) FROM bets b WHERE b.race_id = r.id) AS bet_count,
              (SELECT COALESCE(SUM(b.stake), 0) FROM bets b WHERE b.race_id = r.id) AS total_staked,
              (SELECT COALESCE(SUM(b.potential_payout), 0) FROM bets b
                 WHERE b.race_id = r.id AND b.status = 'WON') AS total_paid_out,
              EXTRACT(EPOCH FROM (r.finished_at - r.started_at)) * 1000 AS duration_ms
         FROM races r
         ${whereClause}
         ORDER BY r.created_at DESC
         LIMIT $1 OFFSET $2`,
      params,
    );
    return { races: res.rows };
  });

  // Full detail on a single race: marbles, finish order, bets, sensor events
  app.get('/history/races/:id', async (req, reply) => {
    const { id } = req.params as any;
    const raceRes = await pool.query(`SELECT * FROM races WHERE id = $1`, [id]);
    if (raceRes.rows.length === 0) return reply.code(404).send({ error: 'not found' });
    const race = raceRes.rows[0];

    const marbles = await pool.query(
      `SELECT rm.lane, rm.base_probability, m.id AS marble_id, m.name
         FROM race_marbles rm JOIN marbles m ON m.id = rm.marble_id
        WHERE rm.race_id = $1 ORDER BY rm.lane`,
      [id],
    );
    const bets = await pool.query(
      `SELECT id, user_id, selection, stake, decimal_odds, potential_payout,
              status, placed_at, settled_at
         FROM bets WHERE race_id = $1 ORDER BY placed_at`,
      [id],
    );
    const events = await pool.query(
      `SELECT sensor, lane, timestamp_ms FROM sensor_events
        WHERE race_id = $1 ORDER BY timestamp_ms ASC`,
      [id],
    );

    // Compute finish times per lane from sensor events
    const finishTimes: { lane: number; timestampMs: number }[] = [];
    const seen = new Set<number>();
    for (const ev of events.rows) {
      if (ev.sensor === 'FINISH' && !seen.has(ev.lane)) {
        seen.add(ev.lane);
        finishTimes.push({ lane: Number(ev.lane), timestampMs: Number(ev.timestamp_ms) });
      }
    }
    const startTimes: { lane: number; timestampMs: number }[] = events.rows
      .filter((e: any) => e.sensor === 'START')
      .map((e: any) => ({ lane: Number(e.lane), timestampMs: Number(e.timestamp_ms) }));

    return {
      race,
      marbles: marbles.rows,
      bets: bets.rows,
      sensorEvents: events.rows,
      startTimes,
      finishTimes,
    };
  });

  // User-scoped bet history
  app.get('/history/users/:userId/bets', async (req) => {
    const { userId } = req.params as any;
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }).parse(req.query);
    const res = await pool.query(
      `SELECT b.*, r.status AS race_status, r.finishing_order
         FROM bets b JOIN races r ON r.id = b.race_id
        WHERE b.user_id = $1
        ORDER BY b.placed_at DESC LIMIT $2`,
      [userId, query.limit],
    );
    return { bets: res.rows };
  });

  // User balance from ledger
  app.get('/history/users/:userId/balance', async (req) => {
    const { userId } = req.params as any;
    const res = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS balance,
              COUNT(*) FILTER (WHERE kind = 'STAKE')   AS bets_placed,
              COUNT(*) FILTER (WHERE kind = 'PAYOUT')  AS bets_won,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'STAKE'), 0)  AS total_staked,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'PAYOUT'), 0) AS total_paid
         FROM ledger WHERE user_id = $1`,
      [userId],
    );
    return res.rows[0];
  });

  // Aggregate stats across all races (operator dashboard)
  app.get('/history/stats', async () => {
    const res = await pool.query(
      `SELECT
         COUNT(DISTINCT r.id) FILTER (WHERE r.status = 'SETTLED') AS races_completed,
         COUNT(DISTINCT b.id) AS bets_total,
         COUNT(DISTINCT b.id) FILTER (WHERE b.status = 'WON') AS bets_won,
         COALESCE(SUM(b.stake), 0) AS total_staked,
         COALESCE(SUM(b.potential_payout) FILTER (WHERE b.status = 'WON'), 0) AS total_paid_out
       FROM races r LEFT JOIN bets b ON b.race_id = r.id`,
    );
    const row = res.rows[0];
    const staked = Number(row.total_staked);
    const paid = Number(row.total_paid_out);
    return {
      racesCompleted: Number(row.races_completed),
      betsTotal: Number(row.bets_total),
      betsWon: Number(row.bets_won),
      totalStaked: staked,
      totalPaidOut: paid,
      houseProfit: staked - paid,
      realizedHoldPct: staked > 0 ? ((staked - paid) / staked) * 100 : null,
    };
  });

  // Per-lane win-rate over the last N settled races (for calibration)
  app.get('/history/lane-stats', async (req) => {
    const query = z.object({ lastN: z.coerce.number().int().min(10).max(1000).default(100) }).parse(req.query);
    const res = await pool.query(
      `WITH recent AS (
         SELECT finishing_order FROM races
          WHERE status = 'SETTLED' AND finishing_order IS NOT NULL
          ORDER BY finished_at DESC LIMIT $1
       ),
       unnested AS (
         SELECT finishing_order[i] AS lane, i AS position
           FROM recent, generate_series(1, array_length(finishing_order, 1)) AS i
       )
       SELECT lane, position, COUNT(*) AS count
         FROM unnested GROUP BY lane, position ORDER BY lane, position`,
      [query.lastN],
    );
    return { windowSize: query.lastN, byLaneAndPosition: res.rows };
  });
}
