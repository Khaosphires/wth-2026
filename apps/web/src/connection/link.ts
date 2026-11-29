/** What the app needs from its connection to the monitor, whether that is the laptop's WebSocket or the family link's poller. */
export interface LiveLink {
  start(): void;
  stop(): void;
  /** Ask the monitor to forget the room shape and map it again. Returns false when nothing was sent. */
  sendRelearn(): boolean;
  /** The laptop's demo switch: pause or resume the still-too-long alert. Returns false when nothing was sent. */
  sendStillAlertsPaused(paused: boolean): boolean;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Poll the page's own origin (family link) instead of opening the laptop's WebSocket? True when the
 * page is not served from this machine, or when the address has `cloud=1` (to test against a
 * fake endpoint from localhost).
 */
export function useCloudTransport(hostname: string, search: string): boolean {
  if (!LOCAL_HOSTS.has(hostname.toLowerCase())) return true;
  try {
    return new URLSearchParams(search).get('cloud') === '1';
  } catch {
    return false;
  }
}
