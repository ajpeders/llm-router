"use strict";
const http = require("node:http");
const { proxyStream } = require("./upstream");
const { estimateTokens, pickBackend } = require("./pick");
const { createIdleTracker } = require("./idle");
const { createJev } = require("./jev");
const { resolveAuto } = require("./auto");

function send(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseJson(buf) {
  try { return JSON.parse(buf.toString("utf8") || "null"); } catch { return null; }
}

function createServer({ cfg, pool, leaser, queue, drainer, now = Date.now, idleTracker, jev }) {
  // Interactive-lane idle tracker: batch jobs run through the drainer, never through
  // this server, so they're excluded automatically. A request tagged
  // x-llm-router-batch: 1 is excluded explicitly (used by callers that hit /v1
  // directly for batch-shaped work outside the queue). router.js injects a shared
  // tracker so the drainer can see the same idle state.
  idleTracker ??= createIdleTracker(cfg.idleWindowMs ?? 120000);
  jev ??= createJev({ url: cfg.jevUrl, apiKey: cfg.jevApiKey, model: cfg.jevModel, timeoutMs: cfg.jevTimeoutMs });

  // In-flight background /v1 requests ({backend, model, res}), so an interactive request
  // they block can cut them off.
  const background = new Set();
  const gone = (res) => res.destroyed || !res.socket || res.socket.destroyed;

  // Hold a background request until interactive traffic has been quiet for
  // backgroundHoldoffMs (or it has waited backgroundParkMaxMs). False if the client left.
  async function park(res) {
    const start = now();
    while (!idleTracker.idleFor(now(), cfg.backgroundHoldoffMs ?? 0) && now() - start < (cfg.backgroundParkMaxMs ?? 0)) {
      if (gone(res)) return false;
      await new Promise((r) => setTimeout(r, cfg.parkPollMs ?? 1000));
    }
    return !gone(res);
  }

  // An interactive request that can't get a slot right now is blocked by whatever runs
  // on the backends serving its model: their slots, or (on llama-swap) a model swap that
  // pickBackend only allows on an idle backend. Background work there is dropped — the
  // client retries, and its retry parks. A free slot preempts nothing.
  function preemptBackground(model, needCtx) {
    const r = pickBackend(pool, model, "interactive", { needCtx });
    if (!r.wait) return;
    const serving = new Set([...pool.backends.values()].filter((b) => b.up && b.models.has(model)).map((b) => b.name));
    for (const bg of background) {
      if (!serving.has(bg.backend)) continue;
      background.delete(bg);
      bg.res.destroy();
      console.log(`[llm-router] background ${bg.model} on ${bg.backend} preempted for interactive ${model}`);
    }
  }

  return http.createServer(async (req, res) => {
    try {
      const path = new URL(req.url, "http://router.local").pathname;
      const tier = Object.keys(cfg.backends);
      if (req.method === "GET" && path === "/idle") {
        return send(res, 200, idleTracker.snapshot(now()));
      }
      if (req.method === "GET" && path === "/health") {
        const backends = {};
        for (const b of pool.backends.values()) backends[b.name] = b.models.size;
        return send(res, 200, { ok: true, tier, backends });
      }
      if (req.method === "GET" && path === "/api/models/all") {
        const by_backend = {};
        for (const b of pool.backends.values()) by_backend[b.name] = [...b.models].sort();
        const models = pool.allModels();
        return send(res, 200, { ok: true, tier, total_models: models.length, models, by_backend });
      }
      if (req.method === "GET" && path === "/status") {
        const age = queue.oldestPendingAgeMs(now());
        return send(res, 200, {
          backends: pool.snapshot(),
          queue: { counts: queue.counts(), by_model: queue.pendingByModel(now()), oldest_pending_age_s: age === null ? null : Math.floor(age / 1000) },
          draining: drainer.current,
          batch_paused: drainer.paused ?? false,
          jev: jev.stats,
        });
      }
      if (req.method === "GET" && path === "/v1/models") {
        // context_length is what clients (Hermes) read to size history compression.
        const data = pool.allModels().map((id) => {
          const ctx = pool.maxCtx(id);
          return { id, object: "model", owned_by: "llm-router", ...(ctx ? { context_length: ctx } : {}) };
        });
        if (cfg.autoTiers) data.push({ id: "auto", object: "model", owned_by: "llm-router" });
        return send(res, 200, { object: "list", data });
      }
      if (req.method === "POST" && path === "/jobs") {
        const b = parseJson(await readBody(req));
        const badCallback = b && b.callback !== undefined && b.callback !== null &&
          (typeof b.callback !== "string" || !/^https?:\/\//.test(b.callback));
        const badDedupe = b && b.dedupe_key !== undefined && b.dedupe_key !== null && typeof b.dedupe_key !== "string";
        if (!b || typeof b.model !== "string" || !b.request || typeof b.request !== "object" || badCallback || badDedupe) {
          return send(res, 400, { error: "bad_job", hint: "{model: string, request: object, priority?, callback?, dedupe_key?}" });
        }
        const r = queue.submit(
          { model: b.model, request: b.request, priority: b.priority | 0, callback: b.callback || null, dedupe_key: b.dedupe_key || null },
          now()
        );
        return send(res, 202, r);
      }
      const jobMatch = req.method === "GET" && path.match(/^\/jobs\/([\w-]+)$/);
      if (jobMatch) {
        const job = queue.get(jobMatch[1]);
        return job ? send(res, 200, job) : send(res, 404, { error: "not_found" });
      }
      if (req.method === "POST" && path === "/v1/evaluate") {
        const r = await jev.evaluate(await readBody(req));
        return send(res, r.status, r.json);
      }
      if (path.startsWith("/v1/")) {
        let body = await readBody(req);
        const parsedBody = parseJson(body);
        let model = parsedBody?.model;
        let autoHeader = null;
        if (model === "auto" && cfg.autoTiers) {
          const a = await resolveAuto({ body: parsedBody, tiers: cfg.autoTiers, defaultTier: cfg.autoDefault,
            minP: cfg.autoMinP, jev, maxCtx: (m) => pool.maxCtx(m), timeoutMs: cfg.autoTimeoutMs });
          model = parsedBody.model = a.model;
          body = Buffer.from(JSON.stringify(parsedBody));
          autoHeader = `${a.tier} ${a.why}${a.p === undefined ? "" : ` p=${a.p.toFixed(2)}`}`;
          console.log(`[llm-router] auto -> ${a.tier} (${autoHeader})`);
        }
        // Checked before counting the request as a person: a model-less request (a
        // client's GET /v1/props context probe, sent without its source header) never
        // reaches a backend, so it must not pause or preempt batch.
        if (typeof model !== "string") return send(res, 400, { error: "missing_model" });
        const isBatch = req.headers["x-llm-router-batch"] === "1" ||
          (cfg.backgroundSources ?? []).includes(req.headers["x-llm-router-source"]);
        const needCtx = estimateTokens(parsedBody);
        if (!isBatch) {
          idleTracker.begin();
          idleTracker.markActivity(now());
          // Interactive always wins: stop batch now rather than make this request wait
          // behind a job that can run for up to BATCH_TIMEOUT_MS.
          drainer.preempt?.();
          preemptBackground(model, needCtx);
        } else if (!(await park(res))) {
          return;
        }
        try {
          // Non-streaming requests get no headers from llama-server until generation
          // is fully done, so the interactive first-byte timeout (tuned for a
          // streaming response's first token) is the wrong cap here — use the same
          // long cap batch jobs use for exactly this reason (see cfg.batchTimeoutMs).
          const isStreaming = parsedBody?.stream === true;
          const firstByteTimeoutMs = isStreaming ? cfg.firstByteTimeoutMs : cfg.nonStreamTimeoutMs;
          let backend;
          try {
            // Background takes the batch lane: interactive waiters are served first, and
            // while interactive is active (a park that timed out) one slot stays free.
            backend = isBatch
              ? await leaser.acquire(model, "batch", cfg.waitTimeoutMs,
                { needCtx, interactiveIdle: idleTracker.idleFor(now(), cfg.idleWindowMs ?? 0) })
              : await leaser.acquire(model, "interactive", cfg.waitTimeoutMs, { needCtx });
          } catch (err) {
            if (err.message === "no_backend") {
              // "No up backend serves it" is ambiguous between "this model doesn't
              // exist" and "its backend is just down right now" (or we haven't polled
              // anyone yet). Only call it unknown once we've polled at least once and
              // no backend has ever reported this model.
              if (!pool.polledOnce || pool.knownModels.has(model)) {
                return send(res, 503, { error: "backend_down", model });
              }
              return send(res, 404, { error: "unknown_model", model });
            }
            return send(res, 503, { error: "busy", detail: err.message });
          }
          // req.destroyed is not a useful signal here: an IncomingMessage auto-destroys
          // once its body has been fully read (readBody above), which happens on every
          // normal request, not just an aborted one. The socket is the real signal for
          // "the client is actually gone."
          if (res.destroyed || !res.socket || res.socket.destroyed) {
            leaser.release(backend, model);
            return;
          }
          const bg = isBatch ? { backend, model, res } : null;
          if (bg) background.add(bg);
          try {
            if (autoHeader) res.setHeader("x-llm-router-auto", autoHeader);
            await proxyStream({ req, res, body, baseUrl: cfg.backends[backend], firstByteTimeoutMs, idleTimeoutMs: cfg.idleTimeoutMs });
          } finally {
            if (bg) background.delete(bg);
            leaser.release(backend, model);
          }
          console.log(`[llm-router] ${req.method} ${path} model=${model} -> ${backend}`);
          return;
        } finally {
          if (!isBatch) idleTracker.end();
        }
      }
      return send(res, 404, { error: "not_found", hint: "use /v1 (OpenAI API)" });
    } catch (err) {
      if (!res.headersSent) send(res, 500, { error: "router_error", detail: err.message });
    }
  });
}

module.exports = { createServer };
