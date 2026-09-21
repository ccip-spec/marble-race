/**
 * Integration tests against a real Postgres database.
 * Uses a SEPARATE database (<your db name>_test) so your real data is never touched.
 * Run: npm run test:db
 */
import 'dotenv/config';
import { Client } from 'pg';

// Tests must not depend on the real secrets in .env; the security section sets its own.
delete process.env.ADMIN_PASSWORD;
delete process.env.DEVICE_KEY;

const baseUrl = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/marble_race';
const u = new URL(baseUrl);
const testDb = u.pathname.replace(/^\//, '') + '_test';
u.pathname = '/' + testDb;
process.env.DATABASE_URL = u.toString();

let passed = 0;
function ok(cond: boolean, msg: string) {
  if (!cond) { console.error(`  FAIL  ${msg}`); process.exit(1); }
  passed++;
  console.log(`  ok  ${msg}`);
}
function section(t: string) { console.log(`\n== ${t}`); }

async function ensureTestDb() {
  const admin = new URL(baseUrl); admin.pathname = '/postgres';
  const c = new Client({ connectionString: admin.toString() });
  await c.connect();
  const exists = await c.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [testDb]);
  if (exists.rows.length === 0) await c.query(`CREATE DATABASE "${testDb}"`);
  await c.end();
}

