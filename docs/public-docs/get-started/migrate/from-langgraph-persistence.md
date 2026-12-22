# Migrate LangGraph persistence: interrupts, checkpointers, time travel and the store
<!-- page: type=migration status=ready evidence=ci-replay -->

Move the parts of a LangGraph.js graph that pause and remember to Omega: interrupts, checkpointers, time travel and the long-term store. This page continues [Migrate from LangGraph](from-langgraph.md), which covers graphs, edges, streaming and supervisors. Every Omega example on this page runs in CI with no API key.

<!-- prompt: Migrate this project's LangGraph persistence to Omega -->
```text
Port this project's LangGraph persistence to Omega, one graph at a time.

1. Search for: interrupt(, Command(, resume, interruptBefore, interruptAfter, checkpointer,
   MemorySaver, thread_id, getState, getStateHistory, updateState, and store (InMemoryStore,
   put, search). List every graph that pauses, saves state or reads long-term memory.
2. Each interrupt between nodes becomes an approvalStep or waitStep, and a resume becomes
   runner.resume. An interrupt( in the middle of a node becomes workflowInterrupt() in the tool
   that a toolStep runs. An interrupt inside a tool becomes a tool approval.
3. A checkpointer becomes an awaited onEvent handler that saves each checkpoint under your thread
   id. Time travel becomes workflowStateHistory and a resume from one checkpoint.
4. A long-term store becomes a memory store, wrapped with toLangGraphStore while a LangGraph graph
   still uses it.
5. Write a keyless test that asserts nothing runs before the approval and that a saved checkpoint
   resumes. Then run the workflow once on real models.

Follow docs/public-docs/get-started/migrate/from-langgraph-persistence.md. Before you rely on a
feature, check its "What has no equivalent" section.
```

## Concept map

Each row links the Omega page that documents the feature, and the LangGraph page it was checked against.

