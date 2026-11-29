import { parseHubLine, type HubLine, type ParseResult } from '@wth/contract';
import { consoleLogger, quoteForLog, type Logger } from '../log.js';
import type { Source, SourceId, SourceListener } from '../source.js';

export interface HubSourceStats {
  accepted: number;
  rejected: number;
}

export interface HubSourceOptions {
  /** No valid line for this long means the hub is offline. */
  hubOfflineAfterMs: number;
  logger?: Logger;
  /** Prefix for log lines. Defaults to the source id. A transport that reuses a source (TCP) names itself here. */
  label?: string;
}

const LOG_FIRST_REJECTS = 5;
const LOG_REJECT_EVERY = 100;

/**
 * Shared by SerialSource and ReplaySource: validates lines with the contract, counts and logs the
 * rejected ones, never throws on bad input, and runs the watchdog that reports the hub offline.
 *
 * "Alive" means a VALID line arrived. A hub that only sends garbage is not alive: nothing on a
 * screen may read as fine because noise is coming in.
 */
export abstract class HubSource implements Source {
  abstract readonly id: SourceId;
  readonly stats: HubSourceStats = { accepted: 0, rejected: 0 };

  protected readonly log: Logger;
  private readonly labelOverride: string | undefined;
  protected listener: SourceListener | null = null;
  private online = false;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private readonly offlineAfterMs: number;

  constructor(opts: HubSourceOptions) {
    this.offlineAfterMs = opts.hubOfflineAfterMs;
    this.log = opts.logger ?? consoleLogger;
    this.labelOverride = opts.label;
  }

  abstract start(listener: SourceListener): void | Promise<void>;
  abstract stop(): void | Promise<void>;

  /** Prefix for log lines (`id` is a subclass field, so it is read lazily, not in the constructor). */
  protected get label(): string {
    return this.labelOverride ?? this.id;
  }

  get isOnline(): boolean {
    return this.online;
  }

  /** Validate and forward one raw line. Never throws. */
  protected ingestRaw(raw: string): void {
    this.ingest(parseHubLine(raw), raw);
  }

  /** Lines starting with `#` are human-readable diagnostics from the hub (contract section A). */
  diagnosticLines = 0;

  protected ingest(result: ParseResult<HubLine>, raw: string): void {
    if (!result.ok && raw.trimStart().startsWith('#')) {
      // not data: skipped, not counted as rejected, and not proof the hub is alive
      this.diagnosticLines++;
      return;
    }
    if (!result.ok) {
      this.stats.rejected++;
      const n = this.stats.rejected;
      if (n <= LOG_FIRST_REJECTS || n % LOG_REJECT_EVERY === 0) {
        // the error message can quote the peer's own text (zod puts a bad enum value in it): quote it like the line
        this.log.warn(`${this.label}: rejected line #${n} (${result.error.kind}: ${quoteForLog(result.error.message, 200)}): ${quoteForLog(raw, 100)}`);
      }
      return;
    }
    this.stats.accepted++;
    this.markAlive();
    this.listener?.({ kind: 'hub-line', line: result.value });
  }

  /** Call when the link itself is lost (port closed). */
  protected markOffline(): void {
    this.clearWatchdog();
    if (this.online) {
      this.online = false;
      this.log.warn(`${this.label}: hub offline`);
      this.listener?.({ kind: 'hub-offline' });
    }
  }

  protected resetState(): void {
    this.clearWatchdog();
    this.online = false;
  }

  private markAlive(): void {
    if (!this.online) {
      this.online = true;
      this.log.info(`${this.label}: hub online`);
      this.listener?.({ kind: 'hub-online' });
    }
    this.clearWatchdog();
    this.watchdog = setTimeout(() => this.markOffline(), this.offlineAfterMs);
  }

  private clearWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
  }
}
