import { duration } from '../lib/format';
import { isCloudMode } from '../state/mode';
import type { AppState } from '../state/store';

/** Says plainly when nothing on the screen is live, and that it is retrying by itself. */
export function ConnectionBanner({ state: s, now }: { state: AppState; now: number }) {
  const c = s.conn;
  if (c.status === 'open') return null;

  // Family link only: say why it is not live, instead of the laptop's "connecting / is the server running" copy.
  if (isCloudMode() && c.reason !== null) {
    const silent = c.reason === 'publisher_silent';
    return (
      <div className="conn-banner" role="alert" data-kind="lost">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path d="M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5-2.8M14 10.2A10 10 0 0 1 19 13M2 9.5a14 14 0 0 1 4.3-2.6M12 20h.01" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
        <div>
          <strong>{silent ? 'The monitor at home has stopped sending updates' : 'This link is not valid'}</strong>{' '}
          <span className="conn-banner__detail">
            {silent
              ? 'Readings and alerts below are not current. This page reconnects by itself.'
              : 'Ask for the family link again and open the full link.'}
          </span>
        </div>
      </div>
    );
  }

  if (!c.everOpen) {
    const tooLong = now - c.since > 4000 || c.attempts > 2;
    return (
      <div className="conn-banner" role="status" data-kind="first">
        <span className="spinner" aria-hidden="true" />
        <div>
          <strong>Connecting to the monitor…</strong>
          {tooLong && (
            <span className="conn-banner__detail">
              {' '}
              Still trying. Is the server running on this laptop? (<code>npm run mock</code> or <code>npm run serve</code>)
            </span>
          )}
        </div>
      </div>
    );
  }

  const retryIn = c.retryAt === null ? null : Math.max(0, c.retryAt - now);
  return (
    <div className="conn-banner" role="alert" data-kind="lost">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path d="M3 3l18 18M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5-2.8M14 10.2A10 10 0 0 1 19 13M2 9.5a14 14 0 0 1 4.3-2.6M12 20h.01" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
      <div>
        <strong>Disconnected from the monitor for {duration(now - c.since)}.</strong>{' '}
        <span className="conn-banner__detail">
          Nothing on this screen is live.{' '}
          {c.status === 'connecting' ? 'Reconnecting now…' : retryIn !== null ? `Trying again in ${Math.ceil(retryIn / 1000)} s.` : 'Trying again…'}
        </span>
      </div>
    </div>
  );
}
