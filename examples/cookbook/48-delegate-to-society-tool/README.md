# 48 · Delegate to a society from an agent
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/48-delegate-to-society-tool/index.test.mjs applies-to=sdk -->

Demonstrates: [A society as a tool](../../../docs/public-docs/orchestration/society.md#a-society-as-a-tool) · [Let a model delegate](../../../docs/public-docs/how-to/multi-agent/let-a-model-delegate.md) · [`DelegateSocietyOptions`](../../../docs/public-docs/orchestration/society-options.md#delegatesocietyoptions) · [Tools](../../../docs/public-docs/components/tools.md)

You give a lead agent one extra tool, `delegate_to_society`, built with `createDelegateSocietyTool`: when the lead's model calls it, the tool runs a whole society and returns the merged work with the counts the lead should check. Then you build the stricter form, `fanOutAdmission: true`, where the model must name the lanes itself, and send it five proposals to see which ones run.

## When to use

- **A lead agent decides when a task is big enough for a team.** See [2. The tool, with a fixed plan](#2-the-tool-with-a-fixed-plan).
- **The lead must check the counts the team returns.** See [3. The lead, and what it checks](#3-the-lead-and-what-it-checks).
- **The model names the lanes, and only admitted lanes run.** See [4. Fan-out admission: the model names the lanes](#4-fan-out-admission-the-model-names-the-lanes).

## When not to use

- **Your code, not a model, decides to run the team.** Run the society directly: [47 · Research and review society](../47-research-review-society/README.md).
- **One specialist answers a question.** Use a handoff: [45 · Triage desk with handoffs](../45-triage-handoff-desk/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root. Scripted models play the lead and the members.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/48-delegate-to-society-tool/index.test.mjs -->
```bash
node examples/cookbook/48-delegate-to-society-tool/index.mjs
```

<!-- output-of: node examples/cookbook/48-delegate-to-society-tool/index.mjs -->
```text
delegate_to_society: executionSucceeded=true members=2 nodes=1
answer: From 2 specialists:
PRICES: Starter $10/month, Team $25/month, Business $60/month.
---
LIMITS: Starter 3 seats, Team 20 seats, Business unlimited seats.
fan-out admission:
  one lane: single (insufficient-children); control returns to the lead; nothing ran
  a role outside the specialist set: refused by the input schema: Invalid input for delegate_to_society: input.children.0.role must be one of "explore", "implement", "test", "fix", "package", "review". Fix the arguments and call the tool again.
  a criterion with no quoted text: rejected (uncheckable-criterion); control returns to the lead; nothing ran
  two valid lanes: admitted (accepted); ran pricing, limits; executionSucceeded=true
  a second delegation: rejected (delegation-limit); control returns to the lead; nothing ran
```
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account. The live run makes two model calls, one per lane of the first delegation, and the recipe refuses a third.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/48-delegate-to-society-tool/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/48-delegate-to-society-tool/index.mjs
```

The `PRICES:` and `LIMITS:` lines are then the live model's. Members have no tools and no product data of their own, so each lane's objective carries the plan catalog (`CATALOG` in step 2), and you can check the live answer against it. The lead stays scripted, because a live lead needs two more calls, and so does the admission drill, which is about which proposals run rather than what members write. If the delegation does not succeed, the recipe prints why on stderr and exits 1.
<!-- /tabs -->

## How it works

### 1. The members' model

<details><summary>Imports</summary>

<!-- include: examples/cookbook/48-delegate-to-society-tool/index.mjs#L16-L18 -->
```js
import { createDelegateSocietyTool, createMockDecompositionProvider, runAgent } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted, scriptedModel } from "@omega/core/testing";
```

</details>

<!-- include: examples/cookbook/48-delegate-to-society-tool/index.mjs#L20-L36 -->
```js
// 1. The members' model. Each member runs one lane; its system prompt names the lane
//    ("Complete subtask <id>: ..."), and the scripted member answers for that lane.
export const LANE_ANSWERS = {
  prices: "PRICES: Starter $10/month, Team $25/month, Business $60/month.",
  limits: "LIMITS: Starter 3 seats, Team 20 seats, Business unlimited seats."
};

export function laneTurn(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const lane = /Complete subtask (\S+):/.exec(system)?.[1];
  if (!(lane in LANE_ANSWERS)) throw new Error(`No scripted answer for: ${system.slice(0, 80)}`);
  return { content: LANE_ANSWERS[lane] };
}

export function createWorker() {
  return liveOrScripted({ scripted: { id: "scripted-members", turns: [laneTurn, laneTurn] }, maxCalls: 2 });
}
```

The tool runs each member as a one-agent run on `workerProvider`, with no tools, so a member can only write text. The lane's id and objective arrive in the member's system prompt, and the scripted member answers from that, so each answer lands in the lane that asked for it.

<details><summary>Source</summary>

The member's agent and its system prompt: `packages/core/src/society-runtime.ts:4266-4284`.

</details>

### 2. The tool, with a fixed plan

<!-- include: examples/cookbook/48-delegate-to-society-tool/index.mjs#L38-L55 -->
```js
// 2. The tool. The plan is fixed here (two independent lanes); leave decompositionProvider out and
//    the tool plans the task itself. defaultDepth 0 and maxPeerRounds 0 keep it to one call per lane.
//    Members have no tools, so each objective carries the catalog the member answers from.
export const CATALOG = "Starter $10/month, 3 seats; Team $25/month, 20 seats; Business $60/month, unlimited seats";
export const LANES = [
  { id: "prices", objective: `List the monthly price of each plan tier, using only this catalog: ${CATALOG}`, role: "explore", dependsOn: [], successCriterion: "every tier has a price" },
  { id: "limits", objective: `List the seat limit of each plan tier, using only this catalog: ${CATALOG}`, role: "explore", dependsOn: [], successCriterion: "every tier has a seat limit" }
];

export function createSocietyTool({ worker = createWorker() } = {}) {
  return createDelegateSocietyTool({
    workerProvider: worker,
    decompositionProvider: createMockDecompositionProvider(LANES),
    defaultDepth: 0,
    maxPeerRounds: 0, askMember: false,
    termination: { maxWallClockMs: isLive() ? 300_000 : 20_000 }
  });
}
```

`createDelegateSocietyTool` returns an ordinary tool definition named `delegate_to_society`. Its input is `{ task, depth?, roles?, maxAgents?, children? }`, and only `task` is required. When it runs, it forms a society from the roles the model names. Without them, one call on `workerProvider` proposes roles from the task. Only when that call fails, or with a scripted plan like this one, are the four default roles (manager, researcher, implementer and critic) used; the answer's `roleFormation` says which. It then drives `runSocietyTree` on the task.

The options set here keep the run small and predictable:

- **`decompositionProvider`** fixes the plan to two independent lanes. Leave it out and the society plans the task itself.
- **The lane objectives** carry the plan catalog. A member runs with no tools, so its objective is all it knows about the product; without the catalog a live model invents prices. A member sees the first 200 characters of its objective, so keep the data short.
- **`defaultDepth: 0`** stops the society from growing helper sub-societies. The default is 2. A model may ask for up to 3 with `depth`; the input schema refuses a larger number before the tool runs.
- **`maxPeerRounds: 0`** turns off the peer review inside each lane, which costs two more member calls per lane at the tool's default of 1: the peer's reply and the member's revision.
- **`termination`** bounds the whole run, as in `runSociety`.

The factory checks its own options: a `defaultDepth` outside 0 to 3, `defaultRoles` that is empty or longer than `maxRoles` (8 unless set), or a `maxConcurrentSubtasks` that is not a whole number of at least 1 throws a `TypeError` when you build the tool.

<details><summary>Source</summary>

The factory, its defaults and its checks: `packages/core/src/delegate-society-tool.ts:483-541`. The default roles and depth: `packages/core/src/delegate-society-tool.ts:181-189`. The input schema: `packages/core/src/delegate-society-tool.ts:1211-1256`. The tree run: `packages/core/src/delegate-society-tool.ts:869-882`.

</details>

### 3. The lead, and what it checks

<!-- include: examples/cookbook/48-delegate-to-society-tool/index.mjs#L57-L83 -->
```js
// 3. The lead. Its model (always scripted here) delegates on the first turn and answers from the
//    tool result on the second. It checks executionSucceeded, not just that the tool returned.
export const QUESTION = "Compare our plan tiers: price and seat limit for each.";

export function leadTurns() {
  return [
    { content: "", toolCalls: [{ id: "delegate_1", name: "delegate_to_society", arguments: { task: QUESTION } }] },
    (request) => {
      const [{ output }] = lastToolOutputs(request);
      if (output.executionSucceeded !== true) return { content: `The research did not finish (${output.message ?? output.terminationReason}).` };
      return { content: `From ${output.completedMemberCount} specialists:\n${output.mergedArtifact}` };
    }
  ];
}

export async function runLead({ tool = createSocietyTool(), lead = scriptedModel({ id: "scripted-lead", turns: leadTurns() }) } = {}) {
  return runAgent(
    {
      name: "Plans lead",
      instructions: "Answer plan questions. Delegate research with several independent parts to delegate_to_society.",
      model: lead.id,
      tools: [tool]
    },
    QUESTION,
    { providers: [lead], approveTool: async (request) => ({ approved: request.toolName === "delegate_to_society", reason: "delegations approved" }) }
  );
}
```

The lead is a normal agent with the tool in its `tools`, and whether it delegates is its model's decision. The tool has `risk: "high"`, so the lead run asks its `approveTool` before each delegation; without a handler the call is refused. Build the tool with `approval: { mode: "never" }` to delegate unattended. The tool result it reads back has these fields:

- **`ok` and `executionSucceeded`**: true only when the society succeeded with a non-empty merged artifact, every installed criterion check verified, and shared memory did not degrade.
- **`mergedArtifact`**: the lanes' artifacts joined with `\n---\n`.
- **`completedMemberCount` and `completedMemberResults`**: the count covers lanes that succeeded. The list has one entry per lane, `succeeded`, or `failed` with its `error` when the member's model call or executor threw.
- **`totalNodes`, `maxDepthReached` and `subSocietyCount`**: the shape of the tree, here one node at depth 0.
- **`terminationReason`, `summary`, `runId` and `resultMeta`**: how the run ended and what it was.

The event stream is left out unless you build the tool with `includeReplayEvents: true`. For live progress, pass `onSocietyEvent`.

When a lane fails, the result says `ok: false` and carries an `answerConstraint` that names the lane and its error, such as `1 member lane failed: limits (429 rate limited)`, and tells the model not to claim success. The runtime does not rely on the model to obey: it prefixes the lead's final answer with `_Verification notice — derived by the Omega runtime from this run's own receipts …`.

<details><summary>Source</summary>

The result and `executionSucceeded`: `packages/core/src/delegate-society-tool.ts:978-1125`. The `answerConstraint` for a failed lane: `packages/core/src/delegate-society-tool.ts:1000-1066`. Failed lanes are the members whose work threw: `packages/core/src/delegate-society-derive.ts:98-141`. The notice and where the runtime applies it: `packages/core/src/society-answer-qualification.ts:389-391`, `packages/core/src/runtime.ts:9744-9747`.

</details>

### 4. Fan-out admission: the model names the lanes

<!-- include: examples/cookbook/48-delegate-to-society-tool/index.mjs#L85-L118 -->
```js
// 4. Fan-out admission. The model must name 2-8 lanes, each with a specialist role, a scope and a
//    success criterion that quotes the exact text a member's tools should return. One tool instance
//    admits one delegation. The scripted lead sends five proposals, one per turn.
export const lane = (id, goal, extra = {}) => ({
  id,
  goal,
  role: "explore",
  independent: true,
  scope: [`docs/${id}.md`],
  successCriterion: `exactly "${id}.md" appears in the output`,
  ...extra
});

const TASK = "Summarise plan pricing and seat limits from the docs";
export const PROPOSALS = [
  ["one lane", { task: TASK, children: [lane("pricing", "Read the pricing page")] }],
  ["a role outside the specialist set", { task: TASK, children: [lane("pricing", "Read the pricing page", { role: "researcher" }), lane("limits", "Read the limits page")] }],
  ["a criterion with no quoted text", { task: TASK, children: [lane("pricing", "Read the pricing page", { successCriterion: "a thorough summary" }), lane("limits", "Read the limits page")] }],
  ["two valid lanes", { task: TASK, children: [lane("pricing", "Read the pricing page"), lane("limits", "Read the limits page")] }],
  ["a second delegation", { task: TASK, children: [lane("pricing", "Read the pricing page"), lane("limits", "Read the limits page")] }]
];

export async function runAdmissionDrill({ worker = scriptedModel({ id: "scripted-members", turns: [() => "pricing.md: Starter $10/month", () => "limits.md: Starter 3 seats"] }) } = {}) {
  const tool = createDelegateSocietyTool({
    workerProvider: worker,
    fanOutAdmission: true,
    memberWorkspaceIsolation: "read-only-lanes",
    termination: { maxWallClockMs: 20_000 }
  });
  const turns = PROPOSALS.map(([, args], index) => ({ content: "", toolCalls: [{ id: `proposal_${index + 1}`, name: tool.name, arguments: args }] }));
  const lead = scriptedModel({ id: "scripted-lead", turns: [...turns, "I will research the rest myself."] });
  const result = await runAgent({ name: "Plans lead", instructions: "Delegate only well-formed lanes.", model: lead.id, tools: [tool] }, TASK, { providers: [lead], approveTool: async () => ({ approved: true }) });
  return { result, worker, lead };
}
```

The default tool, with no `fanOutAdmission` set, also takes `children` next to `depth`, `roles` and `maxAgents`, and admits or refuses them the same way; a call with only `task` runs the society. With `fanOutAdmission: true`, the tool's input becomes `{ task, children }`. Each child needs an `id`, a `goal`, a `role` (`explore`, `implement`, `test`, `fix`, `package` or `review`), `independent`, a `scope` and a `successCriterion`. Each proposal passes the input schema first, then admission:

1. **One lane.** Admission answers `single` and hands control back to the lead. This is not an error: the result has `ok: true` and `executionSucceeded: false`.
2. **A role outside the specialist set.** The input schema refuses `researcher` before the tool runs, so the lead sees `Invalid input for delegate_to_society: …`.
3. **A criterion with no quoted text.** Admission refuses `a thorough summary` with `uncheckable-criterion`. A criterion must say `exactly` and quote the text the member's tools should return.
4. **Two valid lanes.** Admitted as `fan_out`. The lanes run in parallel, one member call each, and the `admission` receipt lists `admittedChildIds` and `executedChildIds`.
5. **A second delegation.** Refused with `delegation-limit`: one tool object admits one delegation. Refusals 1 and 3 did not use it up, which is why proposal 4 was admitted.

A refused proposal costs no member call, so the drill makes two member calls in all.

`memberWorkspaceIsolation: "read-only-lanes"` is your promise, as the host, that no member can write to the shared workspace. With it, the admitted plan keeps its parallel width, and each member is told `Read-only lane: this member holds no mutating tool`. With the default, `"shared-workspace"`, overlapping scopes or a lane that may change files (`implement`, `fix`, `package`, or a goal such as "write" or "update") make the plan run one lane at a time.

<details><summary>Source</summary>

The fan-out input schema and the roles: `packages/core/src/delegate-society-tool.ts:160-169`, `packages/core/src/delegate-society-tool.ts:1259-1340`. The one-delegation check: `packages/core/src/delegate-society-tool.ts:658-665`. Single and refused proposals: `packages/core/src/delegate-society-tool.ts:1382-1393`, `packages/core/src/delegate-society-tool.ts:1416-1436`, `packages/core/src/delegate-society-tool.ts:1881-1903`. Workspace isolation: `packages/core/src/delegate-society-tool.ts:1499-1510`, `packages/core/src/delegate-society-tool.ts:1707-1722`.

</details>

## What the test proves

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- the lead is offered `delegate_to_society` with only `task` required, calls it once, and gets `executionSucceeded: true` with both lanes' artifacts merged;
- there are two member calls, one per lane, each offered no tools, and the lead's answer is built from the tool result it was shown;
- when one lane's model call fails with `429 rate limited`, the result says `ok: false`, lists that lane as `failed` with its error, and the lead's answer starts with the runtime's verification notice;
- a model that asks for `depth: 5` gets the schema refusal `input.depth must be <= 3`, and no member runs;
- `defaultDepth: 4` and `maxConcurrentSubtasks: 0` throw when the tool is built, and `maxConcurrentSubtasks: 33` builds it;
- the five proposals give `single`, a schema refusal, `uncheckable-criterion`, `fan_out` with both lanes run in parallel, and `delegation-limit`, and each admitted member is told its scope and that its lane is read-only.

## Limits

> [!WARNING]
> **Limits.**
>
> - The tool call's own `ok` is `true` whenever the tool returns, including when the delegation failed or admission refused it.
>
>   Read `executionSucceeded` in the content.
>
> - Only a member whose model call or executor threw counts as a failed lane.
>
>   A member that answered with useless text is `succeeded` unless a criterion verifier rejects it or, without one, its output lacks a quoted string its criterion requires (`criterion_unmet`).
>
> - Admission insists on a quoted `successCriterion`.
>
>   Without a `workerCriterionVerifier`, a member's output is checked against it only literally: it must contain each quoted string.
>
>   Nothing checks it against tool evidence.
>
> - With `workerProvider`, members hold no tools, so a lane cannot read `docs/pricing.md`.
>
>   Pass a `workerExecutor` to give members tools.
>
> - The one-delegation limit belongs to the tool object, not to a run.
>
>   Build a new fan-out tool for each root task, and pass `fanOutAdmissionGate` to check admission against records managed by the host.
>
> - Only a call through an agent's tool registry is checked against the input schema.
>
>   Your own code calling `tool.execute()` with `depth` above 3 is clamped to 3 rather than refused.
>
> - Delegation multiplies model calls: at least one per lane, two more per lane for the peer review unless you turn it off, and more for each helper society a depth above 0 allows.
>
>   Bound the run with `termination`.
>
<details><summary>Source</summary>

The depth clamp in `execute`: `packages/core/src/delegate-society-tool.ts:722-726`. Criterion receipts are read only when a verifier produced them, and otherwise the quoted-text checks, which mark a lane `criterion_unmet`: `packages/core/src/delegate-society-tool.ts:889-904`; the quoted-text check: `packages/core/src/society-runtime.ts:4587-4613`. `workerExecutor` and `workerCriterionVerifier` are passed to the society: `packages/core/src/delegate-society-tool.ts:826-828`. The one-delegation gate and `fanOutAdmissionGate`: `packages/core/src/delegate-society-tool.ts:655-716`. The peer-check default: `packages/core/src/delegate-society-tool.ts:493`, `packages/core/src/delegate-society-tool.ts:788`.

</details>

## Try this

- In `runAdmissionDrill`, move the "two valid lanes" proposal to the top of `PROPOSALS`. It is admitted, and every later proposal that reaches the tool is refused with `delegation-limit`, because that check runs before any other.
- Give the drill's `limits` lane `{ role: "implement" }` and remove `memberWorkspaceIsolation`. The `admission` receipt reads `parallel: false`, `concurrency: 1`, because a lane that may change files serialises the plan.
- Add `includeReplayEvents: true` to `createSocietyTool`. The result gains an `events` array of `agent.task.delegated` and `agent.task.completed` records.

## Next

<!-- cards -->
- [47 · Research and review society](../47-research-review-society/README.md): the society engine run directly, with a dependency between lanes.
- [49 · Society tree and elastic workers](../49-society-tree-and-elastic-workers/README.md): the tree the tool drives, with seeded teams and a verifier that grows a helper.
- [Let a model delegate](../../../docs/public-docs/how-to/multi-agent/let-a-model-delegate.md): the same tool as a task, with a real model.
- [Society options](../../../docs/public-docs/orchestration/society-options.md#delegatesocietyoptions): every `DelegateSocietyOptions` field.
<!-- /cards -->
