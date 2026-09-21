import { config } from './config';
import { buildApp } from './app';
import { raceService } from './race/service';
import { startBeacon } from './net/beacon';
import { authWarnings } from './api/auth';

async function main() {
  const app = await buildApp();
  authWarnings().forEach(w => app.log.warn(w));

  // Void any race stuck in STARTED past RACE_TIMEOUT_MS (refunds bets).
  // Lives in the DB, so it also catches races orphaned by a restart.
  setInterval(() => {
    raceService.sweepTimeouts()
      .then(ids => ids.forEach(id => app.log.warn({ raceId: id }, 'Race auto-voided: timeout')))
      .catch(err => app.log.error(err, 'Timeout sweep failed'));
  }, 5000);

  await app.listen({ port: config.port, host: '0.0.0.0' });
  startBeacon(config.port, m => app.log.info(m));
}

main().catch(err => { console.error(err); process.exit(1); });
