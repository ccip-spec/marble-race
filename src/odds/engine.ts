import { GridCell, BetSelection, Marble } from '../types';
import { config } from '../config';

/**
 * Probability model:
 *   Each marble has a base win probability p_i (sum to 1).
 *   We use the Plackett-Luce model: given remaining marbles, the probability
 *   of picking marble i next is p_i / sum(p_remaining).
 *   This naturally handles unequal probabilities and gives correct marginal
 *   probabilities for any finish position.
 *
 * For equal probabilities (p_i = 1/N), this reduces to:
 *   P(any specific permutation) = 1/N!
 *   P(lane L in position P) = 1/N
 *   P(lane L in position P AND lane L' in position P') = 1/(N*(N-1))  (for L≠L', P≠P')
 */

export interface OddsInput {
  marbles: Marble[];
  selection: BetSelection;
  houseEdge?: number;
  minOdds?: number;
  maxOdds?: number;
}

export interface OddsResult {
  trueProbability: number;    // fair probability [0,1]
  impliedProbability: number; // after house edge
  decimalOdds: number;        // clamped
  valid: boolean;             // false if selection is logically impossible
  reason?: string;
}

/**
 * Validate selection structure.
 *
 * A selection defines a *pattern* the finish order must match:
 *   - Each cell (lane L, position P) means "L is acceptable in position P"
 *   - Multiple lanes in the same position (OR): any of them can finish there
 *   - Same lane in multiple positions (TOP-N): that lane can finish in any of those positions
 *   - Multiple positions selected: all of them must be satisfied
 *
 * The only structural invalid cases:
 *   - Out-of-range lane or position
 *   - Exact duplicate cell (same lane+position listed twice)
 *   - Empty selection
 *   - Unsatisfiable: a selected position has no acceptable lanes, or
 *     no consistent assignment exists across positions (we detect this
 *     during enumeration, not here).
 */
function validateSelection(selection: BetSelection, numLanes: number): { ok: boolean; reason?: string } {
  const hasCells = selection.cells.length > 0;
  const hasH2H = selection.h2h && selection.h2h.length > 0;
  if (!hasCells && !hasH2H) return { ok: false, reason: 'Empty selection' };
  if (selection.totals && selection.totals.length > 0) {
    return { ok: false, reason: 'Totals markets are not open yet' };
  }

  // Validate cells
  const seen = new Set<string>();
  for (const c of selection.cells) {
    if (!Number.isInteger(c.lane) || c.lane < 1 || c.lane > numLanes) {
      return { ok: false, reason: `Invalid lane ${c.lane}` };
    }
    if (!Number.isInteger(c.position) || c.position < 1 || c.position > numLanes) {
      return { ok: false, reason: `Invalid position ${c.position}` };
    }
    const key = `${c.lane}:${c.position}`;
    if (seen.has(key)) return { ok: false, reason: `Duplicate cell (lane ${c.lane}, position ${c.position})` };
    seen.add(key);
  }

  // Validate h2h pairs
  if (selection.h2h) {
    const seenPairs = new Set<string>();
    for (const pair of selection.h2h) {
      if (!Number.isInteger(pair.winnerLane) || pair.winnerLane < 1 || pair.winnerLane > numLanes) {
        return { ok: false, reason: `Invalid winner lane ${pair.winnerLane}` };
      }
      if (!Number.isInteger(pair.loserLane) || pair.loserLane < 1 || pair.loserLane > numLanes) {
        return { ok: false, reason: `Invalid loser lane ${pair.loserLane}` };
      }
      if (pair.winnerLane === pair.loserLane) {
        return { ok: false, reason: `H2H pair has same lane on both sides (L${pair.winnerLane})` };
      }
      const key = `${pair.winnerLane}>${pair.loserLane}`;
      if (seenPairs.has(key)) return { ok: false, reason: `Duplicate H2H pair (L${pair.winnerLane} > L${pair.loserLane})` };
      // Conflict: A>B AND B>A
      if (seenPairs.has(`${pair.loserLane}>${pair.winnerLane}`)) {
        return { ok: false, reason: `Conflicting H2H pairs (L${pair.winnerLane} vs L${pair.loserLane})` };
      }
      seenPairs.add(key);
    }
  }

  return { ok: true };
}

