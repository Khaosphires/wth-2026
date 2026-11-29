import { vi } from "vitest";
import type { Rpc, RpcResult, VercelRequest, VercelResponse } from "../api/_lib/types.js";

export const HUB_TOKEN = "hub-token-0123456789abcdef0123456789abcdef";
export const SERVER_TOKEN = "srv-token-0123456789abcdef0123456789abcdef";
export const VIEW_KEY = "view-key-0123456789abcdef0123456789abcdef"; // 44 chars (minimum is 32)

export type Sent = { status: number; headers: Record<string, string>; body: unknown };

export function makeReq(init: {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  query?: Record<string, string | string[]>;
  url?: string;
}): VercelRequest {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = v;
  return { method: init.method ?? "GET", headers, body: init.body, query: init.query, url: init.url } as unknown as VercelRequest;
}

export function makeRes(): { res: VercelResponse; sent: Sent } {
  const sent: Sent = { status: 0, headers: {}, body: undefined };
  const res = {
    setHeader(name: string, value: string) {
      sent.headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      sent.status = code;
      return res;
    },
    json(payload: unknown) {
      sent.body = JSON.parse(JSON.stringify(payload));
      return res;
    },
  };
  return { res: res as unknown as VercelResponse, sent };
}

export async function call(
  handler: (req: VercelRequest, res: VercelResponse) => Promise<unknown>,
  init: Parameters<typeof makeReq>[0],
): Promise<Sent> {
  const { res, sent } = makeRes();
  await handler(makeReq(init), res);
  return sent;
}

// A fake database: records every call and answers with the given result.
export function fakeRpc(answer: RpcResult | ((fn: string, args: Record<string, unknown>) => RpcResult)) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const rpc: Rpc = async (fn, args = {}) => {
    calls.push({ fn, args });
    return typeof answer === "function" ? answer(fn, args) : answer;
  };
  return { rpc, calls };
}

export const ok = (data: unknown): RpcResult => ({ data, error: null });
export const fail = (code: string, message = "boom"): RpcResult => ({ data: null, error: { code, message } });

export const authHeader = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

// Capture everything printed to the console during a test.
export function spyConsole() {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
  return {
    text: () => spies.flatMap((s) => s.mock.calls.flat()).map(String).join("\n"),
    restore: () => spies.forEach((s) => s.mockRestore()),
  };
}

// 720 little-endian uint16 values as base64.
export function encodeScan(values: number[]): string {
  const buf = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => buf.writeUInt16LE(v, i * 2));
  return buf.toString("base64");
}

export function sampleBatch(over: Record<string, unknown> = {}) {
  return {
    v: 1,
    device: "hub-1",
    boot: "a1B2c3D4",
    seq: 17,
    lines: [
      { t: "status", ms: 1000, rssi: -50 },
      { t: "radar", ms: 1100, hr: 70 },
    ],
    ...over,
  };
}
