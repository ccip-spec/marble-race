import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { Marble, Race, RaceStatus } from '../types';
import { config } from '../config';
import { isValidFinishOrder } from '../bets/settlement';
import { ColorReading, provisionalLane, resolveRace, Resolution } from '../sensors/classifier';
import { getColorModel } from '../sensors/model';

/**
 * Race lifecycle (the ONLY legal moves):
 *
 *   LOADING/IDLE -> ARMED -> STARTED -> FINISHED -> SETTLED
 *        \            \         \          \
 *         +----------- +---------+----------+--> VOIDED (bets refunded)
 *
 * Betting is open ONLY in ARMED. Every transition is a single conditional
 * UPDATE (... WHERE status = ANY(allowed)), so two callers racing each other
 * can never both move the same race.
 */
export const TRANSITIONS: Record<RaceStatus, RaceStatus[]> = {
  IDLE: ['ARMED', 'VOIDED'],
  LOADING: ['ARMED', 'VOIDED'],
  ARMED: ['STARTED', 'VOIDED'],
  STARTED: ['FINISHED', 'VOIDED'],
  FINISHED: ['SETTLED', 'VOIDED'],
  SETTLED: [],
  VOIDED: [],
  RELEASING: [],
  RETURNING: [],
};

export function canTransition(from: RaceStatus, to: RaceStatus): boolean {
  return (TRANSITIONS[from] ?? []).includes(to);
}

function sourcesFor(to: RaceStatus): RaceStatus[] {
  return (Object.keys(TRANSITIONS) as RaceStatus[]).filter(s => TRANSITIONS[s].includes(to));
}

type Q = Pick<PoolClient, 'query'>;

export interface OverlayView {
  raceId: string | null;
  raceNumber: number | null;
  status: 'idle' | 'racing' | 'review' | 'finished' | 'void';
  elapsed: number;
  marbles: { color: string; name: string; place: number | null; time: number | null }[];
}

