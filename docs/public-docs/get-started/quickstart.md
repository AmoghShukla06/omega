# Quickstart
<!-- page: type=tutorial status=ready evidence=ci-replay -->

Clone the repository, build it, and run an agent with one tool: first with no API key, then on your own model. You finish by reading the trace of the run.

<!-- tabs sync=reader -->
<!-- tab: By hand -->
Follow the steps below from a terminal. Every command runs from the repository root.
<!-- tab: With your coding agent -->
Paste this prompt into Claude Code, Cursor, Codex or another coding agent, in a fresh clone of the repository.

<!-- prompt: Build the Omega quickstart -->
```text
You are in a fresh clone of the Omega repository (github.com/future-agi/omega). Build it and run
the quickstart agent with no API key.

1. Check that `node -v` is 22.18 or later and `pnpm -v` starts with 10. Stop and report if not.
2. From the repository root, run `pnpm install`, then `pnpm build`.
3. Run `node --import tsx examples/docs/get-started/hello-no-key.ts`. It must print a line that
   starts `tool get_weather ok=true` and a line that starts `answer:`.
4. Run `OMEGA_TRACE_FILE=.omega/hello-trace.json node --import tsx examples/docs/get-started/hello-no-key.ts`,
   then `node --import tsx examples/docs/get-started/show-trace.ts`, and show me the events it prints.
5. Explain examples/docs/get-started/hello.ts in five sentences: the tool, the agent, the model
   string, and what runAgent returns.

Do not set or ask for an API key, and do not edit tracked files. Report each command and its exit
code. The docs for every step are at docs/public-docs/get-started/quickstart.md.
```
<!-- /tabs -->

## What you'll build

An agent with one tool, `get_weather`, run once with `runAgent`. It answers a question by calling the tool and reading its result. The first run needs no API key: the model's replies are recorded, and your tool and the runtime run for real. This is the output:

<!-- output-of: node --import tsx examples/docs/get-started/hello-no-key.ts -->
```text
tool get_weather ok=true -> {"city":"Lisbon","forecast":"sunny, 24 degrees"}
answer: In Lisbon today it is sunny and 24 degrees.
```

<!-- learn -->
- How a run moves from the model to a tool and back
- How the runtime checks a tool call before the tool runs
- How one `vendor:model` string chooses the model, and where its key comes from
- How to record and read the trace of a run
<!-- /learn -->

Level: first steps. Uses: [Agents](../components/agents.md), [Tools](../components/tools.md), [Models and providers](../components/models-and-providers.md), [Observability](../production/observability.md).

## When to use

