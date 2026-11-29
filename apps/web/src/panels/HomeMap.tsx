import { useEffect, useMemo, useRef, useState } from 'react';
import type { Point } from '@wth/contract';
import type { ZoneMsg } from '../connection/messages';
import { HOME_BOUNDS, MAIN_DOOR, ROOMS, ROOM_BY_ID, roomAt, type RoomId } from '../home/layout';
import { ago, clockTime, duration } from '../lib/format';
import { boundsOf, centroid, outlineRuns, svgPoints, viewBoxOf } from '../lib/geometry';
import { isAt, placeLabels } from '../lib/places';
import { VITALS_RANGE_MM } from '../lib/vitals';
import { STALE_AFTER_MS, fresh, sensors, type AlertView } from '../state/freshness';
import { useReducedMotion, useSocket, useStore } from '../state/hooks';
import { isCloudMode } from '../state/mode';
import { TRAIL_MS, toClient, type AppState } from '../state/store';

/** Predicted points closer than this to the person mean "staying put": no forecast line is drawn. */
const STILL_FORECAST_MM = 60;
const DOOR_FLASH_MS = 1800;
const LABEL_CORNER: Record<RoomId, 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'> = {
  bedroom: 'top-left',
  toilet: 'top-right',
  living: 'bottom-right',
  kitchen: 'bottom-right',
};

type Overlay = { tone: 'neutral' | 'offline'; title: string; body?: string } | null;

function zoneLabel(z: ZoneMsg): string {
  if (z.name.trim() !== '') return z.name;
  return z.kind === 'exit' ? 'Exit' : z.kind === 'rest' ? 'Rest zone' : 'Zone';
}

/**
 * The home map: the apartment from the team's sketch (rooms in `home/layout.ts`), with the person
 * placed in it from the LiDAR. The room they are in lights up. The LiDAR's own outline is drawn
 * faintly underneath so the judges can see what the sensor really sees.
 */
