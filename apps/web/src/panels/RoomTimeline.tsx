import { useState } from 'react';
import { ROOMS, ROOM_BY_ID } from '../home/layout';
import type { Place, Segment } from '../home/activity';
import { clockTime, duration } from '../lib/format';
import { STALE_AFTER_MS, fresh } from '../state/freshness';
import type { AppState } from '../state/store';

const MAX_WINDOW_MS = 60 * 60_000;
const MIN_WINDOW_MS = 5 * 60_000;
/** A segment narrower than this share of the band gets no text label (the tooltip and legend still name it). */
const LABEL_MIN_FRACTION = 0.07;

function placeName(p: Place): string {
  return p === 'away' ? 'Not seen' : ROOM_BY_ID[p].name;
}

/**
 * Which room the person was in over the last hour, as one band (like a sleep-stage or activity
 * timeline in a health app). Gaps where there was no position data stay empty. Every segment wide
 * enough carries its room name, and a legend names every colour, so rooms are never told by colour
 * alone. Built in the browser since this page opened, and it says so.
 */
export function RoomTimeline({ state: s, now }: { state: AppState; now: number }) {
  const [hover, setHover] = useState<{ seg: Segment; end: number } | null>(null);
  const a = s.activity;
  const live = fresh(s.person, s, now, STALE_AFTER_MS.person);
  const openEnd = live ? now : (s.person?.at ?? now);
  // Fit the band to how long we have been tracking: at least 5 minutes, at most an hour.
  const windowMs = Math.min(MAX_WINDOW_MS, Math.max(MIN_WINDOW_MS, a.since === null ? MIN_WINDOW_MS : now - a.since + 30_000));
  const start = now - windowMs;

  const shown = a.segments
    .map((seg) => ({ seg, from: Math.max(seg.from, start), to: seg.to ?? openEnd }))
    .filter((x) => x.to > start && x.to > x.from);

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => start + f * windowMs);

  return (
    <>
      <header className="card__head">
        <h2 className="card__title" id="timeline-title">
          Where they've been
        </h2>
        <span className="card__note">
          {a.since ? `Last ${windowMs >= MAX_WINDOW_MS ? 'hour' : duration(Math.round(windowMs / 60_000) * 60_000)} · tracked in this browser since ${clockTime(a.since, false)}` : 'Last hour'}
        </span>
      </header>

      <div className="timeline" role="img" aria-label={summary(shown.map((x) => ({ place: x.seg.place, ms: x.to - x.from })))}>
        <div className="timeline__band">
          {shown.length === 0 && <p className="timeline__empty">No position data in the last hour yet.</p>}
          {shown.map((x, i) => {
            const left = ((x.from - start) / windowMs) * 100;
            const w = ((x.to - x.from) / windowMs) * 100;
            const room = x.seg.place === 'away' ? null : ROOM_BY_ID[x.seg.place];
            return (
              <span
                key={`${x.seg.from}-${i}`}
                className="timeline__seg"
                data-place={x.seg.place}
                style={{ left: `${left}%`, width: `${w}%`, background: room ? room.color : undefined }}
                onPointerEnter={() => setHover({ seg: x.seg, end: x.to })}
                onPointerLeave={() => setHover(null)}
              >
                {w / 100 >= LABEL_MIN_FRACTION && <span className="timeline__label">{placeName(x.seg.place)}</span>}
              </span>
            );
          })}
          {hover && (
            <span className="timeline__tip" role="status">
              <strong>{placeName(hover.seg.place)}</strong> {clockTime(hover.seg.from, false)}–{hover.seg.to === null ? 'now' : clockTime(hover.end, false)} · {duration(hover.end - hover.seg.from)}
            </span>
          )}
        </div>
        <div className="timeline__ticks" aria-hidden="true">
          {ticks.map((t, i) => (
            <span key={t} style={{ left: `${i * 25}%` }}>
              {i === 4 ? 'now' : clockTime(t, false)}
            </span>
          ))}
        </div>
      </div>

      <ul className="timeline__legend" aria-label="Rooms">
        {ROOMS.map((r) => (
          <li key={r.id}>
            <span className="swatch" style={{ background: r.color }} aria-hidden="true" />
            {r.name}
          </li>
        ))}
        <li>
          <span className="swatch swatch--away" aria-hidden="true" />
          Not seen
        </li>
        <li>
          <span className="swatch swatch--gap" aria-hidden="true" />
          No data
        </li>
      </ul>
    </>
  );
}

function summary(parts: { place: Place; ms: number }[]): string {
  if (parts.length === 0) return 'Where they have been: no position data in the last hour.';
  const totals = new Map<Place, number>();
  for (const p of parts) totals.set(p.place, (totals.get(p.place) ?? 0) + p.ms);
  const words = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([p, ms]) => `${placeName(p)} ${duration(ms)}`);
  return `Where they have been in the last hour: ${words.join(', ')}.`;
}
