# Review research with a society
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.ts applies-to=sdk -->

Have one member of a [society](../../reference/glossary.md#society) gather facts and another check them against their sources before the research reaches you.

## When to use

- **One member researches and another reviews** ([steps](#steps)).
- **Roles should be filled from candidates by what they can do** ([Describe the roles and the candidates](#describe-the-roles-and-the-candidates)).
- **Subtasks depend on each other,** such as review after research ([Fix the plan](#fix-the-plan)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI: `research: ana done (attempts 1)`, `review: cy done (attempts 1)`, `status: completed`, with three sourced facts in the merged artifact. The OpenAI command below has a key-gated live test, `examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts`; it has not been run: no OpenAI key was available.

</details>

## When not to use

- **The steps are fixed and few.** A workflow is simpler ([Plan, solve, verify](plan-solve-verify.md)).
- **Work splits into many identical units** ([Scale workers elastically](scale-workers-elastically.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [The engine](../../orchestration/society.md#the-engine) for how `runSociety` forms a society, plans and runs it.
- The check below needs no API key; running the society on OpenAI needs `OPENAI_API_KEY`.

## Steps

<!-- steps -->
### Describe the roles and the candidates

Every candidate bids for every role, and the best bid fills each role:

<!-- include: examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.ts#L4-L13 -->
```ts
import { createMockDecompositionProvider, createProviderFromModel, runSociety } from "@omega/core";

export const roles = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true }
];
export const candidates = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" }, // (1)
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
];
```

<!-- annotations -->
1. When neither `roleBiddingModel` nor `emergenceProvider` is set, clear capability-word matches decide roles locally. Your `workerProvider` scores all candidates in one call per undecided role; without one, every bid uses the local scorer. Describe candidates in the roles' words.

### Fix the plan

<!-- include: examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.ts#L16-L31 -->
```ts
export const plan = [
  {
    id: "research",
    objective: "Gather three facts about how SQLite handles concurrent writers, each with a source",
    role: "explore", // (1)
    dependsOn: [],
    successCriterion: "three numbered facts, each with a source"
  },
  {
    id: "review",
    objective: "Mark each fact supported or unsupported by the source it cites",
    role: "review",
    dependsOn: ["research"], // (2)
    successCriterion: "every fact marked supported or unsupported"
  }
];
```

<!-- annotations -->
1. A subtask's role is one of `explore`, `implement`, `test`, `fix`, `package` and `review`. It goes to the member whose society role means the same: `researcher` counts as `explore`, `reviewer` as `review`.
2. The review runs after the research, and its member is handed the research under `Prior completed subtask artifacts:`.

### Run the society

<!-- include: examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.ts#L34-L41 -->
```ts
export async function main(goal = "Research how SQLite handles concurrent writers, then review") {
  const result = await runSociety(goal, candidates, { societyId: "sqlite-research" }, {
    roles,
    decompositionProvider: createMockDecompositionProvider(plan), // (1)
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"), // (2)
    maxPeerRounds: 0, askMember: false, // (3)
    termination: { maxWallClockMs: 300_000 } // (4)
  });
```

<!-- annotations -->
1. This provider returns your plan on every call, so planning costs no model call.
2. Each member runs its subtask as a one-agent run on this provider, with no tools.
3. `maxPeerRounds` defaults to 0, so leaving it out also skips peer review. Set it above 0 to review each subtask draft; a completed round with this worker provider adds a peer reply and an owner revision, each through a model call.
4. The whole run's limit. Unless you set it, a run with a worker gets at least 30 minutes, and no less than its plan needs at `perSubtaskMs`.

### Read the result

<!-- include: examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.ts#L44-L50 -->
```ts
  for (const run of result.subtaskExecution ?? []) {
    console.log(`${run.subtaskId}: ${run.assignee} ${run.state} (attempts ${run.attempts})`);
  }
  console.log(`status: ${result.status}`); // (1)
  console.log(result.mergedArtifact);
  return result;
}
```

<!-- annotations -->
1. `completed` requires every subtask to finish without a substituted plan, unresolved file changes, or an integration/completion-check shortfall. An abort or required-memory failure also prevents completion. Other runs report `partial` or `failed`; inspect `status` and `subtaskExecution`.
<!-- /steps -->

<details><summary>Source</summary>

The default bids (`packages/core/src/society-default-bidder.ts:68-81`, `:140-223`). Subtask roles and their aliases (`packages/core/src/tb-task-decomposition.ts:59-91`), matched to the formed roles (`packages/core/src/society-runtime.ts:3526-3575`). `createMockDecompositionProvider` (`packages/core/src/society-runtime.ts:2526-2558`). A member's prompt, its input and the handed artifacts (`packages/core/src/society-runtime.ts:4155-4316`). The peer review round (`packages/core/src/society-runtime.ts:2942-2947`, `packages/core/src/society-runtime.ts:4400-4423`, `packages/core/src/society-runtime.ts:4731-4795`, `packages/core/src/society-peer-review.ts:62-119`) and the termination defaults (`packages/core/src/society-runtime.ts:488-537`). The overall status (`packages/core/src/society-runtime.ts:7131-7145`).

</details>

## Check that it works

Run the society against two recorded OpenAI replies, one per member. The research leaves its third fact without a source:

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/review-research-with-a-society-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/review-research-with-a-society-check.ts -->
```text
research: ana done (attempts 1)
review: cy done (attempts 1)
status: completed
1) SQLite lets one writer at a time change a database file [sqlite.org/lockingv3.html]
2) In WAL mode, readers keep reading while a writer commits [sqlite.org/wal.html]
3) A busy timeout makes a blocked writer wait for the lock instead of failing
---
REVIEW: facts 1 and 2 are supported by their sources; fact 3 cites no source.
```

Ana won the researcher role and Cy the reviewer role, and each ran one subtask in one attempt. The merged artifact joins the finished artifacts with `---`. The test also checks that:

- the review's input held the research, and the research's did not;
- with fewer candidates than roles, one candidate takes several roles (with as many as roles, each role gets its own member, even a reviewer described in other words);
- one peer review round (`maxPeerRounds: 1`; the default is 0) adds two model calls per subtask, the peer's reply and the owner's revision, to six;
- when the research's model call fails, the review is marked failed with 0 attempts and its model is not called.

## Variations

- **Let a model plan.** Pass a model provider as `decompositionProvider`, or leave it out to use `workerProvider`. Without a usable plan, the runtime substitutes fallback subtasks built from the goal and records `decomposition-substituted` in `decompositionDiagnostics`.
- **Let a model bid.** Pass `roleBiddingModel` or `emergenceProvider`; see [SocietyRuntimeOptions](../../orchestration/society-options.md#societyruntimeoptions).
- **Check the criteria.** A `workerCriterionVerifier` checks each artifact against its `successCriterion`; nothing else does.
- **Give members tools.** Pass them in `memberTools`, or run your own tool loop in a `workerExecutor`.
- **Let the lead agent decide.** To have a model choose when to run a society, [let a model delegate](let-a-model-delegate.md).

To run the society on OpenAI, set `OPENAI_API_KEY` and run the example file.

> [!CAUTION]
> This calls the OpenAI API with your key, and OpenAI bills your account: two model calls, one per member.

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
node --import tsx examples/docs/how-to/multi-agent/hma1/review-research-with-a-society.ts
```

<details><summary>Source</summary>

The plan is asked of `decompositionProvider`, else `workerProvider` (`packages/core/src/society-runtime.ts:3046-3050`, `packages/core/src/society-runtime.ts:3265-3293`); without a usable plan, the fallback subtasks and their diagnostic (`packages/core/src/society-runtime.ts:3343-3405`). The bidding options (`packages/core/src/society-runtime.ts:1610-1645`), and `workerExecutor` and `workerCriterionVerifier` (`packages/core/src/society-runtime.ts:1947-1976`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Success criteria are shown to the member. Without a `workerCriterionVerifier`, only a criterion that quotes exact text is checked, against the member's own artifact (`checkQuotedCriteria`); a criterion in plain words is not checked. [Society options](../../orchestration/society-options.md#members-workerprovider-workerexecutor-workercriterionverifier-and-workerexecutorspendledgerid).
> - Members built from a `workerProvider` only write text: the reviewer cannot open a source.

## If something goes wrong

- [Societies and subagents](../../help/troubleshooting/societies-and-subagents.md): a society fails or stops early.
- One candidate runs every subtask: the plan gave every subtask one role, or candidates are fewer than roles. Reword the capabilities to match the roles, and check `subtaskExecution`.

## Related

<!-- cards -->
- [Societies](../../orchestration/society.md): the engine, trees, verified task trees and every option.
- [Cookbook 47](../../../../examples/cookbook/47-research-review-society/README.md): the same society, with the review computed from the research.
- [Let a model delegate](let-a-model-delegate.md): a lead agent that starts a society as a tool.
- [Plan, solve and verify](plan-solve-verify.md): agents in a fixed order, each with its own tools.
<!-- /cards -->
