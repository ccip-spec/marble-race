import { BetSelection } from '../types';

interface Component {
  lanes: Set<number>;
  positions: Set<number>;
  cells: { lane: number; position: number }[];
}

function findComponents(selection: BetSelection): Component[] {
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

function componentSatisfied(component: Component, order: number[]): boolean {
  const { lanes, positions, cells } = component;

  if (lanes.size === 1) {
    const lane = [...lanes][0];
    const actualPos = order.indexOf(lane) + 1;
    return positions.has(actualPos);
  }
  if (positions.size === 1) {
    const pos = [...positions][0];
    const actualLane = order[pos - 1];
    return lanes.has(actualLane);
  }

  // Complete rectangle: "all these lanes to finish in any of these positions"
  if (cells.length === lanes.size * positions.size) {
    for (const lane of lanes) {
      const actualPos = order.indexOf(lane) + 1;
      if (!positions.has(actualPos)) return false;
    }
    return true;
  }

  // Partial mixed: strict both-constraints semantics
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

export function isWinningSelection(selection: BetSelection, finishingOrder: number[]): boolean {
  const hasCells = selection.cells.length > 0;
  const hasH2H = selection.h2h && selection.h2h.length > 0;
  if (!hasCells && !hasH2H) return false;

  // H2H: winner finishes ahead of loser in the order
  if (selection.h2h) {
    for (const pair of selection.h2h) {
      const winnerPos = finishingOrder.indexOf(pair.winnerLane);
      const loserPos = finishingOrder.indexOf(pair.loserLane);
      if (winnerPos === -1 || loserPos === -1) return false;
      if (winnerPos >= loserPos) return false;
    }
  }

  // Position cells: check components
  if (hasCells) {
    const components = findComponents(selection);
    for (const comp of components) {
      if (!componentSatisfied(comp, finishingOrder)) return false;
    }
  }
  return true;
}
