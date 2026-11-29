import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { LiveLink } from '../connection/link';
import type { AppState, Store } from './store';

export interface Live {
  store: Store;
  socket: LiveLink;
}

export const LiveContext = createContext<Live | null>(null);

function useLive(): Live {
  const live = useContext(LiveContext);
  if (!live) throw new Error('LiveContext is missing');
  return live;
}

/** The whole live state; re-renders on every message. */
export function useAppState(): AppState {
  const { store } = useLive();
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

export function useSocket(): LiveLink {
  return useLive().socket;
}

export function useStore(): Store {
  return useLive().store;
}

/**
 * The laptop clock, ticking every `intervalMs`. Countdowns, "12 s ago" and staleness all read it,
 * so they keep moving even when no message arrives.
 */
export function useNow(intervalMs = 250): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** True when the user asked the system for less motion. */
export function useReducedMotion(): boolean {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setReduced(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return reduced;
}
