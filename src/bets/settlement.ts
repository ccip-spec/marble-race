import { BetSelection } from '../types';
import { orderingMatchesSelection } from '../odds/engine';

/**
 * Settlement uses the EXACT same matching rule as the odds engine.
 * Previously settlement kept its own copy of the logic, so an edit to one
 * could silently pay on outcomes the other never priced.
 */
export function isWinningSelection(selection: BetSelection, finishingOrder: number[]): boolean {
  const hasCells = !!selection.cells && selection.cells.length > 0;
  const hasH2H = !!selection.h2h && selection.h2h.length > 0;
  if (!hasCells && !hasH2H) return false;
  // Totals are not settleable yet (no race timing data). Never pay them.
  if (selection.totals && selection.totals.length > 0) return false;
  return orderingMatchesSelection(finishingOrder, selection);
}

/** Settleable only if it is a complete, duplicate-free ordering of exactly the race's lanes. */
export function isValidFinishOrder(order: number[] | undefined | null, raceLanes: number[]): boolean {
  if (!order || order.length !== raceLanes.length) return false;
  const want = new Set(raceLanes);
  const seen = new Set<number>();
  for (const lane of order) {
    if (!want.has(lane) || seen.has(lane)) return false;
    seen.add(lane);
  }
  return true;
}

export interface OpenBet {
  id: string;
  userId: string;
  selection: BetSelection;
  stake: number;
  potentialPayout: number;
}

export interface BetDecision {
  betId: string;
  userId: string;
  status: 'WON' | 'LOST' | 'VOIDED';
  ledgerKind: 'PAYOUT' | 'REFUND' | null;
  ledgerAmount: number; // credit to the user; 0 if none
}

/** Pure: outcome of every open bet for a finished race. */
export function decideSettlement(bets: OpenBet[], finishingOrder: number[]): BetDecision[] {
  return bets.map((b): BetDecision => isWinningSelection(b.selection, finishingOrder)
    ? { betId: b.id, userId: b.userId, status: 'WON', ledgerKind: 'PAYOUT', ledgerAmount: b.potentialPayout }
    : { betId: b.id, userId: b.userId, status: 'LOST', ledgerKind: null, ledgerAmount: 0 });
}

/** Pure: void every open bet — full stake refunded. */
export function decideVoid(bets: OpenBet[]): BetDecision[] {
  return bets.map((b): BetDecision => ({
    betId: b.id, userId: b.userId, status: 'VOIDED', ledgerKind: 'REFUND', ledgerAmount: b.stake,
  }));
}
