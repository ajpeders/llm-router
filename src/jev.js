"use strict";

// Passthrough for TypeSafe's Jev decision model (POST /v1/evaluate). Jev is a
// cloud API, not a pool backend: no slots, no model loading, ~100ms per call —
// so it bypasses the leaser and queue entirely. The router holds the key so
// callers on the LAN never need it.
function createJev({ url, apiKey, model = "jev-latest", timeoutMs = 30000, fetchImpl = fetch }) {
  const stats = { configured: Boolean(apiKey), calls: 0, errors: 0, last_error: null };

  async function evaluate(body, { timeoutMs: callTimeoutMs = timeoutMs } = {}) {
    if (!apiKey) return { status: 503, json: { error: "jev_not_configured", hint: "set JEV_API_KEY" } };
    stats.calls++;
    try {
      const r = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body,
        signal: AbortSignal.timeout(callTimeoutMs),
      });
      const text = await r.text();
      if (!r.ok) {
        stats.errors++;
        stats.last_error = `HTTP ${r.status}`;
      }
      let json;
      try { json = JSON.parse(text); } catch { json = { error: "jev_bad_response", detail: text.slice(0, 500) }; }
      return { status: r.status, json };
    } catch (err) {
      stats.errors++;
      stats.last_error = err.message;
      return { status: 502, json: { error: "jev_unreachable", detail: err.message } };
    }
  }

  return { evaluate, stats, model };
}

module.exports = { createJev };
