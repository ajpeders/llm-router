# Roadmap

## Done

- [x] Pool router + batch queue (2026-09-26): `/v1/*` interactive proxy with
  per-backend/per-model slot leasing, persistent `/jobs` batch queue drained
  model-at-a-time, `/status`, `/idle`. Deployed with env-driven backends,
  `jobs.db` state, and `bin/monitor` alerting on a down backend or a stale
  queue.

- [x] Interactive preempts batch (2026-09-27): batch pauses while
  interactive `/v1` traffic is active and for `BATCH_HOLDOFF_MS` (10 min)
  after it; running jobs are aborted and requeued without burning an attempt.
  Batch may now use every slot (incl. 1-slot models) while quiet.
- [x] Context-aware routing (2026-09-27): per-backend `n_ctx` discovery,
  requests skip backends too small for them; slot/ctx cache now refreshes
  when a model's llama-swap cmd changes instead of never.
- [x] Jev passthrough (2026-09-29): `POST /v1/evaluate` forwards to TypeSafe's
  Jev (`api.typesafe.ai/v1/systemone`) with the router-held key; first consumer is watcher's
  docker_health tier 0. Inert until `LLM_ROUTER_JEV_API_KEY` is set.
- [x] `"model": "auto"` (2026-09-30): Jev picks small (`qwen3.5:9b`) vs big
  (`qwen3.6:35b-a3b`) per request, default big on any doubt. No client uses it
  yet — point Hermes/rllm at `auto` to try it.

## Next

- [ ] **LR-01 — Set up llama-swap on the Mac backend** (human: needs the Mac host, 3 pts)
  - **Why:** `mac` is already in `BACKENDS_JSON` but has no llama-swap set up yet — the router needs a real second backend, not just luna.
  - **Start here:** `config.yaml` (BACKENDS_JSON), `mac` host, llama-swap install docs.
  - **Do:** Install and configure llama-swap on the Mac host, add its `/v1` endpoint to BACKENDS_JSON, verify the router can route to it.
  - **Done when:** The router lists `mac` as an available backend and can route a test request to it.
- [x] **LR-02 — Raise luna's `qwen3-coder:30b` to `--parallel 2`** (obsolete; replaced by qwen3.6:35b-a3b which already has --parallel 2)
  - **Why:** Currently 1 slot, so two concurrent interactive requests serialize.
  - **Start here:** `config.yaml` (BACKENDS_JSON for luna), llama-swap launch flags.
  - **Do:** Add `--parallel 2` to luna's `qwen3-coder:30b` launch config.
  - **Done when:** Two concurrent interactive requests on luna run in parallel without serializing.
- [ ] **LR-03 — Pilot clients through the router** (ready, 3 pts)
  - **Why:** The router is live but no clients point at it yet — they still hit backends directly.
  - **Start here:** watcher, jobsearch, digest, and Hermes configs (where each points at an Ollama backend).
  - **Do:** Point watcher, jobsearch, digest, and Hermes at the router's `/v1` and `/jobs` endpoints instead of hitting a backend directly.
  - **Done when:** All four clients route through the router and produce identical results to direct-backend calls.
- [ ] **LR-04 — Migrate remaining Ollama-API consumers to `/v1/chat/completions`** (ready, 3 pts)
  - **Why:** The router no longer proxies Ollama-native routes (`/api/generate` / `/api/chat`).
  - **Start here:** All services still calling `/api/*` on Ollama directly.
  - **Do:** Update each consumer to use `/v1/chat/completions` via the router instead of Ollama-native routes.
  - **Done when:** No service in the homelab calls `/api/generate` or `/api/chat` on Ollama directly.
- [ ] **LR-05 — Repoint `llm.thelunadog.com` to the router via Traefik** (blocked: human — needs lunabot migration first)
  - **Why:** `llm.thelunadog.com` still points at luna; the router should serve it, but lunabot (`apps/discordbot/services/llm.py`) still calls `/api/*` and must move to `/v1` first.
  - **Start here:** `apps/discordbot/services/llm.py`, Traefik middleware for `llm.thelunadog.com`.
  - **Do:** After lunabot is migrated (LR-04), update Traefik to route `llm.thelunadog.com` to the router.
  - **Done when:** `llm.thelunadog.com` resolves to the router and lunabot calls work through it.

## Older backlog

- [ ] Universalize the README / docs / code for outside users: document setup
  from scratch on generic infrastructure, replace homelab-specific assumptions
  (private hostnames, LAN addresses, personal paths and defaults) with
  env-driven configuration plus examples, and keep the public GitHub mirror
  directly runnable.
  - Done (2026-10-15): docs describe the project and a generic setup
    (`node router.js` or `docker run`, documentation IPs, no homelab names);
    `BACKENDS_JSON` is required with no LAN default.
  - Left: `docker-compose.yml` is still the author's Traefik deployment
    (Tailscale IP bind, `web` network, `local-only` middleware); no LICENSE
    file yet, so the public mirror isn't formally reusable.
