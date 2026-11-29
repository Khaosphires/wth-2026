import { visitsTo } from '../home/activity';
import { ROOM_BY_ID } from '../home/layout';
import { ago, clockTime, duration } from '../lib/format';
import { STALE_AFTER_MS, fresh } from '../state/freshness';
import type { AppState } from '../state/store';

/**
 * Toilet visits: how many, the longest, and the last. Caretakers watch this (long or frequent
 * toilet stays can mean a fall or an infection). It shows counts and times only; it never judges
 * them. Counted in this browser since the page opened.
 */
export function ToiletCard({ state: s, now }: { state: AppState; now: number }) {
  const live = fresh(s.person, s, now, STALE_AFTER_MS.person);
  const openEnd = live ? now : (s.person?.at ?? now);
  const v = visitsTo(s.activity.segments, 'toilet', openEnd, live);
  const room = ROOM_BY_ID.toilet;
  const since = s.activity.since;

  return (
    <>
      <header className="card__head">
        <h2 className="card__title" id="toilet-title">
          <span className="room-dot" style={{ background: room.color }} aria-hidden="true" />
          Toilet visits
        </h2>
        {since && <span className="card__note">since {clockTime(since, false)}</span>}
      </header>
      {since === null ? (
        <p className="empty">{s.conn.status === 'open' ? 'Waiting for position data.' : 'Not live.'}</p>
      ) : (
        <>
          <div className="stats">
            <div className="stat">
              <p className="stat__value">{v.count}</p>
              <p className="stat__label">{v.count === 1 ? 'visit' : 'visits'}</p>
            </div>
            <div className="stat">
              <p className="stat__value">{v.count ? duration(v.longestMs) : '–'}</p>
              <p className="stat__label">longest</p>
            </div>
            <div className="stat">
              <p className="stat__value">{v.lastAt ? clockTime(v.lastAt, false) : '–'}</p>
              <p className="stat__label">{v.lastAt ? `last · ${ago(now - v.lastAt)}` : 'last visit'}</p>
            </div>
          </div>
          {v.currentMs !== null && (
            <p className="stat__now">
              <span className="live-dot" aria-hidden="true" /> In the toilet now · {duration(v.currentMs)}
            </p>
          )}
        </>
      )}
    </>
  );
}
