import { EventEmitter } from 'node:events';
import type { ServerEvent } from '../types.js';

export interface WsClientLike {
  readyState: number;
  send(data: string): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export class WorkbenchEventBus extends EventEmitter {
  private clients = new Set<WsClientLike>();

  addClient(ws: WsClientLike): void {
    this.clients.add(ws);
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
  }

  publish(event: ServerEvent): void {
    this.emit('event', event);
    this.emit(event.type, event);
    const payload = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.readyState === 1) {
        try {
          client.send(payload);
        } catch {
          this.clients.delete(client);
        }
      }
    }
  }
}
