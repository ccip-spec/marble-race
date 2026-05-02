import { isWinningSelection } from './settlement';

function assert(c: boolean, m: string) {
  if (!c) { console.error(`FAIL: ${m}`); process.exit(1); }
  console.log(`  ok  ${m}`);
}

console.log('=== Settlement tests ===');

// Example finish: L3=1st, L1=2nd, L7=3rd, L2=4th, ...
const finish = [3, 1, 7, 2, 5, 8, 4, 6];

// Straights
assert(isWinningSelection({ cells: [{ lane: 3, position: 1 }] }, finish), 'straight win: L3=1st');
assert(!isWinningSelection({ cells: [{ lane: 1, position: 1 }] }, finish), 'straight loss: L1!=1st');

// OR (same row)
assert(isWinningSelection({ cells: [{ lane: 1, position: 1 }, { lane: 3, position: 1 }] }, finish), 'OR win (L1 or L3 = 1st)');
assert(!isWinningSelection({ cells: [{ lane: 1, position: 1 }, { lane: 2, position: 1 }] }, finish), 'OR loss');

// Exacta, trifecta
assert(isWinningSelection({ cells: [
  { lane: 3, position: 1 }, { lane: 1, position: 2 }, { lane: 7, position: 3 },
]}, finish), 'trifecta win');
assert(!isWinningSelection({ cells: [
  { lane: 3, position: 1 }, { lane: 2, position: 2 },
]}, finish), 'exacta loss at pos 2');

// Top-N (same lane in multiple positions)
assert(isWinningSelection({ cells: [
  { lane: 3, position: 1 }, { lane: 3, position: 2 }, { lane: 3, position: 3 },
]}, finish), 'top-3 win: L3 in pos 1 (within {1,2,3})');

assert(isWinningSelection({ cells: [
  { lane: 1, position: 1 }, { lane: 1, position: 2 },
]}, finish), 'top-2 win: L1 in pos 2 (within {1,2})');

// L1 finished 4th. Top-4 {1,2,3,4} includes 4 → WIN
assert(isWinningSelection({ cells: [
  { lane: 1, position: 1 }, { lane: 1, position: 2 }, { lane: 1, position: 3 }, { lane: 1, position: 4 },
], }, [2, 3, 4, 1, 5, 6, 7, 8]), 'top-4 win: L1 finished 4th, inside {1,2,3,4}');

// L1 finished 4th. Top-3 {1,2,3} does not include 4 → LOSS
assert(!isWinningSelection({ cells: [
  { lane: 1, position: 1 }, { lane: 1, position: 2 }, { lane: 1, position: 3 },
], }, [2, 3, 4, 1, 5, 6, 7, 8]), 'top-3 loss: L1 finished 4th, outside {1,2,3}');

// Top-2 win — L3 IS 1st, selection is top-2 → wins
assert(isWinningSelection({ cells: [
  { lane: 3, position: 1 }, { lane: 3, position: 2 },
]}, finish), 'top-2 win: L3 IS 1st');

// Mixed test: a selection that forms separate components - two components here:
// Component 1: L3/L5 connected to pos 1 -> OR bet
// Component 2: L7 connected to pos 3/pos 4 -> top-2 for L7
// Finish: L3=1st (in {L3,L5} ✓), L7=3rd (in {3,4} ✓) -> WIN
assert(isWinningSelection({ cells: [
  { lane: 3, position: 1 }, { lane: 5, position: 1 },
  { lane: 7, position: 3 }, { lane: 7, position: 4 },
]}, finish), 'two components: OR + top-N both satisfied');

// Counterexample: when components interlock, both constraints apply strictly.
// (L3, pos1)(L5, pos1)(L1, pos1)(L1, pos2) forms ONE component because L1
// bridges pos 1 and pos 2. Semantics: L1 must finish in {1,2}, AND L3 must
// finish at pos 1, AND L5 must finish at pos 1, AND pos 1's finisher must be
// in {L1,L3,L5}, AND pos 2's finisher must be L1.
// L3 can't finish at pos 1 simultaneously with L1 — so this permutation only
// matches if L5 AND L3 AND L1 all occupy pos 1, impossible. Selection is
// effectively unsatisfiable. No test here; just documenting.

console.log('\nAll settlement tests passed ✓');
