import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudPoller } from '../src/connection/cloud';
import type { LiveLink } from '../src/connection/link';
import { parseMessage } from '../src/connection/messages';
import { LiveSocket } from '../src/connection/socket';
import { AlertPanel, STILL_PAUSED_TEXT } from '../src/panels/AlertPanel';
import { alertView } from '../src/state/freshness';
import { LiveContext } from '../src/state/hooks';
import { setCloudMode } from '../src/state/mode';
import { Store } from '../src/state/store';

const T0 = 1_764_340_000_000;
const SWITCH_LABEL = 'Pause still-too-long alerts (demo)';

const alert = (over: Record<string, unknown> = {}) => ({
  type: 'alert', ts: T0, level: 'normal', reason: null, message: 'No alert.', location: null, since_ts: null, escalates_at_ts: null, history: [], ...over,
});

const fakeLink = (): LiveLink & { sent: boolean[] } => {
  const sent: boolean[] = [];
  return { sent, start: () => {}, stop: () => {}, sendRelearn: () => false, sendStillAlertsPaused: (p) => (sent.push(p), true) };
};

/** Render the Alerts card the way App does, after the store received `raw` (validated, so defaults apply). */
function renderPanel(raw: unknown): string {
  const store = new Store(T0);
  store.setConnection('open', T0);
  const parsed = parseMessage(raw);
  if (!parsed.ok) throw new Error(parsed.reason);
  store.apply(parsed.message, T0);
  const state = store.getState();
  return renderToStaticMarkup(
    createElement(LiveContext.Provider, { value: { store, socket: fakeLink() } }, createElement(AlertPanel, { view: alertView(state, T0), state, now: T0 })),
  );
}

afterEach(() => setCloudMode(false));

describe('the still-too-long demo switch in the Alerts card', () => {
  it('laptop page: a labelled checkbox, unchecked when the server says not paused (field absent from an older server)', () => {
    setCloudMode(false);
    const html = renderPanel(alert());
    expect(html).toContain(SWITCH_LABEL);
    expect(html).toMatch(/<label class="demo-switch"><input type="checkbox"\/>/);
    expect(html).not.toContain(STILL_PAUSED_TEXT);
  });

  it('laptop page: checked and the plain line shown when the server says paused', () => {
    setCloudMode(false);
    const html = renderPanel(alert({ still_alerts_paused: true }));
    expect(html).toMatch(/<input type="checkbox" checked=""\/>/);
    expect(html).toContain(STILL_PAUSED_TEXT);
  });

  it('family link: no switch, but the paused line still shows', () => {
    setCloudMode(true);
    const paused = renderPanel(alert({ still_alerts_paused: true }));
    expect(paused).not.toContain(SWITCH_LABEL);
    expect(paused).not.toContain('type="checkbox"');
    expect(paused).toContain(STILL_PAUSED_TEXT);
    expect(renderPanel(alert())).not.toContain(STILL_PAUSED_TEXT);
  });
});

describe('sendStillAlertsPaused', () => {
  it('LiveSocket sends {"type":"set_still_alerts","paused":…} on an open socket, and returns false when closed', () => {
    const sock = new LiveSocket(new Store(T0), 'ws://test.invalid');
    const send = vi.fn();
    const inner = sock as unknown as { ws: { readyState: number; send: (s: string) => void } | null };
    expect(sock.sendStillAlertsPaused(true)).toBe(false);
    inner.ws = { readyState: WebSocket.OPEN, send };
    expect(sock.sendStillAlertsPaused(true)).toBe(true);
    expect(sock.sendStillAlertsPaused(false)).toBe(true);
    expect(send.mock.calls.map((c) => JSON.parse(c[0] as string))).toEqual([
      { type: 'set_still_alerts', paused: true },
      { type: 'set_still_alerts', paused: false },
    ]);
    inner.ws = { readyState: WebSocket.CLOSED, send };
    expect(sock.sendStillAlertsPaused(true)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('CloudPoller sends nothing and returns false', () => {
    const poller = new CloudPoller(new Store(T0), 'key', { fetchFn: vi.fn() });
    expect(poller.sendStillAlertsPaused(true)).toBe(false);
  });
});
