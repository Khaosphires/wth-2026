import type { VercelRequest, VercelResponse } from "./types.js";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export function json(res: VercelResponse, status: number, payload: unknown) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  return res.status(status).json(payload);
}

export function only(req: VercelRequest, methods: string[]) {
  if (!req.method || !methods.includes(req.method)) {
    throw new HttpError(405, "Method not allowed.", { Allow: methods.join(", ") });
  }
}

export function bodyOf(req: VercelRequest): unknown {
  const raw = req.body;
  if (typeof raw === "string" || Buffer.isBuffer(raw)) {
    try {
      return JSON.parse(raw.toString());
    } catch {
      throw new HttpError(400, "Request body must be valid JSON.");
    }
  }
  return raw ?? {};
}

// Size of the body as re-serialised (what the database would receive).
export function bodyBytes(body: unknown): number {
  return Buffer.byteLength(JSON.stringify(body) ?? "");
}

// Log lines must never carry a credential: strip long hex runs (token hashes)
// and anything after "Bearer".
export function redact(text: string): string {
  return text.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/[0-9a-fA-F]{32,}/g, "[redacted]");
}

export function handleError(res: VercelResponse, error: unknown) {
  if (error instanceof HttpError) {
    for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
    return json(res, error.status, { ok: false, error: error.message });
  }
  console.error("[presense] unhandled error:", redact(error instanceof Error ? error.message : "unknown"));
  return json(res, 500, { ok: false, error: "The service hit an unexpected error." });
}
