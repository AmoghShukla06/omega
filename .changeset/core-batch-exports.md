---
"@omega/core": minor
---

Added: remote MCP servers can use a WebSocket transport. `McpRemoteTransport` takes `"websocket"`, `createMcpRemoteClient` returns the new `McpWebSocketClient` for it, and `McpHttpClientOptions.webSocket` takes an `McpWebSocketFactory` for runtimes whose native `WebSocket` cannot send handshake headers. `OmegaMcpServerConfig.cwd` sets the working directory of a `stdio` server.

Added: `syncConfluencePages` syncs a Confluence space into a target you supply (`ConfluenceSyncTarget`), downloading only pages whose version changed and removing pages that left the space. Persist the returned `ConfluenceSyncState` and pass it to the next run. `loadConfluencePages` now returns the named `ConfluenceDocument` type, with the same `pageContent` and `metadata` fields as before.

Added: `isPathInsideRoot`, `isPathStrictlyInsideRoot` and `normalizePathForContainment` compare paths for containment, case-insensitively on Windows and across drive-letter, UNC, extended-length and device spellings. `parseWslUncPath`, `wslWorkspaceForPath`, `toWslPath` and `routeWslProcess` run a process whose working directory is a WSL UNC workspace inside the matching distribution.

Added: plugin manifests can declare prompt commands under `contributes.commands`; `resolveOmegaPluginCommands` resolves them without loading plugin code or starting a process.

Added: `sanitizeUserMessageText`, `sanitizeUserMessageContent` and `sanitizeUserMessages` remove NUL, terminal control and C1 control characters from user message text and replace lone surrogates, keeping tabs and newlines. `formatUserMessageSanitizationNotice` describes what was removed.

Changed: `createMcpRemoteClient` can now return an `McpWebSocketClient`, for `transport: "websocket"` only.

Upgrade: nothing to change for an existing transport. Code that switches over the client `createMcpRemoteClient` returns, or over `McpRemoteTransport`, should handle `McpWebSocketClient` and `"websocket"`.
