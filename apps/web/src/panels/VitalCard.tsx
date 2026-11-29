import { NO_READING, metres } from '../lib/format';
import type { VitalsView } from '../lib/vitals';
import { VITALS_HISTORY_MS, type AppState } from '../state/store';
import { TrendChart, type TrendPoint } from './TrendChart';

type Kind = 'breath' | 'heart';

const META: Record<Kind, { title: string; unit: string; unitLong: string; color: string; minSpan: number; sane: [number, number] }> = {
  breath: { title: 'Breathing rate', unit: '/min', unitLong: 'breaths per minute', color: 'var(--breath)', minSpan: 8, sane: [3, 60] },
  heart: { title: 'Heart rate', unit: 'bpm', unitLong: 'beats per minute', color: 'var(--heart)', minSpan: 16, sane: [25, 220] },
};

function BreathIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 4v7M12 11c-1.5 2.5-4.2 3-6 2.2C4.2 12.5 3.5 9 5 6.8M12 11c1.5 2.5 4.2 3 6 2.2 1.8-.7 2.5-4.2 1-6.4M7 16.5c1.2 2.2 3 3.5 5 3.5s3.8-1.3 5-3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function HeartIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 20.3s-7.8-4.6-7.8-10.4A4.4 4.4 0 0 1 12 7.2a4.4 4.4 0 0 1 7.8 2.7c0 5.8-7.8 10.4-7.8 10.4z" fill="currentColor" />
    </svg>
  );
}

/**
 * One vital sign, health-app style: icon and name, a big live number, a small indicator that moves
 * at the measured rate, a two-minute trend and its range. With no reading the number is replaced by
 * "No reading" and a plain reason; a 0 is never shown for a missing value.
 */
export function VitalCard({ kind, view, state: s, now }: { kind: Kind; view: VitalsView; state: AppState; now: number }) {
  const m = META[kind];
  const value = kind === 'heart' ? view.heart : view.breath;
  const live = value !== null;

  const points: TrendPoint[] = s.vitalsHistory.map((h) => ({ at: h.at, value: kind === 'heart' ? h.heart : h.breath }));
  const recent = points.filter((p) => p.value !== null && now - p.at <= VITALS_HISTORY_MS).map((p) => p.value!);
  const lo = recent.length ? Math.round(Math.min(...recent)) : null;
  const hi = recent.length ? Math.round(Math.max(...recent)) : null;

  // The indicator animates once per breath or beat, only for a plausible live rate.
  const rate = live && value >= m.sane[0] && value <= m.sane[1] ? value : null;
  const period = rate ? `${(60 / rate).toFixed(2)}s` : undefined;

  const dist = metres(view.distanceMm);

  return (
    <article className="vital" data-kind={kind} data-live={live} aria-labelledby={`vital-${kind}-title`}>
      <header className="vital__head">
        <span className="vital__icon">{kind === 'heart' ? <HeartIcon /> : <BreathIcon />}</span>
        <h2 className="vital__title" id={`vital-${kind}-title`}>
          {m.title}
        </h2>
        <span className="vital__badge" data-state={view.state}>
          {view.state === 'live' && <span className="live-dot" aria-hidden="true" />}
          {view.badge}
        </span>
      </header>

      <div className="vital__now">
        <div className="vital__pulse" aria-hidden="true" data-on={period !== undefined} style={{ '--period': period } as React.CSSProperties}>
          {kind === 'heart' ? (
            <span className="vital__beat">
              <HeartIcon />
            </span>
          ) : (
            <span className="vital__orb" />
          )}
        </div>
        {live ? (
          <p className="vital__value" aria-label={`${Math.round(value)} ${m.unitLong}`}>
            {Math.round(value)}
            <span className="vital__unit">{m.unit}</span>
          </p>
        ) : (
          <p className="vital__none">{NO_READING}</p>
        )}
      </div>

      <p className="vital__meta">
        {live ? (
          <>
            Updated {view.frameAgeMs !== null && view.frameAgeMs >= 1000 ? `${(view.frameAgeMs / 1000).toFixed(1)} s ago` : 'just now'}
            {dist && <> · {dist} from the radar</>}
          </>
        ) : (
          view.explain
        )}
      </p>

      <TrendChart points={points} now={now} windowMs={VITALS_HISTORY_MS} color={m.color} unit={m.unit === '/min' ? 'breaths/min' : 'bpm'} minSpan={m.minSpan} label={m.title} />

      <p className="vital__range">
        {lo !== null && hi !== null ? (
          <>
            2-min range <strong>{lo === hi ? lo : `${lo}–${hi}`}</strong> {m.unit === '/min' ? 'breaths/min' : 'bpm'}
          </>
        ) : (
          'No readings in the last 2 minutes'
        )}
      </p>
    </article>
  );
}
