import 'dotenv/config';
import { createHash, timingSafeEqual } from 'crypto';
import { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * One operator, two secrets (set in .env):
 *   ADMIN_PASSWORD  - browser login for /admin and every action that changes a race or bets.
 *                     Sent as HTTP Basic auth (the browser shows its own login box; username is ignored)
 *                     or as an "X-Admin-Password" header for scripts.
 *   DEVICE_KEY      - "X-Device-Key" header the ESP32 sends on its sensor/hardware calls.
 * A secret left empty means that group is NOT protected (the server warns at startup).
 * Values are read on every request so they can be changed in tests.
 */

type Access = 'public' | 'admin' | 'device';

// Anything that is not a GET/HEAD is ADMIN unless it appears here, so a forgotten new route fails closed.
const PUBLIC_WRITES = new Set([
  'POST /races/:id/bets',   // placing a bet (user login is a later item)
  'POST /races/:id/odds',   // odds quote, changes nothing
]);
// The ESP32's calls. The admin password is also accepted here (the betting UI's "simulate finish" buttons).
const DEVICE_ROUTES = new Set([
  'POST /sensors/event',
  'POST /sensors/finish-pass',
  'POST /sensors/finish-color',
  'GET /hardware/pending',
  'POST /hardware/:id/confirm',
]);
// Reads that expose operator data
const ADMIN_READS = new Set(['GET /admin', 'GET /admin/stats']);

function classify(method: string, url: string): Access {
  const key = `${method} ${url}`;
  if (DEVICE_ROUTES.has(key)) return 'device';
  if (ADMIN_READS.has(key)) return 'admin';
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return 'public';
  if (PUBLIC_WRITES.has(key)) return 'public';
  return 'admin';
}

const digest = (s: string) => createHash('sha256').update(s).digest();
function same(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));   // constant time, equal length
}

function headerStr(v: string | string[] | undefined): string {
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
}

function adminOk(req: FastifyRequest, password: string): boolean {
  const x = headerStr(req.headers['x-admin-password']);
  if (x && same(x, password)) return true;
  const auth = headerStr(req.headers.authorization);
  if (auth.toLowerCase().startsWith('basic ')) {
    const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
    const given = decoded.slice(decoded.indexOf(':') + 1);   // everything after the first ":" (username ignored)
    return decoded.includes(':') && same(given, password);
  }
  return false;
}

export function registerAuth(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions?.url;
    if (!route) return;   // unknown URL -> normal 404
    const access = classify(req.method, route);
    if (access === 'public') return;

    const adminPassword = process.env.ADMIN_PASSWORD ?? '';
    const deviceKey = process.env.DEVICE_KEY ?? '';

    if (access === 'device') {
      if (!deviceKey) return;   // not configured -> open
      const given = headerStr(req.headers['x-device-key']);
      if (given && same(given, deviceKey)) return;
      if (adminPassword && adminOk(req, adminPassword)) return;
      return reply.code(401).send({ error: 'Device key required (X-Device-Key header)' });
    }

    // admin
    if (!adminPassword) return;   // not configured -> open
    if (adminOk(req, adminPassword)) return;
    return reply
      .code(401)
      .header('WWW-Authenticate', 'Basic realm="Marble Downs admin", charset="UTF-8"')
      .send({ error: 'Admin password required' });
  });
}

/** Human-readable startup warnings for anything left unprotected. */
export function authWarnings(): string[] {
  const w: string[] = [];
  if (!process.env.ADMIN_PASSWORD) w.push('ADMIN_PASSWORD is not set: anyone who can reach this server can start, settle and void races.');
  if (!process.env.DEVICE_KEY) w.push('DEVICE_KEY is not set: anyone who can reach this server can send fake finish reads.');
  return w;
}