async function main() {
  await ensureTestDb();
  const { migrate } = await import('../db/migrate');
  await migrate();
  const { pool } = await import('../db/pool');
  await pool.query(`TRUNCATE ledger, bets, sensor_events, race_measurements, totals_lines, hardware_commands,
                    race_marbles, races, app_state RESTART IDENTITY CASCADE`);
  const { config } = await import('../config');
  const { buildApp } = await import('../app');
  const { raceService } = await import('../race/service');
  let app = await buildApp({ logger: false });
  const N = config.numLanes;
  const NAMES = ['Yellow', 'Orange', 'Green', 'White', 'Red', 'Blue', 'Black', 'Purple'].slice(0, N);

  const post = (url: string, body?: any) => app.inject({ method: 'POST', url, payload: body ?? {} });
  const get = (url: string) => app.inject({ method: 'GET', url });
  const json = (r: any) => JSON.parse(r.body);

  async function newRace(): Promise<string> {
    const r = await post('/races', { marbles: NAMES.map((name, i) => ({ name, lane: i + 1 })) });
    return json(r).id;
  }
  const bet = (raceId: string, userId: string, cells: any[], stake = 100, extra: any = {}) =>
    post(`/races/${raceId}/bets`, { userId, selection: { cells, ...extra }, stake });
  async function finishAll(raceId: string, order: number[]) {
    for (let i = 0; i < order.length; i++) {
      await post('/sensors/event', { raceId, sensor: 'FINISH', lane: order[i], timestampMs: 1000 + i * 250 });
    }
  }
  const balance = async (userId: string) => json(await get(`/ledger/${userId}`)).balance as number;
  const status = async (raceId: string) => json(await get(`/races/${raceId}`)).status as string;
  const order = Array.from({ length: N }, (_, i) => i + 1).reverse(); // lane N wins

  section('Happy path: bet -> start -> finish -> settled, correct payouts');
  {
    const id = await newRace();
    const winner = await bet(id, 'alice', [{ lane: N, position: 1 }], 100);
    const loser = await bet(id, 'bob', [{ lane: 1, position: 1 }], 100);
    ok(winner.statusCode === 200 && loser.statusCode === 200, 'bets accepted while ARMED');
    const payout = json(winner).potentialPayout;
    ok((await post(`/races/${id}/start`)).statusCode === 200 && (await status(id)) === 'STARTED', '/start moves race to STARTED');
    await finishAll(id, order);
    ok((await status(id)) === 'SETTLED', 'race auto-settles when the last marble crosses');
    ok((await balance('alice')) === payout - 100, `winner balance = payout - stake (${payout - 100})`);
    ok((await balance('bob')) === -100, 'loser balance = -stake');
    const detail = json(await get(`/races/${id}`));
    ok(JSON.stringify(detail.finishingOrder) === JSON.stringify(order), 'finish order matches sensor sequence');
  }

  section('Betting is closed the moment the race starts');
  {
    const id = await newRace();
    await post(`/races/${id}/start`);
    const r = await bet(id, 'late', [{ lane: 1, position: 1 }]);
    ok(r.statusCode === 400 && json(r).error.includes('Betting closed'), 'bet after /start is rejected');
    ok((await balance('late')) === 0, 'rejected bet leaves no ledger entry');
  }

  section('Concurrency: 60 bets fired around a /start — none slip through after the lock');
  {
    let accepted = 0, rejected = 0, other = 0, runs = 0;
    for (let run = 0; run < 5; run++) {
      const id = await newRace(); runs++;
      const calls: Promise<any>[] = [];
      let startCall: Promise<any> | null = null;
      for (let i = 0; i < 60; i++) {
        if (i === 30) startCall = post(`/races/${id}/start`);
        calls.push(bet(id, `storm${run}`, [{ lane: 1 + (i % N), position: 1 }], 10));
      }
      const [results, start] = await Promise.all([Promise.all(calls), startCall!]);
      ok(start.statusCode === 200, `run ${run + 1}: start succeeded`);
      const acc = results.filter(r => r.statusCode === 200).length;
      const rej = results.filter(r => r.statusCode === 400 && json(r).error.includes('Betting closed')).length;
      accepted += acc; rejected += rej; other += 60 - acc - rej;
      const dbBets = Number((await pool.query(`SELECT COUNT(*) AS c FROM bets WHERE race_id = $1`, [id])).rows[0].c);
      const dbStakes = Number((await pool.query(
        `SELECT COUNT(*) AS c FROM ledger l JOIN bets b ON b.id = l.bet_id WHERE b.race_id = $1 AND l.kind = 'STAKE'`, [id])).rows[0].c);
      ok(dbBets === acc && dbStakes === acc, `run ${run + 1}: DB holds exactly the ${acc} accepted bets and ${acc} stake entries`);
      const after = await bet(id, `storm${run}`, [{ lane: 1, position: 1 }], 10);
      ok(after.statusCode === 400, `run ${run + 1}: any bet after start completes is rejected`);
    }
    ok(other === 0, 'no bet failed for any reason other than "Betting closed"');
  }

  section('Lock proof: forced interleavings (both directions)');
  {
    const { betService } = await import('../bets/service');
    const settle = (p: Promise<any>) => p.then(v => ({ done: true, v }), e => ({ done: true, e }));
    const pending = async (p: Promise<any>) => {
      const r = await Promise.race([settle(p), new Promise(res => setTimeout(() => res({ done: false }), 400))]);
      return !(r as any).done;
    };

    // A) A bet is mid-transaction (passed its status check). Start must WAIT for it.
    const idA = await newRace();
    const betTx = await pool.connect();
    await betTx.query('BEGIN');
    await betTx.query(`SELECT status FROM races WHERE id = $1 FOR SHARE`, [idA]);
    const startP = raceService.startRace(idA);
    ok(await pending(startP), 'start blocks while an in-flight bet holds the race lock');
    await betTx.query('COMMIT'); betTx.release();
    ok((await startP) === true, 'start proceeds the instant the bet commits');

    // B) Start is mid-transaction. A bet arriving now must WAIT, then be rejected.
    const idB = await newRace();
    const startTx = await pool.connect();
    await startTx.query('BEGIN');
    await startTx.query(`UPDATE races SET status = 'STARTED', started_at = NOW() WHERE id = $1`, [idB]);
    const betP = betService.placeBet({ raceId: idB, userId: 'racer', selection: { cells: [{ lane: 1, position: 1 }] }, stake: 10 });
    ok(await pending(betP), 'bet blocks while the start holds the race lock');
    await startTx.query('COMMIT'); startTx.release();
    const outcome = await settle(betP) as any;
    ok(!!outcome.e && /Betting closed/.test(outcome.e.message), 'bet is rejected once the start commits: "' + (outcome.e?.message ?? 'accepted!') + '"');
    ok((await balance('racer')) === 0, 'rejected bet left no ledger entry');
  }

  section('Concurrency: 10 simultaneous settles pay exactly once');
  {
    const id = await newRace();
    await bet(id, 'carol', [{ lane: N, position: 1 }], 100);
    await post(`/races/${id}/start`);
    await pool.query(`UPDATE races SET status = 'FINISHED', finishing_order = $1 WHERE id = $2`, [order, id]);
    const rs = await Promise.all(Array.from({ length: 10 }, () => post(`/races/${id}/settle`)));
    const real = rs.filter(r => r.statusCode === 200 && json(r).alreadySettled === false).length;
    ok(real === 1, `exactly one settle did the work (${real})`);
    const payouts = await pool.query(`SELECT COUNT(*) AS c FROM ledger WHERE user_id = 'carol' AND kind = 'PAYOUT'`);
    ok(Number(payouts.rows[0].c) === 1, 'exactly one PAYOUT ledger row');
  }

  section('Force-finish now VOIDS and refunds (no invented finish order)');
  {
    const id = await newRace();
    await bet(id, 'dave', [{ lane: 1, position: 1 }], 100);
    await bet(id, 'dave', [{ lane: 2, position: 1 }], 50);
    await post(`/races/${id}/start`);
    await post('/sensors/event', { raceId: id, sensor: 'FINISH', lane: 3, timestampMs: 5 });
    const r = await post(`/races/${id}/force-finish`);
    ok(r.statusCode === 200 && (await status(id)) === 'VOIDED', 'race is VOIDED, not settled on a padded order');
    ok((await balance('dave')) === 0, 'both stakes fully refunded (balance back to 0)');
    const again = json(await post(`/races/${id}/void`, { reason: 'again' }));
    ok(again.voided === false, 'voiding twice is a no-op');
    ok((await balance('dave')) === 0, 'still no double refund');
  }

  section('Finish detected before start voids the race');
  {
    const id = await newRace();
    await bet(id, 'erin', [{ lane: 1, position: 1 }], 100);
    await post('/sensors/event', { raceId: id, sensor: 'FINISH', lane: 1, timestampMs: 5 });
    const d = json(await get(`/races/${id}`));
    ok(d.status === 'VOIDED' && /before race was started/.test(d.voidReason), `VOIDED: "${d.voidReason}"`);
    ok((await balance('erin')) === 0, 'stake refunded');
  }

  section('Duplicate and late sensor reads change nothing');
  {
    const id = await newRace();
    await bet(id, 'frank', [{ lane: N, position: 1 }], 100);
    await post(`/races/${id}/start`);
    await post('/sensors/event', { raceId: id, sensor: 'FINISH', lane: N, timestampMs: 100 });
    await post('/sensors/event', { raceId: id, sensor: 'FINISH', lane: N, timestampMs: 101 }); // same marble read twice
    ok(json(await get(`/races/${id}`)).finishingOrder.length === 1, 'double read of one marble counted once');
    for (let i = 1; i < order.length; i++) {
      await post('/sensors/event', { raceId: id, sensor: 'FINISH', lane: order[i], timestampMs: 200 + i });
    }
    ok((await status(id)) === 'SETTLED', 'settled');
    const bal = await balance('frank');
    for (const l of order) await post('/sensors/event', { raceId: id, sensor: 'FINISH', lane: l, timestampMs: 9999 });
    ok((await status(id)) === 'SETTLED', 'late reads after settlement do not reopen the race');
    ok((await balance('frank')) === bal, 'late reads do not pay again');
  }

  section('Finish order uses device timestamps, not arrival order');
  {
    const id = await newRace();
    await post(`/races/${id}/start`);
    // Arrive over WiFi out of order, but timestamps say lane 2 crossed first
    await post('/sensors/event', { raceId: id, sensor: 'FINISH', lane: 1, timestampMs: 5000 });
    await post('/sensors/event', { raceId: id, sensor: 'FINISH', lane: 2, timestampMs: 4000 });
    ok(JSON.stringify(json(await get(`/races/${id}`)).finishingOrder) === '[2,1]', 'order [2,1] by timestamp');
    await post(`/races/${id}/void`, { reason: 'cleanup' });
  }

  section('Manual result (steward decision from video)');
  {
    const id = await newRace();
    await bet(id, 'gina', [{ lane: 1, position: 1 }], 100);
    await post(`/races/${id}/start`);
    const bad = await post(`/races/${id}/manual-result`, { order: [1, 2, 3] });
    ok(bad.statusCode === 400, 'incomplete manual order rejected');
    const dup = await post(`/races/${id}/manual-result`, { order: Array(N).fill(1) });
    ok(dup.statusCode === 400, 'duplicate lanes rejected');
    const full = [1, ...Array.from({ length: N - 1 }, (_, i) => i + 2)];
    const good = await post(`/races/${id}/manual-result`, { order: full });
    ok(good.statusCode === 200 && json(good).status === 'SETTLED' && json(good).resultSource === 'MANUAL', 'valid manual order settles, flagged MANUAL');
    ok((await balance('gina')) > 0, 'winner paid from manual result');
  }

  section('Timeout: a race stuck STARTED is auto-voided');
  {
    const id = await newRace();
    await bet(id, 'hank', [{ lane: 1, position: 1 }], 100);
    await post(`/races/${id}/start`);
    await pool.query(`UPDATE races SET started_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [id]);
    const voided = await raceService.sweepTimeouts();
    ok(voided.includes(id) && (await status(id)) === 'VOIDED', 'sweeper voided the stuck race');
    ok((await balance('hank')) === 0, 'stake refunded');
  }

  section('Void after settlement is refused');
  {
    const r = json(await get('/races/history?limit=50'));
    const settled = r.find((x: any) => x.status === 'SETTLED');
    const v = await post(`/races/${settled.id}/void`, { reason: 'x' });
    ok(v.statusCode === 400, 'cannot void a settled race');
  }

  section('Totals bets rejected at placement');
  {
    const id = await newRace();
    const r = await bet(id, 'ivy', [{ lane: 1, position: 1 }], 100, { totals: [{ kind: 'race_time', side: 'over', thresholdMs: 1 }] });
    ok(r.statusCode === 400 && json(r).error.includes('Totals'), 'totals leg rejected with a clear message');
  }

  section('Active race survives a restart');
  {
    const id = await newRace();
    await app.close();
    const app2 = await buildApp({ logger: false });
    const r = JSON.parse((await app2.inject({ method: 'GET', url: '/hardware/active-race' })).body);
    ok(r.raceId === id, 'new server instance still knows the active race');

    section('Previously broken endpoint');
    const ub = await app2.inject({ method: 'GET', url: '/users/alice/bets' });
    ok(ub.statusCode === 200 && JSON.parse(ub.body).length >= 1, '/users/:id/bets returns 200 (race_number column exists now)');

    section('Overlay feed contract (/api/race/current)');
    await app2.inject({ method: 'POST', url: `/races/${id}/start`, payload: {} });
    await app2.inject({ method: 'POST', url: '/sensors/event', payload: { raceId: id, sensor: 'FINISH', lane: 2, timestampMs: 10 } });
    const live = JSON.parse((await app2.inject({ method: 'GET', url: '/api/race/current' })).body);
    ok(live.raceId === id && live.status === 'racing' && typeof live.raceNumber === 'number', `racing: race #${live.raceNumber}`);
    ok(live.marbles.length === N && live.marbles.every((m: any) => typeof m.color === 'string' && typeof m.name === 'string'), 'all marbles present with color + name');
    const two = live.marbles.find((m: any) => m.place === 1);
    ok(two && two.name === NAMES[1] && typeof two.time === 'number', `leader shown: ${two?.name} @ ${two?.time}s`);
    ok(live.marbles.filter((m: any) => m.place === null).length === N - 1, 'unfinished marbles have place null');
    for (let i = 0; i < N; i++) {
      await app2.inject({ method: 'POST', url: '/sensors/event', payload: { raceId: id, sensor: 'FINISH', lane: i + 1, timestampMs: 20 + i } });
    }
    const fin = JSON.parse((await app2.inject({ method: 'GET', url: '/api/race/current' })).body);
    ok(fin.status === 'finished' && fin.marbles.every((m: any) => m.place !== null), 'finished: every marble placed');
    app = app2;   // keep the restarted instance for the remaining tests
  }

  // ================= Phase 2: finish passes + classifier =================
  {
    const fs = await import('fs');
    const pathMod = await import('path');
    const { getColorModel } = await import('../sensors/model');
    const { scoreReading } = await import('../sensors/classifier');
    const model = getColorModel();
    const samples = fs.readFileSync(pathMod.join(__dirname, 'fixtures/samples_1x.ndjson'), 'utf8')
      .split('\n').filter(Boolean).map((l: string) => JSON.parse(l));
    const LINEUP = ['White', 'Red', 'Orange', 'Light Blue', 'Light Green', 'Dark Blue'].slice(0, N);
    // two typical reads per marble (closest to its calibrated center) = bottom + side
    const readsFor = (name: string) => samples.filter((x: any) => x.marble === name)
      .map((x: any) => ({ x, d: scoreReading(model, name, x)!.d2 })).sort((a: any, b: any) => a.d - b.d)
      .slice(0, 2).map(({ x }: any, i: number) => ({ sensor: i ? 'side' : 'bottom', r: x.r, g: x.g, b: x.b, c: x.c, gain: 1, atimeMs: 24 }));
    const colorRace = async () => {
      const r = await post('/races', { marbles: LINEUP.map((name, i) => ({ name, lane: i + 1 })) });
      return json(r);
    };
    const pass = (raceId: string, name: string, ts: number, readings = readsFor(name)) =>
      post('/sensors/finish-pass', { raceId, timestampMs: ts, readings });
    const lane = (name: string) => LINEUP.indexOf(name) + 1;

    section('Phase 2: classifier status + calibration warnings');
    {
      const st = json(await get('/classifier/status'));
      ok(st.settings.gain === 1 && st.settings.atimeMs === 24 && st.marbles.length === 7, `model: 7 marbles at ${st.settings.gain}x / ${st.settings.atimeMs}ms`);
      const r = json(await post('/races', { marbles: [...LINEUP.slice(0, N - 1), 'Black'].map((name, i) => ({ name, lane: i + 1 })) }));
      ok(r.calibrationWarnings.length === 1 && /Black/.test(r.calibrationWarnings[0]), 'race with uncalibrated Black warns at creation');
      await post(`/races/${r.id}/void`, { reason: 'cleanup' });
      const clean = await colorRace();
      ok(clean.calibrationWarnings.length === 0, 'fully calibrated lineup: no warnings');
      await post(`/races/${clean.id}/void`, { reason: 'cleanup' });
    }

    section('Phase 2: full race identified by color, settled automatically');
    {
      const race = await colorRace();
      const truth = ['Orange', 'Light Blue', 'White', 'Dark Blue', 'Red', 'Light Green'].filter(n => LINEUP.includes(n));
      const b = await bet(race.id, 'pat', [{ lane: lane(truth[0]), position: 1 }], 100);
      await bet(race.id, 'quinn', [{ lane: lane(truth[1]), position: 1 }], 100);
      await post(`/races/${race.id}/start`);
      // arrive over WiFi out of order; device timestamps give the true order
      const arrival = [2, 0, 5, 1, 4, 3].filter(i => i < truth.length);
      let last: any;
      for (const i of arrival) last = json(await pass(race.id, truth[i], 1000 + i * 300));
      const d = json(await get(`/races/${race.id}`));
      ok(d.status === 'SETTLED', `settled automatically (status ${d.status})`);
      ok(JSON.stringify(d.finishingOrder) === JSON.stringify(truth.map(lane)), `finish order by color: ${truth.join(' > ')}`);
      ok((await balance('pat')) === json(b).potentialPayout - 100 && (await balance('quinn')) === -100, 'winner paid, loser not');
      const raw = await pool.query(`SELECT COUNT(*) AS c, COUNT(final_lane) AS f FROM finish_passes WHERE race_id = $1`, [race.id]);
      ok(Number(raw.rows[0].c) === truth.length && Number(raw.rows[0].f) === truth.length, 'every raw reading stored with its final marble (audit)');
      const ov = json(await get('/api/race/current'));
      ok(ov.status === 'finished' && ov.marbles.find((m: any) => m.place === 1).name === truth[0], `overlay shows ${truth[0]} 1st`);
    }

    section('Phase 2: 6 passes arriving at the same instant settle exactly once');
    {
      const race = await colorRace();
      await bet(race.id, 'rae', [{ lane: lane(LINEUP[0]), position: 1 }], 100);
      await post(`/races/${race.id}/start`);
      await Promise.all(LINEUP.map((n, i) => pass(race.id, n, 500 + i)));
      ok((await status(race.id)) === 'SETTLED', 'settled');
      const p = await pool.query(`SELECT COUNT(*) AS c FROM ledger WHERE user_id = 'rae' AND kind = 'PAYOUT'`);
      ok(Number(p.rows[0].c) === 1, 'exactly one payout');
    }

    section('Phase 2: doubtful read -> held for review, not paid; manual result settles');
    {
      const race = await colorRace();
      await bet(race.id, 'sam', [{ lane: lane(LINEUP[0]), position: 1 }], 100);
      await post(`/races/${race.id}/start`);
      for (let i = 0; i < N - 1; i++) await pass(race.id, LINEUP[i], 100 + i);
      const res = json(await pass(race.id, LINEUP[N - 1], 900, [{ sensor: 'bottom', r: 120, g: 110, b: 95, c: 330, gain: 1, atimeMs: 24 }]));
      ok(res.heldForReview && res.status === 'STARTED', `held: "${res.reviewReason}"`);
      const open = await pool.query(`SELECT COUNT(*) AS c FROM bets WHERE race_id = $1 AND status = 'OPEN'`, [race.id]);
      ok(Number(open.rows[0].c) === 1 && (await balance('sam')) === -100, 'bet stays open — nothing paid on a doubtful race');
      ok(json(await get('/api/race/current')).status === 'review', 'overlay shows "review"');
      const m = await post(`/races/${race.id}/manual-result`, { order: LINEUP.map(lane) });
      ok(m.statusCode === 200 && json(m).status === 'SETTLED' && json(m).resultSource === 'MANUAL', 'manual result from video settles it');
      ok((await balance('sam')) > 0, 'winner paid');
    }

    section('Phase 2: marble not in this race crossing -> review');
    {
      const race = await colorRace();
      await post(`/races/${race.id}/start`);
      for (let i = 0; i < N - 1; i++) await pass(race.id, LINEUP[i], 100 + i);
      const res = json(await pass(race.id, 'Yellow', 900));
      ok(res.heldForReview, `held: "${res.reviewReason}"`);
      await post(`/races/${race.id}/void`, { reason: 'cleanup' });
    }

    section('Phase 2: legacy v4 firmware (4x gain) can never auto-settle');
    {
      const race = await colorRace();
      await post(`/races/${race.id}/start`);
      let res: any;
      for (let i = 0; i < N; i++) {
        const x = readsFor(LINEUP[i])[0];
        res = json(await post('/sensors/finish-color', { raceId: race.id, finishLane: 1, r: x.r, g: x.g, b: x.b, clear: x.c, timestampMs: 10 + i }));
      }
      ok(res.heldForReview && /differ from calibration/.test(res.reviewReason), `held: "${res.reviewReason}"`);
      await post(`/races/${race.id}/void`, { reason: 'cleanup' });
    }

    section('Phase 2: pass before start voids; extra pass after settle changes nothing');
    {
      const early = await colorRace();
      await bet(early.id, 'tia', [{ lane: 1, position: 1 }], 100);
      await pass(early.id, LINEUP[0], 5);
      ok((await status(early.id)) === 'VOIDED' && (await balance('tia')) === 0, 'finish pass while betting open -> VOIDED + refunded');
      const race = await colorRace();
      await post(`/races/${race.id}/start`);
      for (let i = 0; i < N; i++) await pass(race.id, LINEUP[i], 100 + i);
      const before = json(await get(`/races/${race.id}`));
      await pass(race.id, LINEUP[0], 9999);
      const after = json(await get(`/races/${race.id}`));
      ok(after.status === 'SETTLED' && JSON.stringify(after.finishingOrder) === JSON.stringify(before.finishingOrder), 'late extra pass ignored');
    }

    section('Phase 2: firmware retry of the same pass is ignored');
    {
      const race = await colorRace();
      await post(`/races/${race.id}/start`);
      for (let i = 0; i < N; i++) {
        const body = { raceId: race.id, timestampMs: 100 + i, passId: `boot7-${i}`, readings: readsFor(LINEUP[i]) };
        await post('/sensors/finish-pass', body);
        if (i === 2) {
          const dup = json(await post('/sensors/finish-pass', body));   // reply was "lost", firmware resends
          ok(dup.duplicate === true && dup.heldForReview === false, 'resent pass recognized as duplicate');
        }
      }
      ok((await status(race.id)) === 'SETTLED', 'race still settles normally (no false "extra pass")');
    }

    section('Phase 2: timeouts — normal race 3 min, race under review 15 min');
    {
      const quick = await colorRace();
      await post(`/races/${quick.id}/start`);
      await pool.query(`UPDATE races SET started_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [quick.id]);
      const held = await colorRace();
      await post(`/races/${held.id}/start`);
      for (let i = 0; i < N - 1; i++) await pass(held.id, LINEUP[i], 100 + i);
      await pass(held.id, 'Yellow', 900);
      await pool.query(`UPDATE races SET started_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [held.id]);
      await raceService.sweepTimeouts();
      ok((await status(quick.id)) === 'VOIDED', 'unresolved race voided after 3 min');
      ok((await status(held.id)) === 'STARTED', 'race under review still waiting at 5 min (operator time to check video)');
      await pool.query(`UPDATE races SET started_at = NOW() - INTERVAL '20 minutes' WHERE id = $1`, [held.id]);
      await raceService.sweepTimeouts();
      ok((await status(held.id)) === 'VOIDED', 'race under review voided after 15 min if nobody acts');
    }

    section('Gates: start gate on Start; finish gate released exactly once however the race ends');
    {
      const cmds = async (raceId: string) => (await pool.query(
        `SELECT command FROM hardware_commands WHERE race_id = $1 ORDER BY id`, [raceId])).rows.map((r: any) => r.command);
      // auto-settled by sensors
      const a = await colorRace();
      await post(`/races/${a.id}/start`);
      for (let i = 0; i < N; i++) await pass(a.id, LINEUP[i], 100 + i);
      await post(`/races/${a.id}/settle`);   // admin clicks settle too — must not re-release
      ok(JSON.stringify(await cmds(a.id)) === '["DROP_GATE","OPEN_DOOR"]', `sensor-settled race: ${JSON.stringify(await cmds(a.id))}`);
      // held for review -> manual result
      const b = await colorRace();
      await post(`/races/${b.id}/start`);
      for (let i = 0; i < N - 1; i++) await pass(b.id, LINEUP[i], 100 + i);
      await pass(b.id, 'Yellow', 900);
      ok(JSON.stringify(await cmds(b.id)) === '["DROP_GATE"]', 'held race: finish gate stays shut while you check video');
      await post(`/races/${b.id}/manual-result`, { order: LINEUP.map(lane) });
      ok(JSON.stringify(await cmds(b.id)) === '["DROP_GATE","OPEN_DOOR"]', 'manual result releases the marbles once');
      // voided mid-race
      const c = await colorRace();
      await post(`/races/${c.id}/start`);
      await post(`/races/${c.id}/void`, { reason: 'test' });
      await post(`/races/${c.id}/void`, { reason: 'again' });
      ok(JSON.stringify(await cmds(c.id)) === '["DROP_GATE","OPEN_DOOR"]', 'race voided after start: marbles released once');
      // voided before it ever started
      const d = await colorRace();
      await post(`/races/${d.id}/void`, { reason: 'test' });
      ok((await cmds(d.id)).length === 0, 'race voided before start: no gate moves');
    }

    section('Phase 2: automatic loading endpoint is disabled');
    {
      const r = await post('/sensors/load-color', { raceId: '00000000-0000-0000-0000-000000000000', r: 1, g: 1, b: 1 });
      ok(r.statusCode === 410, 'returns 410 with instructions');
    }

    section('Admin page (/admin) and the endpoints it depends on');
    {
      const page = await get('/admin');
      const html = page.body;
      ok(page.statusCode === 200 && String(page.headers['content-type']).includes('text/html'), '/admin serves an HTML page');
      ok(html.includes('Marble Downs — Admin'), 'it is the admin page');
      ok(['/api/race/current', '/classifier/status', '/manual-result', '/void'].every(p => html.includes(p)), 'page uses the four existing endpoints');
      ok(!html.includes('innerHTML'), 'page never injects server text as HTML (reasons and names are untrusted)');
      const home = await get('/');
      ok(home.statusCode === 200 && !home.body.includes('Marble Downs — Admin'), 'betting UI at / is separate and unchanged');

      // calibration panel data
      const cs = json(await get('/classifier/status'));
      ok(Array.isArray(cs.marbles) && cs.marbles.every((m: any) => typeof m.name === 'string' && typeof m.samples === 'number'), '/classifier/status lists marbles with sample counts');
      ok(typeof cs.settings.gain === 'number' && typeof cs.settings.atimeMs === 'number' && typeof cs.aliases === 'object', 'settings + aliases present for the warning check');
      const known = new Set(cs.marbles.map((m: any) => cs.aliases[m.name] ?? m.name));
      ok(LINEUP.every(n => known.has(cs.aliases[n] ?? n)), 'test lineup is fully calibrated (no warnings expected)');

      // review state: overlay says "review", /races/:id carries the reason the page shows
      const race = await colorRace();
      let cur = json(await get('/api/race/current'));
      ok(cur.raceId === race.id && cur.status === 'idle', 'armed race shows on the admin page as idle');
      ok((await post(`/races/${race.id}/void`, { reason: '' })).statusCode === 400 && (await status(race.id)) === 'ARMED', 'void with an empty reason is a clean 400 and the race is untouched');
      await post(`/races/${race.id}/start`);
      for (let i = 0; i < N - 1; i++) await pass(race.id, LINEUP[i], 100 + i);
      await pass(race.id, LINEUP[N - 1], 900, [{ sensor: 'bottom', r: 120, g: 110, b: 95, c: 330, gain: 1, atimeMs: 24 }]);
      cur = json(await get('/api/race/current'));
      const detail = json(await get(`/races/${race.id}`));
      ok(cur.status === 'review', 'current race reports "review"');
      ok(typeof detail.reviewReason === 'string' && detail.reviewReason.length > 0, `review reason available: "${detail.reviewReason}"`);
      ok(detail.marbles.length === N && detail.marbles.every((m: any) => m.lane >= 1 && typeof m.name === 'string'), 'lanes + names available for the result form');
      const bad = await post(`/races/${race.id}/manual-result`, { order: [1, 1, 2, 3, 4, 5].slice(0, N) });
      ok(bad.statusCode === 400 && (await status(race.id)) === 'STARTED', 'a bad manual order is rejected and the race stays under review');
      const good = await post(`/races/${race.id}/manual-result`, { order: LINEUP.map(lane) });
      ok(good.statusCode === 200 && json(await get('/api/race/current')).status === 'finished', 'manual result from the page settles the race');

      // void with a reason
      const v = await colorRace();
      await post(`/races/${v.id}/start`);
      const vr = await post(`/races/${v.id}/void`, { reason: 'Marble stuck in chute' });
      ok(vr.statusCode === 200 && json(await get(`/races/${v.id}`)).voidReason === 'Marble stuck in chute', 'void reason is stored and returned');
      ok(json(await get('/api/race/current')).status === 'void', 'current race reports "void"');
    }

    section('Security: admin password + device key');
    {
      const inj = (method: string, url: string, headers: any = {}, payload?: any) =>
        app.inject({ method: method as any, url, headers, payload: payload ?? (method === 'POST' ? {} : undefined) });
      const basic = (pw: string) => ({ authorization: 'Basic ' + Buffer.from('admin:' + pw).toString('base64') });
      const ADMIN = 'test-admin-pw', DEVICE = 'test-device-key';
      const race2 = await colorRace(), race3 = await colorRace();   // created before the lock goes on; accepted passes on a not-started race void it, so race3 takes those
      const race = await colorRace();

      // unset = open (existing behaviour, so nothing breaks before you set them)
      ok((await inj('GET', '/admin')).statusCode === 200, 'no ADMIN_PASSWORD set: /admin is open');
      const { authWarnings } = await import('../api/auth');
      ok(authWarnings().length === 2, 'server warns at startup about both missing secrets');

      process.env.ADMIN_PASSWORD = ADMIN; process.env.DEVICE_KEY = DEVICE;
      try {
        ok(authWarnings().length === 0, 'no warnings once both are set');

        // admin page + actions
        const noAuth = await inj('GET', '/admin');
        ok(noAuth.statusCode === 401 && String(noAuth.headers['www-authenticate']).startsWith('Basic'), '/admin without a password -> 401 + browser login prompt');
        ok((await inj('GET', '/admin', basic('wrong'))).statusCode === 401, 'wrong password -> 401');
        ok((await inj('GET', '/admin', { authorization: 'Basic ' + Buffer.from(ADMIN).toString('base64') })).statusCode === 401, 'password without the ":" separator -> 401');
        ok((await inj('GET', '/admin', basic(ADMIN))).statusCode === 200, 'correct password (browser Basic auth) -> 200');
        ok((await inj('GET', '/admin', { 'x-admin-password': ADMIN })).statusCode === 200, 'X-Admin-Password header works for scripts');
        ok((await inj('GET', '/admin/stats')).statusCode === 401, '/admin/stats needs the password');

        const guarded: [string, string, any?][] = [
          ['POST', '/races', { marbles: [] }], ['POST', '/races/empty'], ['POST', '/races/with-lanes', { lanes: [] }],
          ['POST', `/races/${race.id}/start`], ['POST', `/races/${race.id}/settle`], ['POST', `/races/${race.id}/force-finish`],
          ['POST', `/races/${race.id}/void`, { reason: 'x' }], ['POST', `/races/${race.id}/manual-result`, { order: LINEUP.map(lane) }],
          ['POST', `/races/${race.id}/marbles/1/probability`, { baseProbability: 0.5 }],
          ['POST', '/hardware/active-race', { raceId: null }], ['POST', `/marbles/${race.id}/calibrate`, { r: 1, g: 1, b: 1 }],
        ];
        let allBlocked = true;
        for (const [m, u, b] of guarded) { const r = await inj(m, u, {}, b); if (r.statusCode !== 401) { allBlocked = false; console.error('  not blocked:', m, u, r.statusCode); } }
        ok(allBlocked, `all ${guarded.length} admin actions refuse requests without the password`);
        ok((await status(race.id)) === 'ARMED', 'and the race was not touched');
        ok((await inj('POST', `/races/${race.id}/void`, basic(ADMIN), { reason: 'Stuck marble' })).statusCode === 200 && (await status(race.id)) === 'VOIDED', 'with the password the void goes through');

        // device endpoints
        const passBody = { raceId: race3.id, timestampMs: 1, passId: 'sec-1', readings: readsFor(LINEUP[0]) };
        ok((await inj('POST', '/sensors/finish-pass', {}, passBody)).statusCode === 401, 'finish-pass without the device key -> 401');
        ok((await inj('POST', '/sensors/finish-pass', { 'x-device-key': 'nope' }, passBody)).statusCode === 401, 'wrong device key -> 401');
        ok((await inj('POST', '/sensors/finish-pass', { 'x-device-key': DEVICE }, passBody)).statusCode !== 401, 'right device key is accepted');
        ok((await inj('POST', '/sensors/finish-pass', basic(ADMIN), { ...passBody, passId: 'sec-2' })).statusCode !== 401, 'admin password also accepted on sensor endpoints (simulate buttons)');
        ok((await inj('POST', '/sensors/event', {}, { raceId: race2.id, sensor: 'FINISH', lane: 1 })).statusCode === 401, '/sensors/event needs a key');
        ok((await inj('POST', '/sensors/finish-color', {}, {})).statusCode === 401, 'legacy /sensors/finish-color needs a key');
        ok((await inj('GET', '/hardware/pending')).statusCode === 401, '/hardware/pending needs a key');
        ok((await inj('GET', '/hardware/pending', { 'x-device-key': DEVICE })).statusCode === 200, '/hardware/pending works with the key');
        ok((await inj('POST', '/hardware/1/confirm')).statusCode === 401, '/hardware/:id/confirm needs a key');
        ok((await inj('POST', `/races/${race2.id}/void`, { 'x-device-key': DEVICE }, { reason: 'x' })).statusCode === 401, 'the device key does NOT unlock admin actions');
        ok((await status(race2.id)) === 'ARMED', 'race untouched by the rejected calls');

        // still open to everyone
        ok((await inj('GET', '/hardware/active-race')).statusCode === 200, 'active race id stays readable (betting page and ESP32 need it)');
        ok((await inj('GET', '/api/race/current')).statusCode === 200 && (await inj('GET', '/leaderboard')).statusCode === 200 && (await inj('GET', '/races/history')).statusCode === 200, 'read-only feeds stay public');
        ok((await inj('GET', '/')).statusCode === 200, 'betting page stays public');
        const placed = await inj('POST', `/races/${race2.id}/bets`, {}, { userId: 'zed', selection: { cells: [{ lane: 1, position: 1 }] }, stake: 10 });
        ok(placed.statusCode === 200, 'placing a bet stays public');
        ok((await inj('POST', `/races/${race2.id}/odds`, {}, { cells: [{ lane: 1, position: 1 }] })).statusCode === 200, 'odds quotes stay public');
        ok((await inj('POST', '/no-such-route', {}, {})).statusCode === 404, 'unknown URLs are still a plain 404');
      } finally {
        delete process.env.ADMIN_PASSWORD; delete process.env.DEVICE_KEY;
      }
    }

    section('Bad input is a 400, not a 500');
    {
      const race = await colorRace();
      const empty = await post(`/races/${race.id}/void`, { reason: '' });
      ok(empty.statusCode === 400 && json(empty).error.includes('reason'), 'void with an empty reason -> 400 naming the field');
      ok((await status(race.id)) === 'ARMED', 'race untouched');
      ok((await post(`/races/${race.id}/manual-result`, { order: 'abc' })).statusCode === 400, 'malformed manual result -> 400');
      ok((await post('/races', { marbles: [] })).statusCode === 400, 'malformed race creation -> 400');
      ok((await post('/sensors/finish-pass', { raceId: 'not-a-uuid' })).statusCode === 400, 'malformed sensor payload -> 400');
    }
  }

  await app.close();
  await pool.end();
  console.log(`\nALL INTEGRATION TESTS PASSED (${passed} checks)`);
}

main().catch(e => { console.error(e); process.exit(1); });
