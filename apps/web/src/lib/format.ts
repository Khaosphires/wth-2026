/**
 * Every piece of text the screen shows for a value goes through here, so "no reading" is said the
 * same way everywhere and a `null` can never turn into a 0.
 */

export const NO_READING = 'No reading';

/** A number with a fixed number of decimals, or null when there is no reading. */
export function num(value: number | null | undefined, decimals = 0): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return value.toFixed(decimals);
}

/** Clock time on the laptop, 24 h, e.g. "21:42:05". */
export function clockTime(clientMs: number, withSeconds = true): string {
  const d = new Date(clientMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (!withSeconds) return `${hh}:${mm}`;
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * A short duration in plain words: "0.4 s", "12 s", "1 min 20 s", "21 min", "2 h 5 min", "3 days".
 * `fine` shows tenths of a second under 10 s (for "how old is this reading").
 */
export function duration(ms: number, fine = false): string {
  const safe = Math.max(0, ms);
  const s = safe / 1000;
  if (fine && s < 10) return `${s.toFixed(1)} s`;
  if (s < 60) return `${Math.floor(s)} s`;
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) {
    const rem = Math.floor(s % 60);
    return totalMin < 10 && rem > 0 ? `${totalMin} min ${rem} s` : `${totalMin} min`;
  }
  const h = Math.floor(totalMin / 60);
  if (h < 48) {
    const m = totalMin % 60;
    return m > 0 ? `${h} h ${m} min` : `${h} h`;
  }
  return `${Math.round(h / 24)} days`;
}

/** "12 s ago", "just now" under one second. */
export function ago(ms: number): string {
  if (ms < 1000) return 'just now';
  return `${duration(ms)} ago`;
}

/** A countdown as m:ss, never negative. */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** A usual stay, e.g. "about 15 s", "about 21 min". */
export function usualStay(seconds: number): string {
  return `about ${duration(seconds * 1000)}`;
}

/** What the habits were learned from, in small plain words. */
export function learnedFrom(source: 'synthetic' | 'recorded' | 'live', minutes: number): string {
  const what = source === 'synthetic' ? 'simulated data' : source === 'recorded' ? 'recordings made here' : 'live observation';
  if (!(minutes > 0)) return `Learned from ${what}`;
  const amount = minutes < 1 ? 'under a minute' : duration(minutes * 60_000);
  return `Learned from ${amount} of ${what}`;
}

/** Distance in metres with one decimal, e.g. "0.8 m". */
export function metres(mm: number | null | undefined): string | null {
  const v = num(mm === null || mm === undefined ? null : mm / 1000, 1);
  return v === null ? null : `${v} m`;
}

/** A probability as a whole percentage. */
export function percent(p: number): string {
  return `${Math.round(Math.min(1, Math.max(0, p)) * 100)}%`;
}
