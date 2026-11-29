import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStateHandler } from "../api/_lib/handlers.js";
import { call, fail, fakeRpc, ok, spyConsole, VIEW_KEY } from "./helpers.js";

const snapshot = {
  messages: [{ type: "room", ts: 1 }],
  updated: { room: 1700000000000 },
  hub_last_seen_ms: 1700000000100,
  publisher_last_seen_ms: null,
  server_time: 1700000000200,
};

let consoleSpy: ReturnType<typeof spyConsole>;
beforeEach(() => {
  consoleSpy = spyConsole();
  vi.stubEnv("PRESENSE_VIEW_KEY", VIEW_KEY);
});
afterEach(() => {
  consoleSpy.restore();
  vi.unstubAllEnvs();
});

describe("GET /api/state", () => {
  it("returns the snapshot with ok:true for the right key in the header", async () => {
    const { rpc, calls } = fakeRpc(ok(snapshot));
    const sent = await call(createStateHandler(rpc), { method: "GET", headers: { "x-presense-key": VIEW_KEY } });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ ...snapshot, ok: true });
    expect(sent.headers["cache-control"]).toBe("no-store, max-age=0");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.fn).toBe("presense_read_state");
  });

  it.each([
    ["query k", { query: { k: VIEW_KEY } }],
    ["query k parsed from the url", { url: `/api/state?k=${VIEW_KEY}` }],
    ["query k alongside a wrong header", { query: { k: VIEW_KEY }, headers: { "x-presense-key": "wrong" } }],
  ])("ignores the key in %s: answers 401 without touching the database", async (_name, init) => {
    const { rpc, calls } = fakeRpc(ok(snapshot));
    const sent = await call(createStateHandler(rpc), { method: "GET", ...init });
    expect(sent.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["a wrong key", { headers: { "x-presense-key": "wrong" } }],
    ["a wrong key of the same length", { headers: { "x-presense-key": "x".repeat(VIEW_KEY.length) } }],
    ["a prefix of the key", { headers: { "x-presense-key": VIEW_KEY.slice(0, -1) } }],
    ["no key", {}],
    ["an empty key", { headers: { "x-presense-key": "" } }],
  ])("answers 401 for %s, without touching the database", async (_name, init) => {
    const { rpc, calls } = fakeRpc(ok(snapshot));
    const sent = await call(createStateHandler(rpc), { method: "GET", ...init });
    expect(sent.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["missing", ""],
    ["31 characters", "k".repeat(31)],
    ["a short value", "tiny-key"],
  ])("answers 503 when PRESENSE_VIEW_KEY is %s, naming only the variable", async (_name, value) => {
    vi.stubEnv("PRESENSE_VIEW_KEY", value);
    const { rpc, calls } = fakeRpc(ok(snapshot));
    // Even the short key itself must not get in.
    const sent = await call(createStateHandler(rpc), { method: "GET", headers: { "x-presense-key": value || VIEW_KEY } });
    expect(sent.status).toBe(503);
    const text = JSON.stringify(sent.body);
    expect(text).toContain("PRESENSE_VIEW_KEY");
    if (value) expect(text).not.toContain(value);
    expect(calls).toHaveLength(0);
  });

  it("accepts a key of exactly 32 characters", async () => {
    const key = "k".repeat(32);
    vi.stubEnv("PRESENSE_VIEW_KEY", key);
    const sent = await call(createStateHandler(fakeRpc(ok(snapshot)).rpc), { method: "GET", headers: { "x-presense-key": key } });
    expect(sent.status).toBe(200);
  });

  it("answers 405 with Allow for POST", async () => {
    const sent = await call(createStateHandler(fakeRpc(ok(snapshot)).rpc), { method: "POST", headers: { "x-presense-key": VIEW_KEY } });
    expect(sent.status).toBe(405);
    expect(sent.headers.allow).toBe("GET");
  });

  it("maps database errors and never echoes the key", async () => {
    const missing = await call(createStateHandler(fakeRpc(fail("PGRST202")).rpc), { method: "GET", headers: { "x-presense-key": VIEW_KEY } });
    expect(missing.status).toBe(503);
    const broken = await call(createStateHandler(fakeRpc(fail("XX000", VIEW_KEY)).rpc), { method: "GET", headers: { "x-presense-key": VIEW_KEY } });
    expect(broken.status).toBe(500);
    const wrong = await call(createStateHandler(fakeRpc(ok(snapshot)).rpc), { method: "GET", headers: { "x-presense-key": "nope" } });
    for (const r of [missing, broken, wrong]) expect(JSON.stringify(r.body)).not.toContain(VIEW_KEY);
  });
});
