
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import * as fs from 'fs';
import * as path from 'path';
import { config } from './config';
import { registerRoutes } from './api/routes';
import { registerHistoryRoutes } from './api/history';

async function main() {
  const app = Fastify({ logger: true });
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
    html = html.replace(
      /const API_BASE = .*?;/,
      `const API_BASE = window.location.origin;`,
    );
    reply.type('text/html').send(html);
  });

  await app.listen({ port: config.port, host: '0.0.0.0' });
}

main().catch(err => { console.error(err); process.exit(1); });