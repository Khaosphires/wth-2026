import type { HabitPlace } from '@wth/contract';

/**
 * A place's label. Named places keep their name; places the model found by itself are numbered
 * "Spot 1", "Spot 2", … in the order the server lists them, so the floor plan and the habits panel
 * always agree.
 */
export function placeLabels(places: readonly HabitPlace[]): Map<string, string> {
  const labels = new Map<string, string>();
  let n = 0;
  for (const p of places) {
    if (p.name && p.name.trim() !== '') labels.set(p.id, p.name);
    else labels.set(p.id, `Spot ${++n}`);
  }
  return labels;
}

/** Is the person within `radiusMm` of a place? */
export function isAt(place: HabitPlace, x: number | null, y: number | null, radiusMm = 700): boolean {
  if (x === null || y === null) return false;
  return Math.hypot(place.x_mm - x, place.y_mm - y) <= radiusMm;
}
