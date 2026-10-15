"use strict";
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { createServer } = require("../src/server");
const { Pool } = require("../src/pool");
const { Leaser } = require("../src/lease");
const { Queue } = require("../src/queue");
const { createIdleTracker: makeIdle } = require("../src/idle");

async function setup() {
  const backend = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ served: JSON.parse(b).model }));
    });
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const cfg = { backends: { luna: `http://127.0.0.1:${backend.address().port}` }, waitTimeoutMs: 200, firstByteTimeoutMs: 1000, nonStreamTimeoutMs: 1000, idleTimeoutMs: 1000, idleWindowMs: 50 };
  const pool = new Pool(["luna"], 2);
  pool.applyPoll("luna", { models: ["m"], loaded: ["m"], slots: { m: 2 } });
  const leaser = new Leaser(pool);
  const queue = new Queue(":memory:");
  const server = createServer({ cfg, pool, leaser, queue, drainer: { current: null }, now: () => 1000 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, pool, close: () => { server.close(); backend.close(); } };
}

const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("interactive proxy routes by model and releases the slot", async () => {
  const s = await setup();
  const r = await post(`${s.base}/v1/chat/completions`, { model: "m", messages: [] });
  assert.deepStrictEqual(await r.json(), { served: "m" });
  assert.strictEqual(s.pool.inflight(s.pool.backends.get("luna"), "m"), 0);
  assert.strictEqual((await post(`${s.base}/v1/chat/completions`, { model: "zzz" })).status, 404);
  assert.strictEqual((await post(`${s.base}/v1/chat/completions`, {})).status, 400);
  s.close();
});

test("jobs API and status", async () => {
  const s = await setup();
  const r = await post(`${s.base}/jobs`, { model: "m", request: { messages: [] }, dedupe_key: "x" });
  assert.strictEqual(r.status, 202);
  const { id } = await r.json();
  assert.strictEqual((await (await fetch(`${s.base}/jobs/${id}`)).json()).status, "pending");
  assert.strictEqual((await fetch(`${s.base}/jobs/nope`)).status, 404);
  assert.strictEqual((await post(`${s.base}/jobs`, { model: "m" })).status, 400);
  assert.strictEqual((await post(`${s.base}/jobs`, { model: "m", request: {}, callback: "ftp://x" })).status, 400);
  assert.strictEqual((await post(`${s.base}/jobs`, { model: "m", request: {}, dedupe_key: 5 })).status, 400);
  const st = await (await fetch(`${s.base}/status`)).json();
  assert.strictEqual(st.queue.counts.pending, 1);
  assert.deepStrictEqual((await (await fetch(`${s.base}/v1/models`)).json()).data.map((m) => m.id), ["m"]);
  assert.strictEqual((await fetch(`${s.base}/api/tags`)).status, 404);
  s.close();
});

