/**
 * Pure logic tests — no database. Run: npm run test:pure
 */
import { computeOdds } from '../odds/engine';
import { isWinningSelection, isValidFinishOrder, decideSettlement, decideVoid, OpenBet } from '../bets/settlement';
import { canTransition, TRANSITIONS } from '../race/service';
import { BetSelection, Marble, RaceStatus } from '../types';

let passed = 0;
function ok(cond: boolean, msg: string) {
  if (!cond) { console.error(`  FAIL  ${msg}`); process.exit(1); }
  passed++;
}
function section(t: string) { console.log(`\n== ${t}`); }

// Deterministic RNG so failures are reproducible
// mulberry32: proper 32-bit PRNG (the earlier LCG overflowed JS doubles and produced correlated draws)
function mulberry32(a: number) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const SEED = Number(process.env.TEST_SEED ?? 12345);
const rand = mulberry32(SEED);
const raceRand = mulberry32(SEED ^ 0x9e3779b9);   // independent stream for finish orders
const randInt = (n: number) => Math.floor(rand() * n);

const N = 6;
const lanes = Array.from({ length: N }, (_, i) => i + 1);
function permutations(a: number[]): number[][] {
  if (a.length <= 1) return [a];
  const out: number[][] = [];
  a.forEach((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).forEach(p => out.push([x, ...p])));
  return out;
}
const ALL = permutations(lanes);
const equalMarbles: Marble[] = lanes.map(l => ({ id: `m${l}`, name: `M${l}`, lane: l, baseProbability: 1 / N }));

function randomSelection(): BetSelection {
  const cells: { lane: number; position: number }[] = [];
  const seen = new Set<string>();
  const nCells = randInt(4);
  for (let i = 0; i < nCells; i++) {
    const c = { lane: 1 + randInt(N), position: 1 + randInt(N) };
    const k = `${c.lane}:${c.position}`;
    if (!seen.has(k)) { seen.add(k); cells.push(c); }
  }
  const h2h: { winnerLane: number; loserLane: number }[] = [];
  if (rand() < 0.4) {
    const a = 1 + randInt(N); let b = 1 + randInt(N); if (b === a) b = (a % N) + 1;
    h2h.push({ winnerLane: a, loserLane: b });
  }
  if (cells.length === 0 && h2h.length === 0) cells.push({ lane: 1 + randInt(N), position: 1 + randInt(N) });
  return { cells, h2h: h2h.length ? h2h : undefined };
}

section('Pricing and settlement agree on every possible finish (2,000 random bets x 720 orders)');
{
  let checked = 0;
  for (let t = 0; t < 2000; t++) {
    const sel = randomSelection();
    const priced = computeOdds({ marbles: equalMarbles, selection: sel, houseEdge: 0 });
    const wins = ALL.filter(o => isWinningSelection(sel, o)).length;
    const settledProb = wins / ALL.length;
    if (!priced.valid) {
      // Rejected selections: either impossible, or too likely to offer
      ok(wins === 0 || settledProb >= 0.999 || priced.reason!.startsWith('Odds too short'),
        `rejected selection is impossible/near-certain/too short: ${JSON.stringify(sel)} (${priced.reason})`);
      continue;
    }
    ok(Math.abs(priced.trueProbability - settledProb) < 1e-9,
      `priced P=${priced.trueProbability} equals settled P=${settledProb} for ${JSON.stringify(sel)}`);
    checked++;
  }
  console.log(`  ok  ${checked} valid selections: pricing probability == share of finishes that pay`);
}

section('House never offers a positive-EV bet (random uneven marble strengths)');
{
  let worst = 0, tested = 0;
  for (let t = 0; t < 1500; t++) {
    const w = lanes.map(() => 0.02 + rand() ** 3);             // deliberately lopsided fields
    const sum = w.reduce((a, b) => a + b, 0);
    const marbles = lanes.map((l, i) => ({ id: `m${l}`, name: `M${l}`, lane: l, baseProbability: w[i] / sum }));
    const sel = randomSelection();
    const o = computeOdds({ marbles, selection: sel });
    if (!o.valid) continue;
    const ev = o.trueProbability * o.decimalOdds;
    worst = Math.max(worst, ev);
    ok(ev < 1, `EV ${ev.toFixed(4)} < 1 for ${JSON.stringify(sel)}`);
    tested++;
  }
  console.log(`  ok  ${tested} offered bets, worst bettor EV per $1 = ${worst.toFixed(4)} (must be < 1)`);
}
{
  // The specific old exploit: a near-certain bet used to be clamped UP to 1.05
  // Favorite (L6 = 50%) "not last": ~98% likely. Fair odds ~1.02; old code clamped UP to 1.05 => bettor EV ~1.03
  const marbles = lanes.map(l => ({ id: `m${l}`, name: `M${l}`, lane: l, baseProbability: l === 6 ? 0.5 : 0.1 }));
  const sel = { cells: [1, 2, 3, 4, 5].map(p => ({ lane: 6, position: p })) };
  const o = computeOdds({ marbles, selection: sel });
  ok(!o.valid && (o.reason ?? '').startsWith('Odds too short'),
    `near-certain bet (P=${o.trueProbability.toFixed(3)}) is rejected, not clamped to +EV`);
  console.log(`  ok  old clamp exploit closed (P=${o.trueProbability.toFixed(3)} bet rejected)`);
}

