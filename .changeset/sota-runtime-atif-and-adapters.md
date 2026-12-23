---
"@omega/core": minor
"@omega/memory": minor
"@omega/cli": minor
---

Added: native ATIF-v1.6 trajectory export (`--atif-path <path>` / `OMEGA_ATIF_PATH`), Chat Completions reasoning capture, `OmegaAppOptions.threadHistoryMode` (`"summary" | "full"`), `normalizeChatToolParameterSchema`, `OMEGA_CHAT_STATE_DIR` opt-in workspace hygiene, POSIX `--` prompt separator, memory answer-time selection resilience and deferred post-selection turn-neighbour expansion, society planner `hasIntegrator` awareness and integrator formatting fidelity, and Apache-2.0 benchmark adapters under `integrations/harbor/`, `integrations/bfcl/`, and `integrations/tau2/`.

Upgrade: `RUNTIME_DEFAULT_RECALL.limit` increases from `10` to `12`, `DEFAULT_MEMORY_SELECTION_TIMEOUT_MS` increases from `5000` to `20000`, and `DEFAULT_MEMORY_SELECTION_MAX_OUTPUT_TOKENS` increases from `2048` to `4096`. Callers relying on the previous literal defaults may pass explicit values.
