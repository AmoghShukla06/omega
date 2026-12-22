# Set up and log in
<!-- page: type=core-component status=ready evidence=ci applies-to=cli,chat -->

Connect `omega chat` to a model: a cloud vendor, a model on your machine, your own OpenAI-compatible endpoint, or Vertex AI. Read this after [The terminal agent](index.md).

<!-- glance -->
- **Commands:** `omega login`, `omega auth status`, `omega setup`, and `omega chat --backend <name>`; inside a session, `/login`, `/model` and `/getstarted`
- **Where credentials go:** `~/.omega/connect.json` (mode `0600`) for Connect vendor API keys and OAuth tokens (`omega login <vendor>`, `omega auth status|logout`); `~/.omega/auth.json` (mode `0600`) for Future AGI AI Gateway sessions and `--provider <id>` multi-provider keyring profiles (`omega auth list|providers|switch|remove|refresh`), shared by every `OMEGA_PROFILE`; an API key in the vendor's environment variable or a `~/.omega/<vendor>.key` file works too
- **Evidence:** tested in CI: every transcript on this page is the built CLI in a temporary home directory, with placeholder keys and no network call
- **Run it:** `pnpm docs:snippets --only chat/ch1`
- **Errors:** `omega login` refuses an unknown vendor and lists the known ones. See [How it behaves under failure](#how-it-behaves-under-failure)
<!-- /glance -->

## When to use

- **First run of `omega chat`:** pick a backend and log in ([Smallest working example](#smallest-working-example)).
- **A model on your machine,** with no key ([Use a model on your machine or your own endpoint](#use-a-model-on-your-machine-or-your-own-endpoint)).
- **Your organisation uses Vertex AI** ([Use Vertex AI](#use-vertex-ai)).
- **A project should default to one model** ([Save a default for a project](#save-a-default-for-a-project)).

<details><summary>Source</summary>

The live test checks two things with real services: `--backend gateway` answers from `qwen2.5:3b` on a local Ollama server, and with only `GOOGLE_APPLICATION_CREDENTIALS` set the chat picks Vertex AI and prints the notice below. `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/chat/ch1/chat.live.test.ts`. CI does not run it. With the chat's full tool list, the 3B model answered but did not reliably call `file_read` (once it asked for `../README.md`, which the sandbox refused); pick a larger local model for agent work.

</details>

## When not to use

- **Models in your own code,** not the chat ([Switch providers](../how-to/models/switch-providers.md), [Use a local model](../how-to/models/use-a-local-model.md)).
- **Offline docs or tests:** `--backend echo` needs no setup ([The terminal agent](index.md)).

## Smallest working example

Store an Anthropic key, list stored vendors, run an offline turn, and check the saved default model.

<!-- verified-by: examples/docs/chat/ch1/login.test.ts -->
```bash
omega login anthropic --api-key --key "$ANTHROPIC_API_KEY"
omega auth status
echo "hello" | omega chat --backend echo --json
echo "/model" | omega chat --no-tui
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/login.ts timeout=90 -->
```text
$ omega login anthropic --api-key --key "$ANTHROPIC_API_KEY"
Stored anthropic API key (secret(anthropic-apiKey:…<last 4>)) in ~/.omega/connect.json.
Note: could not verify anthropic API key (offline: OMEGA_OFFLINE=1); key saved unverified. Run `omega doctor --online` once online.

$ omega auth status
omega auth · store: ~/.omega/connect.json
ToS acknowledged for subscription/OAuth paths: no

  anthropic: apiKey (manual) secret(anthropic-apiKey:…<last 4>)
  openai: not configured
  google: not configured
  groq: not configured
  openrouter: not configured
  xai: not configured
  deepseek: not configured
  mistral: not configured
  qwen: not configured
  moonshot: not configured
  zai: not configured
  nvidia: not configured
  together: not configured
  fireworks: not configured
  cerebras: not configured
  perplexity: not configured
  ollama: not configured
  lmstudio: not configured
  huggingface: not configured
  baseten: not configured
  nebius: not configured
  upstage: not configured
  ai21: not configured
  siliconflow: not configured
  sarvam: not configured
  deepinfra: not configured
  sambanova: not configured
  aimlapi: not configured
  clova: not configured
  featherless: not configured
  telnyx: not configured
  apertis: not configured
  doubleword: not configured
  github-copilot: not configured
  opencode: not configured
  claude-code: not found on PATH (install Claude Code to use a Claude subscription through it)

$ echo "hello" | omega chat --backend echo --json    # explicit offline turn
Echo: hello

$ echo "/model" | omega chat --no-tui    # the saved default /model block
  model:
    status    : current
    current   : claude-opus-5-5
    provider  : anthropic
    backend   : anthropic
    auto      : off
    switch    : /model <name>
    auth      : /login --json shows credential setup without printing secrets
    safety    : no model turn | no network call | no credential mutation | no secret output
    next      : /model <name> | /models --json | /health --json
```

`omega login` stores keys in mode-0600 `~/.omega/connect.json` (printing only their last characters) and makes that vendor your default chat backend in `~/.omega/config.json`. `omega auth status` lists supported vendors. Pass `--backend echo` to stay offline; `/model` resolves the saved default backend without a model turn or network call.

Typed into a terminal, `omega login anthropic --api-key` asks for the key with a masked prompt instead, which keeps it out of your shell history.

For a headless ChatGPT/Codex sign-in, use `omega login openai --oauth --device`. Omega prints the OpenAI device URL and user code, polls the device authorization, then completes the returned PKCE authorization-code exchange and stores the OAuth credential. A real browser approval is required; the device URL and exchange are covered by fixture tests.

<details><summary>Source</summary>

`omega login` resolves the vendor and stores an API key at `packages/cli/src/auth-command.ts:447-480` and `:482-519`; the store writes mode 0600 in a 0700 directory at `packages/cli/src/connect/store.ts:130-133`. The offline notice that names a stored vendor is `packages/cli/src/chat/backend-resolution.ts:60-67`, used at `:315-337`.

</details>

## Configuration

In local interactive `omega chat` (TTY, no `--json`, default `flagship` organs), answer text appears after the built-in check decision, not token by token. Watch the live activity line for progress while you wait; tool or approval views may take its place in the full-screen interface.

The skeptic asks a model to review completion claims about executed work; it does not guarantee correctness. The skeptic adds one model call for each answer it actually checks. Repairs and continuations can add checks; skipped answers add no skeptic call. See [Checking work before it finishes](approvals-and-safety.md#checking-work-before-it-finishes) for eligibility and exceptions.

For live reply text without waiting for the skeptic, use `--lean` (or `--organs lean`). It builds no organs, so there are no skeptic calls or skeptic-triggered repairs. Streaming still needs a streaming provider and no other output check. Separate full-screen completion checks can still run and can add model calls. If both flags are supplied, `--organs` takes precedence over `--lean`.

Every backend `--backend` accepts. Aliases work anywhere the name does, in `--backend` and in `omega login`:

| Backend | Aliases | Credential | Speaks |
| --- | --- | --- | --- |
| `echo` | `local`, `offline` | none | offline; replies with your text |
| `anthropic` | `claude` | `ANTHROPIC_API_KEY`, or a key stored by `omega login claude` | Anthropic Messages |
| `openai` | `codex`, `gpt` | `OPENAI_API_KEY`, or a Codex login imported with `omega auth login --openai --reuse` | OpenAI Responses |
| `azure` | `azure-openai`, `azure-ai` | `AZURE_OPENAI_API_KEY`, or `az account get-access-token` (Entra ID) | native Azure OpenAI Chat Completions; set `AZURE_OPENAI_ENDPOINT` or `AZURE_OPENAI_RESOURCE` |
| `google` | `gemini` | `GEMINI_API_KEY` | OpenAI-compatible Chat Completions |
| `groq` | | `GROQ_API_KEY` | Chat Completions |
| `openrouter` | | `OPENROUTER_API_KEY` | Chat Completions; any model id it routes |
| `xai` | `grok` | `XAI_API_KEY` | Chat Completions |
| `deepseek` | | `DEEPSEEK_API_KEY` | Chat Completions |
| `mistral` | | `MISTRAL_API_KEY` | Chat Completions |
| `qwen` | `dashscope`, `alibaba`, `tongyi` | `DASHSCOPE_API_KEY`, or Qwen Code subscription OAuth (`omega login qwen --oauth`) | Chat Completions |
| `moonshot` | `kimi` | `MOONSHOT_API_KEY` | Chat Completions |
| `zai` | `glm`, `zhipu` | `ZAI_API_KEY` | Chat Completions |
| `nvidia` | `nim`, `nemotron` | `NVIDIA_API_KEY` | Chat Completions |
| `together` | `togetherai` | `TOGETHER_API_KEY` | Chat Completions |
| `fireworks` | `fireworksai` | `FIREWORKS_API_KEY` | Chat Completions |
| `cerebras` | | `CEREBRAS_API_KEY` | Chat Completions |
| `perplexity` | `pplx`, `sonar` | `PERPLEXITY_API_KEY` | Chat Completions |
| `github-copilot` | `copilot`, `github` | `GITHUB_TOKEN`, or Device OAuth (`omega login github-copilot --oauth`) | Chat Completions (`api.githubcopilot.com` or GHE) |
| `digitalocean` | `do-genai`, `do-ai` | `DIGITALOCEAN_ACCESS_TOKEN` or DigitalOcean OAuth (`omega login digitalocean --oauth`) | Chat Completions (`inference.do-ai.run`) |
| `ollama` | | none; the server at `OLLAMA_HOST`, or `http://localhost:11434/v1` | Chat Completions |
| `lmstudio` | `lm-studio`, `lms` | none; the server at `http://localhost:1234/v1` | Chat Completions |
| `gateway` | `omega`, `futureagi` | `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL`, `OMEGA_MODEL_API_KEY` | Chat Completions to any endpoint |
| `vertex` | `vertex-ai`, `gcp-vertex` | `omega auth login --vertex --adc` imports read-only gcloud ADC; service-account key files remain supported | native Gemini on Vertex AI |
| a custom id | | the variable its providers file names | Chat Completions or Anthropic Messages |

The settings that choose a backend and its model:

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `--backend <name>` | backend id | see [Pick a backend](#pick-a-backend) | The backend for this launch |
| `--model <name>` | model id | the backend's default | The model on that backend, or a [shorthand](#model-shorthands) that names one. A model the catalog does not list for that vendor is refused, except on `openrouter` |
| `OMEGA_<VENDOR>_MODEL` | model id | the backend's default | The default model for one vendor, for example `OMEGA_ANTHROPIC_MODEL` or `OMEGA_OPENROUTER_MODEL` |
| `<VENDOR>_API_KEY` | secret | none | The vendor's key, read from the chat's environment (the Credential column above) |
| `~/.omega/<vendor>.key` | file | none | A key in a file, for example `~/.omega/mistral.key` |
| `.omega/chat.config.json` | file | none | The project's saved `backend` and `model`. `omega setup` and the `/model` picker write it |
| `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL`, `OMEGA_MODEL_API_KEY` | URL, model id, secret | none, `omega-default`, none | The endpoint, model and key for `--backend gateway` |
| `OMEGA_PROVIDERS_FILE` | path | `~/.omega/providers.json` | The file of custom providers; entries may declare an `oauth` block with explicit endpoints or an `issuer` for RFC 8414 discovery |
| `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA`, `GOOGLE_APPLICATION_CREDENTIALS` | path | none | The service-account key file for `--backend vertex`; the first non-blank value in this order wins |
| `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` | string | the key's `project_id`, `global` | The project Vertex AI bills, and its location |
| `OMEGA_AGENT_LOOP_MODEL` | model id | `gemini-3.5-flash` | The Vertex AI model |

`--backend` and `--model` are per launch. `OMEGA_<VENDOR>_MODEL` changes one vendor's default everywhere, and `.omega/chat.config.json` changes the default for one project. A saved model only applies while you stay on the saved backend: `--backend` with another vendor uses that vendor's default model.

A key can come from four places, and the chat checks them in a fixed order (next section). Use the environment variable in CI, a key file for one machine, and `omega login` to store it once for every project.

`omega setup --provider <vendor>`, or `omega connect --provider <vendor>`, sets up that one vendor. A vendor whose key is already stored or set is reported ready. Otherwise, in a terminal, setup asks for its key straight away; `ollama` and `lmstudio` need none.

With no terminal, a ready vendor exits 0, and so do `ollama` and `lmstudio`, with nothing stored. Any other vendor exits 2, naming `omega login <vendor> --api-key --key <key>`, which stores it, and so does every vendor that needs a key with `--add` or `--force`. With either flag, `ollama` and `lmstudio` exit 2 and say how to start their server. Checked first, `--json` or a headless flag such as `--answers` exits 2 and names the answers' `backend` instead. A `--provider` with no name after it exits 2 too.

`OMEGA_MODEL_BASE_URL` and its two companions point `--backend gateway` at any server that speaks OpenAI Chat Completions. `OMEGA_PROVIDERS_FILE` names a file of such servers when you want several, each with its own id. An entry whose `kind` is neither `openai-compatible` nor `anthropic` is skipped as the file loads, with no warning, so its id is then an unknown backend. The Google Cloud variables are read only by `--backend vertex` and by the implicit Vertex AI default described below.

`omega code-worker` reaches such a server with `--base-url`, `--api-key-env` and `--model`, and no `--provider`. Its `--provider` takes only `echo`, `claude-code`, `anthropic`, `openai`, `openai-responses` and `codex`, and any other name exits 2:

<!-- verified-by: packages/cli/src/provider-name-entry-points.test.ts -->
```bash
TEAM_VLLM_KEY=... omega code-worker chat --base-url http://127.0.0.1:8000/v1 --api-key-env TEAM_VLLM_KEY --model qwen2.5-coder-32b --task "Summarize the README"
```

<details><summary>Source</summary>

The vendors, their aliases, key and model variables, default models and wire formats are `VENDOR_PROFILES`, `packages/cli/src/connect/vendor-metadata.ts:31-394`. The built-in `echo`, `gateway` and `vertex` backends are `packages/cli/src/chat/provider-catalog-data.ts:30-80`. The catalog check on `--model`, with `openrouter` exempt, is `packages/cli/src/chat/backend-resolution.ts:294-326`. The saved-model rule is `packages/cli/src/chat/config.ts:798-818`. The Vertex AI model variables are `packages/cli/src/chat/vertex-backend.ts:37-40`. The credential variables and their precedence are `VERTEX_CREDENTIAL_ENV_KEYS` and `resolveVertexCredentialsPath`, `packages/core/src/vertex-credentials.ts:3-18`; the backend uses the resolver at `packages/cli/src/chat/vertex-backend.ts:92-104`. A providers-file entry of another `kind` is dropped without a warning at `packages/cli/src/chat/custom-providers/normalize.ts:21-24`. The code worker’s endpoint, key variable and model with no `--provider`: `packages/cli/src/code-worker-provider-setup.ts:211-214`; the names its `--provider` takes: `packages/cli/src/code-worker-provider-names.ts:16-17`. `omega setup --provider`: what it names and each refusal, `packages/cli/src/connect/setup-provider-flag.ts:33-120`, checked as setup starts at `packages/cli/src/setup-command.ts:192-196`; the vendor’s readiness `:232`, its key prompt `:335-340`, and no terminal `:296`.

</details>

### Model shorthands

On the backends below, `/model <name>` takes a shorthand, in any letter case, and switches the backend you are on to the model it stands for. The line-mode chat and the full-screen terminal both do this. At launch, `--model` takes the same shorthands, as in `omega chat --backend anthropic --model fable`, and the catalog check reads the model a shorthand names. Any name the table does not list is used as typed. `gpt-5` is a shorthand here and names `gpt-5.5`.

In the full-screen terminal, a single name that is a backend, or a model id the picker lists, keeps that meaning. A name that is none of these and no shorthand of your backend opens the picker with a note. For another backend's shorthand, name that backend first, as in `/model anthropic fable`.

The session names the model a shorthand stands for, with the shorthand beside it. After `--model fable` or `/model fable`, `/status` reads `model: claude-fable-5-1 (from fable)`, and in line mode `/model` reads `current   : claude-fable-5-1 (from fable)`. The full-screen status line drops the `claude-` prefix, as it does for every Claude model, and reads `fable-5-1 (from fable)`; so does the line-mode welcome line after `--model fable`. A model id typed in full has no `(from …)`.

In `/model --json` under `current`, and in `/status --json`, `model` is `claude-fable-5-1` and `requestedModel` is `fable`; `requestedModel` is absent when you typed the id itself or no `--model`. In line mode and budgets, the turn’s price uses `claude-fable-5-1`.

| Backend | Shorthands | Model |
| --- | --- | --- |
| `anthropic` | `opus` | `claude-opus-5-5` |
| `anthropic` | `sonnet` | `claude-sonnet-5-5` |
| `anthropic` | `haiku` | `claude-haiku-5-5` |
| `anthropic` | `fable` | `claude-fable-5-1`: Claude Fable 5.1, the newest Claude Fable. For Claude Fable 5, give its id, `claude-fable-5` |
| `openai` | `gpt`, `gpt-5`, `gpt5` | `gpt-5.5` |
| `openai` | `4o`, `gpt-4o` | `gpt-4o` |
| `google` | `gemini`, `gemini-flash` | `gemini-3.5-flash-lite` |
| `google` | `gemini-pro` | `gemini-2.5-pro` |
| `qwen` | `qwen`, `qwen-max` | `qwen-max` |
| `qwen` | `qwen-plus` | `qwen-plus` |
| `qwen` | `qwen-turbo` | `qwen-turbo` |
| `moonshot` | `kimi`, `kimi-k2` | `kimi-k2-0711-preview` |
| `zai` | `glm`, `glm-4.6` | `glm-4.6` |
| `zai` | `glm-4.5` | `glm-4.5` |
| `zai` | `glm-air` | `glm-4.5-air` |
| `perplexity` | `sonar` | `sonar` |
| `perplexity` | `sonar-pro` | `sonar-pro` |
| `perplexity` | `sonar-reasoning` | `sonar-reasoning` |

Omega's model-window table assigns Claude Fable 5.1 a 1,000,000-token window when lookup reaches that entry; usable provider-declared input/context limits and an explicit `windowMax` take precedence ([Models with a window of their own](../components/context-engineering-options.md#models-with-a-window-of-their-own)). In the default flagship mode, chat's `alpha-parity-v1` context manager uses the selected provider's live limits and model route. If no usable declared, catalog or family window is found, the fallback is 180,000 tokens. A `/model` switch is reflected on the next assembly, review or window read; a changed token window or resolved model clears derived request-view cuts without rewriting the saved conversation. This sizing does not enable transcript summarization. `omega chat --lean` does not build this context-manager organ ([Long conversations](../components/short-term-memory.md#long-conversations)).

<details><summary>Source</summary>

The shorthands are `MODEL_ALIASES` (`packages/cli/src/connect/model-aliases.ts:17-59`); `canonicalizeModelAlias` (`packages/cli/src/connect/model-aliases.ts:65-72`) is called when Connect selects the model (`packages/cli/src/connect/backend.ts:863-866`). The Connect-backed `/model <name>` path passes the name to `resolveConnectBackend` (`packages/cli/src/chat/slash-command-composition.ts:505-516`). The full-screen terminal resolves a vendor and optional id, then listed ids, then a shorthand of the active vendor (`packages/cli/src/chat/tui/model-query.ts:50-102`, `packages/cli/src/chat/tui/model-query.ts:128-142`); the active vendor is passed at `packages/cli/src/chat/tui/App.tsx:3339`. The launch check uses Connect's resolved id, but rejects a catalog miss only under the conditions in `packages/cli/src/chat/backend-resolution.ts:294-325`. Startup selects the model and records a differing shorthand (`packages/cli/src/chat/startup-runtime.ts:515-522`, `packages/cli/src/chat/session-model-label.ts:23-39`). `/model` stores and displays that name while its resolved id is current (`packages/cli/src/chat/model-surface.ts:221-225`, `packages/cli/src/chat/model-surface.ts:288-289`); labels also use it in `/status` (`packages/cli/src/chat/status-formatters.ts:2058-2067`, `packages/cli/src/chat/status-formatters.ts:2093`), the welcome line (`packages/cli/src/chat/welcome-surface.ts:69`) and the full-screen status line (`packages/cli/src/chat/tui/components/StatusBar.tsx:140`). `alphaParityProfile` leaves `windowMax` absent (`packages/agent-harness/src/agent/profiles.ts:433-442`). The function in `packages/agent-harness/src/agent/organs.ts:139-156` is `buildOrgans`; it passes `model: provider` to core and supplies `windowMax` only when configured. Chat builds those organs only in flagship mode (`packages/cli/src/chat/omega-runtime.ts:981-1000`). `createDynamicChatModelProvider` forwards live limits and route declarations (`packages/cli/src/chat/provider-ref.ts:52-58`), and `RuntimeContextManager` refreshes the resolved window and derived cuts (`packages/core/src/runtime-context-manager.ts:843-871`).

</details>

## Pick a backend

With no `--backend`, the chat decides in this order:

1. The backend saved in `.omega/chat.config.json`, or in `~/.omega/config.json`.
2. A `--model <provider>/<model>` that names its vendor, resolved through the accounts `omega providers add` stores.
3. Vertex AI, when the first non-blank value of `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA` and `GOOGLE_APPLICATION_CREDENTIALS` names a readable key. It prints a stderr line naming the variable and the project it bills.
4. `gateway`, when `OMEGA_CHAT_LIVE` holds any value. Like `--backend gateway`, it needs `OMEGA_MODEL_BASE_URL`.
5. The offline `echo` backend; one-shot and `--json` launches exit 1. Its replies name the credential found, or say none is connected; an explicit `--backend echo` or `--model echo` runs quietly.

Environment API keys cannot select a backend: `OPENAI_API_KEY` alone leaves chat on `echo`; pass `--backend openai` for OpenAI.

Named vendors resolve credentials in order: stored OAuth/subscription token, vendor environment variable, `~/.omega/<vendor>.key`, `omega login` API key, then keyless `ollama`/`lmstudio`. These `/model` launches resolve without model turns or network calls:

<!-- verified-by: examples/docs/chat/ch1/backends.test.ts -->
```bash
echo "/model" | omega chat --backend groq --json
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/backends.ts timeout=120 -->
```text
$ omega chat --backend echo
  backend=echo  model=echo
$ omega chat --backend ollama --model qwen3
  backend=ollama  model=qwen3
$ omega chat --backend lmstudio
  backend=lmstudio  model=local-model
$ GROQ_API_KEY=... omega chat --backend groq
  backend=groq  model=openai/gpt-oss-120b
$ OPENROUTER_API_KEY=... OMEGA_OPENROUTER_MODEL=qwen/qwen3-coder omega chat --backend openrouter
  backend=openrouter  model=qwen/qwen3-coder
$ omega chat --backend mistral    # key in ~/.omega/mistral.key
  backend=mistral  model=mistral-large-latest
$ TEAM_VLLM_KEY=... OMEGA_PROVIDERS_FILE=~/.omega/custom-providers.json omega chat --backend team-vllm
  backend=team-vllm  model=qwen2.5-coder-32b
$ omega setup --answers '{"backend":"ollama","model":"qwen3"}' --apply --check --yes && omega chat
  backend=ollama  model=qwen3
$ omega chat --backend openai
  setup required: No openai credential found.
$ omega chat --backend gateway
  setup required: The gateway backend needs an OpenAI-compatible endpoint: set OMEGA_MODEL_BASE_URL (and OMEGA_MODEL, OMEGA_MODEL_API_KEY), or choose another backend with --backend.
$ omega chat --backend vertex
  setup required: No Vertex service-account credential found.
```

Local backends resolve with no server running: the chat contacts a model only when you send a message. `OMEGA_OPENROUTER_MODEL` changed one vendor's default model. `omega setup --answers` saved a backend for the project, so a plain `omega chat` used it. The last three found no credential and opened setup mode, naming what to set.

<details><summary>Source</summary>

The backend order is `resolveChatBackend`, `packages/cli/src/chat/backend-resolution.ts:202-492`: the canonical `--model` path `:205-211`, a vendor `:213-260`, the implicit Vertex AI route `:262-291`, `gateway` `:293-304` (and `OMEGA_CHAT_LIVE` with no backend, `:415-420`), `vertex` `:305-314`, `echo` `:315-337` (where a `--model` with no backend to run on is refused), a custom provider `:339-347`. The credential order is `packages/cli/src/connect/backend.ts:806-812`. A saved backend is injected as `--backend` by `packages/cli/src/chat/config.ts:798-802`; the user-level file is `packages/cli/src/chat/config.ts:451-454`.

</details>

## Log in

`omega login` writes Connect vendor credentials to `~/.omega/connect.json` (mode `0600`, one entry per vendor, managed by `omega auth status` and `omega auth logout`) and writes Future AGI AI Gateway sessions and `--provider <id>` keyring profiles to `~/.omega/auth.json` (mode `0600`, managed by `omega auth list|providers|switch|remove|refresh`). An API key or token given with `--provider` for `openai`, `anthropic`, `google`, `github-copilot` or `openrouter` goes to both files, and `omega auth logout <vendor>` removes both copies. `OMEGA_PROFILE` selects a separate `connect.json`; `auth.json` is one file for all profiles:

| Command | What it stores |
| --- | --- |
| `omega login <vendor> --api-key` | An API key in `~/.omega/connect.json` for any vendor in the table above, typed at a masked prompt. Add `--key <value>` in a script |
| `omega login` | Nothing at first. Opens an interactive picker: Claude subscription via local Claude Code, Anthropic Console API key, OpenAI API key, OAuth / subscription sign-in (every vendor in [Subscriptions and OAuth](#subscriptions-and-oauth), including Anthropic Claude Pro/Max native OAuth, by its number: the name `anthropic` there starts local Claude Code), or any vendor API key |
| `omega login claude` | An Anthropic API key in `~/.omega/connect.json`: it opens the Anthropic Console's API-keys page in your browser, then asks for the key you create there at a masked prompt. Usage is metered |
| `omega login --reuse` / `omega login claude-code` | No Claude token stored: checks `claude auth status --json` on your unmodified local Claude Code CLI (`claude`), launches `claude auth login --claudeai` interactively if needed, and sets `claude-code` (`omega chat --backend claude-code` and `omega code-worker chat --provider claude-code`) |
| `/login` → `Reuse existing login` | Reads an existing Codex login (`~/.codex/auth.json`) or Claude Code login (`~/.claude/.credentials.json`, or the macOS `Claude Code-credentials` Keychain item) without changing it, copies the API key or subscription token into `~/.omega/connect.json`, and makes `openai` or `anthropic` available to `/model` |
| `omega login --pair` | A pairing request and its receipts in `~/.omega/pairing/pairings.json`, and no model credential: for a box with no browser, approved from another Omega install that shares its Omega home (`$OMEGA_HOME`, such as a mounted home directory). Approval from a browser on another machine needs a pairing endpoint the public CLI does not ship; the box prints an approval link only when `OMEGA_PAIR_URL_BASE` names one |
| `omega login <vendor> --oauth` | OAuth token (or user-owned API key for OpenRouter and Poe) in `~/.omega/connect.json` for a supported OAuth vendor (`anthropic`, `openai`, `openai-chatgpt`, `google`, `vertex`, `github-copilot`, `openrouter`, `xai`, `gitlab`, `qwen`, `moonshot`, `huggingface`, `opencode`, `snowflake-cortex`, `digitalocean`, `poe`) or a config-declared one; `vertex` imports gcloud ADC with `--adc`, stored mode `0600`. Config-declared providers use `oauth` endpoints from `~/.omega/providers.json`, or RFC 8414 discovery when only `issuer` is supplied. Google supports **Gemini / AI Ultra subscription (Sign in with Google)** through Google's official installed-app OAuth registration, with PKCE loopback or headless code paste; set `OMEGA_OAUTH_GOOGLE_CLIENT_ID` and `OMEGA_OAUTH_GOOGLE_CLIENT_SECRET` to the registration Gemini CLI ships (without a client ID, sign-in exits `2`), and existing `~/.gemini/oauth_creds.json` credentials can be imported read-only with `--reuse`. For GitHub Copilot, an existing editor login from `~/.config/github-copilot/apps.json` is imported read-only before device OAuth. Shows only that vendor's terms notice; unsupported vendors exit `2`. |
| `omega auth login --azure --reuse --resource <name>` | Imports an Entra bearer token from the official Azure CLI (`az account get-access-token`) read-only into `~/.omega/connect.json`; set `AZURE_OPENAI_ENDPOINT` or `AZURE_OPENAI_RESOURCE` and choose the deployment with `--model`. |
| `omega login --api-key <key> [--gateway-url <url>]` / `omega login --device` | Future AGI AI Gateway session in `~/.omega/auth.json` (mode `0600`), giving one-key access to 39 frontier models |
| `omega login --provider <id> [--api-key <k> \| --oauth \| --device]` | Multi-provider keyring profile in `~/.omega/auth.json` (mode `0600`), with an API key or token also copied to `~/.omega/connect.json`; managed with `omega auth list \| providers \| switch \| remove \| refresh` |
| `omega auth status` | Nothing: it lists each Connect vendor's state in `~/.omega/connect.json` (and active Gateway config) without printing a secret |

`/login`, or Enter on **connect a model** at first launch, opens the menu below; Enter picks the highlighted row; digits `1`–`5` quick-pick a row:

In line mode, `/login` prints the commands to run in a shell (and `/login --json` lists every API key, OAuth, gateway, Console, and Claude Code command).

| Row | What it does |
| --- | --- |
| `1. Use an API key`, highlighted | A masked entry for a key from any supported provider |
| `2. Sign in with a subscription / OAuth` | Opens the per-provider picker leading with **Anthropic Claude Pro/Max (native subscription OAuth)** plus **Claude Pro/Max (via local Claude Code)**, the direct OAuth vendors (`anthropic`, `openai`, `openai-chatgpt`, `google`, `vertex`, `github-copilot`, `openrouter`, `xai`, `gitlab`, `qwen`, `moonshot`, `huggingface`, `opencode`, `snowflake-cortex`, `digitalocean`, `poe`), and **Azure OpenAI / AI Services (Azure CLI)**, displays each provider's available sign-in methods, and shows **only that vendor's own terms card** before starting OAuth |
| `3. Sign in to the Anthropic Console` | Opens the Console's API-keys page in your browser, then the same masked entry for the key you create there |
| `4. Future AGI AI Gateway` | Shows the one-key Future AGI AI Gateway login command (`omega login --api-key <key> --gateway-url <url>`) |
| `5. Reuse existing login` | Offers a read-only import of an existing Codex or Claude Code login into Omega's own store; it reports a clear error when neither credential is available |

## Subscriptions and OAuth

Anthropic Claude Pro/Max subscriptions sign in directly through the native OAuth PKCE flow (`omega login anthropic --oauth` or `omega login claude --oauth`) and can also import an existing Claude Code login read-only (`omega auth login --anthropic --reuse`) from the Claude Code credential file or the macOS `Claude Code-credentials` Keychain item; Omega copies the OAuth tokens into its own store and never modifies the source. 16 vendors sign in directly with OAuth through `CONNECT_OAUTH_PROVIDERS`, including **Google Gemini / AI Ultra subscription (Sign in with Google)**, alongside BYOK API keys (39 cloud vendors and local `ollama`/`lmstudio`, 41 Connect vendors total) and Future AGI AI Gateway. Direct OAuth credentials are saved mode `0600` in `~/.omega/connect.json`, refresh before expiry and on HTTP `401`, and `omega auth status` never prints them raw. The local Claude Code bridge remains available as `omega login claude-code`.

| Vendor | Method & command | Plan / program | Data & terms notes | Headless / SSH / CI | Alternatives |
| --- | --- | --- | --- | --- | --- |
| **Anthropic** (`anthropic`) | `omega login anthropic --oauth` or `omega login claude --oauth` (PKCE; `--device` uses code-paste) | Claude Pro / Max (native subscription OAuth) | Uses Anthropic's official OAuth flow and sends the subscription bearer token with the required OAuth beta. | Open the printed authorization URL on any browser and paste the returned code, or use `--browser` for loopback PKCE. | `omega login anthropic --api-key`, `omega login claude-code`, Gateway |
| **Anthropic Claude Code** (`anthropic`, import) | `omega auth login --anthropic --reuse` or `/login` → Reuse existing login; reads `~/.claude/.credentials.json` or the macOS `Claude Code-credentials` Keychain item read-only | Anthropic Claude Code subscription OAuth | Copies the existing Claude Code OAuth credential into Omega's own store; the source file and Keychain item are never modified; plan-billed. | Set `CLAUDE_CONFIG_DIR` to the Claude Code config directory when it is not `~/.claude`. | `omega auth login --anthropic --oauth`, `omega login claude` (metered API key), Gateway |
| **Claude Code local binary** (`claude-code`) | Select the local Claude Code route in `/login`, then `omega chat --backend claude-code` | Claude Pro / Max (local CLI) | Runs your unmodified local `claude` CLI directly; Omega reads and stores no Claude OAuth token; plan-billed. | Run `claude auth login --claudeai` on the host before `omega chat --backend claude-code`. | `omega auth login --anthropic --reuse`, `omega login claude`, Gateway |
| **OpenAI** (`openai`) | `omega login openai --oauth` (PKCE on `localhost:1455/auth/callback` or `--device` RFC 8628) | Sign in with ChatGPT (Plus / Pro) | OpenAI ChatGPT subscription terms and plan rate limits; may be region-gated; plan-billed. | Auto-defaults to device-code flow over SSH/CI/containers. | `--api-key`, `omega auth login --openai --reuse`, Gateway |
| **OpenAI ChatGPT subscription** (`openai-chatgpt`) | `omega login openai-chatgpt --oauth` (PKCE on an ephemeral `127.0.0.1/auth/callback`) | Sign in with ChatGPT (token sharing) | A user-registered Omega client receives a token-sharing scope and follows OpenAI ChatGPT subscription terms and plan rate limits. | Use `--headless` to print a PKCE URL and paste the callback URL. | `omega login openai --api-key`, Gateway |
| **Google** (`google`) | `omega login google --oauth` (Sign in with Google PKCE S256 on `http://127.0.0.1:<port>/oauth2callback`, or headless code paste at `https://codeassist.google.com/authcode`; `--reuse` imports `~/.gemini/oauth_creds.json` read-only) | Gemini / AI Ultra subscription | Official Google OAuth client; usage follows Google's Gemini subscription terms and plan limits. | Auto-defaults to code-paste over SSH, CI, and containers. | `--api-key`, `--backend vertex`, Gateway |
| **Google Vertex AI** (`vertex`) | `omega auth login --vertex --adc` (imports `${CLOUDSDK_CONFIG:-~/.config/gcloud}/application_default_credentials.json` read-only) | Google Cloud Vertex AI | Uses the official gcloud ADC authorized-user refresh token and the selected Google Cloud project; no service-account key is required for this sign-in. | Run `gcloud auth application-default login` first; Omega refreshes the imported token at expiry. | service-account key file, Gateway |
| **GitHub Copilot** (`github-copilot`) | `omega login github-copilot --oauth` (`github.com/login/device`; `--browser` for PKCE) | GitHub Copilot (Individual / Business / Enterprise) | GitHub Copilot terms and org policies; supports GHE via `--enterprise-url` or `GH_HOST`. | Device-code default everywhere (desktop, SSH, CI, containers). | `--api-key` (`GITHUB_TOKEN`), Gateway |
| **Azure OpenAI / AI Services** (`azure`) | `omega auth login --azure --reuse --resource <name>` (reads `az account get-access-token` read-only) | Microsoft Entra ID via Azure CLI | Sends the Azure CLI Entra bearer token to your Azure OpenAI or AI Services resource; usage follows your Azure subscription and resource configuration. | Run `az login` on the host first and set `AZURE_OPENAI_ENDPOINT` or `AZURE_OPENAI_RESOURCE`. | `--api-key` (`AZURE_OPENAI_API_KEY`), Gateway |
| **OpenRouter** (`openrouter`) | `omega login openrouter --oauth` (OAuth PKCE via `openrouter.ai/auth` → `openrouter.ai/api/v1/auth/keys`) | OpenRouter account (PKCE → user-owned API key) | Exchanges the code for a user-owned OpenRouter API key stored mode `0600`, billed to your OpenRouter balance. | Auto-defaults to manual PKCE code-paste over SSH/CI/containers. | `--api-key`, Gateway |
| **xAI** (`xai`, `grok`) | `omega login xai --oauth` (`auth.x.ai/oauth2/device/code`; `--browser` for PKCE) | xAI Grok (SuperGrok / X Premium) | xAI consumer subscription terms and rate limits; OAuth routes through `cli-chat-proxy.grok.com/v1`. | Device-code default everywhere. | `--api-key` (`api.x.ai/v1`), Gateway |
| **GitLab Duo / Agent Platform** (`gitlab`) | `omega login gitlab --oauth` (PKCE on `http://127.0.0.1:8080/callback`) | GitLab Duo / Agent Platform | GitLab OAuth uses the `api` scope and routes requests through GitLab's AI gateway. Supports self-managed GitLab with `--enterprise-url` or `GITLAB_INSTANCE_URL`, which exits `2` without your own client ID; the public client is used on gitlab.com. | Browser PKCE on desktop; register a public OAuth app with the exact callback and set `GITLAB_OAUTH_CLIENT_ID` for self-managed instances. | `--api-key` (`GITLAB_TOKEN`), Gateway |
| **Qwen Code** (`qwen`) | `omega login qwen --oauth` (`chat.qwen.ai/api/v1/oauth2/device/code`) | Qwen Code subscription | Qwen terms; routes OAuth inference to `api.qwen.ai/compatible-mode/v1` (default model `qwen3.8-max`). | Device-code default everywhere. | `--api-key` (`DASHSCOPE_API_KEY`), Gateway |
| **Moonshot** (`moonshot`, `kimi`) | `omega login moonshot --oauth` (`auth.kimi.com/api/oauth/device_authorization`) | Kimi Code | Moonshot subscription terms; routes OAuth inference to `api.kimi.com/coding/v1` (default model `kimi-for-coding`). | Device-code default everywhere. | `--api-key` (`api.moonshot.ai/v1`), Gateway |
| **Hugging Face** (`huggingface`, `hf`) | `omega login huggingface --oauth` (`huggingface.co/oauth/device`, scope `inference-api`) | Hugging Face Inference | Hugging Face terms; routes to `router.huggingface.co/v1`. | Device-code default everywhere. | `--api-key` (`HF_TOKEN`), Gateway |
| **OpenCode** (`opencode`) | `omega login opencode` or `omega login opencode --oauth` (`opencode.ai/console/auth/device/code`) | OpenCode Console | OpenCode terms; captures org ID and routes OAuth inference through `opencode.ai/inference/openai/v1`. | Device-code default everywhere. | `--api-key` (`opencode.ai/zen/v1`), `omega login opencode --reuse`, Gateway |
| **Snowflake Cortex** (`snowflake-cortex`) | `omega login snowflake-cortex --oauth --account <account>` (PKCE on an ephemeral `127.0.0.1:/` callback) | Snowflake Cortex account | Uses Snowflake's account-scoped OAuth endpoint and refreshes the stored token; `SNOWFLAKE_ACCOUNT` can replace `--account`. | Auto-defaults to code-paste over SSH/CI/containers; set the account env var or pass `--account`. | `--api-key` (`SNOWFLAKE_CORTEX_PAT`), Gateway |
| **DigitalOcean GenAI** (`digitalocean`) | `omega login digitalocean --oauth` (browser sign-in on `http://localhost:1456/auth/callback`, scopes `genai:read` and `inference:query`) | DigitalOcean GenAI (subscription OAuth) | Routes GenAI inference through DigitalOcean's Gradient AI platform; usage follows your DigitalOcean account, subscription and service limits; `omega auth logout digitalocean` revokes the token. | There is no code to paste: open the printed URL in a browser that can reach this machine's `localhost:1456`, or use an access token. | `--api-key` (`DIGITALOCEAN_ACCESS_TOKEN`), Gateway |
| **Poe** (`poe`) | `omega login poe --oauth` (Poe PKCE on a loopback callback) | Poe account (PKCE → user-owned API key) | Exchanges the authorization code for a Poe API key stored mode `0600`; usage follows your Poe account terms and the key's expiry. | Use `--headless` to paste the callback code over SSH/CI/containers. | `--api-key` (`POE_API_KEY`), Gateway |

Each OAuth vendor shows **only its own** terms notice before sign-in and records acceptance per vendor. In non-interactive shells, `--yes` alone is refused; pass `--accept-subscription-terms` explicitly:

<!-- verified-by: packages/cli/src/connect/oauth-providers.test.ts -->
```bash
omega auth login --openai --oauth --device --accept-subscription-terms
```

`--oauth` for an unsupported vendor (such as `omega auth login --groq --oauth`) exits `2` before any terms prompt with `OAuth sign-in isn't available for <vendor>; use \`omega login <vendor> --api-key\`.`. `omega auth status` shows redacted state and `omega auth logout <vendor>` removes a stored credential; see [`omega login`](../reference/cli/login.md) and [`omega auth`](../reference/cli/auth.md).

In full-screen chat, `/getstarted` opens the setup wizard with the same sign-in menu. `/model <name>` switches model on the current backend. A failed sign-in or setup step shows its reason; `--demo` refuses every menu choice before any sign-in.

A turn on a ChatGPT account login (Codex) has no dollar figure in `/cost`, whatever the model: it is `billed by your plan, not per token`, so a USD budget cannot count it, as the chat says ([Costs in the terminal chat](../production/cost-and-budgets.md#costs-in-the-terminal-chat); [additional interactive check calls and the `--lean` alternative](index.md#answer-display-and-check-calls)).

A Claude subscription can use native Anthropic OAuth or the local Claude Code bridge described below.

<details><summary>Source</summary>

The login methods, five-choice picker and pairing flow are `packages/cli/src/auth-command.ts:398-531`, `:1618-1628`. Pairing approves through a store under the Omega home, and the approval link needs `OMEGA_PAIR_URL_BASE` (`packages/cli/src/chat/pair-login.ts:6-24`, `packages/cli/src/chat/pair-login.ts:609`). `omega login claude` opens the Console and reads the key at `packages/cli/src/auth-claude-routes.ts:69-95`, and `omega login --reuse` checks for Claude Code at `packages/cli/src/auth-claude-routes.ts:108-118`. The acknowledgment gate runs before the ChatGPT subscription login, `packages/cli/src/auth-command.ts:1047-1078`; it wraps the warning with `formatSubscriptionTermsNotice` (`packages/cli/src/auth-command.ts:1053-1083`). The chat's menu rows and their order: `packages/cli/src/chat/tui/components/AuthOverlay.tsx:71-97`, and with a saved login found, `packages/cli/src/chat/tui/components/AuthOverlay.tsx:109-123`. The terms card and its keys: `packages/cli/src/chat/tui/components/AuthOverlay.tsx:319-366`, shown at `packages/cli/src/chat/tui/App.tsx:4464-4477`; the unoffered ChatGPT row’s retained handler asks through it and prints the browser line only after it, `packages/cli/src/chat/tui/App.tsx:4752-4768`. The chat answers the gate's question from the card (`packages/cli/src/chat/tui/oauth-login-relay.ts:65-111`) in `packages/cli/src/chat/tui/live-controller.ts:13754-13788`. The subscription OAuth clients, Anthropic's first, are `CONNECT_OAUTH_PROVIDERS` (`packages/cli/src/connect/providers.ts:130-495`), and a stored Anthropic OAuth token is used, not skipped (`packages/cli/src/connect/store.ts:571-574`, `packages/cli/src/connect/backend.ts:1402-1424`); `/getstarted` connects a model without claiming to reuse a login (`packages/cli/src/chat/help-text.ts:34`). A route built for a subscription login is plan-billed, and the ChatGPT account endpoint is by its endpoint (`packages/cli/src/providers/resolve-selection.ts:529-530`, `packages/cli/src/providers/resolve-selection.ts:576-609`).

</details>

## Your Claude subscription through Claude Code

`omega chat --backend claude-code` (terminal chat) and `omega code-worker chat --provider claude-code` (coding tasks) run your own unmodified `claude` CLI under your Claude account. Claude Code contacts Anthropic directly; Omega keeps no Claude token. `omega login --reuse`, `omega login claude-code` and `omega login`'s first choice check sign-in with `claude auth status --json` (running `claude auth login --claudeai` if needed) and make `claude-code` the default backend when none is set.

Sign in with `claude`, then allow project-file edits:

<!-- verified-by: examples/docs/chat/ch1/claude-code-route.test.ts -->
```bash
omega code-worker chat --provider claude-code --task "Fix the failing test in tests/greet.test.mjs" --sandbox-root . --permission-mode acceptEdits --allow-accept-edits
```

Omega does:

- It finds `claude` on your `PATH`, or takes the file `--claude-bin <path>` names. Without it, the command stops before running anything, saying to install Claude Code or run `omega login claude` for an API key.
- It starts `claude -p --output-format json --permission-mode <mode>` in the sandbox root (`--sandbox-root` or `--cwd`; by default the current directory) and writes the task to its standard input. `--model` and `--max-turns` are passed to Claude Code.
- It removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from Claude Code's environment, so it uses your sign-in, not a key.
- It prints the result Claude Code reports. `--json` prints the whole run (`omega-claude-code-worker-run/v0`), with its `status`: `success`, `refused` or `failed`. `--out <file>` also writes it. The exit code is 0 for `success` and 1 otherwise, with Claude Code's own message.

Claude Code asks before using some tools, and in this run nobody answers. `--permission-mode` sets what it may do without asking; the descriptions are Claude Code's own:

| `--permission-mode` | Claude Code's description | Opt-in it also needs |
| --- | --- | --- |
| `default`, when you name none | standard behavior, prompts for dangerous operations | none |
| `plan` | planning mode, no actual tool execution | none |
| `dontAsk` | don't prompt for permissions, deny if not pre-approved | none |
| `acceptEdits` | auto-accept file edit operations | `--allow-accept-edits` |
| `bypassPermissions` | bypass all permission checks | `--allow-bypass-permissions` |

Mode and opt-in come only from this command line, never the environment, config or profile. Omega always passes `--permission-mode`, never `--dangerously-skip-permissions`. `plan` and `dontAsk` need no opt-in; `dontAsk` denies tools not pre-approved. Missing or mismatched mode/opt-in and unknown modes are usage errors. `auto` is refused because its classifier approves calls outside Omega's gate.

When Claude Code refuses a tool call, the run is `refused`, not `success`. The command exits 1 and lists each call in the `permission_denials` of Claude Code's result, with the flags of the wider mode it names:

| The run's mode | A refused `Edit`, `MultiEdit`, `Write` or `NotebookEdit` inside the sandbox root | Any other refused call |
| --- | --- | --- |
| `default`, `plan` or `dontAsk` | `--permission-mode acceptEdits --allow-accept-edits` | `--permission-mode bypassPermissions --allow-bypass-permissions` |
| `acceptEdits` | `--permission-mode bypassPermissions --allow-bypass-permissions` | `--permission-mode bypassPermissions --allow-bypass-permissions` |
| `bypassPermissions` | none | none |

Both given and real paths can establish sandbox-root membership; pathless edits count too. Claude Code can still refuse through deny rules, hooks or protected paths. Other refused-call input, such as `Write` text, stays hidden.

Claude Code runs its own agent loop and tools, so the route refuses the Omega runtime's other code-worker flags. A value flag with no value or given twice, and both `--sandbox-root` and `--cwd`, are usage errors.

Every `omega code-worker` subcommand but `help`, and every `repl` slash command but `/help` and `/fresh <task>`, refuses the `--flag=value` form. Only `chat`, `continue`, a `repl` task and each delivery `mailbox-run` or `daemon` runs read a `--spend-*` flag, in either form, refusing any other shape. Other subcommands, except help, refuse it. With an argument, `/exit` and `/quit` end the REPL and refuse it.

A refused flag shows only its declared name or position; an unknown `--provider` exits 2 naming the closest names, or listing every name when none is close; an unclosed quote fails the slash command's turn with exit code 2.

> [!NOTE]
> The `claude-code` route runs your local `claude` binary without reading or storing credentials. Native Anthropic OAuth is available with `omega login anthropic --oauth`; `omega auth login --anthropic --reuse` imports an existing Claude Code login read-only into Omega's own Connect store. Use `omega login claude` for an Anthropic Console API key.

<details><summary>Source</summary>

The route's flags and their usage errors: `packages/cli/src/code-worker-claude-code-route.ts:75-114`; the permission mode and opt-ins, from the command line only: `packages/cli/src/code-worker-claude-code-route.ts:123-146`; the run and its exit code: `packages/cli/src/code-worker-claude-code-route.ts:157-201`; the text report and its refusal lines: `packages/cli/src/code-worker-claude-code-route.ts:203-235`. The route is reached from `packages/cli/src/code-worker-command.ts:1446-1452`. The `--flag=value` form refused: `packages/cli/src/code-worker-equals-form.ts:35-59`; a `--spend-*` flag checked by the spend reader where the run reaches it, and refused with exit 2 elsewhere: `packages/cli/src/code-worker-equals-form.ts:61-144`. Both are checked before any subcommand runs at `packages/cli/src/code-worker-command.ts:241-248`, after `help` at `packages/cli/src/code-worker-command.ts:236-239`, and in the REPL's slash commands but `/fresh` at `packages/cli/src/code-worker-repl-command.ts:303-313`, after `/help` at `packages/cli/src/code-worker-repl-command.ts:294-302` (the slash commands: `packages/cli/src/code-worker-repl-command.ts:380-381`); `/exit` and `/quit` with an argument: `packages/cli/src/code-worker-repl-command.ts:181-194` and `packages/cli/src/code-worker-repl-command.ts:385-396`. A refusal names a flag or a command only by a name the CLI or the REPL declares, and text glued to such a name by that name; any other flag is an unrecognised option and its position, the subcommand being argument 1, and no character of any other name is shown. An environment variable is named only when it is shaped like one: `packages/cli/src/code-worker-refusal-names.ts:17-131`; the declared names: `packages/cli/src/code-worker-declared-flags.ts:12-115`, `packages/cli/src/code-worker-repl-command.ts:382-383`, and the subcommands `omega code-worker` names: `packages/cli/src/code-worker-equals-form.ts:89-104`. An unknown `--provider` is refused with exit code 2 and the known names (and the closest when one is close), without showing the name given; one with no name after it and `--provider=<name>` exit 2 too, as the command starts and when the provider is built: `packages/cli/src/code-worker-provider-names.ts:16-67`, `packages/cli/src/code-worker-equals-form.ts:132-133`, `packages/cli/src/code-worker-provider-setup.ts:109`, the closest names `packages/cli/src/provider-name-refusal.ts:56-71`. An error about a file a flag names still names the file (`--task-file`, `--claude-bin`, "`<path>` must contain a JSON object"), and a name of capitals, digits and `_` given to `--api-key-env` or `--server-api-key-env` is shown. A permission mode the route does not run is refused without repeating it: `packages/code-worker-adapter/src/claude-code-worker.ts:145-161`. A slash command with an unclosed quote: `packages/cli/src/code-worker-repl-command.ts:287-290`, `packages/cli/src/code-worker-repl-command.ts:398-410` and `packages/cli/src/code-worker-repl-command.ts:654-723`. The `--spend-*` flags read in either form: `packages/cli/src/code-worker-spend-argv.ts:193-244`. `omega login --reuse` and the menu's first choice: `packages/cli/src/auth-claude-routes.ts:102-174`. Finding `claude`, the modes and their opt-ins (`auto` refused), its arguments and its environment: `packages/code-worker-adapter/src/claude-code-worker.ts:84-195`. The `permission_denials` it reads: `packages/code-worker-adapter/src/claude-code-worker.ts:197-256`. The run's status, the wider mode each refused call names, the refusal lines, and the run: `packages/code-worker-adapter/src/claude-code-worker.ts:294-493`. The mode descriptions in the table are the ones Claude Code 2.1.307 gives for its own `--permission-mode` values. `--provider anthropic --auth-mode oauth` refused: `packages/cli/src/code-worker-provider-setup.ts:168-177`. A stored Anthropic OAuth token is used, not skipped: `packages/cli/src/connect/store.ts:571-574`, `packages/cli/src/connect/backend.ts:1402-1424`. `omega auth logout --claude-token` asking first: `packages/cli/src/auth-command.ts:753-773`, `packages/cli/src/auth-claude-routes.ts:225-292` and `packages/cli/src/connect/store.ts:322-346`. An Anthropic API key stored over it only after asking: `packages/cli/src/auth-claude-routes.ts:294-342`, used at `packages/cli/src/auth-command.ts:1005-1011` and `packages/cli/src/setup-command.ts:357-365`; the chat stores the key without asking: `packages/cli/src/chat/auth-actions.ts:186-210`.

</details>

## Use a model on your machine or your own endpoint

`--backend ollama` and `--backend lmstudio` use those servers' default local ports and no key. For any other OpenAI-compatible server (vLLM, LiteLLM, llama.cpp, a gateway your team runs, or Ollama on another port), use `--backend gateway`:

<!-- verified-by: examples/docs/chat/ch1/local-model.test.ts -->
```bash
export OMEGA_MODEL_BASE_URL=http://127.0.0.1:8000/v1 OMEGA_MODEL=qwen3 OMEGA_MODEL_API_KEY=local
omega chat --backend gateway
```

The test runs a scripted model on a loopback port in place of your server, so the chat makes real HTTP requests. Asked to summarize the README, the model called `file_read`, then answered. The script prints the turn's tool results and reply, then what the endpoint received:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/local-model.ts timeout=90 -->
```text
tool   file_read -> ok (read 2 lines)
reply  The billing service issues invoices every Monday.

What the endpoint received:
  requests with tools: 2  model=qwen3  stream=true
  tools offered: file_list, file_read, file_write, file_delete, file_move, shell, grep, find_files, edit_file, shell_output, shell_kill, web_search, web_fetch, tool_search, remember, recall
  request 2 carries the tool result: true
```

Streaming is the provider transport; the terminal need not show each token ([default local interactive chat waits for its check decision](index.md#answer-display-and-check-calls)). The endpoint gets streaming Chat Completions requests with the chat's system prompt and core tools, and the second request carries the file the tool read. Tools, approvals, memory and sessions work as with a cloud vendor; the model must support tool calls.

`/cost` gives a turn on this backend a dollar figure only when the endpoint reports each call's cost, as the Future AGI gateway does: the chat asks for it with an `x-agentcc-include-metadata: 1` header, and the gateway returns it in US dollars as `agentcc_metadata.cost` in a stream's final chunk, or in an `x-agentcc-cost` header on a reply that is not streamed.

A cost of 0 in a stream's final chunk counts as none: the gateway writes 0 there for a call it did not price. Other turns show `the gateway reported no cost for this call`, not a price looked up by the model's name ([Costs in the terminal chat](../production/cost-and-budgets.md#costs-in-the-terminal-chat); [additional interactive check calls and the `--lean` alternative](index.md#answer-display-and-check-calls)).

To keep several endpoints, each with its own id, list them in a custom providers file named by `OMEGA_PROVIDERS_FILE`. Each entry's `kind` is `openai-compatible` or `anthropic`. Its `apiKeyEnv` names a variable that must be set, even to a dummy value for a server with no auth:

<!-- include: examples/docs/chat/ch1/custom-providers.json#L1-L13 -->
```json
{
  "providers": [
    {
      "id": "team-vllm",
      "label": "Team vLLM",
      "kind": "openai-compatible",
      "baseUrl": "http://127.0.0.1:8000/v1",
      "apiKeyEnv": "TEAM_VLLM_KEY",
      "defaultModel": "qwen2.5-coder-32b",
      "models": ["qwen2.5-coder-32b"]
    }
  ]
}
```

Then `TEAM_VLLM_KEY=... omega chat --backend team-vllm` uses it ([Pick a backend](#pick-a-backend)). An id that names a built-in vendor is ignored.

`omega providers add --openai-compatible <base-url> --auth-env <NAME> --discover` (TUI: `/provider add`) writes such an endpoint and its models to `~/.omega/models.json` instead ([Edit the model and provider list](../components/models-and-providers.md#edit-the-model-and-provider-list)).

<details><summary>Source</summary>

The local vendors are keyless with default base URLs, `packages/cli/src/connect/vendor-metadata.ts:187-205`; Ollama's follows `OLLAMA_HOST`, `packages/cli/src/connect/backend.ts:1205-1207`. `gateway` builds core's `gatewayModel` (`packages/core/src/framework.ts:4689-4700`), a Chat Completions provider, and refuses to start without `OMEGA_MODEL_BASE_URL`, `packages/cli/src/chat/backend-resolution.ts:375-388`; the chat asks for each call's cost and reads it from a stream's final chunk or a reply's `x-agentcc-cost` header (`packages/cli/src/chat/gateway-billed-cost.ts:116-148`, `packages/cli/src/chat/gateway-billed-cost.ts:233-266`). The providers file path is `packages/cli/src/chat/custom-providers/path.ts:4-10`; its entries are validated by `packages/cli/src/chat/custom-providers/normalize.ts:12-42`, and reserved vendor ids are skipped at `packages/cli/src/chat/custom-providers/load.ts:21-31`.

</details>

## Save a default for a project

Run `omega setup` to find a saved credential, enter a key, or save a local model ([details](slash-commands.md#pick-a-model)). In a script, check the answers before applying them:

<!-- verified-by: examples/docs/chat/ch1/backends.test.ts -->
```bash
omega setup --answers '{"backend":"ollama","model":"qwen3"}' --dry-run --check
omega setup --answers '{"backend":"ollama","model":"qwen3"}' --apply --check --yes
```

The dry run prints the proposed `.omega/chat.config.json` and its checks; `--apply` writes the file only after the required checks pass. From then on, `omega chat` in that project uses the saved backend. In the full-screen interface, the `/model` picker writes the same file.

First full-screen launch in an unconfigured project opens six steps: welcome, sign in, pick AI, connect tools, learn project, done. It stays closed with `--backend`, `--no-onboarding`, `--demo`, usable stored credentials or a prior dismissal. `/getstarted` or `--onboarding` reopens it. `omega doctor` checks setup read-only.

<details><summary>Source</summary>

`omega setup` and its headless flags: `packages/cli/src/setup-command.ts:162-176`. When the wizard opens: `shouldOnboard`, `packages/cli/src/chat/tui/entry.tsx:545-575`, with the stored credential checked at `packages/cli/src/chat/tui/entry.tsx:665-684` and `packages/cli/src/connect/store.ts:576-581`. Its steps: `packages/cli/src/chat/onboarding-steps.ts:24-32`.

</details>

### Pipe answers to the setup wizard

| What to run | What you see and what to do |
| --- | --- |
| From the project directory, run `omega chat --no-tui < setup-input.txt`. Start the file with `/setup wizard`, then supply one non-secret answer per question in display order. A blank line accepts the displayed default. | Look for `Setup · foreground`. To save `.omega/chat.config.json`, put `yes` at `Write this config (yes\|no) [no] ›`, followed by `/exit` on its own line. A successful write prints `setup wizard: wrote project config`. |
| Run `omega chat --no-tui` and type `/setup wizard` to check the question order before retrying. | `setup wizard: not written (declined).` means input ended before confirmation or did not approve the write. Correct the input file or use the answer-file commands above. Omit `--json`: it reports `commandError.reason: "unsupported-json-mode"` for `/setup wizard` instead of reading answers. |

## Use Vertex AI

`--backend vertex` authenticates with a Google Cloud service-account key file, not a login or API key. Set `OMEGA_VERTEX_CREDS`, and `GOOGLE_CLOUD_PROJECT` only if the file lacks `project_id`. The first nonblank path wins (`OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA`, `GOOGLE_APPLICATION_CREDENTIALS`); an invalid file does not fall through to another account. Chat verification and setup smoke checks use the same order.

The chat also uses Vertex AI when no backend is named anywhere and one of those variables is set. It says so on stderr, naming the variable and the project it bills, and `--backend echo` keeps it offline:

<!-- verified-by: examples/docs/chat/ch1/chat.live.test.ts -->
```text title="Recorded by the live test with a real key, not by CI"
omega: no --backend given, so chat is using Vertex AI (gemini-3.5-flash) because GOOGLE_APPLICATION_CREDENTIALS is set; this bills Google Cloud project "<your project>". Pass --backend echo to stay offline.
```

> [!CAUTION]
> The implicit route bills the Google Cloud project in the key file. `GOOGLE_APPLICATION_CREDENTIALS` is often set for other tools, so name a backend (or `echo`) when you do not want that.

<details><summary>Source</summary>

The notice is `vertexHouseDefaultNotice`, `packages/cli/src/chat/backend-resolution.ts:164-178`, written when the implicit route resolves at `:262-291`. An unreadable key falls through to the other backends rather than failing (`:285-290`). Verification and setup smoke credential checks use the shared resolver in `packages/cli/src/chat/provider-catalog.ts:62-73`.

</details>

## How it behaves under failure

A missing credential does not end the process: the chat opens in setup mode, says what failed and what to set, and sends nothing until you connect a model and type `/retry-start`. When input ends before the chat starts, as in a script, it exits 1; `/exit` exits 0. Unknown backend and vendor names exit 2. `omega login` refuses an unknown vendor before it writes anything, and a key prompt it cannot show:

<!-- verified-by: examples/docs/chat/ch1/setup-failures.test.ts -->
```bash
echo "hello" | omega chat --backend openai --no-tui
omega login nosuch --api-key --key placeholder
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/chat/ch1/setup-failures.ts timeout=90 -->
```text
$ echo "hello" | omega chat --backend openai --no-tui    # after the banner
  ⚠ Omega can't chat yet: openai could not start — No openai credential found.
  Fix: run `omega setup` in another terminal, then type /retry-start here.
  While you wait: /now --json shows this session · /help lists what still works · /exit quits.
  Details: startup-auth-failure — /setup --json has the full report.

  Message not sent: Omega isn't connected to an AI model yet.
  Fix: run `omega setup` in another terminal, then type /retry-start here.
  (/help shows what still works · /exit quits)
(exit 1)

$ omega login nosuch --api-key --key placeholder
Unsupported vendor: the vendor name given (not shown). Nothing was written; your stored credentials are unchanged.
Supported vendors: anthropic (claude) · openai (codex, gpt) · google (gemini) · groq · openrouter · xai (grok) · deepseek · mistral · qwen (dashscope, alibaba, tongyi) · moonshot (kimi) · zai (glm, zhipu) · nvidia (nim, nemotron) · together (togetherai) · fireworks (fireworksai) · cerebras · perplexity (pplx, sonar) · ollama · lmstudio (lm-studio, lms) · huggingface (hf) · baseten · nebius · upstage (solar) · ai21 (jamba) · siliconflow · sarvam · deepinfra (deep-infra) · sambanova (sambanova-cloud) · aimlapi (aiml) · clova (naver, clovastudio, hyperclova) · featherless · telnyx · apertis · doubleword · github-copilot (copilot, github) · opencode
Example: omega login anthropic --api-key --key <value>
(exit 2)

$ omega login groq --api-key < /dev/null    # no terminal to type the key into
No API key provided. Pass --key <value> or run interactively.
(exit 1)
```

- **A prompt given as an argument**, as in `omega chat --model openai:gpt-4o-mini "hello"`, gets no setup mode: it is one turn, which prints what failed and the fix, says the message was not sent, and exits 1 (2 for an unknown backend).
- **A wrong key** is not checked at launch: the first message gets the vendor's own error, such as a 401, and `/retry` resends it once the key is fixed.
- **A prompt given as an argument that fails after the launch**, from a wrong key, a model the server does not have or a server that is down, prints the vendor's error and the fix once and exits 1, keeping the message in the session and naming the command that reopens it with the same `--backend` and `--model`.
- **A model id the catalog does not know** for that vendor is refused at launch, with `/model` and `omega models` as the fix. A [shorthand](#model-shorthands) is checked as the model it names, and its refusal names both: `model "claude-fable-5-1" is not available on anthropic (the shorthand "fable" names it)`.
- **A local server that is not running** resolves at launch and fails on the first message with a connection error.
- **`--backend gateway` without `OMEGA_MODEL_BASE_URL`** opens in setup mode instead of calling a placeholder URL.

<details><summary>Source</summary>

Setup mode and the held message: the `setupRequired` record and the startup block, built when resolution fails in `packages/cli/src/chat/backend-resolution.ts:202-492`. The unknown-model refusal: `packages/cli/src/chat/backend-resolution.ts:294-326`; for a shorthand, the card keeps its clause (`packages/cli/src/chat/startup-runtime.ts:304-315`, `packages/cli/src/chat/startup-runtime.ts:356-360`). Keyless local servers resolve without contacting the server: `packages/cli/src/connect/backend.ts:1142-1153`. The unknown-vendor refusal, exit 2 and the closest vendors: `packages/cli/src/auth-command.ts:447-451`, `packages/cli/src/connect/vendor-argument.ts:96-115`, which shows the name only when it is a word within a typo of a vendor: `packages/cli/src/provider-name-refusal.ts:73-104`. An interactive or piped chat with an unknown backend exits 2 before it starts: `packages/cli/src/chat-command/unknown-backend-refusal.ts:27-60`. A prompt given as an argument skips setup mode: `packages/cli/src/chat-command/startup.ts:128-138`, and exits 2 for a backend the chat does not know: `packages/cli/src/chat/startup-runtime.ts:746-753`. Its turn failure, the fix and the resume command: `packages/cli/src/chat/one-shot-turn-failure.ts:75-118`.

</details>

## Limits

> [!WARNING]
> **Limits.**
>
> - `omega providers add` writes `~/.omega/providers.json` in its own format and replaces a custom providers list kept in the same file.
>
>   Keep custom providers in another file named by `OMEGA_PROVIDERS_FILE`.
>
> - LM Studio uses a fixed local port, Ollama `OLLAMA_HOST`; for another LM Studio address use `--backend gateway`.
>
> - Without a method flag, `omega login <vendor>` opens the Anthropic Console API-keys page for `anthropic` (`claude`), defaults to `--reuse` for `azure`, defaults to `--oauth` for `github-copilot`, `opencode`, `openai-chatgpt`, and `gitlab`, and defaults to `--api-key` for every other vendor.
>
>   Pass `--api-key`, `--oauth`, or `--reuse` explicitly when you want a specific method.
>
> - Amazon Bedrock is not a built-in Connect backend (`azure` is supported via API key or `omega auth login --azure --reuse`).
>
> - `omega code-worker chat --provider claude-code` runs the local code worker, while `omega chat` reaches Claude through an Anthropic API key (`omega login claude`), native Claude Pro/Max OAuth (`omega login claude --oauth` or `omega auth login --anthropic --reuse`), or your local Claude Code CLI (`omega chat --backend claude-code`).
>
>   Tests use a `claude` stand-in emitting Claude Code JSON, including refusals; CI runs no real Claude Code, so its mode descriptions and `permission_denials` are unverified against it.
>
> - Two mode-`0600` credential files exist by design: Connect vendor credentials live in `~/.omega/connect.json` (`omega login <vendor>`, `omega auth status|logout`), while Future AGI AI Gateway sessions (`--device`, `--api-key <key> --gateway-url`) and `--provider <id>` keyring profiles live in `~/.omega/auth.json` (`omega auth list|providers|switch|remove|refresh`). `omega auth remove <provider>` leaves the copy that `--provider` put in `connect.json`; `omega auth logout <vendor>` removes both.
>
> - The `google` backend reads `GEMINI_API_KEY` only, not `GOOGLE_API_KEY`.
>
## Related

<!-- cards cols=3 -->
- [Models and providers](../components/models-and-providers.md): the same vendors from code, with `vendor:model` strings.
- [The omega CLI](../get-started/cli.md): `setup`, `login`, `doctor` and the other command families.
- [Use a local model](../how-to/models/use-a-local-model.md): Ollama, LM Studio and vLLM from code.
<!-- /cards -->

## Next steps

<!-- cards cols=3 -->
- [The terminal agent](index.md): routes, teams and the task tree.
- [Sessions and context](sessions-and-context.md): resume, rewind, compact, and what the model sees.
- [Approvals and safety](approvals-and-safety.md): what the agent may do on its own.
<!-- /cards -->
