"use strict";
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { createServer } = require("../src/server");
const { createJev } = require("../src/jev");
const { Pool } = require("../src/pool");
const { Leaser } = require("../src/lease");
const { Queue } = require("../src/queue");

async function setup(jevOpts) {
  let seen = null;
  const upstream = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      seen = { auth: req.headers.authorization, body: JSON.parse(b) };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ answers: { ok: { type: "boolean", probability: 0.9 } } }));
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const jev = createJev({ url: `http://127.0.0.1:${upstream.address().port}/v1/evaluate`, ...jevOpts });
  const cfg = { backends: { luna: "http://127.0.0.1:1" }, waitTimeoutMs: 50 };
  const pool = new Pool(["luna"], 2);
  const server = createServer({ cfg, pool, leaser: new Leaser(pool), queue: new Queue(":memory:"), drainer: { current: null }, jev });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, seen: () => seen, close: () => { server.close(); upstream.close(); } };
}

const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("/v1/evaluate forwards to Jev with the router's key, bypassing the pool", async () => {
  const s = await setup({ apiKey: "k" });
  const req = { model: "typesafe-ai/jev", state: "x", questions: { ok: { type: "boolean", instructions: "?" } } };
  const r = await post(`${s.base}/v1/evaluate`, req);
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await r.json()).answers.ok.probability, 0.9);
  assert.deepStrictEqual(s.seen(), { auth: "Bearer k", body: req });
  const st = await (await fetch(`${s.base}/status`)).json();
  assert.deepStrictEqual(st.jev, { configured: true, calls: 1, errors: 0, last_error: null });
  s.close();
});

test("/v1/evaluate without a key is 503 and never calls out", async () => {
  const s = await setup({ apiKey: "" });
  const r = await post(`${s.base}/v1/evaluate`, { model: "typesafe-ai/jev" });
  assert.strictEqual(r.status, 503);
  assert.strictEqual((await r.json()).error, "jev_not_configured");
  assert.strictEqual(s.seen(), null);
  s.close();
});

test("unreachable Jev is 502 and recorded in stats", async () => {
  const jev = createJev({ url: "http://127.0.0.1:1/v1/evaluate", apiKey: "k", timeoutMs: 500 });
  const r = await jev.evaluate("{}");
  assert.strictEqual(r.status, 502);
  assert.strictEqual(jev.stats.errors, 1);
});
