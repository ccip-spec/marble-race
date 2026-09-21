/**
 * Classifier tests on REAL calibration reads. Fit on 80%, test on the held-out 20% (5 folds).
 * Run: npx tsx src/tests/classifier.test.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { fitModel, resolveRace, provisionalLane, scoreReading, ColorReading, ColorModel, Pass } from '../sensors/classifier';

let passed = 0;
function ok(c: boolean, m: string) { if (!c) { console.error(`  FAIL  ${m}`); process.exit(1); } passed++; }
function section(t: string) { console.log(`\n== ${t}`); }

type S = ColorReading & { marble: string };
const all: S[] = fs.readFileSync(path.join(__dirname, 'fixtures/samples_1x.ndjson'), 'utf8')
  .split('\n').filter(Boolean).map(l => JSON.parse(l));
const NAMES = [...new Set(all.map(s => s.marble))].sort();
const settings = { gain: 1, atimeMs: 24 };

function mulberry32(a: number) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rand = mulberry32(2026);
const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)];
function shuffle<T>(a: T[]) { const b = a.slice(); for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; }

section('Per-read accuracy on held-out reads (5-fold)');
let correct = 0, total = 0;
const folds: { model: ColorModel; test: S[] }[] = [];
for (let f = 0; f < 5; f++) {
  const train = all.filter((_, i) => i % 5 !== f), test = all.filter((_, i) => i % 5 === f);
  const model = fitModel(train, settings);
  folds.push({ model, test });
  const lineup = NAMES.map((name, i) => ({ lane: i + 1, name }));
  for (const s of test) {
    const lane = provisionalLane(model, { readings: [s] }, lineup);
    total++; if (lane === NAMES.indexOf(s.marble) + 1) correct++;
  }
}
ok(correct / total >= 0.99, `per-read accuracy ${(correct / total * 100).toFixed(1)}% >= 99% (7-way, hardest case)`);
console.log(`  ok  ${correct}/${total} held-out reads correct (${(correct / total * 100).toFixed(2)}%) choosing among all 7 marbles`);

section('Full races: 3,000 random 6-marble lineups from held-out reads, random crossing order');
{
  let wrongAuto = 0, review = 0, right = 0;
  for (let t = 0; t < 3000; t++) {
    const { model, test } = folds[t % 5];
    const lineupNames = shuffle(NAMES).slice(0, 6);
    const marbles = lineupNames.map((name, i) => ({ lane: i + 1, name }));
    const finishOrder = shuffle(marbles);                         // true crossing order
    const passes: Pass[] = finishOrder.map(m => ({ readings: [pick(test.filter(s => s.marble === m.name))] }));
    const r = resolveRace(model, passes, marbles);
    const isRight = r.laneByPass.every((lane, i) => lane === finishOrder[i].lane);
    if (!r.ok) review++; else if (isRight) right++; else wrongAuto++;
  }
  ok(wrongAuto === 0, `no race auto-settled on a wrong order (${wrongAuto})`);
  ok(review / 3000 < 0.03, `held for review ${(review / 30).toFixed(2)}% (< 3%)`);
  console.log(`  ok  ${right} auto-settled correctly, ${review} held for review, 0 wrong`);
}

section('Two sensors per pass (bottom + side) — both readings count');
{
  const { model, test } = folds[0];
  const marbles = NAMES.slice(0, 6).map((name, i) => ({ lane: i + 1, name }));
  const passes = marbles.map(m => { const rs = test.filter(s => s.marble === m.name); return { readings: [rs[0], rs[1]] }; });
  const r = resolveRace(model, passes, marbles);
  ok(r.ok && r.laneByPass.join() === marbles.map(m => m.lane).join(), 'two readings per pass resolve correctly');
  console.log(`  ok  dual-reading passes resolve (margin ${r.margin.toFixed(0)})`);
}

section('One-of-each rule fixes a misread (every fold searched)');
{
  let tried = 0, fixed = 0;
  for (const { model, test } of folds) {
    for (const s of test) {
      // a 6-marble lineup containing this marble
      const others = NAMES.filter(n => n !== s.marble).slice(0, 5);
      const marbles = [s.marble, ...others].map((name, i) => ({ lane: i + 1, name }));
      const alone = provisionalLane(model, { readings: [s] }, marbles);
      if (alone === 1) continue;                       // read correctly on its own
      tried++;
      const passes = marbles.map(m => ({ readings: [m.name === s.marble ? s : test.find(x => x.marble === m.name)!] }));
      const r = resolveRace(model, passes, marbles);
      const right = r.laneByPass.join() === marbles.map(m => m.lane).join();
      ok(right || !r.ok, `misread ${s.marble} is either corrected or held for review (never auto-settled wrong)`);
      if (right) fixed++;
      console.log(`  ok  held-out ${s.marble} read alone as lane ${alone} (${marbles[alone! - 1].name}); in-race result: ${right ? 'CORRECTED' : 'held for review'}`);
    }
  }
  ok(tried > 0, 'found at least one real misread to test against');
}

section('Safety: things that must be held for review, never auto-settled');
{
  const { model, test } = folds[0];
  const lineup = ['White', 'Red', 'Orange', 'Light Blue', 'Light Green', 'Dark Blue'];
  const marbles = lineup.map((name, i) => ({ lane: i + 1, name }));
  const good = (): Pass[] => marbles.map(m => ({ readings: [test.find(s => s.marble === m.name)! as ColorReading] }));

  // 1) Empty-chute phantom trigger replaces a real marble
  const phantom = good(); phantom[2] = { readings: [{ r: 120, g: 110, b: 95, c: 330 }] };
  let r = resolveRace(model, phantom, marbles);
  ok(!r.ok, `phantom (empty chute) read -> review: "${r.reviewReason}"`);

  // 2) A marble that isn't in this race crossed (Yellow in a race without Yellow)
  const foreign = good(); foreign[0] = { readings: [test.find(s => s.marble === 'Yellow')!] };
  r = resolveRace(model, foreign, marbles);
  ok(!r.ok, `marble not in race -> review: "${r.reviewReason}"`);

  // 3) Sensor running at a different gain than calibration (the old 16x Black mistake)
  const wrongGain = good(); wrongGain[1] = { readings: [{ ...wrongGain[1].readings[0], gain: 16 }] };
  r = resolveRace(model, wrongGain, marbles);
  ok(!r.ok && /differ from calibration/.test(r.reviewReason!), `gain mismatch -> review: "${r.reviewReason}"`);

  // 4) Uncalibrated marble in the lineup
  r = resolveRace(model, good(), [...marbles.slice(0, 5), { lane: 6, name: 'Black' }]);
  ok(!r.ok && /No calibration/.test(r.reviewReason!), `uncalibrated marble -> review: "${r.reviewReason}"`);

  // 5) Wrong number of passes
  r = resolveRace(model, good().slice(0, 5), marbles);
  ok(!r.ok, `5 passes for 6 marbles -> review: "${r.reviewReason}"`);

  // 6) Sensor dropout (zero channel)
  const zero = good(); zero[3] = { readings: [{ r: 0, g: 0, b: 0, c: 0 }] };
  ok(!resolveRace(model, zero, marbles).ok, 'zero reading -> review');
  console.log('  ok  phantom, foreign marble, gain mismatch, uncalibrated, wrong count, dropout all held');
}

section('Per-sensor models: side sensor is ignored until calibrated');
{
  const { model, test } = folds[0];
  const marbles = NAMES.slice(0, 6).map((name, i) => ({ lane: i + 1, name }));
  const bottom = (n: string) => ({ ...test.find(s => s.marble === n)!, sensor: 'bottom' });
  // side sensor sees the marble much dimmer (different angle) — would look "far off" against the bottom model
  const side = (n: string) => { const x = test.find(s => s.marble === n)!; return { sensor: 'side', r: Math.round(x.r / 5), g: Math.round(x.g / 5), b: Math.round(x.b / 5), c: Math.round(x.c / 5), gain: 1, atimeMs: 24 }; };
  let r = resolveRace(model, marbles.map(m => ({ readings: [bottom(m.name), side(m.name)] })), marbles);
  ok(r.ok, 'uncalibrated side readings do not hold every race for review');
  r = resolveRace(model, marbles.map(m => ({ readings: [side(m.name)] })), marbles);
  ok(!r.ok && /no usable reading/.test(r.reviewReason!), 'a pass with ONLY uncalibrated readings is held');
  // calibrate the side sensor too, then both count
  const train = all.filter((_, i) => i % 5 !== 0);
  const sideSamples = train.map(x => ({ ...side(x.marble), marble: x.marble }));
  const both = fitModel([...train.map(x => ({ ...x, sensor: 'bottom' })), ...sideSamples], settings);
  ok(!!both.bySensor?.side && Object.keys(both.bySensor.side).length === 7, 'side sensor gets its own model when its samples are labeled');
  r = resolveRace(both, marbles.map(m => ({ readings: [bottom(m.name), side(m.name)] })), marbles);
  ok(r.ok, 'with side calibrated, both readings are scored and the race resolves');
  const dead = resolveRace(both, marbles.map(m => ({ readings: [bottom(m.name), { sensor: 'side', r: 0, g: 0, b: 0, c: 0 }] })), marbles);
  ok(dead.ok, 'a dead side sensor (zero reads) does not stop races while bottom works');
  console.log('  ok  side ignored until calibrated; own model once calibrated; dead side sensor tolerated');
}

section('Saturated reading is scored on color shape only');
{
  const { model, test } = folds[0];
  const w = test.find(s => s.marble === 'White')!;
  const sat = { ...w, c: 10240, saturated: true };
  const sW = scoreReading(model, 'White', sat)!, sY = scoreReading(model, 'Yellow', sat)!;
  ok(sW.ll > sY.ll, 'saturated White still scores as White');
  console.log('  ok  saturated White still identified as White');
}

section('Model builder refuses samples that do not record their gain');
{
  const noGain = all.map(({ gain, ...x }) => x as any);
  const m = fitModel(noGain, settings);
  ok(Object.keys(m.marbles).length === 0, 'samples without a gain field are skipped, never assumed');
  const mixed = fitModel([...all, ...all.filter(x => x.marble === 'White').map(x => ({ ...x, marble: 'Black', gain: 16 }))], settings);
  ok(!mixed.marbles['Black'], '16x samples are excluded from a 1x model');
  console.log('  ok  missing-gain and wrong-gain samples excluded');
}

section('Aliases: old DB names map to calibrated marbles');
{
  const model = fitModel(all, settings, { Green: 'Light Green', Blue: 'Light Blue' });
  ok(!!scoreReading(model, 'Green', all.find(s => s.marble === 'Light Green')!), '"Green" resolves to Light Green');
  console.log('  ok  "Green" -> Light Green, "Blue" -> Light Blue');
}

console.log(`\nALL CLASSIFIER TESTS PASSED (${passed} checks)`);
