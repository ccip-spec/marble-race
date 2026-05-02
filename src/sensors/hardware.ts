import { pool } from '../db/pool';

export type HardwareCommand = 'DROP_GATE' | 'OPEN_DOOR' | 'RUN_ELEVATOR' | 'CLOSE_DOOR';

export class HardwareService {
  async enqueue(raceId: string | null, command: HardwareCommand): Promise<number> {
    const res = await pool.query(
      `INSERT INTO hardware_commands (race_id, command, status) VALUES ($1, $2, 'PENDING') RETURNING id`,
      [raceId, command],
    );
    return Number(res.rows[0].id);
  }

  async claimPending(): Promise<{ id: number; command: HardwareCommand; raceId: string | null }[]> {
    // Pull pending commands, mark them SENT in one atomic step.
    const res = await pool.query(
      `UPDATE hardware_commands SET status = 'SENT' WHERE id IN (
         SELECT id FROM hardware_commands WHERE status = 'PENDING' ORDER BY issued_at ASC LIMIT 10 FOR UPDATE SKIP LOCKED
       ) RETURNING id, command, race_id`,
    );
    return res.rows.map(r => ({ id: Number(r.id), command: r.command, raceId: r.race_id }));
  }

  async confirm(id: number): Promise<void> {
    await pool.query(
      `UPDATE hardware_commands SET status = 'CONFIRMED', completed_at = NOW() WHERE id = $1`, [id],
    );
  }
}

export const hardwareService = new HardwareService();
