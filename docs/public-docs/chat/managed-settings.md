# Managed settings and permission profiles
<!-- page: type=reference status=ready applies-to=cli,chat -->

Enterprise administrators can enforce organization-wide security boundaries across `omega chat`, `omega login`, hooks, tools, MCP servers, models, and sandboxes using a read-only managed settings file. Managed settings always take precedence over user config, project config, and CLI flags.

<!-- glance -->
- **Commands:** `omega chat --permission-profile <name>`, `/permission-profile list|show|use <name>`, `omega chat --sandbox-network <mode>`
- **Evidence:** unit and integration tests verify every managed key, lock, and profile transition
- **Run it:** `pnpm --filter @omega/cli exec vitest run src/chat/managed-settings-and-profiles.test.ts`
<!-- /glance -->

## When to use

- Lock down `full-access` (bypass) or `auto-edit` modes across engineering workstations.
- Restrict which model providers, login methods, organizations, models, MCP servers, or lifecycle hooks developers can use.
- Enforce Linux Landlock or macOS Seatbelt shell confinement and chat network policies (`off`/`none`, `allowlist`/`egress`, `full`).
- Publish reusable named permission profiles selectable at launch or inside a chat session.

## Managed settings file locations

Omega always loads the OS system managed settings file first; user environment variables cannot disable or weaken it. If a present system managed settings file is unreadable or malformed, Omega fails closed and refuses launch.

| Platform / overlay | Path |
| --- | --- |
| Linux (system) | `/etc/omega/managed-settings.json` |
| macOS (system) | `/Library/Application Support/Omega/managed-settings.json` |
| Windows (system) | `%ProgramData%\Omega\managed-settings.json` |
| Additive root-owned admin overlay (POSIX `uid=0`, non-group/world-writable only) | `$OMEGA_MANAGED_SETTINGS_PATH` |

User config (`~/.omega/config.json`), project config (`.omega/chat.config.json`), user environment variables, and CLI flags cannot weaken or override any restriction defined in the system `managed-settings.json`.

## Managed settings reference

Every supported top-level key in `managed-settings.json`:

