/**
 * Marble color classifier v3 — per-marble Gaussian model (QDA) + race-level assignment.
 *
 * Features per reading: log(r/s), log(g/s), log(b/s), log(c)  where s = r+g+b.
 *   - The first three are the marble's color "shape" (independent of how bright the read was).
 *   - log(c) is brightness — the only thing that separates White from Black.
 * If a reading is saturated (hit the sensor's max count), brightness is unreliable, so that
 * reading is scored on color shape only (exact Gaussian marginal).
 *
 * Race-level rule: a race has N distinct marbles and N finish passes, each marble finishes once.
 * We pick the pass->marble assignment with the highest total likelihood (exhaustive, N <= 8).
 * A race is held for REVIEW instead of auto-settling when:
 *   - any pass is far from the marble it was assigned to (MAX_D2), or
 *   - the best assignment isn't decisively better than the runner-up (MIN_MARGIN), or
 *   - a marble in the race has no calibration, or sensor settings don't match the model.
 */

export interface ColorReading {
  sensor?: string;
  r: number; g: number; b: number; c: number;
  saturated?: boolean;
  gain?: number;      // sensor gain used for this read (1, 4, 16, 60)
  atimeMs?: number;   // integration time used for this read
}

export interface MarbleStats { n: number; mean: number[]; cov: number[][] }

export interface ColorModel {
  version: 3;
  trainedAt: string;
  settings: { gain: number; atimeMs: number };
  aliases: Record<string, string>;
  /** Stats for the PRIMARY sensor (bottom). Readings with no sensor name, 'bottom' or 'v4' use these. */
  marbles: Record<string, MarbleStats>;
  /** Stats for other sensors, keyed by sensor name (e.g. 'side'). A sensor with no entry is not scored. */
  bySensor?: Record<string, Record<string, MarbleStats>>;
}

export const PRIMARY_SENSOR = 'bottom';
function sensorKey(x: { sensor?: string }): string {
  return !x.sensor || x.sensor === 'v4' ? PRIMARY_SENSOR : x.sensor;
}

/** Thresholds chosen from 747 held-out calibration reads (see PHASE2_CHANGES.md). */
export const MAX_D2 = 100;       // most extreme genuine read in calibration data was 88
export const MIN_MARGIN = 9;     // log-likelihood gap: best order >= ~8,000x likelier than runner-up

export function features(x: ColorReading): number[] | null {
  const s = x.r + x.g + x.b;
  if (!(x.r > 0 && x.g > 0 && x.b > 0 && x.c > 0)) return null;
  return [Math.log(x.r / s), Math.log(x.g / s), Math.log(x.b / s), Math.log(x.c)];
}

export function maxCount(atimeMs: number): number {
  // TCS34725: max count = 1024 * integration cycles (2.4 ms each), capped at 65535
  return Math.min(65535, 1024 * Math.round(atimeMs / 2.4));
}

export function isSaturated(x: ColorReading, atimeMs: number): boolean {
  return !!x.saturated || Math.max(x.r, x.g, x.b, x.c) >= maxCount(atimeMs);
}

// ---------- small linear algebra (4x4 at most) ----------
function invertAndLogDet(A: number[][]): { inv: number[][]; logDet: number } {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  let logDet = 0;
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-15) throw new Error('Singular covariance');
    if (piv !== col) [M[piv], M[col]] = [M[col], M[piv]];
    const p = M[col][col];
    logDet += Math.log(Math.abs(p));
    for (let j = 0; j < 2 * n; j++) M[col][j] /= p;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f !== 0) for (let j = 0; j < 2 * n; j++) M[r][j] -= f * M[col][j];
    }
  }
  return { inv: M.map(row => row.slice(n)), logDet };
}

interface Prepared { mean: number[]; inv: number[][]; logDet: number }
interface PreparedMarble { full: Prepared; shape: Prepared }

const cache = new WeakMap<ColorModel, Map<string, Map<string, PreparedMarble>>>();

function prepareStats(stats: Record<string, MarbleStats>): Map<string, PreparedMarble> {
  const m = new Map<string, PreparedMarble>();
  for (const [name, st] of Object.entries(stats)) {
    const full = invertAndLogDet(st.cov);
    const shapeCov = st.cov.slice(0, 3).map(r => r.slice(0, 3));
    const shape = invertAndLogDet(shapeCov);
    m.set(name, {
      full: { mean: st.mean, inv: full.inv, logDet: full.logDet },
      shape: { mean: st.mean.slice(0, 3), inv: shape.inv, logDet: shape.logDet },
    });
  }
  return m;
}

