/**
 * Plain words for the caretaker's panel. Rules (docs/contract.md, PROJECT.md):
 * - never state a fall as a certainty: "check on them", "may", never "fall detected";
 * - never mention heart rate or breathing;
 * - say what was actually seen, so the caretaker can judge it.
 */
import { FallDetectorK } from './config.js';
import { bearingOf } from './frame.js';
import type { FallReason, FallState } from './fall-detector.js';
import type { Point } from './types.js';

/** Turns a contract point into words, e.g. "about 1.8 m from the device, ahead and to the right". */
export type PlaceNamer = (p: Point) => string;

export function describePlace(p: Point): string {
  const metres = Math.round(Math.hypot(p[0], p[1]) / 100) / 10;
  const b = bearingOf(p);
  const side = b >= 0 ? 'right' : 'left';
  const a = Math.abs(b);
  const where =
    a <= 20 ? 'straight ahead' : a <= 70 ? `ahead and to the ${side}` : a <= 110 ? `to the ${side}` : `behind and to the ${side}`;
  return `about ${metres.toFixed(1)} m from the device, ${where}`;
}

const s = (ms: number): number => Math.round(ms / 1000);

export function fallMessage(
  reason: FallReason,
  state: FallState,
  location: Point | null,
  name: PlaceNamer = describePlace,
): string | null {
  const place = location ? name(location) : 'in the room';
  switch (reason) {
    case 'verified':
      return (
        `Check on them now: they may be on the floor ${place}. ` +
        `They went out of view after a sudden movement and have not been seen getting up ` +
        `for at least ${s(FallDetectorK.kStayGoneMs)} s.`
      );
    case 'hidden_vanish':
      return (
        `Check on them: after a sudden movement they went out of view beside furniture or ` +
        `another person, ${place}. They may be on the floor out of sight.`
      );
    case 'vanished_torso':
      return (
        `Check on them: they went out of view ${place} more than ${s(FallDetectorK.kVanishedSuspectMs)} s ago ` +
        `and have not been seen getting up, while the radar still senses someone. ` +
        `They may have sunk to the floor slowly.`
      );
    case 'radar_unverified':
      return state === 'confirming' && location
        ? `Check on them: they went out of view ${place} after a sudden movement, and the room ` +
            `sensor stopped reporting before it could check whether they got up.`
        : `Check on them: the radar saw a sudden movement, but the room sensor is not reporting, ` +
            `so it cannot check where they are.`;
    default:
      return null;
  }
}
