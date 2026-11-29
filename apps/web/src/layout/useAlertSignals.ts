import { useCallback, useEffect, useRef, useState } from 'react';
import { LEVEL_WORD } from '../lib/alerts';
import type { AlertView } from '../state/freshness';
import type { AppState } from '../state/store';

const SOUND_KEY = 'wth-web.sound';
const BASE_TITLE = 'Presense';

const FAVICON_COLOUR = {
  none: '%238A93A3',
  normal: '%2312A06A',
  warning: '%23D98A06',
  emergency: '%23DC3B2E',
} as const;

function readSound(): boolean {
  try {
    return window.localStorage.getItem(SOUND_KEY) === 'on';
  } catch {
    return false;
  }
}

function writeSound(on: boolean): void {
  try {
    window.localStorage.setItem(SOUND_KEY, on ? 'on' : 'off');
  } catch {
    /* private window: the switch still works for this visit */
  }
}

function setFavicon(colour: string): void {
  const link = document.getElementById('favicon') as HTMLLinkElement | null;
  if (!link) return;
  link.href = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Ccircle cx='16' cy='16' r='14' fill='${colour}'/%3E%3C/svg%3E`;
}

/** A gentle chime: `count` short tones. Needs an AudioContext made after a click (browser rule). */
function chime(ctx: AudioContext, count: number, freq: number): void {
  const start = ctx.currentTime + 0.02;
  for (let i = 0; i < count; i++) {
    const t = start + i * 0.42;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.22, t + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.35);
  }
}

/**
 * Everything an alert does outside the panels: the tab title and icon, an optional chime, and a
 * screen-reader announcement when the level changes. Announcements fire on a change of level or
 * episode only, not on every once-a-second repeat.
 */
export function useAlertSignals(s: AppState, view: AlertView) {
  const [sound, setSound] = useState(readSound);
  const audio = useRef<AudioContext | null>(null);
  const lastKey = useRef<string>('');
  const [announcement, setAnnouncement] = useState<{ text: string; urgent: boolean }>({ text: '', urgent: false });

  const toggleSound = useCallback(() => {
    setSound((on) => {
      const next = !on;
      writeSound(next);
      if (next) {
        try {
          audio.current ??= new AudioContext();
          void audio.current.resume();
          chime(audio.current, 1, 660);
        } catch {
          /* no audio on this machine */
        }
      }
      return next;
    });
  }, []);

  const level = view.kind === 'live' ? view.received.msg.level : null;
  const message = view.kind === 'live' ? view.received.msg.message : '';
  const sinceTs = view.kind === 'live' ? view.received.msg.since_ts : null;
  const connected = s.conn.status === 'open';

  // Tab title and icon.
  useEffect(() => {
    if (!connected && s.conn.everOpen) {
      document.title = `Disconnected · ${BASE_TITLE}`;
      setFavicon(FAVICON_COLOUR.none);
    } else if (level === 'emergency') {
      document.title = `🚨 Emergency · ${BASE_TITLE}`;
      setFavicon(FAVICON_COLOUR.emergency);
    } else if (level === 'warning') {
      document.title = `⚠ Warning · ${BASE_TITLE}`;
      setFavicon(FAVICON_COLOUR.warning);
    } else if (level === 'normal') {
      document.title = BASE_TITLE;
      setFavicon(FAVICON_COLOUR.normal);
    } else {
      document.title = BASE_TITLE;
      setFavicon(FAVICON_COLOUR.none);
    }
  }, [level, connected, s.conn.everOpen]);

  // Announcement and chime, once per change of level or episode.
  useEffect(() => {
    if (level === null) return;
    const key = `${level}|${sinceTs ?? ''}`;
    if (key === lastKey.current) return;
    const first = lastKey.current === '';
    lastKey.current = key;
    if (first && level === 'normal') return;
    setAnnouncement(
      level === 'normal'
        ? { text: 'Alert cleared. Back to normal.', urgent: false }
        : { text: `${LEVEL_WORD[level]}. ${message}`, urgent: level === 'emergency' },
    );
    if (sound && audio.current && level !== 'normal') {
      try {
        chime(audio.current, level === 'emergency' ? 3 : 1, level === 'emergency' ? 880 : 620);
      } catch {
        /* ignore */
      }
    }
    // message is read when the level changes; its once-a-second wording updates are deliberately not announced
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level, sinceTs, sound]);

  return { sound, toggleSound, announcement };
}
