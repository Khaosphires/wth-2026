import { AlertBanner } from './layout/AlertBanner';
import { CardBoundary } from './layout/CardBoundary';
import { ConnectionBanner } from './layout/ConnectionBanner';
import { TopBar } from './layout/TopBar';
import { useAlertSignals } from './layout/useAlertSignals';
import { vitalsView } from './lib/vitals';
import { AlertPanel } from './panels/AlertPanel';
import { HabitsPanel } from './panels/HabitsPanel';
import { HomeMap } from './panels/HomeMap';
import { RoomTimeline } from './panels/RoomTimeline';
import { StatusCard } from './panels/StatusCard';
import { ToiletCard } from './panels/ToiletCard';
import { VitalCard } from './panels/VitalCard';
import { alertView } from './state/freshness';
import { useAppState, useNow } from './state/hooks';

/**
 * Layout, top to bottom:
 *   bar (brand, ESP32 -> server -> screen, sensors, privacy) · connection / alert banners
 *   Right now | Breathing | Heart rate
 *   Home map (the apartment)            | Alerts & activity · Toilet visits · Habits (AI)
 *   Where they've been (room timeline, last hour)
 * On narrow screens everything stacks in this order, so the person and the vitals come first.
 */
export function App() {
  const s = useAppState();
  const now = useNow(250);
  const view = alertView(s, now);
  const level = view.kind === 'live' ? view.received.msg.level : 'none';
  const signals = useAlertSignals(s, view);
  const vitals = vitalsView(s, now);

  return (
    <div className="app" data-level={level} data-conn={s.conn.status}>
      <a className="skip-link" href="#alert-panel">
        Skip to alerts
      </a>
      <TopBar state={s} now={now} sound={signals.sound} onToggleSound={signals.toggleSound} />
      <ConnectionBanner state={s} now={now} />
      <AlertBanner view={view} state={s} now={now} />

      <main className="dash">
        <section className="hero" aria-label="Right now">
          <CardBoundary name="Right now"><StatusCard state={s} now={now} view={view} vitals={vitals} /></CardBoundary>
          <CardBoundary name="Breathing rate"><VitalCard kind="breath" view={vitals} state={s} now={now} /></CardBoundary>
          <CardBoundary name="Heart rate"><VitalCard kind="heart" view={vitals} state={s} now={now} /></CardBoundary>
        </section>

        <section className="main">
          <section className="card card--plan" aria-labelledby="plan-title">
            <CardBoundary name="The home map"><HomeMap state={s} now={now} view={view} /></CardBoundary>
          </section>

          <div className="side">
            <section className="card card--alert" id="alert-panel" aria-labelledby="alert-title" tabIndex={-1}>
              <CardBoundary name="Alerts and activity"><AlertPanel view={view} state={s} now={now} /></CardBoundary>
            </section>
            <div className="side__pair">
              <section className="card card--toilet" aria-labelledby="toilet-title">
                <CardBoundary name="Toilet visits"><ToiletCard state={s} now={now} /></CardBoundary>
              </section>
              <section className="card card--habits" aria-labelledby="habits-title">
                <CardBoundary name="Habits"><HabitsPanel state={s} now={now} /></CardBoundary>
              </section>
            </div>
          </div>
        </section>

        <section className="card card--timeline" aria-labelledby="timeline-title">
          <CardBoundary name="The room timeline"><RoomTimeline state={s} now={now} /></CardBoundary>
        </section>
      </main>

      <footer className="footer">
        <span>Presense sees the home with a LiDAR and a radar. No camera, no images of the person.</span>
        <span>Breathing and heart rate are readings, not a diagnosis. They never raise an alert by themselves.</span>
      </footer>

      <div className="visually-hidden" aria-live={signals.announcement.urgent ? 'assertive' : 'polite'} role="status">
        {signals.announcement.text}
      </div>
    </div>
  );
}
