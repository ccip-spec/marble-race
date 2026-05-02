/**
 * Seeds the database with the 8 calibrated marbles and their RGB fingerprints.
 * Run once after migrations: npm run seed
 */
import { pool } from './pool';

const MARBLES = [
  { name: 'Dark Blue',  r: 30, g: 33, b: 37, clear: 1100 },
  { name: 'Dark Green', r: 33, g: 49, b: 17, clear: 1600 },
  { name: 'Yellow',     r: 55, g: 34, b: 11, clear: 4900 },
  { name: 'Orange',     r: 73, g: 15, b: 11, clear: 3300 },
  { name: 'Black',      r: 38, g: 37, b: 25, clear: 370 },
  { name: 'White',      r: 48, g: 33, b: 19, clear: 9500 },
  { name: 'Red',        r: 69, g: 17, b: 14, clear: 1800 },
  { name: 'Baby Blue',  r: 20, g: 44, b: 36, clear: 2800 },
];

async function seed() {
  for (const m of MARBLES) {
    // Insert marble (or get existing by name)
    const existing = await pool.query(`SELECT id FROM marbles WHERE name = $1`, [m.name]);
    let marbleId: string;
    if (existing.rows.length > 0) {
      marbleId = existing.rows[0].id;
      console.log(`Marble "${m.name}" exists (${marbleId})`);
    } else {
      const ins = await pool.query(
        `INSERT INTO marbles (name, base_probability) VALUES ($1, $2) RETURNING id`,
        [m.name, 0.125],
      );
      marbleId = ins.rows[0].id;
      console.log(`Created marble "${m.name}" (${marbleId})`);
    }

    // Upsert fingerprint
    await pool.query(
      `INSERT INTO color_fingerprints (marble_id, r, g, b, clear_val, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (marble_id) DO UPDATE SET r = EXCLUDED.r, g = EXCLUDED.g, b = EXCLUDED.b,
         clear_val = EXCLUDED.clear_val, updated_at = NOW()`,
      [marbleId, m.r, m.g, m.b, m.clear],
    );
    console.log(`  -> fingerprint saved (R:${m.r} G:${m.g} B:${m.b} C:${m.clear})`);
  }
  console.log('\nDone. 8 marbles seeded with fingerprints.');
}

seed()
  .then(() => process.exit(0))
  .catch(err => { console.error(err); process.exit(1); });
