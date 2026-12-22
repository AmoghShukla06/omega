# omega login
<!-- page: type=reference status=ready applies-to=cli -->

`omega login` connects a model vendor or the Future AGI AI Gateway to Omega. Connect vendor credentials are stored with mode `0600` in `~/.omega/connect.json` (or `$OMEGA_HOME/connect.json`); Future AGI AI Gateway sessions (`--device`, `--api-key <key> --gateway-url`) and `--provider <id>` multi-provider keyring profiles are stored with mode `0600` in `~/.omega/auth.json` (or `$OMEGA_HOME/auth.json`). `$OMEGA_PROFILE` selects a separate `connect.json` for each profile; `auth.json` is shared by all profiles. Secrets are never printed in plain text. For credential management subcommands (`login`, `status`, `logout` for `~/.omega/connect.json`; `list`, `providers`, `switch`, `remove`, `refresh` for `~/.omega/auth.json`), see [`omega auth`](auth.md). For guided walkthroughs and provider tables, see [Set up and log in](../../chat/setup-and-login.md).

## Synopsis

<!-- verified-by: packages/cli/src/connect/oauth-providers.test.ts -->
```text
omega login
omega login <vendor> --api-key [--key <value>] [--yes]
omega login <vendor> --oauth [--device | --headless | --browser] [--enterprise-url <url>] [--client-id <id>] [--accept-subscription-terms]
omega login claude [--key <value>] [--yes]
omega login claude-code
omega login --reuse
omega login --pair [--ttl <minutes>]
omega login --api-key <key> [--gateway-url <url>]
omega login --device
omega login --provider <id> [--api-key <key> | --token <token> | --oauth | --pkce | --device] [--client-id <id>] [--scopes <list>] [--account <label>] [--base-url <url>] [--json]
omega login --help
```

`<vendor>` may be passed as a positional argument (`omega login openai --oauth`) or as a flag (`omega login --openai --oauth`). Vendor aliases such as `claude` (`anthropic`), `gpt`/`codex` (`openai`), `gemini` (`google`), `grok` (`xai`), and `copilot`/`github` (`github-copilot`) are accepted everywhere a vendor name is accepted.

## Modes

### Interactive picker (`omega login`)

With no arguments in a terminal, `omega login` prints an interactive picker:

1. **Claude subscription (Claude Code)** — verifies `claude` via `claude auth status --json`, launches `claude auth login --claudeai` interactively if needed, and configures `omega chat --backend claude-code` (plus `omega code-worker chat --provider claude-code`). Reads and stores no Claude token.
2. **Anthropic API key** — opens the Anthropic Console API-keys page (`https://platform.claude.com/settings/keys`) and prompts (masked) for the key you create.
3. **OpenAI API key** — prompts (masked) for an OpenAI API key.
4. **Sign in with OAuth / subscription** — choose any supported direct OAuth provider (`anthropic`, `openai`, `openai-chatgpt`, `google`, `vertex`, `github-copilot`, `openrouter`, `xai`, `gitlab`, `qwen`, `moonshot`, `huggingface`, `opencode`, `snowflake-cortex`, `digitalocean`, `poe`), by number or by name. For native Claude Pro/Max OAuth choose its number: typing `anthropic` or `claude` here starts the local Claude Code route instead.
5. **Other vendor API key** — enter any supported vendor name and store an API key.

You can also type a vendor name directly at the prompt (for example `opencode`, `xai`, or `claude`). Without a terminal, `omega login` with no arguments prints help and exits `0`.

### API key (`omega login <vendor> --api-key`)

Stores an API key for any supported cloud vendor (39 cloud vendors including `anthropic`, `openai`, `google`, `groq`, `openrouter`, `xai`, `github-copilot`, `opencode`, `huggingface`, `moonshot`, `deepseek`, `mistral`, `qwen`, `zai`, `nvidia`, `together`, `fireworks`, `cerebras`, `perplexity`, and more; local `ollama` and `lmstudio` servers require no key — 41 Connect vendors total).