section('Totals are rejected, never paid');
{
  const sel: BetSelection = { cells: [{ lane: 1, position: 1 }], totals: [{ kind: 'race_time', side: 'over', thresholdMs: 1 }] };
  ok(!computeOdds({ marbles: equalMarbles, selection: sel }).valid, 'engine rejects totals legs');
  ok(ALL.every(o => !isWinningSelection(sel, o)), 'settlement never pays a totals leg');
  console.log('  ok  totals rejected at pricing and never paid at settlement');
}

section('Finish order validation');
{
  ok(isValidFinishOrder([3, 1, 2, 6, 5, 4], lanes), 'complete permutation is valid');
  ok(!isValidFinishOrder([3, 1, 2, 6, 5], lanes), 'missing a lane is invalid');
  ok(!isValidFinishOrder([3, 3, 2, 6, 5, 4], lanes), 'duplicate lane is invalid');
  ok(!isValidFinishOrder([3, 1, 2, 6, 5, 9], lanes), 'unknown lane is invalid');
  ok(!isValidFinishOrder(null, lanes), 'no order is invalid');
  console.log('  ok  5 finish-order checks');
}

section('Race state machine');
{
  const legal: [RaceStatus, RaceStatus][] = [
    ['LOADING', 'ARMED'], ['ARMED', 'STARTED'], ['STARTED', 'FINISHED'], ['FINISHED', 'SETTLED'],
    ['LOADING', 'VOIDED'], ['ARMED', 'VOIDED'], ['STARTED', 'VOIDED'], ['FINISHED', 'VOIDED'],
  ];
  for (const [a, b] of legal) ok(canTransition(a, b), `${a} -> ${b} allowed`);
  const illegal: [RaceStatus, RaceStatus][] = [
    ['SETTLED', 'VOIDED'], ['SETTLED', 'FINISHED'], ['VOIDED', 'ARMED'], ['STARTED', 'ARMED'],
    ['ARMED', 'FINISHED'], ['ARMED', 'SETTLED'], ['FINISHED', 'STARTED'], ['LOADING', 'STARTED'],
  ];
  for (const [a, b] of illegal) ok(!canTransition(a, b), `${a} -> ${b} blocked`);
  ok(TRANSITIONS.SETTLED.length === 0 && TRANSITIONS.VOIDED.length === 0, 'SETTLED and VOIDED are final');
  console.log(`  ok  ${legal.length} legal moves allowed, ${illegal.length} illegal moves blocked, terminal states final`);
}

section('Ledger simulation: 5,000 races, random bets, random finishes');
{
  let bets = 0, staked = 0, paid = 0, houseExpected = 0;
  for (let r = 0; r < Number(process.env.SIM_RACES ?? 5000); r++) {
    const order = ALL[Math.floor(raceRand() * ALL.length)];
    const open: OpenBet[] = [];
    for (let b = 0; b < 1 + randInt(8); b++) {
      const sel = randomSelection();
      const o = computeOdds({ marbles: equalMarbles, selection: sel });
      if (!o.valid) continue;
      const stake = 100 * (1 + randInt(10));
      open.push({ id: `r${r}b${b}`, userId: `u${randInt(20)}`, selection: sel, stake, potentialPayout: Math.floor(stake * o.decimalOdds) });
      houseExpected += stake - o.trueProbability * Math.floor(stake * o.decimalOdds);
    }
    const d = decideSettlement(open, order);
    ok(d.length === open.length && new Set(d.map(x => x.betId)).size === open.length, 'every bet decided exactly once');
    for (const x of d) {
      const bet = open.find(b => b.id === x.betId)!;
      if (x.status === 'WON') ok(x.ledgerKind === 'PAYOUT' && x.ledgerAmount === bet.potentialPayout, 'winner paid exactly potential payout');
      else ok(x.ledgerKind === null && x.ledgerAmount === 0, 'loser paid nothing');
      bets++; staked += bet.stake; paid += x.ledgerAmount;
    }
    const v = decideVoid(open);
    ok(v.every(x => x.status === 'VOIDED' && x.ledgerKind === 'REFUND' && x.ledgerAmount === open.find(b => b.id === x.betId)!.stake),
      'void refunds exactly the stake');
  }
  ok(houseExpected > 0, 'house expectation positive');
  const hold = (staked - paid) / staked;
  console.log(`  ok  ${bets} bets: staked ${staked}, paid ${paid}, realized hold ${(hold * 100).toFixed(2)}%, expected hold ${(houseExpected / staked * 100).toFixed(2)}%`);
}

console.log(`\nALL PURE TESTS PASSED (${passed} assertions)`);