<!-- table: filter -->
| LangGraph | Omega | Page | Checked on |
| --- | --- | --- | --- |
| `interruptBefore`, `interruptAfter` on `compile` or `invoke` | An `approvalStep` before or after the step, fixed in the graph | [Humans in the loop](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait) | [2026-09-26](https://docs.langchain.com/oss/javascript/langgraph/interrupts) |
| `interrupt`, `Command` with `resume` | `approvalStep` or `waitStep`, then `runner.resume`; inside the tool of a `toolStep`, `workflowInterrupt(payload)`, answered under its `resumeKey` ([Pause inside a tool step](../../orchestration/workflows-execution.md#pause-inside-a-tool-step)) | [Workflows](../../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait) | [2026-09-25](https://docs.langchain.com/oss/javascript/langgraph/interrupts) |
| `interrupt` inside a tool, to review a call before it runs | Tool `annotations.approval` and the `approveTool` handler | [Human in the loop](from-langchain-patterns.md#human-in-the-loop) | [2026-09-26](https://docs.langchain.com/oss/javascript/langgraph/interrupts) |
| `checkpointer`, `MemorySaver`, `thread_id` | An awaited `onEvent` handler that saves each checkpoint under your thread id, then `resume` from it | [Save checkpoints to your own store](../../how-to/workflows/save-checkpoints-to-your-own-store.md) | [2026-09-25](https://docs.langchain.com/oss/javascript/langgraph/persistence) |
| `getStateHistory`, replay from a checkpoint | `workflowStateHistory(store, runId)` on a stored run, newest first, or `run.checkpoints`, and `resume` from one of them | [Fork a run from a checkpoint](../../how-to/workflows/fork-a-run-from-a-checkpoint.md) | [2026-09-25](https://docs.langchain.com/oss/javascript/langgraph/use-time-travel) |
| A store for memory across threads, `InMemoryStore` | A memory store and the agent's `memory` policy. To keep a LangGraph graph, pass the memory store through `toLangGraphStore` as its `store` | [Memory in agents](../../memory/in-agents.md), [Long-term memory](#long-term-memory-the-store) | [2026-09-25](https://docs.langchain.com/oss/javascript/langgraph/add-memory) |
| `updateState` | In your own process, `updateWorkflowState(store, workflow, runId, { nodeId, output })` on a run in a `WorkflowRunStore`: it replaces that node's whole output at the newest checkpoint, or the one `checkpointId` names, and returns a fork that is saved only when you `resume` its `checkpoint` with the `plan`'s input and earlier steps. It leaves `state` channels as they were. On a deployment, `remoteGraph(client).updateState(config, values, asNode)` or `client.threads.updateState` from `@omega/sdk` writes `values` as a node's output as a new paused run | [Go back in time from TypeScript](../../how-to/deploy/go-back-in-time-from-typescript.md), [Fork a run from a checkpoint](../../how-to/workflows/fork-a-run-from-a-checkpoint.md) | [2026-09-25](https://docs.langchain.com/oss/javascript/langgraph/use-subgraphs) |

## Port a working agent

### Interrupts and checkpointers

<!-- tabs sync=migrate -->
<!-- tab: Before (LangGraph) -->
Not run by Omega's CI; shown for comparison. The API follows [Interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts), checked on 2026-09-26.

<!-- include: examples/docs/migrate/langgraph/before/interrupt.ts#L7-L46 -->
```ts
import {
  Command,
  END,
  interrupt,
  MemorySaver,
  START,
  StateGraph,
  StateSchema,
  type GraphNode
} from "@langchain/langgraph";
import * as z from "zod";

const State = new StateSchema({
  to: z.string(),
  approved: z.boolean().optional(),
  sent: z.boolean().optional()
});

const approve: GraphNode<typeof State> = () => ({
  approved: interrupt("Do you approve this action?")
});
const send: GraphNode<typeof State> = () => ({ sent: true });

export const graph = new StateGraph(State)
  .addNode("approve", approve)
  .addNode("send", send)
  .addEdge(START, "approve")
  .addConditionalEdges("approve", (state) => (state.approved ? "send" : END), ["send", END])
  .addEdge("send", END)
  .compile({ checkpointer: new MemorySaver() });

export async function main() {
  const config = { configurable: { thread_id: "thread-1" } };
  const waiting = await graph.invoke({ to: "alex@example.com" }, config);
  console.log(`waiting: ${JSON.stringify(waiting.__interrupt__)}`);

  const done = await graph.invoke(new Command({ resume: true }), config);
  console.log(`sent to ${done.to}: ${done.sent}`);
  return { waiting, done };
}
```
<!-- tab: After (Omega) -->
<!-- include: examples/docs/get-started/migrate/mg1/langgraph/interrupt.ts#L4-L67 -->
```ts
import {
  AgentWorkflowRunner,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentWorkflowCheckpoint
} from "@omega/core";

export const sendEmail = tool({
  name: "send_email",
  description: "Send the drafted email.",
  inputSchema: { to: "string" },
  execute: ({ to }: { to: string }) => ({ sent: true, to })
});

export const approvalFlow = defineWorkflow({
  name: "Send with approval",
  outputNodeId: "final",
  steps: [
    inputStep(),
    approvalStep("approve", { reason: "Do you approve this action?" }), // (1)
    toolStep("send", sendEmail, { arguments: { to: "{{input.to}}" } }),
    outputStep("final", {
      input: { approval: "{{nodes.approve}}", send: "{{nodes.send.content}}" }
    })
  ],
  edges: [
    workflowEdge("input", "approve"),
    workflowEdge("approve", "send", {
      kind: "branch", condition: { path: "output.approved", equals: true } // (2)
    }),
    workflowEdge("approve", "final", { kind: "fallback" }),
    workflowEdge("send", "final")
  ]
});

export const checkpointer = new Map<string, AgentWorkflowCheckpoint[]>(); // (3)

export async function start(threadId: string, to: string) {
  const saved: AgentWorkflowCheckpoint[] = [];
  const app = createOmega({ tools: [sendEmail] });
  const run = await app.runWorkflow(approvalFlow, { to }, {
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed") saved.push(event.checkpoint!); // (4)
    }
  });
  checkpointer.set(threadId, saved);
  return run;
}

export async function resume(threadId: string, to: string, approved: boolean) {
  const checkpoint = checkpointer.get(threadId)!.at(-1)!; // (5)
  const app = createOmega({ tools: [sendEmail] }); // (6)
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  return runner.resume(approvalFlow.workflow, {
    input: { to },
    metadata: { workflowApprovals: { approve: approved } } // (7)
  }, { checkpoint });
}
```

<!-- annotations -->
1. The run stops here with status `waiting`, and its output says what it waits for.
2. The step records the decision and does not gate anything by itself. Branch on `output.approved`.
3. Your checkpointer: any store keyed by thread id.
4. The handler is awaited, so each checkpoint is saved before the run goes on.
5. The last checkpoint of a waiting run is its `waiting` checkpoint.
6. Stands in for another process: nothing is shared with the first run but the store. Register the workflow's tools on this app too: `runner.resume` does not register them, as `app.runWorkflow` does.
7. The decision, under the step's id. `Command({ resume })` carried this value.
<!-- /tabs -->

The Omega version prints:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langgraph/interrupt.ts -->
```text
waiting: {"waiting":{"kind":"approval","nodeId":"approve","reason":"Do you approve this action?","approvalId":"approve","input":{"to":"alex@example.com"}}}
succeeded: sent to alex@example.com
```

The tests check that nothing is sent before the approval, that the checkpoints survive a JSON round trip, and that a rejection skips the send step. A resumed run does not repeat a finished step. Another test resumes on an app with no tools: the send step fails with `Unknown tool: send_email`, and the run with it. To wait for data rather than a yes or no, use `waitStep` and pass the value under `workflowResumes`: [Wait for a reply](../../how-to/workflows/wait-for-a-reply.md). [Save checkpoints to your own store](../../how-to/workflows/save-checkpoints-to-your-own-store.md) does the same with a real store.

An `interrupt` inside a tool, to review each call before it runs, needs no workflow: give the tool an approval annotation and the run an `approveTool` handler, as in [Human in the loop](from-langchain-patterns.md#human-in-the-loop). When the `interrupt()` sits in the middle of a node, with code before and after it, move that code into the tool a `toolStep` runs and call `workflowInterrupt(payload)` there: the run waits under the `resumeKey` `<step id>:interrupt:<n>`, and a resume that puts the answer under that key in `metadata.workflowResumes` runs the tool again from the top ([Pause inside a tool step](../../orchestration/workflows-execution.md#pause-inside-a-tool-step)).

<details><summary>Source</summary>

`app.runWorkflow` registers the workflow's tools on the app before it runs (`packages/core/src/framework.ts:2342-2356`, `packages/core/src/framework.ts:2406-2438`); `AgentWorkflowRunner.resume` registers nothing and runs the remaining steps with the runtime it was given (`packages/core/src/workflow.ts:1010-1044`).

</details>

## Time travel

<!-- tabs sync=migrate -->
<!-- tab: Before (LangGraph) -->
Not run by Omega's CI; shown for comparison. The API follows [Time travel](https://docs.langchain.com/oss/javascript/langgraph/use-time-travel), checked on 2026-09-26. `builder` is the joke graph from [Graphs, nodes and edges](from-langgraph.md#graphs-nodes-and-edges).

<!-- include: examples/docs/migrate/langgraph/before/time-travel.ts#L8-L24 -->
```ts
import { MemorySaver } from "@langchain/langgraph";
import { builder } from "./joke-graph.ts";

export async function main() {
  const graph = builder.compile({ checkpointer: new MemorySaver() });
  const config = { configurable: { thread_id: "jokes-1" } };
  const original = await graph.invoke({ subject: "ice cream", style: "pun" }, config);

  const history = await Array.fromAsync(graph.getStateHistory(config));
  const beforeJoke = history.find((snapshot) => snapshot.next.includes("writeJoke"))!;
  const forkConfig = await graph.updateState(beforeJoke.config, { style: "limerick" });
  const fork = await graph.invoke(null, forkConfig);

  console.log(`original: ${original.joke}`);
  console.log(`fork: ${fork.joke}`);
  return { original, fork };
}
```
<!-- tab: After (Omega) -->
<!-- include: examples/docs/get-started/migrate/mg1/langgraph/time-travel.ts#L4-L21 -->
```ts
import { AgentWorkflowRunner, createOmega, createProviderFromModel } from "@omega/core";
import { jokeGraph } from "./joke-graph.ts";

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const original = await app.runWorkflow(jokeGraph, { subject: "ice cream", style: "pun" });

  const history = original.checkpoints; // (1)
  const beforeJoke = history.find((checkpoint) => checkpoint.nextNodeIds.includes("joke"))!; // (2)
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const fork = await runner.resume(jokeGraph.workflow, {
    input: { subject: "ice cream", style: "limerick" } // (3)
  }, { checkpoint: beforeJoke });

  console.log(`original: ${original.output}`);
  console.log(`fork: ${fork.output}`);
  return { original, fork };
}
```

<!-- annotations -->
1. The run's checkpoints, one per superstep and one at the end.
2. The checkpoint whose next step is `joke`.
3. The change goes in the input. A resume starts a new run; the original run is not changed.
<!-- /tabs -->

The Omega version prints:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langgraph/time-travel-output.ts -->
```text
original: Penguins love ice cream: they never lose their cool.
fork: A penguin who lived on the floe / ate ice cream wherever he'd go.
```

The test checks that the fork made one model request, for the joke, with the new style. [Fork a run from a checkpoint](../../how-to/workflows/fork-a-run-from-a-checkpoint.md) keeps both runs in a run store.

## Long-term memory: the store

A LangGraph graph reads and writes long-term memory through its `store`, and LangMem's `manage_memory` and `search_memory` tools use the same object. To bring that memory to Omega before you port the graph, install `@future-agi/omega-langchain-adapter` (`npm install @future-agi/omega-core @future-agi/omega-langchain-adapter`), wrap an Omega memory store with `toLangGraphStore`, and pass the result to `compile`:

<!-- include: examples/docs/get-started/migrate/mg1/langgraph/long-term-store.ts#L3-L16 -->
```ts
import { InMemoryMemoryStore } from "@omega/core";
import { toLangGraphStore } from "@omega/langchain-adapter";

export async function main() {
  const store = toLangGraphStore(new InMemoryMemoryStore()); // (1)
  // With LangGraph: const graph = builder.compile({ store });

  await store.put(["memories", "user-1"], "diet", { text: "Avoids gluten and prefers vegetarian food" }); // (2)
  await store.put(["memories", "user-1"], "city", { text: "Lives in Lisbon" });
  const hits = await store.search(["memories", "user-1"], { query: "vegetarian food", limit: 1 }); // (3)

  console.log(`recalled: ${hits[0]?.key} (${hits[0]?.value.text})`);
  return { hits, namespaces: await store.listNamespaces() };
}
```

<!-- annotations -->
1. The adapter takes any Omega memory store, and imports no LangChain or LangGraph package. A store you share between organizations needs `{ identity: { orgId } }`, and the adapter reads and lists only that organization's items.
2. Each namespace and key is one Omega record, and a put on an existing key updates it. Every string leaf and object key of the value is screened with the memory store's own write gate (or the adapter's `writeGate` option when you pass one): a secret rejects the `put` and nothing is stored, and personal data in a string is masked in its leaf, so a masked leaf comes back masked. A number keeps its type and goes through the full gate: a secret rejects the `put`, and a number the gate would mask (a card-shaped number) is refused with a `TypeError` that names the field path (positional, such as `value.<key#0>.<key#1>`, when the joined path would be masked), so keep personal data in strings or build the memory store with `writeGate: { redactPii: false }`; an `options.writeGate` you pass to the adapter must allow the number too. The in-memory, file and SQLite stores and the vector, graph and search backends in `@omega/memory` (pgvector included) expose their gate to the adapter. A key or namespace label that carries a secret or personal data is refused with a `TypeError`, and a delete the memory store refuses, while the record is still stored, rejects `delete` and `put` of null. A cleanup the store refuses is reported by record id.
3. A `query` ranks the items under the namespace prefix with the memory store's own search and returns a `score`. Without a `query`, `search` lists the items newest first, and `filter` accepts exact matches and the `$eq`, `$ne`, `$gt`, `$gte`, `$lt` and `$lte` operators.

The adapter covers the store contract: `get`, `put`, `delete`, `search`, `listNamespaces` and `batch`. It stores JSON objects, and it does not call a model or an embedder of its own; the memory store you pass decides how recall ranks. The test checks the recalled item and that a secret is refused.

## What has no equivalent

> [!WARNING]
> **Limits.**
>
> - The examples on this page use a source checkout.
>
>   Omega's packages are version <!-- n: version:@omega/cli -->1.8.2<!-- /n -->: [Installation](../installation.md).
>
>
> - An `interrupt` in the middle of an agent step: there a pause is a step of its own, fixed in the graph. A tool step's tool pauses mid-call with [`workflowInterrupt()`](../../orchestration/workflows-execution.md#pause-inside-a-tool-step), and the functional API's `interrupt()` pauses mid-function. Breakpoints chosen per call do exist for native workflows, as the run option [`breakpoints`](../../orchestration/workflows-options.md#breakpoints) (`before` and `after` node ids). Through Studio, a LangGraph Python entry that describes its graph takes them on its own nodes for one run ([Static breakpoints](../../deploy/frameworks/langgraph.md#static-breakpoints)); an entry that describes no graph refuses them.
>
>   Split the node in two.
>
>
> - Timeouts: a wait or approval with `expiresAfterMs` takes its `onExpire` answer when `omega workflow expire`, `app.expireDueWorkflowRuns(store)` or a resume runs after its deadline ([details](../../help/known-issues.md#no-process-wakes-an-expired-wait-or-approval-on-its-own)); a running step stops at its `config.timeoutMs` or the run's `signal`.
>

## Checklist

1. Save checkpoints under your thread ids if runs must survive a restart, and test a resume.

## Next steps

<!-- cards -->
- [Migrate from LangGraph](from-langgraph.md): graphs, edges, streaming and supervisors.
- [Save checkpoints to your own store](../../how-to/workflows/save-checkpoints-to-your-own-store.md): a checkpointer in your database.
- [Fork a run from a checkpoint](../../how-to/workflows/fork-a-run-from-a-checkpoint.md): time travel with a run store.
<!-- /cards -->
