import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { parseHubLine, type HubLine, type ParseResult } from '@wth/contract';
import { LineSplitter } from './line-splitter.js';
import { HubSource, type HubSourceOptions } from './hub-source.js';
import type { SourceListener } from '../source.js';

export interface ReplaySourceOptions extends HubSourceOptions {
  /** A `.jsonl` file of hub lines. Ignored if `input` is given. */
  file?: string;
  /** Replace the file with any readable stream (tests use an in-memory one). */
  input?: () => Readable;
  /** 1 = original timing, 2 = twice as fast. */
  speed?: number;
  /** Start again when the file ends. */
  loop?: boolean;
}

interface Entry {
  raw: string;
  result: ParseResult<HubLine>;
  /** Hub uptime from the line, if it was a valid line. */
  ms: number | null;
  /** Arrival time written by the recorder (`rx`, server clock), if the line has one. */
  rx: number | null;
}

/** The recorder's `rx` field (src/hub/recorder.ts), or null. The contract parser drops unknown keys, so read it here. */
function rxOf(raw: string): number | null {
  try {
    const o = JSON.parse(raw) as { rx?: unknown };
    return typeof o.rx === 'number' && Number.isFinite(o.rx) ? o.rx : null;
  } catch {
    return null;
  }
}

async function readLines(stream: Readable): Promise<string[]> {
  const splitter = new LineSplitter();
  const lines: string[] = [];
  for await (const chunk of stream) lines.push(...splitter.push(chunk as Buffer | string));
  const rest = splitter.flush();
  if (rest !== null) lines.push(rest);
  return lines;
}

/**
 * Plays a recorded `.jsonl` file of hub lines at their original timing: the gap between two lines is
 * the difference of their `rx` arrival times when both have one (files from `--record`), else of their
 * hub `ms` fields. Lines that fail validation are counted and skipped with
 * no delay. When the file ends the source simply goes quiet, so the hub-offline watchdog fires
 * after `hubOfflineAfterMs`, the same as an unplugged hub.
 */
export class ReplaySource extends HubSource {
  readonly id = 'replay' as const;

  private readonly file: string | undefined;
  private readonly input: (() => Readable) | undefined;
  private readonly speed: number;
  private readonly loop: boolean;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private runId = 0;

  constructor(opts: ReplaySourceOptions) {
    super(opts);
    this.file = opts.file;
    this.input = opts.input;
    this.speed = opts.speed ?? 1;
    this.loop = opts.loop ?? false;
    if (!(this.speed > 0)) throw new Error(`replay speed must be > 0, got ${this.speed}`);
    if (!this.file && !this.input) throw new Error('ReplaySource needs a file or an input stream');
  }

  async start(listener: SourceListener): Promise<void> {
    this.listener = listener;
    const run = ++this.runId;
    let lines: string[];
    try {
      const stream = this.input ? this.input() : createReadStream(this.file as string);
      lines = await readLines(stream);
    } catch (e) {
      this.log.error(`replay: cannot read input: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (run !== this.runId) return;
    const entries: Entry[] = lines.map((raw) => {
      const result = parseHubLine(raw);
      return { raw, result, ms: result.ok ? result.value.ms : null, rx: result.ok ? rxOf(raw) : null };
    });
    this.log.info(`replay: ${entries.length} lines loaded, speed ${this.speed}${this.loop ? ', looping' : ''}`);
    this.play(entries, 0, null, null, run);
  }

  stop(): void {
    this.runId++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.resetState();
    this.listener = null;
  }

  private play(entries: Entry[], index: number, prevMs: number | null, prevRx: number | null, run: number): void {
    if (run !== this.runId) return;
    const entry = entries[index];
    if (!entry) {
      if (this.loop && entries.length > 0) {
        this.log.info('replay: looping');
        this.play(entries, 0, null, null, run);
      } else {
        this.log.info('replay: finished; the hub will read offline after the silence timeout');
      }
      return;
    }
    const deliver = (): void => {
      this.timer = null;
      if (run !== this.runId) return;
      this.ingest(entry.result, entry.raw);
      this.play(entries, index + 1, entry.ms ?? prevMs, entry.ms === null ? prevRx : entry.rx, run);
    };
    let gap = 0;
    if (entry.rx !== null && prevRx !== null) gap = entry.rx - prevRx;
    else if (entry.ms !== null && prevMs !== null) gap = entry.ms - prevMs;
    const delay = Math.max(0, gap / this.speed);
    if (delay <= 0) deliver();
    else this.timer = setTimeout(deliver, delay);
  }
}
