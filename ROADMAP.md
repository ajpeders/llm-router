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

- [ ] **Mac llama-swap backend.** `mac` is already in `BACKENDS_JSON` but has
  no llama-swap set up yet — bring it up so the router has a real second
  backend, not just luna.
- [ ] **Raise luna's `qwen3-coder:30b` to `--parallel 2`.** Currently 1 slot,
  so two concurrent interactive requests serialize (batch no longer needs a
  spare slot — it only runs while interactive is quiet).
- [ ] **Pilot clients**: point watcher, jobsearch, digest, and Hermes at the
  router's `/v1` and `/jobs` instead of hitting a backend directly.
- [ ] **Migrate the remaining Ollama-API consumers** off `/api/generate` /
  `/api/chat` onto `/v1/chat/completions` — the router no longer proxies
  Ollama-native routes.
- [ ] **Traefik repoint of `llm.thelunadog.com`** to this router — blocked on
  lunabot, which still calls `/api/*` (`apps/discordbot/services/llm.py`) and
  needs to move to `/v1` first.

## Older backlog

- [ ] Universalize the README / docs / code for outside users: document setup
  from scratch on generic infrastructure, replace homelab-specific assumptions
  (private hostnames, LAN addresses, personal paths and defaults) with
  env-driven configuration plus examples, and keep the public GitHub mirror
  directly runnable.