test("known model with a down backend is 503, not 404; never-seen model is 404; pre-poll is 503", async () => {
  const cfg = { backends: { luna: "http://127.0.0.1:1" }, waitTimeoutMs: 50, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000 };
  const pool = new Pool(["luna"], 2);
  const leaser = new Leaser(pool);
  const queue = new Queue(":memory:");
  const server = createServer({ cfg, pool, leaser, queue, drainer: { current: null }, now: () => 1000 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Before the first poll, polledOnce is false: anything must be 503, not 404 — the
  // model could well exist, we just haven't asked any backend yet.
  const preFirstPoll = await post(`${base}/v1/chat/completions`, { model: "m" });
  assert.strictEqual(preFirstPoll.status, 503);
  assert.deepStrictEqual(await preFirstPoll.json(), { error: "backend_down", model: "m" });

  // Now poll once (model "m" seen), then take the backend down.
  pool.applyPoll("luna", { models: ["m"], loaded: ["m"], slots: { m: 2 } });
  for (let i = 0; i < 3; i++) pool.applyFailure("luna", 3);
  assert.strictEqual(pool.backends.get("luna").up, false);

  const seenButDown = await post(`${base}/v1/chat/completions`, { model: "m" });
  assert.strictEqual(seenButDown.status, 503);
  assert.deepStrictEqual(await seenButDown.json(), { error: "backend_down", model: "m" });

  const neverSeen = await post(`${base}/v1/chat/completions`, { model: "nope" });
  assert.strictEqual(neverSeen.status, 404);
  assert.deepStrictEqual(await neverSeen.json(), { error: "unknown_model", model: "nope" });

  server.close();
});

test("backend unreachable since restart (never successfully polled): any model is 503, never 404", async () => {
  // Simulates the moment right after a restart when the backend is down: applyFailure
  // fires repeatedly, but applyPoll never has — so knownModels is still empty and we
  // have no real evidence any given model doesn't exist. It must never look "unknown".
  const cfg = { backends: { luna: "http://127.0.0.1:1" }, waitTimeoutMs: 50, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000 };
  const pool = new Pool(["luna"], 2);
  for (let i = 0; i < 3; i++) pool.applyFailure("luna", 3);
  assert.strictEqual(pool.backends.get("luna").up, false);
  assert.strictEqual(pool.polledOnce, false);

  const leaser = new Leaser(pool);
  const queue = new Queue(":memory:");
  const server = createServer({ cfg, pool, leaser, queue, drainer: { current: null }, now: () => 1000 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const r = await post(`${base}/v1/chat/completions`, { model: "anything" });
  assert.strictEqual(r.status, 503);
  assert.deepStrictEqual(await r.json(), { error: "backend_down", model: "anything" });

  server.close();
});

test("/health and /api/models/all carry tier for the CLIs", async () => {
  const s = await setup();
  const health = await (await fetch(`${s.base}/health`)).json();
  assert.deepStrictEqual(health.tier, ["luna"]);
  const all = await (await fetch(`${s.base}/api/models/all`)).json();
  assert.deepStrictEqual(all.tier, ["luna"]);
  s.close();
});

test("client aborts while waiting for a slot: slot isn't leaked, upstream never sees it", async () => {
  let backendHits = 0;
  const backend = http.createServer((req, res) => {
    backendHits += 1;
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ served: JSON.parse(b).model }));
    });
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const cfg = { backends: { luna: `http://127.0.0.1:${backend.address().port}` }, waitTimeoutMs: 5000, firstByteTimeoutMs: 1000, idleTimeoutMs: 1000 };
  const pool = new Pool(["luna"], 1);
  pool.applyPoll("luna", { models: ["m"], loaded: ["m"], slots: { m: 1 } });
  const leaser = new Leaser(pool);
  const queue = new Queue(":memory:");
  const server = createServer({ cfg, pool, leaser, queue, drainer: { current: null }, now: () => 1000 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Fill the only slot directly, bypassing HTTP, so the second request is forced to wait.
  const heldBackend = await leaser.acquire("m", "interactive", 1000);
  assert.strictEqual(pool.inflight(pool.backends.get("luna"), "m"), 1);

  // Second request queues on the leaser (no free slot). Abort the client mid-wait.
  const url = new URL(`${base}/v1/chat/completions`);
  const req2 = http.request({ hostname: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": "application/json" } });
  req2.on("error", () => {}); // expected: destroy() below aborts this connection
  req2.end(JSON.stringify({ model: "m" }));
  await new Promise((r) => setTimeout(r, 50));
  req2.destroy();
  await new Promise((r) => setTimeout(r, 50));

  // Free the held slot: the queued (but now-aborted) waiter is served next and must
  // release immediately instead of reaching the backend.
  leaser.release(heldBackend, "m");
  await new Promise((r) => setTimeout(r, 100));

  assert.strictEqual(pool.inflight(pool.backends.get("luna"), "m"), 0);
  assert.strictEqual(backendHits, 0);

  server.close();
  backend.close();
});

test("/idle: idle when quiet, not idle in flight, batch-tagged excluded, idle returns after the window", async () => {
  let releaseBackend;
  const backend = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      releaseBackend = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ served: JSON.parse(b).model }));
      };
    });
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const cfg = { backends: { luna: `http://127.0.0.1:${backend.address().port}` }, waitTimeoutMs: 1000, firstByteTimeoutMs: 5000, nonStreamTimeoutMs: 5000, idleTimeoutMs: 5000, idleWindowMs: 50 };
  const pool = new Pool(["luna"], 2);
  pool.applyPoll("luna", { models: ["m"], loaded: ["m"], slots: { m: 2 } });
  const leaser = new Leaser(pool);
  const queue = new Queue(":memory:");
  const server = createServer({ cfg, pool, leaser, queue, drainer: { current: null } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Freshly started, no traffic yet: quiet window (activity timestamp 0) is already
  // well past, and nothing is in flight, so idle should read true.
  assert.strictEqual((await (await fetch(`${base}/idle`)).json()).idle, true);

  // Kick off an interactive request but don't let the backend answer yet: while it's
  // in flight, /idle must report not-idle regardless of the quiet window.
  const inflight = post(`${base}/v1/chat/completions`, { model: "m" });
  await new Promise((r) => setTimeout(r, 20));
  const whileInFlight = await (await fetch(`${base}/idle`)).json();
  assert.strictEqual(whileInFlight.idle, false);
  assert.strictEqual(whileInFlight.inFlight, 1);
  releaseBackend();
  await inflight;

  // Right after it finishes, still inside the quiet window.
  const justAfter = await (await fetch(`${base}/idle`)).json();
  assert.strictEqual(justAfter.idle, false);
  assert.strictEqual(justAfter.inFlight, 0);

  // A batch-tagged request must not mark activity or count toward in-flight.
  await new Promise((r) => setTimeout(r, 60)); // clear the quiet window from the prior request
  const batchReq = fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-llm-router-batch": "1" },
    body: JSON.stringify({ model: "m" }),
  });
  await new Promise((r) => setTimeout(r, 20));
  const duringBatch = await (await fetch(`${base}/idle`)).json();
  assert.strictEqual(duringBatch.inFlight, 0);
  assert.strictEqual(duringBatch.idle, true);
  releaseBackend();
  await batchReq;

  // After the quiet window elapses again with nothing in flight, idle returns.
  await new Promise((r) => setTimeout(r, 60));
  const after = await (await fetch(`${base}/idle`)).json();
  assert.strictEqual(after.idle, true);
  assert.strictEqual(after.quietWindowMs, 50);

  server.close();
  backend.close();
});