- Without `--key`, Omega prompts interactively with masked input so the key stays out of shell history.
- With `--key <value>`, Omega stores the key non-interactively.
- Before storing it, Omega checks the key with one authenticated `GET` to the vendor, when the vendor has a hosted endpoint for it. A key answered with `401` is not stored (exit `1`); after any other failed check the key is stored and reported as unverified. `OMEGA_OFFLINE=1` skips the request.

### Subscription and OAuth sign-in (`omega login <vendor> --oauth`)

Sixteen vendors run direct OAuth / subscription sign-in flows through `CONNECT_OAUTH_PROVIDERS` (stored mode `0600` in `~/.omega/connect.json`), alongside the local Claude Code CLI route (`omega login claude-code` / `omega login --reuse`, which stores no Claude token) and Azure CLI Entra token import (`omega auth login --azure --reuse`):

| Vendor | Plan / program | Default desktop flow | Headless / SSH / CI flow | Stored credential |
| --- | --- | --- | --- | --- |
| `anthropic` (`claude`) | Claude Pro / Max (native subscription OAuth) | Browser loopback PKCE S256 (`claude.ai/oauth/authorize`) | Manual PKCE code-paste (`--device` / `--headless`) | `oauth` token + auto-refresh in `~/.omega/connect.json` |
| `claude-code` (`omega login claude-code` / `omega login --reuse`) | Claude Pro / Max (local CLI) | `claude auth status --json` → `claude auth login --claudeai` | Run `claude auth login --claudeai` on host | None (auth owned by local `claude` CLI; default backend `claude-code`) |
| `openai` | Sign in with ChatGPT (Plus / Pro) | Browser loopback PKCE S256 (`localhost:1455/auth/callback`) | OpenAI's device-code flow | `oauth` token + auto-refresh |
| `openai-chatgpt` | Sign in with ChatGPT (token sharing) | Browser loopback PKCE S256 (`127.0.0.1/auth/callback`) | Manual PKCE code-paste (`--headless`) | `oauth` token + auto-refresh |
| `google` | Google Gemini / AI Ultra subscription | Browser loopback PKCE S256 (`accounts.google.com`, requires a client ID) | Manual PKCE code-paste (`codeassist.google.com/authcode`, requires a client ID); `--reuse` imports `~/.gemini/oauth_creds.json` | `oauth` token + auto-refresh |
| `vertex` | Google Cloud Vertex AI (`--adc`) | Imports gcloud ADC read-only (`application_default_credentials.json`) | Run `gcloud auth application-default login` first | `oauth` token + auto-refresh |
| `github-copilot` | GitHub Copilot (GitHub.com & GHE) | Device OAuth (`github.com/login/device`); imports editor login first when present | Device OAuth (`github.com/login/device`) | `oauth` token + auto-refresh |
| `openrouter` | OpenRouter OAuth PKCE | Browser loopback PKCE S256 (`openrouter.ai/auth`) | Manual PKCE code-paste | User-owned `apiKey` (exchanged at `openrouter.ai/api/v1/auth/keys`) |
| `xai` | xAI Grok (Device OAuth) | Device-code OAuth (`auth.x.ai/oauth2/device/code`) | Device-code OAuth (`auth.x.ai/oauth2/device/code`) | `oauth` token + auto-refresh (routes via `cli-chat-proxy.grok.com/v1`) |
| `gitlab` | GitLab Duo / Agent Platform | Browser loopback PKCE S256 (`127.0.0.1:8080/callback`) | Manual PKCE code-paste | `oauth` token + auto-refresh |
| `qwen` | Qwen Code subscription OAuth | Device-code OAuth | Device-code OAuth | `oauth` token + auto-refresh |
| `moonshot` | Kimi Code (Device OAuth) | Device-code OAuth (`auth.kimi.com/api/oauth/device_authorization`) | Device-code OAuth (`auth.kimi.com/api/oauth/device_authorization`) | `oauth` token + auto-refresh (`api.kimi.com/coding/v1`, default `kimi-for-coding`) |
| `huggingface` | Hugging Face Inference (Device OAuth) | Device-code OAuth (`huggingface.co/oauth/device`) | Device-code OAuth (`huggingface.co/oauth/device`) | `oauth` token + auto-refresh (`router.huggingface.co/v1`) |
| `opencode` | OpenCode Console (Device OAuth) | Device-code OAuth (`opencode.ai/console/auth/device/code`) | Device-code OAuth (`opencode.ai/console/auth/device/code`) | `oauth` token + org ID (routes via `opencode.ai/inference/openai/v1`) |
| `snowflake-cortex` | Snowflake Cortex (`--account`) | Browser loopback PKCE S256 (`--account` or `SNOWFLAKE_ACCOUNT`) | Manual PKCE code-paste (`--account` or `SNOWFLAKE_ACCOUNT`) | `oauth` token + auto-refresh |
| `digitalocean` | DigitalOcean GenAI | Browser sign-in, OAuth implicit flow (`localhost:1456/auth/callback`) | Prints the URL to open; the browser must reach this machine's `localhost:1456` | `oauth` token (no refresh token; sign in again when it expires) |
| `poe` | Poe | OAuth PKCE → user-owned key | Manual PKCE code-paste | User-owned `apiKey` |

