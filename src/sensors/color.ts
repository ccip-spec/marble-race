// =========================================================================
// Color classifier — v2 (brightness-aware)
// =========================================================================
// File location in your project:  src/sensors/color.ts
//
// What changed vs v1:
//   - Adds a CLEAR (brightness) channel to fingerprints (stored in DB
//     column `fingerprint_c`).
//   - Distance metric is now: 80% normalized-RGB distance + 20% brightness
//     distance. This separates Orange and Red, which have nearly identical
//     RGB% (69/19/12 vs 68/18/15) but very different brightness
//     (Orange C ~ 1679, Red C ~ 808).
//   - Tiebreaker: if the top 2 candidates are within 0.05 normalized-RGB
//     distance, the brighter-match-wins rule kicks in.
//
// DB requirements:
//   The `color_fingerprints` table needs a `c` column. If you haven't
//   added it yet, run:
//     ALTER TABLE color_fingerprints ADD COLUMN c INTEGER NOT NULL DEFAULT 0;
//
// Calibration values (from 50-roll/6-marble session):
//     Yellow   R=1684  G=1065  B= 378  C=3124
//     Orange   R=1226  G= 333  B= 217  C=1679
//     Green    R= 978  G= 795  B= 312  C=2049
//     White    R=1847  G=1333  B= 853  C=3988
//     Red      R= 599  G= 160  B= 136  C= 808
//     Blue     R= 468  G= 658  B= 506  C=1610
// =========================================================================

import { pool } from '../db/pool';

export interface Fingerprint {
  marbleId: string;
  marbleName: string;
  r: number;
  g: number;
  b: number;
  c: number; // brightness / clear channel
}

export interface ColorReading {
  r: number;
  g: number;
  b: number;
  c?: number;
}

export interface ColorMatch {
  marbleId: string;
  marbleName: string;
  distance: number;
  rgbDistance: number;
  brightnessDistance: number;
  tieBroken: boolean;
}

// --- Tunable parameters ---
// Weight for normalized-RGB component of distance metric (0..1).
// Higher = trust hue more, lower = trust brightness more.
// 0.8 means hue dominates, brightness is the tiebreaker for similar hues.
const RGB_WEIGHT = 0.8;
const BRIGHTNESS_WEIGHT = 1 - RGB_WEIGHT;

// Below this normalized-RGB gap, the top 2 candidates are considered "tied"
// and the brightness comparison gets a tiebreaker boost.
const TIE_THRESHOLD = 0.05;

// Maximum acceptable combined distance to call it a match.
// (Was MAX_DISTANCE in v1. Bumped a bit since the metric now mixes
// two scales.)
const MAX_DISTANCE = 0.35;

// =========================================================================
// Load fingerprints for a race (only marbles in this race)
// =========================================================================
export async function loadFingerprints(raceId: string): Promise<Fingerprint[]> {
  const res = await pool.query(
    `SELECT m.id, m.name, cf.r, cf.g, cf.b, COALESCE(cf.c, 0) AS c
       FROM marbles m
       JOIN race_marbles rm ON rm.marble_id = m.id
       JOIN color_fingerprints cf ON cf.marble_id = m.id
      WHERE rm.race_id = $1`,
    [raceId],
  );
  return res.rows.map((row) => ({
    marbleId: row.id,
    marbleName: row.name,
    r: Number(row.r),
    g: Number(row.g),
    b: Number(row.b),
    c: Number(row.c),
  }));
}

// =========================================================================
// Load all fingerprints (used by /sensors/load-color before a race is full)
// =========================================================================
export async function loadFingerprintsGlobal(): Promise<Fingerprint[]> {
  const res = await pool.query(
    `SELECT m.id, m.name, cf.r, cf.g, cf.b, COALESCE(cf.c, 0) AS c
       FROM marbles m
       JOIN color_fingerprints cf ON cf.marble_id = m.id`,
  );
  return res.rows.map((row) => ({
    marbleId: row.id,
    marbleName: row.name,
    r: Number(row.r),
    g: Number(row.g),
    b: Number(row.b),
    c: Number(row.c),
  }));
}

// =========================================================================
// Save fingerprint (called by /marbles/:id/calibrate)
// =========================================================================
export async function saveFingerprint(
  marbleId: string,
  r: number,
  g: number,
  b: number,
  c: number,
): Promise<void> {
  await pool.query(
    `INSERT INTO color_fingerprints (marble_id, r, g, b, c)
        VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (marble_id) DO UPDATE
        SET r = EXCLUDED.r, g = EXCLUDED.g, b = EXCLUDED.b, c = EXCLUDED.c`,
    [marbleId, r, g, b, c],
  );
}

// =========================================================================
// Core classifier: match a reading against a set of fingerprints
// =========================================================================
export function matchColor(
  reading: ColorReading,
  fingerprints: Fingerprint[],
): ColorMatch | null {
  if (fingerprints.length === 0) return null;

  // Use reading.c if provided, otherwise approximate as R+G+B
  const readingC = reading.c ?? reading.r + reading.g + reading.b;

  // Compute (rgbDistance, brightnessDistance, combined) for every fingerprint
  const scored = fingerprints.map((fp) => {
    const rgbDist = normalizedRgbDistance(reading, fp);
    const brightDist = brightnessDistance(readingC, fp.c);
    const combined = RGB_WEIGHT * rgbDist + BRIGHTNESS_WEIGHT * brightDist;
    return { fp, rgbDist, brightDist, combined };
  });

  scored.sort((a, b) => a.combined - b.combined);

  const best = scored[0];
  const second = scored[1];

  // If best is over the max distance, refuse to call it a match.
  if (best.combined > MAX_DISTANCE) return null;

  // Tiebreaker logic: if the top 2 are tight in RGB-space, prefer the
  // one with smaller brightness gap (forces Orange vs Red distinction).
  let tieBroken = false;
  let winner = best;
  if (second && Math.abs(best.rgbDist - second.rgbDist) < TIE_THRESHOLD) {
    // They look alike by hue — pick the one closer in brightness
    if (second.brightDist < best.brightDist) {
      winner = second;
      tieBroken = true;
    }
  }

  return {
    marbleId: winner.fp.marbleId,
    marbleName: winner.fp.marbleName,
    distance: winner.combined,
    rgbDistance: winner.rgbDist,
    brightnessDistance: winner.brightDist,
    tieBroken,
  };
}

// =========================================================================
// Helpers
// =========================================================================

// Normalized RGB distance: each color expressed as (r/sum, g/sum, b/sum)
// then Euclidean distance in that 3D simplex. This removes brightness
// from the comparison so Yellow at any C still looks like Yellow's hue.
function normalizedRgbDistance(a: ColorReading, b: Fingerprint): number {
  const aSum = a.r + a.g + a.b;
  const bSum = b.r + b.g + b.b;
  if (aSum === 0 || bSum === 0) return 1.0;
  const dr = a.r / aSum - b.r / bSum;
  const dg = a.g / aSum - b.g / bSum;
  const db = a.b / aSum - b.b / bSum;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

// Brightness distance: normalized difference in C / max(C).
// Returns 0 when identical, approaches 1 when one is dark and other bright.
function brightnessDistance(aC: number, bC: number): number {
  const max = Math.max(aC, bC);
  if (max === 0) return 0;
  return Math.abs(aC - bC) / max;
}
