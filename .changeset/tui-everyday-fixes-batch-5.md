---
"@omega/cli": minor
"@omega/core": minor
"@omega/memory": minor
"@omega/gateway": minor
"@omega/agent-server": minor
---

Added: tool time limits per tool and a hard ceiling. The runtime, app and agent options take `toolTimeoutMsByTool`, `toolMaxTimeoutMs` and `toolMaxTimeoutMsByTool`; `ToolRegistry` takes `toolMaxTimeoutMs`, and one call takes `maxTimeoutMs` and `timeoutSource`. A call stopped by a configured limit names that setting. `omega chat` reads `chat.toolTimeoutMs`, `chat.toolMaxTimeoutMs`, the MCP timeout settings and their flags, and sets no limit when none is configured.

Added: the Telegram poller bounds each poll, retries a refused reply chunk (`retry`), reports a failed delivery (`onDeliveryError`) and reports its health with `getStatus()`. ACP sessions can be forked and rewound. Living-memory reconciliation can be limited to given episodes (`episodeIds`).

Fixed: everyday problems in the `omega chat` TUI and CLI: model switches that are session-only, durable input history that respects incognito and deletes the selected entry, a session-picker delete that a held key cannot confirm, routed memory backends that stay inside the workspace and never take an embedder from a cloned repository, a managed task that survives a quiet approval wait, and an ACP history that never sends an empty turn.

Upgrade: a custom `TelegramPoller` implementation must add `getStatus()`, which returns `{ running, consecutiveFailures, lastSuccessfulPollAt? }`. Code that only calls `createTelegramPoller` changes nothing.
