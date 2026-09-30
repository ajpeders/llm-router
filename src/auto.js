"use strict";
const { estimateTokens } = require("./pick");

const STATE_MAX_CHARS = 4000;

// Text of the last user message — all Jev sees. Not the whole conversation:
// less leaves the house, and the latest ask is what decides the tier.
function lastUserText(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== "user") continue;
    const c = msgs[i].content;
    const text = typeof c === "string" ? c
      : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => p.text).join("\n") : "";
    return text.slice(-STATE_MAX_CHARS);
  }
  return "";
}

// Resolve `"model": "auto"` to a concrete model. Jev picks a tier by its
// description; any failure, low confidence, or a pick whose context can't hold
// the request falls back to the default tier. Never throws — routing must not
// depend on a cloud call succeeding.
async function resolveAuto({ body, tiers, defaultTier, minP, jev, maxCtx, timeoutMs }) {
  const need = estimateTokens(body);
  const fits = (t) => { const ctx = maxCtx(tiers[t].model); return !ctx || ctx >= need; };
  const candidates = Object.keys(tiers).filter(fits);
  const fallback = (why) => {
    const t = fits(defaultTier) ? defaultTier : candidates.at(-1) ?? defaultTier;
    return { tier: t, model: tiers[t].model, why };
  };
  if (candidates.length < 2) return fallback("only_one_fits");
  const text = lastUserText(body);
  if (!text) return fallback("no_user_text");

  const criteria = Object.fromEntries(candidates.map((t) => [t, tiers[t].when]));
  const r = await jev.evaluate(JSON.stringify({
    model: jev.model,
    state: text,
    questions: { tier: { type: "choice", instructions: "Which model tier should handle this request?", criteria } },
  }), { timeoutMs });
  const a = r.status === 200 ? r.json?.answers?.tier : null;
  const p = a ? Number(a.probabilities?.[a.choice]) : NaN;
  if (!a || !tiers[a.choice] || !candidates.includes(a.choice)) return fallback(`jev_${r.status}`);
  if (!(p >= minP)) return { ...fallback("low_confidence"), p };
  return { tier: a.choice, model: tiers[a.choice].model, p, why: "jev" };
}

module.exports = { resolveAuto, lastUserText };
