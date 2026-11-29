/**
 * Text from an unauthenticated peer (a TCP hub line, a WebSocket client) must not be able to write newlines or
 * terminal escape sequences into the operator's log, through the line itself or through a parser error that
 * quotes it.
 */
import { PassThrough } from 'node:stream';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { loadConfig, mockConfig } from '../src/config.js';
import { isValidPublishToken, readPublishToken } from '../src/cloud/token.js';
import { parsePublishUrl } from '../src/cloud/publisher.js';
import type { HubPort } from '../src/hub/serial-source.js';
import { createTcpSource } from '../src/hub/tcp-source.js';
import { memoryLogger, quoteForLog } from '../src/log.js';
import { MockSource } from '../src/mock/mock-source.js';
import { startServer } from '../src/server.js';

const ESC = String.fromCharCode(27);
const hasControl = (s: string): boolean => /[\x00-\x1f\x7f-\x9f]/.test(s) || s.includes(String.fromCharCode(0x2028)) || s.includes(String.fromCharCode(0x2029));

async function waitFor(cond: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('quoteForLog', () => {
  it('leaves no control character, cuts to the limit, and escapes DEL, C1 and the line separators', () => {
    const nasty = `a\nb\r${ESC}[2J\u009b31m\u007f\u2028\u2029${'z'.repeat(500)}`;
    const q = quoteForLog(nasty, 200);
    expect(hasControl(q)).toBe(false);
    expect(q.length).toBeLessThan(260);
    expect(q.startsWith('"a\\nb\\r\\u001b[2J')).toBe(true);
    expect(q).toContain('\\u009b');
    expect(q).toContain('...');
    expect(quoteForLog('short')).toBe('"short"');
  });

  it('escapes bidi and invisible format characters so none survives as a raw character', () => {
    const codes = [0x202e, 0x2066, 0x200b, 0xfeff, 0x061c, 0x200e, 0x200f, 0x202a, 0x2069];
    const nasty = `a${codes.map((c) => String.fromCharCode(c)).join('')}b`;
    const q = quoteForLog(nasty);
    for (const c of codes) {
      expect(q.includes(String.fromCharCode(c))).toBe(false);
      expect(q).toContain(`\\u${c.toString(16).padStart(4, '0')}`);
    }
    expect(q.startsWith('"a\\u202e')).toBe(true);
  });
});

describe('hub line rejected on a TCP stream', () => {
  it('logs a bad radar `occ` with its newline and ESC escaped, in a short line', async () => {
    const stream = new PassThrough();
    const log = memoryLogger();
    const source = createTcpSource({
      host: '127.0.0.1',
      port: 8788,
      hubOfflineAfterMs: 3000,
      logger: log,
      open: async () => stream as unknown as HubPort,
    });
    await source.start(() => {});
    try {
      // valid in every field except occ; the JSON escapes decode to a real newline and a real ESC inside the string
      const line =
        '{"t":"radar","ms":1000,"node":1,"occ":"x\\nFORGED\\u001b[2J' + 'y'.repeat(600) + '","heart":71.4,"breath":14.2,"dist_mm":820,"tx_mm":-40,"ty_mm":815,"targets":1,"frames":4410}\n';
      stream.write(line);
      await waitFor(() => log.lines.some((l) => l.startsWith('WARN')), 'a WARN line for the rejected line');
      const first = log.lines.find((l) => l.startsWith('WARN'))!;
      expect(first).toContain('rejected line #1');
      expect(first).not.toContain('\n');
      expect(first).not.toContain(ESC);
      expect(first.includes(String.fromCharCode(27))).toBe(false);
      expect(hasControl(first)).toBe(false);
      expect(first.length).toBeLessThan(400);
    } finally {
      await source.stop();
    }
  });
});

describe('client message rejected on the WebSocket', () => {
  it('logs the parser error escaped, with no newline or ESC', async () => {
    const config = mockConfig(loadConfig());
    const log = memoryLogger();
    const server = await startServer({ source: new MockSource({ config, autoTick: false, logger: log }), config, port: 0, logger: log });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    try {
      await new Promise<void>((res, rej) => (ws.on('open', () => res()), ws.on('error', rej)));
      ws.send(JSON.stringify({ type: `relearn\nFORGED${ESC}[2J` }));
      ws.send(JSON.stringify({ type: 'relearn', extra: `\nFORGED${ESC}[2J` }));
      await waitFor(() => log.lines.some((l) => l.includes('ignored invalid client message')), 'the client-message warning');
      for (const l of log.lines.filter((x) => x.includes('ignored invalid client message'))) {
        expect(hasControl(l)).toBe(false);
        expect(l.length).toBeLessThan(400);
      }
    } finally {
      ws.close();
      await server.close();
    }
  });
});

describe('the publish token from .env.local', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wth-env-'));
  const good = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
  const file = (text: string): string => {
    const p = join(dir, `env-${Math.random().toString(36).slice(2)}`);
    writeFileSync(p, text);
    return p;
  };

  it('reads only PRESENSE_PUBLISH_TOKEN and never puts anything into the process environment', () => {
    const env: NodeJS.ProcessEnv = {};
    const before = JSON.stringify(process.env);
    const p = file(`OTHER_SECRET=hunter2-hunter2-hunter2-hunter2\nPRESENSE_PUBLISH_TOKEN=${good}\nNODE_OPTIONS=--inspect\n`);
    expect(readPublishToken(env, p)).toBe(good);
    expect(env).toEqual({});
    expect(JSON.stringify(process.env)).toBe(before);
    expect(process.env.OTHER_SECRET).toBeUndefined();
  });

  it('a value already in the environment wins over the file', () => {
    const p = file(`PRESENSE_PUBLISH_TOKEN=${good}\n`);
    expect(readPublishToken({ PRESENSE_PUBLISH_TOKEN: 'from-the-environment' }, p)).toBe('from-the-environment');
  });

  it('is undefined when the file is missing, or does not hold the variable', () => {
    expect(readPublishToken({}, join(dir, 'does-not-exist'))).toBeUndefined();
    expect(readPublishToken({}, file('OTHER=1\n'))).toBeUndefined();
  });

  it('accepts 32 to 512 characters of A-Z a-z 0-9 . _ ~ + / = - and nothing else', () => {
    expect(isValidPublishToken(good)).toBe(true);
    expect(isValidPublishToken('a.b_c~d+e/f=g-'.padEnd(32, 'x'))).toBe(true);
    expect(isValidPublishToken('x'.repeat(512))).toBe(true);
    expect(isValidPublishToken('x'.repeat(31))).toBe(false);
    expect(isValidPublishToken('x'.repeat(513))).toBe(false);
    expect(isValidPublishToken(`${good}\n`)).toBe(false);
    expect(isValidPublishToken(`${good} extra`)).toBe(false);
    expect(isValidPublishToken(`${good}\u0001`)).toBe(false);
    expect(isValidPublishToken(`${good}"`)).toBe(false);
    expect(isValidPublishToken('')).toBe(false);
  });
});

describe('parsePublishUrl error text', () => {
  it('never echoes a bad --publish argument (a token pasted there by mistake), only its length', () => {
    const arg = 'tok_Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8L9z0';
    let msg = '';
    try {
      parsePublishUrl(arg);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('base URL');
    expect(msg).toContain('https://example.vercel.app');
    expect(msg).toContain(`${arg.length} characters`);
    expect(msg).not.toContain(arg);
    expect(msg).not.toContain(arg.slice(0, 8));
    expect(hasControl(msg)).toBe(false);
  });
});
