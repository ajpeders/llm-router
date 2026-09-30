"use strict";
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { resolveAuto, lastUserText } = require("../src/auto");
const { createServer } = require("../src/server");
const { Pool } = require("../src/pool");
const { Leaser } = require("../src/lease");
const { Queue } = require("../src/queue");

const tiers = { small: { model: "s", when: "quick" }, big: { model: "b", when: "hard" } };
const fakeJev = (choice, p, status = 200) => {
  const calls = [];
  return { model: "jev-latest", calls, evaluate: async (body) => {
    calls.push(JSON.parse(body));
    return { status, json: { answers: { tier: { type: "choice", choice, probabilities: { [choice]: p } } } } };
  } };
};
const args = (jev, extra = {}) => ({ body: { messages: [{ role: "user", content: "hi" }] }, tiers, defaultTier: "big",
  minP: 0.7, jev, maxCtx: () => null, timeoutMs: 100, ...extra });

test("lastUserText takes the latest user turn, string or parts", () => {
  assert.strictEqual(lastUserText({ messages: [{ role: "user", content: "a" }, { role: "assistant", content: "x" },
    { role: "user", content: [{ type: "text", text: "b" }, { type: "image_url" }] }] }), "b");
  assert.strictEqual(lastUserText({}), "");
});

test("confident Jev pick wins; only the last user text is sent", async () => {
  const jev = fakeJev("small", 0.95);
  assert.deepStrictEqual(await resolveAuto(args(jev)), { tier: "small", model: "s", p: 0.95, why: "jev" });
  assert.strictEqual(jev.calls[0].state, "hi");
  assert.deepStrictEqual(jev.calls[0].questions.tier.criteria, { small: "quick", big: "hard" });
});

test("low confidence, Jev error, or bad pick fall back to the default", async () => {
  assert.strictEqual((await resolveAuto(args(fakeJev("small", 0.5)))).tier, "big");
  assert.strictEqual((await resolveAuto(args(fakeJev("small", 0.99, 503)))).why, "jev_503");
  assert.strictEqual((await resolveAuto(args(fakeJev("nope", 0.99)))).tier, "big");
});

test("a tier whose context can't hold the request is never offered", async () => {
  const jev = fakeJev("small", 0.99);
  const r = await resolveAuto(args(jev, { maxCtx: (m) => (m === "s" ? 1 : null) }));
  assert.deepStrictEqual([r.tier, r.why, jev.calls.length], ["big", "only_one_fits", 0]);
});

test("server rewrites model=auto, tags the response, lists auto in /v1/models", async () => {
  const backend = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ served: JSON.parse(b).model }));
    });
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const cfg = { backends: { luna: `http://127.0.0.1:${backend.address().port}` }, waitTimeoutMs: 200,
    firstByteTimeoutMs: 1000, nonStreamTimeoutMs: 1000, idleTimeoutMs: 1000, idleWindowMs: 50,
    autoTiers: tiers, autoDefault: "big", autoMinP: 0.7, autoTimeoutMs: 100 };
  const pool = new Pool(["luna"], 2);
  pool.applyPoll("luna", { models: ["s", "b"], loaded: ["s"], slots: { s: 2, b: 2 } });
  const server = createServer({ cfg, pool, leaser: new Leaser(pool), queue: new Queue(":memory:"),
    drainer: { current: null }, jev: fakeJev("small", 0.9) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }) });
  assert.deepStrictEqual(await r.json(), { served: "s" });
  assert.strictEqual(r.headers.get("x-llm-router-auto"), "small jev p=0.90");
  const ids = (await (await fetch(`${base}/v1/models`)).json()).data.map((m) => m.id);
  assert.ok(ids.includes("auto"));
  server.close(); backend.close();
});
