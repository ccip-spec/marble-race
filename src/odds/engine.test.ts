import { computeOdds } from './engine';
import { Marble } from '../types';

function makeEqualMarbles(n: number): Marble[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `m${i + 1}`, name: `Marble ${i + 1}`, lane: i + 1, baseProbability: 1 / n,
  }));
}

function approxEqual(a: number, b: number, eps = 1e-9): boolean {
  return Math.abs(a - b) < eps;
}

function assert(cond: boolean, msg: string) {
  if (!cond) { console.error(`FAIL: ${msg}`); process.exit(1); }
  console.log(`  ok  ${msg}`);
}

function factorial(n: number): number {
  let f = 1; for (let i = 2; i <= n; i++) f *= i; return f;
}

console.log('=== Odds engine tests (8 lanes, equal probabilities) ===');
const N = 8;
const marbles = makeEqualMarbles(N);
const noEdge = { marbles, houseEdge: 0 };

// Baseline tests
{
  const r = computeOdds({ ...noEdge, selection: { cells: [{ lane: 1, position: 1 }] } });
  assert(r.valid && approxEqual(r.trueProbability, 1 / N), `straight: P(L1=1st) = 1/8`);
}
{
  const r = computeOdds({ ...noEdge, selection: { cells: [{ lane: 3, position: 5 }] } });
  assert(approxEqual(r.trueProbability, 1 / N), `straight: P(L3=5th) = 1/8`);
}
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [{ lane: 1, position: 1 }, { lane: 2, position: 1 }],
  }});
  assert(approxEqual(r.trueProbability, 2 / N), `OR: P(L1 or L2 = 1st) = 2/8`);
}
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [{ lane: 1, position: 1 }, { lane: 2, position: 2 }],
  }});
  assert(approxEqual(r.trueProbability, 1 / (N * (N - 1))), `exacta: P(L1=1, L2=2) = 1/56`);
}
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [
      { lane: 1, position: 1 },
      { lane: 2, position: 2 },
      { lane: 3, position: 3 },
    ],
  }});
  assert(approxEqual(r.trueProbability, 1 / (N * (N - 1) * (N - 2))), `trifecta: P(1-2-3) = 1/336`);
}
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [{ lane: 1, position: 1 }, { lane: 3, position: 8 }],
  }});
  assert(approxEqual(r.trueProbability, 1 / (N * (N - 1))), `non-contiguous AND: P(L1=1, L3=8) = 1/56`);
}

// NEW: top-N semantics (same lane in multiple positions)
console.log('\n=== Top-N semantics ===');
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [
      { lane: 3, position: 1 },
      { lane: 3, position: 2 },
      { lane: 3, position: 3 },
    ],
  }});
  assert(r.valid, 'top-3 selection is valid');
  assert(approxEqual(r.trueProbability, 3 / N), `P(L3 in top 3) = 3/8 (got ${r.trueProbability})`);
}
{
  // Top 2
  const r = computeOdds({ ...noEdge, selection: {
    cells: [
      { lane: 5, position: 1 },
      { lane: 5, position: 2 },
    ],
  }});
  assert(approxEqual(r.trueProbability, 2 / N), `P(L5 in top 2) = 2/8`);
}
{
  // Top 4
  const r = computeOdds({ ...noEdge, selection: {
    cells: [
      { lane: 1, position: 1 },
      { lane: 1, position: 2 },
      { lane: 1, position: 3 },
      { lane: 1, position: 4 },
    ],
  }});
  assert(approxEqual(r.trueProbability, 4 / N), `P(L1 in top 4) = 4/8 = 0.5`);
}
{
  // All 8 positions for one lane = P=1 (covers all outcomes, should be rejected as a bet)
  const r = computeOdds({ ...noEdge, selection: {
    cells: Array.from({ length: 8 }, (_, i) => ({ lane: 1, position: i + 1 })),
  }});
  assert(approxEqual(r.trueProbability, 1), `P(L1 in any of 8 positions) = 1`);
  assert(!r.valid, 'full-coverage selection rejected as bet');
}

