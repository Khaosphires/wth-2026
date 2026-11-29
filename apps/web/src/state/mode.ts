/**
 * Which way the page gets its data, set once at startup (src/main.tsx) before anything renders.
 * Local: a WebSocket on the laptop. Cloud: polling the family link's own HTTPS endpoint, which
 * adds about a second of delay and jitter, so the freshness windows are doubled.
 */
export const CLOUD_FRESHNESS_SCALE = 2;

let cloud = false;

export function setCloudMode(on: boolean): void {
  cloud = on;
}

export function isCloudMode(): boolean {
  return cloud;
}

/** Multiplier for every freshness window: 1 on the laptop, 2 on the family link. */
export function freshnessScale(): number {
  return cloud ? CLOUD_FRESHNESS_SCALE : 1;
}
