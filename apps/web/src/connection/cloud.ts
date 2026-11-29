import type { Store } from '../state/store';
import type { LiveLink } from './link';
import { parseMessage } from './messages';

/** How often the family link asks for the latest state (one request in flight at a time). */
export const POLL_INTERVAL_MS = 400;
export const POLL_TIMEOUT_MS = 3000;
/** Closed after this many failed polls in a row, or this long without a good one. */
export const FAILS_TO_CLOSE = 3;
export const SILENCE_LIMIT_MS = 6000;
/** The laptop's server has not sent anything to the site for longer than this: the monitor counts as not connected. */
export const PUBLISHER_SILENT_MS = 6000;
/** While the monitor is silent, ask once a second. */
export const SILENT_POLL_MS = 1000;
const MIN_RETRY_MS = 500;
const MAX_RETRY_MS = 5000;
/** A wrong or missing key will not fix itself: ask this rarely. */
export const KEY_REJECTED_RETRY_MS = 5000;
/** Log the first few rejected messages, then every 100th. */
const LOG_FIRST = 5;

export const STATE_PATH = '/api/state';
export const KEY_HEADER = 'x-presense-key';
const KEY_PARAM = 'k';
const KEY_STORAGE = 'presense-view-key';

export interface ViewKeyDeps {
  search: string;
  pathname: string;
  hash: string;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  replaceUrl: (url: string) => void;
}

/**
 * The family link's view key. Taken once at startup from `?k=`: kept in sessionStorage for this tab
 * and removed from the address bar so it is not left in the visible URL or in a shared screenshot.
 * Without `?k=` it is read back from sessionStorage. Never logged.
 */
export function takeViewKey(d: ViewKeyDeps): string | null {
  let fromUrl: string | null = null;
  const params = new URLSearchParams(d.search);
  fromUrl = params.get(KEY_PARAM);
  if (fromUrl) {
    try {
      d.storage?.setItem(KEY_STORAGE, fromUrl);
    } catch {
      /* storage blocked: the key still works for this page load */
    }
    params.delete(KEY_PARAM);
    const rest = params.toString();
    try {
      d.replaceUrl(`${d.pathname}${rest ? `?${rest}` : ''}${d.hash}`);
    } catch {
      /* nothing more to do */
    }
    return fromUrl;
  }
  try {
    return d.storage?.getItem(KEY_STORAGE) || null;
  } catch {
    return null;
  }
}

/** `takeViewKey` wired to the real page. */
export function takeViewKeyFromPage(): string | null {
  let storage: Storage | null = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  return takeViewKey({
    search: window.location.search,
    pathname: window.location.pathname,
    hash: window.location.hash,
    storage,
    replaceUrl: (url) => window.history.replaceState(window.history.state, '', url),
  });
}

export interface CloudPollerOptions {
  /** Defaults to the page's `fetch`. */
  fetchFn?: typeof fetch;
  /** Defaults to `/api/state` on the page's own origin. */
  url?: string;
}

/** True only when both server-clock fields are numbers and the last publish is recent enough. */
export function publisherIsFresh(serverTime: unknown, publisherLastSeen: unknown): boolean {
  if (typeof serverTime !== 'number' || typeof publisherLastSeen !== 'number') return false;
  if (!Number.isFinite(serverTime) || !Number.isFinite(publisherLastSeen)) return false;
  return serverTime - publisherLastSeen <= PUBLISHER_SILENT_MS;
}

type Outcome = 'ok' | 'fail' | 'key' | 'silent';

/**
 * The family link's connection: asks `GET /api/state` on the page's own origin every 400 ms and
 * feeds the same store as the WebSocket does. A message is applied only when its own `ts` is new,
 * because the app judges freshness by arrival time: a state that stopped changing must go stale.
 */
export class CloudPoller implements LiveLink {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private abort: AbortController | null = null;
  private stopped = true;
  private isOpen = false;
  private fails = 0;
  private lastOkAt = 0;
  private readonly lastTs = new Map<string, number>();
  private readonly fetchFn: typeof fetch;
  private readonly url: string;

