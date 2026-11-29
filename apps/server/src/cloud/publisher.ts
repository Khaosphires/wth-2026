import type { ServerMessage, ServerMessageType } from '@wth/contract';
import type { Logger } from '../log.js';

/** How often the publisher looks for changed messages and sends them (one request per tick at most). */
export const DEFAULT_PUBLISH_INTERVAL_MS = 400;
/** A request that takes longer than this is aborted. */
export const DEFAULT_PUBLISH_TIMEOUT_MS = 3000;
/** After a failed request, wait at least this long before the next attempt. */
export const DEFAULT_PUBLISH_BACKOFF_MS = 2000;
/** The endpoint accepts at most 262144 bytes; stay under it. Over this, the `room` message is left out. */
export const MAX_PUBLISH_BODY_BYTES = 250_000;
/** The token must be at least this long (`--publish` fails fast otherwise). */
export const MIN_PUBLISH_TOKEN_LENGTH = 32;
export const PUBLISH_TOKEN_ENV = 'PRESENSE_PUBLISH_TOKEN';
export const PUBLISH_PATH = '/api/publish';

/** Same order the WebSocket server sends on connect (`SEND_ORDER` in server.ts). */
const TYPES: readonly ServerMessageType[] = ['room', 'person', 'vitals', 'alert', 'habits', 'doors', 'health'];
/** Log the first failure of an outage, then every this many consecutive failures. */
const WARN_EVERY = 50;

/** The part of the global `fetch` the publisher uses. */
export type PublishFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: 'error' },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface PublisherTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

// Looked up at call time, so test fake timers installed after import still apply.
const realTimers: PublisherTimers = {
  setInterval: (fn, ms) => {
    const h = globalThis.setInterval(fn, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearInterval: (h) => globalThis.clearInterval(h as Parameters<typeof clearInterval>[0]),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as Parameters<typeof clearTimeout>[0]),
};

export interface CloudPublisherOptions {
  /** The site's base URL (see `parsePublishUrl`). */
  baseUrl: string;
  /** The publish token. Only ever sent in the Authorization header; never logged. */
  token: string;
  logger: Logger;
  intervalMs?: number;
  timeoutMs?: number;
  backoffMs?: number;
  maxBodyBytes?: number;
  fetch?: PublishFetch;
  now?: () => number;
  timers?: PublisherTimers;
}

export interface PublisherStats {
  /** Requests the endpoint accepted. */
  sent: number;
  /** Requests that failed (HTTP error, network error, timeout). */
  failed: number;
  /** Ticks skipped because the previous request was still running. */
  skipped: number;
  lastOkAt: number | null;
  lastRttMs: number | null;
  lastError: string | null;
}

interface Snapshot {
  type: ServerMessageType;
  ts: number;
  text: string;
}

/**
 * Validates the `--publish` value and returns it parsed. https is required; plain http is allowed
 * only for 127.0.0.1 and localhost (tests). Only the site's base URL is accepted: no credentials,
 * path, query or fragment, so a token can never end up in a URL and the target is exactly one origin.
 */
export function parsePublishUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The argument is never echoed: a token pasted here by mistake must not reach the terminal or a log.
    throw new Error(`--publish needs the site's base URL, for example https://example.vercel.app (the value given, ${raw.length} characters, is not a URL and is not shown)`);
  }
  const localHttp = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  if (url.protocol !== 'https:' && !localHttp) {
    throw new Error(`--publish must be an https:// URL (http:// is allowed only for 127.0.0.1 and localhost), got ${url.protocol}//${url.host}`);
  }
  if (url.username !== '' || url.password !== '') throw new Error('--publish must not contain a user name or password; the token comes from the environment');
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new Error(`--publish takes the site's base URL only (${url.origin}), with no path, query or fragment; the server adds ${PUBLISH_PATH}`);
  }
  return url;
}

