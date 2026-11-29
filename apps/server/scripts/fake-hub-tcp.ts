/**
 * A stand-in for the hub's TCP stream, for rehearsing `serve --tcp` with no hardware:
 *
 *   tsx apps/server/scripts/fake-hub-tcp.ts <recording.jsonl> [--port 8788] [--speed 1] [--loop]
 *   npm run serve -- --tcp 127.0.0.1:8788
 *
 * Listens on 127.0.0.1. Each client gets the recording's lines, paced by the gaps between their `rx`
 * arrival times (else their hub `ms`), with `rx` removed so they look like real hub output. One client
 * at a time; a second is turned away. When the recording ends without --loop the connection stays
 * open and silent (like a hub that stopped talking); a new client starts the recording again.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_TCP_PORT } from '../src/hub/tcp-source.js';

interface Item {
  text: string;
  rx: number | null;
  ms: number | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function load(file: string): Item[] {
  const items: Item[] = [];
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      const { rx, ...rest } = o;
      items.push({ text: JSON.stringify(rest), rx: num(rx), ms: num(o.ms) });
    } catch {
      items.push({ text: line, rx: null, ms: null }); // not JSON: sent as it is, with no gap
    }
  }
  return items;
}

/** Milliseconds to wait before sending `cur` after `prev`: rx gap if both have one, else the hub ms gap, never negative. */
function gapMs(prev: Item, cur: Item): number {
  if (prev.rx !== null && cur.rx !== null) return Math.max(0, cur.rx - prev.rx);
  if (prev.ms !== null && cur.ms !== null) return Math.max(0, cur.ms - prev.ms);
  return 0;
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { port: { type: 'string' }, speed: { type: 'string' }, loop: { type: 'boolean' } },
  });
  const file = positionals[0];
  if (!file) throw new Error('usage: tsx apps/server/scripts/fake-hub-tcp.ts <recording.jsonl> [--port 8788] [--speed 1] [--loop]');
  const port = values.port === undefined ? DEFAULT_TCP_PORT : Number(values.port);
  const speed = values.speed === undefined ? 1 : Number(values.speed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be 0 to 65535, got "${values.port}"`);
  if (!(speed > 0)) throw new Error(`--speed must be > 0, got "${values.speed}"`);
  const items = load(resolve(file));
  if (items.length === 0) throw new Error(`${file} has no lines`);

  let client: Socket | null = null;
  const log = (m: string): void => void process.stderr.write(`${new Date().toISOString()} fake-hub: ${m}\n`);

  const server = createServer((socket) => {
    if (client) {
      log(`second client from ${socket.remoteAddress} turned away (one at a time)`);
      socket.destroy();
      return;
    }
    client = socket;
    socket.setNoDelay(true);
    log(`client connected; streaming ${items.length} lines at ${speed}x${values.loop ? ', looping' : ''}`);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let sent = 0;
    const done = (): void => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (client === socket) client = null;
    };
    socket.on('error', () => {});
    socket.on('close', () => {
      done();
      log(`client gone after ${sent} lines`);
    });
    let i = 0;
    const next = (): void => {
      if (socket.destroyed) return;
      const item = items[i]!;
      socket.write(`${item.text}\n`);
      sent++;
      i++;
      if (i >= items.length) {
        if (!values.loop) {
          log('recording finished; staying connected and silent');
          return;
        }
        i = 0;
        timer = setTimeout(next, 100 / speed);
        return;
      }
      timer = setTimeout(next, gapMs(item, items[i]!) / speed);
    };
    next();
  });
  server.on('error', (e) => {
    process.stderr.write(`fake-hub: ${e.message}\n`);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    log(`listening on 127.0.0.1:${typeof addr === 'object' && addr ? addr.port : port}`);
  });
  const stop = (): void => {
    client?.destroy();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

try {
  main();
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(2);
}
