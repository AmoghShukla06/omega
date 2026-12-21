# Fan out research
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma1/fan-out-research.ts applies-to=sdk -->

Send one question to several researchers at the same time and merge what they find into one brief, when the parts of a task do not depend on each other.

## When to use

- **Two or more views of one question** that do not depend on each other ([steps](#steps)).
- **Independent lookups that should run at once,** then one step that joins them ([Check that it works](#check-that-it-works)).
- **A failed researcher should be retried alone,** not the whole run ([Variations](#variations)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/multi-agent/hma1/fan-out-research.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the run took four supersteps, with `advocate, skeptic, facts` in one, and ended `succeeded` with a For and an Against brief. The workflow's agents name `openai:gpt-4o-mini`, so the test registers the real model under that id and runs the page's definitions unchanged. The OpenAI command below has a key-gated live test, `examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts`; it has not been run: no OpenAI key was available.

</details>

## When not to use

- **How many parts there are is known only at run time** ([Scale workers elastically](scale-workers-elastically.md)).
- **One model should decide whom to ask** ([Let a model delegate](let-a-model-delegate.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Supersteps, fan-out and joins](../../orchestration/workflows-execution.md#supersteps-fan-out-and-joins) for when a workflow step runs.
- The check below needs no API key. To run the research on OpenAI, you need `OPENAI_API_KEY`.

## Steps

<!-- steps -->
### Define the researchers

Two agents with opposite briefs read the same question:

<!-- include: examples/docs/how-to/multi-agent/hma1/fan-out-research.ts#L4-L30 -->
```ts
import {
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

export const advocate = agent({
  id: "advocate",
  name: "Advocate",
  instructions: "Argue for the proposal in the question, in at most two sentences.",
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});
export const skeptic = agent({
  id: "skeptic",
  name: "Skeptic",
  instructions: "Argue against the proposal in the question, in at most two sentences.",
  model: "openai:gpt-4o-mini",
  tools: []
});
```

<!-- annotations -->
1. `tools: []` offers none. In a workflow run with more than one agent, as here, an agent step with no `tools` key is offered none too; `tools: "all"` offers every tool the workflow registers, here the lookup and the join.

### Add the lookup and the join

A tool step calls its tool directly, with no model in between. The lookup reads a local fact sheet; the join formats the brief:

<!-- include: examples/docs/how-to/multi-agent/hma1/fan-out-research.ts#L33-L54 -->
```ts
const FACT_SHEET: Record<string, string[]> = {
  sqlite: ["SQLite allows one writer at a time per database file."],
  redis: ["Redis keeps its data in memory and persists it with snapshots."]
};
export const lookupFacts = tool({
  name: "lookup_facts",
  description: "Facts from the team's fact sheet about the technologies a question names.",
  inputSchema: { question: "string" },
  execute: ({ question }: { question: string }) => ({
    facts: Object.keys(FACT_SHEET)
      .filter((topic) => question.toLowerCase().includes(topic))
      .flatMap((topic) => FACT_SHEET[topic]!)
  })
});
export const compileBrief = tool({
  name: "compile_brief",
  description: "Merge the two positions and the facts into one brief.",
  inputSchema: { pro: "string", con: "string", facts: "array" },
  execute: ({ pro, con, facts }: { pro: string; con: string; facts: string[] }) => ({
    brief: [`For: ${pro}`, `Against: ${con}`, ...facts.map((fact) => `Fact: ${fact}`)].join("\n")
  })
});
```

### Wire the graph

Edges out of one step fan out, and edges into one step join:

<!-- include: examples/docs/how-to/multi-agent/hma1/fan-out-research.ts#L57-L83 -->
```ts
export const research = defineWorkflow({
  name: "Research brief",
  outputNodeId: "final",
  steps: [
    inputStep(),
    agentStep("advocate", advocate),
    agentStep("skeptic", skeptic),
    toolStep("facts", lookupFacts, { arguments: { question: "{{input}}" } }), // (1)
    toolStep("brief", compileBrief, {
      arguments: {
        pro: "{{nodes.advocate.content}}", // (2)
        con: "{{nodes.skeptic.content}}",
        facts: "{{nodes.facts.content.facts}}"
      }
    }),
    outputStep("final", { inputFrom: "nodes.brief.content.brief" })
  ],
  edges: [
    workflowEdge("input", "advocate"),
    workflowEdge("input", "skeptic"),
    workflowEdge("input", "facts"),
    workflowEdge("advocate", "brief"), // (3)
    workflowEdge("skeptic", "brief"),
    workflowEdge("facts", "brief"),
    workflowEdge("brief", "final")
  ]
});
```

<!-- annotations -->
1. `{{input}}` is the workflow's input, the question.
2. A template that is a whole string is replaced by the value it names, so the join gets each researcher's answer and the facts array by name.
3. `brief` has three incoming edges, so it runs only after all three branches have finished.

### Run it

<!-- include: examples/docs/how-to/multi-agent/hma1/fan-out-research.ts#L86-L95 -->
```ts
export async function main(question = "Should our job queue move from Redis to SQLite?") {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(research, question); // (1)
  const rounds: string[][] = [];
  for (const step of run.steps) (rounds[step.superstep] ??= []).push(step.nodeId);
  rounds.forEach((nodes, index) => console.log(`superstep ${index}: ${nodes.join(", ")}`));
  console.log(`status: ${run.status}`);
  console.log(typeof run.output === "string" ? run.output : JSON.stringify(run.output)); // (2)
  return run;
}
```

<!-- annotations -->
1. `app.runWorkflow` registers the workflow's tools on the app, runs the graph with its agents, and returns every step with its superstep.
2. `run.output` is the output step's value: the brief, or `{ error }` when the run failed.
<!-- /steps -->

Every step that is ready starts in the same [superstep](../../reference/glossary.md#superstep), and they run concurrently. A step is ready when an edge into it matched and every step that could still reach it has finished.

<details><summary>Source</summary>

The concurrent superstep (`packages/core/src/workflow.ts:1527-1530`) and readiness (`packages/core/src/workflow-scheduling.ts:64-88`). Tool steps call the tool with the rendered `arguments` (`packages/core/src/workflow.ts:2749-2753`), and a whole-string template keeps the value's type (`packages/core/src/workflow.ts:4914-4922`). `tools: []` on an agent step (`packages/core/src/workflow.ts:2650-2658`). `app.runWorkflow` registers the workflow's tools first (`packages/core/src/framework.ts:2350-2359`, `packages/core/src/framework.ts:2412-2438`).

</details>

## Check that it works

Run the workflow against recorded OpenAI replies:

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/fan-out-research.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/fan-out-research-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/fan-out-research-check.ts -->
```text
superstep 0: input
superstep 1: advocate, skeptic, facts
superstep 2: brief
superstep 3: final
status: succeeded
For: SQLite removes a server to run, and queued jobs survive restarts on local disk.
Against: Many workers claiming jobs will queue on SQLite's single write lock.
Fact: SQLite allows one writer at a time per database file.
Fact: Redis keeps its data in memory and persists it with snapshots.
```

Superstep 1 held all three branches, and `brief` ran in the next one. The run made two model calls, one per researcher: the lookup and the join call no model. The test also checks that each researcher was offered no tools and saw only the question, and that the join received exactly the three results.

When one branch fails, the other branches of its superstep still finish, the run ends `failed` with a checkpoint, and `brief` does not run. The test pins that too.

<details><summary>Source</summary>

A failed step fails the run after its superstep settles (`packages/core/src/workflow.ts:1720-1740`).

</details>

## Variations

- **More branches.** Add an agent step and its two edges. Every ready step starts at once, unless `app.runWorkflow` gets `maxConcurrency`.
- **A flaky branch.** Give its step `retry: { maxAttempts: 2, backoffMs: 50 }`; see [step options](../../orchestration/workflows-options.md#omegaworkflowstepoptions).
- **Finish a failed run.** Resume from its `failed` checkpoint, which re-runs only the steps that did not finish; see [Checkpoints, retry and resume](../../orchestration/workflows-execution.md#checkpoints-retry-and-resume).
- **Watch progress.** Pass `onEvent` to `app.runWorkflow`; see [Streaming a workflow](../../orchestration/workflows-execution.md#streaming-a-workflow).
- **Workers chosen at run time.** A graph fixes its branches when you write it, and a [map step](../../orchestration/workflows-options.md#fan-out-over-a-list) runs one workflow per item of a list in the state. To let a model decide how many parts to run, [let a model delegate](let-a-model-delegate.md).

To run the research on OpenAI, set `OPENAI_API_KEY` and run the example file.

> [!CAUTION]
> This calls the OpenAI API with your key, and OpenAI bills your account: two model calls, one per researcher.

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
node --import tsx examples/docs/how-to/multi-agent/hma1/fan-out-research.ts "Should our job queue move from Redis to SQLite?"
```

<details><summary>Source</summary>

A resume from a `failed` checkpoint starts with the steps that were scheduled but did not finish (`packages/core/src/workflow.ts:4517-4523`); on resume, a failed step reuses its recorded input, except that a recorded `null` input and inputs built from `config.input`, `config.inputFrom` or tool arguments are rendered again from the resumed state.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The fan-out is fixed in the graph, and every branch runs in one process.
> - A slow branch runs to completion unless its step sets `config.timeoutMs`; the step then fails, and a tool that ignores the abort signal keeps running in the background.
> - One failed branch fails the whole run.

## If something goes wrong

- [Workflows and durable runs](../../help/troubleshooting/workflows-and-durable-runs.md): a step fails or a run stops.
- [A join's input shape depends on how many edges matched](../../help/known-issues.md#a-joins-input-shape-depends-on-how-many-edges-matched): a join without `arguments` gets `{ inputs: [...] }` from two or more branches, and the bare output from one.

## Related

<!-- cards -->
- [Workflows](../../orchestration/workflows.md): steps, edges, supersteps, checkpoints and every option.
- [Cookbook 37](../../../../examples/cookbook/37-parallel-research-fanout/README.md): the same fan-out, with a retry and a resume after a failed branch.
- [Let a model delegate](let-a-model-delegate.md): a society whose lanes a model decides at run time.
- [Answer a hard question with a heavy swarm](run-a-heavy-swarm.md): a planner, specialist roles and a reviewed synthesis, generated for one question.
- [Multi-agent patterns](../../concepts/multi-agent-patterns.md): when to fan out, hand off or delegate.
<!-- /cards -->
