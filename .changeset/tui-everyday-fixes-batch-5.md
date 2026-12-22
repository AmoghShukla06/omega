---
"@omega/cli": minor
"@omega/core": minor
"@omega/memory": minor
"@omega/gateway": minor
"@omega/agent-server": minor
---

Added: tool time limits per tool and a hard ceiling. The runtime, app and agent options take `toolTimeoutMsByTool`, `toolMaxTimeoutMs` and `toolMaxTimeoutMsByTool`; `ToolRegistry` takes `toolMaxTimeoutMs`, and one call takes `maxTimeoutMs` and `timeoutSource`. A call stopped by a configured limit names that setting. `omega chat` reads `chat.toolTimeoutMs`, `chat.toolMaxTimeoutMs`, the MCP timeout settings and their flags, and sets no limit when none is configured.

Added: the Telegram poller bounds each poll, retries a refused reply chunk (`retry`), reports a failed delivery (`onDeliveryError`) and reports its health with `getStatus()`. ACP sessions can be forked and rewound. Living-memory reconciliation can be limited to given episodes (`episodeIds`).

Added: `/sessions prune` removes old saved chats, and `--dry-run` shows which. A launch removes none unless you set `OMEGA_CHAT_SESSION_MAX_AGE_DAYS`, `OMEGA_CHAT_SESSION_MAX_COUNT` or `OMEGA_CHAT_SESSION_MAX_BYTES`; it then applies only the limits you set and says how many sessions it removed. A session open in another running chat is not protected.

Fixed: everyday problems in the `omega chat` TUI and CLI: model switches that are session-only, durable input history that respects incognito and deletes the selected entry, a session-picker delete that a held key cannot confirm, an `/ingest` that an incognito chat refuses before it reads the file, routed memory backends that a project can set only under `.omega/`, in a trusted directory and when you set none, and never with an embedder from a cloned repository, a managed task that survives a quiet approval wait, an ACP history that never sends an empty turn, an `omega memory erase` that covers every default store and calls a record verified only when none of them holds its text, and that, like `omega memory delete --erase`, `/forget` and the chat's `forget` tool, also deletes the original PDF, image or recording `/ingest` and `omega memory ingest` saved, or keeps it when another memory may still use it and then reads not verified, and `/failover` listed with the other commands.

Upgrade: a custom `TelegramPoller` implementation must add `getStatus()`, which returns `{ running, consecutiveFailures, lastSuccessfulPollAt? }`. Code that only calls `createTelegramPoller` changes nothing.