test("non-streaming request outlives firstByteTimeoutMs by using nonStreamTimeoutMs; streaming still 504s", async () => {
  // A backend that only sends headers after a delay longer than firstByteTimeoutMs
  // but shorter than nonStreamTimeoutMs — simulating a slow non-streaming generation.
  const DELAY_MS = 150;
  const backend = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      setTimeout(() => {
        // The streaming case below deliberately has the client (router->backend leg)
        // give up before this fires, which destroys this socket first — guard the
        // write so that doesn't throw and leave a dangling handle.
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ served: JSON.parse(b).model }));
      }, DELAY_MS);
    });
  });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const cfg = {
    backends: { luna: `http://127.0.0.1:${backend.address().port}` },
    waitTimeoutMs: 1000,
    firstByteTimeoutMs: 50,
    nonStreamTimeoutMs: 1000,
    idleTimeoutMs: 1000,
  };
  const pool = new Pool(["luna"], 2);
  pool.applyPoll("luna", { models: ["m"], loaded: ["m"], slots: { m: 2 } });
  const leaser = new Leaser(pool);
  const queue = new Queue(":memory:");
  const server = createServer({ cfg, pool, leaser, queue, drainer: { current: null }, now: () => 1000 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Non-streaming (no stream:true) survives the slow backend under nonStreamTimeoutMs.
  const nonStreaming = await post(`${base}/v1/chat/completions`, { model: "m" });
  assert.strictEqual(nonStreaming.status, 200);
  assert.deepStrictEqual(await nonStreaming.json(), { served: "m" });

  // Streaming still uses the short firstByteTimeoutMs and 504s against the same delay.
  const streaming = await post(`${base}/v1/chat/completions`, { model: "m", stream: true });
  assert.strictEqual(streaming.status, 504);
  assert.deepStrictEqual(await streaming.json(), { error: "upstream_timeout", detail: "upstream_timeout" });

  // The aborted streaming leg leaves a dead socket open on the backend that never
  // gets a 'close' from the client side — closeAllConnections forces it, same
  // pattern as upstream.test.js's "no first byte -> 504" case.
  server.closeAllConnections(); server.close();
  backend.closeAllConnections(); backend.close();
});

test("a malformed request target (\"//\") is handled, not an unhandled rejection", async () => {
  const s = await setup();
  const url = new URL(s.base);
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: url.hostname, port: url.port, path: "//", method: "GET" }, (res) => {
      res.on("data", () => {});
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
  assert.ok([400, 404, 500].includes(status));
  assert.strictEqual((await fetch(`${s.base}/health`)).status, 200);
  s.close();
});

