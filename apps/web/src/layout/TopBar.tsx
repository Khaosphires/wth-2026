import { clockTime } from '../lib/format';
import { STALE_AFTER_MS, fresh, sensors, type SensorState } from '../state/freshness';
import { isCloudMode } from '../state/mode';
import type { AppState } from '../state/store';

type Hop = 'ok' | 'bad' | 'unknown';

const SENSOR_WORD: Record<SensorState, string> = {
  online: 'Online',
  offline: 'Offline',
  unpaired: 'Not paired',
  unknown: 'Unknown',
};

function Node({ label, sub, state }: { label: string; sub: string; state: Hop }) {
  return (
    <li className="link__node" data-state={state}>
      <span className="link__dot" aria-hidden="true" />
      <span className="link__text">
        <span className="link__label">{label}</span>
        <span className="link__sub">{sub}</span>
      </span>
    </li>
  );
}

function Wire({ state }: { state: Hop }) {
  return <li className="link__wire" data-state={state} aria-hidden="true" />;
}

/**
 * The top bar: brand, the path the data travels (ESP32 hub -> laptop server -> this screen), the
 * sensors, the alert chime and the time. The path shows exactly which hop is broken.
 */
export function TopBar({ state: s, now, sound, onToggleSound }: { state: AppState; now: number; sound: boolean; onToggleSound: () => void }) {
  const cloud = isCloudMode();
  const sens = sensors(s, now);
  const open = s.conn.status === 'open';
  const healthFresh = fresh(s.health, s, now, STALE_AFTER_MS.health);
  const source = healthFresh ? s.health!.msg.source : null;

  const server: Hop = open ? 'ok' : s.conn.status === 'connecting' ? 'unknown' : 'bad';
  const hub: Hop = !open || !healthFresh ? 'unknown' : sens.hub === 'online' ? 'ok' : 'bad';
  const hubLabel = source === 'mock' ? 'Mock device' : source === 'replay' ? 'Recording' : 'ESP32 hub';
  const hubSub =
    hub === 'unknown'
      ? 'Unknown'
      : hub === 'bad'
        ? 'Not connected'
        : source === 'serial'
          ? cloud
            ? 'Live from the home'
            : 'Live over USB'
          : source === 'mock'
            ? 'Scripted demo'
            : 'Playing back';

  const doorsFresh = fresh(s.doors, s, now, STALE_AFTER_MS.doors);
  const doors = doorsFresh ? s.doors!.msg.doors : null;
  const doorsOnline = doors ? doors.filter((d) => d.online).length : 0;

  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand__mark" aria-hidden="true">
          <svg viewBox="0 0 32 32">
            <circle cx="16" cy="16" r="13" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.35" />
            <circle cx="16" cy="16" r="8" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.65" />
            <circle cx="16" cy="16" r="3.2" fill="currentColor" />
          </svg>
        </span>
        <div>
          <h1 className="brand__name">Presense</h1>
          <p
            className="privacy"
            title={
              cloud
                ? 'Presense uses a LiDAR and a radar. It never takes pictures or records audio.'
                : 'Presense uses a LiDAR and a radar. It never takes pictures, and the data goes from the device to this laptop only.'
            }
          >
            <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
              <path d="M7 10V7.5a5 5 0 0 1 10 0V10M5.5 10h13a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
            </svg>
            {cloud ? "No camera, no audio · family's private link" : 'No camera · stays on this laptop'}
          </p>
        </div>
      </div>

      <ol className="link" aria-label="Data path from the device to this screen">
        <Node label={hubLabel} sub={hubSub} state={hub} />
        <Wire state={hub === 'ok' && server === 'ok' ? 'ok' : hub === 'bad' || server === 'bad' ? 'bad' : 'unknown'} />
        <Node label="Server" sub={open ? 'Connected' : s.conn.status === 'connecting' ? 'Connecting' : 'Disconnected'} state={server} />
        <Wire state={server} />
        <Node label="This screen" sub={open ? 'Live' : 'Not live'} state={open ? 'ok' : 'bad'} />
      </ol>

      <ul className="sensors" aria-label="Sensors">
        <li className="sensor" data-state={sens.lidar} title="Finds where the person is">
          <span className="sensor__dot" aria-hidden="true" />
          LiDAR <strong>{SENSOR_WORD[sens.lidar]}</strong>
        </li>
        <li className="sensor" data-state={sens.radar} title="Reads breathing and heart rate up close">
          <span className="sensor__dot" aria-hidden="true" />
          Radar <strong>{SENSOR_WORD[sens.radar]}</strong>
        </li>
        {doors && doors.length > 0 && (
          <li className="sensor" data-state={doorsOnline === doors.length ? 'online' : doorsOnline === 0 ? 'offline' : 'unpaired'}>
            <span className="sensor__dot" aria-hidden="true" />
            Doors{' '}
            <strong>
              {doorsOnline}/{doors.length}
            </strong>
          </li>
        )}
      </ul>

      <div className="topbar__end">
        <button
          type="button"
          className="icon-btn"
          aria-pressed={sound}
          onClick={onToggleSound}
          title={sound ? 'Alert chime on. Click to turn off' : 'Alert chime off. Click to turn on'}
          aria-label={sound ? 'Alert chime on' : 'Alert chime off'}
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M12 3a6 6 0 0 0-6 6v3.6L4.4 15.3a1 1 0 0 0 .9 1.5h13.4a1 1 0 0 0 .9-1.5L18 12.6V9a6 6 0 0 0-6-6zM9.5 19a2.5 2.5 0 0 0 5 0" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
            {!sound && <path d="M4 4l16 16" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />}
          </svg>
        </button>
        <time className="clock" dateTime={new Date(now).toISOString()}>
          {clockTime(now, false)}
        </time>
      </div>
    </header>
  );
}
