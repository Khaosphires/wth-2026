import { checkViewKey, tokenHashOf } from "./auth.js";
import { realRpc, viewKey } from "./db.js";
import { bodyBytes, bodyOf, handleError, HttpError, json, only, redact } from "./http.js";
import type { Rpc, RpcError, VercelRequest, VercelResponse } from "./types.js";
import { MAX_INGEST_BYTES, MAX_PUBLISH_BYTES, validateBatch, validatePublish } from "./validate.js";

// Database error codes to HTTP. Detail goes to the server log only, and never
// carries a token (the function only ever sees the hash).
function dbFailure(endpoint: string, error: NonNullable<RpcError>): HttpError {
  const code = error.code ?? "";
  if (code === "28000") return new HttpError(401, "This device token is unknown, disabled or not allowed here.");
  if (code === "22023") return new HttpError(400, "The database rejected the request body.");
  if (code === "PGRST202" || code === "42883") return new HttpError(503, "The database is not set up yet.");
  console.error(`[presense] ${endpoint} database error code=${code || "none"}:`, redact(error.message ?? ""));
  return new HttpError(500, "The service hit an unexpected error.");
}

function checked(endpoint: string, result: { data: unknown; error: RpcError }): unknown {
  if (result.error) throw dbFailure(endpoint, result.error);
  return result.data;
}

export function createIngestHandler(rpc: Rpc = realRpc) {
  return async function ingest(req: VercelRequest, res: VercelResponse) {
    try {
      only(req, ["POST"]);
      const tokenHash = tokenHashOf(req);
      const body = bodyOf(req);
      if (bodyBytes(body) > MAX_INGEST_BYTES) throw new HttpError(413, "Ingest batches are limited to 64 KB.");
      const batch = validateBatch(body);
      const data = checked("ingest", await rpc("presense_ingest_batch", { p_token_hash: tokenHash, p_batch: batch }));
      return json(res, 202, data);
    } catch (error) {
      return handleError(res, error);
    }
  };
}

export function createPublishHandler(rpc: Rpc = realRpc) {
  return async function publish(req: VercelRequest, res: VercelResponse) {
    try {
      only(req, ["POST"]);
      const tokenHash = tokenHashOf(req);
      const body = bodyOf(req);
      if (bodyBytes(body) > MAX_PUBLISH_BYTES) throw new HttpError(413, "Publish requests are limited to 256 KB.");
      const messages = validatePublish(body);
      const data = checked("publish", await rpc("presense_publish_state", { p_token_hash: tokenHash, p_messages: messages }));
      return json(res, 202, data);
    } catch (error) {
      return handleError(res, error);
    }
  };
}

export function createStateHandler(rpc: Rpc = realRpc) {
  return async function state(req: VercelRequest, res: VercelResponse) {
    try {
      only(req, ["GET"]);
      checkViewKey(req, viewKey());
      const data = checked("state", await rpc("presense_read_state", {}));
      const body = typeof data === "object" && data !== null && !Array.isArray(data) ? data : { value: data };
      return json(res, 200, { ...body, ok: true });
    } catch (error) {
      return handleError(res, error);
    }
  };
}
