"use strict";

function int(env, name, def) {
  const v = parseInt(env[name] ?? "", 10);
  return Number.isFinite(v) ? v : def;
}

function loadConfig(env = process.env) {
  let backends;
  try {
    backends = JSON.parse(env.BACKENDS_JSON || "{}");
  } catch {
    throw new Error("BACKENDS_JSON is not valid JSON");
  }
  for (const [name, url] of Object.entries(backends)) {
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new Error(`backend ${name}: bad url`);
  }
  if (Object.keys(backends).length === 0) throw new Error("BACKENDS_JSON has no backends");
  let autoTiers = null;
  if (env.AUTO_TIERS_JSON) {
    try { autoTiers = JSON.parse(env.AUTO_TIERS_JSON); } catch { throw new Error("AUTO_TIERS_JSON is not valid JSON"); }
    for (const [t, v] of Object.entries(autoTiers)) {
      if (typeof v?.model !== "string" || typeof v?.when !== "string") throw new Error(`auto tier ${t}: needs {model, when}`);
    }
  }
  const autoDefault = env.AUTO_DEFAULT || (autoTiers ? Object.keys(autoTiers).at(-1) : "");
  if (autoTiers && !autoTiers[autoDefault]) throw new Error(`AUTO_DEFAULT ${autoDefault} is not a tier`);

  return Object.freeze({
    port: int(env, "PORT", 8080),
    backends,
    pollMs: int(env, "POLL_MS", 10000),
    pollTimeoutMs: int(env, "POLL_TIMEOUT_MS", 4000),
    downAfterFails: int(env, "DOWN_AFTER_FAILS", 3),
    defaultSlots: int(env, "DEFAULT_SLOTS", 2),
    firstByteTimeoutMs: int(env, "FIRST_BYTE_TIMEOUT_MS", 120000),
    idleTimeoutMs: int(env, "IDLE_TIMEOUT_MS", 60000),
    // A non-streaming /v1 request gets no response headers from llama-server
    // until generation is fully done, so the interactive firstByteTimeoutMs
    // (tuned for a streaming first token) is the wrong cap for it. Use the
    // same long cap batch jobs use, for the same reason.
    nonStreamTimeoutMs: int(env, "NONSTREAM_TIMEOUT_MS", 30 * 60000),
    // Quiet window /idle uses to decide the router itself is idle (no in-flight
    // interactive request and no activity for at least this long).
    idleWindowMs: int(env, "IDLE_WINDOW_MS", 120000),
    // A batch reply is non-streaming: the backend sends nothing until the whole
    // answer is ready, so this is the real total cap for a batch job's run.
    batchTimeoutMs: int(env, "BATCH_TIMEOUT_MS", 30 * 60000),
    // Batch is paused while any interactive request is in flight and until this long
    // after the last one, so a coding session isn't interleaved with batch jobs.
    batchHoldoffMs: int(env, "BATCH_HOLDOFF_MS", 10 * 60000),
    // x-llm-router-source values whose /v1 traffic is background work (an agent's
    // own task runner, cron), treated like x-llm-router-batch: 1 — it neither
    // pauses nor preempts batch. Everything else is a person, i.e. interactive.
    backgroundSources: (env.BACKGROUND_SOURCES ?? "kanban,cron").split(",").map((s) => s.trim()).filter(Boolean),
    // Background /v1 requests are parked (held before taking a slot) while any
    // interactive request is in flight and until this long after the last one, so a
    // chat never shares the GPU with — or waits on a model swap for — a coder.
    backgroundHoldoffMs: int(env, "BACKGROUND_HOLDOFF_MS", 5 * 60000),
    // Longest a background request stays parked before it goes anyway (as the lower-
    // priority lane). Keep it under the client's own stall limit — Hermes drops a
    // local stream that sends nothing for 900s.
    backgroundParkMaxMs: int(env, "BACKGROUND_PARK_MAX_MS", 10 * 60000),
    waitTimeoutMs: int(env, "WAIT_TIMEOUT_MS", 600000),
    dbPath: env.DB_PATH || "/data/jobs.db",
    oldestOverrideMs: int(env, "OLDEST_OVERRIDE_MS", 30 * 60000),
    drainMaxMs: int(env, "DRAIN_MAX_MS", 10 * 60000),
    // How long a model must be gone from every backend before its pending jobs go dead.
    unservableGraceMs: int(env, "UNSERVABLE_GRACE_MS", 10 * 60000),
    retryDelaysMs: [30000, 120000, 600000],
    doneRetentionMs: int(env, "DONE_RETENTION_MS", 7 * 86400000),
    ntfyUrl: env.NTFY_URL || "",
    ntfyToken: env.NTFY_TOKEN || "",
    // Jev (TypeSafe decision model) passthrough at /v1/evaluate; off without a key.
    jevUrl: env.JEV_URL || "https://api.typesafe.ai/v1/systemone",
    jevApiKey: env.JEV_API_KEY || "",
    jevTimeoutMs: int(env, "JEV_TIMEOUT_MS", 30000),
    jevModel: env.JEV_MODEL || "jev-latest",
    // `"model": "auto"` on /v1: Jev picks one of these tiers ({name: {model, when}})
    // from the last user message. Unset = auto disabled. Default tier = the last
    // one listed (the strongest, by convention) unless AUTO_DEFAULT names another.
    autoTiers,
    autoDefault,
    autoMinP: Number(env.AUTO_MIN_P ?? 0.7),
    autoTimeoutMs: int(env, "AUTO_TIMEOUT_MS", 3000),
  });
}

module.exports = { loadConfig };
