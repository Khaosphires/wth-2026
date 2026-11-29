import {
  parseServerMessage,
  type AlertHistoryEntry,
  type AlertMessage,
  type AlertReason,
  type DoorsMessage,
  type HabitsMessage,
  type HealthMessage,
  type PersonMessage,
  type RoomMessage,
  type ServerMessage,
  type VitalsMessage,
} from '@wth/contract';

/** Server -> web app messages, exactly as `@wth/contract` defines them (docs/contract.md, section B). */
export type WebServerMessage = ServerMessage;
export type RoomMsg = RoomMessage;
export type ZoneMsg = RoomMsg['zones'][number];
export type PersonMsg = PersonMessage;
export type VitalsMsg = VitalsMessage;
export type AlertMsg = AlertMessage;
export type AlertHistoryItem = AlertHistoryEntry;
export type AlertLevel = AlertMsg['level'];
export type HabitsMsg = HabitsMessage;
export type DoorsMsg = DoorsMessage;
export type DoorMsg = DoorsMsg['doors'][number];
export type HealthMsg = HealthMessage;
export type { AlertReason };

export type ParsedMessage = { ok: true; message: WebServerMessage } | { ok: false; reason: string };

/** Parse one WebSocket frame (text) or one already-decoded message object (the family link) with the shared validator. Never throws. */
export function parseMessage(raw: unknown): ParsedMessage {
  const r = parseServerMessage(raw);
  if (r.ok) return { ok: true, message: r.value };
  let type = '?';
  if (typeof raw === 'string') {
    const m = /"type"\s*:\s*"([^"]*)"/.exec(raw);
    if (m) type = m[1]!;
  } else if (typeof raw === 'object' && raw !== null && typeof (raw as { type?: unknown }).type === 'string') {
    type = (raw as { type: string }).type;
  }
  return { ok: false, reason: `${type}: ${r.error.kind}: ${r.error.message}` };
}
