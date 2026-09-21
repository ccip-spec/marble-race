export type RaceStatus =
  | 'IDLE'
  | 'LOADING'
  | 'ARMED'
  | 'STARTED'
  | 'FINISHED'
  | 'SETTLED'
  | 'RELEASING'
  | 'RETURNING'
  | 'VOIDED';

export type SensorKind = 'START' | 'FINISH';

export interface SensorEvent {
  raceId: string;
  sensor: SensorKind;
  lane: number;
  timestampMs: number;
}

export interface Marble {
  id: string;
  name: string;
  lane: number;
  baseProbability: number;
}

export interface Race {
  id: string;
  raceNumber?: number;
  status: RaceStatus;
  voidReason?: string;
  reviewReason?: string;
  resultSource?: string;
  marbles: Marble[];
  startedAt?: number;
  finishedAt?: number;
  finishingOrder?: number[];
}

export interface GridCell {
  lane: number;
  position: number;
}

export interface H2HPair {
  winnerLane: number;
  loserLane: number;
}

export interface TotalsBet {
  kind: 'race_time' | 'margin';
  side: 'over' | 'under';
  thresholdMs: number;
}

export interface BetSelection {
  cells: GridCell[];
  h2h?: H2HPair[];
  totals?: TotalsBet[];
}

export interface Bet {
  id: string;
  raceId: string;
  userId: string;
  selection: BetSelection;
  stake: number;
  decimalOdds: number;
  potentialPayout: number;
  status: 'OPEN' | 'WON' | 'LOST' | 'VOIDED';
  placedAt: number;
}
