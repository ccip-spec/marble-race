/**
 * Rebuild the color model from calibration samples.
 *   npm run fit-colors -- <samples.ndjson> [gain] [atimeMs]
 * Defaults: gain 1, 24 ms. Samples taken at other settings are ignored.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fitModel } from '../src/sensors/classifier';

const file = process.argv[2];
if (!file) { console.error('Usage: npm run fit-colors -- <samples.ndjson> [gain] [atimeMs]'); process.exit(1); }
const gain = Number(process.argv[3] ?? 1), atimeMs = Number(process.argv[4] ?? 24);
const ALIASES = { 'Green': 'Light Green', 'Blue': 'Light Blue', 'Baby Blue': 'Light Blue' };
const samples = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const model = fitModel(samples, { gain, atimeMs }, ALIASES);
const out = path.resolve(__dirname, '../src/sensors/color-model.json');
fs.writeFileSync(out, JSON.stringify(model, null, 1));
console.log(`Model written: ${out}  (gain ${gain}x, ${atimeMs}ms)`);
for (const [n, s] of Object.entries(model.marbles)) console.log(`  ${n.padEnd(12)} ${s.n} samples`);
const skipped = samples.length - Object.values(model.marbles).reduce((a, s) => a + s.n, 0);
if (skipped) console.log(`  (${skipped} samples skipped: other settings, saturated, bad read, or marble with <30 samples)`);