// Full 1st-place coverage (all 8 lanes for 1st) = 1.0, rejected
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: Array.from({ length: 8 }, (_, i) => ({ lane: i + 1, position: 1 })),
  }});
  assert(approxEqual(r.trueProbability, 1), 'P(any lane = 1st) = 1');
  assert(!r.valid, 'all-lanes-for-1st rejected as bet');
}

// Sanity: exact duplicate cell rejected
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [{ lane: 1, position: 1 }, { lane: 1, position: 1 }],
  }});
  assert(!r.valid, 'exact duplicate cell rejected');
}

// Mixed components
console.log('\n=== Mixed selections ===');

// Multi-lane top-N: L1 and L2 both to finish top 3 = (3/8)*(2/7) = 6/56
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [
      { lane: 1, position: 1 }, { lane: 1, position: 2 }, { lane: 1, position: 3 },
      { lane: 2, position: 1 }, { lane: 2, position: 2 }, { lane: 2, position: 3 },
    ],
  }});
  const expected = (3 / N) * (2 / (N - 1));
  assert(approxEqual(r.trueProbability, expected, 1e-6),
    `P(L1 top 3 AND L2 top 3) = 6/56 ≈ ${expected.toFixed(4)} (got ${r.trueProbability.toFixed(4)})`);
}

// 3 lanes to finish top 3 = 3!/8·7·6 = 6/336 = 1/56
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [
      { lane: 1, position: 1 }, { lane: 1, position: 2 }, { lane: 1, position: 3 },
      { lane: 2, position: 1 }, { lane: 2, position: 2 }, { lane: 2, position: 3 },
      { lane: 3, position: 1 }, { lane: 3, position: 2 }, { lane: 3, position: 3 },
    ],
  }});
  const expected = (3 * 2 * 1) / (N * (N - 1) * (N - 2));
  assert(approxEqual(r.trueProbability, expected, 1e-6),
    `P(L1, L2, L3 all top 3) = 1/56 (got ${r.trueProbability.toFixed(4)})`);
}

// 2x2 complete rectangle: L1, L2 both top 2 = 2!/(8·7) = 2/56
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [
      { lane: 1, position: 1 }, { lane: 1, position: 2 },
      { lane: 2, position: 1 }, { lane: 2, position: 2 },
    ],
  }});
  assert(approxEqual(r.trueProbability, 2 / (N * (N - 1))),
    `P({L1,L2} take top 2, either order) = 2/56 (got ${r.trueProbability})`);
}

{
  // L1 top-2 AND L3=3rd (partial mixed, not complete rectangle)
  const r = computeOdds({ ...noEdge, selection: {
    cells: [
      { lane: 1, position: 1 }, { lane: 1, position: 2 },
      { lane: 3, position: 3 },
    ],
  }});
  // L3 selected only for pos 3, so L3 is its own component. L1 top-2 is its own component.
  // L1 and L3 don't overlap in positions, so they're separate. P = (2/8) × (1/7) = 2/56
  assert(approxEqual(r.trueProbability, 2 / (N * (N - 1))),
    `P(L1 top-2 AND L3=3rd) = 2/56 (got ${r.trueProbability})`);
}

// Permutation coverage sanity
{
  // Sum over all lanes of P(L finishes Kth) for any K = 1
  let total = 0;
  for (let lane = 1; lane <= N; lane++) {
    const r = computeOdds({ ...noEdge, selection: { cells: [{ lane, position: 3 }] } });
    total += r.trueProbability;
  }
  assert(approxEqual(total, 1), `sum over lanes of P(L=3rd) = 1 (got ${total})`);
}