function prepare(model: ColorModel, sensor: string): Map<string, PreparedMarble> | undefined {
  let bySensor = cache.get(model);
  if (!bySensor) {
    bySensor = new Map([[PRIMARY_SENSOR, prepareStats(model.marbles)]]);
    for (const [k, st] of Object.entries(model.bySensor ?? {})) bySensor.set(k, prepareStats(st));
    cache.set(model, bySensor);
  }
  return bySensor.get(sensor);
}

export function resolveName(model: ColorModel, name: string): string {
  return model.aliases[name] ?? name;
}

export function isCalibrated(model: ColorModel, name: string): boolean {
  return !!model.marbles[resolveName(model, name)];
}

/** True if this reading comes from a sensor that has calibration data. */
export function isScorable(model: ColorModel, x: ColorReading): boolean {
  return !!prepare(model, sensorKey(x)) && !!features(x);
}

/** Score one reading against one marble. d2 = squared Mahalanobis distance. null = cannot score. */
export function scoreReading(model: ColorModel, marbleName: string, x: ColorReading): { ll: number; d2: number } | null {
  const p = prepare(model, sensorKey(x))?.get(resolveName(model, marbleName));
  const f = features(x);
  if (!p || !f) return null;
  const sat = isSaturated(x, model.settings.atimeMs);
  const P = sat ? p.shape : p.full;
  const v = sat ? f.slice(0, 3) : f;
  const d = v.map((xi, i) => xi - P.mean[i]);
  let d2 = 0;
  for (let i = 0; i < d.length; i++) for (let j = 0; j < d.length; j++) d2 += d[i] * P.inv[i][j] * d[j];
  // shape-only reads live in 3 dims; rescale distance so the 4-D threshold applies uniformly
  return { ll: -0.5 * d2 - 0.5 * P.logDet, d2: sat ? d2 * 4 / 3 : d2 };
}

export interface Pass { readings: ColorReading[] }
export interface RaceMarble { lane: number; name: string }

/** Best-guess marble for a single pass (used for the live overlay before the race is complete). */
export function provisionalLane(model: ColorModel, pass: Pass, marbles: RaceMarble[]): number | null {
  let best: { lane: number; ll: number } | null = null;
  for (const m of marbles) {
    let ll = 0, ok = false;
    for (const x of pass.readings) { const s = scoreReading(model, m.name, x); if (s) { ll += s.ll; ok = true; } }
    if (ok && (!best || ll > best.ll)) best = { lane: m.lane, ll };
  }
  return best?.lane ?? null;
}

export interface Resolution {
  ok: boolean;                 // true = safe to auto-settle
  laneByPass: (number | null)[];
  margin: number;
  maxD2: number;
  reviewReason?: string;
}

function permutations(n: number): number[][] {
  const out: number[][] = [];
  const a = Array.from({ length: n }, (_, i) => i);
  const rec = (k: number) => {
    if (k === n) { out.push(a.slice()); return; }
    for (let i = k; i < n; i++) { [a[k], a[i]] = [a[i], a[k]]; rec(k + 1); [a[k], a[i]] = [a[i], a[k]]; }
  };
  rec(0);
  return out;
}

/**
 * Assign each of N passes to exactly one of the N race marbles.
 * passes must be in crossing order; laneByPass[i] = starting lane of the marble that made pass i.
 */
