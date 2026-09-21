import { PoolClient } from 'pg';
import { pool } from '../db/pool';
import { Bet, BetSelection } from '../types';
import { computeOdds } from '../odds/engine';
import { BetDecision, decideSettlement, decideVoid, isValidFinishOrder, OpenBet } from './settlement';
import { raceService } from '../race/service';
import { config } from '../config';
import { hardwareService } from '../sensors/hardware';

/** Open the finish gate so the marbles roll out. Firmware holds it open, then closes it. */
async function releaseFinishGate(raceId: string) {
  try { await hardwareService.enqueue(raceId, 'OPEN_DOOR'); }
  catch (err) { console.error('Could not queue finish-gate release', err); }
}

async function applyDecisions(client: PoolClient, decisions: BetDecision[]): Promise<number> {
  let credited = 0;
  for (const d of decisions) {
    // WHERE status = 'OPEN' makes each bet settle at most once, even if two settlements race
    const upd = await client.query(
      `UPDATE bets SET status = $1, settled_at = NOW() WHERE id = $2 AND status = 'OPEN'`,
      [d.status, d.betId],
    );
    if ((upd.rowCount ?? 0) === 0) continue;
    if (d.ledgerKind && d.ledgerAmount > 0) {
      await client.query(
        `INSERT INTO ledger (user_id, bet_id, kind, amount) VALUES ($1, $2, $3, $4)`,
        [d.userId, d.betId, d.ledgerKind, d.ledgerAmount],
      );
      credited += d.ledgerAmount;
    }
  }
  return credited;
}

function rowsToOpenBets(rows: any[]): OpenBet[] {
  return rows.map(r => ({
    id: r.id, userId: r.user_id, selection: r.selection as BetSelection,
    stake: Number(r.stake), potentialPayout: Number(r.potential_payout),
  }));
}

export class BetService {
  /**
   * Bets are accepted ONLY while the race is ARMED with every lane loaded.
   * The race row is share-locked for the whole insert, so a concurrent
   * "start race" (which needs a row lock) waits until this bet commits —
   * or this bet sees STARTED and is rejected. No bet can land after the gate.
   */
  async placeBet(params: { raceId: string; userId: string; selection: BetSelection; stake: number }): Promise<Bet> {
    if (!Number.isInteger(params.stake) || params.stake <= 0) throw new Error('Stake must be a positive whole number');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query(`SELECT status FROM races WHERE id = $1 FOR SHARE`, [params.raceId]);
      if (lock.rows.length === 0) throw new Error('Race not found');
      if (lock.rows[0].status !== 'ARMED') throw new Error(`Betting closed (status: ${lock.rows[0].status})`);

      const race = await raceService.getRace(params.raceId, client);
      if (!race || race.marbles.length !== config.numLanes) throw new Error('Race is not fully loaded');

      const odds = computeOdds({ marbles: race.marbles, selection: params.selection, houseEdge: config.houseEdge });
      if (!odds.valid) throw new Error(`Invalid selection: ${odds.reason}`);
      const potentialPayout = Math.floor(params.stake * odds.decimalOdds);

      const res = await client.query(
        `INSERT INTO bets (race_id, user_id, selection, stake, decimal_odds, potential_payout, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'OPEN') RETURNING *`,
        [params.raceId, params.userId, JSON.stringify(params.selection), params.stake, odds.decimalOdds, potentialPayout],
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

  /**
   * Settle a FINISHED race. One transaction, race row locked, idempotent:
   * calling it twice (auto-settle + admin button) cannot pay twice.
   */
  async settleRace(raceId: string): Promise<{ settled: number; totalPayout: number; alreadySettled: boolean }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(`SELECT status FROM races WHERE id = $1 FOR UPDATE`, [raceId]);
      if (r.rows.length === 0) throw new Error('Race not found');
      const status = r.rows[0].status;
      if (status === 'SETTLED') { await client.query('ROLLBACK'); return { settled: 0, totalPayout: 0, alreadySettled: true }; }
      if (status !== 'FINISHED') throw new Error(`Cannot settle (status: ${status})`);

      const race = (await raceService.getRace(raceId, client))!;
      if (!isValidFinishOrder(race.finishingOrder, race.marbles.map(m => m.lane))) {
        throw new Error('Finish order is incomplete or invalid — void the race or enter a manual result');
      }
      const bets = await client.query(`SELECT * FROM bets WHERE race_id = $1 AND status = 'OPEN' FOR UPDATE`, [raceId]);
      const decisions = decideSettlement(rowsToOpenBets(bets.rows), race.finishingOrder!);
      const totalPayout = await applyDecisions(client, decisions);
      await raceService.transition(raceId, 'SETTLED', client);
      await client.query('COMMIT');
      await releaseFinishGate(raceId);
      return { settled: decisions.length, totalPayout, alreadySettled: false };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * Void a race: every open bet refunded in full. Allowed any time before
   * SETTLED. Idempotent — voiding twice refunds once.
   */
  async voidRace(raceId: string, reason: string): Promise<{ voided: boolean; refunded: number; bets: number }> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(`SELECT status FROM races WHERE id = $1 FOR UPDATE`, [raceId]);
      if (r.rows.length === 0) throw new Error('Race not found');
      const status = r.rows[0].status;
      if (status === 'VOIDED') { await client.query('ROLLBACK'); return { voided: false, refunded: 0, bets: 0 }; }
      if (status === 'SETTLED') throw new Error('Race already settled — cannot void');

      const bets = await client.query(`SELECT * FROM bets WHERE race_id = $1 AND status = 'OPEN' FOR UPDATE`, [raceId]);
      const decisions = decideVoid(rowsToOpenBets(bets.rows));
      const refunded = await applyDecisions(client, decisions);
      const moved = await raceService.transition(raceId, 'VOIDED', client, `, void_reason = $4`, [reason]);
      if (!moved) throw new Error(`Cannot void from status ${status}`);
      await client.query('COMMIT');
      // marbles only reach the finish gate once a race has run
      if (status === 'STARTED' || status === 'FINISHED') await releaseFinishGate(raceId);
      return { voided: true, refunded, bets: decisions.length };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  private rowToBet(row: any): Bet {
    return {
      id: row.id, raceId: row.race_id, userId: row.user_id, selection: row.selection,
      stake: Number(row.stake), decimalOdds: Number(row.decimal_odds),
      potentialPayout: Number(row.potential_payout), status: row.status,
      placedAt: new Date(row.placed_at).getTime(),
    };
  }
}

export const betService = new BetService();
