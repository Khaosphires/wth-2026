import { Readable } from 'node:stream';
import { vi } from 'vitest';
import type { ServerMessage } from '@wth/contract';
import type { Config } from '../../src/config.js';
import { Recorder, RecordingSource } from '../../src/hub/recorder.js';
import { ReplaySource } from '../../src/hub/replay-source.js';
import { memoryLogger } from '../../src/log.js';
import { startServe, type RunningServe } from '../../src/serve.js';
import type { Source } from '../../src/source.js';

/** Server clock at the first replayed line. */
export const T0 = 1_764_000_000_000;

/** Fake only the timers and Date: file and socket I/O stay real. */
export function useSteppedClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(T0);
}

export interface ReplayRun {
  msgs: ServerMessage[];
  serve: RunningServe;
  log: ReturnType<typeof memoryLogger>;
}

/**
 * Replays `text` (a .jsonl recording) through the real serve path (ReplaySource -> HubBridge ->
 * TrackingStack / FallCheck / RuleAlertEngine -> WebSocket server) on the stepped clock, for
 * `runMs` of server time, then closes it (which saves the habits when `habitsPath` is set).
 */
export async function replayThroughServe(opts: {
  text: string;
  config: Config;
  runMs: number;
  habitsPath?: string | null;
  recordTo?: string;
}): Promise<ReplayRun> {
  const log = memoryLogger();
  const msgs: ServerMessage[] = [];
  let source: Source = new ReplaySource({
    input: () => Readable.from([opts.text]),
    hubOfflineAfterMs: opts.config.hubOfflineAfterMs,
    logger: log,
  });
  if (opts.recordTo) source = new RecordingSource(source, new Recorder(opts.recordTo), log);
  const serve = await startServe({
    config: opts.config,
    source,
    logger: log,
    habitsPath: opts.habitsPath ?? null,
    port: 0,
    onMessage: (m) => msgs.push(structuredClone(m)),
  });
  await vi.advanceTimersByTimeAsync(opts.runMs);
  await serve.close();
  return { msgs, serve, log };
}

export function ofType<K extends ServerMessage['type']>(msgs: readonly ServerMessage[], type: K): Extract<ServerMessage, { type: K }>[] {
  return msgs.filter((m): m is Extract<ServerMessage, { type: K }> => m.type === type);
}