export function resolveRace(model: ColorModel, passes: Pass[], marbles: RaceMarble[]): Resolution {
  const N = marbles.length;
  const fail = (reviewReason: string): Resolution => ({ ok: false, laneByPass: passes.map(() => null), margin: 0, maxD2: Infinity, reviewReason });
  if (passes.length !== N) return fail(`Expected ${N} finish passes, got ${passes.length}`);
  if (N > 8) return fail('Too many marbles for exact assignment');
  const missing = marbles.filter(m => !isCalibrated(model, m.name)).map(m => m.name);
  if (missing.length) return fail(`No calibration data for: ${missing.join(', ')}`);
  const usable: ColorReading[][] = [];
  for (const p of passes) {
    for (const x of p.readings) {
      if ((x.gain != null && x.gain !== model.settings.gain) || (x.atimeMs != null && x.atimeMs !== model.settings.atimeMs)) {
        return fail(`Sensor settings (gain ${x.gain}x, ${x.atimeMs}ms) differ from calibration (gain ${model.settings.gain}x, ${model.settings.atimeMs}ms)`);
      }
    }
    // readings from uncalibrated sensors or with a dead channel are kept for audit but not scored
    const u = p.readings.filter(x => isScorable(model, x));
    if (u.length === 0) return fail('A finish pass has no usable reading from a calibrated sensor (sensor dropout?)');
    usable.push(u);
  }

  // score[i][j] = log-likelihood that pass i was marble j; d2[i][j] = worst reading distance
  const score: number[][] = [], dist: number[][] = [];
  for (const readings of usable) {
    const srow: number[] = [], drow: number[] = [];
    for (const m of marbles) {
      let ll = 0, worst = 0;
      for (const x of readings) { const s = scoreReading(model, m.name, x)!; ll += s.ll; worst = Math.max(worst, s.d2); }
      srow.push(ll); drow.push(worst);
    }
    score.push(srow); dist.push(drow);
  }

  let best = -Infinity, second = -Infinity, bestPerm: number[] = [];
  for (const perm of permutations(N)) {
    let t = 0;
    for (let i = 0; i < N; i++) t += score[i][perm[i]];
    if (t > best) { second = best; best = t; bestPerm = perm; }
    else if (t > second) second = t;
  }
  const margin = best - second;
  const maxD2 = Math.max(...bestPerm.map((j, i) => dist[i][j]));
  const laneByPass = bestPerm.map(j => marbles[j].lane);

  let reviewReason: string | undefined;
  if (maxD2 > MAX_D2) reviewReason = `A reading doesn't match its marble well (distance ${maxD2.toFixed(0)} > ${MAX_D2})`;
  else if (margin < MIN_MARGIN) reviewReason = `Finish order not decisive (margin ${margin.toFixed(1)} < ${MIN_MARGIN})`;
  return { ok: !reviewReason, laneByPass, margin, maxD2, reviewReason };
}

/** Fit a model from labeled samples (all taken at the same gain/integration). */
export function fitModel(samples: (ColorReading & { marble: string })[], settings: { gain: number; atimeMs: number },
  aliases: Record<string, string> = {}): ColorModel {
  const bySensor = new Map<string, Map<string, number[][]>>();
  for (const s of samples) {
    // strict: a sample must SAY which gain/integration it was taken at (never assumed)
    if (s.gain !== settings.gain || (s.atimeMs ?? settings.atimeMs) !== settings.atimeMs) continue;
    if (isSaturated(s, settings.atimeMs)) continue;   // saturated reads would distort brightness stats
    const f = features(s);
    if (!f) continue;
    const name = aliases[s.marble] ?? s.marble;
    const key = sensorKey(s);
    if (!bySensor.has(key)) bySensor.set(key, new Map());
    const by = bySensor.get(key)!;
    if (!by.has(name)) by.set(name, []);
    by.get(name)!.push(f);
  }
  const stats = (by: Map<string, number[][]>) => {
  const marbles: Record<string, MarbleStats> = {};
  for (const [name, F] of by) {
    if (F.length < 30) continue; // not enough data to trust a covariance
    const n = F.length;
    const mean = [0, 1, 2, 3].map(i => F.reduce((a, f) => a + f[i], 0) / n);
    const cov = [0, 1, 2, 3].map(i => [0, 1, 2, 3].map(j =>
      F.reduce((a, f) => a + (f[i] - mean[i]) * (f[j] - mean[j]), 0) / (n - 1) + (i === j ? 1e-6 : 0)));
    marbles[name] = { n, mean, cov };
  }
  return marbles;
  };
  const other: Record<string, Record<string, MarbleStats>> = {};
  for (const [k, by] of bySensor) if (k !== PRIMARY_SENSOR) other[k] = stats(by);
  return {
    version: 3, trainedAt: new Date().toISOString(), settings, aliases,
    marbles: stats(bySensor.get(PRIMARY_SENSOR) ?? new Map()),
    ...(Object.keys(other).length ? { bySensor: other } : {}),
  };
}
