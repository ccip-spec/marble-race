/**
 * Seeds the 6 race marbles with their color fingerprints (latest calibration).
 * Safe to re-run. Run after migrations: npm run seed
 */
import { pool } from './pool';

const MARBLES = [
  { name: 'Yellow', r: 1684, g: 1065, b: 378, c: 3124 },
  { name: 'Orange', r: 1226, g: 333,  b: 217, c: 1679 },
  { name: 'Green',  r: 978,  g: 795,  b: 312, c: 2049 },
  { name: 'White',  r: 1847, g: 1333, b: 853, c: 3988 },
  { name: 'Red',    r: 599,  g: 160,  b: 136, c: 808 },
  { name: 'Blue',   r: 468,  g: 658,  b: 506, c: 1610 },
];

async function seed() {
  for (const m of MARBLES) {
    const existing = await pool.query(`SELECT id FROM marbles WHERE name = $1`, [m.name]);
    const marbleId: string = existing.rows.length > 0
      ? existing.rows[0].id
      : (await pool.query(`INSERT INTO marbles (name, base_probability) VALUES ($1, $2) RETURNING id`,
          [m.name, 1 / MARBLES.length])).rows[0].id;
    await pool.query(
      `INSERT INTO color_fingerprints (marble_id, r, g, b, clear_val, c, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (marble_id) DO UPDATE SET r = EXCLUDED.r, g = EXCLUDED.g, b = EXCLUDED.b,
         clear_val = EXCLUDED.clear_val, c = EXCLUDED.c, updated_at = NOW()`,
      [marbleId, m.r, m.g, m.b, m.c, m.c],
    );
    console.log(`${m.name.padEnd(7)} R:${m.r} G:${m.g} B:${m.b} C:${m.c}`);
  }
  console.log(`\nDone. ${MARBLES.length} marbles seeded.`);
}

seed().then(() => pool.end()).catch(err => { console.error(err); process.exit(1); });
