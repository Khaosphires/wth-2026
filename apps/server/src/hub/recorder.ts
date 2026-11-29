import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { HubLine } from '@wth/contract';
import type { Logger } from '../log.js';
import type { Source, SourceListener } from '../source.js';

/**
 * Writes every ACCEPTED hub line to a `.jsonl` file, one JSON object per line: the line as the
 * contract (section A) defines it, plus `rx`, the server clock (Unix ms) when it arrived.
 *
 * Why this shape: the tracker's training script (`npm run train -w packages/tracker -- file.jsonl`,
 * `parseRecording` in packages/tracker/src/train/dataset.ts) reads plain contract lines and ignores
 * extra keys, and `parseHubLine` also ignores extra keys, so the same file trains and replays. The
 * replay uses `rx` for its timing between two lines that both have it (so a hub reboot or a silent hub replays as
 * it happened), and the hub's `ms` otherwise. Lines that failed validation and `#` diagnostics are not
 * written. The file is created new: an existing file is never overwritten.
 */
export class Recorder {
  private fd: number | null;
  count = 0;

  constructor(readonly path: string, private readonly now: () => number = Date.now) {
    mkdirSync(dirname(path), { recursive: true });
    this.fd = openSync(path, 'wx'); // fails if the file exists
  }

  write(line: HubLine): void {
    if (this.fd === null) return;
    writeSync(this.fd, `${JSON.stringify({ ...line, rx: this.now() })}\n`);
    this.count++;
  }

  close(): void {
    if (this.fd === null) return;
    closeSync(this.fd);
    this.fd = null;
  }
}

/** Wraps a hub source so every accepted line is also recorded. Everything else passes through untouched. */
export class RecordingSource implements Source {
  readonly id: Source['id'];

  constructor(
    private readonly inner: Source,
    private readonly recorder: Recorder,
    private readonly log?: Logger,
  ) {
    this.id = inner.id;
  }

  start(listener: SourceListener): void | Promise<void> {
    return this.inner.start((event) => {
      if (event.kind === 'hub-line') {
        try {
          this.recorder.write(event.line);
        } catch (e) {
          this.log?.error(`record: write to ${this.recorder.path} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      listener(event);
    });
  }

  async stop(): Promise<void> {
    await this.inner.stop();
    this.recorder.close();
    this.log?.info(`record: ${this.recorder.count} lines written to ${this.recorder.path}`);
  }
}
