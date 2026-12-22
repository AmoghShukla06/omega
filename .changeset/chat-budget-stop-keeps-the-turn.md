---
"@omega/cli": patch
---

Fixed: when `--max-budget-usd` stops `omega chat --json`, the turn you paid for is no longer lost. A turn the cap cut off gets a record with its text, tool calls and tool results so far, the error and `"stopReason": "budget_limit"`, and it is saved in the session. The `OMEGA_CHAT_BUDGET_EXCEEDED` line now also has `turn`, `stopReason`, `sessionId` and, when the session was saved, a `resume` command, and its `spentUsd` has no rounding noise.

Fixed: with `--json --events`, the stream of a chat stopped by `--max-budget-usd` now always ends with `run.finished`, which has `"stop_reason": "budget_limit"`. When the last turn went over the cap, the stream used to end without `turn.completed` or `run.finished`.

Fixed: when a turn of `omega chat` is interrupted, fails or is stopped by `--max-budget-usd`, its `--json` record and the saved session now leave out text the run had already withdrawn, as `--json --events` does. The turn's earlier replies stay. With `--json --events` they now stay too: in the saved session when the turn fails or `--max-budget-usd` stops it, and in the `output` of `run.finished` when `--max-budget-usd` stops it. The `events` of the record still list that text and the `model.stream.retracted` that withdrew it.
