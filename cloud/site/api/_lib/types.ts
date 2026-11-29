import type { IncomingMessage, ServerResponse } from "node:http";

// Hand-written shapes for the parts of the Vercel Node runtime this backend
// uses (no @vercel/node dependency).
export interface VercelRequest extends IncomingMessage {
  body?: unknown;
  query?: Record<string, string | string[] | undefined>;
}

export interface VercelResponse extends ServerResponse {
  status(code: number): VercelResponse;
  json(payload: unknown): VercelResponse;
}

// The only database surface the handlers use: call a stored function.
export type RpcError = { code?: string | null; message?: string | null } | null;
export type RpcResult = { data: unknown; error: RpcError };
export type Rpc = (fn: string, args?: Record<string, unknown>) => PromiseLike<RpcResult>;