| Key | Type | Effect |
| --- | --- | --- |
| `disableHooks` | `boolean` | When `true`, disables all lifecycle hooks (workspace and managed). |
| `allowManagedHooksOnly` | `boolean` | When `true`, ignores `.omega/hooks.json` in repositories and runs only hooks defined under managed `hooks`. |
| `hooks` | `object` | Declarative lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `FileChanged`, `Stop`, `Notification`) merged ahead of workspace hooks with highest precedence. |
| `tools.deny` | `string[]` | Glob patterns (`toolName` or `toolName:commandPrefix`) unconditionally denied before any mode or approval rule, including `full-access`. |
| `tools.ask` | `string[]` | Glob patterns that always require interactive approval (never auto-approved by `full-access`, `auto-edit`, or saved rules). |
| `tools.allow` | `string[]` | Glob patterns (`toolName` or `toolName:command`) that skip the approval card for ordinary calls in a trusted directory. See [What `tools.allow` covers](#what-toolsallow-covers). It never bypasses `tools.deny`, `tools.ask`, plan mode or the sandbox denylist, and an overlay cannot add one to a system file. |
| `mcp.allowlist` | `string[]` | Glob patterns of permitted MCP server names. When set, any non-matching server is blocked before spawning or connecting. |
| `mcp.denylist` | `string[]` | Glob patterns of forbidden MCP server names (takes precedence over `mcp.allowlist`). |
| `mcp.allowedTransports` | `("stdio" \| "http" \| "sse")[]` | Restricts permitted MCP transport types (for example, `["http"]` blocks local `stdio` MCP servers). |
| `mcp.allowManagedOnly` | `boolean` | When `true`, ignores user and project MCP servers and allows only `mcp.servers`. |
| `mcp.servers` | `object[]` | Managed MCP server definitions enforced by the organization. |
| `auth.forceLoginMethod` | `"api-key" \| "oauth-browser" \| "oauth-device" \| "gateway" \| "custom"` | Requires a single login method across `omega login`, `/login`, and chat startup. |
| `auth.allowedLoginMethods` (alias `auth.allowedMethods`) | `string[]` | Allowlist of permitted login methods. |
| `auth.forceOrgId` | `string` | Requires a specific organization ID (`--org` or `OMEGA_ORG_ID`). |
| `auth.allowedOrgIds` (alias `auth.allowedOrgs`) | `string[]` | Allowlist of permitted organization IDs. |
| `auth.allowedProviders` | `string[]` | Allowlist of permitted provider/backend IDs (for example `["future-agi", "anthropic"]`). |
| `models.allowlist` | `string[]` | Glob patterns of allowed model IDs, enforced by chat (startup, `/model`, `/getstarted use`), by the local-server choice in `omega setup`, and by the commands that call a model themselves, such as `omega run`, `omega society run`, `omega mcp serve`, `omega web`, `omega eval` and `omega code-worker`. A refused command exits with code 2 and sends nothing. A pattern matches the ID alone (`claude-*`) or with its provider, by any of the provider's names: `google/*`, `google:*` and `gemini:*` cover every Google model. |
| `models.denylist` | `string[]` | Glob patterns of blocked model IDs, written the same way (takes precedence over `models.allowlist`). |
| `models.defaultModel` | `string` | Default model policy hint for managed sessions. |
| `modes.disableBypassMode` (alias `modes.disableFullAccessMode`) | `boolean` | Blocks `full-access` mode at launch (`--full-access`, `--yolo`, `--dangerously-allow-all-tools`), via `/permission-profile`, and in the approval gate. |
| `modes.disableAutoMode` (alias `modes.disableAutoEditMode`) | `boolean` | Blocks `auto-edit` mode at launch, via `/permission-profile`, and in the approval gate. |
| `modes.allowedModes` | `("default" \| "auto-edit" \| "plan" \| "full-access")[]` | Explicit allowlist of permitted chat permission modes. |
| `modes.defaultMode` | `string` | Default permission mode when no override is requested. |
| `modes.defaultProfile` / `defaultPermissionProfile` | `string` | Default named permission profile applied at chat startup. |
| `sandbox.confineShell` | `"auto" \| "required" \| "off"` | Enforces shell write confinement mode (`required` refuses unconfined commands). |
| `sandbox.network` | `"full" \| "egress" \| "none"` | Enforces chat shell network policy (`off`/`none`, `allowlist`/`egress`, or `full`). |
| `sandbox.egressAllowlist` | `string[]` | Allowed hostnames, wildcards, or CIDRs when `sandbox.network` is `egress`. |
| `permissionProfiles` | `Record<string, object>` | Named reusable permission profiles (`mode`, `description`, `sandboxNetwork`, `egressAllowlist`, `tools`) that override user/project profiles of the same name. |
| `telemetry.enabled` | `boolean` | When `false`, disables CLI/TUI product analytics and crash reporting across the host, even for users who ran `omega telemetry on`. `true` changes nothing: telemetry is on by default, and a user's own off control still wins. |
| `telemetry.posthogHost` | `string` | Self-hosted PostHog ingestion host override. |

## What `tools.allow` covers

In a trusted directory, a matching `tools.allow` rule runs a call without a card in two cases. Every other call asks as it would without the rule.

- **A command of moderate risk**, such as a package install. Every command in the line must be covered: with `"shell:npm install*"`, `npm install lodash` runs, and `npm install lodash && npm publish` asks. A rule that names only the tool (`"shell"`) covers all its commands. `shell` and `terminal_exec` are separate tools, so name the one your sessions use, and the command is matched with its case.
- **A read-only tool defined in code** whose only reason to ask is its declared `high` risk. The rule must name the tool, not its arguments. A tool whose own policy is to ask on every call still asks, and so does an operation imported from OpenAPI, because it reaches the network.

A command still asks when it is rated high or critical risk, is given standard input by the call or by `<`, runs inline code, or writes a file through a redirect or a program such as `cp` or `tee`. A download is different: a rule that covers `curl` or `wget` also covers the file it saves in the workspace.

A command also asks when:

- A word in it leads outside the workspace, or could: `..`, a home folder, an absolute path or a link to another folder, on its own or inside a word such as `file:../lib`. This includes the program itself, so write `npm`, not `/usr/bin/npm`.
- A word in it names a [protected path](sandbox-and-safety.md) (`.git`, `.env`, `.ssh`, `secrets` or `.omega`, in any folder), also inside a longer word, through a link, or in the address of a download.
- It changes the folder without naming one: `cd` alone, `cd -` or `popd`. `cd packages/web && npm install` is followed, when a rule covers `cd` too.
- It takes file names or arguments from somewhere the line does not show: `xargs`, `find -exec`, a `curl` config file (`-K`), a `wget` list (`-i`) or recursive download, or a name the server sends (`curl -J`).
- A `tools.ask` or `tools.deny` rule matches a command anywhere in the line, including one that another program starts, as in `timeout 5 curl`. Rules compare text, so a rule for `npm install` does not match `npm i`.
- The line uses variables, substitutions, escapes, assignments or a word that reads like one (`'pkg[extra]'`, `foo==1.0`, `curl -d a=b`), a `%` outside an `https://` address, unquoted `*`, `?`, `[ ]` or `{ }`, or a quoted word with a space in it, or is longer than 2,000 characters.
- It is a `git` command that uses the network, such as `git clone`, or a `curl` call with an upload option such as `-d`, `-F` or `-T`.
- The shell is not confined, because the host cannot do it or `sandbox.confineShell` is `off`.

A rule covers more than the line shows:

- The files a command names are not opened, and what a program does on its own is not checked: a package's install script, the project's `package.json` or requirements file, or the program's own settings such as `.npmrc`.
- `npm install *` also covers `npm install -g` and options such as `--script-shell=./x`. `curl *` also covers saving over a workspace file such as `package.json` or `AGENTS.md`. Put what you do not want in `tools.ask` or `tools.deny`.

File writes and deletes, web fetches and MCP tools keep their own cards. Once a run has read a tool result flagged for prompt injection, no `tools.allow` rule applies for the rest of that run.

A permission profile's `tools.allow` never skips a card. Its `tools.ask` and `tools.deny` still apply.

## Example `managed-settings.json`

<!-- include: examples/docs/chat/ch2/config/managed-settings.json -->
```json
{
  "allowManagedHooksOnly": true,
  "tools": {
    "deny": ["terminal_exec:curl*", "terminal_exec:wget*"],
    "ask": ["web_fetch"]
  },
  "mcp": {
    "allowlist": ["corp-*"],
    "allowedTransports": ["http"]
  },
  "auth": {
    "allowedLoginMethods": ["gateway", "oauth-browser"],
    "allowedProviders": ["future-agi", "anthropic"],
    "allowedOrgIds": ["org-acme"]
  },
  "models": {
    "allowlist": ["anthropic:claude-sonnet-4-6"],
    "denylist": ["openai:gpt-4o-mini"]
  },
  "modes": {
    "disableBypassMode": true,
    "allowedModes": ["default", "plan", "auto-edit"]
  },
  "sandbox": {
    "confineShell": "required",
    "network": "egress",
    "egressAllowlist": ["api.anthropic.com", "github.com"]
  },
  "permissionProfiles": {
    "corp-review": {
      "description": "Read-only code review with network disabled",
      "mode": "plan",
      "sandboxNetwork": "none",
      "tools": { "deny": ["terminal_exec"] }
    }
  },
  "telemetry": {
    "enabled": false
  }
}
```

## Reusable named permission profiles

Permission profiles bundle a permission mode (`default`, `auto-edit`, `plan`, or `full-access`), optional tool rules, and optional sandbox network settings under a reusable name.

Resolution precedence (highest first):

1. Managed profiles in `managed-settings.json` (`permissionProfiles`)
2. Project profiles in `<workspace>/.omega/permission-profiles.json`
3. User profiles in `~/.omega/permission-profiles.json`
4. Built-in profiles: `readonly`, `safe-dev`, `auto-edit`, `ci-strict`, `full-access`

Select a profile at launch or switch mid-session:

<!-- verified-by: packages/cli/src/chat/managed-settings-and-profiles.test.ts -->
```bash
omega chat --permission-profile corp-review
omega chat --sandbox-network allowlist --sandbox-egress-allowlist api.github.com,registry.npmjs.org
```

Inside chat:

- `/permission-profile list` — list available profiles and whether managed locks permit each mode.
- `/permission-profile show <name>` — inspect mode, tool rules, and sandbox network policy.
- `/permission-profile use <name>` — switch active profile immediately (refused if blocked by managed mode locks).

## Related pages

- [Sandbox and safety](sandbox-and-safety.md)
- [Approvals and safety](approvals-and-safety.md)
- [Telemetry and crash reporting](telemetry.md)