export function HomeMap({ state: s, now, view }: { state: AppState; now: number; view: AlertView }) {
  const reduced = useReducedMotion();
  const socket = useSocket();
  const store = useStore();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [relearnError, setRelearnError] = useState<string | null>(null);

  const connected = s.conn.status === 'open';
  const sens = sensors(s, now);
  const room = s.room?.msg ?? null;
  const outline = room?.status === 'ready' ? room.outline : [];
  const zones = room?.zones ?? [];

  const habits = s.habits?.msg ?? null;
  const places = habits && habits.status === 'ready' ? habits.places : [];
  const labels = useMemo(() => placeLabels(places), [places]);
  const likelyNextId = habits?.likely_next?.place_id ?? null;

  const personFresh = fresh(s.person, s, now, STALE_AFTER_MS.person);
  const lidarDown = sens.lidar === 'offline' || sens.hub === 'offline';
  const person = personFresh && !lidarDown ? s.person!.msg : null;
  const here = person && person.present && person.x_mm !== null && person.y_mm !== null ? ([person.x_mm, person.y_mm] as Point) : null;
  const hereRoom: RoomId | null = here ? roomAt(here[0], here[1]) : null;

  const alert = view.kind === 'live' && view.received.msg.level !== 'normal' ? view.received.msg : null;
  const alertAt = alert?.location ?? null;

  // Fit the apartment and the device (it stands outside the near wall).
  const bounds = useMemo(
    () =>
      boundsOf(
        [
          [HOME_BOUNDS.minX, HOME_BOUNDS.minY],
          [HOME_BOUNDS.maxX, HOME_BOUNDS.maxY],
          [0, -250],
        ],
        0.05,
        260,
      ),
    [],
  );
  const width = bounds.maxX - bounds.minX;
  const height = bounds.maxY - bounds.minY;
  const fs = Math.max(width, height) / 42;
  const runs = useMemo(() => outlineRuns(outline), [outline]);

  // ---- time in the current room (from the activity log) -------------------------------------
  const segs = s.activity.segments;
  const open = segs.length ? segs[segs.length - 1]! : null;
  const inRoomMs = here && open && open.to === null && open.place === hereRoom ? now - open.from : null;

  // ---- main door sensor -------------------------------------------------------------------------
  const doorsLive = fresh(s.doors, s, now, STALE_AFTER_MS.doors);
  const door = doorsLive ? s.doors!.msg.doors.find((d) => d.id === MAIN_DOOR.sensorId) ?? null : null;
  const lastCross = door?.last_crossing_ts != null ? toClient(door.last_crossing_ts, s.clockOffsetMs) : null;
  const doorFlash = lastCross !== null && now - lastCross < DOOR_FLASH_MS;
  const doorText = !doorsLive ? 'door sensor: no data' : !door ? 'no door sensor' : !door.online ? 'door sensor offline' : doorFlash ? 'someone crossed just now' : lastCross ? `crossed ${clockTime(lastCross, false)}` : 'no crossing yet';

  // ---- status words -------------------------------------------------------------------------
  let status: string;
  let overlay: Overlay = null;
  if (!connected) {
    status = 'Not live';
    overlay = { tone: 'offline', title: 'Not live', body: 'The screen is disconnected from the monitor.' };
  } else if (lidarDown) {
    status = 'LiDAR offline · position unknown';
    overlay = { tone: 'offline', title: 'LiDAR offline', body: 'Where the person is cannot be seen right now.' };
  } else if (!personFresh) {
    status = 'Position: no data';
    overlay = { tone: 'offline', title: 'Position: no data', body: 'The monitor is not sending where the person is.' };
  } else if (!here) {
    status = 'Not seen in the home';
  } else if (hereRoom) {
    status = `In the ${ROOM_BY_ID[hereRoom].name.toLowerCase()}${inRoomMs !== null ? ` · ${duration(inRoomMs)}` : ''}`;
  } else {
    status = 'Seen outside the mapped rooms';
  }
  const learning = connected && !lidarDown && (!room || room.status === 'learning');

  // ---- relearn --------------------------------------------------------------------------------
  const canRelearn = connected && !lidarDown && !here && !s.relearnPending;
  useEffect(() => {
    if (!s.relearnPending) return;
    const id = window.setTimeout(() => {
      store.clearRelearn();
      setRelearnError('The monitor did not start relearning. Check that the room is empty and try again.');
    }, 6000);
    return () => window.clearTimeout(id);
  }, [s.relearnPending, store]);
  useEffect(() => {
    if (room?.status === 'learning') setRelearnError(null);
  }, [room?.status]);
  const confirmRelearn = () => {
    dialogRef.current?.close();
    setRelearnError(null);
    if (!socket.sendRelearn()) setRelearnError('Not connected, so the request was not sent.');
  };

  // ---- drawing --------------------------------------------------------------------------------
  const trail = s.trail.filter((t) => now - t.at <= TRAIL_MS);
  const forecast = here && person?.predicted_path ? person.predicted_path : null;
  const forecastMoves = forecast ? forecast.some((p) => Math.hypot(p[0] - here![0], p[1] - here![1]) > STILL_FORECAST_MM) : false;

  const { hinge, width: dw } = MAIN_DOOR;
  const doorEnd: Point = [hinge[0] + dw, hinge[1]];
  const doorOpen: Point = [hinge[0], hinge[1] + dw];
  const outer = svgPoints([
    [HOME_BOUNDS.minX, HOME_BOUNDS.minY],
    [HOME_BOUNDS.maxX, HOME_BOUNDS.minY],
    [HOME_BOUNDS.maxX, HOME_BOUNDS.maxY],
    [HOME_BOUNDS.minX, HOME_BOUNDS.maxY],
  ]);

  return (
    <>
      <header className="card__head">
        <h2 className="card__title" id="plan-title">
          Home
        </h2>
        <p className="plan-status" data-state={overlay ? 'offline' : here ? 'present' : 'empty'} aria-live="polite">
          {hereRoom && <span className="room-dot" style={{ background: ROOM_BY_ID[hereRoom].color }} aria-hidden="true" />}
          {status}
        </p>
        {/* The family link has no WebSocket, so it cannot ask the monitor to relearn. */}
        {!isCloudMode() && (
          <button
            type="button"
            className="btn btn--quiet"
            onClick={() => dialogRef.current?.showModal()}
            disabled={!canRelearn}
            title={!connected ? 'Not connected' : here ? 'The room must be empty to relearn it' : s.relearnPending ? 'Relearning…' : 'Forget the room shape and map it again'}
          >
            {s.relearnPending ? 'Relearning…' : 'Relearn room'}
          </button>
        )}
      </header>
      {relearnError && (
        <p className="inline-error" role="alert">
          {relearnError}
        </p>
      )}

      <div className="plan" data-dim={!connected || lidarDown ? 'true' : 'false'}>
        <svg
          className="plan__svg"
          viewBox={viewBoxOf(bounds)}
          preserveAspectRatio="xMidYMid meet"
          role="img"
          aria-label={`Map of the home seen from above: bedroom and toilet at the top, living room and kitchen below, main door bottom left, device at the bottom. ${status}.`}
          style={{ fontSize: fs }}
        >
          {/* rooms */}
          {ROOMS.map((r) => {
            const active = r.id === hereRoom;
            const xs = r.polygon.map((p) => p[0]);
            const ys = r.polygon.map((p) => p[1]);
            // Names sit in outer corners, away from where people usually stand and from the main door.
            const corner = LABEL_CORNER[r.id];
            const x = corner.endsWith('left') ? Math.min(...xs) + fs * 0.6 : Math.max(...xs) - fs * 0.6;
            const y = corner.startsWith('top') ? -Math.max(...ys) + fs * 1.4 : -Math.min(...ys) - fs * 0.6;
            return (
              <g key={r.id} className="hm-room" data-active={active} style={{ '--room': r.color, '--room-soft': r.soft } as React.CSSProperties}>
                <polygon points={svgPoints(r.polygon)} />
                <text className="hm-room__name" x={x} y={y} textAnchor={corner.endsWith('left') ? 'start' : 'end'}>
                  {r.name}
                </text>
              </g>
            );
          })}
          <polygon className="hm-outer" points={outer} />

          {/* what the LiDAR itself sees, faint */}
          <g className="fp-outline">
            {runs.map((run, i) =>
              run.length === 1 ? <circle key={i} cx={run[0]![0]} cy={-run[0]![1]} r={fs * 0.1} /> : <polyline key={i} points={svgPoints(run)} />,
            )}
          </g>

          {/* server zones (rest zone, exit) */}
          {zones.map((z) => {
            const c = centroid(z.polygon);
            const top = z.polygon.length ? Math.max(...z.polygon.map((p) => p[1])) : null;
            return (
              <g key={z.id} className="fp-zone" data-kind={z.kind}>
                <polygon points={svgPoints(z.polygon)} />
                {c && top !== null && z.kind === 'rest' && (
                  <text x={c[0]} y={-top + fs * 1.1} className="fp-zone__label" textAnchor="middle">
                    {zoneLabel(z)}
                  </text>
                )}
              </g>
            );
          })}

          {/* main door: a gap in the near wall and its swing, as in the sketch */}
          <g className="hm-door" data-flash={doorFlash} data-online={door?.online ?? false}>
            <line className="hm-door__gap" x1={hinge[0]} y1={-hinge[1]} x2={doorEnd[0]} y2={-doorEnd[1]} />
            <path className="hm-door__swing" d={`M ${doorEnd[0]} ${-doorEnd[1]} A ${dw} ${dw} 0 0 0 ${doorOpen[0]} ${-doorOpen[1]}`} />
            <line className="hm-door__leaf" x1={hinge[0]} y1={-hinge[1]} x2={doorOpen[0]} y2={-doorOpen[1]} />
            <text className="hm-door__label" x={hinge[0] + dw * 0.18} y={-hinge[1] - dw * 0.42}>
              Main door
            </text>
            <text className="hm-door__state" x={hinge[0] + dw * 0.18} y={-hinge[1] - dw * 0.42 + fs * 1.05}>
              {doorText}
            </text>
          </g>

          {/* the radar reads vitals only up close */}
          <g className="fp-range">
            <path d={`M ${-VITALS_RANGE_MM} 0 A ${VITALS_RANGE_MM} ${VITALS_RANGE_MM} 0 0 1 ${VITALS_RANGE_MM} 0`} />
          </g>

          {places.map((pl) => {
            const next = pl.id === likelyNextId;
            const at = here ? isAt(pl, here[0], here[1]) : false;
            return (
              <g key={pl.id} className="fp-place" data-next={next} data-here={at}>
                <circle cx={pl.x_mm} cy={-pl.y_mm} r={fs * 0.8} />
                {next && (
                  <text x={pl.x_mm} y={-pl.y_mm + fs * 1.8} textAnchor="middle">
                    usually next
                  </text>
                )}
                <title>{labels.get(pl.id)}</title>
              </g>
            );
          })}

          {trail.length > 1 && (
            <g className="fp-trail">
              {trail.slice(1).map((t, i) => {
                const prev = trail[i]!;
                const age = (now - t.at) / TRAIL_MS;
                return <line key={t.at} x1={prev.x} y1={-prev.y} x2={t.x} y2={-t.y} style={{ opacity: Math.max(0.08, 0.6 * (1 - age)) }} />;
              })}
            </g>
          )}

          {here && forecast && forecastMoves && (
            <g className="fp-forecast">
              <polyline points={svgPoints([here, ...forecast])} />
              {forecast.map((p, i) => (
                <circle key={i} cx={p[0]} cy={-p[1]} r={fs * (0.15 + i * 0.03)} />
              ))}
              <text x={forecast[forecast.length - 1]![0]} y={-forecast[forecast.length - 1]![1] - fs * 0.7} textAnchor="middle">
                +2 s
              </text>
            </g>
          )}

          {alertAt && alert && (
            <g className="fp-alert" data-level={alert.level}>
              <circle className="fp-alert__pulse" cx={alertAt[0]} cy={-alertAt[1]} r={fs * 1.5} />
              <circle cx={alertAt[0]} cy={-alertAt[1]} r={fs * 1.5} />
              <text x={alertAt[0]} y={-alertAt[1] - fs * 2} textAnchor="middle">
                Check here
              </text>
            </g>
          )}

          {here && (
            <g
              className="fp-person"
              data-alert={alert?.level ?? 'none'}
              style={{ transform: `translate(${here[0]}px, ${-here[1]}px)`, transition: reduced ? 'none' : 'transform 190ms linear' }}
            >
              <circle className="fp-person__halo" r={fs * 1.05} />
              <circle className="fp-person__dot" r={fs * 0.5} />
            </g>
          )}

          <g className="fp-device">
            <path d={`M ${-fs * 0.5} ${-fs * 0.55} L 0 ${-fs * 1.15} L ${fs * 0.5} ${-fs * 0.55} Z`} />
            <rect x={-fs * 0.85} y={-fs * 0.35} width={fs * 1.7} height={fs * 1.0} rx={fs * 0.28} />
            <text x={fs * 1.3} y={fs * 0.4}>
              Presense
            </text>
          </g>
        </svg>

        {overlay && (
          <div className="plan__overlay" data-tone={overlay.tone} role="status">
            <p className="plan__overlay-title">{overlay.title}</p>
            {overlay.body && <p className="plan__overlay-body">{overlay.body}</p>}
          </div>
        )}
        {!overlay && learning && (
          <p className="plan__chip" role="status">
            <span className="spinner" aria-hidden="true" />
            Learning the room shape…
          </p>
        )}
      </div>

      <ul className="legend" aria-label="Map key">
        <li>
          <span className="key key--person" aria-hidden="true" />
          Person
        </li>
        <li>
          <span className="key key--trail" aria-hidden="true" />
          Last 3 s
        </li>
        <li>
          <span className="key key--forecast" aria-hidden="true" />
          AI forecast (2 s)
        </li>
        <li>
          <span className="key key--place" aria-hidden="true" />
          Usual spots (AI)
        </li>
        <li>
          <span className="key key--range" aria-hidden="true" />
          Vitals range ≈ 1.5 m
        </li>
      </ul>
      {lastCross !== null && !doorFlash && <span className="visually-hidden">Main door last crossed {ago(now - lastCross)}.</span>}

      <dialog ref={dialogRef} className="dialog" aria-labelledby="relearn-title">
        <h3 id="relearn-title">Relearn the room?</h3>
        <p>The monitor forgets the room's shape and maps it again. This takes a few seconds.</p>
        <p>
          <strong>Make sure nobody is in the room</strong> while it maps, or they become part of the walls.
        </p>
        <div className="dialog__actions">
          <button type="button" className="btn btn--quiet" onClick={() => dialogRef.current?.close()} autoFocus>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" onClick={confirmRelearn}>
            Relearn room
          </button>
        </div>
      </dialog>
    </>
  );
}
