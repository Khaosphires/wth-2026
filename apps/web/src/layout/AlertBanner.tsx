import { LEVEL_WORD, REASON_TAG, countdownOf } from '../lib/alerts';
import { clockTime, countdown, duration } from '../lib/format';
import type { AlertView } from '../state/freshness';
import { toClient, type AppState } from '../state/store';

function LevelIcon({ level }: { level: 'warning' | 'emergency' }) {
  return level === 'emergency' ? (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 2.5 22 20.5H2z" fill="currentColor" />
      <path d="M12 9v5.5M12 17.3v.2" stroke="var(--bad)" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M12 7v6M12 16.5v.2" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The unmissable part. A warning is a wide amber band; an emergency takes over the top of the
 * screen. Both clear by themselves when the server says the cause has gone; nothing here is a
 * button.
 */
export function AlertBanner({ view, state: s, now }: { view: AlertView; state: AppState; now: number }) {
  if (view.kind !== 'live') return null;
  const a = view.received.msg;
  if (a.level === 'normal') return null;

  const level = a.level;
  const since = a.since_ts === null ? null : toClient(a.since_ts, s.clockOffsetMs);
  const cd = countdownOf(a, s.clockOffsetMs, now);
  const reason = a.reason ? REASON_TAG[a.reason] : null;

  return (
    <section className="alert-banner" data-level={level} aria-labelledby="alert-banner-title">
      <div className="alert-banner__icon">
        <LevelIcon level={level} />
      </div>
      <div className="alert-banner__body">
        <p className="alert-banner__kicker">
          <span id="alert-banner-title">{LEVEL_WORD[level]}</span>
          {reason && <span className="alert-banner__tag">{reason}</span>}
        </p>
        <p className="alert-banner__message">{a.message}</p>
        <p className="alert-banner__meta">
          {since !== null && (
            <>
              Started {clockTime(since)} · {duration(now - since)} ago
            </>
          )}
          {a.location && <> · marked on the floor plan</>}
        </p>
      </div>
      {cd && (
        <div className="countdown" role="timer" aria-label="Time until this becomes an emergency">
          <p className="countdown__label">{cd.due ? 'Becoming an emergency now' : 'Becomes an emergency in'}</p>
          <p className="countdown__value">{countdown(cd.remainingMs)}</p>
          <div className="countdown__bar" aria-hidden="true">
            <span style={{ transform: `scaleX(${cd.fraction})` }} />
          </div>
          <p className="countdown__hint">if nothing changes</p>
        </div>
      )}
    </section>
  );
}