// Plackett-Luce with unequal probabilities
console.log('\n=== Unequal probabilities (Plackett-Luce) ===');
{
  const m: Marble[] = [
    { id: 'a', name: 'A', lane: 1, baseProbability: 0.5 },
    { id: 'b', name: 'B', lane: 2, baseProbability: 0.3 },
    { id: 'c', name: 'C', lane: 3, baseProbability: 0.2 },
  ];
  const r1 = computeOdds({ marbles: m, houseEdge: 0, selection: { cells: [{ lane: 1, position: 1 }] } });
  assert(approxEqual(r1.trueProbability, 0.5), 'P-L: P(L1 wins) with p=0.5');

  const r2 = computeOdds({ marbles: m, houseEdge: 0, selection: {
    cells: [{ lane: 1, position: 1 }, { lane: 2, position: 2 }],
  }});
  assert(approxEqual(r2.trueProbability, 0.3), 'P-L: P(A=1st, B=2nd) = 0.5 × 0.6 = 0.3');

  // Top-2 under unequal: P(A finishes in top 2) = P(A=1st) + P(A=2nd)
  //   P(A=1st) = 0.5
  //   P(A=2nd) = P(B=1st) * P(A=2nd | B=1st) + P(C=1st) * P(A=2nd | C=1st)
  //            = 0.3 * (0.5 / (0.5 + 0.2)) + 0.2 * (0.5 / (0.5 + 0.3))
  //            = 0.3 * (5/7) + 0.2 * (5/8)
  //            = 0.21429 + 0.125 = 0.33929
  //   Top-2: 0.5 + 0.33929 = 0.83929
  const r3 = computeOdds({ marbles: m, houseEdge: 0, selection: {
    cells: [{ lane: 1, position: 1 }, { lane: 1, position: 2 }],
  }});
  const expected = 0.5 + 0.3 * (0.5/0.7) + 0.2 * (0.5/0.8);
  assert(approxEqual(r3.trueProbability, expected, 1e-6),
    `P-L top-2: P(A in top 2) ≈ ${expected.toFixed(4)} (got ${r3.trueProbability.toFixed(4)})`);
}

// House edge
console.log('\n=== House edge ===');
{
  const r0 = computeOdds({ marbles, houseEdge: 0,    selection: { cells: [{ lane: 1, position: 1 }] } });
  const r1 = computeOdds({ marbles, houseEdge: 0.067, selection: { cells: [{ lane: 1, position: 1 }] } });
  assert(approxEqual(r0.decimalOdds, 8.0, 1e-3), `no edge: 8.00 (got ${r0.decimalOdds})`);
  // 6.7% edge: implied = 0.125 * 1.067 = 0.133375, decimal = 1/0.133375 ≈ 7.498
  assert(approxEqual(r1.decimalOdds, 7.498, 1e-2), `6.7% edge: ~7.50 (got ${r1.decimalOdds})`);
}

// H2H tests
console.log('\n=== Head-to-head ===');
{
  const r = computeOdds({ ...noEdge, selection: { cells: [], h2h: [{ winnerLane: 1, loserLane: 2 }] }});
  assert(r.valid, 'H2H selection valid');
  assert(approxEqual(r.trueProbability, 0.5), `P(L1 beats L2) = 0.5 (got ${r.trueProbability})`);
}
{
  const r = computeOdds({ ...noEdge, selection: { cells: [],
    h2h: [{ winnerLane: 1, loserLane: 2 }, { winnerLane: 1, loserLane: 3 }] }});
  assert(approxEqual(r.trueProbability, 1/3, 1e-9), `P(L1 beats both L2 and L3) = 1/3`);
}
{
  const r = computeOdds({ ...noEdge, selection: {
    cells: [{ lane: 1, position: 1 }], h2h: [{ winnerLane: 2, loserLane: 3 }] }});
  assert(approxEqual(r.trueProbability, 1/16, 1e-9),
    `P(L1=1st AND L2 beats L3) = 1/16 (got ${r.trueProbability})`);
}
{
  const r = computeOdds({ ...noEdge, selection: { cells: [],
    h2h: [{ winnerLane: 1, loserLane: 2 }, { winnerLane: 2, loserLane: 1 }] }});
  assert(!r.valid, 'conflicting H2H rejected');
}
{
  const r = computeOdds({ ...noEdge, selection: { cells: [], h2h: [{ winnerLane: 3, loserLane: 3 }] }});
  assert(!r.valid, 'self-H2H rejected');
}

console.log('\nAll tests passed ✓');