export class RaceService {
  /** Atomic status change. Returns true only for the caller that actually moved the race. */
  async transition(raceId: string, to: RaceStatus, db: Q = pool, extraSet = '', extraParams: any[] = []): Promise<boolean> {
    const stamp = to === 'STARTED' ? ', started_at = NOW()'
                : to === 'FINISHED' ? ', finished_at = NOW()'
                : to === 'SETTLED' ? ', settled_at = NOW()'
                : '';
    const res = await db.query(
      `UPDATE races SET status = $1${stamp}${extraSet}
        WHERE id = $2 AND status = ANY($3::text[]) RETURNING id`,
      [to, raceId, sourcesFor(to), ...extraParams],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async createEmptyRace(): Promise<Race> {
    const res = await pool.query(
      `INSERT INTO races (status, num_lanes, house_edge) VALUES ('LOADING', $1, $2) RETURNING id`,
      [config.numLanes, config.houseEdge],
    );
    return (await this.getRace(res.rows[0].id))!;
  }

  /** Loading sensor: assign next lane. At the last lane the race arms (betting opens). */
  async assignMarbleToNextLane(raceId: string, marbleId: string): Promise<{ lane: number; raceArmed: boolean }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(`SELECT status FROM races WHERE id = $1 FOR UPDATE`, [raceId]);
      if (r.rows.length === 0) throw new Error('Race not found');
      if (r.rows[0].status !== 'LOADING') throw new Error(`Race not loading (status: ${r.rows[0].status})`);
      const countRes = await client.query(`SELECT COUNT(*) AS c FROM race_marbles WHERE race_id = $1`, [raceId]);
      const alreadyLoaded = Number(countRes.rows[0].c);
      if (alreadyLoaded >= config.numLanes) throw new Error('All lanes already filled');
      const dup = await client.query(`SELECT 1 FROM race_marbles WHERE race_id = $1 AND marble_id = $2`, [raceId, marbleId]);
      if (dup.rows.length > 0) throw new Error('Marble already loaded in this race');
      const lane = alreadyLoaded + 1;
      await client.query(
        `INSERT INTO race_marbles (race_id, lane, marble_id, base_probability) VALUES ($1, $2, $3, $4)`,
        [raceId, lane, marbleId, 1 / config.numLanes],
      );
      let raceArmed = false;
      if (lane === config.numLanes) raceArmed = await this.transition(raceId, 'ARMED', client);
      await client.query('COMMIT');
      return { lane, raceArmed };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /** Create a race with marbles pre-assigned to lanes. Starts ARMED (betting open). */
  async createRace(marbles: Omit<Marble, 'id'>[]): Promise<Race> {
    if (marbles.length !== config.numLanes) throw new Error(`Expected ${config.numLanes} marbles, got ${marbles.length}`);
    const lanes = new Set(marbles.map(m => m.lane));
    if (lanes.size !== config.numLanes) throw new Error('Duplicate or missing lane assignments');
    const names = new Set(marbles.map(m => m.name));
    if (names.size !== marbles.length) throw new Error('Same marble assigned to more than one lane');
    const total = marbles.reduce((s, m) => s + m.baseProbability, 0);
    if (total <= 0) throw new Error('Invalid probabilities');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const raceRes = await client.query(
        `INSERT INTO races (status, num_lanes, house_edge) VALUES ('ARMED', $1, $2) RETURNING id`,
        [config.numLanes, config.houseEdge],
      );
      const raceId = raceRes.rows[0].id as string;
      for (const m of marbles) {
        const found = await client.query(`SELECT id FROM marbles WHERE name = $1`, [m.name]);
        const marbleId = found.rows.length > 0
          ? found.rows[0].id
          : (await client.query(`INSERT INTO marbles (name, base_probability) VALUES ($1, $2) RETURNING id`,
              [m.name, m.baseProbability])).rows[0].id;
        await client.query(
          `INSERT INTO race_marbles (race_id, lane, marble_id, base_probability) VALUES ($1, $2, $3, $4)`,
          [raceId, m.lane, marbleId, m.baseProbability / total],
        );
      }
      await client.query('COMMIT');
      return (await this.getRace(raceId))!;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async getRace(raceId: string, db: Q = pool): Promise<Race | null> {
    const r = await db.query(`SELECT * FROM races WHERE id = $1`, [raceId]);
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    const mRes = await db.query(
      `SELECT rm.lane, rm.base_probability, m.id, m.name
         FROM race_marbles rm JOIN marbles m ON m.id = rm.marble_id
        WHERE rm.race_id = $1 ORDER BY rm.lane`,
      [raceId],
    );
    return {
      id: row.id,
      raceNumber: row.race_number != null ? Number(row.race_number) : undefined,
      status: row.status as RaceStatus,
      voidReason: row.void_reason ?? undefined,
      reviewReason: row.review_reason ?? undefined,
      resultSource: row.result_source ?? undefined,
      marbles: mRes.rows.map(x => ({ id: x.id, name: x.name, lane: x.lane, baseProbability: Number(x.base_probability) })),
      startedAt: row.started_at ? new Date(row.started_at).getTime() : undefined,
      finishedAt: row.finished_at ? new Date(row.finished_at).getTime() : undefined,
      finishingOrder: row.finishing_order ?? undefined,
    };
  }

  /**
   * Lock betting and start the race. Called when the operator drops the gate
   * (or a START signal arrives). Returns false if the race wasn't ARMED.
   */
  async startRace(raceId: string): Promise<boolean> {
    const race = await this.getRace(raceId);
    if (!race) throw new Error('Race not found');
    if (race.marbles.length !== config.numLanes) throw new Error(`Race has ${race.marbles.length}/${config.numLanes} marbles loaded`);
    return this.transition(raceId, 'STARTED');
  }

  async recordStart(raceId: string, lane: number, timestampMs: number): Promise<{ race: Race; started: boolean }> {
    await pool.query(
      `INSERT INTO sensor_events (race_id, sensor, lane, timestamp_ms) VALUES ($1, 'START', $2, $3)`,
      [raceId, lane, timestampMs],
    );
    const race = await this.getRace(raceId);
    if (!race) throw new Error('Race not found');
    let started = false;
    if (race.status === 'ARMED') started = await this.startRace(raceId);
    return { race: (await this.getRace(raceId))!, started };
  }

  /**
   * A marble crossed the finish. `lane` = the marble's STARTING lane.
   * - Always logged (audit trail).
   * - Before start (ARMED): the race ran without being locked -> VOID. Bettors
   *   could otherwise bet after seeing marbles move.
   * - Only STARTED races build a finish order. Duplicate reads of the same
   *   marble are ignored. Events after FINISHED are ignored.
   * - Exactly one caller wins the STARTED -> FINISHED move; only that caller settles.
   */
  async recordFinish(raceId: string, lane: number, timestampMs: number, finishLane?: number):
    Promise<{ race: Race; justFinished: boolean; voided: boolean }> {
    const race = await this.getRace(raceId);
    if (!race) throw new Error('Race not found');

    await pool.query(
      `INSERT INTO sensor_events (race_id, sensor, lane, timestamp_ms) VALUES ($1, 'FINISH', $2, $3)`,
      [raceId, lane, timestampMs],
    );
    if (finishLane != null) {
      await pool.query(
        `INSERT INTO sensor_events (race_id, sensor, lane, timestamp_ms) VALUES ($1, 'FINISH_LANE', $2, $3)`,
        [raceId, finishLane, timestampMs],
      );
    }

    if (race.status === 'ARMED') {
      const { betService } = await import('../bets/service');
      await betService.voidRace(raceId, 'Finish detected before race was started');
      return { race: (await this.getRace(raceId))!, justFinished: false, voided: true };
    }
    if (race.status !== 'STARTED') return { race, justFinished: false, voided: false };

    const raceLanes = new Set(race.marbles.map(m => m.lane));
    const ev = await pool.query(
      `SELECT lane FROM sensor_events WHERE race_id = $1 AND sensor = 'FINISH' ORDER BY timestamp_ms ASC, id ASC`,
      [raceId],
    );
    const order: number[] = [];
    for (const row of ev.rows) {
      const l = Number(row.lane);
      if (raceLanes.has(l) && !order.includes(l)) order.push(l);
    }

    let justFinished = false;
    if (order.length === race.marbles.length) {
      justFinished = await this.transition(
        raceId, 'FINISHED', pool, `, finishing_order = $4, result_source = 'SENSOR'`, [order],
      );
      if (justFinished) {
        const { betService } = await import('../bets/service');
        try { await betService.settleRace(raceId); }
        catch (err) { console.error('Auto-settle failed (race stays FINISHED; retry /settle):', err); }
      }
    } else {
      await pool.query(`UPDATE races SET finishing_order = $1 WHERE id = $2 AND status = 'STARTED'`, [order, raceId]);
    }
    return { race: (await this.getRace(raceId))!, justFinished, voided: false };
  }

  /**
   * A marble crossed the finish sensors. `readings` = one per sensor (bottom, side).
   * Raw readings are always stored. The marble's identity is NOT decided per pass:
   * when the Nth pass arrives the classifier assigns all N passes to the N marbles
   * at once (each marble exactly once) and either settles or holds for review.
   * The race row is locked for the whole step, so simultaneous passes can't double-resolve.
   */
  async recordFinishPass(raceId: string, timestampMs: number, readings: ColorReading[], devicePassId?: string):
    Promise<{ race: Race; justFinished: boolean; voided: boolean; heldForReview: boolean; duplicate?: boolean; resolution?: Resolution }> {
    const model = getColorModel();
    let justFinished = false, voidBeforeStart = false, heldForReview = false;
    let resolution: Resolution | undefined;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query(`SELECT status FROM races WHERE id = $1 FOR UPDATE`, [raceId]);
      if (lock.rows.length === 0) throw new Error('Race not found');
      const status = lock.rows[0].status as RaceStatus;
      const race = (await this.getRace(raceId, client))!;
      const marbles = race.marbles.map(m => ({ lane: m.lane, name: m.name }));
      const prov = marbles.length ? provisionalLane(model, { readings }, marbles) : null;
      const ins = await client.query(
        `INSERT INTO finish_passes (race_id, timestamp_ms, readings, provisional_lane, device_pass_id)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
        [raceId, timestampMs, JSON.stringify(readings), prov, devicePassId ?? null],
      );
      if (ins.rows.length === 0) {
        // Same pass re-sent by the firmware (its first POST landed but the reply was lost)
        await client.query('COMMIT');
        return { race: (await this.getRace(raceId))!, justFinished: false, voided: false, heldForReview: !!race.reviewReason, duplicate: true };
      }

      if (status === 'ARMED') voidBeforeStart = true;
      else if (status === 'STARTED') {
        const pr = await client.query(
          `SELECT id, readings, provisional_lane FROM finish_passes WHERE race_id = $1 ORDER BY timestamp_ms ASC, id ASC`,
          [raceId],
        );
        const N = marbles.length;
        // live provisional order for the UI/overlay (display only, never settled on)
        const provOrder: number[] = [];
        for (const row of pr.rows) {
          const l = row.provisional_lane;
          if (l != null && !provOrder.includes(l)) provOrder.push(l);
        }
        await client.query(`UPDATE races SET finishing_order = $1 WHERE id = $2`, [provOrder, raceId]);

        if (pr.rows.length === N) {
          resolution = resolveRace(model, pr.rows.map(r => ({ readings: r.readings })), marbles);
          const audit = JSON.stringify({ margin: resolution.margin, maxD2: resolution.maxD2, ok: resolution.ok });
          if (resolution.ok) {
            for (let i = 0; i < pr.rows.length; i++) {
              await client.query(`UPDATE finish_passes SET final_lane = $1 WHERE id = $2`, [resolution.laneByPass[i], pr.rows[i].id]);
            }
            justFinished = await this.transition(raceId, 'FINISHED', client,
              `, finishing_order = $4, result_source = 'SENSOR', review_reason = NULL, resolution = $5`,
              [resolution.laneByPass, audit]);
          } else {
            heldForReview = true;
            await client.query(`UPDATE races SET review_reason = $1, resolution = $2 WHERE id = $3`,
              [resolution.reviewReason, audit, raceId]);
          }
        } else if (pr.rows.length > N) {
          heldForReview = true;
          await client.query(`UPDATE races SET review_reason = $1 WHERE id = $2`,
            [`Extra finish pass: ${pr.rows.length} passes for ${N} marbles`, raceId]);
        }
      }
      // any other status (LOADING, FINISHED, SETTLED, VOIDED): stored for audit only
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    const { betService } = await import('../bets/service');
    if (voidBeforeStart) {
      await betService.voidRace(raceId, 'Finish detected before race was started');
      return { race: (await this.getRace(raceId))!, justFinished: false, voided: true, heldForReview: false };
    }
    if (justFinished) {
      try { await betService.settleRace(raceId); }
      catch (err) { console.error('Auto-settle failed (race stays FINISHED; retry /settle):', err); }
    }
    return { race: (await this.getRace(raceId))!, justFinished, voided: false, heldForReview, resolution };
  }

  /**
   * Steward's decision: sensors missed reads but the result is clear on video.
   * Operator supplies the COMPLETE finish order. Only from STARTED.
   */
  async manualResult(raceId: string, order: number[]): Promise<Race> {
    const race = await this.getRace(raceId);
    if (!race) throw new Error('Race not found');
    if (race.status !== 'STARTED') throw new Error(`Manual result only allowed while STARTED (status: ${race.status})`);
    if (!isValidFinishOrder(order, race.marbles.map(m => m.lane))) {
      throw new Error(`Order must list every lane exactly once (${race.marbles.map(m => m.lane).join(',')})`);
    }
    const moved = await this.transition(raceId, 'FINISHED', pool, `, finishing_order = $4, result_source = 'MANUAL'`, [order]);
    if (!moved) throw new Error('Race changed state; refresh and retry');
    const { betService } = await import('../bets/service');
    await betService.settleRace(raceId);
    return (await this.getRace(raceId))!;
  }

  /** Auto-void races stuck in STARTED past the timeout. Runs on an interval. */
  async sweepTimeouts(): Promise<string[]> {
    const res = await pool.query(
      `SELECT id FROM races WHERE status = 'STARTED' AND (
          (review_reason IS NULL     AND started_at < NOW() - ($1::bigint * INTERVAL '1 millisecond'))
       OR (review_reason IS NOT NULL AND started_at < NOW() - ($2::bigint * INTERVAL '1 millisecond')))`,
      [config.raceTimeoutMs, config.reviewTimeoutMs],
    );
    const voided: string[] = [];
    const { betService } = await import('../bets/service');
    for (const row of res.rows) {
      try {
        const r = await betService.voidRace(row.id, `Timeout: race not resolved in time`);
        if (r.voided) voided.push(row.id);
      } catch (err) { console.error('Timeout void failed', row.id, err); }
    }
    return voided;
  }

  // ---- Active race (persisted; survives restarts) ----
  async getActiveRaceId(): Promise<string | null> {
    const r = await pool.query(`SELECT value FROM app_state WHERE key = 'active_race_id'`);
    return r.rows[0]?.value ?? null;
  }

  async setActiveRaceId(raceId: string | null): Promise<void> {
    await pool.query(
      `INSERT INTO app_state (key, value, updated_at) VALUES ('active_race_id', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [raceId],
    );
  }

  /** Data contract for the stream overlay (/api/race/current). */
  async overlayView(): Promise<OverlayView> {
    let raceId = await this.getActiveRaceId();
    if (!raceId) {
      const latest = await pool.query(`SELECT id FROM races ORDER BY created_at DESC LIMIT 1`);
      raceId = latest.rows[0]?.id ?? null;
    }
    const empty: OverlayView = { raceId: null, raceNumber: null, status: 'idle', elapsed: 0, marbles: [] };
    if (!raceId) return empty;
    const race = await this.getRace(raceId);
    if (!race) return empty;

    const status: OverlayView['status'] =
      race.status === 'STARTED' && race.reviewReason ? 'review'
      : race.status === 'STARTED' ? 'racing'
      : race.status === 'FINISHED' || race.status === 'SETTLED' ? 'finished'
      : race.status === 'VOIDED' ? 'void'
      : 'idle';

    // Display times use server clock on both ends (received_at - started_at).
    // Finish ORDER still comes from the device timestamps.
    const ev = await pool.query(
      `SELECT lane, received_at FROM sensor_events WHERE race_id = $1 AND sensor = 'FINISH'
        ORDER BY timestamp_ms ASC, id ASC`, [raceId],
    );
    const timeByLane = new Map<number, number>();
    const passes = await pool.query(
      `SELECT COALESCE(final_lane, provisional_lane) AS lane, received_at FROM finish_passes
        WHERE race_id = $1 ORDER BY timestamp_ms ASC, id ASC`, [raceId],
    );
    for (const row of passes.rows) {
      const l = row.lane == null ? null : Number(row.lane);
      if (l != null && !timeByLane.has(l) && race.startedAt) {
        timeByLane.set(l, Math.max(0, (new Date(row.received_at).getTime() - race.startedAt) / 1000));
      }
    }
    for (const row of ev.rows) {
      const l = Number(row.lane);
      if (!timeByLane.has(l) && race.startedAt) {
        timeByLane.set(l, Math.max(0, (new Date(row.received_at).getTime() - race.startedAt) / 1000));
      }
    }
    const order = race.finishingOrder ?? [];
    const countOrder = status === 'racing' || status === 'review' || status === 'finished';
    const marbles = race.marbles.map(m => {
      const idx = countOrder ? order.indexOf(m.lane) : -1;
      return {
        color: m.name.toLowerCase().replace(/\s+/g, ''),
        name: m.name,
        place: idx >= 0 ? idx + 1 : null,
        time: idx >= 0 ? Number((timeByLane.get(m.lane) ?? 0).toFixed(2)) : null,
      };
    });

    let elapsed = 0;
    if (status === 'racing' && race.startedAt) elapsed = (Date.now() - race.startedAt) / 1000;
    if (status === 'finished') elapsed = Math.max(0, ...marbles.map(m => m.time ?? 0));

    return { raceId, raceNumber: race.raceNumber ?? null, status, elapsed: Number(elapsed.toFixed(2)), marbles };
  }
}

export const raceService = new RaceService();
