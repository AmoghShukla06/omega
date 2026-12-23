# Install the VS Code and Cursor extension
<!-- page: type=meta status=ready -->

The Omega extension adds an Omega chat to the VS Code and Cursor sidebar. It can attach the active file to a message, preview and apply proposed edits as a diff, and ask before a tool runs. It talks to a bundled Omega Agent Client Protocol (ACP) server, so it works in any folder you open.

The extension is not on the VS Code Marketplace or Open VSX yet. Install it from the `.vsix` file attached to each [Omega release](https://github.com/future-agi/omega/releases), or build it from source.

## Before you start

- VS Code 1.90 or later, or a current Cursor.
- Node.js 22 or later on your `PATH`. The bundled ACP server runs with `node`.

## Install from a release

1. Download `omega-vscode-<version>.vsix` from the release you want, for example `https://github.com/future-agi/omega/releases/download/v<version>/omega-vscode-<version>.vsix`.
2. Check it against the release's `SHA256SUMS.txt`: `sha256sum -c SHA256SUMS.txt --ignore-missing`.
3. Install it:
   - VS Code: `code --install-extension omega-vscode-<version>.vsix`
   - Cursor: `cursor --install-extension omega-vscode-<version>.vsix`

   Or, in either editor, open the Command Palette, run **Extensions: Install from VSIX...** and choose the file.
4. Reload the window. An **Omega** icon appears in the Activity Bar, and **Omega: Open Chat** opens the chat.

To update, install the newer `.vsix` the same way. To remove it, uninstall **Omega Agent** from the Extensions view.

## Build from source

From an Omega checkout, after `pnpm install`:

1. Build the extension: `pnpm --filter @omega/core... --sort build`, then `pnpm --dir integrations/vscode run build`.
2. Package it: `cp LICENSE integrations/vscode/LICENSE`, then in `integrations/vscode` run `npx @vscode/vsce@3.2.2 package --no-dependencies --out omega-vscode.vsix`.
3. Install `integrations/vscode/omega-vscode.vsix` as in step 3 above.

## Connect the terminal CLI (`omega ide` and `omega acp`)

The extension starts a workspace loopback bridge and writes `.omega/ide-bridge.json` when a folder opens (disable with `"omega.ideBridge.enabled": false`). From any terminal in that folder:

- `omega ide status` (or `omega ide context [--json]`): read the active file, current selection, and editor diagnostics.
- `omega ide diff --file <path> --proposed <path> [--title <text>]`: open an inline diff preview in VS Code or Cursor via the extension.
- `omega ide connect --port <n> --token <t> [--host <host>] [--editor vscode|cursor|zed]` and `omega ide disconnect`: manage the bridge descriptor explicitly. The host is `127.0.0.1` unless you pass `--host` or set `OMEGA_IDE_HOST`.

To use an editor bridge on another machine, set `OMEGA_IDE_HOST` to that host in the shell you run Omega from, and keep it set for every later command. `--host` alone is refused, and so is a remote host that only the workspace's bridge file names.

Editors with native Agent Client Protocol (ACP) support (Zed, Neovim, JetBrains, Emacs) can spawn Omega's bundled ACP stdio server directly from the `@future-agi/omega` CLI package without the extension by running `omega acp`.

### Connect a JetBrains IDE

JetBrains AI Assistant reads custom ACP agents from `~/.jetbrains/acp.json`. Install the `@future-agi/omega` CLI first, then make sure `omega` is available on the `PATH` inherited by your IDE. Add this entry to `acp.json`:

<!-- include: integrations/acp/jetbrains-acp.json -->
```json
{
  "default_mcp_settings": {},
  "agent_servers": {
    "Omega": {
      "command": "omega",
      "args": ["acp"]
    }
  }
}
```

Open **AI Chat**, choose **Add Custom Agent**, and save the file when JetBrains opens it. Select **Omega** in the agent picker to start an ACP session. The same configuration is available in [`integrations/acp/jetbrains-acp.json`](https://github.com/future-agi/omega/blob/main/integrations/acp/jetbrains-acp.json).

Inside a source checkout (`integrations/acp`), see `omega ide acp [--echo-test]`.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `omega.acp.command` | empty | An executable to start instead of the bundled ACP server. Set it in your user or remote settings. A value in a project's `.vscode/settings.json` is ignored. |
| `omega.acp.args` | `[]` | Arguments for `omega.acp.command`. Set it in the same place. |
| `omega.acp.mode` | `default` | The permission mode for new sessions: `default`, `auto-edit`, `plan`, `read-only` or `full-access`. Set it in your user or remote settings. From a project's `.vscode/settings.json` only `read-only` is used. |
| `omega.telemetry.enabled` | `true` | Anonymous usage analytics and scrubbed crash reports. VS Code's telemetry setting, `OMEGA_TELEMETRY=0` and `DO_NOT_TRACK=1` also turn it off. |
| `omega.ideBridge.enabled` | `true` | The loopback bridge that `omega ide` uses to read the active file and open diff previews. |

A project can make new sessions stricter, not looser: `read-only` in its `.vscode/settings.json` wins over your user setting, and any other value there is ignored. The extension sends the mode to the server it starts:

- **The bundled server** only reads and searches the workspace. `auto-edit` allows nothing more there than `default` does.
- **A server you set in `omega.acp.command`** decides what each mode allows. `auto-edit` asks it to apply file edits in the workspace without asking you first.

The extension's source and tests are in [`integrations/vscode`](../../../integrations/vscode/README.md).

## Next steps

<!-- cards -->
- [Use these docs from a coding agent](coding-agents.md): Point Cursor, VS Code and other agents at the Omega docs.
- [Quickstart](quickstart.md): Your first agent, with no API key.
<!-- /cards -->
