# Let a model delegate
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.ts applies-to=sdk -->

Give an agent a `delegate_to_society` tool, when its model should decide during a run whether a task is worth splitting across several specialists.

## When to use

- **The model should decide** whether a question needs several workers ([steps](#steps)).
- **A question splits into independent parts,** such as prices and limits per tier ([Fix the lanes](#fix-the-lanes)).
- **You must check that delegated work finished,** not only that the tool returned ([Check that it works](#check-that-it-works)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the lead called the tool: `delegated: true`, `executionSucceeded: true`, `lanes finished: 2`, then answered with a table of tiers. The OpenAI command below has a key-gated live test, `examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts`; it has not been run: no OpenAI key was available.

</details>

## When not to use

- **The split is fixed.** Fan out in a workflow ([Fan out research](fan-out-research.md)).
- **One specialist should take over** ([Hand off between agents](hand-off-between-agents.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [A society as a tool](../../orchestration/society.md#a-society-as-a-tool) for what the tool runs.
- The check below needs no API key. To run the lead on OpenAI, you need `OPENAI_API_KEY`.

## Steps

<!-- steps -->
### Fix the lanes

A lane is one subtask that one member runs. Here the plan is fixed, so the example is predictable:

<!-- include: examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.ts#L5-L28 -->
```ts
import {
  agent,
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  createOmega,
  createProviderFromModel
} from "@omega/core";

export const lanes = [
  {
    id: "prices",
    objective: "List the monthly price of each plan tier",
    role: "explore",
    dependsOn: [],
    successCriterion: "every tier has a price"
  },
  {
    id: "limits",
    objective: "List the seat limit of each plan tier",
    role: "explore",
    dependsOn: [],
    successCriterion: "every tier has a seat limit"
  }
];
```

### Build the tool

`createDelegateSocietyTool` returns an ordinary tool named `delegate_to_society`. Its options are yours; the model only sends the `task`:

<!-- include: examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.ts#L40-L46 -->
```ts
  const delegate = createDelegateSocietyTool({
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"), // (1)
    decompositionProvider: createMockDecompositionProvider(lanes), // (2)
    defaultDepth: 0, // (3)
    maxPeerRounds: 0, askMember: false,
    termination: { maxWallClockMs: 300_000 }
  });
```

<!-- annotations -->
1. Every member runs its lane as a one-agent run on this provider, with no tools.
2. Leave it out, and the worker model plans, one more call per society; without a usable plan, fallback lanes run and the answer carries `planSubstituted: true`.
3. No helper sub-societies (default 2). `maxPeerRounds: 0` skips each lane's default peer review: the peer's reply and the revision, two model calls.

### Give it to a lead

The lead is an ordinary agent on a `createOmega` app. Whether it delegates is its model's decision:

<!-- include: examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.ts#L49-L60 -->
```ts
  const lead = agent({
    id: "lead",
    name: "Plans lead",
    instructions: "Answer plan questions. Delegate work with independent parts to the society.",
    model: "openai:gpt-4o-mini",
    tools: [delegate] // (1)
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [lead], approveTool: async (request) => ({ approved: request.toolName === "delegate_to_society" }) // (2)
  });
  const result = await app.run("lead", question);
```

<!-- annotations -->
1. The tool's description tells the model to delegate work with two or more independent parts and keep small or sequential work.
2. The tool has `risk: "high"`, so each delegation asks `approveTool` first. This handler approves only `delegate_to_society`. To delegate unattended, build the tool with `approval: { mode: "never" }`.

### Read what the delegation did

<!-- include: examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.ts#L63-L69 -->
```ts
  const call = result.toolResults.find((toolResult) => toolResult.name === delegate.name);
  const delegation = call?.content as Delegation | undefined;
  console.log(`delegated: ${call !== undefined}`);
  console.log(`executionSucceeded: ${delegation?.executionSucceeded}`); // (1)
  console.log(`lanes finished: ${delegation?.completedMemberCount}`);
  console.log(`answer: ${String(result.content)}`);
  return { result, delegation };
```

<!-- annotations -->
1. The tool call counts as `ok` whenever the tool returns. `executionSucceeded` is `true` only when the society succeeded and merged a non-empty result.
<!-- /steps -->

<details><summary>Source</summary>

The tool, its defaults and its bounds (`packages/core/src/delegate-society-tool.ts:483-559`): the default depth of 2 (`packages/core/src/delegate-society-tool.ts:189`), the depth bound of 3 (`packages/core/src/delegate-society-tool.ts:123`) and the concurrency bound of 32 (`packages/core/src/fan-out-limits.ts:48`). Its description (`packages/core/src/delegate-society-tool.ts:584-587`), and the society it builds from the options (`packages/core/src/delegate-society-tool.ts:784-842`). Without a `decompositionProvider` the worker model plans (`packages/core/src/society-runtime.ts:3046-3050`); without a usable plan, the fallback lanes (`packages/core/src/society-runtime.ts:3343-3396`). `executionSucceeded` (`packages/core/src/delegate-society-tool.ts:978-985`).

</details>

## Check that it works

Run the lead against recorded OpenAI replies. Its model delegates on the first turn and answers from the tool result on the second:

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/let-a-model-delegate-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/let-a-model-delegate-check.ts -->
```text
delegated: true
executionSucceeded: true
lanes finished: 2
answer: From 2 specialists:
PRICES: Starter $10/month, Team $25/month, Business $60/month.
---
LIMITS: Starter 3 seats, Team 20 seats, Business unlimited seats.
```

The run made four model calls: the lead's two and one per lane. The test also checks that the lead was offered only `delegate_to_society`, with `task` required, and that each member was offered no tools.

When a lane's model call fails, the tool still returns: `executionSucceeded` is `false`, and an `answerConstraint` names the failed lane and tells the model not to claim success. The runtime does not rely on the model: it starts the lead's answer with a verification notice. The test pins both.

<details><summary>Source</summary>

The `answerConstraint` (`packages/core/src/delegate-society-tool.ts:1000-1041`). The notice (`packages/core/src/society-answer-qualification.ts:389-391`), prepended to the final answer (`packages/core/src/runtime.ts:9741-9743`).

</details>

## Variations

### Let the model name the lanes

Admission is on by default: lanes a call lists in `children` are admitted or refused before any member runs. Here `fanOutAdmission: true` requires them:

<!-- include: examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.ts#L73-L80 -->
```ts
export function admittedTool() {
  return createDelegateSocietyTool({
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"),
    fanOutAdmission: true, // (1)
    memberWorkspaceIsolation: "read-only-lanes", // (2)
    termination: { maxWallClockMs: 300_000 }
  });
}
```

<!-- annotations -->
1. The call takes `task` and 2 to 8 `children`. Each child has an `id`, a `goal`, a role such as `explore` or `review`, `independent`, a `scope`, and a `successCriterion` with the word `exactly` and the quoted text its output must contain.
2. Your promise that no member can write to the shared workspace, which keeps admitted lanes parallel. The default, `"shared-workspace"`, runs them one at a time when a lane may change files.

The test sends four proposals through a lead: a `single` lane and an uncheckable criterion hand control back with nothing run, two valid lanes run, and a second delegation is refused (`delegation-limit`).

<details><summary>Source</summary>

The fan-out input (`packages/core/src/delegate-society-tool.ts:1186-1257`). Admission: a single lane (`packages/core/src/delegate-society-tool.ts:1385-1395`), an uncheckable criterion (`packages/core/src/delegate-society-tool.ts:1420-1427`), and the one-delegation limit (`packages/core/src/delegate-society-tool.ts:658-665`). `memberWorkspaceIsolation` (`packages/core/src/delegate-society-tool.ts:297-310`).

</details>

### Run it on a real model

To run the lead on OpenAI, set `OPENAI_API_KEY` and run the example file.

> [!CAUTION]
> This calls the OpenAI API with your key, and OpenAI bills your account: usually four model calls, two for the lead and one per lane.

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
node --import tsx examples/docs/how-to/multi-agent/hma1/let-a-model-delegate.ts
```

## Limits

> [!WARNING]
> **Limits.**
> - Without a `workerCriterionVerifier`, only quoted exact criteria are checked, and only in the member's text. [Society options](../../orchestration/society-options.md#members-workerprovider-workerexecutor-workercriterionverifier-and-workerexecutorspendledgerid).
> - Provider-backed members default to no tools; `askMember` enables supported question tools, and `workerExecutor` supplies custom tools.
> - Each lane costs at least one model call, and the defaults add a check-in per lane (stopped if the society answers first) and up to two levels of helper sub-societies.
> - A live model can skip the tool and answer alone.

## If something goes wrong

- [Societies and subagents](../../help/troubleshooting/societies-and-subagents.md): a delegation fails or does not start.
- [DelegateSocietyOptions](../../orchestration/society-options.md#delegatesocietyoptions): the tool throws a `TypeError` when it is built with a `defaultDepth` outside 0 to 3 or a `maxConcurrentSubtasks` that is not a whole number of at least 1.

## Related

<!-- cards -->
- [Societies](../../orchestration/society.md): the engine, trees and verified task trees.
- [DelegateSocietyOptions](../../orchestration/society-options.md#delegatesocietyoptions): every option of the tool, with an example of each.
- [Cookbook 48](../../../../examples/cookbook/48-delegate-to-society-tool/README.md): the same lead, and five admission proposals.
- [Review research with a society](review-research-with-a-society.md): run the society engine directly, with a dependency between lanes.
<!-- /cards -->
