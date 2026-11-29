import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { WS_PORT, parseClientMessage, type ServerMessage, type ServerMessageType } from '@wth/contract';
import { HubBridge } from './bridge.js';
import type { Config } from './config.js';
import { consoleLogger, quoteForLog, type Logger } from './log.js';
import type { AlertEngine, FallSignal, PlaceAt, Tracker, UnusualStay } from './seams.js';
import type { Source } from './source.js';

export interface ServerOptions {
  source: Source;
  config: Config;
  /** Default 8787 (the contract). Use 0 for a free port (tests). */
  port?: number;
  /** Default 127.0.0.1: the web app runs on the same laptop. */
  host?: string;
  /** Extra browser origins allowed to connect, e.g. `http://192.168.1.20:5173`. Localhost origins are always allowed. */
  allowedOrigins?: string[];
  logger?: Logger;
  now?: () => number;
  /** Serve mode: the tracker, the alert engine and the habit judgements they share (see seams.ts). */
  tracker?: Tracker;
  alertEngine?: AlertEngine;
  unusualStay?: UnusualStay;
  placeAt?: PlaceAt;
  fallSignal?: (nowMs: number) => FallSignal;
  /** Called with every message the server broadcasts (tests, logging). */
  onMessage?: (msg: ServerMessage) => void;
}

export interface RunningServer {
  port: number;
  host: string;
  clientCount(): number;
  close(): Promise<void>;
}

const SEND_ORDER: readonly ServerMessageType[] = ['room', 'person', 'vitals', 'alert', 'habits', 'doors', 'health'];
const MAX_CLIENT_MESSAGE_BYTES = 4096;
const MAX_BUFFERED_BYTES = 1_000_000;

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const log = opts.logger ?? consoleLogger;
  const host = opts.host ?? '127.0.0.1';
  const allowed = new Set(opts.allowedOrigins ?? []);
  const latest = new Map<ServerMessageType, string>();
  const source = opts.source;

  const http: HttpServer = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('WebSocket only. See apps/server/README.md.\n');
  });

  const wss = new WebSocketServer({
    server: http,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
    // A web page on another site must not be able to talk to this socket. Non-browser clients send no Origin.
    verifyClient: ({ origin }: { origin?: string }) => !origin || LOCAL_ORIGIN.test(origin) || allowed.has(origin),
  });

  let onMessageErrors = 0;
  const broadcast = (msg: ServerMessage): void => {
    // An observer (a test, the cloud publisher) must never be able to stop a message reaching the WebSocket clients.
    try {
      opts.onMessage?.(msg);
    } catch (e) {
      onMessageErrors++;
      if (onMessageErrors === 1 || onMessageErrors % 1000 === 0) {
        log.error(`onMessage observer threw (${onMessageErrors} so far), ignored: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const text = JSON.stringify(msg);
    latest.set(msg.type, text);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount < MAX_BUFFERED_BYTES) client.send(text);
    }
  };

  let bridge: HubBridge | null = null;
  if (source.id !== 'mock') {
    bridge = new HubBridge({
      config: opts.config,
      sourceId: source.id,
      emit: broadcast,
      logger: log,
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.tracker ? { tracker: opts.tracker } : {}),
      ...(opts.alertEngine ? { alertEngine: opts.alertEngine } : {}),
      ...(opts.unusualStay ? { unusualStay: opts.unusualStay } : {}),
      ...(opts.placeAt ? { placeAt: opts.placeAt } : {}),
      ...(opts.fallSignal ? { fallSignal: opts.fallSignal } : {}),
    });
  }

  wss.on('connection', (ws, req) => {
    const who = req.socket.remoteAddress ?? 'client';
    log.info(`client connected (${who}), ${wss.clients.size} total`);
    ws.on('error', (e) => log.warn(`client socket error: ${e.message}`));
    ws.on('close', () => log.info(`client disconnected (${who}), ${wss.clients.size} left`));
    ws.on('message', (data) => {
      const parsed = parseClientMessage(data);
      if (!parsed.ok) {
        log.warn(`ignored invalid client message: ${parsed.error.kind}: ${quoteForLog(parsed.error.message, 200)}`);
        return;
      }
      try {
        if (source.handleClient) source.handleClient(parsed.value);
        else bridge?.handleClient(parsed.value);
      } catch (e) {
        log.error(`error handling client message: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
    // on connect: the latest of each type, at once
    for (const type of SEND_ORDER) {
      const text = latest.get(type);
      if (text !== undefined) ws.send(text);
    }
  });
  wss.on('error', (e) => log.error(`websocket server error: ${e.message}`));

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port ?? WS_PORT, host, () => {
      http.off('error', reject);
      resolve();
    });
  });
  http.on('error', (e) => log.error(`http server error: ${e.message}`));

  bridge?.start();
  await source.start((event) => {
    try {
      if (event.kind === 'world') broadcast(event.message);
      else bridge?.handle(event);
    } catch (e) {
      log.error(`error handling ${event.kind}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  const port = (http.address() as AddressInfo).port;
  return {
    port,
    host,
    clientCount: () => wss.clients.size,
    close: async () => {
      bridge?.stop();
      await source.stop();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
}