test("uses an injected idle tracker, so the drainer sees the same interactive traffic", async () => {
  const { createIdleTracker } = require("../src/idle");
  const s = await (async () => {
    const backend = http.createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200); res.end("{}"); }); });
    await new Promise((r) => backend.listen(0, "127.0.0.1", r));
    const cfg = { backends: { luna: `http://127.0.0.1:${backend.address().port}` }, waitTimeoutMs: 200, firstByteTimeoutMs: 1000, nonStreamTimeoutMs: 1000, idleTimeoutMs: 1000, idleWindowMs: 50 };
    const pool = new Pool(["luna"], 2);
    pool.applyPoll("luna", { models: ["m"], loaded: ["m"], slots: { m: 1 } });
    const idleTracker = createIdleTracker(50);
    const server = createServer({ cfg, pool, leaser: new Leaser(pool), queue: new Queue(":memory:"), drainer: { current: null }, now: () => 1000, idleTracker });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return { base: `http://127.0.0.1:${server.address().port}`, idleTracker, close: () => { server.close(); backend.close(); } };
  })();
  assert.strictEqual(s.idleTracker.snapshot(1000).idle, true);
  await post(`${s.base}/v1/chat/completions`, { model: "m", messages: [] });
  assert.strictEqual(s.idleTracker.snapshot(1000).idle, false, "interactive request marked the shared tracker");
  assert.strictEqual(s.idleTracker.snapshot(1100).idle, true);
  s.close();
});

test("an interactive /v1 request preempts batch; a batch-tagged one does not; /status shows the pause", async () => {
  const backend = http.createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); }); });
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const cfg = { backends: { luna: `http://127.0.0.1:${backend.address().port}` }, waitTimeoutMs: 200, firstByteTimeoutMs: 1000, nonStreamTimeoutMs: 1000, idleTimeoutMs: 1000, idleWindowMs: 50, backgroundSources: ["kanban", "cron"] };
  const pool = new Pool(["luna"], 2);
  pool.applyPoll("luna", { models: ["m"], loaded: ["m"], slots: { m: 2 } });
  let preempts = 0;
  const drainer = { current: null, paused: true, preempt: () => { preempts++; } };
  const server = createServer({ cfg, pool, leaser: new Leaser(pool), queue: new Queue(":memory:"), drainer });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", "x-llm-router-batch": "1" }, body: JSON.stringify({ model: "m" }) });
    assert.strictEqual(preempts, 0, "batch-tagged traffic (e.g. Hermes automation) must not pause the queue");
    const asSource = (src) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", "x-llm-router-source": src }, body: JSON.stringify({ model: "m" }) });
    await asSource("kanban");
    assert.strictEqual(preempts, 0, "a listed background source (Hermes kanban worker) must not pause the queue");
    await fetch(`${base}/v1/props`);
    assert.strictEqual(preempts, 0, "a model-less probe (Hermes context detection) is not a person");
    await asSource("${HERMES_SESSION_SOURCE}"); // Hermes chat: env var unset, placeholder sent verbatim
    assert.strictEqual(preempts, 1, "an unlisted source is a person");
    await post(`${base}/v1/chat/completions`, { model: "m" });
    assert.strictEqual(preempts, 2);
    assert.strictEqual((await (await fetch(`${base}/status`)).json()).batch_paused, true);
  } finally {
    server.close();
    backend.close();
  }
});

test("a request too big for one backend's context is routed to the one that can hold it", async () => {
  const mk = async (tag) => {
    const s = http.createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ tag })); }); });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    return s;
  };
  const big = await mk("big"), small = await mk("small");
  const cfg = { backends: { big: `http://127.0.0.1:${big.address().port}`, small: `http://127.0.0.1:${small.address().port}` }, waitTimeoutMs: 200, firstByteTimeoutMs: 1000, nonStreamTimeoutMs: 1000, idleTimeoutMs: 1000, idleWindowMs: 50 };
  const pool = new Pool(["big", "small"], 2);
  pool.applyPoll("big", { models: ["m"], loaded: ["m"], slots: { m: 1 }, ctx: { m: 98304 } });
  pool.applyPoll("small", { models: ["m"], loaded: ["m"], slots: { m: 4 }, ctx: { m: 1000 } });
  const server = createServer({ cfg, pool, leaser: new Leaser(pool), queue: new Queue(":memory:"), drainer: { current: null } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepStrictEqual(await (await post(`${base}/v1/chat/completions`, { model: "m", messages: [{ role: "user", content: "hi" }] })).json(), { tag: "small" });
    const long = "x".repeat(20000);
    assert.deepStrictEqual(await (await post(`${base}/v1/chat/completions`, { model: "m", messages: [{ role: "user", content: long }] })).json(), { tag: "big" });
  } finally {
    server.close(); big.close(); small.close();
  }
});