function describeStatus(status: number, origin: string): string {
  switch (status) {
    case 401:
      return `the publish token was refused by ${origin} (HTTP 401). Check that ${PUBLISH_TOKEN_ENV} here matches the token set on the site`;
    case 400:
      return `${origin} rejected the message body (HTTP 400)`;
    case 413:
      return `${origin} says the message body is too large (HTTP 413)`;
    case 503:
      return `${origin} says its backend is not set up (HTTP 503)`;
    default:
      return `${origin} answered HTTP ${status}`;
  }
}

/**
 * Sends the server's latest outgoing messages to the cloud endpoint, so a public copy of the web
 * app can show them. `offer` is called for every broadcast message and only remembers the newest of
 * each type; a timer sends, in one request, the types that changed since their last successful send.
 * It never blocks or throws into the WebSocket path.
 */
export class CloudPublisher {
  private readonly endpoint: string;
  private readonly origin: string;
  private readonly token: string;
  private readonly log: Logger;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly backoffMs: number;
  private readonly maxBodyBytes: number;
  private readonly fetchFn: PublishFetch;
  private readonly now: () => number;
  private readonly timers: PublisherTimers;

  private readonly latest = new Map<ServerMessageType, Snapshot>();
  private readonly sent = new Map<ServerMessageType, Snapshot>();
  private timer: unknown = null;
  private started = false;
  private stopped = false;
  private inFlight: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private retryNotBefore = 0;

  private nSent = 0;
  private nFailed = 0;
  private nSkipped = 0;
  private lastOkAt: number | null = null;
  private lastRttMs: number | null = null;
  private lastError: string | null = null;

  private everSucceeded = false;
  private failStreak = 0;
  private lastLoggedKind: string | null = null;
  private roomDropLogged = false;

  constructor(opts: CloudPublisherOptions) {
    const url = parsePublishUrl(opts.baseUrl);
    this.origin = url.origin;
    this.endpoint = `${url.origin}${PUBLISH_PATH}`;
    this.token = opts.token;
    this.log = opts.logger;
    this.intervalMs = opts.intervalMs ?? DEFAULT_PUBLISH_INTERVAL_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS;
    this.backoffMs = opts.backoffMs ?? DEFAULT_PUBLISH_BACKOFF_MS;
    this.maxBodyBytes = opts.maxBodyBytes ?? MAX_PUBLISH_BODY_BYTES;
    this.fetchFn = opts.fetch ?? ((u, init) => fetch(u, init));
    this.now = opts.now ?? Date.now;
    this.timers = opts.timers ?? realTimers;
  }

  /** The site's origin (scheme, host, port): what the logs and the banner show. */
  get target(): string {
    return this.origin;
  }

  get stats(): PublisherStats {
    return {
      sent: this.nSent,
      failed: this.nFailed,
      skipped: this.nSkipped,
      lastOkAt: this.lastOkAt,
      lastRttMs: this.lastRttMs,
      lastError: this.lastError,
    };
  }

  /** Remember the newest message of its type. Never throws, never waits. */
  offer(msg: ServerMessage): void {
    try {
      if (this.stopped) return;
      const type = (msg as { type?: unknown }).type;
      if (typeof type !== 'string' || !TYPES.includes(type as ServerMessageType)) return;
      const ts = (msg as { ts?: unknown }).ts;
      const text = JSON.stringify(msg);
      if (typeof text !== 'string') return;
      this.latest.set(type as ServerMessageType, { type: type as ServerMessageType, ts: typeof ts === 'number' ? ts : NaN, text });
    } catch {
      // a circular reference or a throwing getter: this message is not published, nothing else is affected
    }
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.timer = this.timers.setInterval(() => this.tick(), this.intervalMs);
  }