Two sign-ins need an OAuth client ID you supply, and stop with exit code `2` without one:

- **Google:** pass `--client-id` or set `OMEGA_OAUTH_GOOGLE_CLIENT_ID`. The check runs before Omega contacts Google. `--api-key` does not need it. `--reuse` imports a Gemini CLI login without it, but refreshing the imported token uses the same setting.
- **Self-managed GitLab** (`--enterprise-url`, `GITLAB_HOST` or `GITLAB_INSTANCE_URL`): register a public OAuth application with the callback `http://127.0.0.1:8080/callback` and the `api` scope, then pass its ID with `--client-id` or set `GITLAB_OAUTH_CLIENT_ID`. gitlab.com uses Omega's built-in ID.

Before starting OAuth, Omega validates that `<vendor>` is supported. For any vendor without OAuth support (for example `omega login groq --oauth`), Omega refuses immediately with exit code `2` and prints:

```text
OAuth sign-in isn't available for groq; use `omega login groq --api-key`.
```

No other vendor's terms notice is ever shown.

### Anthropic Console (`omega login claude`)

With no method flag, `omega login claude` (or `omega login anthropic`) opens `https://platform.claude.com/settings/keys` in your browser and stores the metered API key you paste in `~/.omega/connect.json`. Pass `--oauth` (`omega login claude --oauth`) for native Claude Pro/Max subscription OAuth, or run `omega login claude-code` / `omega login --reuse` to connect through your local Claude Code CLI (`omega chat --backend claude-code`).

### Claude Code local CLI route (`omega login claude-code` / `omega login --reuse`)

Checks `claude auth status --json` on your local `claude` binary, launches `claude auth login --claudeai` interactively when not yet signed in, and configures `omega chat --backend claude-code` (alongside `omega code-worker chat --provider claude-code`). Omega reads no Claude Code credentials and stores no Claude token.

### Headless pairing (`omega login --pair`)

Pairs a headless machine (SSH/CI) by creating a pairing code approved from another Omega install sharing `$OMEGA_HOME` (or a configured `OMEGA_PAIR_URL_BASE`).

### Future AGI AI Gateway (`omega login --api-key <key> [--gateway-url <url>]`)

Signs in to the Future AGI AI Gateway and stores the gateway session in `~/.omega/auth.json` (mode `0600`), giving one-key access to 39 frontier models.

`omega login --device` with no vendor and no `--oauth` runs the Future AGI AI Gateway device login. When a vendor is named or `--oauth` is passed (`omega login openai --oauth --device`), `--device` selects that vendor's device-code OAuth flow instead.

### Multi-provider login (`omega login --provider <id>`)

