"use strict";

// A pending job whose model no backend serves any more would wait forever: the
// drainer only picks models some backend can serve. Once the model has been gone from
// every backend for graceMs (a llama-swap config reload drops models only briefly),
// its pending jobs go dead, so their callback fires and ntfy alerts like any other.
function createReaper({ queue, pool, graceMs, onFinished, now = Date.now }) {
  const goneSince = new Map();
  return {
    async sweep() {
      const t = now();
      const pending = new Set(queue.pendingByModel(Number.MAX_SAFE_INTEGER).map((p) => p.model));
      for (const m of goneSince.keys()) if (!pending.has(m)) goneSince.delete(m);
      const killed = [];
      for (const m of pending) {
        if (!pool.goneEverywhere(m)) { goneSince.delete(m); continue; }
        if (!goneSince.has(m)) { goneSince.set(m, t); continue; }
        if (t - goneSince.get(m) < graceMs) continue;
        goneSince.delete(m);
        for (const job of queue.killPending(m, `model ${m} is no longer served by any backend`, t)) {
          killed.push(job);
          try {
            await onFinished(job);
          } catch (err) {
            console.log(`[llm-router] onFinished for ${job.id} failed: ${err.message}`);
          }
        }
      }
      return killed;
    },
  };
}

module.exports = { createReaper };
