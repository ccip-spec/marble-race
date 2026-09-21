import Fastify, { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import * as fs from 'fs';
import * as path from 'path';
import { registerRoutes } from './api/routes';
import { registerHistoryRoutes } from './api/history';

/** Builds the app without listening — used by the server and by the tests. */
export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? true });
  await app.register(websocket);
  await registerRoutes(app);
  await registerHistoryRoutes(app);

  app.get('/', async (req, reply) => {
    const uiPath = path.resolve(process.cwd(), 'public', 'marble-race-ui.html');
    if (!fs.existsSync(uiPath)) {
      return reply.code(404).send({
        error: 'UI file not found. Place marble-race-ui.html in the "public" folder.',
        expected: uiPath,
      });
    }
    let html = fs.readFileSync(uiPath, 'utf-8');
    html = html.replace(/const API_BASE = .*?;/, `const API_BASE = window.location.origin;`);
    reply.type('text/html').send(html);
  });

  // Operator page: manual result, void, review status, calibration warnings.
  // Separate file from the betting UI; talks to the existing API from the browser.
  app.get('/admin', async (req, reply) => {
    const adminPath = path.resolve(process.cwd(), 'public', 'admin.html');
    if (!fs.existsSync(adminPath)) {
      return reply.code(404).send({ error: 'Admin page not found. Expected public/admin.html.', expected: adminPath });
    }
    reply.header('Cache-Control', 'no-store').type('text/html').send(fs.readFileSync(adminPath, 'utf-8'));
  });
  return app;
}