`--provider <id>` stores a credential in the multi-provider keyring `~/.omega/auth.json` (mode `0600`), which [`omega auth list|switch|remove|refresh`](auth.md#multi-provider-keyring-list-providers-switch-remove-refresh) manages. An API key or token for `openai`, `anthropic`, `google`, `github-copilot` or `openrouter` is also copied to `~/.omega/connect.json`, where `omega chat` and `omega auth status` read it. To remove both copies, run [`omega auth logout <vendor>`](auth.md#omega-auth-logout); `omega auth remove` clears only `auth.json`. Provider IDs: `future-agi`, `openai`, `anthropic`, `google`, `github-copilot`, `openrouter`, `custom`.

| Flag | Value | Description |
| --- | --- | --- |
| `--provider <id>` | provider ID | Required. Selects the provider. An unknown ID exits `1`. |
| `--api-key <key>`, `--key <key>` | string | Store an API key. Without a key, method flag or `--oauth`/`--device`, the provider's API-key environment variable is used. |
| `--token <token>` | string | Store a bearer token. |
| `--oauth`, `--pkce` | none | OAuth 2.0 PKCE flow. Requires a client ID (`--client-id` or `OMEGA_OAUTH_<PROVIDER>_CLIENT_ID`). Refused with exit `2` for `anthropic`, which takes an API key here. |
| `--device` | none | OAuth 2.0 device flow, also refused for `anthropic`. For `future-agi` without `--client-id`, runs the Gateway device login. |
| `--client-id <id>` | string | Public OAuth client ID. Never pass a client secret. |
| `--scopes <list>` | comma- or space-separated | Override the provider's default OAuth scopes. |
| `--authorize-url`, `--token-url`, `--device-url` | URL | Override OAuth endpoints (also `OMEGA_OAUTH_<PROVIDER>_AUTHORIZE_URL`, `_TOKEN_URL`, `_DEVICE_URL`). |
| `--base-url <url>`, `--gateway-url <url>` | URL | Custom API or gateway base URL. |
| `--account <label>` | string | Optional label for the stored account. |
| `--json` | none | Machine-readable output; errors print `{"ok": false, "error": ...}`. |

## Flags

| Flag | Value | Description |
| --- | --- | --- |
| `--api-key` | optional (`<key>` for Gateway) | Store a vendor API key in `~/.omega/connect.json`, or sign in to Future AGI AI Gateway when combined with a gateway key and `--gateway-url`. |
| `--key <value>` | string | Provide the vendor API key inline for non-interactive scripts instead of using the masked prompt. |
| `--oauth` | none | Run OAuth / subscription sign-in for a supported vendor (`anthropic`, `openai`, `openai-chatgpt`, `google`, `vertex`, `github-copilot`, `openrouter`, `xai`, `gitlab`, `qwen`, `moonshot`, `huggingface`, `opencode`, `snowflake-cortex`, `digitalocean`, `poe`; `vertex` uses `--adc`). Exits `2` for unsupported vendors, and for Google or self-managed GitLab without a client ID. |
| `--device`, `--headless` | none | Force the headless OAuth variant (device-code flow or manual PKCE code-paste) even on a desktop machine. Auto-selected over SSH, in CI, and in containers. |
| `--browser` | none | Force the browser loopback PKCE S256 flow. |
| `--enterprise-url <url>` | URL or host | GitHub Enterprise Server host for `github-copilot` (for example `https://github.acme.example`; also read from `GH_HOST`) or self-managed GitLab host for `gitlab` (also read from `GITLAB_HOST` and `GITLAB_INSTANCE_URL`). |
| `--client-id <id>` | string | Override the public OAuth client ID (also read from `OMEGA_OAUTH_<VENDOR>_CLIENT_ID`; for GitHub Copilot `OMEGA_OAUTH_GITHUB_CLIENT_ID`, for GitLab `GITLAB_OAUTH_CLIENT_ID`; `openai-chatgpt`, `vertex` and `snowflake-cortex` read no variable). Required for Google and self-managed GitLab when the variable is not set. Never pass a client secret. |
| `--accept-subscription-terms` | none | Explicitly acknowledge the selected vendor's subscription/OAuth terms non-interactively (for CI or scripts). Recorded per vendor in `~/.omega/connect.json`. |
| `--yes` | none | Non-interactive confirmation for destructive or replacement prompts (such as replacing a credential). **`--yes` alone does NOT accept vendor subscription terms** — pass `--accept-subscription-terms` explicitly so vendor data/terms notices are never bypassed silently. |
| `--reuse` | none | With no vendor: check the local Claude Code (`claude`) binary route without storing a token. With an explicit vendor (`anthropic`, `openai`, `opencode`, `google`, `github-copilot`, `qwen`, `azure`): import that CLI/editor login read-only into `~/.omega/connect.json` (terms-gated where applicable). |
| `--pair` | none | Run headless pairing across installs sharing `$OMEGA_HOME`. |
| `--gateway-url <url>` | URL | Future AGI AI Gateway base URL when logging in with a gateway key. |
| `-h`, `--help` | none | Print usage help and exit `0`. |

## Headless, SSH, CI, and container behavior

When running over SSH (`SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`), in CI (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `CIRCLECI`, `JENKINS_URL`), in a container (`container`, `KUBERNETES_SERVICE_HOST`, `DOCKER_CONTAINER`, `CODESPACES`, `REMOTE_CONTAINERS`, `/.dockerenv`, `/run/.containerenv`), or on Linux without `DISPLAY`/`WAYLAND_DISPLAY`, `omega login <vendor> --oauth` automatically defaults to the vendor's headless flow:

- **Device-code flow (`openai`, `github-copilot`, `xai`, `qwen`, `opencode`, `huggingface`, `moonshot`):** prints a verification URL and one-time user code, then polls the token endpoint until approval completes.
- **Manual code-paste PKCE flow (`anthropic`, `openai-chatgpt`, `google`, `openrouter`, `gitlab`, `snowflake-cortex`, `poe`):** prints the S256 authorize URL to open in any browser, then prompts for the pasted authorization code (accepting `code#state`, a bare code, or the full redirect URL) and validates CSRF `state` when the pasted text has one. It needs a terminal to paste into.

## Examples

<!-- verified-by: packages/cli/src/connect/oauth-providers.test.ts -->
```bash
# Store an API key interactively (masked prompt)
omega login anthropic --api-key

# Store an API key non-interactively in CI
omega login openrouter --api-key --key "$OPENROUTER_API_KEY"

# Connect Claude Pro/Max through native OAuth PKCE (stored 0600 in ~/.omega/connect.json)
omega login claude --oauth

# Connect Claude Pro/Max through your local Claude Code CLI (no Claude token stored by Omega)
omega login claude-code

# Sign in with ChatGPT (OpenAI) via browser PKCE
omega login openai --oauth

# Sign in with ChatGPT over SSH / CI non-interactively (device-code flow)
omega login openai --oauth --device --accept-subscription-terms

# Sign in with GitHub Copilot on GitHub Enterprise Server
omega login github-copilot --oauth --enterprise-url https://github.acme.example

# Sign in with xAI Grok (device-code OAuth)
omega login xai --oauth

# Sign in with OpenCode Console (device-code OAuth; default method for `omega login opencode`)
omega login opencode

# Sign in with Hugging Face or Moonshot Kimi (device-code OAuth)
omega login huggingface --oauth
omega login kimi --oauth

# Sign in with Google Gemini / AI Ultra (needs a Google OAuth client ID)
omega login google --oauth --client-id <your-google-client-id>

# Sign in with OpenRouter OAuth PKCE (creates and stores a user-owned API key)
omega login openrouter --oauth

# Multi-provider keyring login
omega login --provider openrouter --api-key "$OPENROUTER_API_KEY" --account work
omega login --provider github-copilot --device --client-id "$COPILOT_CLIENT_ID" --json

# Future AGI AI Gateway device login
omega login --device

# Sign in to Future AGI AI Gateway
omega login --api-key "$OMEGA_GATEWAY_KEY" --gateway-url https://gateway.futureagi.com
```

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Credential stored (or help / `--reuse` check succeeded). |
| `1` | Login cancelled, terms declined or missing in non-interactive mode, empty key, or OAuth/network error. |
| `2` | Usage error: unknown flag, unknown vendor, invalid `--enterprise-url`, or `--oauth` requested for a vendor that does not support OAuth. |
