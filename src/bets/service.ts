import { pool } from '../db/pool';
import { Bet, BetSelection } from '../types';
import { computeOdds } from '../odds/engine';
import { isWinningSelection } from './settlement';
import { raceService } from '../race/service';
import { config } from '../config';

export class BetService {
  async placeBet(params: {
    raceId: string;
    userId: string;
    selection: BetSelection;
    stake: number;
  }): Promise<Bet> {
    const race = await raceService.getRace(params.raceId);
    if (!race) throw new Error('Race not found');
    if (race.status !== 'IDLE' && race.status !== 'ARMED') {
      throw new Error(`Betting closed (status: ${race.status})`);
    }
    if (params.stake <= 0) throw new Error('Stake must be positive');

    const odds = computeOdds({
      marbles: race.marbles,
      selection: params.selection,
      houseEdge: config.houseEdge,
    });
    if (!odds.valid) throw new Error(`Invalid selection: ${odds.reason}`);

    const potentialPayout = Math.floor(params.stake * odds.decimalOdds);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `INSERT INTO bets (race_id, user_id, selection, stake, decimal_odds, potential_payout, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'OPEN') RETURNING *`,
        [params.raceId, params.userId, JSON.stringify(params.selection),
         params.stake, odds.decimalOdds, potentialPayout],
      );
      const bet = res.rows[0];
      await client.query(
        `INSERT INTO ledger (user_id, bet_id, kind, amount) VALUES ($1, $2, 'STAKE', $3)`,
        [params.userId, bet.id, -params.stake],
      );
      await client.query('COMMIT');
      return this.rowToBet(bet);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async settleRace(raceId: string): Promise<{ settled: number; totalPayout: number }> {
    const race = await raceService.getRace(raceId);
    if (!race) throw new Error('Race not found');
    if (race.status !== 'FINISHED') throw new Error(`Cannot settle (status: ${race.status})`);
    if (!race.finishingOrder || race.finishingOrder.length !== race.marbles.length) {
      throw new Error('Incomplete finishing order');
    }

    const bets = await pool.query(`SELECT * FROM bets WHERE race_id = $1 AND status = 'OPEN'`, [raceId]);
    let settled = 0;
    let totalPayout = 0;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const row of bets.rows) {
        const selection = row.selection as BetSelection;
        const won = isWinningSelection(selection, race.finishingOrder!);
        if (won) {
          await client.query(
            `UPDATE bets SET status = 'WON', settled_at = NOW() WHERE id = $1`, [row.id],
          );
          await client.query(
            `INSERT INTO ledger (user_id, bet_id, kind, amount) VALUES ($1, $2, 'PAYOUT', $3)`,
            [row.user_id, row.id, row.potential_payout],
          );
          totalPayout += Number(row.potential_payout);
        } else {
          await client.query(
            `UPDATE bets SET status = 'LOST', settled_at = NOW() WHERE id = $1`, [row.id],
          );
        }
        settled++;
      }
      await raceService.setStatus(raceId, 'SETTLED');
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    return { settled, totalPayout };
  }

  private rowToBet(row: any): Bet {
    return {
      id: row.id,
      raceId: row.race_id,
      userId: row.user_id,
      selection: row.selection,
      stake: Number(row.stake),
      decimalOdds: Number(row.decimal_odds),
      potentialPayout: Number(row.potential_payout),
      status: row.status,
      placedAt: new Date(row.placed_at).getTime(),
    };
  }
}

export const betService = new BetService();