// Background (kanban/cron) /v1 traffic yields to people: parked while a chat is active,
// and cut off when it blocks one.
async function bgSetup(handler, models, extraCfg = {}) {
  const backend = http.createServer(handler);
  await new Promise((r) => backend.listen(0, "127.0.0.1", r));
  const cfg = { backends: { luna: `http://127.0.0.1:${backend.address().port}` }, waitTimeoutMs: 2000, firstByteTimeoutMs: 2000,
    nonStreamTimeoutMs: 2000, idleTimeoutMs: 2000, idleWindowMs: 50, backgroundSources: ["kanban"], parkPollMs: 10, ...extraCfg };
  const pool = new Pool(["luna"], 2);
  pool.applyPoll("luna", models);
  const idleTracker = makeIdle(50);
  const server = createServer({ cfg, pool, leaser: new Leaser(pool), queue: new Queue(":memory:"), drainer: { current: null }, idleTracker });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (model, source) => fetch(`${base}/v1/chat/completions`, { method: "POST",
    headers: { "content-type": "application/json", ...(source ? { "x-llm-router-source": source } : {}) }, body: JSON.stringify({ model }) });
  return { idleTracker, call, close: () => { server.close(); backend.closeAllConnections(); backend.close(); } };
}

test("a background request is parked while a chat is active and runs after the holdoff", async () => {
  let hits = 0;
  const s = await bgSetup((req, res) => { hits++; req.resume(); req.on("end", () => { res.writeHead(200); res.end("{}"); }); },
    { models: ["m"], loaded: ["m"], slots: { m: 2 } }, { backgroundHoldoffMs: 150, backgroundParkMaxMs: 5000 });
  try {
    s.idleTracker.begin(); // a chat in flight
    const t0 = Date.now();
    const bg = s.call("m", "kanban");
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(hits, 0, "parked while the chat is in flight");
    s.idleTracker.end();
    s.idleTracker.markActivity(Date.now());
    assert.strictEqual((await bg).status, 200);
    assert.strictEqual(hits, 1);
    assert.ok(Date.now() - t0 >= 250, "waited out the holdoff after the chat ended");
  } finally {
    s.close();
  }
});

test("a parked background request goes anyway after backgroundParkMaxMs", async () => {
  const s = await bgSetup((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200); res.end("{}"); }); },
    { models: ["m"], loaded: ["m"], slots: { m: 2 } }, { backgroundHoldoffMs: 60000, backgroundParkMaxMs: 100 });
  try {
    s.idleTracker.begin();
    assert.strictEqual((await s.call("m", "kanban")).status, 200);
  } finally {
    s.idleTracker.end();
    s.close();
  }
});

test("a chat blocked by background work preempts it; one with a free slot does not", async () => {
  // "code" hangs until the client drops; "chat" answers. luna has "code" loaded, so
  // "chat" needs a swap, which only happens on an idle backend.
  const open = [];
  const s = await bgSetup((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      if (JSON.parse(b).model === "code") { open.push(res); return; }
      res.writeHead(200); res.end('{"ok":true}');
    });
  }, { models: ["code", "chat"], loaded: ["code"], slots: { code: 2 } }, { backgroundHoldoffMs: 0, backgroundParkMaxMs: 0 });
  try {
    const bg1 = s.call("code", "kanban").then((r) => r.text()).then(() => "done", () => "dropped");
    while (open.length < 1) await new Promise((r) => setTimeout(r, 5));
    // Same model with a free slot: shares, nothing preempted.
    const shareRes = s.call("code");
    while (open.length < 2) await new Promise((r) => setTimeout(r, 5));
    open[1].writeHead(200); open[1].end("{}");
    assert.strictEqual((await shareRes).status, 200);
    // A different model: blocked by the in-flight coder, which is cut off.
    const chat = await s.call("chat");
    assert.strictEqual(chat.status, 200);
    assert.deepStrictEqual(await chat.json(), { ok: true });
    assert.strictEqual(await bg1, "dropped");
  } finally {
    s.close();
  }
});
