# Migrate from Genkit
<!-- page: type=migration status=ready evidence=ci-replay applies-to=sdk,cli -->

Start a TypeScript migration by porting one working path from your Genkit JavaScript app: tools, model calls, flows and agents.

<!-- prompt: Migrate this project from Genkit to Omega -->
```text
Port this project from Genkit (JavaScript) to Omega, one working path at a time.

1. Search for: genkit(, ai.generate(, ai.generateStream(, ai.defineTool(, ai.defineFlow(,
   ai.definePrompt(, ai.defineAgent(, ai.defineInterrupt(, ai.retrieve(, maxTurns, genkit start.
2. Pick one path. A generate call with tools becomes runAgent with tool() objects; a flow with
   several steps becomes defineWorkflow; a flow that is one generate call becomes a plain function.
3. Replace the googleAI() plugin with a vendor:model string such as google:gemini-3.5-flash; the key
   comes from GEMINI_API_KEY. Replace Zod schemas with JSON Schema or the inputSchema shorthand.
4. Run the path's tests keyless (docs: get-started/migrate/from-genkit.md), then delete the Genkit
   version. Do not start a second path until the first one passes.
```

## Why teams move from Genkit

Genkit's Developer UI runs your flows, prompts, models and tools and shows their traces; flows carry input and output schemas; prompts live in Dotprompt files. Its Agents API, in beta, adds delegation: `agents()` gives an orchestrator one `delegate_to_<agentName>` tool per sub-agent. Genkit's orchestrator delegates through generated tools; Omega plans the tree, checks each node and splits what keeps failing:

