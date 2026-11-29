import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WS_PORT, type ServerMessage } from '@wth/contract';
import { CloudPublisher, DEFAULT_PUBLISH_INTERVAL_MS, MIN_PUBLISH_TOKEN_LENGTH, parsePublishUrl, PUBLISH_TOKEN_ENV } from './cloud/publisher.js';
import { isValidPublishToken, readPublishToken } from './cloud/token.js';
import { DEFAULT_CONFIG_PATH, loadConfig, mockConfig, resolveServerPath } from './config.js';
import { Recorder, RecordingSource } from './hub/recorder.js';
import { ReplaySource } from './hub/replay-source.js';
import { SerialSource } from './hub/serial-source.js';
import { createTcpSource, DEFAULT_TCP_PORT, parseTcpTarget } from './hub/tcp-source.js';
import { consoleLogger } from './log.js';
import { MockSource } from './mock/mock-source.js';
import { loopSeconds, SCENARIOS, type Scenario } from './mock/world.js';
import { startServe } from './serve.js';
import { startServer } from './server.js';
import type { Source } from './source.js';

/** Where `--publish` looks for PRESENSE_PUBLISH_TOKEN when it is not already in the environment. */
const REPO_ENV_LOCAL = fileURLToPath(new URL('../../../.env.local', import.meta.url));

const USAGE = `Usage:
  npm run mock  -- [--scenario demo|idle|offline|fall] [--speed N] [--ws-port 8787] [--host 127.0.0.1]
  npm run serve -- --port <serial path> [--baud 921600] [--record <new file.jsonl>] [--ws-port 8787]
  npm run serve -- --tcp <host[:port]> [--record <new file.jsonl>] [--ws-port 8787]   (the hub over Wi-Fi, port ${DEFAULT_TCP_PORT} by default)
  npm run serve -- --port <serial path> --record <new file.jsonl> --record-only     (or --tcp <host[:port]> in place of --port)
  npm run serve -- --replay <file.jsonl> [--replay-speed N] [--loop] [--ws-port 8787]

serve options: [--weights <weights.json>] [--habits <habits.json>] [--seed-habits]
  --publish <https://site base URL>   also send the latest messages to the public copy of the web app (at most every ${DEFAULT_PUBLISH_INTERVAL_MS} ms).
      The token is read from ${PUBLISH_TOKEN_ENV} (environment, or .env.local at the repo root; ${MIN_PUBLISH_TOKEN_LENGTH} to 512 characters). http:// only for 127.0.0.1 and localhost. Not with --record-only.
Common: [--config path] [--allow-origin http://host:port]... (browser origins besides localhost)
Note: in \`serve\`, --port is the SERIAL port; the WebSocket port is --ws-port. Use one input only: --port, --tcp or --replay.
--tcp takes a name or address, e.g. presense-hub.local or 192.168.1.50:${DEFAULT_TCP_PORT} (an IPv6 address needs brackets: [fe80::1]:${DEFAULT_TCP_PORT}).
`;

function fail(msg: string): never {
  process.stderr.write(`${msg}\n\n${USAGE}`);
  process.exit(2);
}

function num(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) fail(`--${name} must be a positive number, got "${value}"`);
  return n;
}

