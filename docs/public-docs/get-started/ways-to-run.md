# Ways to run an agent
<!-- page: type=concept status=ready -->

Omega has one recommended way to run an agent for each situation: `runAgent` for a single run, `createOmega` for an application, `omega run` from a terminal, and a governed process for work whose result must be checked.

```mermaid title="Choosing how to run an agent"
flowchart TD
  start(You have an agent) --> where{From code or from a terminal?}
  where -->|terminal or CI| cli[omega run]
  where -->|code| checked{Must a check decide whether the result counts?}
  checked -->|yes| proc[A governed process]
  checked -->|no| many{Several agents, sessions or many runs?}
  many -->|yes| app[createOmega, then app.run or a session]
  many -->|no| once[runAgent]
```

## Why it exists

The same agent can run in a script, inside a service, from a terminal, or as supervised long-running work. Those situations need different things:

- a one-off run needs nothing set up;
- an application reuses its providers and tools across many runs;
- a terminal run reads the agent from files;
- supervised work needs a budget and a check the agent cannot fake.

Each of the four ways covers one situation, and all of them run on the same runtime.

## How it works

| Way | Use it when | You get back |
| --- | --- | --- |
| `runAgent(agent, input, options)` | One agent, run once: a script, a test, one request handler | The run's `RunOutput`: answer, messages, tool results, usage, trace id |
| `createOmega(options)`, then `app.run(input)` or `app.session(options).run(input)` | An application: several agents, handoffs between them, sessions, one set of providers and tools | A `RunOutput` per run |
| `omega run --spec omega.agent.json --input "…"` | An agent kept as files, run from a terminal or a CI job | The answer on stdout, and an exit code |
| `defineHarness(options).start()`, then `harness.defineAgentProcess(definition).start()` | Long-running work with a budget, a sandbox workspace, and a result a check must pass | The process's value, its receipts and the promotion decision |

One example of each:

<!-- tabs sync=run-api -->
<!-- tab: runAgent -->
<!-- include: examples/docs/get-started/run-agent.ts#L2-L17 -->
```ts
import { runAgent } from "@omega/core";
import { getWeather } from "./hello.ts";

export async function main() {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?"
  );
  console.log(result.content);
  return result;
}
```
<!-- tab: createOmega -->
<!-- include: examples/docs/get-started/create-omega.ts#L3-L21 -->
```ts
import { agent, createOmega, createProviderFromModel } from "@omega/core";
import { getWeather } from "./hello.ts";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")], // (1)
    agents: [
      agent({
        name: "Weather helper",
        instructions: "Call get_weather, then answer in one sentence.",
        model: "openai:gpt-4o-mini",
        tools: [getWeather]
      })
    ]
  });

  const once = await app.run("What's the weather in Lisbon today?"); // (2)
  const chat = app.session({ userId: "traveller-1" }); // (3)
  const inChat = await chat.run("And in Oslo?");
```

<!-- annotations -->
1. `createOmega` does not build providers from model strings: pass them.
2. With no agent id, `app.run` runs the default agent, the first one registered.
3. Every run through `chat` carries the same session id and user.
<!-- tab: omega run -->
<!-- verified-by: examples/docs/get-started/project.test.ts -->
```bash
omega run --spec omega.agent.json --input "hello"
```
<!-- tab: Governed process -->
<!-- include: examples/docs/get-started/governed-process.ts#L11-L28 -->
```ts
export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-governed-"));
  const harness = await defineHarness({ name: "report-desk", rootDir, sandbox: "local" }).start(); // (1)
  try {
    const writer = harness.defineAgentProcess({
      name: "report-writer",
      duty: "write a one-line status report",
      budget: { maxCostUsd: 0.5 },
      main: async (ctx) => {
        await ctx.exec({ command: process.execPath, args: ["-e", WRITE] }); // (2)
        const receipt = await ctx.verify([process.execPath, "-e", CHECK]); // (3)
        return { verified: receipt.status };
      }
    });
    const run = await writer.start();
    console.log(`main returned ${JSON.stringify(run.value)}`);
    console.log(`promotion: ${run.promotions[0]?.decision}`);
    return run;
```

