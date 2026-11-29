import { WS_PORT } from '@wth/contract';
import type { Store } from '../state/store';
import type { LiveLink } from './link';
import { parseMessage } from './messages';

const MIN_RETRY_MS = 500;
const MAX_RETRY_MS = 5000;
/** If an open socket hears nothing at all for this long, treat it as dead and reconnect. */
const SILENCE_LIMIT_MS = 6000;
/** Log the first few rejected messages, then every 100th, so the console stays readable. */
const LOG_FIRST = 5;

/** `?ws=ws://host:port` overrides the address (for a second laptop or a different port). */
export function socketUrl(): string {
  try {
    const q = new URLSearchParams(window.location.search).get('ws');
    if (q && /^wss?:\/\//.test(q)) return q;
  } catch {
    /* fall through */
  }
  return `ws://localhost:${WS_PORT}`;
}

/**
 * The one WebSocket to the server. Reconnects by itself with a growing wait (0.5 s up to 5 s), so
 * stopping and restarting the server recovers without a page reload. Every incoming message is
 * validated; anything that does not match the contract is counted and ignored.
 */
export class LiveSocket implements LiveLink {
  private ws: WebSocket | null = null;
  private retryTimer: number | null = null;
  private silenceTimer: number | null = null;
  private attempts = 0;
  private stopped = false;
  private lastHeard = 0;

  constructor(
    private readonly store: Store,
    private readonly url: string = socketUrl(),
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
    this.silenceTimer = window.setInterval(() => this.checkSilence(), 1000);
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    if (this.silenceTimer !== null) window.clearInterval(this.silenceTimer);
    this.retryTimer = null;
    this.silenceTimer = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  /** Send `{"type":"relearn"}`. Returns false if the socket is not open. */
  sendRelearn(): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type: 'relearn' }));
    this.store.noteRelearnSent();
    return true;
  }

  /** Send `{"type":"set_still_alerts","paused":…}`. Returns false if the socket is not open. */
  sendStillAlertsPaused(paused: boolean): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type: 'set_still_alerts', paused }));
    return true;
  }

  private connect(): void {
    if (this.stopped) return;
    this.store.setConnection('connecting', Date.now(), { retryAt: null });
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      console.warn('[web] could not open the WebSocket', e);
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempts = 0;
      this.lastHeard = Date.now();
      this.store.setConnection('open', Date.now());
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      const now = Date.now();
      this.lastHeard = now;
      const parsed = parseMessage(typeof ev.data === 'string' ? ev.data : null);
      if (parsed.ok) {
        this.store.apply(parsed.message, now);
        return;
      }
      this.store.noteRejected();
      const n = this.store.getState().rejected;
      if (n <= LOG_FIRST || n % 100 === 0) console.warn(`[web] ignored a message that does not match the contract (#${n}): ${parsed.reason}`);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.scheduleRetry();
    };
    ws.onerror = () => {
      // onclose always follows; the retry happens there. Nothing to log: a closed server is expected.
    };
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    const wait = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** this.attempts);
    this.attempts += 1;
    const now = Date.now();
    this.store.setConnection('closed', now, { attempts: this.attempts, retryAt: now + wait });
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, wait);
  }

  private checkSilence(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - this.lastHeard > SILENCE_LIMIT_MS) {
      console.warn('[web] the server has been silent too long; reconnecting');
      this.ws = null;
      ws.close();
      this.scheduleRetry();
    }
  }
}
