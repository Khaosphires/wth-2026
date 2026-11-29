import { ROOM_BY_ID, roomAt, type RoomId } from '../home/layout';
import { duration, usualStay } from '../lib/format';
import { isAt, placeLabels } from '../lib/places';
import type { VitalsView } from '../lib/vitals';
import { STALE_AFTER_MS, fresh, sensors, type AlertView } from '../state/freshness';
import type { AppState } from '../state/store';

type Tone = 'good' | 'calm' | 'warn' | 'bad' | 'off';

interface Summary {
  tone: Tone;
  title: string;
  detail: string;
  room: RoomId | null;
  /** ms in the current room, or null. */
  inRoomMs: number | null;
  /** ms since they last moved, 0 while moving, or null when unknown. */
  stillMs: number | null;
  ai: string | null;
}

const roomWords = (id: RoomId) => (id === 'living' ? 'living room' : ROOM_BY_ID[id].name.toLowerCase());

/**
 * The first thing a caretaker reads: one plain sentence about the person, in the style of a health
 * app's summary. Built only from what the monitor sent; with no data it says so.
 */
function summarise(s: AppState, now: number, view: AlertView, vit: VitalsView): Summary {
  const sens = sensors(s, now);
  const level = view.kind === 'live' ? view.received.msg.level : null;
  const none = { room: null, inRoomMs: null, stillMs: null, ai: null };

  if (s.conn.status !== 'open') return { ...none, tone: 'off', title: 'Not live', detail: 'This screen has lost its connection to the monitor. It is reconnecting by itself.' };

  const lidarDown = sens.lidar === 'offline' || sens.hub === 'offline';
  const personFresh = fresh(s.person, s, now, STALE_AFTER_MS.person);
  const p = personFresh && !lidarDown ? s.person!.msg : null;

  const habits = s.habits?.msg ?? null;
  const places = habits && habits.status === 'ready' ? habits.places : [];
  const labels = placeLabels(places);
  const nextPlace = habits?.likely_next ? places.find((pl) => pl.id === habits.likely_next!.place_id) : undefined;
  const nextRoom = nextPlace ? roomAt(nextPlace.x_mm, nextPlace.y_mm) : null;
  const ai = nextPlace ? `Usually goes to ${nextPlace.name ? `the ${nextPlace.name.toLowerCase()}` : labels.get(nextPlace.id)}${nextRoom ? ` in the ${roomWords(nextRoom)}` : ''} next` : null;

  const room = p && p.present && p.x_mm !== null && p.y_mm !== null ? roomAt(p.x_mm, p.y_mm) : null;
  const segs = s.activity.segments;
  const open = segs.length ? segs[segs.length - 1]! : null;
  const inRoomMs = room && open && open.to === null && open.place === room ? now - open.from : null;
  const stillMs = p && p.present && p.still_s !== null ? p.still_s * 1000 : null;
  const facts = { room, inRoomMs, stillMs, ai };

  if (level === 'emergency') return { ...facts, ai: null, tone: 'bad', title: 'Needs attention now', detail: view.kind === 'live' ? view.received.msg.message : '' };
  if (level === 'warning') return { ...facts, tone: 'warn', title: 'Keep an eye on them', detail: view.kind === 'live' ? view.received.msg.message : '' };

  if (lidarDown || !p) {
    if (vit.state === 'live') return { ...none, tone: 'good', title: 'Someone is at the device', detail: 'Breathing and heart rate are coming in. Position is not available right now.' };
    return {
      ...none,
      tone: 'off',
      title: lidarDown ? 'Cannot see the home' : 'Position not available',
      detail: lidarDown ? 'The LiDAR is offline, so where the person is is unknown.' : 'The monitor is not sending where the person is.',
    };
  }

  if (!p.present) return { ...none, tone: 'calm', title: 'Not seen in the home', detail: 'The LiDAR sees nobody in the mapped rooms right now.' };

  const zones = s.room?.msg.zones ?? [];
  const zone = p.zone ? zones.find((z) => z.id === p.zone) : undefined;
  const place = places.find((pl) => isAt(pl, p.x_mm, p.y_mm));
  const still = p.still_s !== null && p.still_s >= 3;
  const moving = !still && p.speed_mms !== null && p.speed_mms > 80;
  const where = room ? `the ${roomWords(room)}` : 'the home';

  let title: string;
  if (zone?.kind === 'rest' && still) title = `Resting in ${where}`;
  else if (moving) title = `Moving in ${where}`;
  else if (still) title = `Staying still in ${where}`;
  else title = `In ${where}`;

  const parts: string[] = [];
  if (place && still) parts.push(`Usually stays ${usualStay(place.usual_stay_s)} at this spot`);
  if (vit.state === 'live' && vit.breath !== null) parts.push(`breathing ${Math.round(vit.breath)}/min`);
  const detail = parts.length ? parts.join(' · ') : 'Seen by the LiDAR just now.';
  return { ...facts, tone: 'good', title, detail: detail.charAt(0).toUpperCase() + detail.slice(1) };
}

function Avatar({ tone }: { tone: Tone }) {
  return (
    <span className="status-card__avatar" data-tone={tone} aria-hidden="true">
      <svg viewBox="0 0 24 24">
        <circle cx="12" cy="8.2" r="3.6" fill="currentColor" />
        <path d="M4.8 19.5c.9-3.6 3.8-5.6 7.2-5.6s6.3 2 7.2 5.6" fill="currentColor" />
      </svg>
    </span>
  );
}

export function StatusCard({ state: s, now, view, vitals }: { state: AppState; now: number; view: AlertView; vitals: VitalsView }) {
  const sum = summarise(s, now, view, vitals);
  const room = sum.room ? ROOM_BY_ID[sum.room] : null;
  return (
    <article className="status-card" data-tone={sum.tone} aria-labelledby="status-title">
      <p className="eyebrow">Right now</p>
      <div className="status-card__main">
        <Avatar tone={sum.tone} />
        <div className="status-card__text">
          <h2 className="status-card__title" id="status-title" aria-live="polite">
            {sum.title}
          </h2>
          <p className="status-card__detail">{sum.detail}</p>
        </div>
      </div>

      {(room || sum.stillMs !== null) && (
        <dl className="facts">
          {room && (
            <div className="fact">
              <dt>Room</dt>
              <dd>
                <span className="room-dot" style={{ background: room.color }} aria-hidden="true" />
                {room.name}
              </dd>
            </div>
          )}
          {sum.inRoomMs !== null && (
            <div className="fact">
              <dt>Time there</dt>
              <dd>{duration(sum.inRoomMs)}</dd>
            </div>
          )}
          {sum.stillMs !== null && (
            <div className="fact">
              <dt>Last moved</dt>
              <dd>{sum.stillMs < 2000 ? 'Moving now' : `${duration(sum.stillMs)} ago`}</dd>
            </div>
          )}
        </dl>
      )}

      {sum.ai && (
        <p className="status-card__ai">
          <span className="ai-tag">AI</span>
          {sum.ai}
        </p>
      )}
    </article>
  );
}