async function main(): Promise<void> {
  const { values, positionals } = (() => {
    try {
      return parseArgs({
        allowPositionals: true,
        options: {
          scenario: { type: 'string' },
          speed: { type: 'string' },
          port: { type: 'string' },
          tcp: { type: 'string' },
          baud: { type: 'string' },
          replay: { type: 'string' },
          'replay-speed': { type: 'string' },
          loop: { type: 'boolean' },
          'ws-port': { type: 'string' },
          host: { type: 'string' },
          config: { type: 'string' },
          'allow-origin': { type: 'string', multiple: true },
          record: { type: 'string' },
          'record-only': { type: 'boolean' },
          weights: { type: 'string' },
          habits: { type: 'string' },
          'seed-habits': { type: 'boolean' },
          publish: { type: 'string' },
          help: { type: 'boolean', short: 'h' },
        },
      });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  })();

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const mode = positionals[0];
  if (mode !== 'mock' && mode !== 'serve') fail(`first argument must be "mock" or "serve", got "${mode ?? ''}"`);

  if (values.publish !== undefined && mode === 'mock') fail('--publish is for serve only, not mock');
  if (values.publish !== undefined && values['record-only']) fail('--publish needs the server running; it cannot be used with --record-only');

  const config = loadConfig(values.config ?? DEFAULT_CONFIG_PATH);
  const wsPort = values['ws-port'] === undefined ? WS_PORT : Math.trunc(num('ws-port', values['ws-port'], WS_PORT));
  const host = values.host ?? '127.0.0.1';
  let source: Source;
  const banner: string[] = [];

  if (mode === 'mock') {
    const scenario = (values.scenario ?? 'demo') as Scenario;
    if (!SCENARIOS.includes(scenario)) fail(`--scenario must be one of ${SCENARIOS.join(', ')}, got "${scenario}"`);
    const speed = num('speed', values.speed, 1);
    const mcfg = mockConfig(config); // the mock's own T1/T2, so its script is unchanged
    source = new MockSource({ config: mcfg, scenario, speed, logger: consoleLogger });
    banner.push(`MOCK server, scenario "${scenario}", speed ${speed}x${scenario === 'demo' || scenario === 'fall' ? `, loop ${Math.round(loopSeconds(mcfg, scenario) / speed)} s` : ''}`);
    const server = await startServer({ source, config: mcfg, port: wsPort, host, allowedOrigins: values['allow-origin'] ?? [] });
    for (const line of banner) process.stdout.write(`${line}\n`);
    printSocket(host, server.port);
    onShutdown(() => server.close());
    return;
  }

  // ---- serve ----
  const inputs = [values.port !== undefined ? '--port' : null, values.tcp !== undefined ? '--tcp' : null, values.replay !== undefined ? '--replay' : null].filter(
    (x): x is string => x !== null,
  );
  if (inputs.length > 1) fail(`use only one of --port, --tcp or --replay, not ${inputs.join(' and ')} together`);
  if (values.tcp !== undefined && values.baud !== undefined) fail('--baud applies to --port (serial) only, not --tcp');
  if (values.replay !== undefined) {
    if (values.record !== undefined) fail('--record records a live hub; it cannot be used with --replay');
    source = new ReplaySource({
      file: values.replay,
      speed: num('replay-speed', values['replay-speed'], 1),
      loop: values.loop ?? false,
      hubOfflineAfterMs: config.hubOfflineAfterMs,
      logger: consoleLogger,
    });
    banner.push(`SERVE from replay file ${values.replay}`);
  } else if (values.port !== undefined) {
    source = new SerialSource({
      path: values.port,
      baudRate: Math.trunc(num('baud', values.baud, 921600)),
      hubOfflineAfterMs: config.hubOfflineAfterMs,
      logger: consoleLogger,
    });
    banner.push(`SERVE from serial port ${values.port}`);
  } else if (values.tcp !== undefined) {
    let target;
    try {
      target = parseTcpTarget(values.tcp);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    source = createTcpSource({ ...target, hubOfflineAfterMs: config.hubOfflineAfterMs, logger: consoleLogger });
    banner.push(`SERVE from the hub over TCP ${target.host}:${target.port}`);
  } else {
    return fail('serve needs --port <serial path>, --tcp <host[:port]> or --replay <file.jsonl>');
  }
  if (values['record-only'] && values.record === undefined) fail('--record-only needs --record <file.jsonl>');
  if (values.record !== undefined) {
    let recorder: Recorder;
    try {
      recorder = new Recorder(values.record);
    } catch (e) {
      return fail(`cannot create ${values.record}: ${e instanceof Error ? e.message : String(e)} (an existing recording is never overwritten)`);
    }
    source = new RecordingSource(source, recorder, consoleLogger);
    banner.push(`RECORDING every accepted hub line, with its arrival time, to ${values.record}`);
  }

  if (values['record-only']) {
    // a recording session: no WebSocket, no tracker; just the hub lines into the file
    let lines = 0;
    await source.start((e) => {
      if (e.kind === 'hub-line') lines++;
    });
    for (const line of banner) process.stdout.write(`${line}\n`);
    process.stdout.write('Record only: no WebSocket server. Ctrl+C to stop.\n');
    const counter = setInterval(() => consoleLogger.info(`record: ${lines} lines so far`), 5000);
    onShutdown(async () => {
      clearInterval(counter);
      await source.stop();
    });
    return;
  }

  let publisher: CloudPublisher | null = null;
  if (values.publish !== undefined) {
    let baseUrl: string;
    try {
      baseUrl = parsePublishUrl(values.publish).href;
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const token = readPublishToken(process.env, REPO_ENV_LOCAL); // only this one variable is read from .env.local; its text is never printed
    if (token === undefined || token === '') {
      fail(
        `--publish needs the publish token: set ${PUBLISH_TOKEN_ENV} in the environment or in ${REPO_ENV_LOCAL} (${existsSync(REPO_ENV_LOCAL) ? 'that file exists but' : 'that file does not exist, and'} the variable is not set)`,
      );
    }
    if (!isValidPublishToken(token)) {
      fail(`${PUBLISH_TOKEN_ENV} is not a valid publish token: it must be ${MIN_PUBLISH_TOKEN_LENGTH} to 512 characters, letters, digits and . _ ~ + / = - only (the value is not shown)`);
    }
    publisher = new CloudPublisher({ baseUrl, token, logger: consoleLogger });
    banner.push(`PUBLISHING live state to ${publisher.target} (at most every ${DEFAULT_PUBLISH_INTERVAL_MS} ms)`);
  }

  // Habits: serial uses the config path (load and save); a replay uses an in-memory model unless --habits is given.
  const habitsPath =
    values.habits !== undefined ? resolve(values.habits) : values.replay !== undefined ? null : resolveServerPath(config.habits.path);
  const cloud = publisher;
  cloud?.start();
  const serve = await startServe({
    config,
    source,
    logger: consoleLogger,
    ...(values.weights !== undefined ? { weightsPath: resolve(values.weights) } : {}),
    habitsPath,
    ...(values['seed-habits'] ? { seedHabits: true } : {}),
    port: wsPort,
    host,
    allowedOrigins: values['allow-origin'] ?? [],
    ...(cloud ? { onMessage: (m: ServerMessage) => cloud.offer(m) } : {}),
  });
  for (const line of [...banner, ...serve.banner]) process.stdout.write(`${line}\n`);
  printSocket(host, serve.server.port);
  onShutdown(async () => {
    try {
      await serve.close();
    } finally {
      await cloud?.stop();
    }
  });
}

function printSocket(host: string, port: number): void {
  process.stdout.write(`WebSocket: ws://${host === '0.0.0.0' || host === '::' ? 'localhost' : host}:${port}\n`);
  process.stdout.write('Ctrl+C to stop.\n');
}

/** SIGINT / SIGTERM: run `close` once (it saves the habits in serve mode), then exit. */
function onShutdown(close: () => Promise<void>): void {
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    close().then(
      () => process.exit(0),
      (e: unknown) => {
        process.stderr.write(`shutdown error: ${e instanceof Error ? e.message : String(e)}\n`);
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e: unknown) => {
  process.stderr.write(`fatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
