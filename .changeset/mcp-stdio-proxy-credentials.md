---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: a local MCP server no longer receives proxy credentials from your environment. `McpStdioClient` passed `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` (in upper or lower case) to every stdio server as they were set, so a proxy URL with a user name or password handed those credentials to third-party server code. A proxy variable whose URL has an `@` is now left out; one without passes as before, `NO_PROXY` always passes, and the Windows profile variables are unchanged. A server that needs an authenticated proxy gets it by naming the variable in its `env`. When Omega leaves one out, it prints one stderr line naming the variable and the `env` fix, without printing its value or adding the line to JSON output. The full-screen chat shows it as a notice instead. `McpStdioClientOptions` has a new `onWarning` option that receives the text; stderr then stays empty.
