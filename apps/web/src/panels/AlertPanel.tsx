import { useState } from 'react';
import type { ActivityEvent } from '../home/activity';
import { ROOM_BY_ID } from '../home/layout';
import { LEVEL_WORD, REASON_TAG } from '../lib/alerts';
import { ago, clockTime } from '../lib/format';
import type { AlertView } from '../state/freshness';
import { useSocket } from '../state/hooks';
import { isCloudMode } from '../state/mode';
import { toClient, type AppState } from '../state/store';

const NO_DATA_TEXT: Record<'disconnected' | 'never' | 'stale', { title: string; body: string }> = {
  disconnected: {
    title: 'Alerts: not live',
    body: 'The screen is disconnected, so it cannot tell you about anything happening now.',
  },
  never: {
    title: 'Alerts: no data yet',
    body: 'The monitor has not sent any alert information. This does not mean everything is fine.',
  },
  stale: {
    title: 'Alerts: no recent data',
    body: 'Alert updates have stopped arriving. The last one may be out of date.',
  },
};

type FeedItem =
  | { key: string; at: number; type: 'alert'; level: 'normal' | 'warning' | 'emergency'; title: string; tag: string | null; body: string | null }
  | { key: string; at: number; type: 'activity'; ev: ActivityEvent };

function Icon({ item }: { item: FeedItem }) {
  if (item.type === 'alert') return <span className="feed__dot" data-level={item.level} aria-hidden="true" />;
  const ev = item.ev;
  const color = ev.room ? ROOM_BY_ID[ev.room].color : undefined;
  return (
    <span className="feed__icon" data-kind={ev.kind} style={color ? ({ '--c': color } as React.CSSProperties) : undefined} aria-hidden="true">
      {ev.kind === 'door' ? (
        <svg viewBox="0 0 24 24">
          <path d="M6 21V4.5a1 1 0 0 1 .8-1l9-1.5a1 1 0 0 1 1.2 1V21M4 21h16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : ev.kind === 'vitals' ? (
        <svg viewBox="0 0 24 24">
          <path d="M3 12h4l2-5 4 10 2-5h6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : ev.kind === 'away' ? (
        <svg viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeDasharray="3 3" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="5" fill="currentColor" />
        </svg>
      )}
    </span>
  );
}

export const STILL_PAUSED_TEXT = 'Still-too-long alerts are paused for the demo.';

/**
 * The laptop's demo switch (never on the family link): pause the still-too-long alert for booth demos
 * where someone sits still. It shows the server's state, not a local guess: the box flips when the
 * server's next alert says so, which on the laptop is at once.
 */
function StillAlertsSwitch({ paused }: { paused: boolean }) {
  const socket = useSocket();
  const [error, setError] = useState<string | null>(null);
  const toggle = (next: boolean) => {
    setError(socket.sendStillAlertsPaused(next) ? null : 'Not connected, so the switch was not sent.');
  };
  return (
    <>
      <label className="demo-switch">
        <input type="checkbox" checked={paused} onChange={(e) => toggle(e.currentTarget.checked)} />
        Pause still-too-long alerts (demo)
      </label>
      {error && (
        <p className="inline-error demo-switch__error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/**
 * Alerts and everything else that happened, in one feed (newest first), like a health app's
 * activity list. Alert entries come from the server's history; room moves, door crossings and
 * vitals starting come from this browser and are marked as such.
 */
export function AlertPanel({ view, state: s, now }: { view: AlertView; state: AppState; now: number }) {
  const last = s.alert?.msg ?? null;
  const stillPaused = last?.still_alerts_paused ?? false;

  const items: FeedItem[] = [
    ...(last?.history ?? []).map((h, i) => ({
      key: `a-${h.ts}-${i}`,
      at: toClient(h.ts, s.clockOffsetMs),
      type: 'alert' as const,
      level: h.level,
      title: h.level === 'normal' ? 'Back to normal' : LEVEL_WORD[h.level],
      tag: h.level !== 'normal' && h.reason ? REASON_TAG[h.reason] : null,
      body: h.level === 'normal' ? null : h.message,
    })),
    ...s.activity.events.map((ev, i) => ({ key: `e-${ev.at}-${i}`, at: ev.at, type: 'activity' as const, ev })),
  ].sort((a, b) => b.at - a.at);

  return (
    <>
      <header className="card__head">
        <h2 className="card__title" id="alert-title">
          Alerts &amp; activity
        </h2>
        <span className="card__note">Automatic · no button needed</span>
        {!isCloudMode() && <StillAlertsSwitch paused={stillPaused} />}
      </header>

      {stillPaused && (
        <p className="demo-paused" role="status">
          {STILL_PAUSED_TEXT}
        </p>
      )}

      {view.kind === 'no-data' ? (
        <div className="status status--nodata" role="status">
          <p className="status__title">{NO_DATA_TEXT[view.why].title}</p>
          <p className="status__body">{NO_DATA_TEXT[view.why].body}</p>
          {view.why !== 'never' && last && last.level !== 'normal' && (
            <p className="status__body">
              Last known: <strong>{LEVEL_WORD[last.level]}</strong>, “{last.message}”
            </p>
          )}
        </div>
      ) : view.received.msg.level === 'normal' ? (
        <div className="status status--normal">
          <span className="status__icon" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.8" />
              <path d="M8.2 12.3l2.6 2.6 5-5.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <div>
            <p className="status__title">Nothing needs attention right now</p>
            <p className="status__body">Warnings appear here by themselves and clear by themselves.</p>
          </div>
        </div>
      ) : (
        <div className="status" data-level={view.received.msg.level}>
          <p className="status__title">{LEVEL_WORD[view.received.msg.level]} in progress</p>
          <p className="status__body">Details are at the top of the screen. It clears by itself when the cause goes away.</p>
        </div>
      )}

      {items.length === 0 ? (
        <p className="empty feed__empty">Nothing has happened since this page opened.</p>
      ) : (
        <ol className="feed" aria-label="Alerts and activity, newest first">
          {items.slice(0, 40).map((item) => (
            <li key={item.key} className="feed__row" data-type={item.type} data-level={item.type === 'alert' ? item.level : undefined}>
              <Icon item={item} />
              <div className="feed__main">
                {item.type === 'alert' ? (
                  <>
                    <p className="feed__what">
                      <strong>{item.title}</strong>
                      {item.tag && <span className="feed__tag">{item.tag}</span>}
                    </p>
                    {item.body && <p className="feed__msg">{item.body}</p>}
                  </>
                ) : (
                  <p className="feed__what">{item.ev.text}</p>
                )}
              </div>
              <time className="feed__time" dateTime={new Date(item.at).toISOString()} title={ago(now - item.at)}>
                {clockTime(item.at, false)}
              </time>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