  constructor(
    private readonly store: Store,
    private readonly key: string | null,
    opts: CloudPollerOptions = {},
  ) {
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    this.url = opts.url ?? STATE_PATH;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.isOpen = false;
    this.fails = 0;
    this.lastOkAt = Date.now();
    this.store.setConnection('connecting', Date.now(), { retryAt: null });
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.abort?.abort();
    this.abort = null;
  }

  /** The family link cannot send anything to the monitor. */
  sendRelearn(): boolean {
    return false;
  }

  /** The family link has no demo switch: it only shows whether the laptop paused the still-too-long alert. */
  sendStillAlertsPaused(_paused: boolean): boolean {
    return false;
  }

  private schedule(wait: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, wait);
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    const began = Date.now();
    const outcome = await this.request();
    if (this.stopped) return;
    const now = Date.now();
    if (outcome === 'ok') {
      this.fails = 0;
      this.lastOkAt = now;
      if (!this.isOpen) {
        this.isOpen = true;
        this.store.setConnection('open', now);
      }
      this.schedule(Math.max(0, POLL_INTERVAL_MS - (now - began)));
      return;
    }
    if (outcome === 'key') {
      this.fails += 1;
      this.isOpen = false;
      this.store.setConnection('closed', now, { attempts: this.fails, retryAt: now + KEY_REJECTED_RETRY_MS, reason: 'key_rejected' });
      this.schedule(KEY_REJECTED_RETRY_MS);
      return;
    }
    if (outcome === 'silent') {
      // The site answered, but the laptop has stopped publishing: nothing was applied, nothing is live.
      this.fails += 1;
      this.isOpen = false;
      this.store.setConnection('closed', now, { attempts: this.fails, retryAt: now + SILENT_POLL_MS, reason: 'publisher_silent' });
      this.schedule(SILENT_POLL_MS);
      return;
    }
    this.fails += 1;
    if (this.fails >= FAILS_TO_CLOSE || now - this.lastOkAt >= SILENCE_LIMIT_MS) {
      const wait = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** (this.fails - FAILS_TO_CLOSE));
      this.isOpen = false;
      this.store.setConnection('closed', now, { attempts: this.fails, retryAt: now + wait });
      this.schedule(wait);
      return;
    }
    this.schedule(POLL_INTERVAL_MS);
  }

  private async request(): Promise<Outcome> {
    const ctrl = new AbortController();
    this.abort = ctrl;
    const timeout = setTimeout(() => ctrl.abort(), POLL_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = {};
      if (this.key) headers[KEY_HEADER] = this.key;
      const res = await this.fetchFn(this.url, { headers, cache: 'no-store', signal: ctrl.signal, credentials: 'omit' });
      if (res.status === 401) return 'key';
      if (!res.ok) return 'fail';
      const body: unknown = await res.json();
      const b = body as { ok?: unknown; messages?: unknown; server_time?: unknown; publisher_last_seen_ms?: unknown } | null;
      if (b?.ok !== true || !Array.isArray(b.messages)) return 'fail';
      // Is the monitor still publishing? Judged on the server's clock only (both fields), never the browser's.
      if (!publisherIsFresh(b.server_time, b.publisher_last_seen_ms)) return 'silent';
      this.applyAll(b.messages);
      return 'ok';
    } catch {
      return 'fail';
    } finally {
      clearTimeout(timeout);
      if (this.abort === ctrl) this.abort = null;
    }
  }

  private applyAll(messages: unknown[]): void {
    for (const raw of messages) {
      const o = raw as { type?: unknown; ts?: unknown } | null;
      const type = typeof o?.type === 'string' ? o.type : null;
      const ts = typeof o?.ts === 'number' ? o.ts : null;
      // Same state as last time: do not re-apply, so its arrival time stays honest and it can go stale.
      if (type !== null && ts !== null) {
        if (this.lastTs.get(type) === ts) continue;
        this.lastTs.set(type, ts);
      }
      const parsed = parseMessage(raw);
      if (parsed.ok) {
        this.store.apply(parsed.message, Date.now());
        continue;
      }
      this.store.noteRejected();
      const n = this.store.getState().rejected;
      if (n <= LOG_FIRST || n % 100 === 0) console.warn(`[web] ignored a message that does not match the contract (#${n}): ${parsed.reason}`);
    }
  }
}
