import * as dgram from 'dgram';
import * as os from 'os';

/**
 * Announces "MARBLEDOWNS <port>" on every local network every 2 s, so the ESP32 finds
 * this PC even if the router gives it a new address. No router settings needed.
 */
export const BEACON_PORT = Number(process.env.BEACON_PORT ?? 41234);

export function broadcastAddresses(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number), mask = a.netmask.split('.').map(Number);
      out.push(ip.map((o, i) => (o & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...new Set(out)];
}

export function startBeacon(httpPort: number, log: (msg: string) => void = console.log): () => void {
  if (process.env.BEACON === 'off') return () => {};
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const msg = Buffer.from(`MARBLEDOWNS ${httpPort}`);
  let timer: NodeJS.Timeout | undefined;
  sock.on('error', err => log(`beacon error (ESP32 will use its fallback address): ${err.message}`));
  sock.bind(() => {
    sock.setBroadcast(true);
    const send = () => { for (const b of broadcastAddresses()) sock.send(msg, BEACON_PORT, b, () => {}); };
    send();
    timer = setInterval(send, 2000);
    log(`beacon: announcing on ${broadcastAddresses().join(', ')} port ${BEACON_PORT}`);
  });
  return () => { if (timer) clearInterval(timer); try { sock.close(); } catch { /* already closed */ } };
}
