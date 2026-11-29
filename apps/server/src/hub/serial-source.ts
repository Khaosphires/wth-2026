import type { Readable } from 'node:stream';
import { LineSplitter } from './line-splitter.js';
import { HubSource, type HubSourceOptions } from './hub-source.js';
import type { SourceListener } from '../source.js';

/** What we need from an opened serial port: a byte stream we can close. */
export type HubPort = Readable & { close?: (cb?: (err?: Error | null) => void) => void };
export type OpenPort = (path: string, baudRate: number) => Promise<HubPort>;

export interface SerialSourceOptions extends HubSourceOptions {
  path: string;
  /** The contract says 921600 baud; the hub is native USB so the number is mostly ignored. */
  baudRate?: number;
  /** Replace the real serial port (tests use an in-memory stream). */
  open?: OpenPort;
  /** Wait before trying to open the port again after a failure or a lost port. */
  retryMs?: number;
  /**
   * What the byte stream is, for log lines only: `serial` (default) or `tcp`. The source id stays
   * `serial` either way (the contract's `health.source` has no other live value).
   */
  transport?: 'serial' | 'tcp';
}

/** Opens the real port. `serialport` is imported only here so nothing else needs the native module. */
export const openSerialPort: OpenPort = async (path, baudRate) => {
  const { SerialPort } = await import('serialport');
  const port = new SerialPort({ path, baudRate, autoOpen: false });
  await new Promise<void>((resolve, reject) => port.open((err) => (err ? reject(err) : resolve())));
  return port as unknown as HubPort;
};

/**
 * Reads newline-delimited JSON from the hub over USB serial. Every line goes through the contract
 * validators; rejected lines are counted and logged and never crash anything. If the port cannot be
 * opened or goes away it reports the hub offline and keeps retrying. No valid line for
 * `hubOfflineAfterMs` also reports the hub offline.
 */
export class SerialSource extends HubSource {
  readonly id = 'serial' as const;

  private readonly path: string;
  private readonly baudRate: number;
  private readonly open: OpenPort;
  private readonly retryMs: number;
  private readonly transport: 'serial' | 'tcp';
  private port: HubPort | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private generation = 0;

  constructor(opts: SerialSourceOptions) {
    super({ ...opts, label: opts.transport ?? 'serial' });
    this.transport = opts.transport ?? 'serial';
    this.path = opts.path;
    this.baudRate = opts.baudRate ?? 921600;
    this.open = opts.open ?? openSerialPort;
    this.retryMs = opts.retryMs ?? 2000;
  }

  start(listener: SourceListener): void {
    this.listener = listener;
    this.stopped = false;
    void this.connect();
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.generation++;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const port = this.port;
    this.port = null;
    this.resetState();
    this.listener = null;
    if (!port) return Promise.resolve();
    port.removeAllListeners('data');
    return new Promise((resolve) => {
      if (typeof port.close === 'function') port.close(() => resolve());
      else {
        port.destroy();
        resolve();
      }
    });
  }

  private async connect(): Promise<void> {
    const gen = ++this.generation;
    let port: HubPort;
    try {
      port = await this.open(this.path, this.baudRate);
    } catch (e) {
      if (gen !== this.generation) return;
      const what = this.transport === 'tcp' ? 'cannot connect to' : 'cannot open';
      this.log.error(`${this.label}: ${what} ${this.path}: ${e instanceof Error ? e.message : String(e)}; retrying in ${this.retryMs} ms`);
      this.scheduleRetry();
      return;
    }
    if (gen !== this.generation) {
      port.destroy();
      return;
    }
    this.port = port;
    this.log.info(`${this.label}: ${this.transport === 'tcp' ? 'connected to' : 'opened'} ${this.path}`);
    const splitter = new LineSplitter();
    let ended = false;
    const lost = (why: string): void => {
      if (ended || gen !== this.generation) return;
      ended = true;
      const rest = splitter.flush();
      if (rest !== null) this.ingestRaw(rest); // a truncated line: counted as rejected
      this.log.warn(`${this.label}: ${this.path} ${why}`);
      this.port = null;
      this.markOffline();
      this.scheduleRetry();
    };
    port.on('data', (chunk: Buffer | string) => {
      try {
        for (const line of splitter.push(chunk)) this.ingestRaw(line);
      } catch (e) {
        // never let a bad chunk take the process down
        this.log.error(`${this.label}: unexpected error handling data: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
    port.on('error', (e: Error) => lost(`error: ${e.message}`));
    port.on('close', () => lost('closed'));
    port.on('end', () => lost('ended'));
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) void this.connect();
    }, this.retryMs);
  }
}
