import { createHash, timingSafeEqual } from "node:crypto";
import { HttpError } from "./http.js";
import type { VercelRequest } from "./types.js";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// Authorization: Bearer <token>. Header at most 500 chars, token at least 32.
// Returns the sha256 hex of the token; the token itself is never kept.
export function tokenHashOf(req: VercelRequest): string {
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || auth.length > 500) {
    throw new HttpError(401, "A valid device token is required.");
  }
  const token = auth.slice(7).trim();
  if (token.length < 32) throw new HttpError(401, "A valid device token is required.");
  return sha256Hex(token);
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

// The view key comes ONLY from the x-presense-key header: a query parameter
// would end up in the platform's request log.
function suppliedKey(req: VercelRequest): string | undefined {
  return first(req.headers["x-presense-key"]);
}

// Constant-time compare. Both sides are hashed first so the buffers have equal
// length whatever the caller sent.
export function checkViewKey(req: VercelRequest, expected: string): void {
  const given = suppliedKey(req);
  if (!given) throw new HttpError(401, "A valid view key is required.");
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(a, b)) throw new HttpError(401, "A valid view key is required.");
}
