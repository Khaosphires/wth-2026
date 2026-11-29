import { createClient } from "@supabase/supabase-js";
import { HttpError } from "./http.js";
import type { Rpc } from "./types.js";

let cached: { key: string; client: ReturnType<typeof createClient> } | null = null;

// The service-role client. Throws 503 when the environment is not set up.
export function db() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new HttpError(503, "The database is not configured (SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing).");
  const id = `${url}\n${key}`;
  if (!cached || cached.key !== id) {
    cached = {
      key: id,
      client: createClient(url, key, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { "X-Client-Info": "presense-vercel-api/1.0" } },
      }),
    };
  }
  return cached.client;
}

export const realRpc: Rpc = async (fn, args) => {
  // The client is untyped (no generated schema), so rpc() args infer as
  // undefined; view it through the narrow Rpc shape.
  const client = db() as unknown as { rpc: Rpc };
  return client.rpc(fn, args ?? {});
};

export const MIN_VIEW_KEY_LENGTH = 32;

// The view key for GET /api/state. Throws 503 when missing or shorter than 32
// characters (a short key is treated like a missing one).
export function viewKey(): string {
  const key = process.env.PRESENSE_VIEW_KEY;
  if (!key || key.length < MIN_VIEW_KEY_LENGTH) {
    throw new HttpError(503, "The view key is not configured (PRESENSE_VIEW_KEY missing or too short).");
  }
  return key;
}
