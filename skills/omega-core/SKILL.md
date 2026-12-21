---
name: omega-core
description: Build, run and test agents with Omega, the TypeScript agent framework (@future-agi/omega-sdk, @future-agi/omega-core, @future-agi/omega CLI; workspace names @omega/sdk and @omega/core inside a monorepo checkout). Use it when writing or changing code that imports @future-agi/omega-sdk, @future-agi/omega-core, @future-agi/omega-*, @omega/sdk, or @omega/core, or when choosing how to run an agent (runAgent, createOmega, omega run, a governed agent process). Also use it to switch model providers with vendor:model strings, or to test an agent with no API key.
license: Apache-2.0
---

# Omega core

Omega is generally available on npm as `@future-agi/omega` (the CLI), `@future-agi/omega-core`, `@future-agi/omega-sdk` and the other `@future-agi/omega-*` packages. Inside this repository the same packages build from source under their workspace names (`@omega/core`, `@omega/sdk`). Never install `@omega/*` from public npm: that scope belongs to an unrelated third party, and Omega's CLI refuses to load it. Your training data probably knows little or nothing about Omega. Read the local docs before you write Omega code, and trust them over memory.

## Read in this order

1. The local docs server, `omega-docs`, when your client has it: its `search_docs`, `get_page` and `get_options` tools answer from the docs of this checkout's commit. [Use these docs from a coding agent](../../docs/public-docs/get-started/coding-agents.md) shows how to add it.
2. The agent rules: [`docs/public-docs/_agents/rules.md`](../../docs/public-docs/_agents/rules.md). One line per rule, each with the page and the tested file that prove it. The built site copies them into `OMEGA-RULES.md` with the most-used signatures.
3. This skill, then its references: [SDK exports](references/sdk-exports.md), [model prefixes and keys](references/providers.md), and the option types of [`@future-agi/omega-core`](references/options-core.md) and [`@future-agi/omega-memory`](references/options-memory.md). For multi-agent errors see [Mixture troubleshooting](../../docs/public-docs/orchestration/mixture-of-agents.md#troubleshooting) (quorum, timeout, incomplete answers and abort) and [Swarm router troubleshooting](../../docs/public-docs/orchestration/swarm-router.md#troubleshooting) (`onFallback`, strategy failures and abort).
4. The docs pages. To read them as an agent would, build the site; every page gets a `.md` twin next to its HTML, and the build writes `llms.txt` (an index) and `llms-full.txt` (every twin in sidebar order):

<!-- verified-by: docs/public-docs/site/tests/discovery.test.mjs -->
<!-- verified-by: docs/public-docs/site/tests/emit-markdown.test.mjs -->
```bash
node docs/public-docs/site/build.mjs --out .omega/docs-site
```

5. The cookbook, [`examples/cookbook/README.md`](../../examples/cookbook/README.md): every recipe is a runnable file with a test that runs it with no API key.

## Set up

In a user project, install the published packages from npm: `npm install @future-agi/omega-sdk` (or `@future-agi/omega-core`, `@future-agi/omega-memory`), and `npm install -g @future-agi/omega` for the CLI ([Installation](../../docs/public-docs/get-started/installation.md) has the Node requirement). The examples below import `@future-agi/omega-*`, as a user project does.

Inside a source checkout of this repository, build once with `pnpm install && pnpm build` at the repository root. In these docs `omega` means `node packages/cli/dist/index.js`, run from the repository root ([Check your setup](../../docs/public-docs/get-started/installation.md)). A file inside the checkout can import the workspace names (`@omega/core`, `@omega/sdk`) instead. To run an example as written, with its `@future-agi/omega-*` imports, load the checkout's resolver: `node --import tsx --import ./examples/docs/_shared/workspace-preload.mjs <file>`. It resolves both spellings to the built packages and changes nothing else ([Your own agent file](../../docs/public-docs/get-started/installation.md)).

## Pick one way to run an agent

| Situation | Use | Example |
| --- | --- | --- |
| One agent, run once | `runAgent(agent, input)` | [runAgent](#runagent) |
| An application: several agents, shared providers, conversations | `createOmega({ providers, agents })`, then `app.run(input)` or `app.session().run(input)` | [createOmega](#createomega) |
| An agent kept as a spec file, from a terminal or CI | `omega run --spec omega.agent.json --input "..."` | [omega run](#omega-run) |
| A long-running process with a budget, a sandbox and receipts | `defineHarness(config).start()`, then `harness.defineAgentProcess({ ... }).start()` | [A governed agent process](#a-governed-agent-process) |

Do not call `app.runtime.run`. Do not call the bare `defineAgentProcess`, `defineSociety`, `runGovernedCommand` or `defineMemoryView` exports: each takes an internal first argument. Call them as methods of the handle that `defineHarness(...).start()` returns.

### runAgent

A tool is a name, a description the model reads, an input schema and the code that runs. With no `providers`, `runAgent` builds the provider from the `vendor:model` string and reads the key from the vendor's environment variable (`OPENAI_API_KEY` here):

<!-- include: examples/docs/skills/omega-core/run-agent.ts#L3-L19 -->
```ts
import { runAgent, tool } from "@future-agi/omega-sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  const result = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: "openai:gpt-4o-mini", tools: [add] },
    "What is 27 + 15?"
  );
  console.log(result.content);
  return result;
}
```

The runtime checks every tool call against `inputSchema` before `execute` runs. `result.content` is the answer and `result.toolResults` holds every tool call's result.

### createOmega

`createOmega` does not infer providers from model strings: pass them. The session gives every turn the same session and user ids. The agent's `memory` policy with the `session` scope is what recalls the earlier turn into the next prompt, and the test checks that it does:

<!-- include: examples/docs/skills/omega-core/create-omega.ts#L3-L31 -->
```ts
import { createProviderFromModel } from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";

export async function main() {
  const assistant = agent({
    name: "Assistant",
    instructions: "Answer in one short sentence. Use the memory context when it holds the answer.",
    model: "openai:gpt-4o-mini",
    memory: {
      enabled: true,
      scopes: ["session"], // recall this session's earlier turns
      writeUserMessages: true,
      writeAssistantMessages: true
    }
  });
  const app = createOmega({
    // createOmega does not infer providers from model strings: pass them.
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [assistant]
  });

  const once = await app.run("Say hello.");

  const chat = app.session({ userId: "user-1" });
  await chat.run("My favourite number is 7.");
  const later = await chat.run("What is my favourite number?");
  console.log(once.content, later.content);
  return { once, later, sessionId: chat.id };
}
```

`createProviderFromModel` is the function `runAgent` uses for a `vendor:model` string.

### omega run

An agent can also be a JSON spec (an `AgentSpec`). `validate` checks it and `run` runs it; the built-in `echo` model answers with its input and needs no key. The recipe runs these commands in a copy of its agent folder:

<!-- verified-by: examples/cookbook/03-cli-spec-agent/index.test.mjs -->
```bash
omega validate --spec omega.agent.json
omega run --spec omega.agent.json --input "Merged: add CSV export; fix login timeout"
```

See [cookbook 03](../../examples/cookbook/03-cli-spec-agent/README.md) for the spec, the eval suite and the exit codes a CI gate checks.

### A governed agent process

`defineHarness(...).start()` boots the governed runtime. A process defined on its handle runs `main` under a budget: `ctx.recordSpend` throws once the budget is exceeded, and the process table records the status and the spend:

<!-- include: examples/docs/skills/omega-core/agent-process.ts#L3-L29 -->
```ts
import { defineHarness, runAgent } from "@future-agi/omega-sdk";

export async function main() {
  const harness = await defineHarness({ name: "report-desk", sandbox: "local" }).start();
  try {
    const writer = harness.defineAgentProcess({
      name: "report-writer",
      duty: "write tonight's one-line status report",
      budget: { maxTokens: 4_000 },
      main: async (ctx) => {
        const reporter = {
          name: "Reporter",
          instructions: "Write a one-line status report.",
          model: "openai:gpt-4o-mini"
        };
        const answer = await runAgent(reporter, "Tickets opened: 42. Tickets closed: 39.");
        ctx.recordSpend({ tokens: answer.usage?.totalTokens ?? 0 }); // throws past maxTokens
        return answer.content;
      }
    });
    const run = await writer.start();
    console.log(run.record.status, run.value);
    return run;
  } finally {
    await harness.stop();
  }
}
```

`ctx` also runs commands in the process's sandbox (`ctx.exec`), turns a check's exit code into a receipt (`ctx.verify`) and stores files as artifacts. See [cookbook 44](../../examples/cookbook/44-crash-recovering-governed-process/README.md), which recovers a process after its host is killed.

## Switch providers

The agent code stays the same; only the `vendor:model` string changes. Each prefix reads its own key variable, listed in [references/providers.md](references/providers.md):

<!-- include: examples/docs/skills/omega-core/switch-provider.ts#L5-L21 -->
```ts
export async function ask(model: string) {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });
  const math = { name: "Math", instructions: "Use the add tool.", model, tools: [add] };
  return runAgent(math, "What is 27 + 15?");
}

export async function main() {
  const onAnthropic = await ask("anthropic:claude-sonnet-4-6"); // reads ANTHROPIC_API_KEY
  const onGemini = await ask("google:gemini-3.5-flash"); // reads GEMINI_API_KEY
  console.log(onAnthropic.content, onGemini.content);
  return { onAnthropic, onGemini };
}
```

- A model string is a provider id. With `runAgent` and no `providers`, a `vendor:model` string builds the provider. Everywhere else, pass `providers` and set the agent's `model` to a provider's `id`.
- OpenAI-compatible servers (Ollama, LM Studio, vLLM, a LiteLLM proxy) and Vertex AI are not `vendor:` prefixes. See [Models and providers](../../docs/public-docs/components/models-and-providers.md) and [cookbook 04](../../examples/cookbook/04-openai-compatible-endpoint/README.md).
- Retries, fallback between models and spend caps wrap a provider: [cookbook 08](../../examples/cookbook/08-router-and-retry/README.md) and [cookbook 09](../../examples/cookbook/09-budget-capped-agent/README.md).

## Test with no API key

`scriptedModel` from `@future-agi/omega-core/testing` plays the model. It answers each call from a list of turns and records a snapshot of what the runtime sent, so a test runs the real tool loop and asserts on what the model was shown. Import it; do not write your own:

<!-- include: examples/docs/skills/omega-core/keyless.ts#L3-L26 -->
```ts
import { scriptedModel } from "@future-agi/omega-core/testing";
import { runAgent, tool } from "@future-agi/omega-sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });
  const model = scriptedModel({
    id: "scripted-math",
    turns: [
      { toolCalls: [{ id: "call_1", name: "add", arguments: { a: 27, b: 15 } }] },
      "27 + 15 = 42."
    ]
  });

  const result = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: model.id, tools: [add] },
    "What is 27 + 15?",
    { providers: [model] } // the agent's model names the provider's id
  );
  return { result, requests: model.requests };
```

- Assert on behaviour: which tools ran, what they returned, what the model saw. A test that only checks for exit 0 proves nothing.
- For the CLI, use the built-in `echo` model.
- To test real provider code with no network, replay recorded vendor responses through `fetch` with `withReplay` and `replyExchange` from `@future-agi/omega-core/testing`. `liveOrScripted` switches a test to a real model when `OMEGA_LIVE_MODEL` is set. Every helper: [Testing API](../../docs/public-docs/reference/core/testing.md).
- [Testing agents without a key](../../docs/public-docs/production/testing.md) lists every stand-in the recipes use.

## Before you finish

- Type-check what you wrote. For code under `examples/docs/`, run `pnpm docs:typecheck`, then `pnpm docs:snippets`.
- Do not describe behaviour from memory. When a docs page and your memory disagree, the page wins; when the page and the code disagree, the code wins, and the page needs fixing.
- A `guardrails` item is enforced only with a `check` such as `secretsCheck()`, which reads the request and the final answer. One without a `check` or `builtin` enforces nothing: a run reports it `unenforced`, and refuses one of severity `block` unless `strictGuardrails: false` ([Security: guardrails](../../docs/public-docs/production/security.md#guardrails)). Gate tool calls with approvals (`annotations.approval` and an `approveTool` handler; [cookbook 12](../../examples/cookbook/12-approval-gated-ops-agent/README.md)) and the sandbox.
