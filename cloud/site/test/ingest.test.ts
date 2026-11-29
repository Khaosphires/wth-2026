import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIngestHandler } from "../api/_lib/handlers.js";
import { sha256Hex } from "../api/_lib/auth.js";
import { authHeader, call, encodeScan, fail, fakeRpc, HUB_TOKEN, ok, sampleBatch, spyConsole } from "./helpers.js";

let consoleSpy: ReturnType<typeof spyConsole>;
beforeEach(() => {
  consoleSpy = spyConsole();
});
afterEach(() => {
  consoleSpy.restore();
  vi.unstubAllEnvs();
});

const post = (handler: ReturnType<typeof createIngestHandler>, body: unknown, headers: Record<string, string> = authHeader(HUB_TOKEN)) =>
  call(handler, { method: "POST", headers, body });

const stored = { ok: true, seq: 17, stored: 2, duplicate: false };

describe("POST /api/ingest", () => {
  it("stores a batch, hashes the token and answers 202", async () => {
    const { rpc, calls } = fakeRpc(ok(stored));
    const sent = await post(createIngestHandler(rpc), sampleBatch());
    expect(sent.status).toBe(202);
    expect(sent.body).toEqual(stored);
    expect(sent.headers["cache-control"]).toBe("no-store, max-age=0");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.fn).toBe("presense_ingest_batch");
    expect(calls[0]?.args.p_token_hash).toBe(sha256Hex(HUB_TOKEN));
    expect(calls[0]?.args.p_batch).toMatchObject({ v: 1, device: "hub-1", boot: "a1B2c3D4", seq: 17 });
  });

  it("decodes a d64 scan into 720 millimetre values (little-endian, clamped to 32767)", async () => {
    const values = Array.from({ length: 720 }, (_, i) => i * 7);
    values[0] = 0;
    values[1] = 255;
    values[2] = 256; // checks the byte order: 0x0100
    values[3] = 40000; // over 32767, clamped
    values[4] = 65535; // max uint16, clamped
    const { rpc, calls } = fakeRpc(ok(stored));
    const batch = sampleBatch({ lines: [{ t: "scan", ms: 5, d64: encodeScan(values) }] });
    const sent = await post(createIngestHandler(rpc), batch);
    expect(sent.status).toBe(202);
    const line = (calls[0]?.args.p_batch as { lines: Record<string, unknown>[] }).lines[0] as { t: string; ms: number; mm: number[]; d64?: string };
    expect(line.t).toBe("scan");
    expect(line.ms).toBe(5);
    expect(line.d64).toBeUndefined();
    expect(line.mm).toHaveLength(720);
    expect(line.mm.slice(0, 5)).toEqual([0, 255, 256, 32767, 32767]);
    expect(line.mm.slice(5)).toEqual(values.slice(5));
  });

  it("accepts a scan that already has an mm array", async () => {
    const mm = Array.from({ length: 720 }, (_, i) => i);
    const { rpc, calls } = fakeRpc(ok(stored));
    const sent = await post(createIngestHandler(rpc), sampleBatch({ lines: [{ t: "scan", ms: 1, mm }] }));
    expect(sent.status).toBe(202);
    expect((calls[0]?.args.p_batch as { lines: { mm: number[] }[] }).lines[0]?.mm).toEqual(mm);
  });

  it.each([
    ["d64 too short", { t: "scan", ms: 1, d64: encodeScan(Array(719).fill(1)) }],
    ["d64 too long", { t: "scan", ms: 1, d64: encodeScan(Array(721).fill(1)) }],
    ["d64 not base64", { t: "scan", ms: 1, d64: "!".repeat(1920) }],
    ["d64 not a string", { t: "scan", ms: 1, d64: 5 }],
    ["scan with neither d64 nor mm", { t: "scan", ms: 1 }],
    ["mm with 719 values", { t: "scan", ms: 1, mm: Array(719).fill(1) }],
    ["mm with a non-integer", { t: "scan", ms: 1, mm: [...Array(719).fill(1), 1.5] }],
    ["mm with a negative", { t: "scan", ms: 1, mm: [...Array(719).fill(1), -1] }],
  ])("rejects %s with 400 before the database", async (_name, line) => {
    const { rpc, calls } = fakeRpc(ok(stored));
    const sent = await post(createIngestHandler(rpc), sampleBatch({ lines: [line] }));
    expect(sent.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["no header", {}],
    ["not a Bearer header", { authorization: HUB_TOKEN }],
    ["token under 32 characters", { authorization: "Bearer short" }],
    ["header over 500 characters", { authorization: `Bearer ${"x".repeat(500)}` }],
  ])("answers 401 for %s", async (_name, headers) => {
    const { rpc, calls } = fakeRpc(ok(stored));
    const sent = await post(createIngestHandler(rpc), sampleBatch(), headers);
    expect(sent.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("maps database 28000 to 401", async () => {
    const sent = await post(createIngestHandler(fakeRpc(fail("28000")).rpc), sampleBatch());
    expect(sent.status).toBe(401);
  });

  it("maps database 22023 to 400", async () => {
    const sent = await post(createIngestHandler(fakeRpc(fail("22023")).rpc), sampleBatch());
    expect(sent.status).toBe(400);
  });

  it.each(["PGRST202", "42883"])("maps database %s to 503", async (code) => {
    const sent = await post(createIngestHandler(fakeRpc(fail(code)).rpc), sampleBatch());
    expect(sent.status).toBe(503);
    expect(JSON.stringify(sent.body)).toContain("not set up");
  });

  it("maps any other database error to a generic 500 and logs only the code", async () => {
    const sent = await post(createIngestHandler(fakeRpc(fail("XX000", "internal detail")).rpc), sampleBatch());
    expect(sent.status).toBe(500);
    expect(JSON.stringify(sent.body)).not.toContain("internal detail");
    expect(consoleSpy.text()).toContain("XX000");
  });

  it("answers 413 over 64 kB when re-serialised", async () => {
    const { rpc, calls } = fakeRpc(ok(stored));
    const big = sampleBatch({ lines: [{ t: "status", ms: 1, pad: "x".repeat(65536) }] });
    const sent = await post(createIngestHandler(rpc), big);
    expect(sent.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it("answers 400 for more than 40 lines, before the database", async () => {
    const { rpc, calls } = fakeRpc(ok(stored));
    const lines = Array.from({ length: 41 }, (_, i) => ({ t: "status", ms: i }));
    const sent = await post(createIngestHandler(rpc), sampleBatch({ lines }));
    expect(sent.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("accepts exactly 40 lines", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => ({ t: "status", ms: i }));
    const sent = await post(createIngestHandler(fakeRpc(ok(stored)).rpc), sampleBatch({ lines }));
    expect(sent.status).toBe(202);
  });

  it.each([
    ["v is not 1", { v: 2 }],
    ["boot too short", { boot: "abc" }],
    ["boot with a symbol", { boot: "abcd-efgh" }],
    ["boot too long", { boot: "a".repeat(33) }],
    ["negative seq", { seq: -1 }],
    ["fractional seq", { seq: 1.5 }],
    ["string seq", { seq: "17" }],
    ["missing device", { device: undefined }],
    ["empty lines", { lines: [] }],
    ["lines not an array", { lines: "x" }],
    ["unknown line type", { lines: [{ t: "bogus", ms: 1 }] }],
    ["line without ms", { lines: [{ t: "status" }] }],
    ["negative ms", { lines: [{ t: "status", ms: -1 }] }],
    ["line not an object", { lines: ["status"] }],
  ])("answers 400 when %s", async (_name, over) => {
    const { rpc, calls } = fakeRpc(ok(stored));
    const sent = await post(createIngestHandler(rpc), sampleBatch(over));
    expect(sent.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("answers 400 for a body that is not JSON", async () => {
    const sent = await post(createIngestHandler(fakeRpc(ok(stored)).rpc), "{not json");
    expect(sent.status).toBe(400);
  });

  it("parses a JSON string body", async () => {
    const sent = await post(createIngestHandler(fakeRpc(ok(stored)).rpc), JSON.stringify(sampleBatch()));
    expect(sent.status).toBe(202);
  });

  it.each(["GET", "PUT", "DELETE", "HEAD"])("answers 405 with Allow for %s", async (method) => {
    const sent = await call(createIngestHandler(fakeRpc(ok(stored)).rpc), { method, headers: authHeader(HUB_TOKEN) });
    expect(sent.status).toBe(405);
    expect(sent.headers.allow).toBe("POST");
    expect(sent.headers["cache-control"]).toBe("no-store, max-age=0");
  });

  it("answers 503 when the database environment is missing", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    const sent = await post(createIngestHandler(), sampleBatch());
    expect(sent.status).toBe(503);
    expect(JSON.stringify(sent.body)).toContain("SUPABASE_URL");
  });

  it("never lets the token reach a response or the console", async () => {
    const outputs: string[] = [];
    const variants = [
      fakeRpc(ok(stored)),
      fakeRpc(fail("28000", `Invalid ${HUB_TOKEN}`)),
      fakeRpc(fail("XX000", `Bearer ${HUB_TOKEN} failed`)),
      fakeRpc(fail("22023")),
    ];
    for (const v of variants) outputs.push(JSON.stringify((await post(createIngestHandler(v.rpc), sampleBatch())).body));
    outputs.push(JSON.stringify((await post(createIngestHandler(fakeRpc(ok(stored)).rpc), sampleBatch({ v: 9 }))).body));
    outputs.push(JSON.stringify((await call(createIngestHandler(fakeRpc(ok(stored)).rpc), { method: "GET", headers: authHeader(HUB_TOKEN) })).body));
    for (const out of outputs) expect(out).not.toContain(HUB_TOKEN);
    expect(consoleSpy.text()).not.toContain(HUB_TOKEN);
  });
});