/**
 * Compute probability via Plackett-Luce.
 *
 * For an AND across positions with OR groups at each position, we enumerate
 * valid (lane, position) assignments. With N=8 this is cheap.
 *
 * Algorithm:
 *  1. Group selection cells by position: position -> Set<lane>.
 *  2. Sort positions ascending (must be filled in finish order for P-L to apply
 *     cleanly).
 *  3. Enumerate all injective assignments that pick one lane per selected
 *     position from that position's OR group, with no lane repeated across
 *     positions.
 *  4. For each assignment, compute P(that partial finish) using P-L:
 *     we need to sum probabilities over all ways to fill the UNSELECTED
 *     positions between & after, but because P-L is consistent, summing over
 *     all completions of unselected positions in between reduces exactly to
 *     the product formula for the specified positions IF they are a contiguous
 *     prefix. When they aren't contiguous, we still get a clean closed form:
 *
 *     P(specified positions filled as given) =
 *       sum over orderings of the "gap" marbles of P(full ordering).
 *
 *     For equal probabilities this simplifies to
 *        (N - k)! / N!   where k = number of specified positions.
 *     In the general P-L case with k specified positions at indices
 *     p_1 < p_2 < ... < p_k filled by lanes L_1..L_k, we compute:
 *
 *        P = sum_{permutations of remaining marbles into remaining slots}
 *            product over all N slots of (p_slot / sum remaining)
 *
 *     For small N (<=8) we just enumerate the remaining slot orderings.
 *     For N=8 and k=1, that's 7! = 5040 — still fine but we can shortcut.
 *
 * Shortcut: since P-L is symmetric over unspecified positions' ORDER (summing
 * over all orderings of the gap marbles reconstructs the marginal), we have:
 *
 *   P(specified = L_1 at p_1, ..., L_k at p_k)
 *     = P(L_1 finishes at p_1, L_2 at p_2, ..., L_k at p_k, others anywhere)
 *
 * We compute this by a recursive marginalization: at each finish step 1..N,
 * we either have a constraint (must be specific lane) or we marginalize over
 * all remaining non-constrained lanes. The marginalization at an unconstrained
 * step simply "passes through" in probability 1 total — meaning the probability
 * of reaching the next constrained step, given we got here, is the sum over
 * all orderings of intervening marbles. This can be computed efficiently but
 * enumerating permutations of at most 7 items (5040) is totally fine for our
 * use, and much easier to verify.
 */
function permute<T>(arr: T[]): T[][] {
  if (arr.length <= 1) return [arr.slice()];
  const result: T[][] = [];
  for (let i = 0; i < arr.length; i++) {
    const rest = arr.slice(0, i).concat(arr.slice(i + 1));
    for (const p of permute(rest)) result.push([arr[i], ...p]);
  }
  return result;
}

function probabilityOfOrdering(order: Marble[]): number {
  let remainingSum = order.reduce((s, m) => s + m.baseProbability, 0);
  let prob = 1;
  for (const m of order) {
    if (remainingSum <= 0) return 0;
    prob *= m.baseProbability / remainingSum;
    remainingSum -= m.baseProbability;
  }
  return prob;
}

/**
 * Identify connected components in the selection's bipartite graph
 * (lanes <-> positions connected by cells).
 * Returns an array of components, each with its lanes and positions.
 */
interface Component {
  lanes: Set<number>;
  positions: Set<number>;
  cells: { lane: number; position: number }[];
}

function findComponents(selection: BetSelection): Component[] {
  // Union-find over {lane:L, pos:P} nodes
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    if (parent.get(x) !== x) parent.set(x, find(parent.get(x)!));
    return parent.get(x)!;
  };
  const union = (a: string, b: string) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const c of selection.cells) {
    const laneKey = `L${c.lane}`, posKey = `P${c.position}`;
    if (!parent.has(laneKey)) parent.set(laneKey, laneKey);
    if (!parent.has(posKey)) parent.set(posKey, posKey);
    union(laneKey, posKey);
  }
  // Group cells by root
  const byRoot = new Map<string, Component>();
  for (const c of selection.cells) {
    const root = find(`L${c.lane}`);
    if (!byRoot.has(root)) byRoot.set(root, { lanes: new Set(), positions: new Set(), cells: [] });
    const comp = byRoot.get(root)!;
    comp.lanes.add(c.lane);
    comp.positions.add(c.position);
    comp.cells.push({ lane: c.lane, position: c.position });
  }
  return Array.from(byRoot.values());
}

/**
 * Check if a finish order satisfies a single component.
 * Semantics per component:
 *   - Single position, one or more lanes: position-based. Actual finisher at that
 *     position must be in the lane set.
 *   - Single lane, one or more positions: lane-based. That lane's finishing
 *     position must be in the position set.
 *   - Mixed (multiple of both): the cells form a pattern. A permutation matches
 *     iff there's an injective mapping from selected positions in this component
 *     to selected lanes such that each (lane, position) pairing is a cell in
 *     the component, AND the permutation's finishers at those positions equal
 *     the mapped lanes, AND any remaining selected lanes (unmapped) finish in
 *     one of their selected positions that's not already mapped.
 *
 *   Practically for N=8 we just enumerate valid (lane <- position) assignments
 *   within the component and check if any match the permutation.
 */
