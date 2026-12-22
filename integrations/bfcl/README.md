# Omega Tool-Contract Runtime (`integrations/bfcl`)

General-purpose Python tool-calling runtime primitives (Apache-2.0) used by the
Omega BFCL `ModelHandler` (`bfcl_eval/model_handler/api_inference/omega.py`) and
usable with any OpenAI-compatible function-calling loop. Offline unit tests are
included; no leaderboard result is claimed here.

## Components

- `OmegaToolContractValidator`: Pre-commit / pre-execution JSON Schema Draft
  2020-12 validator (with a zero-dependency stdlib fallback) and inline
  `[Enum]: ...` extractor that returns model-repairable diagnostics before any
  tool call executes.
- `OmegaAntiThrashGuard`: Blocks identical duplicate failing tool calls within
  unchanged environment state and flags repeated similar failures via token
  Jaccard similarity.
- `OmegaGoalStack`: Tracks deferred multi-turn user goals across turns when a
  tool or parameter becomes available later in a session.
- `OmegaExecutionLedger`: Maintains a compact bounded ledger of recent executed
  tool calls and outcomes for long-horizon sessions.
- `detect_tool_surface`: Classifies declared tool surfaces (`general`,
  `web_search`, `memory_write`, `memory_query`) strictly from OpenAI tool names
  and system-prompt structure, without reading benchmark IDs or categories.
- `OmegaHarnessSession`: Coordinates the single-turn and multi-turn lifecycle
  (contract merge, validation intercepts, error-recovery diagnostics, goal-stack
  carryover, and step-budget synthesis guard).

## Offline Tests

```sh
python3 -m unittest discover -s integrations/bfcl -v
```
