# omega auth
<!-- page: type=reference status=ready applies-to=cli -->

`omega auth` manages two credential files, both mode `0600` inside a `0700` directory: `~/.omega/connect.json` for Connect vendor credentials (`login`, `status`, `logout`), and `~/.omega/auth.json` for the Future AGI AI Gateway session and the multi-provider keyring (`list`, `providers`, `switch`, `remove`, `refresh`). `$OMEGA_HOME` moves both. `$OMEGA_PROFILE` selects a separate `connect.json` for each profile (`~/.omega/profiles/<name>/connect.json`), but every profile shares the one `auth.json`. Every secret is redacted before display. For the top-level shorthand entry point, see [`omega login`](login.md). For provider tables and TUI `/login` details, see [Set up and log in](../../chat/setup-and-login.md).

## Synopsis

<!-- verified-by: packages/cli/src/connect/oauth-providers.test.ts -->
```text
omega auth login [--<vendor> | <vendor>] [--api-key] [--key <value>] [--yes]
omega auth login [--<vendor> | <vendor>] --oauth [--device | --headless | --browser] [--enterprise-url <url>] [--client-id <id>] [--accept-subscription-terms]
omega auth login --anthropic --reuse
omega auth login --openai --reuse [--accept-subscription-terms]
omega auth status [--json]
omega auth logout [--<vendor> | <vendor>] [--yes]
omega auth logout --claude-token [--yes]
omega auth list [--json]
omega auth providers [--json]
omega auth switch <provider> [--json]
omega auth remove <provider> [--json]
omega auth refresh <provider> [--json]
omega auth --help
```

## Subcommands

### `omega auth login`

Authenticates a vendor and persists its credential in `~/.omega/connect.json` (mode `0600`). If no vendor is specified, the vendor defaults to `anthropic`. An unknown vendor name is refused immediately with exit code `2` before touching the store.

#### API-key mode (default)

Stores a vendor API key:

- Pass `--key <value>` for non-interactive use, or omit it in a terminal to paste the key into a masked prompt.
- Checks the key with one authenticated `GET` to the vendor, when the vendor has a hosted endpoint for it. A key the vendor answers with `401` is not stored (exit `1`); after any other failed check the key is stored and reported as unverified. `OMEGA_OFFLINE=1` skips the request.
- Prints the redacted preview (`secret(<vendor>-apiKey:…<last4>)`) and default model.

#### OAuth / subscription mode (`--oauth`)

Signs in to any of the 16 vendors in `CONNECT_OAUTH_PROVIDERS` and stores the credential in `~/.omega/connect.json` (mode `0600`). Most use OAuth 2.0 PKCE S256 with a browser loopback, a device code, or a pasted code; the list names each vendor's flow:

