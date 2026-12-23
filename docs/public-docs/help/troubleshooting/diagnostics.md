# Diagnostics
<!-- page: type=troubleshooting status=ready applies-to=cli -->

The commands that show what Omega can see on your machine: Node.js, keys, models, MCP servers, pending tool approvals and what a run did. Run `omega doctor` first, and attach `omega doctor --json` when you [ask for help](../get-help.md).

> **Self-hosted tracing:** For Omega or the Future AGI SDKs' default HTTP transport, set `FI_TRACES_URL` to your own collector's full traces URL, for example `http://localhost:4318/tracer/v1/traces` on the Compose host (not Django's port 8000), before or together with `FI_API_KEY` and `FI_SECRET_KEY`.
>
> Keep `FI_BASE_URL` as the Future AGI API address. With neither set, trace content and both keys go to Future AGI cloud.
>
> Compose publishes port 4318 only on loopback; containers and remote clients need a collector address they can reach.

In these commands, `omega` is the CLI built in your checkout ([Installation](../../get-started/installation.md#check-your-setup)). In the transcripts, `~` is your home directory, and `v<version>`, `<n>` and `<readiness>` stand for values that differ on each machine.

## Run omega doctor first

**What you see** on a new setup:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts doctor -->
```text
$ omega doctor
omega doctor — checking your setup

  core
    ✓ Node.js · Node v<version>
    ✓ Windows shell prerequisites · not applicable
    ✓ update cache · none yet
    ✓ browser tools · <readiness>
  model
    ▲ AI connection · none connected · fix: omega login
    ✓ chat default model · no user or project chat config — connect defaults apply
    ✓ backend vendor · default backend selection
  mcp
    ✓ MCP config · no MCP servers configured
    ✓ MCP commands · no stdio servers
    ✓ MCP placeholders · no MCP servers configured
  project
    ✓ project chat config · none — defaults apply
    ✓ user config · none — defaults apply

  ▲ 1 warning: AI connection. Next: omega login
```

Each row reads: status, check, what it measured, and the command that fixes it when one does. A failing or warning row with no such command ends with what a healthy setup looks like, in parentheses; `--json` carries that for every check. The last line counts the warnings, names them and gives the first fix command. The `▲ AI connection` warning is expected before you connect a vendor; the keyless examples need none. On Linux without unprivileged user namespaces, as on stock Ubuntu 24.04, a `▲ shell sandbox` row in `core` adds a second warning; the table below says what it means.

**What it checks.** Without `--fix` it only reads. It exits 1 when any check fails (`✗`), and 0 otherwise, warnings included:

| Check | Fails (`✗`) or warns (`▲`) when | Fix it names |
| --- | --- | --- |
| Node.js | ✗ the major version is below 22; ▲ the version cannot be read | `nvm install 22` |
| Windows shell prerequisites | ✗ on Windows, Git is missing, or neither Git Bash nor WSL is installed; other systems read `not applicable` | [the installation guide](../../get-started/installation.md#before-you-start) |
| update cache | ▲ `~/.omega/update-check.json` is unreadable, its last check is in the future, or its count of updates behind is not a number of 0 or more | `omega update --check` |
| shell sandbox | ▲ this host cannot give chat's shell its Linux mount namespace, so the home folder's credential stores stay readable, or cannot hold a local sandbox with `network: "none"`; the row appears only then | the host-wide `sysctl` where a kernel setting is the cause; [`omega doctor sandbox`](../../reference/cli/doctor.md#this-hosts-sandbox) lists every fix |
| AI connection | ▲ no stored vendor or recognized non-empty API-key environment variable is found; an environment-only key counts and is shown as not stored | `omega login` |
| chat default model | ▲ project chat is pinned to the offline `echo` model | `omega doctor --fix` or `omega login` |
| backend vendor | ▲ the project chat backend is not a vendor the CLI knows | `omega login` |
| MCP config | ✗ a server in `~/.omega/config.json` has no name, or no command or URL; ▲ servers are declared in the project file, which does not load them | |
| MCP commands | ✗ a stdio server's command is not on `PATH` | |
| MCP placeholders | ✗ an entry still holds a `<placeholder>` | |
| project chat config | ✗ `.omega/chat.config.json` is not a JSON object; ▲ the chat does not use a setting in it, for example one that your own config overrules | |
| user config | ✗ `~/.omega/config.json` is not a JSON object; ▲ the chat does not use a setting in it | |

**Related:** [omega doctor](../../reference/cli/doctor.md)

<details><summary>Source</summary>

The checks and their order: `packages/cli/src/doctor/checks.ts:54-65`, `packages/cli/src/doctor/checks.ts:75-330`, `packages/cli/src/doctor/checks.ts:379-401`. The connected vendors include those stored in `~/.omega/connect.json` and those with a recognized non-empty API-key environment variable; environment-only vendors are shown as not stored (`packages/cli/src/doctor/doctor-command.ts:98-101`, `packages/cli/src/doctor/checks.ts:146-171`). The exit status: `packages/cli/src/doctor/doctor-command.ts:202-214`, `packages/cli/src/doctor/doctor-command.ts:239-245`, `packages/cli/src/doctor/doctor-command.ts:264-268`.

</details>

## ✗ MCP commands · "search": command "no-such-mcp-server" not found on PATH

**What you see** when a server's command is missing, and when a copied entry still holds a placeholder:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts doctor-mcp -->
```text
$ omega mcp add search no-such-mcp-server
Added MCP server 'search' (user scope, gated). Run 'omega chat' to use its tools.

$ omega mcp add files node "<path to server.mjs>"
Added MCP server 'files' (user scope, gated). Run 'omega chat' to use its tools.

$ omega doctor
  …
  mcp
    ✓ MCP config · 2 server(s) configured
    ✗ MCP commands · "search": command "no-such-mcp-server" not found on PATH · (every stdio server's command on PATH — install it or correct the entry (omega mcp get <name>))
    ✗ MCP placeholders · "files" still contains literal "<path to server.mjs>" — a template value was never filled in · (real values in place of <placeholders> — edit ~/.omega/config.json)
  …
  ✗ problems found
(exit status 1)
```

**Why.** `omega mcp add` saves an entry even when its command does not exist, so the mistake shows up only when the server is started. The doctor checks every saved entry.

**Fix.** Install the command, or correct the entry: `omega mcp get <name>` shows it, and `omega mcp remove <name>` deletes it. Then probe it with [`omega mcp test`](#omega-mcp-test-probes-one-server).

**Related:** [Tools and MCP](tools-and-mcp.md) · [omega mcp](../../reference/cli/mcp.md)

<details><summary>Source</summary>

`packages/cli/src/doctor/checks.ts:290-327`.

</details>

## ▲ chat default model · chat pinned to the offline 'echo' model

**What you see** with a vendor connected and the project's chat set to `echo`:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts doctor-fix -->
```text
$ omega doctor
  …
    ▲ chat default model · chat pinned to the offline 'echo' model while anthropic is connected — replies are fake · backend from ./.omega/chat.config.json · model from ~/.omega/config.json · fix: omega doctor --fix
  …
  1 fixable issue — re-run `omega doctor --fix` to repair:
    • point the chat default at anthropic (currently claude-opus-5-5) in project config ./.omega/chat.config.json
  …
  ▲ 1 warning: chat default model. Next: omega doctor --fix

$ omega doctor --fix
  …
    ✓ chat default model · backend=anthropic · model=claude-opus-5-5 · backend from ./.omega/chat.config.json · model from ./.omega/chat.config.json
  …
  ✓ fixed: point the chat default at anthropic (currently claude-opus-5-5) in project config ./.omega/chat.config.json → wrote anthropic/claude-opus-5-5 (backed up to ./.omega/chat.config.json.bak)
  …

$ cat .omega/chat.config.json
{
  "backend": "anthropic",
  "model": "claude-opus-5-5"
}
```

**Why.** `echo` repeats your message instead of calling a model, so chat looks broken.

**Fix.** The `omega doctor --fix` command sets `backend` and `model` to the connected vendor and its current default model. It first copies an existing project config to `chat.config.json.bak`; otherwise it creates a project override without a backup. It keeps your other settings. This is the only repair `--fix` makes.

**Related:** [omega doctor](../../reference/cli/doctor.md)

<details><summary>Source</summary>

`echo` answers `Echo: ` and your last message (`packages/core/src/models.ts:612-620`). The check and the repair: `packages/cli/src/doctor/checks.ts:183-207`, `packages/cli/src/doctor/fixes.ts:31-51`, `packages/cli/src/doctor/doctor-command.ts:221-236`.

</details>

## omega doctor --server shows what a Studio server serves

`omega doctor --server <url> --token-file <path>` checks a Studio server instead of this machine. It covers reachability and latency, the token file and token, the server's protocol and version, and clock skew, then lists which route families (runs, threads, prompts, projects and more) the server serves. It sends only GET requests, does not follow redirects, and exits 1 when a check fails. Plain `omega doctor` checks only this machine, whatever `OMEGA_RUNS_SERVER` or a profile holds. An older server shows newer families as not on this server. The checks, the timeout and the `--json` document are in [omega doctor](../../reference/cli/doctor.md#check-a-studio-server).

## omega doctor --json for an issue report

**What you see.** The command prints one line of JSON, an `omega-doctor-report/v1` document. Its fields, for the new setup above:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts doctor-json -->
```text
protocol: omega-doctor-report/v1
ok: true  summary: {"ok":11,"warn":1,"fail":0}
checks: node=ok, windows-prerequisites=ok, update-cache=ok, credentials=warn, chat-backend=ok, backend-vendor=ok, mcp-config=ok, mcp-command=ok, mcp-placeholder=ok, chat-config=ok, user-config=ok, browser=ok
exit status 0
```

Each check also carries `label`, `measured`, `expected` and, where one exists, `fixCommand`. `ok` is `false`, and the exit status 1, when any check fails. The credentials check records vendor names and whether credentials are available.

**Related:** [Get help](../get-help.md)

<details><summary>Source</summary>

`packages/cli/src/doctor/doctor-command.ts:165-173`, `packages/cli/src/doctor/doctor-command.ts:239-245`, `packages/cli/src/doctor/checks.ts:37-51`. The credentials check reads only vendor names, from the connect store and from API-key environment variables (`packages/cli/src/doctor/doctor-command.ts:98-100`, `packages/cli/src/doctor/checks.ts:146-171`).

</details>

## omega auth status shows which vendors have a key

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts auth-status -->
```text
$ omega auth status
omega auth · store: ~/.omega/connect.json
ToS acknowledged for subscription/OAuth paths: no

  anthropic: apiKey (manual) secret(anthropic-apiKey:…-key)
  not configured (39): openai, google, groq, openrouter, xai, deepseek, mistral, qwen, moonshot, zai, nvidia, together, fireworks, cerebras, perplexity, ollama, lmstudio, huggingface, baseten, nebius, upstage, ai21, siliconflow, sarvam, deepinfra, sambanova, aimlapi, clova, featherless, telnyx, apertis, doubleword, github-copilot, opencode, poe, snowflake-cortex, azure, gitlab, digitalocean
```

It lists every vendor the CLI can sign in to. A stored key shows only its last 4 characters, and a key found only in the vendor's variable reads `apiKey (env <VARIABLE>) — not stored; available as a fallback`. `omega run --backend` and `omega chat` read this store. `runAgent` does not: it reads the vendor's variable, such as `ANTHROPIC_API_KEY`.

**Related:** [Models and keys](models-and-keys.md#provider-unavailable-no-openai-credential-found) · [omega auth](../../reference/cli/auth.md)

<details><summary>Source</summary>

The listing is `packages/cli/src/startup-fast-path.ts:568-615`, and the preview `packages/cli/src/connect/redacted-secret.ts:63-69`. The CLI resolves a backend's key from this store, the variable or a key file (`packages/cli/src/connect/backend.ts:1050-1086`). `createProviderFromModel` reads only `apiKey` or the variable (`packages/core/src/models.ts:7251-7252`).

</details>

## omega provider check shows which key a model would use

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts provider-check -->
```text
$ omega provider check google/gemini-3.5-flash
no_credential: No google credential is configured here. Store one with `omega login google --api-key`, or set GEMINI_API_KEY.
(exit status 1)

$ GEMINI_API_KEY=placeholder-not-a-key omega provider check google/gemini-3.5-flash
key found  google/api/gemini-3.5-flash  transport=chat-completions  credential=env  (not checked with google)
```

It runs the same resolver as `omega chat --model <provider>/<model>`, without sending a request. `credential=` names the source: `account`, `env`, `key-file` or `keyless`. A found key is not checked with the vendor. `--live` checks an Anthropic or OpenAI key: one `GET /v1/models` to `api.anthropic.com` or `api.openai.com` with the key, through the same transport as a run. It prints `active` and exits 0, or exits 1 with `refused` (the vendor's status and reason, the key masked), `unreachable` (the `Could not reach <host>` line) or `not checked` (any other answer). `--live` checks only routes that use the vendor's own host. For a route whose `baseUrl` names another host, or no readable host, it prints `not checked` and the reason, sends nothing and exits 1. Without `--live`, nothing is sent.

**Related:** [Register from the CLI](../../components/models-and-providers.md#register-from-the-cli)

<details><summary>Source</summary>

`packages/cli/src/providers/providers-command.ts:569-660`, `packages/cli/src/providers/resolve-selection.ts:68`. `omega chat --model` calls the same `resolveModelSelection`: `packages/cli/src/chat/backend-resolution.ts:555-564`.

</details>

## omega models lists the models the CLI knows

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts models -->
```text
$ omega models --provider google --grep 3.5-flash
No models.dev snapshot cached — showing built-in providers only.
Run a chat once (or `omega setup`) to populate ~/.omega/models-dev.json.

Google (Gemini) (google) — 2 models
  gemini-3.5-flash
  gemini-3.5-flash-lite

Filter: `omega models --provider <id>` · `omega models --grep <text>` · `--json`
```

`--grep` keeps the names that contain its text; without it, Google lists every Gemini and Gemma model in the CLI's bundled catalogue. `omega model list` and `omega model catalog` print the same list. It grows once the CLI has cached the models.dev catalogue, which it does not fetch while `OMEGA_OFFLINE=1`. A name missing here can still work: the vendor decides ([404](model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-404)).

**Related:** [omega model](../../reference/cli/model.md)

<details><summary>Source</summary>

`packages/cli/src/cli-main.ts:1038-1055`, `packages/cli/src/connect/models-dev.ts:177`.

</details>

## omega mcp test probes one server

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts mcp-test -->
```text
$ omega mcp add notes node notes-server.mjs
Added MCP server 'notes' (user scope, gated). Run 'omega chat' to use its tools.

$ omega mcp test notes
MCP probe "notes" (user scope)
  transport: stdio · node notes-server.mjs
  enabled:   yes
  auth:      none required
  status:    ✓ connected (<n>ms) · 3 tools
  tools:     3 — add_note, list_notes, server_env

$ omega mcp add search no-such-mcp-server
Added MCP server 'search' (user scope, gated). Run 'omega chat' to use its tools.

$ omega mcp test search
MCP probe "search" (user scope)
  transport: stdio · no-such-mcp-server
  enabled:   yes
  auth:      none required
  status:    ✗ not connected (<n>ms)
  ⚠ MCP "search" — command "no-such-mcp-server" not found on PATH · install it, then restart chat to re-bridge
    details: MCP server 'search' unavailable: spawn no-such-mcp-server ENOENT
  retry:     omega mcp test search
(exit status 1)
```

It connects to the server and lists its tools; it reads the configuration and writes nothing. It exits 0 when the server connected, 1 when it did not or no server has that name, and 2 on a bad command line. The server is [cookbook 16](../../../../examples/cookbook/16-mcp-notes-agent/README.md)'s.

**Related:** [Tools and MCP](tools-and-mcp.md) · [MCP](../../integrations/tools/mcp.md)

<details><summary>Source</summary>

`packages/cli/src/mcp-command.ts:537-540`.

</details>

## omega permissions list and omega audit logs list

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts permissions-audit -->
```text
$ omega permissions list
Tool permission queue: .omega/tool-permissions.json
Requests: 0

$ omega audit logs list
(no audit entries)
```

`omega permissions list` shows the tool-permission requests in the project's queue, each with its status. `omega audit logs list` reads the authorization ledger, `.omega/audit-log.json` by default, newest first, and does not change it.

**Related:** [Durable requests and grants](../../components/approvals-and-hitl-durable.md#durable-requests-and-grants) · [Governance and audit](../../production/governance-and-audit.md)

<details><summary>Source</summary>

`packages/cli/src/permissions-command.ts:63`, `packages/cli/src/permissions-command.ts:250-260`, `packages/cli/src/audit-command.ts:9-19`, `packages/cli/src/audit-command.ts:86-88`.

</details>

## Record what a run did

Set `OMEGA_TRACE_FILE`, and the run writes its trace events to that file, a JSON array. The command below reads this `agent.json`, which uses the `echo` model, so it needs no key:

<!-- include: examples/docs/help/troubleshooting/hl1/diagnostics/agent.json -->
```json
{
  "id": "helper",
  "name": "Helper",
  "instructions": "Answer in one sentence.",
  "model": "echo"
}
```

For automatic tracing, see [Automatic trace export policy](../../production/observability.md#automatic-trace-export-policy).

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl1/diagnostics/transcripts.ts trace -->
```text
$ OMEGA_TRACE_FILE=run-trace.json omega run --spec agent.json \
    --input "What is the capital of Portugal?"
Echo: What is the capital of Portugal?
ran helper (agent.json, model echo) · to run it in Studio and see each step: omega dev

run-trace.json: 6 events
  run.started
  agent.contract.evaluated
  run.checkpointed
  model.requested
  model.responded
  run.finished
```

The last lines list the kinds of the events in the file. The variable works the same for an SDK program that passes no `trace` option.

**Related:** [See your run](../../get-started/see-your-run.md) · [Observability](../../production/observability.md) · [Tracing variables](../../reference/env.md#tracing)

<details><summary>Source</summary>

`omega run` tees its trace into the default sinks (`packages/cli/src/cli-main.ts:1553-1556`), which add a file sink when `OMEGA_TRACE_FILE` is set (`packages/core/src/default-trace-sink.ts:280-294`, `packages/core/src/default-trace-sink.ts:407-422`). The runtime uses the default sink when no `trace` is given (`packages/core/src/runtime.ts:2382-2384`).

</details>

## Local history is not Observe export

A local record does not prove that a remote collector accepted a trace:

| Record | Where to read it | Persistence |
| --- | --- | --- |
| `InMemoryTraceSink` | `list(result.traceId)` in the same process | Lost on process exit |
| `OMEGA_TRACE_FILE` / `FileTraceSink` | Read the JSON file; [See your run](../../get-started/see-your-run.md#1-write-the-trace-to-a-file) | File on that machine |
| `omega web` history | That server's Traces tab | In memory; only the runs it served, not an imported trace file |
| `omega dev` history | Studio for that project; startup prints its store path | Local store, separate from remote export |
| Future AGI Observe | The configured workspace/project in Future AGI | Requires a receiving service and successful export |

**First action:** inspect the local record before changing credentials or replaying a task. A failed export does not mean the model or tool failed; replay can repeat effects.

<details><summary>Source</summary>

Local sink selection: `packages/core/src/default-trace-sink.ts:281-309`; web trace listing: `packages/cli/src/web-command.ts:569-573`; Studio store and startup path: `packages/cli/src/dev/dev-start.ts:203-204`, `packages/cli/src/dev/dev-print.ts:96`; export failures are counted, not thrown into the run: `packages/core/src/futureagi-tracing.ts:150-158`.

</details>

## Check FI configuration without printing credentials

Automatic Future AGI export needs **both** nonblank `FI_API_KEY` and `FI_SECRET_KEY`. Model-provider credentials are separate. `OMEGA_FI_TRACING=off` disables automatic FI export; it does not disable OTLP or an exporter your code creates.

Call this helper in the same environment as the running application. It reads configuration only: no exporter, authentication probe or credential values. “Configured” is not a delivery receipt or proof that a particular runtime attached it.

<!-- include: examples/docs/help/troubleshooting/tracing-state/state.ts -->
```ts
import { resolveFutureAgiTracingConfig } from "@omega/core";

/** Inspect automatic FI configuration without creating an exporter or printing any values. */
export async function main(env: Readonly<Record<string, string | undefined>> = process.env) {
  const missing = ["FI_API_KEY", "FI_SECRET_KEY"].filter((name) => !env[name]?.trim());
  const config = resolveFutureAgiTracingConfig(env);
  const state = {
    credentials: missing.length === 0 ? "both present (not validated)" : `missing: ${missing.join(", ")}`,
    automaticFutureAgi: config === undefined ? "not configured" : "configured (delivery not checked)",
    contentCapture: config === undefined ? "not applicable" : config.captureContent ? "on" : "off"
  };
  console.log(JSON.stringify(state, null, 2));
  return state;
}
```

<details><summary>Source</summary>

Credential, off-switch and content resolution: `packages/core/src/futureagi-tracing.ts:58-82`. The checked snippet uses synthetic credentials and an injected transport, not authentication against the Future AGI cloud.

</details>
<a id="an-explicit-sink-does-not-always-mean-local-only"></a>

## An explicit sink can coexist with a remote exporter
An explicit `trace` bypasses the default file/OTLP choice, but the runtime still attaches the Future AGI exporter beside it when both `FI_API_KEY` and `FI_SECRET_KEY` are set and `OMEGA_FI_TRACING` is not `off`. This holds for `runAgent` with a `trace` option, `createOmega` and `new OmegaRuntime`. For a local-only trace, set `OMEGA_FI_TRACING=off` (or leave a key unset) before constructing the runtime. `autoTracing: false` on a runtime also opts it out of automatic attachment. Neither setting stops network calls from models, tools, judges or explicitly constructed exporters.

With both FI credentials nonblank and no off switch (`OMEGA_FI_TRACING` off, `OMEGA_TRACE_EXPORT_MODE=off`, `autoTracing: false`), an explicit sink gets the automatic Future AGI exporter beside it, exactly as the default sink does. The core runtime has no separate setting that enables FI tracing for an explicit sink. The Omega Agents harness differs: it attaches only when `OMEGA_AGENTS_TRACE=fi` is set.

<details><summary>Source</summary>

Current attachment, including for an explicit `trace`: `packages/core/src/runtime.ts:2382-2385`, `packages/core/src/futureagi-tracing.ts:326-333`; agents harness gate: `packages/agent-harness/src/agents/create.ts:169,196-199`.

</details>

## Content capture is a separate choice

Prompts, answers and tool payloads stay out of automatic FI exports unless `OMEGA_FI_CAPTURE_CONTENT=true`. Export stays enabled without them: names, timing, token counts and identifiers still travel. Tool descriptions stay in the process when content capture is off. Keep sensitive data out of those labels. Redaction is not a guarantee that arbitrary personal or secret data is removed.

This setting does not erase existing traces, change local files, or configure another exporter. [Studio content capture off](../../reference/cli/dev.md#studio-content-capture-off) describes `--content-lane=off`, which controls the Studio content lane, not FI export. Configure the FI switch separately. Review the [content contract](../../integrations/observability/futureagi.md#content-and-redaction) before enabling remote capture.

<details><summary>Source</summary>

FI content gate: `packages/core/src/futureagi-content.ts:47-52`, `packages/core/src/futureagi-content.ts:111-119`; Studio content lane: [dev command options](../../../../packages/cli/src/dev/dev-command.ts).

</details>

## No trace appears remotely

Missing credentials and disabled export are configuration states, not setup exceptions. Fix the state that actually applies:

| State or refusal | First safe recovery action |
| --- | --- |
| Either FI credential missing or blank | If remote export is intended, supply the missing member of the workspace's credential pair to the application process, then restart it. Do not paste values into diagnostics. |
| `OMEGA_FI_TRACING` is off | Keep it off for local work. For intentional remote export, unset it in the application environment and restart; do not change model credentials. |
| Explicit sink and both FI credentials set, but `autoTracing: false` on the runtime | That runtime does not attach Future AGI. Remove `autoTracing: false` only if that additional destination is intended. |
| `401` / `403` from the receiver | Ask the workspace operator to verify or replace the credential pair and its access. Do not keep rerunning the task. |
| Wrong endpoint / `404` | Set `FI_TRACES_URL` to the collector's full traces URL. Compose clients on the Docker host use `http://localhost:4318/tracer/v1/traces`, not port 8000. Leave `FI_BASE_URL` as the Future AGI API address. |
| Timeout, network failure, `408`, `429` or `5xx` | Inspect exporter counters and receiver health first. Transient retries are bounded; exhausted traces are dropped, not durably queued for later delivery. |
| Export accepted but absent from the expected project | Check `FI_PROJECT_NAME`; otherwise the project name follows the agent's name. |
| Prompt content absent but spans present | Check the capture setting; do not enable content capture just to fix a missing trace. |

A managed destination requires an operator-provided receiving service, valid workspace credentials and authorized access to Observe. An installed CLI or a printed link does not show that the managed service is available. You can use local history without those prerequisites.

<details><summary>Source</summary>

URL and project resolution: `packages/core/src/futureagi-tracing.ts:68-94`; headers and bounded retry: `packages/core/src/futureagi-tracing.ts:146-158`, `packages/core/src/futureagi-tracing.ts:183-215`; counters: `packages/core/src/futureagi-tracing.ts:241-244`.

</details>

## The local web console refuses to start

Use the existing refusal rather than adding FI credentials: these errors concern the local server or its model, not Observe export.

| Refusal | First safe recovery action |
| --- | --- |
| Gateway needs an OpenAI-compatible endpoint | Set `OMEGA_MODEL_BASE_URL` to your intended endpoint, or explicitly choose `echo` for a keyless local check. |
| Connect vendor credential missing (for example, `openai` or `groq`) | Run `omega login <vendor> --api-key` for that vendor. `omega login --help` lists Connect vendors; FI credentials do not authenticate model calls. |
| Native-only provider credential or configuration missing (for example, `cohere`) | Set the environment variable or configuration named by the refusal, then restart. For `omega web --backend cohere --model command-a`, supply `COHERE_API_KEY` (or `CO_API_KEY`) to the application process; `omega login cohere` is not supported. |
| Vertex credential file missing | Configure the documented Vertex credential path; see [Models and keys](models-and-keys.md). |
| Unsupported backend, or model without backend | Choose a supported `--backend`; pair `--model` with it. |
| Missing or invalid flag value / unknown flag | Use the space-separated spelling and a value shown by `omega web --help`. |
| `--port` is not an integer from 0 to 65535 | Use `--port 0` to request an available port, then open the printed loopback address. |
| Invalid `--max-output-tokens` | Supply a positive whole number within the documented range; do not remove a deliberate budget to bypass validation. |
| Missing or invalid `--spec` | Correct the file path or validate the spec before restarting. |
| Non-loopback host refused | Bind `127.0.0.1`; do not bypass the refusal merely to view a local trace. |
| Request rejected for host or cross-origin | Open the server's own loopback page instead of an unrelated web page. |

<details><summary>Source</summary>

[Web console setup and options](../../deploy/web-gui.md#options); backend resolution: `packages/cli/src/web-command.ts:171-206`; CLI validation and loopback refusal: `packages/cli/src/web-command.ts:1813-1870`; request origin checks: `packages/cli/src/web-command.ts:357-396`.

Connect's vendor list: `packages/cli/src/connect/store.ts:53-91`; login vendor validation: `packages/cli/src/auth-command.ts:499-506`; native-only fallback and named configuration refusals: `packages/cli/src/backend-provider.ts:47-61`, `packages/cli/src/run-spec-file.ts:154-175`.

</details>

## Related

- [Troubleshooting](index.md): find the page for your error.
- [Get help](../get-help.md): what to attach to an issue.
- [CLI reference](../../reference/cli/index.md)
- [Environment variables](../../reference/env.md#network-and-updates)
