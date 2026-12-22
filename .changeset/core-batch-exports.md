---
"@omega/core": minor
---

Added: remote MCP servers can use a WebSocket transport. `McpRemoteTransport` takes `"websocket"`, `createMcpRemoteClient` returns the new `McpWebSocketClient` for it, and `McpHttpClientOptions.webSocket` takes an `McpWebSocketFactory` for runtimes whose native `WebSocket` cannot send handshake headers. `maxResponseBytes` bounds each WebSocket message as it bounds an HTTP response. `OmegaMcpServerConfig.cwd` sets the working directory of a `stdio` server.

Added: `syncConfluencePages` syncs a Confluence space into a target you supply (`ConfluenceSyncTarget`), downloading only pages whose version changed and removing pages that left the space. Persist the returned `ConfluenceSyncState` and pass it to the next run. `loadConfluencePages` now returns the named `ConfluenceDocument` type, with the same `pageContent` and `metadata` fields as before.

Added: `isPathInsideRoot`, `isPathStrictlyInsideRoot` and `normalizePathForContainment` compare paths for containment, case-insensitively on Windows and across drive-letter, UNC, extended-length and device spellings. `parseWslUncPath`, `wslWorkspaceForPath`, `toWslPath` and `routeWslProcess` run a process whose working directory is a WSL UNC workspace inside the matching distribution.

Added: plugin manifests can declare prompt commands under `contributes.commands`, entries with a `name` and a `prompt`; `resolveOmegaPluginCommands` resolves them without loading plugin code or starting a process. A `commands` list without a `prompt`, such as a list of names, is still recorded as declared and not loaded.

Added: `sanitizeUserMessageText`, `sanitizeUserMessageContent` and `sanitizeUserMessages` remove NUL, terminal control and C1 control characters from user message text and replace lone surrogates, keeping tabs and newlines. `formatUserMessageSanitizationNotice` describes what was removed.

Changed: `createMcpRemoteClient` returns an `McpWebSocketClient` for `transport: "websocket"`, and also when `transport` is omitted and the URL is `ws://` or `wss://`, which before went to the Streamable HTTP client.

Upgrade: `http://` and `https://` URLs behave as before. The declared return type of `createMcpRemoteClient` now includes `McpWebSocketClient`, so TypeScript code that assigns the result to a narrower type, or switches over the client or over `McpRemoteTransport`, should handle `McpWebSocketClient` and `"websocket"`.
