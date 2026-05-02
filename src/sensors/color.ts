import { pool } from '../db/pool';

export interface ColorFingerprint {
  marbleId: string;
  marbleName: string;
  r: number;   // calibrated RGB values (0-255)
  g: number;
  b: number;
  clear: number; // ambient brightness baseline
}

/**
 * Given a reading from a TCS34725 color sensor, find which marble it is.
 * Simple Euclidean distance in normalized RGB space; good enough if the 8
 * marble colors are visually distinct.
 *
 * Returns null if the best match is too ambiguous (used for sanity checks).
 */
export function matchColor(
  reading: { r: number; g: number; b: number },
  fingerprints: ColorFingerprint[],
): { marbleId: string; marbleName: string; distance: number } | null {
  if (fingerprints.length === 0) return null;

  // Normalize to remove brightness variation
  const normalize = (r: number, g: number, b: number) => {
    const sum = r + g + b;
    if (sum === 0) return [0, 0, 0] as const;
    return [r / sum, g / sum, b / sum] as const;
  };

  const [rn, gn, bn] = normalize(reading.r, reading.g, reading.b);

  let best: ColorFingerprint | null = null;
  let bestDist = Infinity;
  let secondBest = Infinity;

  for (const fp of fingerprints) {
    const [fr, fg, fb] = normalize(fp.r, fp.g, fp.b);
    const d = Math.sqrt((rn - fr) ** 2 + (gn - fg) ** 2 + (bn - fb) ** 2);
    if (d < bestDist) {
      secondBest = bestDist;
      bestDist = d;
      best = fp;
    } else if (d < secondBest) {
      secondBest = d;
    }
  }

  if (!best) return null;
  // Reject ambiguous matches (best and 2nd-best too close)
  if (bestDist > 0.15) return null;                    // absolute threshold
  if (secondBest !== Infinity && bestDist > 0.6 * secondBest) return null; // must be clearly the winner
  return { marbleId: best.marbleId, marbleName: best.marbleName, distance: bestDist };
}

export async function saveFingerprint(marbleId: string, r: number, g: number, b: number, clear: number) {
  await pool.query(
    `INSERT INTO color_fingerprints (marble_id, r, g, b, clear_val, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (marble_id) DO UPDATE SET r = EXCLUDED.r, g = EXCLUDED.g, b = EXCLUDED.b,
       clear_val = EXCLUDED.clear_val, updated_at = NOW()`,
    [marbleId, r, g, b, clear],
  );
}

export async function loadFingerprints(raceId: string): Promise<ColorFingerprint[]> {
  const res = await pool.query(
    `SELECT cf.marble_id, m.name, cf.r, cf.g, cf.b, cf.clear_val
       FROM color_fingerprints cf
       JOIN marbles m ON m.id = cf.marble_id
       JOIN race_marbles rm ON rm.marble_id = m.id
      WHERE rm.race_id = $1`,
    [raceId],
  );
  return res.rows.map(row => ({
    marbleId: row.marble_id,
    marbleName: row.name,
    r: Number(row.r),
    g: Number(row.g),
    b: Number(row.b),
    clear: Number(row.clear_val),
  }));
}

/**
 * All known (calibrated) marbles across the whole system — used at load time
 * when we don't yet know which marbles are in the current race.
 */
export async function loadFingerprintsGlobal(): Promise<ColorFingerprint[]> {
  const res = await pool.query(
    `SELECT cf.marble_id, m.name, cf.r, cf.g, cf.b, cf.clear_val
       FROM color_fingerprints cf
       JOIN marbles m ON m.id = cf.marble_id
      WHERE m.active = TRUE`,
  );
  return res.rows.map(row => ({
    marbleId: row.marble_id,
    marbleName: row.name,
    r: Number(row.r),
    g: Number(row.g),
    b: Number(row.b),
    clear: Number(row.clear_val),
  }));
}
