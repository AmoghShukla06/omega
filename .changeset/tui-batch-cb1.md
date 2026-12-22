---
"@omega/core": minor
"@omega/cli": minor
---

Added: everyday-use features for `omega chat`, plugins, hooks, skills, MCP and background lanes.

- `omega plugins add` installs Claude Code, Codex and Gemini CLI plugins and grades their compatibility. `omega plugins new` and `omega plugins validate` scaffold and check a plugin, and `omega chat --plugin-dir <dir>` loads one for a single session. Enabling a plugin asks once for its settings; secrets go to a private file in the Omega home, bound to the plugin id and its folder.
- A plugin's local MCP server starts in the sandbox: it writes only to its own folder and has no network unless its manifest lists hosts under `network`. `"confine": false` asks to run it without those limits. Chat asks you once, with No as the default, before it starts such a server or any plugin server on a computer that cannot limit it; either answer is remembered, a changed plugin is asked about again, and a run with nobody to ask does not start it. `omega plugins enable <id> --unconfined` answers in advance. The install preview shows each server's sandbox, and a failed start or call names the plugin and what to change.
- `/hooks` lists the configured hooks, `omega hooks add` adds one, `omega hooks test` runs it, and `omega hooks import` converts Claude Code hooks after showing every command, with hidden characters made visible. Hook payloads also carry the Claude Code field names.
- `/config why <key>` names the flag, variable or file that set a value. Settings can be reset all at once or per project, and a reset can be undone; user settings come back only for a reset made on the same machine.
- `omega receipt create` writes an Ed25519-signed in-toto receipt of the session's changed files and evidence, and `omega receipt verify` checks it. A signing key file that cannot be read is reported and never replaced.
- A changed MCP tool description, title, schema or annotation is held back until `/mcp trust`. `omega skill lock` records project skills in `skills-lock.json`, and a changed locked skill is held back.
- After a turn has read untrusted content and sensitive data (a `.env` file, a home credential store, or output the secret screen redacted), every shell call, network tool, MCP tool and background lane launch in that turn asks first, and remembered approvals are not reused for it. Where nobody can answer, such a call is refused.
- `coder --tries N` runs up to three background attempts, verifies each with the project's test command in a confined shell with no network and without the host's provider keys, and keeps the best. A host that cannot confine the check or cut its network fails it closed and says how to fix that. The tray and terminal title count lanes that need you, chat lists still-running lanes on exit, and `/goal` stops early on a stall.
- Opted-in chats (`OMEGA_SESSION_MESSAGING=1`) in one workspace can be inspected and messaged with `omega sessions inspect` and `omega sessions message`. Custom colour themes load from the user's folder and from enabled plugins.

Added: `@omega/core` exports `signOmegaSessionReceipt` and `verifyOmegaSessionReceipt`, `LocalSandbox.spawn` for long-lived confined children, `McpStdioClient` `spawn`/`dispose` options, and the plugin manifest's `network` and `confine` server fields.

Upgrade: an installed plugin whose local MCP server uses the network, or writes a file outside its own folder, needs `"network": ["<host>"]` or `"confine": false` for that server in its manifest, then `omega plugins add` again. For a server with `"confine": false`, and on a computer that cannot make the sandbox (Windows, or Ubuntu with unprivileged user namespaces off), answer the question chat asks, or run `omega plugins enable <id> --unconfined` before a run where nobody can answer.
