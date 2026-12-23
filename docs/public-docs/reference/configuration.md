# Configuration
<!-- page: type=reference status=stub -->

Which setting wins (flags, environment, spec, defaults), the `.omega/` layout, and every file the runtime reads or writes.

## omega serve project settings

In `omega.studio.json`, `threads: { ttlMinutes: 60, sweepMinutes: 5 }` enables idle-thread cleanup for `omega serve`, not `omega dev`. Both values are positive safe integers; `sweepMinutes` defaults to 5, and omitting `ttlMinutes` disables cleanup. Expiry uses the API's effective `updatedAt`, including the latest linked run, and rechecks activity atomically before deletion. Threads refreshed since selection survive. Cleanup runs as the operator through standard deletion, removing runs and idempotency records while retaining threads with nonterminal or unknown runs. Sweeps run serially, log failures for retry, and stop on drain or close. Set an individual thread's override with `ttl: { strategy: "delete", ttlMinutes: 60 }` on `POST /studio/v1/threads` or `PATCH /studio/v1/threads/{id}`; minutes must be an integer from 1 through 525600. Responses expose the persisted override. PATCH replaces it, `ttl: null` clears it, and omitting `ttl` preserves it. Invalid TTL returns `400 invalid_request` without changing the thread. A thread override takes precedence over the server default and is swept even without a server TTL; with neither configured, the thread is retained. Each sweep sends at most 100 expired threads to DELETE and the next sweep resumes after the last one tried. A Python `langgraph.json` imported project can set the same server default with [`checkpointer.ttl`](../deploy/langgraph-json.md#thread-expiry-checkpointerttl), which applies only to threads created after it took effect; setting it together with `ttlMinutes` is refused.

<details><summary>Source</summary>

- `packages/agent-server/src/serve/thread-ttl.ts:82-140`: Cleanup scheduling, operator requests, retries and shutdown.
- `packages/studio/src/routes/threads.ts:266-285`, `packages/studio/src/routes/threads.ts:344-346`, `packages/studio/src/routes/threads.ts:368-369`: Terminal-run checks and atomic effective-activity revalidation.

</details>

## Hard-budget output allowance

Configure `spendBudget.reserveOutputTokens` on `createOmega`, `runAgent` or `OmegaRuntime`.
It is a positive safe integer, measured in **generated tokens including reasoning**, not a guaranteed
visible-answer length. This setting has **no environment-variable override**; setting a model or
provider environment variable does not change it. Core owns this policy, including for physical
attempts behind retry/fallback/model routers.

The per-call allowance is resolved in this order:

1. The model request's explicit `maxOutputTokens`.
2. The policy's explicit `spendBudget.reserveOutputTokens`.
3. The provider's valid declared `limits.outputTokens.value`, bounded to 1,024–8,192.
4. If no valid limit was declared and `capabilities.reasoning.value` is `yes`, 8,192 combined tokens.
5. Otherwise, 1,024 tokens. An unknown capability is not treated as reasoning support.

In hard (`block`) mode, the remaining token/USD budget may lower **any** allowance, and a call that
cannot afford one output token is refused. Reasoning headroom does not increase the run's spend ceiling
or override an explicit cap. Declare a lower route limit or set `reserveOutputTokens` if an
uncatalogued endpoint cannot accept 8,192. Warn-mode estimates remain advisory and retain their
1,024-token default.

<!-- include: examples/docs/reference/output-allowance.ts#L1-L17 -->
```ts
import { createProviderFromModel, runAgent, type ModelProvider } from "@omega/core";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-4o-mini")
) {
  const agent = { name: "Designer", instructions: "Explain clearly.", model: provider.id };
  const result = await runAgent(agent, "Explain the design", {
    providers: [provider],
    spendBudget: { maxRunTokens: 20_000, reserveOutputTokens: 8_192 }
  });
  if (result.outputTruncation?.reason === "output_limit") {
    console.warn("truncated: output limit", result.outputTruncation.providerStopReason);
  }
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
```

Provider APIs commonly share one generated-token cap between thought and answer. More headroom
reduces starvation; it cannot guarantee a complete answer, especially near the run's hard ceiling.
For separate thinking-budget controls supported by a provider, see
[model parameters](../how-to/models/set-model-parameters.md). No automatic continuation is purchased
when a nonempty text answer is cut short.

An output-limit stop (`length`, `MAX_TOKENS`, `max_tokens`, `max_output_tokens`) is explicit:

- `RunOutput.outputTruncation` is `{ reason: "output_limit", providerStopReason: <verbatim stop> }`;
  `content` is still the exact partial answer. The TypeScript SDK returns the same field.
- Runtime and durable `run.finished` receipts carry `outputTruncated: true` and `outputTruncation`;
  the durable run's stored `output` retains it. `succeeded` means execution returned normally, **not**
  that the answer is complete. Runtime result metadata also carries the flag for existing consumers.
- Stream JSON summaries, turn records, and workflow turn receipts retain the structured outcome.
  Plain CLI, line chat and TUI show **truncated: output limit**, including after streamed text.
- The detector follows single and nested core `modelRouter` envelopes. Tools from a capped turn
  remain not-run even if their arguments parse successfully. A recovered later answer is not marked
  truncated merely because an earlier tool turn was cut.

A short answer with an ordinary stop, or a provider that reports no stop, is not guessed to be
truncated. See [cost and budgets](../production/cost-and-budgets.md#spendbudget) for pricing and
hard-budget preflight behavior.

## Model registry: `models.json`

New models and providers arrive faster than releases. The model registry lets you add them yourself: a file that Omega layers over its built-in and refreshed model catalog when it reads it.

| File | Scope | Wins over |
| --- | --- | --- |
| `~/.omega/models.json` (or `models.yaml`, `models.yml`) | your user, in the active profile's Omega home | the catalog |
| `<project>/.omega/models.json` (or `.yaml`, `.yml`) | one project | the global file, field by field, except where a provider of yours connects |

The `omega models` and `omega providers` commands change a YAML file in place: your comments, order and layout stay. When a command cannot do that safely, it changes nothing and says why.

The file can add OpenAI-compatible providers, add or change models (context window, output limit, price, capabilities, default effort), hide models, and set compaction overall or per model:

<!-- include: examples/docs/reference/configuration/models.yaml -->
```yaml
# ~/.omega/models.yaml (or models.json). A project's .omega/models.yaml wins over it, except for a provider defined here.
version: 1
providers:
  my-vllm:
    label: My vLLM
    baseUrl: https://vllm.example.com/v1
    auth:
      env: MY_VLLM_API_KEY
    headers:
      X-Team: agents
models:
  - id: qwen3-coder-30b
    provider: my-vllm
    name: Qwen3 Coder 30B
    contextWindow: 262144
    maxOutputTokens: 32768
    pricing: {input: 0.1, output: 0.4}
    capabilities:
      tools: true
      reasoning: [low, high, max]
    defaultEffort: high
  - id: claude-sonnet-4-6
    provider: anthropic
    contextWindow: 1000000
    compaction:
      autoCompactPercent: 80
      strategy: tool-gist
hide:
  - "openai/*-preview"
compaction:
  autoCompactPercent: 85
  strategy: keep-recent
  keepRecentTurns: 6
```

| Key | What it holds |
| --- | --- |
| `providers.<id>` | `baseUrl` (`https://`, or `http://` to `localhost`, `127.0.0.1` or `::1` only), `auth`, optional `label`, `headers` and `defaultModel`. The id may not be a built-in vendor id, nor `gateway`, `vertex`, `echo`, `injected` or `claude-code`, which name Omega's own chat backends. |
| `providers.<id>.auth` | `{ "env": "NAME" }` (the key stays in that environment variable), `{ "credential": "<account id>" }` (a key in Omega's secret store, written by `omega providers add … --key-stdin`), or `"none"` for a keyless local server. Never the key itself. |
| `providers.<id>.headers` | Extra request headers. A value is a string or `{ "env": "NAME" }`; a credential header (`Authorization`, `X-Api-Key`, …) or a value shaped like a key must use `{ "env": "NAME" }`. |
| `models[]` | `id` and `provider` (a built-in vendor such as `openai`, or a provider above), then any of `name`, `contextWindow`, `maxOutputTokens`, `pricing` (`input` and `output` in USD per 1M tokens; absent means "price unknown"), `capabilities` (`tools`, `vision`, `reasoning`: `true` or the effort levels from `none` to `max`, `fast`: `true` or `{ "variant": "<model id>", "tier": "<service tier>" }`), `defaultEffort`, `hidden` and `compaction`. An entry for a catalog model changes only the fields it sets. |
| `hide[]` | `provider/model` or a bare model id; `*` matches any run of characters. An entry's own `hidden: false` shows it again. |
| `compaction` | `autoCompactPercent` (default 90), `forecastPercent` (default 70, below the first), `strategy`, `keepRecentTurns` and `fastModel`. `summarize` (the default) folds older turns into a summary and keeps the last few messages as written; `keep-recent` keeps the last `keepRecentTurns` turns (default 4) as written; `tool-gist` folds like `summarize` and keeps a one-line gist of each tool result (the tool, what it ran on, the outcome). In the full-screen chat, `fastModel` names another model of the active provider that writes the summary only; line mode, `--json` and a chat with `--max-budget-usd` always use the active model. The active model also writes it when the managed policy refuses that model, its window is too small or its call fails, and the receipt says why. A typed `/compact --keep-recent <n>` still wins for that fold, and a model's own `compaction` wins over this one. |

Validation is strict: an unknown key, a wrong type or a key-shaped value is an error that names its path (`models[2].contextWindow: must be a whole number of tokens …`), and a file with any error is not applied until it is fixed. `omega models validate` prints every error. A project file applies only in a folder you trusted (`/trust`, or `omega permissions trust-directory`): until then its models, hidden models and compaction are not applied and its providers are listed as inactive, so a cloned repository can neither send your key to a host it chose nor shrink your context window. In a trusted folder, [what a project may set](#what-a-project-may-set) still keeps your providers and keys yours. `/config` and `omega models validate` say when a project file is not applied for this reason.

### What a project may set

A trusted project's file can add models and providers, hide models and set compaction. Your keys go only where you set them, and nothing takes the place of your own provider before you confirm it:

| In a project's file | What happens |
| --- | --- |
| A provider that your own `models.json` or `providers.json` defines, with your `baseUrl` and the same `auth` and `headers` or none | Yours stays in use. The entry may set `label`, `defaultModel` and `capabilities`, except `tokenParameter` and `fast`. Set model metadata under `models`; `tokenParameter` and `fast` are not used there either. |
| A provider that your own `models.json` defines, with another `baseUrl`, `auth` or `headers` | Neither is used in that folder until you confirm the project's entry: a chat that asks for it stops, names both addresses and sends nothing. What the entry leaves out comes from yours. One that would send a key of yours, stored or in a variable, is not used: give it a variable of its own or another id. `omega providers remove <id> --project` removes the entry and puts yours back in use. |
| A provider that your own `providers.json` defines | Yours stays in use. |
| `auth` or a header that reads a built-in provider's key variable, such as `OPENAI_API_KEY`, a variable one of your own providers reads, or one that starts with `OMEGA_` and names a key, token or secret | The provider is not used. Give it a variable of its own, such as `TEAM_LLM_KEY`. |
| `auth` with a stored `credential` | The provider is not used. A stored key works only from your own file: add the provider without `--project`. |
| A provider with its own id that sends no variable | Used in a trusted folder; trusting the folder covers it, also when its address changes. |
| A provider with its own id and its own variable | Used once you confirm it. |
| A provider with the name of a vendor Omega routes itself, such as `cohere` | Used once you confirm it. Until then `omega run --backend cohere` uses the built-in vendor and says so. |
| A `baseUrl` with a space, an invisible character or a backslash | The file is refused, with the entry named. `omega providers add` refuses such an address too. One already in your own file still works, and each screen shows the address it is read as. |

Trusting the folder confirms the providers that the question shows as in use, each with its address and the variables it sends. One it shows as not used is not confirmed: if it can be used later, it waits for its own answer. When the address, a variable or a header of a provider that sends a variable changes later, or a new one appears, it stays out of use until you run `omega permissions trust-directory trusted` or `/trust` and confirm it; changes to models, labels and compaction do not ask. Omega names those models instead: `omega chat --json` without `--model` writes one line to stderr, before the first request, when the project's file chose the provider's default model, and the full-screen chat says at its start when the project's `compaction.fastModel` writes its summaries. A provider that an earlier version of Omega already used counts as confirmed after an update, and one line on stderr says so once, with the address and the variables: you trusted the folder, and the project's file last changed, before the new version first started. The same holds for an entry that sends a key of yours or of a built-in provider: exactly that entry stays in use, and a changed one is not used. That needs a file system that records when a file changed, so on Windows it waits for your answer. The question shows the address requests go to, so a host with letters outside ASCII appears in its `xn--` form.

In the full-screen chat, `/model <provider>` for one that waits says so, and the picker lists it as waiting. A chat that could not start because its provider waits starts as soon as you trust the folder at `/trust`. With remember off that answer lasts for the session. `/trust reset` forgets the answers about the folder's providers along with its trust.

The launch flag `--trust-directory trusted` asks nothing, so it covers only a provider that sends no variable: for one that does, it prints the address and the variables, and the provider waits for your confirmation. A script or CI job confirms it with `omega providers confirm <id> --base-url <address>`, before the chat that uses it. The address must be the one in the file, or nothing is confirmed, so a job stops when the file's address changes. The command is refused inside an Omega tool call. A job can also define the provider in its own `~/.omega/models.json`, with `omega providers add` and no `--project`. `omega providers add --project`, run by you in a terminal, confirms the provider it adds. `omega providers list`, `omega models validate` and `omega permissions trust-directory status` name each provider that is not in use and why, and a chat that asks for one stops with the same reason and sends nothing. The confirmations are in `~/.omega/directory-trust/project-providers.json`.

A model entry applies to the provider the chat runs on: an entry for `local-vllm/gpt-4o-mini` does not change an OpenAI session's `gpt-4o-mini`. A session on the Future AGI gateway, Vertex or `echo` takes no model entry at all, only the overall `compaction`: those backends serve other providers' models, so no entry is filed under them.

Edit the file by hand, or with the commands, which validate before they write:

<!-- verified-by: packages/cli/src/models-registry-command.test.ts -->
```bash
omega models add qwen3-coder-30b --provider my-vllm --context 256k --input-price 0.1 --output-price 0.4
omega models edit claude-sonnet-4-6 --provider anthropic --context 1000000
omega models compaction --auto-compact 85 --strategy keep-recent --keep-recent 6
omega models validate
```

In the chat, `/config` shows the active model's context window and where it came from, its compaction settings and the registry files. The status bar shows the context in use against that window, `ctx 21% (42k / 200k)`. See [Models and providers](../components/models-and-providers.md#edit-the-model-and-provider-list) for every command and [Compaction](../chat/compaction.md) for what the strategies do.

<details><summary>Source</summary>

- `packages/cli/src/connect/model-registry-overlay.ts`: the schema, the strict validation, the merge and the queries.
- `packages/cli/src/models-registry-command.ts`: `omega models add|edit|remove|import|hide|unhide|show|validate|compaction` and `omega providers add --openai-compatible|discover|remove`.
- `packages/cli/src/connect/model-registry-providers.ts`: the providers as chat providers, the trust check and the key lookup.

</details>