function componentSatisfied(component: Component, order: number[]): boolean {
  const { lanes, positions, cells } = component;

  // Single lane component (pure top-N)
  if (lanes.size === 1) {
    const lane = [...lanes][0];
    const actualPos = order.indexOf(lane) + 1;
    return positions.has(actualPos);
  }

  // Single position component (pure OR)
  if (positions.size === 1) {
    const pos = [...positions][0];
    const actualLane = order[pos - 1];
    return lanes.has(actualLane);
  }

  // Check if the component's cells form a COMPLETE rectangle
  // (every selected lane × every selected position has a cell).
  // If so AND there are multiple positions, use lane-based semantics:
  //   each selected lane must finish in one of the selected positions.
  // This gives the "N lanes to finish in top K positions" bet.
  const isCompleteRectangle = cells.length === lanes.size * positions.size;
  if (isCompleteRectangle) {
    for (const lane of lanes) {
      const actualPos = order.indexOf(lane) + 1;
      if (!positions.has(actualPos)) return false;
    }
    return true;
  }

  // Partial mixed component: strict semantics.
  // Every selected LANE must finish in one of its selected positions,
  // AND every selected POSITION must have its finisher in its selected lanes.
  const cellsByLane = new Map<number, Set<number>>();
  const cellsByPos = new Map<number, Set<number>>();
  for (const c of cells) {
    if (!cellsByLane.has(c.lane)) cellsByLane.set(c.lane, new Set());
    cellsByLane.get(c.lane)!.add(c.position);
    if (!cellsByPos.has(c.position)) cellsByPos.set(c.position, new Set());
    cellsByPos.get(c.position)!.add(c.lane);
  }
  for (const [lane, laneCells] of cellsByLane.entries()) {
    const actualPos = order.indexOf(lane) + 1;
    if (!laneCells.has(actualPos)) return false;
  }
  for (const [pos, posCells] of cellsByPos.entries()) {
    const actualFinisher = order[pos - 1];
    if (!posCells.has(actualFinisher)) return false;
  }
  return true;
}

export function orderingMatchesSelection(order: number[], selection: BetSelection): boolean {
  // Check H2H pairs: winnerLane must finish ahead (lower index) of loserLane
  if (selection.h2h && selection.h2h.length > 0) {
    for (const pair of selection.h2h) {
      const winnerPos = order.indexOf(pair.winnerLane);
      const loserPos = order.indexOf(pair.loserLane);
      if (winnerPos === -1 || loserPos === -1) return false;
      if (winnerPos >= loserPos) return false;  // winner must come first
    }
  }

  // Check position-cell components
  if (selection.cells.length > 0) {
    const components = findComponents(selection);
    for (const comp of components) {
      if (!componentSatisfied(comp, order)) return false;
    }
  }

  return true;
}

export function computeOdds(input: OddsInput): OddsResult {
  const { marbles, selection } = input;
  const houseEdge = input.houseEdge ?? config.houseEdge;
  const minOdds = input.minOdds ?? config.minDecimalOdds;
  const maxOdds = input.maxOdds ?? config.maxDecimalOdds;
  const N = marbles.length;

  const validation = validateSelection(selection, N);
  if (!validation.ok) {
    return { trueProbability: 0, impliedProbability: 0, decimalOdds: 0, valid: false, reason: validation.reason };
  }

  // Enumerate all permutations of marbles. For each, check if it matches the selection.
  // For N=8 this is 40320 permutations — trivial on a modern CPU. Could be optimized
  // for larger N, but at N=8 exhaustive enumeration is the clearest correct solution.
  let trueProb = 0;
  const laneToMarble = new Map(marbles.map(m => [m.lane, m]));
  const allLanes = marbles.map(m => m.lane);

  for (const perm of permute(allLanes)) {
    if (!orderingMatchesSelection(perm, selection)) continue;
    // Probability of this specific ordering under Plackett-Luce
    const ordered = perm.map(lane => laneToMarble.get(lane)!);
    trueProb += probabilityOfOrdering(ordered);
  }

  if (trueProb <= 0) {
    return {
      trueProbability: 0, impliedProbability: 0, decimalOdds: maxOdds,
      valid: false, reason: 'No valid finish order satisfies this selection',
    };
  }

  // Reject selections with no risk — anything ≥ 99.9% is effectively a guaranteed
  // win and shouldn't be acceptable as a bet (infinite stake pump otherwise).
  if (trueProb >= 0.999) {
    return {
      trueProbability: trueProb, impliedProbability: 1, decimalOdds: 1,
      valid: false, reason: 'Selection covers all possible outcomes',
    };
  }

  trueProb = Math.max(0, Math.min(1, trueProb));
  const implied = Math.min(1, trueProb * (1 + houseEdge));
  let decimalOdds = implied > 0 ? 1 / implied : maxOdds;
  // Never clamp UP: raising short odds to the floor would give the bettor positive EV.
  if (decimalOdds < minOdds) {
    return {
      trueProbability: trueProb, impliedProbability: implied, decimalOdds: 0,
      valid: false, reason: `Odds too short (below ${minOdds})`,
    };
  }
  decimalOdds = Math.min(maxOdds, decimalOdds);

  return {
    trueProbability: trueProb,
    impliedProbability: implied,
    decimalOdds: Number(decimalOdds.toFixed(4)),
    valid: true,
  };
}