  /** Cancels the timer and aborts a request in flight. Nothing pending is flushed. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
    this.controller?.abort();
    await this.inFlight;
  }

  private changed(): Snapshot[] {
    const out: Snapshot[] = [];
    for (const type of TYPES) {
      const cur = this.latest.get(type);
      if (!cur) continue;
      const prev = this.sent.get(type);
      if (!prev || !Object.is(prev.ts, cur.ts) || prev.text !== cur.text) out.push(cur);
    }
    return out;
  }

  private tick(): void {
    if (this.stopped) return;
    const pending = this.changed();
    if (pending.length === 0) return;
    if (this.inFlight) {
      this.nSkipped++;
      return;
    }
    if (this.now() < this.retryNotBefore) return;
    this.inFlight = this.send(pending).finally(() => {
      this.inFlight = null;
    });
  }

  private async send(pending: Snapshot[]): Promise<void> {
    let batch = pending;
    let body = bodyOf(batch);
    if (Buffer.byteLength(body) > this.maxBodyBytes && batch.some((s) => s.type === 'room')) {
      batch = batch.filter((s) => s.type !== 'room');
      body = bodyOf(batch);
      if (!this.roomDropLogged) {
        this.roomDropLogged = true;
        this.log.warn(`cloud: the room message is too large to publish (over ${this.maxBodyBytes} bytes in one request); sending the other messages without it`);
      }
    }
    if (batch.length === 0) return;

    const controller = new AbortController();
    this.controller = controller;
    let timedOut = false;
    const timeout = this.timers.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const startedAt = this.now();
    try {
      const abortedP = new Promise<never>((_, reject) => {
        const onAbort = (): void => reject(new Error('aborted'));
        if (controller.signal.aborted) onAbort();
        else controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      abortedP.catch(() => {}); // never an unhandled rejection when the request wins the race
      const res = await Promise.race([
        this.fetchFn(this.endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
          body,
          signal: controller.signal,
          redirect: 'error',
        }),
        abortedP,
      ]);
      res.text().catch(() => ''); // release the connection; the body is not needed
      if (this.stopped) return;
      if (res.status >= 200 && res.status < 300) this.succeeded(batch, startedAt);
      else this.failed(`http-${res.status}`, describeStatus(res.status, this.origin), `HTTP ${res.status}`);
    } catch (e) {
      if (this.stopped) return; // aborted by stop(): not a failure
      if (timedOut) this.failed('timeout', `the request to ${this.origin} timed out after ${this.timeoutMs} ms`, `timed out after ${this.timeoutMs} ms`);
      else {
        const msg = this.scrub(errorText(e));
        this.failed(`network:${msg}`, `could not reach ${this.origin}: ${msg}`, msg);
      }
    } finally {
      this.timers.clearTimeout(timeout);
      if (this.controller === controller) this.controller = null;
    }
  }

  private succeeded(batch: Snapshot[], startedAt: number): void {
    const t = this.now();
    for (const s of batch) this.sent.set(s.type, s);
    this.nSent++;
    this.lastOkAt = t;
    this.lastRttMs = t - startedAt;
    if (this.failStreak > 0) {
      this.log.info(`cloud: publishing to ${this.origin} recovered after ${this.failStreak} failed ${this.failStreak === 1 ? 'attempt' : 'attempts'}`);
    }
    if (!this.everSucceeded) this.log.info(`cloud: publishing to ${this.origin}`);
    this.everSucceeded = true;
    this.failStreak = 0;
    this.lastLoggedKind = null;
    this.retryNotBefore = 0;
  }

  private failed(kind: string, why: string, short: string): void {
    this.nFailed++;
    this.failStreak++;
    this.lastError = short;
    this.retryNotBefore = this.now() + this.backoffMs;
    // The first failure of an outage, then every WARN_EVERY-th; also when the cause changes (a refused token must be seen).
    if (this.failStreak === 1 || this.failStreak % WARN_EVERY === 0 || kind !== this.lastLoggedKind) {
      this.lastLoggedKind = kind;
      this.log.warn(`cloud: ${why} (${this.failStreak} failed in a row; the latest messages go out when it works again)`);
    }
  }

  /** Belt and braces: an error message must never carry the token into a log line. */
  private scrub(s: string): string {
    return this.token.length > 0 ? s.split(this.token).join('***') : s;
  }
}

function bodyOf(batch: readonly Snapshot[]): string {
  // The texts are the messages exactly as JSON.stringify gave them at offer time.
  return `{"v":1,"messages":[${batch.map((s) => s.text).join(',')}]}`;
}

function errorText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as { cause?: unknown }).cause;
  const code = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? `${e.message} (${code})` : e.message;
}
