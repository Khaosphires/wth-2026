import { learnedFrom, percent, usualStay } from '../lib/format';
import { isAt, placeLabels } from '../lib/places';
import { STALE_AFTER_MS, fresh } from '../state/freshness';
import type { AppState } from '../state/store';

/**
 * What the AI has learned about this one person. `learned_from` is always shown, so habits learned
 * from simulated days are never presented as if they were real.
 */
export function HabitsPanel({ state: s, now }: { state: AppState; now: number }) {
  const h = s.habits && s.conn.status === 'open' ? s.habits.msg : null;
  const personFresh = fresh(s.person, s, now, STALE_AFTER_MS.person);
  const p = personFresh && s.person!.msg.present ? s.person!.msg : null;

  return (
    <>
      <header className="card__head">
        <h2 className="card__title" id="habits-title">
          Habits <span className="ai-tag">AI</span>
        </h2>
      </header>

      {!h ? (
        <p className="empty">{s.conn.status === 'open' ? 'No habit data from the monitor yet.' : 'Not live.'}</p>
      ) : (
        <>
          <p className="learned-from" data-source={h.learned_from.source}>
            {learnedFrom(h.learned_from.source, h.learned_from.minutes)}
          </p>
          {h.status === 'learning' ? (
            <p className="empty">
              <span className="spinner" aria-hidden="true" /> Still learning this person's habits.
            </p>
          ) : h.places.length === 0 ? (
            <p className="empty">No usual places found yet.</p>
          ) : (
            <HabitList habits={h} px={p?.x_mm ?? null} py={p?.y_mm ?? null} />
          )}
        </>
      )}
    </>
  );
}

function HabitList({ habits: h, px, py }: { habits: NonNullable<AppState['habits']>['msg']; px: number | null; py: number | null }) {
  const labels = placeLabels(h.places);
  const next = h.likely_next ? h.places.find((pl) => pl.id === h.likely_next!.place_id) : undefined;
  const sorted = [...h.places].sort((a, b) => b.visits - a.visits);
  return (
    <>
      {next && h.likely_next && (
        <p className="likely-next">
          Usually goes to <strong>{labels.get(next.id)}</strong> next
          <span className="likely-next__p"> ({percent(h.likely_next.probability)} of the time)</span>
        </p>
      )}
      <ul className="places">
        {sorted.map((pl) => {
          const here = isAt(pl, px, py);
          return (
            <li key={pl.id} className="place" data-here={here} data-next={pl.id === next?.id}>
              <span className="place__name">
                {labels.get(pl.id)}
                {here && <span className="place__here">here now</span>}
              </span>
              <span className="place__detail">
                usually stays {usualStay(pl.usual_stay_s)} · seen {pl.visits} {pl.visits === 1 ? 'time' : 'times'}
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}