<!-- annotations -->
1. With `rootDir`, the harness keeps its process table, memory and promotion ledger on disk.
2. `ctx.exec` runs a command in the process's own sandbox workspace.
3. `ctx.verify` runs a check and returns its receipt. The harness, not the agent, decides from it whether the result is promoted.
<!-- /tabs -->

Each example has a test that runs it with no key. `omega run` above runs the project that [Project structure](project-structure.md) scaffolds, on the built-in `echo` model. The governed process needs no model: its check passes, and the harness records a `promote` decision. Its budget is checked only when `main` reports spend with `ctx.recordSpend`.

**The agent is the same everywhere.** `runAgent` and `createOmega` take the same agent: the fields of `agent()`, with tools made by `tool()`. `omega run` reads the same core fields (name, instructions, model, tool names) from a JSON spec.

**`runAgent` is `createOmega` for one agent.** It builds an app whose only agent is the one you pass, runs it once, and returns the result. Its options (`RunAgentOptions`) are the app's options without `agents` and `defaultAgent`, plus `run` for per-run settings. When you pass no `providers`, it builds the provider from the agent's `vendor:model` string. `createOmega` does not: pass its providers yourself, as the tab shows.

**The options `runAgent` and `createOmega` share.** Both take the runtime's options, among them:

- `maxTurns`: how many model turns may call tools, 8 by default, then one final call without tools;
- `validateToolInput`: on by default, so a call that breaks a tool's input schema is refused before the tool runs;
- `approveTool`: the handler that decides calls to tools marked as needing approval. Without one, those calls are denied;
- `spendBudget` and `trace`.

[Agents](../components/agents.md) lists every option.

**A session is an identity, not a memory.** `app.session()` gives every run the same session id and user. It does not replay earlier turns: the test checks that the session's run showed the model only its own question. Turn on session memory, or pass `history`, to continue a conversation.

**Imports.** These checkout examples import `@omega/core`, which resolves through the repository's workspace links. For an application outside the checkout, build the checkout and import its local build by absolute path: `<checkout>/packages/core/dist/index.js`, or `<checkout>/packages/sdk/dist/index.js` for the SDK, which re-exports the same authoring names.

<details><summary>Source</summary>

`runAgent` builds a one-agent app and infers the provider only when no `providers` are given (`packages/core/src/framework.ts:2982-3002`). `createOmega` returns an `OmegaApp` (`packages/core/src/framework.ts:2884`). A session does not replay earlier turns (`packages/core/src/framework.ts:1850-1855`). A process budget is checked only in `ctx.recordSpend` (`packages/core/src/harness-os/sdk/types.ts:284-289`). `maxTurns` defaults to 8 (`packages/core/src/runtime.ts:1699-1707`); `approveTool` denies every call that needs approval when absent (`packages/core/src/runtime.ts:1788-1797`); `validateToolInput` is on unless set to `false` (`packages/core/src/runtime.ts:2110-2121`). `defineAgentProcess` is called on the harness handle (`packages/core/src/harness-os/sdk/define-agent-process.ts:82`).

</details>

## Where you meet it

- [Agents](../components/agents.md): every option of the agent and of the run.
- [Continue a conversation](../how-to/agents/continue-a-conversation.md): sessions with memory.
- [Project structure](project-structure.md): the files `omega run` reads.
- [Governed processes](../orchestration/governed-processes.md): budgets, crash recovery and receipts.
- [CLI](cli.md): `omega run` and the other commands.

## Terms

[Run, session, provider, harness and receipt](../reference/glossary.md) are defined in the glossary.

## Next steps

<!-- cards cols=3 icons=layers,users,shield -->
- [Agents](../components/agents.md): Everything an agent and a run accept.
- [Short-term memory](../components/short-term-memory.md): What a session carries, and how to keep a conversation.
- [Governed processes](../orchestration/governed-processes.md): Supervised work with budgets and receipts.
<!-- /cards -->
