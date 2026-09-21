import * as fs from 'fs';
import * as path from 'path';
import { ColorModel } from './classifier';

/** Loads src/sensors/color-model.json (rebuild with: npm run fit-colors -- <samples.ndjson>). */
let cached: ColorModel | null = null;
export function getColorModel(): ColorModel {
  if (cached) return cached;
  const file = path.resolve(__dirname, 'color-model.json');
  cached = JSON.parse(fs.readFileSync(file, 'utf8')) as ColorModel;
  return cached;
}