- `anthropic` — Anthropic Claude Pro/Max native subscription OAuth PKCE (`claude.ai/oauth/authorize`; `--device` / `--headless` uses manual code-paste; use `omega login claude-code` or bare `omega login --reuse` to delegate to a local Claude Code CLI without storing a token)
- `openai` — Sign in with ChatGPT (browser PKCE on `http://localhost:1455/auth/callback` + OpenAI's device-code flow)
- `openai-chatgpt` — Sign in with ChatGPT token-sharing OAuth PKCE (`127.0.0.1/auth/callback` + headless code-paste)
- `google` — Google Gemini / AI Ultra subscription (Sign in with Google: browser PKCE against `accounts.google.com` + headless code-paste via `codeassist.google.com/authcode`; `--reuse` imports `~/.gemini/oauth_creds.json` read-only). Browser and code-paste sign-in need a Google OAuth client ID: pass `--client-id` or set `OMEGA_OAUTH_GOOGLE_CLIENT_ID`, or sign-in stops with exit code `2` before contacting Google
- `vertex` — Google Cloud Vertex AI (needs `--adc`, which imports `${CLOUDSDK_CONFIG:-~/.config/gcloud}/application_default_credentials.json` read-only and refreshes tokens on expiry)
- `github-copilot` — GitHub Copilot Device OAuth (`github.com/login/device`, plus GitHub Enterprise via `--enterprise-url` or `GH_HOST`) + browser PKCE option; imports an existing editor login from `~/.config/github-copilot/apps.json` when present; chat requests exchange the stored GitHub token for a short-lived Copilot API token at `/copilot_internal/v2/token`
- `openrouter` — OpenRouter OAuth PKCE (`openrouter.ai/auth`) exchanging the code for a user-owned API key
- `xai` — xAI Grok device-code OAuth (`auth.x.ai/oauth2/device/code` -> `auth.x.ai/oauth2/token`, verification at `accounts.x.ai/oauth2/device`) with automatic token refresh, routing OAuth inference to `https://cli-chat-proxy.grok.com/v1`
- `gitlab` — GitLab Duo / Agent Platform OAuth PKCE (`http://127.0.0.1:8080/callback`; supports self-managed instances via `--enterprise-url`, `GITLAB_HOST` or `GITLAB_INSTANCE_URL`). A self-managed instance needs its own public OAuth application with that callback and the `api` scope: pass `--client-id` or set `GITLAB_OAUTH_CLIENT_ID`, or sign-in stops with exit code `2`
- `qwen` — Qwen Code subscription device-code OAuth
- `moonshot` — Moonshot Kimi Code RFC 8628 device-code OAuth (`auth.kimi.com/api/oauth/device_authorization`) routing to `https://api.kimi.com/coding/v1` (default model `kimi-for-coding`)
- `huggingface` — Hugging Face RFC 8628 device-code OAuth (`huggingface.co/oauth/device`, scope `inference-api`) routing to `https://router.huggingface.co/v1`
- `opencode` — OpenCode Console JSON device-code OAuth (`opencode.ai/console/auth/device/code`), capturing the user's org ID and routing OAuth inference to `https://opencode.ai/inference/openai/v1`
- `snowflake-cortex` — Snowflake Cortex OAuth (`--account` or `SNOWFLAKE_ACCOUNT`)
- `digitalocean` — DigitalOcean GenAI browser sign-in (OAuth implicit flow on `http://localhost:1456/auth/callback`; no code to paste and no refresh token)
- `poe` — Poe OAuth PKCE exchanging the code for a user-owned API key

**Validation order (fail-closed):**

1. **Vendor check first:** if `<vendor>` is not in `CONNECT_OAUTH_PROVIDERS` (for example `omega auth login --groq --oauth`), Omega immediately prints:
   ```text
   OAuth sign-in isn't available for groq; use `omega login groq --api-key`.
   ```
   to stderr and exits `2`. No terms notice is ever displayed for an unsupported vendor.
2. **Per-vendor terms gate:** each OAuth vendor displays **only its own** terms notice and records acceptance per vendor (`tosAcknowledgedVendors`) in `~/.omega/connect.json`. Accepting one vendor's terms never accepts another's. The Vertex AI (`--adc`) and Azure CLI imports show no notice.
3. **Non-interactive acknowledgment (`--accept-subscription-terms`):** in non-interactive shells or CI, `--yes` alone is refused with an explanation that `--yes` does not bypass vendor subscription terms. Pass `--accept-subscription-terms` to acknowledge that vendor's terms explicitly.
4. **Automatic token refresh:** stored OAuth tokens with a `refreshToken` are refreshed proactively (within 60s of expiry) and on HTTP `401` using atomic compare-and-set updates to `~/.omega/connect.json`.

#### Reuse mode (`--reuse`)

- `--reuse` (no vendor flag): checks `claude auth status --json` on your local `claude` binary, runs `claude auth login --claudeai` interactively when not signed in, and configures `omega chat --backend claude-code` (alongside `omega code-worker chat --provider claude-code`). Reads no Claude credentials and stores no Claude token.
- `--anthropic --reuse`: imports an existing local Claude Code OAuth credential (`~/.claude/.credentials.json` or the macOS `Claude Code-credentials` Keychain item) read-only into `~/.omega/connect.json` (terms-gated; never modifies the source store).
- `--openai --reuse`: imports an existing local Codex credential (`~/.codex/auth.json`) read-only into `~/.omega/connect.json` (terms-gated; never modifies the source store).
- `--opencode --reuse`: imports an existing local OpenCode credential (`~/.local/share/opencode/auth.json`) read-only into `~/.omega/connect.json` (terms-gated; never modifies the source store).
- `--google --reuse`: imports an existing Gemini CLI credential (`~/.gemini/oauth_creds.json`) read-only into `~/.omega/connect.json` (terms-gated; never modifies the source store).
- `--github-copilot --reuse`: imports an existing editor Copilot credential (`~/.config/github-copilot/apps.json`) read-only into `~/.omega/connect.json` (terms-gated; never modifies the source store).
- `--qwen --reuse`: imports an existing Qwen Code credential (`~/.qwen/oauth_creds.json`) read-only into `~/.omega/connect.json` (terms-gated; never modifies the source store).
- `--azure --reuse [--resource <name>]`: imports an Entra bearer token from the official Azure CLI (`az account get-access-token`) read-only into `~/.omega/connect.json`.

### `omega auth status`

Reports the credential store path, whether subscription/OAuth terms have been acknowledged, active Future AGI AI Gateway configuration, every supported Connect vendor's state (`oauth`, `apiKey`, environment fallback, or `not configured`), expiry timestamps, enterprise host metadata (for GHE Copilot), and whether `claude` is on `PATH`.

- **Never prints secrets:** stored credentials show only a redacted preview (at most the final four characters; values shorter than eight characters show no tail).
- Pass `--json` for machine-readable output.

### `omega auth logout`

Removes a vendor's stored credential everywhere Omega keeps it: `~/.omega/connect.json` (the active profile's), the vendor's saved accounts, its entry in `~/.omega/auth.json`, and copies in upgrade backups. Environment variables and other vendors are not affected:

- `omega auth logout <vendor>` or `omega auth logout --<vendor>`: removes `<vendor>`'s stored API key or OAuth token. If nothing is stored for `<vendor>`, prints `No <vendor> credential stored; nothing removed.` and exits `0`.
- `omega auth logout --claude-token [--yes]`: removes only a stored Anthropic OAuth token after asking for confirmation (`y`), or non-interactively with `--yes`. Never removes an Anthropic API key or any other vendor entry.

### Multi-provider keyring (`list`, `providers`, `switch`, `remove`, `refresh`)

These subcommands manage the multi-provider keyring in `~/.omega/auth.json` (mode `0600`), which holds the Future AGI AI Gateway session and the credentials stored by [`omega login --provider <id>`](login.md#multi-provider-login-omega-login---provider-id). There is one keyring for all profiles. An API key or token stored that way for `openai`, `anthropic`, `google`, `github-copilot` or `openrouter` is also copied to `~/.omega/connect.json`; to remove both copies, run `omega auth logout <vendor>`. Provider IDs are `future-agi`, `openai`, `anthropic`, `google`, `github-copilot`, `openrouter`, and `custom`. Tokens are always shown masked.

- `omega auth list [--json]` lists every provider with its state (`not connected`, or auth method, masked token, `auto-refresh` when a refresh token is stored, and `ACTIVE` for the default provider).
- `omega auth providers [--json]` is an alias of `omega auth list`.
- `omega auth switch <provider> [--json]` makes a connected provider the active default. Exits `1` if the provider is not connected.
- `omega auth remove <provider> [--json]` deletes that provider's entry in `~/.omega/auth.json` only; a copy in `~/.omega/connect.json` stays until `omega auth logout <vendor>`. Prints `Provider <id> was not connected.` and exits `0` when nothing is stored.
- `omega auth refresh <provider> [--json]` forces an OAuth token refresh using the stored refresh token. With no refresh token stored, it says that no refresh was performed and exits `0`. Exits `1` with `Refresh failed: <reason>` on error.

An invalid or missing `<provider>` for `switch`, `remove`, or `refresh` exits `1`.

## Flags

| Flag | Subcommand(s) | Description |
| --- | --- | --- |
| `--<vendor>`, `<vendor>` | `login`, `logout` | Target vendor ID or alias (`anthropic`/`claude`, `openai`/`codex`/`gpt`, `github-copilot`/`copilot`/`github`, `xai`/`grok`, `google`/`gemini`, `openrouter`, `groq`, etc.). |
| `--api-key` | `login` | Store an API key (default when no method flag is passed). |
| `--key <value>` | `login` | Provide the API key inline instead of prompting. |
| `--oauth` | `login` | Run OAuth / subscription sign-in for a supported provider. |
| `--device`, `--headless` | `login` | Force headless device-code or code-paste OAuth flow (auto-selected over SSH, CI, and containers). |
| `--browser` | `login` | Force browser loopback PKCE S256 flow. |
| `--enterprise-url <url>` | `login` | GitHub Enterprise Server host/URL for `--github-copilot` (overrides `GH_HOST`), or self-managed GitLab host/URL for `--gitlab` (overrides `GITLAB_HOST` and `GITLAB_INSTANCE_URL`). |
| `--client-id <id>` | `login` | Override the public OAuth client ID (also read from `OMEGA_OAUTH_<VENDOR>_CLIENT_ID`; for GitHub Copilot `OMEGA_OAUTH_GITHUB_CLIENT_ID`, for GitLab `GITLAB_OAUTH_CLIENT_ID`; `openai-chatgpt`, `vertex` and `snowflake-cortex` read no variable). Required for `--google` and for self-managed GitLab when the variable is not set. |
| `--accept-subscription-terms` | `login` | Acknowledge the selected vendor's subscription/OAuth terms non-interactively. |
| `--reuse` | `login` | No vendor: check local `claude` binary route (stores no token). Explicit vendor (`--anthropic`, `--openai`, `--opencode`, `--google`, `--github-copilot`, `--qwen`, `--azure`): import existing CLI/editor credential read-only into `~/.omega/connect.json`. |
| `--yes` | `login`, `logout` | Confirm replacement/removal prompts non-interactively. Does **not** bypass vendor subscription terms (use `--accept-subscription-terms`). |
| `--json` | `status` | Output structured JSON status without secrets. |
| `--json` | `list`, `providers`, `switch`, `remove`, `refresh` | Output structured JSON without secrets. |
| `--claude-token` | `logout` | Remove only a stored Anthropic OAuth token (never an API key). |
| `-h`, `--help` | all | Print help and exit `0`. |

## Examples

<!-- verified-by: packages/cli/src/connect/oauth-providers.test.ts -->
```bash
# Inspect all configured backends without printing secrets
omega auth status
omega auth status --json

# OAuth sign-in for each supported provider
omega auth login --anthropic --oauth
omega auth login --openai --oauth
omega auth login --github-copilot --oauth
omega auth login --github-copilot --oauth --enterprise-url https://github.acme.example
omega auth login --xai --oauth
omega auth login --opencode --oauth
omega auth login --huggingface --oauth
omega auth login --moonshot --oauth
omega auth login --google --oauth --client-id <your-google-client-id>
omega auth login --openrouter --oauth

# Headless CI / SSH login with explicit terms acknowledgment
omega auth login --openai --oauth --device --accept-subscription-terms

# Unsupported OAuth vendor (exits 2, no ChatGPT notice)
omega auth login --groq --oauth

# Multi-provider keyring (~/.omega/auth.json)
omega auth list
omega auth switch openrouter
omega auth refresh github-copilot --json
omega auth remove google

# Remove a stored credential, including any copy in the keyring
omega auth logout openai
omega auth logout --github-copilot
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Operation succeeded. |
| `1` | Refused without terms acknowledgment, unreadable/loose-permission credential store, missing key in non-interactive mode, a key the vendor rejected, cancelled flow, or OAuth/token error. |
| `2` | Usage error: unknown subcommand option, unknown vendor, invalid `--enterprise-url`, no OAuth client ID for Google or self-managed GitLab, or `--oauth` requested for a vendor without OAuth support. |