| Topic | Genkit | Omega |
| --- | --- | --- |
| Who splits it | The orchestrator's model calls sub-agents through generated tools, up to `maxDelegations` per turn ([checked 2026-09-27](https://genkit.dev/docs/js/agents/multi-agent/)) | A society plans the goal into subtasks with dependencies and runs them in waves. A verified task tree splits a node that keeps failing (a model can write the split) and solves the parts in parallel ([example](#after-the-port-agents-that-work-together)) |
| A failed sub-agent | "Sub-agent interrupts and failures are returned to the orchestrator as tool output"; your instructions say what happens next ([checked 2026-09-27](https://genkit.dev/docs/js/agents/multi-agent/)) | In a verified task tree, a failure goes back with the check's evidence, a node that keeps failing is split, and a node that cannot be verified is abandoned, not accepted ([Verify a task tree](../../how-to/multi-agent/verify-a-task-tree.md)) |
| Budget across agents | `maxDelegations` caps delegation calls in one orchestrator turn ([checked 2026-09-27](https://genkit.dev/docs/js/agents/multi-agent/)) | Wrap the provider once, and one spend ledger pays for every agent's model calls, the split included; when it runs out, the run stops. Under a hard budget, a run refuses to start when a tool's model is on another ledger ([Shared ledgers](../../production/cost-and-budgets.md#shared-ledgers)) |

| Also in the runtime | What it does | Read more |
| --- | --- | --- |
| Messages between teams | With `mesh: { enabled: true }`, a society tree gives its members one message bus across every team. After a subtask, a member sends the first 400 characters of its result to a member of another team whose part has not started, while the run's message cap allows, and the message is put in front of that member's input; a channel you restrict is blocked and logged. It is at most one message per subtask, not an open conversation | [Mesh bus](../../orchestration/society.md#mesh-bus) |
| Tools an agent writes and keeps | Turn on the forge, and an agent that lacks a tool can write one. The tool is adopted when its own tests pass, though a writer reply with no code in it is still adopted as a stub that returns its input, and the model can call it from the next turn. Tool memory saves forged tools for later runs with versions and rollback, keeps hints and argument priors for each tool, and, with self-heal on, repairs or retires a tool that keeps failing | [Tool forge and tool memory](../../components/tool-forge.md) |
| Built-in organs | Capabilities the runtime runs around the agent loop, each off unless you turn it on or pick a profile: a context manager that keeps a long run bounded and restarts a stuck attempt from a brief, curiosity and pressure when the agent repeats itself, foraging when it seems unsure, a rot detector that stops a run before it plans on an empty result, and a completion check on each final answer | [Organs](../../components/organs.md) |
| Memory where your data lives | <!-- n: memory-backends -->30<!-- /n --> stores behind one interface, from SQLite and Postgres to Pinecone and Neo4j; in exact mode they return the same results, shown by the conformance kit for 21 on a real server, engine, package or emulator and for 9 managed stores against fakes only | [Memory backends](../../integrations/memory/index.md) |
| Any model provider | A `vendor:model` id picks OpenAI, Anthropic, Google Gemini, Groq, OpenRouter, xAI, DeepSeek or Mistral, and `chatCompletionsModel` reaches any OpenAI-compatible endpoint, local ones included | [Model providers](../../integrations/models/index.md) |
| Durable runs | Workflows checkpoint and resume, and run queues lease work to workers and recover after a crash | [Durable runs](../../orchestration/durable-runs.md) |
| A terminal agent | `omega chat` runs on the same runtime. One agent answers by default; ask it to split the work and it plans a task tree of typed nodes, starts the ready wave as background lanes (a coder in its own git worktree) and adds a reviewer node. It dispatches and drives the tree, and does not claim to have verified it | [The terminal agent](../../chat/index.md), [Background tasks and task trees](../../chat/background-tasks.md), [Work with the terminal agent](../../tutorials/terminal-agent.md) |

**What you give up.** The Developer UI that runs your own code, schema-typed flows and Dotprompt. Omega's package names are in [Installation](../installation.md). The full list is in [What has no equivalent](#what-has-no-equivalent).

<details><summary>Source</summary>

Genkit: [multi-agent delegation](https://genkit.dev/docs/js/agents/multi-agent/), checked 2026-09-27; [Developer UI](https://genkit.dev/docs/js/devtools/), checked 2026-09-25.

Omega: a node completes only on a `pass`, a `fail` is retried with the certificate's evidence and then decomposed, and `insufficient` does not pass (`packages/core/src/verified-task-tree.ts:290-304`); a parent needs verified children and a composition certificate (`packages/core/src/verified-task-tree.ts:776-806`). A hard-budget run refuses a tool whose model is bound to another ledger (`packages/core/src/runtime.ts:4050-4064`), and a society refuses a paid provider on another ledger (`packages/core/src/society-runtime.ts:2885-2889`). Every store ranks with one function (`packages/memory/src/stores/memory.ts:11844-11877`), which each backend calls through `searchAdmittedMemory` (`packages/memory/src/backends/memory-pgvector.ts:474`, `packages/memory/src/backends/memory-qdrant.ts:372`, `packages/memory/src/backends/memory-neo4j.ts:336`) and which admits a record through the scope and tenant gates before ranking it (`packages/memory/src/stores/memory.ts:11765-11771`, `packages/memory/src/stores/memory.ts:12937-12940`, `packages/memory/src/stores/memory.ts:12973-12979`). A forged tool is adopted only when its tests, run outside the tool's own code, pass (`packages/core/src/runtime-tool-forge.ts:599-654`) and is offered from the next turn (`packages/core/src/runtime.ts:9346-9360`); tool memory keeps versions (`packages/core/src/forged-tool-versioning.ts:171-177`), health (`packages/core/src/forged-tool-persistence.ts:522-528`) and hints, recipes and argument priors (`packages/core/src/tool-skill.ts:138-146`). A store recompiles tools adopted in earlier runs, and self-heal repairs or retires a failing tool (`packages/core/src/runtime-tool-forge.ts:125-144`). The organ switches: `packages/agent-harness/src/agent/profiles.ts:153-182`; a fresh start replaces the run's messages with a brief (`packages/core/src/runtime-context-manager.ts:432-435`). The `vendor:model` routes: `packages/core/src/models.ts:6947-6962` and `packages/core/src/models.ts:7162-7169`. A society plans subtasks with dependencies into waves (`packages/core/src/society-runtime.ts:3403-3404`), and a verified task tree solves 4 nodes at a time by default (`packages/core/src/verified-task-tree.ts:366`). The mesh bus is `packages/core/src/society-mesh-bus.ts:154-270`; a society tree builds one when `mesh.enabled` is set (`packages/core/src/society-tree.ts:2548-2569`), and after a subtask a member sends the first 400 characters of its result to a member of another team whose part has not started (`packages/core/src/society-runtime.ts:6617-6642`). The terminal agent answers directly by default (`packages/cli/src/chat/tui/live-controller.ts:1743-1746`); plan nodes carry a role, a lane and dependencies (`packages/cli/src/chat/task-tree-tool.ts:30-54`); a coder lane gets its own branch and worktree (`packages/cli/src/chat/background-worktrees.ts:133-148`); a reviewer node is added (`packages/cli/src/chat/task-tree-review.ts:30-60`); and `run_task_tree` does not claim verification (`packages/cli/src/chat/task-tree-run/tool.ts:21-27`).

</details>

## Concept map

| Genkit | Omega | Page | Checked on |
| --- | --- | --- | --- |
| `genkit({ plugins: [googleAI()], model })` | A `vendor:model` string on each agent, such as `google:gemini-3.5-flash` | [First real model](../first-real-model.md) | [2026-09-25](https://genkit.dev/docs/js/agents/define/) |
| `ai.defineTool({ name, description, inputSchema }, fn)` | `tool({ name, description, inputSchema, execute })` | [Tools](../../components/tools.md) | [2026-09-25](https://genkit.dev/docs/js/tool-calling/) |
| `ai.generate({ prompt, tools })` | `runAgent({ name, instructions, model, tools }, input)` | [Agents](../../components/agents.md) | [2026-09-25](https://genkit.dev/docs/js/tool-calling/) |
| `maxTurns` (default 5) | The run option `maxTurns` (default 8) | [Agents](../../components/agents.md#limit-turns) | [2026-09-25](https://genkit.dev/docs/js/tool-calling/) |
| `returnToolRequests: true` | Call the provider yourself and run the loop in your code | [Streaming](../../components/streaming.md#stream-without-an-agent) | [2026-09-25](https://genkit.dev/docs/js/tool-calling/) |
| `output: { schema }` | `output: jsonObjectOutput(...)` and `app.runJson` | [Structured output](../../components/structured-output.md) | [2026-09-25](https://genkit.dev/docs/js/models/) |
| `ai.generateStream` | The run option `onModelStreamEvent` | [Streaming](../../components/streaming.md) | [2026-09-25](https://genkit.dev/docs/js/models/) |
| `ai.defineFlow({ name, inputSchema, outputSchema }, fn)` | `defineWorkflow({ name, steps })` and `app.runWorkflow` | [Workflows](../../orchestration/workflows.md) | [2026-09-25](https://genkit.dev/docs/js/flows/) |
| `streamSchema`, `sendChunk` | The workflow run option `onEvent` | [Workflows](../../orchestration/workflows-execution.md#streaming-a-workflow) | [2026-09-25](https://genkit.dev/docs/js/flows/) |
| `ai.definePrompt`, `.prompt` files | A prompt registry with versions | [Prompts](../../components/prompts.md) | [2026-09-25](https://genkit.dev/docs/js/dotprompt/) |
| `ai.defineAgent({ name, system, tools, store })` | `agent({ name, instructions, tools, memory })` | [Agents](../../components/agents.md) | [2026-09-25](https://genkit.dev/docs/js/agents/define/) |
| `agent.chat({ sessionId })`, `InMemorySessionStore`, `FileSessionStore` | `app.session({ id })` with `history`, or a memory policy over `InMemoryMemoryStore` or `FileMemoryStore` | [Short-term memory](../../components/short-term-memory.md) | [2026-09-25](https://genkit.dev/docs/js/agents/define/) |
| `ai.defineInterrupt`, `respond()`, `restart()` | An `approveTool` handler, or a workflow approval step and resume | [Approvals](../../components/approvals-and-hitl.md) | [2026-09-25](https://genkit.dev/docs/js/agents/interrupts/) |
| `agents({ agents: [...] })` delegation middleware | `handoffs` on an agent, or a tool that runs another agent | [Handoffs and teams](../../orchestration/handoffs-and-teams.md) | [2026-09-25](https://genkit.dev/docs/js/agents/define/) |
| `ai.defineRetriever`, `ai.index`, `ai.retrieve` | Memory ingestion and store search | [Ingestion](../../memory/ingestion.md) | [2026-09-25](https://genkit.dev/docs/js/rag/) |
| Evaluators, `genkit eval:flow` | Eval suites, `omega eval` | [Evals](../../production/evals.md) | [2026-09-25](https://genkit.dev/docs/js/devtools/) |
| `genkit start -- <command>` (Developer UI) | `OMEGA_TRACE_FILE` and `omega web` | [See your run](../see-your-run.md) | [2026-09-25](https://genkit.dev/docs/js/devtools/) |
| `genkit flow:run <flowName>` | `omega workflow run <file>` | [Workflows](../../orchestration/workflows-execution.md#omega-workflow) | [2026-09-25](https://genkit.dev/docs/js/devtools/) |

## Port a working agent

Genkit's tool-calling guide defines a `getWeather` tool and asks the model about the weather in Baltimore. The port runs it on Gemini, the model Genkit's Google AI plugin serves.

<!-- tabs sync=migrate -->
<!-- tab: Before (Genkit) -->
Not run by Omega's CI; shown for comparison. The API follows the [tool-calling guide](https://genkit.dev/docs/js/tool-calling/), checked on 2026-09-26. `ai.generate` runs the tool loop up to `maxTurns`, 5 by default.

<!-- include: examples/docs/migrate/genkit/before/weather.ts#L7-L31 -->
```ts
import { googleAI } from "@genkit-ai/google-genai";
import { genkit, z } from "genkit";

const ai = genkit({ plugins: [googleAI()], model: googleAI.model("gemini-3.5-flash") });

export const getWeather = ai.defineTool(
  {
    name: "getWeather",
    description: "Gets the current weather in a given location",
    inputSchema: z.object({ location: z.string() }),
    outputSchema: z.string()
  },
  async ({ location }) => `The current weather in ${location} is 63°F and sunny.`
);

export async function main() {
  const response = await ai.generate({
    system: "Answer weather questions with the getWeather tool.",
    prompt: "What is the weather in Baltimore?",
    tools: [getWeather],
    maxTurns: 5
  });
  console.log(response.text);
  return response;
}
```
<!-- tab: After (Omega) -->
<!-- include: examples/docs/get-started/migrate/mg2/genkit/weather.ts#L3-L26 -->
```ts
import { runAgent, tool } from "@omega/core";

export const getWeather = tool({
  name: "getWeather",
  description: "Gets the current weather in a given location",
  inputSchema: { location: "string" }, // (1)
  execute: ({ location }: { location: string }) =>
    `The current weather in ${location} is 63°F and sunny.`
});

export async function main() {
  const result = await runAgent(
    {
      name: "Weather",
      instructions: "Answer weather questions with the getWeather tool.", // (2)
      model: "google:gemini-3.5-flash", // (3)
      tools: [getWeather]
    },
    "What is the weather in Baltimore?",
    { maxTurns: 5 } // (4)
  );
  console.log(result.content);
  return result;
}
```

<!-- annotations -->
1. The shorthand for `{ type: "object", properties: { location: { type: "string" } }, required: ["location"] }`, with no other keys allowed. A full JSON Schema works too.
2. `ai.generate` has a prompt and no agent. `runAgent` takes an agent, so the instructions that Genkit put in the prompt or a system message go here.
3. `google:` routes to the Gemini API and reads `GEMINI_API_KEY`. No plugin is registered.
4. The same bound as Genkit's `maxTurns`, but counted differently: see [Tool loop](#tool-loop).
<!-- /tabs -->

Run the Omega version:

<!-- verified-by: examples/docs/get-started/migrate/mg2/genkit/weather.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg2/genkit/weather-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg2/genkit/weather-output.ts -->
```text
It is 63°F and sunny in Baltimore right now.
```

The output comes from two recorded Gemini replies, served to the real Gemini provider code at the Gemini API's OpenAI-compatible endpoint. The first reply asks for `getWeather`, the runtime checks the arguments against the schema and runs the tool, and the second answers from its result. The test also checks that the key goes out as the credential and that the tool's string result reaches the model JSON-encoded.

## After the port: agents that work together

The agent you ported can also join a team. A buyer agent prices kit K-9 with a `quote` tool, a check you write recomputes each total, and a model splits the order when the buyer keeps failing. A purchaser orders through an approval, memory keeps the order, and one ledger pays for every model call.

<!-- include: examples/docs/migrate/why/purchasing-team.ts#L7-L149 -->
```ts
import {
  agent,
  agentNodeSolver,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  InMemoryMemoryStore,
  llmNodeDecomposer,
  runAgent,
  runVerifiedTaskTree,
  tool,
  type NodeCertifier,
  type ToolApprovalHandler
} from "@omega/core";

export const PRICE_LIST: Record<string, number> = { widget: 12.5, gadget: 7.25, gizmo: 40 };
export const ORDER = "Kit K-9: 3 x widget, 4 x gadget, 1 x gizmo";
export const BUYER = "Price what you are asked with the quote tool. Answer with the total only.";
export const PURCHASER = "Place the order you are given with place_order. Answer from memory.";
export const SPLIT = "Split the order into one sub-step per line, written as '<qty> x <sku>'.";

const cents = (usd: number) => Math.round(usd * 100) / 100;
const lastUsd = (text: unknown) => {
  const amounts = [...String(text).matchAll(/\$?(\d+(?:\.\d+)?)/g)];
  return Number(amounts.at(-1)?.[1]);
};

// Two tools: a read-only price lookup, and an order that always needs approval.
const quote = tool({
  name: "quote",
  description: "Unit price in USD of one SKU from the price list.",
  inputSchema: { sku: "string" },
  annotations: { readOnly: true },
  execute: ({ sku }: { sku: string }) => ({ sku, unitUsd: PRICE_LIST[sku] ?? null })
});
const placeOrder = tool({
  name: "place_order",
  description: "Place the purchase order for a kit at a total in USD.",
  inputSchema: { kit: "string", totalUsd: "number" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Orders spend money." } },
  execute: async ({ kit, totalUsd }: { kit: string; totalUsd: number }, context) => {
    const orderId = "PO-1";
    if (context.userId !== undefined) {
      await context.remember({
        scope: "user",
        ownerId: context.userId,
        kind: "semantic",
        content: `${kit} was ordered as ${orderId} for $${totalUsd.toFixed(2)}.`,
        tags: ["orders"],
        importance: 0.8
      });
    }
    return { orderId, kit, totalUsd };
  }
});

// The check: recompute the total from the price list. It never asks an agent.
export const certify: NodeCertifier = async (node) => {
  const lines = [...node.goal.matchAll(/(\d+) x (widget|gadget|gizmo)/g)];
  if (lines.length === 0) {
    return { verdict: "insufficient", evidence: "no priced lines", certificateKind: "execute" };
  }
  const sum = lines.reduce((total, [, qty, sku]) => total + Number(qty) * PRICE_LIST[sku!]!, 0);
  const expected = cents(sum);
  return {
    verdict: node.output === expected ? "pass" : "fail",
    evidence: `recomputed ${expected.toFixed(2)}; got ${String(node.output)}`,
    certificateKind: "execute"
  };
};

export async function main(
  model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini",
  capUsd = 0.25
) {
  // One ledger for every model call on the team. The rates are placeholders.
  const price = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };
  const ledger = createSpendBudgetLedger({
    id: "kit-k9",
    policy: { maxRunUsd: capUsd, priceTable: { [model]: price } }
  });
  let calls = 0;
  ledger.subscribe((event) => {
    if (event.kind === "settled") calls += 1;
  });
  const provider = createSpendBudgetedModelProvider(createProviderFromModel(model), ledger);

  // The task tree: the buyer agent solves each node; a model splits a node that keeps failing.
  const buyer = agent({ name: "Buyer", instructions: BUYER, model, tools: [quote] });
  const tree = await runVerifiedTaskTree(ORDER, {
    solve: agentNodeSolver({
      agentOf: () => buyer,
      runAgentOptions: { providers: [provider] },
      deliverableFrom: (run) => lastUsd(run.content)
    }),
    certify,
    decompose: llmNodeDecomposer({ model: provider, instructions: SPLIT }),
    compose: (_parent, children) => cents(children.reduce((sum, c) => sum + Number(c.output), 0)),
    maxAttemptsPerNode: 2,
    maxDepth: 1
  });
  for (const node of tree.nodes) {
    const rejected = `${node.attempts} answers rejected, then split`;
    const split = node.childIds.length > 0 ? ` (${rejected})` : "";
    const usd = Number(node.output).toFixed(2);
    console.log(`${"  ".repeat(node.depth)}${node.goal}: ${node.status} $${usd}${split}`);
  }

  // The purchaser orders; finance approves only the total the tree verified.
  const finance: ToolApprovalHandler = (request) =>
    tree.verified && request.arguments.totalUsd === tree.root.output
      ? { approved: true, reviewerId: "finance" }
      : { approved: false, reason: "Only a verified total can be ordered.", reviewerId: "finance" };
  const purchaser = agent({
    name: "Purchaser",
    instructions: PURCHASER,
    model,
    tools: [placeOrder],
    memory: { enabled: true, scopes: ["user"] }
  });
  const memory = new InMemoryMemoryStore();
  const total = Number(tree.root.output).toFixed(2);
  const placed = await runAgent(purchaser, `Order ${ORDER} at the verified total of $${total}.`, {
    providers: [provider],
    approveTool: finance,
    memory,
    run: { userId: "ops-team", sessionId: "k9-order" }
  });
  const order = placed.toolResults.find((result) => result.name === "place_order");
  console.log(`place_order: ${order?.ok === true ? "approved by finance" : "refused by finance"}`);

  // A later session: the order comes back from memory.
  const later = await runAgent(purchaser, "What did we pay for kit K-9?", {
    providers: [provider],
    memory,
    run: { userId: "ops-team", sessionId: "k9-review" }
  });
  console.log(`later: ${String(later.content)}`);
  const spend = ledger.snapshot();
  const cap = capUsd.toFixed(2);
  console.log(`one ledger: ${calls} model calls, $${spend.usd.toFixed(5)} of $${cap}`);
  return { tree, placed, later, calls, spend, memory: await memory.list() };
}
```

Keyless, a scripted model plays the agents; the task tree, the check, the approval, the store and the ledger are the real runtime:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/migrate/why/purchasing-team-output.ts -->
```text
Kit K-9: 3 x widget, 4 x gadget, 1 x gizmo: verified $106.50 (2 answers rejected, then split)
  3 x widget: verified $37.50
  4 x gadget: verified $29.00
  1 x gizmo: verified $40.00
place_order: approved by finance
later: We paid $106.50 for kit K-9, order PO-1.
one ledger: 13 model calls, $0.00585 of $0.25
```

| Part | What it does here | Read more |
| --- | --- | --- |
| `runVerifiedTaskTree` | Accepts a node only when `certify` returns `pass`. A failure goes back to the buyer with its evidence; after two, the node is split, and the parent must pass the same check over its children's sum | [Verify a task tree](../../how-to/multi-agent/verify-a-task-tree.md) |
| `agentNodeSolver` | Runs your agent on each node of the tree | [Node solvers](../../components/verification-options.md#node-solvers) |
| `llmNodeDecomposer` | A model writes the split, from the goal and your instruction | [Model decomposer](../../components/verification-options.md#gate-certifier-and-model-decomposer) |
| `annotations.approval`, `approveTool` | Every `place_order` call waits for the finance rule, and a refused call does not run at all | [Approvals](../../components/approvals-and-hitl.md) |
| `memory`, `context.remember` | The tool writes the order, and a later session's prompt recalls it | [Memory in agents](../../memory/in-agents.md) |
| `createSpendBudgetedModelProvider` | Charges every model call on the team, the split included, to one ledger; when the cap cannot cover the next call, that call is refused and the run stops | [Shared ledgers](../../production/cost-and-budgets.md#shared-ledgers) |

CI runs this file on the OpenAI, Anthropic and Chat Completions wire formats ([test](../../../../examples/docs/migrate/why/purchasing-team.test.ts)). For a real model, set the vendor's key and `OMEGA_LIVE_MODEL` to any `vendor:model` id from [Model providers](../../integrations/models/index.md).

> [!CAUTION]
> A live run makes several vendor calls (13 above) and bills your account. The ledger uses placeholder rates, so its line is not your bill.

Not run by CI:

```text
ANTHROPIC_API_KEY=... OMEGA_LIVE_MODEL=anthropic:claude-sonnet-4-6 node --import tsx \
  --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/migrate/why/purchasing-team.ts

GROQ_API_KEY=... OMEGA_LIVE_MODEL=groq:openai/gpt-oss-120b node --import tsx \
  --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs \
  examples/docs/migrate/why/purchasing-team.ts
```

## Tool loop

Genkit's `maxTurns` bounds the back-and-forth between the model and the tools. Here `maxTurns` counts the model turns that may call tools, 8 by default. When the last of them still asks for a tool, the runtime makes one more call with `tool_choice: "none"` and asks for the answer. With `maxTurns: 5`, a model that calls a tool every turn gets six calls; the test runs that case.

To handle tool calls yourself, as `returnToolRequests: true` does, call the provider directly and run the loop in your code ([Stream without an agent](../../components/streaming.md#stream-without-an-agent)). An agent run executes the tool calls it allows.

## Flows

A flow is a function with an input and output schema that Genkit traces and serves in the Developer UI. When the flow is one `generate` call, port it as a plain async function around `runAgent`. When it has steps, port it as a workflow, where each step's input and output is recorded and the run is checkpointed:

<!-- tabs sync=migrate -->
<!-- tab: Before (Genkit) -->
Not run by Omega's CI; shown for comparison. The API follows [Flows](https://genkit.dev/docs/js/flows/), checked on 2026-09-26.

<!-- include: examples/docs/migrate/genkit/before/flow.ts#L7-L32 -->
```ts
import { googleAI } from "@genkit-ai/google-genai";
import { genkit, z } from "genkit";

const ai = genkit({ plugins: [googleAI()] });

export const menuSuggestionFlow = ai.defineFlow(
  {
    name: "menuSuggestionFlow",
    inputSchema: z.object({ theme: z.string() }),
    outputSchema: z.object({ menuItem: z.string() })
  },
  async ({ theme }) => {
    const { text } = await ai.generate({
      model: googleAI.model("gemini-3.5-flash"),
      system: "Reply with the name of one menu item and nothing else.",
      prompt: `Invent a menu item for a ${theme} themed restaurant.`
    });
    return { menuItem: text };
  }
);

export async function main() {
  const result = await menuSuggestionFlow({ theme: "pirate" });
  console.log(JSON.stringify(result));
  return result;
}
```
<!-- tab: After (Omega) -->
<!-- include: examples/docs/get-started/migrate/mg2/genkit/flow.ts#L3-L36 -->
```ts
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep
} from "@omega/core";

export const menuSuggestionFlow = defineWorkflow({
  name: "menuSuggestionFlow",
  steps: [
    inputStep(), // (1)
    agentStep(
      "suggest",
      {
        id: "chef",
        name: "Chef",
        instructions: "Reply with the name of one menu item and nothing else.",
        model: "google:gemini-3.5-flash",
        tools: []
      },
      { input: "Invent a menu item for a {{input.theme}} themed restaurant." } // (2)
    ),
    outputStep("final", { input: { menuItem: "{{nodes.suggest.content}}" } }) // (3)
  ]
});

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel("google:gemini-3.5-flash")] });
  const run = await app.runWorkflow(menuSuggestionFlow, { theme: "pirate" }); // (4)
  console.log(`${run.status}: ${JSON.stringify(run.output)}`);
  return run;
}
```

<!-- annotations -->
1. The run's input, `{ theme: "pirate" }`, as the state's `input`.
2. A template into the run's state. The agent step calls the model with this text as its input.
3. The output step builds the flow's `{ menuItem }` shape from the agent step's answer.
4. `app.runWorkflow` resolves with the whole run: status, steps, checkpoints and output.
<!-- /tabs -->

Run its test:

<!-- verified-by: examples/docs/get-started/migrate/mg2/genkit/flow.test.ts -->
```bash
node scripts/docs/run-snippets.mjs --only get-started/migrate/mg2/genkit
```

The test checks that only the agent step called a model, with `Invent a menu item for a pirate themed restaurant.` as its input, and that the run returned `{"menuItem":"Captain's Kraken Calamari"}`.

A workflow does not validate its input or output against a schema, as a flow does. Check the input before `runWorkflow`, and give an agent step a structured-output contract when its answer must have a shape ([Structured output](../../components/structured-output.md)). A flow's `sendChunk` stream becomes the workflow's `onEvent` handler, which receives every step and model event as it happens ([Streaming a workflow](../../orchestration/workflows-execution.md#streaming-a-workflow)).

<details><summary>Source</summary>

`DefineWorkflowOptions` has no input or output schema field (`packages/core/src/framework.ts:999-1037`).

</details>

## Agents, sessions and interrupts

Genkit's Agents API keeps a conversation in a session store and resumes interrupts. The parts map like this:

- **`ai.defineAgent`** becomes `agent()`: `system` becomes `instructions`, and `tools` stays `tools`.
- **A session store** becomes one of two things. Carry the transcript yourself with `app.session()` and the run option `history` ([Short-term memory](../../components/short-term-memory.md)). Or give the agent a memory policy over a `FileMemoryStore`, and the runtime stores and recalls turns ([Memory in agents](../../memory/in-agents.md)).
- **`ai.defineInterrupt` with `respond()`** becomes an `approveTool` handler that waits for a person and returns the decision ([Ask a person](../../components/approvals-and-hitl.md#ask-a-person)). A refusal's reason is what the model reads.
- **`restart()` after a change** becomes a workflow approval step: the run stops with status `waiting`, and resuming from its checkpoint with the decision continues from that step ([Humans in the loop](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait)).
- **Delegation middleware** (`delegate_to_<agent>` tools) becomes `handoffs` on the coordinator, or a tool whose body runs the specialist; [Migrate from the OpenAI Agents SDK](from-openai-agents-sdk.md#agents-as-tools) shows the second.

## The Developer UI

`genkit start` runs your code beside a local UI that lists flows and their traces. Here every run records its trace. Set `OMEGA_TRACE_FILE` to write it to a file, and read it as [See your run](../see-your-run.md) shows.

For automatic tracing, see [Automatic trace export policy](../../production/observability.md#automatic-trace-export-policy).

`omega web` serves a chat with its one built-in agent in your browser. It does not list or run your own workflows ([Local web console](../../deploy/web-gui.md)).

For flows from the command line, `omega workflow run` runs a workflow file and `omega eval` scores an agent against a suite ([Workflows](../../orchestration/workflows-execution.md#omega-workflow), [Evals](../../production/evals.md#run-a-suite-from-the-cli)).

## What has no equivalent

> [!WARNING]
> **Limits.**
>
> - **Checkout-based examples.**
>
>   Omega's packages are version <!-- n: version:@omega/cli -->1.8.2<!-- /n --> ([Installation](../installation.md)); the examples on this page use a source checkout.
>
>   Build Omega from source and import its packages from the checkout ([Installation](../installation.md)).
>
> - **Schema-checked flow input and output.**
>
>   `defineWorkflow` takes no input or output schema.
>
> - **A UI that runs your own flows, prompts and tools.**
>
>   `omega web` chats with one agent at a time: the built-in one, or a spec you pass with `--spec`.
>
> - **Dotprompt files.**
>
>   Prompts live in a prompt registry, not in `.prompt` files with front matter.
>
> - **A Firestore session store** or another managed store for chat sessions; use a [memory backend](../../integrations/memory/index.md) or your own database for `history`.
>
> - **SDKs in other languages.**
>
>   Omega is TypeScript.
>
> - **A frontend SDK or generative-UI components.**
>
>   Omega ships no browser hooks or UI kit; send run events to your own UI.
>
> - **Inside a society.**
>
>   `workerProvider` members have the tools you pass in `memberTools`, enabled `askMember` tools and adopted capability tools. `memberApproval` governs their calls.
>
>   A society runs one subtask at a time unless you raise `maxConcurrentSubtasks`; without a `workerCriterionVerifier` it checks only success criteria that quote exact text, against the member's own artifact ([Society](../../orchestration/society.md#limits)).
>
> - **Dollar caps on other models.**
>
>   A paid model without a built-in rate needs your own `priceTable`; supplying a table disables built-in fallback ([Cost and budgets](../../production/cost-and-budgets.md#limits)).
>
<details><summary>Source</summary>

A society member built from a `workerProvider` receives enabled `askMember` tools and adopted capability tools (`packages/core/src/society-runtime.ts:4285-4315`, `packages/core/src/society-runtime.ts:4287-4300`), run with the approval settings of `memberApproval` and no others (`packages/core/src/society-runtime.ts:4429-4443`, `packages/core/src/society-runtime.ts:7652-7660`); `maxConcurrentSubtasks` defaults to 1 (`packages/core/src/society-runtime.ts:3078`); success criteria are checked against tool evidence only when `workerCriterionVerifier` is set (`packages/core/src/society-runtime.ts:2043-2052`, `packages/core/src/society-runtime.ts:4561-4586`), and otherwise only when they quote exact text, against the member's artifact (`packages/core/src/society-runtime.ts:4587-4613`). The built-in prices: `packages/core/src/spend-budget.ts:124-127`; an unpriced model under a USD cap is refused in block mode (`packages/core/src/spend-budget.ts:155-159`).

</details>

## Checklist

- Every `ai.generate` with tools is a `runAgent` call, and every multi-step flow is a workflow or a function around `runAgent`.
- Model names are `vendor:model` strings from [First real model](../first-real-model.md), and keys come from the vendor's variable.
- Zod schemas have become JSON Schema or the shorthand, and flow inputs are checked before the run.
- Interrupts are approval handlers or workflow approval steps.
- Tests run keyless against recorded replies ([Test without an API key](../../how-to/production/test-without-an-api-key.md)).
- No `genkit` import is left in the ported path.

## Next steps

<!-- cards -->
- [Workflows](../../orchestration/workflows.md): steps, edges, approvals, checkpoints and run stores.
- [Tools](../../components/tools.md): schemas, results and the checks on every call.
- [See your run](../see-your-run.md): read the trace of a run.
- [Why Omega](../why-omega.md): what differs, and what Omega does not provide.
<!-- /cards -->