- **You are new to Omega and want one agent running in minutes, with no key.** See [step 2](#2-run-the-agent-with-no-api-key).
- **You want to see how a tool call is checked before the tool runs.** See [step 2](#2-run-the-agent-with-no-api-key).
- **You want to check that a vendor key and a model string work.** See [Run it on a real model](#run-it-on-a-real-model).
- **You want to see what a run did, event by event.** See [step 3](#3-read-the-trace).

## When not to use

- **You need to cap what a run may spend.** Start from [First real model](first-real-model.md), which adds the cap.
- **You want your agent as files, with evals in CI.** Use [Project structure](project-structure.md), which starts from `omega init` inside your checkout.
- **You know the basics and want a whole app.** Pick a tutorial, such as [Build a support desk](../tutorials/support-desk.md) or [Build a web chat app](../tutorials/web-chat-app.md).

## Before you start

- Node.js <!-- n: node-tested -->22<!-- /n -->, release 22.18 or later, pnpm <!-- n: pnpm-version -->10.12.1<!-- /n --> and Git. [Installation](installation.md) says why, and how to install pnpm.
- About 5 minutes on a laptop for the first install and build. Answer `Y` when corepack asks to download pnpm.
- No API key for steps 1 to 3. For [Run it on a real model](#run-it-on-a-real-model), a key for one model vendor.

Run it from your checkout: the files this page uses are in [`examples/docs/get-started/`](../../../examples/docs/get-started), and their tests run in CI with `pnpm docs:snippets`.

## 1. Clone and build

Clone the public `future-agi/omega` repository and build the workspace:

When corepack supplies pnpm, the first `pnpm` command prints `! Corepack is about to download` and asks `[Y/n]`. Type `Y` and press Enter, or set `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` first to skip it.

```text title="Clone and build (CI builds its own checkout the same way)"
git clone https://github.com/future-agi/omega.git
cd omega
pnpm install --frozen-lockfile
pnpm build
```

`pnpm install` prints some expected warnings on a fresh clone; [Installation](installation.md#clone-and-build) explains them. `pnpm build` builds every workspace package.

**Checkpoint.** `node packages/cli/dist/index.js --version` prints the version of the `omega` command line you built:

<!-- output-of: node packages/cli/dist/index.js --version -->
```text
1.9.0
```

## 2. Run the agent with no API key

This is the whole agent. A tool is a name, a description the model reads, an input schema and the code that runs. `runAgent` runs one agent once:

<!-- include: examples/docs/get-started/hello.ts#L3-L38 -->
```ts
import { runAgent, tool } from "@omega/core";
import { runExample } from "./run-example.ts";

const FORECASTS: Record<string, string> = {
  lisbon: "sunny, 24 degrees",
  oslo: "light rain, 9 degrees"
};

export const getWeather = tool({
  name: "get_weather", // (1)
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" }, // (2)
  execute: ({ city }: { city: string }) => ({
    city,
    forecast: FORECASTS[city.toLowerCase()] ?? "no forecast available"
  })
});

export async function main(model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model, // (3)
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?"
  );
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await runExample(main);
```

<!-- annotations -->
1. The model sees the name and the description, and chooses a tool by them.
2. Shorthand for a JSON Schema object with one required string property. The runtime checks every call against it before `execute` runs.
3. A `vendor:model` string. `runAgent` builds that vendor's provider and reads the key from the vendor's environment variable. The command line can pass another one.

`hello-no-key.ts` runs this same `main` with no key. It serves two recorded OpenAI replies to the real OpenAI provider code, and refuses any request that would leave your machine:

<!-- verified-by: examples/docs/get-started/hello.test.ts -->
```bash
node --import tsx examples/docs/get-started/hello-no-key.ts
```

**Checkpoint:**

<!-- output-of: node --import tsx examples/docs/get-started/hello-no-key.ts -->
```text
tool get_weather ok=true -> {"city":"Lisbon","forecast":"sunny, 24 degrees"}
answer: In Lisbon today it is sunny and 24 degrees.
```

The first recorded reply asks for `get_weather` with `{ "city": "Lisbon" }`. The runtime checks those arguments against the schema, runs `execute` and sends its result back, and the second reply answers from it. The test checks that the second request carried your tool's real output. It also checks that a call with the wrong arguments is refused before `execute` runs, and that the model is told why.

## 3. Read the trace

Every run records trace events. Set `OMEGA_TRACE_FILE` and any process writes them to a JSON file, with no change to the code. `.omega/` is ignored by git:

For automatic tracing, see [Automatic trace export policy](../production/observability.md#automatic-trace-export-policy).

<!-- verified-by: examples/docs/get-started/hello.test.ts -->
```bash
OMEGA_TRACE_FILE=.omega/hello-trace.json node --import tsx examples/docs/get-started/hello-no-key.ts
node --import tsx examples/docs/get-started/show-trace.ts
```

`show-trace.ts` prints the newest run in the file, one line per event, without the per-chunk stream events. The `Provider defaults: priority tier` line and the `Service tier: priority. Billed at OpenAI's priority rate` line below describe the defaults a real call to `openai:gpt-4o-mini` would use; this keyless run makes no request and is not charged. **Checkpoint:**

<!-- output-of: OMEGA_TRACE_FILE=.omega/hello-trace.json node --import tsx examples/docs/get-started/hello-no-key.ts > /dev/null && node --import tsx examples/docs/get-started/show-trace.ts -->
```text
run.started               agent weather-helper
agent.contract.evaluated
run.checkpointed
model.requested           turn 0, 1 tool
                          Provider defaults: priority tier
                          - Service tier: priority. Billed at OpenAI's priority rate, above the model's standard rate. Turn off: providerDefaults: { serviceTier: false }
model.responded           asks for a tool
tool.started              get_weather
tool.finished             get_weather ok=true
model.requested           turn 1, 1 tool
                          Provider defaults: priority tier
                          - Service tier: priority. Billed at OpenAI's priority rate, above the model's standard rate. Turn off: providerDefaults: { serviceTier: false }
model.responded           answers
run.finished              1 tool result(s)
```

Two model calls with one tool call between them: the loop from step 2, as the runtime recorded it. The indented line under each model call names the defaults the provider turned on and the option that turns them off; on Anthropic the count reads `1 tool + 2 server tools`, the web search and fetch tools counted apart from yours. [See your run](see-your-run.md) reads the same events in more depth, and opens the local web console.

## Run it on a real model

The agent stays the same. Only the command changes: set the vendor's key, and pass its `vendor:model` string when it is not OpenAI.

> [!CAUTION]
> These commands call the vendor's API with your key, and the vendor bills your account. Each run makes at least two model calls.
>
> A model string also turns on billed defaults:
>
> - OpenAI: the priority service tier, and a reasoning summary on a reasoning model with an effort set.
> - Anthropic: the web search and fetch tools, one-hour cache writes, and context management (clearing old tool results, and a compaction pass on long prompts).
>
> The keyless trace in step 3 shows what a real call would carry: it replays `openai:gpt-4o-mini`, so its `Provider defaults` lines name the priority tier; other models carry other defaults. To turn them all off, add `providerDefaults: false` to the agent object `hello.ts` passes to `runAgent`. [First real model](first-real-model.md#billed-defaults) lists each default, what it costs and how to turn it off, and shows how to cap what a run may spend.

<!-- tabs sync=provider -->
<!-- tab: OpenAI -->
```text title="Not run by CI: calls OpenAI"
export OPENAI_API_KEY="<your OpenAI API key>"
node --import tsx examples/docs/get-started/hello.ts
```
<!-- tab: Anthropic -->
```text title="Not run by CI: calls Anthropic"
export ANTHROPIC_API_KEY="<your Anthropic API key>"
node --import tsx examples/docs/get-started/hello.ts anthropic:claude-sonnet-4-6
```
<!-- tab: Google Gemini -->
```text title="Not run by CI: calls the Gemini API"
export GEMINI_API_KEY="<your Gemini API key>"
node --import tsx examples/docs/get-started/hello.ts google:gemini-3.5-flash
```
<!-- tab: Other vendors -->
| Vendor | Pass | Key variable |
| --- | --- | --- |
| Groq | `groq:openai/gpt-oss-120b` | `GROQ_API_KEY` |
| OpenRouter | `openrouter:qwen/qwen3-coder` | `OPENROUTER_API_KEY` |
| xAI | `xai:grok-4.3` | `XAI_API_KEY` |
| DeepSeek | `deepseek:deepseek-flash` | `DEEPSEEK_API_KEY` |
| Mistral | `mistral:mistral-large-latest` | `MISTRAL_API_KEY` |
| Azure OpenAI | `azure:my-gpt-4o`, with your deployment's name | `AZURE_OPENAI_API_KEY`, and `AZURE_OPENAI_ENDPOINT` |

Ollama and Vertex AI also accept `ollama:<model>` and `vertex:<model>`. For endpoint configuration, see [Use a local model](../how-to/models/use-a-local-model.md) and [Use Vertex AI](../how-to/models/use-vertex-ai.md). Vertex AI also supports the explicit `@region` suffix. See [Native route configuration](first-real-model.md#1-choose-a-vendor-and-set-its-key) for host, authentication, project and region settings. Provider objects remain available for custom endpoints or options.
<!-- /tabs -->

A missing or refused key prints one line, ending with `Run with --debug for the full error.`: `No API key for anthropic. Set ANTHROPIC_API_KEY and run again.`, then a link to the troubleshooting page, for a key that is not set, and `Anthropic refused the key (401: invalid x-api-key). Set ANTHROPIC_API_KEY to a valid key and run again.` for a key the vendor refuses. A missing key fails before any request is sent. With no network, a keyed run prints `Could not reach api.anthropic.com: the name did not resolve (ENOTFOUND)`, then what to check. Add `--debug` to the command to see the full error, its cause first and its stack last; in your own program, `error.cause` holds the vendor's reply, masked and cut to 2 KiB. [Troubleshooting](../help/troubleshooting/models-and-keys.md#the-model-provider-refused-the-key-401-or-403) has the steps.

> [!NOTE]
> Tested in CI against fixture responses: the test runs `hello.ts` on every vendor above, each against that vendor's own wire format, and checks that the key comes from the vendor's variable. CI does not call any vendor.

The output has the two lines of step 2's [Checkpoint](#2-run-the-agent-with-no-api-key). The tool line is the same on every model, because your tool wrote it. The answer is the model's own sentence. With no key set, the run fails before any request is sent, with `No API key for openai. Set OPENAI_API_KEY and run again.`

## What you learned

- An agent is a name, instructions, a model string and tools, and `runAgent` runs it once.
- The runtime checks every tool call against the tool's input schema before the tool runs.
- One `vendor:model` string chooses the vendor. Its key comes from that vendor's environment variable.
- `OMEGA_TRACE_FILE` records any run as trace events, with no code change.

## Next steps

<!-- cards cols=2 icons=key,eye,flow,layers -->
- [First real model](first-real-model.md): Keys, billing and a spend cap, for every vendor.
- [See your run](see-your-run.md): The trace, the run's result and the local web console.
- [Ways to run an agent](ways-to-run.md): `runAgent`, `createOmega`, `omega run` or a governed process.
- [Project structure](project-structure.md): An agent as files: `omega init greeter` from a folder outside your checkout, then `omega eval` in CI.
<!-- /cards -->
