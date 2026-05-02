import { pool } from '../db/pool';
import { Marble, Race, RaceStatus, SensorEvent } from '../types';
import { config } from '../config';

export class RaceService {
  /**
   * Create an empty race with no lane assignments yet.
   * Lanes get filled by the loading sensor as each marble drops in.
   */
  async createEmptyRace(): Promise<Race> {
    const client = await pool.connect();
    try {
      const raceRes = await client.query(
        `INSERT INTO races (status, num_lanes, house_edge) VALUES ('LOADING', $1, $2) RETURNING id`,
        [config.numLanes, config.houseEdge],
      );
      const raceId = raceRes.rows[0].id as string;
      return (await this.getRace(raceId))!;
    } finally {
      client.release();
    }
  }

  /**
   * Called when the start-chute color sensor reads a marble being loaded.
   * Assigns it to the next available lane. Returns the assigned lane number.
   * When the 8th marble is loaded, transitions race to ARMED (betting opens).
   */
  async assignMarbleToNextLane(raceId: string, marbleId: string): Promise<{ lane: number; raceArmed: boolean }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const countRes = await client.query(
        `SELECT COUNT(*) AS c FROM race_marbles WHERE race_id = $1`, [raceId],
      );
      const alreadyLoaded = Number(countRes.rows[0].c);
      if (alreadyLoaded >= config.numLanes) {
        await client.query('ROLLBACK');
        throw new Error('All lanes already filled');
      }
      // Reject duplicates of the same marble in one race
      const dup = await client.query(
        `SELECT 1 FROM race_marbles WHERE race_id = $1 AND marble_id = $2`, [raceId, marbleId],
      );
      if (dup.rows.length > 0) {
        await client.query('ROLLBACK');
        throw new Error(`Marble already loaded in this race`);
      }
      const lane = alreadyLoaded + 1;
      const equalProb = 1 / config.numLanes;
      await client.query(
        `INSERT INTO race_marbles (race_id, lane, marble_id, base_probability) VALUES ($1, $2, $3, $4)`,
        [raceId, lane, marbleId, equalProb],
      );
      let raceArmed = false;
      if (lane === config.numLanes) {
        await client.query(`UPDATE races SET status = 'ARMED' WHERE id = $1`, [raceId]);
        raceArmed = true;
      }
      await client.query('COMMIT');
      return { lane, raceArmed };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * Legacy: create a race with marbles pre-assigned to lanes (used in tests/manual setup).
   */
  async createRace(marbles: Omit<Marble, 'id'>[]): Promise<Race> {
    if (marbles.length !== config.numLanes) {
      throw new Error(`Expected ${config.numLanes} marbles, got ${marbles.length}`);
    }
    const lanes = new Set(marbles.map(m => m.lane));
    if (lanes.size !== config.numLanes) throw new Error('Duplicate or missing lane assignments');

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
        let marbleId: string;
        if (found.rows.length > 0) {
          marbleId = found.rows[0].id;
        } else {
          const ins = await client.query(
            `INSERT INTO marbles (name, base_probability) VALUES ($1, $2) RETURNING id`,
            [m.name, m.baseProbability],
          );
          marbleId = ins.rows[0].id;
        }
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

  async getRace(raceId: string): Promise<Race | null> {
    const r = await pool.query(`SELECT * FROM races WHERE id = $1`, [raceId]);
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    const mRes = await pool.query(
      `SELECT rm.lane, rm.base_probability, m.id, m.name
         FROM race_marbles rm JOIN marbles m ON m.id = rm.marble_id
        WHERE rm.race_id = $1 ORDER BY rm.lane`,
      [raceId],
    );
    const marbles: Marble[] = mRes.rows.map(x => ({
      id: x.id, name: x.name, lane: x.lane, baseProbability: Number(x.base_probability),
    }));
    return {
      id: row.id,
      status: row.status as RaceStatus,
      marbles,
      startedAt: row.started_at ? new Date(row.started_at).getTime() : undefined,
      finishedAt: row.finished_at ? new Date(row.finished_at).getTime() : undefined,
      finishingOrder: row.finishing_order ?? undefined,
    };
  }

  async setStatus(raceId: string, status: RaceStatus): Promise<void> {
    const extra = status === 'STARTED'   ? ', started_at = NOW()'
                : status === 'FINISHED'  ? ', finished_at = NOW()'
                : status === 'SETTLED'   ? ', settled_at = NOW()'
                : '';
    await pool.query(`UPDATE races SET status = $1${extra} WHERE id = $2`, [status, raceId]);
  }

  async recordSensorEvent(ev: SensorEvent): Promise<void> {
    await pool.query(
      `INSERT INTO sensor_events (race_id, sensor, lane, timestamp_ms) VALUES ($1, $2, $3, $4)`,
      [ev.raceId, ev.sensor, ev.lane, ev.timestampMs],
    );
  }

  /**
   * Finish event where the firmware already resolved color -> lane.
   * `lane` here is the STARTING lane of the marble that finished.
   * `finishLane` is which physical finish-lane detected it (1-8), used purely
   * for logging / "did marble X end up in finish lane Y" telemetry.
   */
  async onFinishByLane(raceId: string, startingLane: number, finishLane: number, timestampMs: number) {
    await pool.query(
      `INSERT INTO sensor_events (race_id, sensor, lane, timestamp_ms) VALUES ($1, 'FINISH', $2, $3)`,
      [raceId, startingLane, timestampMs],
    );
    // Also log the finish lane mapping for telemetry
    await pool.query(
      `INSERT INTO sensor_events (race_id, sensor, lane, timestamp_ms) VALUES ($1, 'FINISH_LANE', $2, $3)`,
      [raceId, finishLane, timestampMs],
    ).catch(() => {}); // no-op if check constraint rejects new sensor type later
  }

  /**
   * Process a sensor hit. Returns updated race (for broadcast).
   */
  async onSensorEvent(ev: SensorEvent): Promise<Race> {
    const race = await this.getRace(ev.raceId);
    if (!race) throw new Error('Race not found');

    await this.recordSensorEvent(ev);

    if (ev.sensor === 'START') {
      // Count distinct lanes seen at start.
      const r = await pool.query(
        `SELECT COUNT(DISTINCT lane) AS c FROM sensor_events
          WHERE race_id = $1 AND sensor = 'START'`,
        [ev.raceId],
      );
      const count = Number(r.rows[0].c);
      if (race.status === 'IDLE' || race.status === 'ARMED') {
        await this.setStatus(ev.raceId, 'ARMED');
      }
      if (count >= config.numLanes && race.status !== 'STARTED') {
        await this.setStatus(ev.raceId, 'STARTED');
      }
    } else if (ev.sensor === 'FINISH') {
      // Build finish order from unique lanes in time order.
      const r = await pool.query(
        `SELECT lane, timestamp_ms FROM sensor_events
          WHERE race_id = $1 AND sensor = 'FINISH' ORDER BY timestamp_ms ASC`,
        [ev.raceId],
      );
      const seen: number[] = [];
      const set = new Set<number>();
      for (const row of r.rows) {
        if (!set.has(row.lane)) { set.add(row.lane); seen.push(row.lane); }
      }
      if (seen.length >= config.numLanes) {
        await pool.query(
          `UPDATE races SET finishing_order = $1, status = 'FINISHED', finished_at = NOW() WHERE id = $2`,
          [seen, ev.raceId],
        );
      } else {
        await pool.query(
          `UPDATE races SET finishing_order = $1 WHERE id = $2`,
          [seen, ev.raceId],
        );
      }
    }

    return (await this.getRace(ev.raceId))!;
  }
}

export const raceService = new RaceService();
