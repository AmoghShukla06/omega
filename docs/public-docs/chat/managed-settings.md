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
| `hooks` | `object` | Declarative lifecycle hooks (`PreToolUse`, `PostToolUse`, `Stop`, `Notification`) merged ahead of workspace hooks with highest precedence. |
| `tools.deny` | `string[]` | Glob patterns (`toolName` or `toolName:commandPrefix`) unconditionally denied before any mode or approval rule, including `full-access`, and for a tool that never asks, such as `file_read` or a read-only tool of a trusted MCP server. The same rules hold in background lanes and for society members, in a member's own copy of the workspace too. These three lists are read by `omega chat` and `omega society run`, not by `omega web` or `omega code-worker`. A command rule also covers longer commands (`git push` denies `git push --force`). A `path:<glob>` rule matches where a path resolves, so `./build/secrets/x` and `build/x/../secrets/x` count as `build/secrets/x`, and a `file:` URL counts as its path whatever host it names. It also matches paths under the glob, and the directory itself when the last part has a `*`: `build/secrets/*` covers `build/secrets`, and `**/secrets/**` covers every `secrets` directory. A glob that ends in a plain name (`build/**/.env`) covers that name wherever it lies, not the directories above it. A command line is read as the sandbox reads it, with its quotes, globs, `cd` and here-documents, and a path counts beside other text in one word too. A path that is known only when the command runs (`$(…)`, a variable from the environment) is refused, and the refusal says why: name the path in full. The rule does not see a program that finds the file by itself, such as `grep -r token` with no path, or one that is given a parent directory, such as `tar cf - build` or Omega's own `grep` of `build`, so protect a directory rather than one file in it. |
| `tools.ask` | `string[]` | Glob patterns that always require interactive approval, reads included (never auto-approved by `full-access`, `auto-edit`, or saved rules). |
| `tools.allow` | `string[]` | Glob patterns explicitly allowed within sandbox boundaries (never bypasses sandbox denylists or `tools.deny`). A command rule extends only by plain operands: `git push` allows `git push origin main` but asks about `git push --force` or `--receive-pack=…`. An `operation:`, `path:` or `risk:` rule, however spelled (`network`, `*write*`), never pre-approves a command the safety net flags, such as `node -e …` or a redirect into a file. A `path:` allow must cover every operand. |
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
| `models.allowlist` | `string[]` | Glob patterns of allowed model IDs enforced by `/model`, `/getstarted use`, the local-server choice in `omega setup`, and chat startup. A pattern matches the ID alone (`claude-*`) or with its provider: `together/*` and `together:*` cover every Together model. |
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
