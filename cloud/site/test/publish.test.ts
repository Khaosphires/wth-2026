import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../api/_lib/auth.js";
import { createPublishHandler } from "../api/_lib/handlers.js";
import { authHeader, call, fail, fakeRpc, ok, SERVER_TOKEN, spyConsole } from "./helpers.js";

let consoleSpy: ReturnType<typeof spyConsole>;
beforeEach(() => {
  consoleSpy = spyConsole();
});
afterEach(() => consoleSpy.restore());

const post = (handler: ReturnType<typeof createPublishHandler>, body: unknown, headers: Record<string, string> = authHeader(SERVER_TOKEN)) =>
  call(handler, { method: "POST", headers, body });

const msg = (type: string, ts = 1700000000000) => ({ type, ts, data: 1 });

describe("POST /api/publish", () => {
  it("publishes messages and answers 202", async () => {
    const { rpc, calls } = fakeRpc(ok({ ok: true, stored: 2 }));
    const messages = [msg("room"), msg("person")];
    const sent = await post(createPublishHandler(rpc), { v: 1, messages });
    expect(sent.status).toBe(202);
    expect(sent.body).toEqual({ ok: true, stored: 2 });
    expect(sent.headers["cache-control"]).toBe("no-store, max-age=0");
    expect(calls[0]?.fn).toBe("presense_publish_state");
    expect(calls[0]?.args.p_token_hash).toBe(sha256Hex(SERVER_TOKEN));
    expect(calls[0]?.args.p_messages).toEqual(messages);
  });

  it("accepts the seven types and exactly 7 messages", async () => {
    const types = ["room", "person", "vitals", "alert", "habits", "doors", "health"];
    const sent = await post(createPublishHandler(fakeRpc(ok({ ok: true, stored: 7 })).rpc), { v: 1, messages: types.map((t) => msg(t)) });
    expect(sent.status).toBe(202);
  });

  it.each([
    ["no messages", { v: 1, messages: [] }],
    ["8 messages", { v: 1, messages: Array.from({ length: 8 }, () => msg("room")) }],
    ["messages not an array", { v: 1, messages: msg("room") }],
    ["v is not 1", { v: 2, messages: [msg("room")] }],
    ["missing v", { messages: [msg("room")] }],
    ["unknown type", { v: 1, messages: [msg("weather")] }],
    ["type not a string", { v: 1, messages: [{ type: 5, ts: 1 }] }],
    ["ts not an integer", { v: 1, messages: [{ type: "room", ts: 1.5 }] }],
    ["ts as a string", { v: 1, messages: [{ type: "room", ts: "1" }] }],
    ["missing ts", { v: 1, messages: [{ type: "room" }] }],
    ["message not an object", { v: 1, messages: ["room"] }],
    ["body not an object", [msg("room")]],
  ])("answers 400 when %s, before the database", async (_name, body) => {
    const { rpc, calls } = fakeRpc(ok({}));
    const sent = await post(createPublishHandler(rpc), body);
    expect(sent.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("answers 413 over 256 kB but accepts a body over 64 kB", async () => {
    const { rpc } = fakeRpc(ok({ ok: true, stored: 1 }));
    const handler = createPublishHandler(rpc);
    const medium = await post(handler, { v: 1, messages: [{ type: "room", ts: 1, pad: "x".repeat(100000) }] });
    expect(medium.status).toBe(202);
    const big = await post(handler, { v: 1, messages: [{ type: "room", ts: 1, pad: "x".repeat(262144) }] });
    expect(big.status).toBe(413);
  });

  it("answers 401 without a token and for database 28000", async () => {
    const none = await post(createPublishHandler(fakeRpc(ok({})).rpc), { v: 1, messages: [msg("room")] }, {});
    expect(none.status).toBe(401);
    const wrongKind = await post(createPublishHandler(fakeRpc(fail("28000")).rpc), { v: 1, messages: [msg("room")] });
    expect(wrongKind.status).toBe(401);
  });

  it("maps 22023 to 400, PGRST202 to 503 and others to 500", async () => {
    const body = { v: 1, messages: [msg("room")] };
    expect((await post(createPublishHandler(fakeRpc(fail("22023")).rpc), body)).status).toBe(400);
    expect((await post(createPublishHandler(fakeRpc(fail("PGRST202")).rpc), body)).status).toBe(503);
    expect((await post(createPublishHandler(fakeRpc(fail("XX000")).rpc), body)).status).toBe(500);
  });

  it("answers 405 with Allow for GET", async () => {
    const sent = await call(createPublishHandler(fakeRpc(ok({})).rpc), { method: "GET", headers: authHeader(SERVER_TOKEN) });
    expect(sent.status).toBe(405);
    expect(sent.headers.allow).toBe("POST");
  });

  it("never echoes the token", async () => {
    const results = [
      await post(createPublishHandler(fakeRpc(fail("XX000", `Bearer ${SERVER_TOKEN}`)).rpc), { v: 1, messages: [msg("room")] }),
      await post(createPublishHandler(fakeRpc(fail("28000")).rpc), { v: 1, messages: [msg("room")] }),
      await post(createPublishHandler(fakeRpc(ok({})).rpc), { v: 3 }),
    ];
    for (const r of results) expect(JSON.stringify(r.body)).not.toContain(SERVER_TOKEN);
    expect(consoleSpy.text()).not.toContain(SERVER_TOKEN);
  });
});
