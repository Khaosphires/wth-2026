import { connect, isIPv6, type Socket } from 'node:net';
import { SerialSource, type HubPort, type OpenPort } from './serial-source.js';
import type { HubSourceOptions } from './hub-source.js';

/** The port the hub listens on for the laptop (firmware `hub-s3`). */
export const DEFAULT_TCP_PORT = 8788;
/** Give up on a connection attempt after this long (name lookup included). */
export const TCP_CONNECT_TIMEOUT_MS = 3000;
/**
 * A connection that delivers no bytes for this long is destroyed, so the retry path reopens it. A Wi-Fi
 * link can go half-open (the hub is gone but no FIN or RST ever reaches us) and would otherwise hang forever.
 * The hub prints several lines a second, so 5 s of silence is not a quiet hub.
 */
export const TCP_IDLE_TIMEOUT_MS = 5000;
/** Wait before reconnecting after a failed or lost connection (serial keeps its own 2000 ms). */
export const TCP_RETRY_MS = 1000;
const KEEPALIVE_INITIAL_DELAY_MS = 1000;

export interface TcpTarget {
  host: string;
  port: number;
}

/**
 * Reads a `--tcp` value: `host`, `host:port`, or `[ipv6]:port`. The host may be an mDNS name such as
 * `presense-hub.local` (Node asks the OS to resolve it). Throws an Error with a plain message.
 */
export function parseTcpTarget(value: string): TcpTarget {
  const v = value.trim();
  if (v === '') throw new Error('--tcp needs a host, for example --tcp presense-hub.local or --tcp 192.168.1.50:8788');
  let host: string;
  let portText: string | undefined;
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    if (end < 0) throw new Error(`--tcp "${value}": missing "]" after the IPv6 address`);
    host = v.slice(1, end);
    const rest = v.slice(end + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) throw new Error(`--tcp "${value}": expected ":port" after "]"`);
      portText = rest.slice(1);
    }
  } else {
    const colons = v.split(':').length - 1;
    if (colons > 1) throw new Error(`--tcp "${value}": an IPv6 address needs brackets, for example [fe80::1]:8788`);
    const i = v.indexOf(':');
    host = i < 0 ? v : v.slice(0, i);
    portText = i < 0 ? undefined : v.slice(i + 1);
  }
  if (host === '' || /[\s/]/.test(host)) throw new Error(`--tcp "${value}": the host is empty or has a space or "/" in it`);
  let port = DEFAULT_TCP_PORT;
  if (portText !== undefined) {
    if (!/^\d+$/.test(portText)) throw new Error(`--tcp "${value}": the port must be a whole number from 1 to 65535`);
    port = Number(portText);
    if (port < 1 || port > 65535) throw new Error(`--tcp "${value}": the port must be from 1 to 65535, got ${port}`);
  }
  return { host, port };
}

export interface OpenTcpOptions {
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
}

/**
 * Connects and resolves with the live socket as a byte stream. Rejects on a connect error or when
 * the connect takes longer than `connectTimeoutMs`. Once connected, `idleTimeoutMs` without a byte
 * destroys the socket with an error (SerialSource sees it as a lost port and reconnects).
 */
export function openTcp(host: string, port: number, opts: OpenTcpOptions = {}): Promise<HubPort & Socket> {
  const connectTimeoutMs = opts.connectTimeoutMs ?? TCP_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? TCP_IDLE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    // IPv4 lookup unless the host is an IPv6 address. The hub is IPv4 only, and on macOS a lookup of
    // `presense-hub.local` for both families waits about 5 s for an IPv6 answer that never comes
    // (5010 ms against 9 ms in a measurement), which is longer than the connect timeout.
    const socket = connect({ host, port, family: isIPv6(host) ? 6 : 4 });
    const failConnect = (e: Error): void => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on('error', () => {}); // a late error on a socket we gave up on must not be unhandled
      socket.destroy();
      reject(e);
    };
    const timer = setTimeout(() => failConnect(new Error(`connect timed out after ${connectTimeoutMs} ms`)), connectTimeoutMs);
    socket.once('error', failConnect);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeListener('error', failConnect);
      socket.on('error', () => {}); // SerialSource attaches its own handler; this only covers the gap
      socket.setNoDelay(true);
      socket.setKeepAlive(true, KEEPALIVE_INITIAL_DELAY_MS);
      socket.setTimeout(idleTimeoutMs);
      socket.on('timeout', () => socket.destroy(new Error(`no data for ${idleTimeoutMs} ms`)));
      resolve(socket);
    });
  });
}

export interface TcpSourceOptions extends HubSourceOptions {
  host: string;
  port: number;
  /** Default {@link TCP_RETRY_MS}. */
  retryMs?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Replace the real connection (tests). */
  open?: OpenPort;
}

/**
 * The hub's own stream (the same newline-delimited JSON it prints on USB) over TCP. This is a
 * SerialSource with a socket opener, so the line splitting, validation, watchdog and reconnect
 * behaviour are the serial ones. Its source id stays `serial`: `health.source` allows nothing else
 * for a live hub, and habits stay labelled `live`.
 */
export function createTcpSource(opts: TcpSourceOptions): SerialSource {
  const { host, port, connectTimeoutMs, idleTimeoutMs } = opts;
  const target = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  return new SerialSource({
    path: target,
    transport: 'tcp',
    hubOfflineAfterMs: opts.hubOfflineAfterMs,
    ...(opts.logger ? { logger: opts.logger } : {}),
    retryMs: opts.retryMs ?? TCP_RETRY_MS,
    open:
      opts.open ??
      (() =>
        openTcp(host, port, {
          ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
          ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
        })),
  });
}
