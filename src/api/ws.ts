import { WebSocket } from '@fastify/websocket';
import { Race } from '../types';

type Subscriber = { socket: WebSocket; raceId: string };

class WsHub {
  private subscribers: Set<Subscriber> = new Set();

  subscribe(socket: WebSocket, raceId: string) {
    const sub = { socket, raceId };
    this.subscribers.add(sub);
    socket.on('close', () => this.subscribers.delete(sub));
    socket.on('error', () => this.subscribers.delete(sub));
  }

  broadcast(raceId: string, event: string, payload: unknown) {
    const msg = JSON.stringify({ event, raceId, payload, ts: Date.now() });
    for (const sub of this.subscribers) {
      if (sub.raceId !== raceId) continue;
      try {
        sub.socket.send(msg);
      } catch {
        // ignore send errors; cleanup happens on close/error
      }
    }
  }

  broadcastRaceUpdate(race: Race) {
    this.broadcast(race.id, 'race.update', race);
  }

  broadcastOddsUpdate(raceId: string, grid: Record<string, number>) {
    this.broadcast(raceId, 'odds.update', { grid });
  }
}

export const wsHub = new WsHub();
