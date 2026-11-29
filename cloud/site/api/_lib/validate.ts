import { HttpError } from "./http.js";

export const MAX_INGEST_BYTES = 65536;
export const MAX_PUBLISH_BYTES = 262144;
export const MAX_LINES = 40;
export const MAX_MESSAGES = 7;
export const SCAN_POINTS = 720;
export const SCAN_BYTES = SCAN_POINTS * 2;
export const MAX_MM = 32767;
export const LINE_TYPES = ["status", "radar", "door", "scan"] as const;
export const STATE_TYPES = ["room", "person", "vitals", "alert", "habits", "doors", "health"] as const;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const isUint = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const bad = (message: string) => new HttpError(400, message);

// 1440 bytes of little-endian uint16 millimetres, base64 (1920 characters, no
// padding). Values above 32767 are clamped; 0 means no return.
export function decodeScan(d64: unknown): number[] {
  if (typeof d64 !== "string" || d64.length !== (SCAN_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+$/.test(d64)) {
    throw bad("A scan line needs d64: base64 of exactly 1440 bytes.");
  }
  const bytes = Buffer.from(d64, "base64");
  if (bytes.length !== SCAN_BYTES) throw bad("A scan line needs d64: base64 of exactly 1440 bytes.");
  const out: number[] = new Array(SCAN_POINTS);
  for (let i = 0; i < SCAN_POINTS; i++) out[i] = Math.min(bytes.readUInt16LE(i * 2), MAX_MM);
  return out;
}

function scanPoints(mm: unknown): number[] {
  if (!Array.isArray(mm) || mm.length !== SCAN_POINTS || !mm.every(isUint)) {
    throw bad("A scan line's mm must be 720 non-negative integers.");
  }
  return (mm as number[]).map((v) => Math.min(v, MAX_MM));
}

function line(raw: unknown): Obj {
  if (!isObj(raw)) throw bad("Every line must be an object.");
  const t = raw.t;
  if (typeof t !== "string" || !(LINE_TYPES as readonly string[]).includes(t)) {
    throw bad("A line's t must be status, radar, door or scan.");
  }
  if (!isUint(raw.ms)) throw bad("A line's ms must be a non-negative integer.");
  if (t !== "scan") return raw;
  // Scans leave here decoded: {t, ms, mm}. The raw d64 is not passed on.
  const mm = raw.d64 !== undefined ? decodeScan(raw.d64) : scanPoints(raw.mm);
  return { t, ms: raw.ms, mm };
}

// Checks the whole hub batch before the database sees it and returns the
// version the database receives (scans decoded).
export function validateBatch(body: unknown): Obj {
  if (!isObj(body)) throw bad("The body must be a JSON object.");
  if (body.v !== 1) throw bad("v must be 1.");
  if (typeof body.device !== "string" || body.device.length < 1 || body.device.length > 64) throw bad("device must be a string of 1 to 64 characters.");
  if (typeof body.boot !== "string" || !/^[A-Za-z0-9]{4,32}$/.test(body.boot)) throw bad("boot must be 4 to 32 letters or digits.");
  if (!isUint(body.seq)) throw bad("seq must be a non-negative integer.");
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > MAX_LINES) {
    throw bad(`lines must be an array of 1 to ${MAX_LINES} objects.`);
  }
  return { v: 1, device: body.device, boot: body.boot, seq: body.seq, lines: body.lines.map(line) };
}

export function validatePublish(body: unknown): Obj[] {
  if (!isObj(body)) throw bad("The body must be a JSON object.");
  if (body.v !== 1) throw bad("v must be 1.");
  if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > MAX_MESSAGES) {
    throw bad(`messages must be an array of 1 to ${MAX_MESSAGES} objects.`);
  }
  return body.messages.map((m) => {
    if (!isObj(m)) throw bad("Every message must be an object.");
    if (typeof m.type !== "string" || !(STATE_TYPES as readonly string[]).includes(m.type)) {
      throw bad(`A message's type must be one of: ${STATE_TYPES.join(", ")}.`);
    }
    if (!isUint(m.ts)) throw bad("A message's ts must be a non-negative integer.");
    return m;
  });
}
