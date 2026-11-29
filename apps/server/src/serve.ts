import type { ServerMessage } from '@wth/contract';
import { RuleAlertEngine } from './alert/engine.js';
import type { Config } from './config.js';
import type { Logger } from './log.js';
import { startServer, type RunningServer } from './server.js';
import type { Source } from './source.js';
import { FallCheck } from './tracking/fall-check.js';
import { TrackingStack } from './tracking/stack.js';

export interface ServeOptions {
  config: Config;
  /** A hub source (serial or replay), possibly wrapped by a RecordingSource. */
  source: Source;
  logger: Logger;
  /** Default: the tracker package's shipped weights. */
  weightsPath?: string;
  /** null: in-memory habits, never saved. */
  habitsPath: string | null;
  seedHabits?: boolean;
  port?: number;
  host?: string;
  allowedOrigins?: string[];
  now?: () => number;
  onMessage?: (msg: ServerMessage) => void;
}

export interface RunningServe {
  server: RunningServer;
  stack: TrackingStack;
  /** Lines worth printing at startup (prediction layer, habits split, fall check). */
  banner: string[];
  /** Stop serving, then save the habits (atomic) and log what they were learned from. */
  close(): Promise<void>;
}

/**
 * serve mode, end to end: tracker + habits + fall check + alert engine behind the shared WebSocket
 * server (the same `startServer` the mock uses).
 */
export async function startServe(opts: ServeOptions): Promise<RunningServe> {
  const { config, logger: log } = opts;
  if (opts.source.id === 'mock') throw new Error('startServe needs a hub source, not the mock');
  const fallCheck = config.fallCheck.enabled
    ? new FallCheck({
        zones: config.zones,
        lidar_zero_offset_deg: config.tracker.lidar_zero_offset_deg,
        lidar_clockwise: config.tracker.lidar_clockwise,
        logger: log,
      })
    : undefined;
  const stack = new TrackingStack({
    config,
    logger: log,
    ...(opts.weightsPath ? { weightsPath: opts.weightsPath } : {}),
    habitsPath: opts.habitsPath,
    habitSource: opts.source.id === 'serial' ? 'live' : 'recorded',
    ...(opts.seedHabits ? { seedHabits: true } : {}),
    ...(fallCheck ? { fallCheck } : {}),
  });
  const alertEngine = new RuleAlertEngine({
    zones: config.zones,
    carryRadiusMm: config.alerts.stillCarryRadiusMm,
    personStaleMs: config.alerts.personStaleMs,
  });

  const banner = [
    stack.predictionLine,
    stack.habitSplitLine(),
    opts.habitsPath === null
      ? 'Habits: in memory only for this run (a replay never writes the habits file unless --habits <path> is given).'
      : stack.savesHabits
        ? `Habits: ${opts.habitsPath}, saved every ${config.habits.saveEveryS} s and on shutdown.`
        : `Habits: ${opts.habitsPath} could not be read; NOT saving this run.`,
    fallCheck
      ? 'Fall check: RUNNING (experimental; fallCheck.enabled = true).'
      : 'Fall check: OFF (fallCheck.enabled = false in config). No fall or possible_fall alert can be raised.',
  ];

  const server = await startServer({
    source: opts.source,
    config,
    logger: log,
    tracker: stack,
    alertEngine,
    unusualStay: stack.unusualStay,
    placeAt: stack.placeAt,
    ...(fallCheck ? { fallSignal: (nowMs: number) => fallCheck.signal(nowMs) } : {}),
    ...(opts.port !== undefined ? { port: opts.port } : {}),
    ...(opts.host ? { host: opts.host } : {}),
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.onMessage ? { onMessage: opts.onMessage } : {}),
  });

  const saveTimer = setInterval(() => {
    stack.saveHabits();
    log.info(stack.habitSplitLine());
    log.info(stack.takeLayerLine());
  }, config.habits.saveEveryS * 1000);

  let closed = false;
  return {
    server,
    stack,
    banner,
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(saveTimer);
      await server.close();
      stack.saveHabits();
      log.info(stack.habitSplitLine());
    },
  };
}
