# Run an orchestration plan
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma2/orchestration-plan.ts applies-to=sdk,cli -->

Declare who owns and who reviews each work item, record the work as it finishes, and let `omega orchestrate run --check` fail a CI step if any item is unfinished.

## When to use

- **Several people or agents own and review work items** ([steps](#steps)).
- **CI must fail unless every item is done, reviewed and integrated** ([Gate again and save the trace](#gate-again-and-save-the-trace)).
- **You keep a trace of who did what** ([Record the finished work](#record-the-finished-work)).

## When not to use

- **One agent's run, not a plan of work items** ([Inspect a workflow run](../workflows/inspect-a-workflow-run.md)).
- **Release gating on evals** ([Gate a release in CI](../production/gate-a-release-in-ci.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Orchestration plans](../../orchestration/index.md#orchestration-plans).
- No model or key: a cycle only reads the plan and a trace of what happened. Your agents, a [society](../../orchestration/society.md) or [subagents](../../orchestration/subagents.md) do the work.

## Steps

<!-- steps -->
### Declare the plan

Every `required` participant must appear in the trace. Each work item names an owner, a reviewer and the evidence it must produce. `planId` and `createdAt` keep the plan's id stable.

<!-- include: examples/docs/how-to/multi-agent/hma2/release.plan.json -->
```json
{
  "planId": "release-2-4-0",
  "createdAt": "2026-09-25T09:00:00.000Z",
  "objective": "Ship the 2.4.0 release notes.",
  "participants": [
    {
      "endpoint": { "id": "agent:lead", "kind": "human", "name": "Release lead" },
      "role": "operator",
      "required": true
    },
    {
      "endpoint": { "id": "agent:writer", "kind": "agent", "agentId": "writer", "name": "Writer" },
      "role": "owner",
      "required": true
    },
    {
      "endpoint": { "id": "agent:editor", "kind": "agent", "agentId": "editor", "name": "Editor" },
      "role": "reviewer",
      "required": true
    }
  ],
  "workItems": [
    {
      "id": "draft",
      "title": "Draft the notes",
      "objective": "Draft the 2.4.0 release notes.",
      "ownerId": "agent:writer",
      "reviewerId": "agent:editor",
      "expectedEvidence": ["notes/2.4.0.md"]
    },
    {
      "id": "announce",
      "title": "Write the announcement",
      "objective": "Write the announcement post for 2.4.0.",
      "ownerId": "agent:writer",
      "reviewerId": "agent:lead",
      "dependsOn": ["draft"],
      "expectedEvidence": ["blog/2.4.0.md"]
    }
  ],
  "learningLoop": { "mode": "off" }
}
```

`learningLoop.mode: "off"` skips the `consolidate` gate; the first variation keeps it on. [Orchestration plan options](run-an-orchestration-plan-options.md) explains every field.

### Run a cycle before the work is done

A cycle builds a receipt from the plan and the trace, then checks one gate per phase.

```mermaid title="One scheduler cycle: the receipt decides whether it dispatches"
flowchart LR
  P[Plan] --> RC["Receipt: orient, divide, lease, delegate,<br/>synchronize, review, integrate, consolidate"]
  T[Trace of recorded work] --> RC
  RC --> Q{Receipt ready?}
  Q -->|yes| X[Dispatched: decision recorded]:::ok
  Q -->|"no: blocked or needs_review"| Y[Gated: blockers listed]:::warn
  X -.->|with a mailbox session| M[Delegations delivered]:::muted
```

<!-- include: examples/docs/how-to/multi-agent/hma2/orchestration-plan.ts#L4-L25 -->
```ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  FileAgentMailboxStore,
  createAgentMailboxSession,
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationScheduler,
  createAgentOrchestrationTrace,
  type AgentOrchestrationPlan,
  type InteractionTrace
} from "@omega/core";

// Step 2: run one cycle and report each gate.
export async function runGate(plan: AgentOrchestrationPlan, trace?: InteractionTrace) {
  const scheduler = createAgentOrchestrationScheduler({ plan, ...(trace ? { trace } : {}) });
  const cycle = await scheduler.runCycle(); // (1)
  const blocked = cycle.orchestrationReceipt.gates.filter((gate) => gate.status === "blocked");
  const names = blocked.map((gate) => gate.phase).join(", ") || "none";
  console.log(`${cycle.status}; blocked gates: ${names}`);
  return cycle;
}
```

<!-- annotations -->
1. With no trace, the cycle reads the plan's own delegation events. The receipt is not `ready`, so the cycle is `gated` and dispatches nothing.

### Record the finished work

The trace is the plan's own events plus progress events for each finished item, with the evidence it produced.

<!-- include: examples/docs/how-to/multi-agent/hma2/orchestration-plan.ts#L28-L44 -->
```ts
export function recordFinished(
  plan: AgentOrchestrationPlan,
  finished: Record<string, string[]>, // work item id -> the evidence it produced
  at = new Date().toISOString()
): InteractionTrace {
  const trace = createAgentOrchestrationTrace(plan); // (1)
  const done = Object.entries(finished).flatMap(([workItemId, evidenceRefs]) =>
    createAgentOrchestrationProgressEvents({
      plan,
      workItemId,
      status: "merged", // (2)
      evidenceRefs,
      timestamp: at
    })
  );
  return { ...trace, events: [...trace.events, ...done] };
}
```

<!-- annotations -->
1. The leases, delegations and commitments the plan made.
2. `merged` records the item as completed, accepted by its reviewer and integrated. `completed` stops before integration, and `failed` fails the item.

### Gate again and save the trace

<!-- include: examples/docs/how-to/multi-agent/hma2/orchestration-plan.ts#L47-L60 -->
```ts
export const PLAN_FILE = new URL("./release.plan.json", import.meta.url);

export async function main(traceFile = ".omega/release.trace.json", at?: string) {
  const plan = createAgentOrchestrationPlan(JSON.parse(readFileSync(PLAN_FILE, "utf8")));
  const before = await runGate(plan);
  const trace = recordFinished(plan, {
    draft: ["notes/2.4.0.md"],
    announce: ["blog/2.4.0.md"]
  }, at);
  const after = await runGate(plan, trace);
  mkdirSync(dirname(traceFile), { recursive: true });
  writeFileSync(traceFile, `${JSON.stringify(trace, null, 2)}\n`); // (1)
  return { plan, before, trace, after };
}
```

<!-- annotations -->
1. The file `omega orchestrate run --trace` reads. The check below uses the copy committed beside the plan.

Before the trace, three gates are blocked; after it, none:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma2/orchestration-plan-output.ts -->
```text
gated; blocked gates: synchronize, review, integrate
dispatched; blocked gates: none
```
<!-- /steps -->

<details><summary>Source</summary>

The plan's defaults and its id (`packages/core/src/agent-orchestration.ts:361-415`); the progress events per status (`packages/core/src/agent-orchestration.ts:479-708`); the receipt's status (`packages/core/src/agent-orchestration.ts:710-721`); a cycle is gated unless the receipt is `ready` (`packages/core/src/agent-orchestration-scheduler.ts:247-264`).

</details>

## Check that it works

Run the same cycle from the terminal. `--check` exits 0 when dispatched and 1 when gated; `--now` pins the clock:

<!-- verified-by: examples/docs/how-to/multi-agent/hma2/orchestration-plan.test.ts -->
```bash
node packages/cli/dist/index.js orchestrate run \
  --plan examples/docs/how-to/multi-agent/hma2/release.plan.json \
  --trace examples/docs/how-to/multi-agent/hma2/release.trace.json \
  --now 2026-09-25T11:00:00.000Z --check
```

<!-- output-of: node packages/cli/dist/index.js orchestrate run --plan examples/docs/how-to/multi-agent/hma2/release.plan.json --trace examples/docs/how-to/multi-agent/hma2/release.trace.json --now 2026-09-25T11:00:00.000Z --check -->
```text
Orchestration cycle dispatched (receipt: agent-orchestration-receipt-63463df2707d302c):
  decision: sched-decision-release-2-4-0-20260925T110000000
  plan: release-2-4-0
  dispatched: 0 work item(s)
```

Without `--trace` it prints `Orchestration cycle GATED (receipt status: blocked):` and its blockers, and exits 1. `--json` prints them as JSON.

## Variations

<!-- tabs -->
<!-- tab: Keep the learning loop on -->
Remove `learningLoop` from the plan, and record what each item taught with its evidence. Without `learnedMemoryRefs`, the cycle is gated by `learning_consolidation_missing:draft`.

<!-- include: examples/docs/how-to/multi-agent/hma2/orchestration-plan.ts#L63-L80 -->
```ts
export function recordLearned(
  plan: AgentOrchestrationPlan,
  finished: Record<string, { evidence: string[]; learned: string[] }>,
  at = new Date().toISOString()
): InteractionTrace {
  const trace = createAgentOrchestrationTrace(plan);
  const done = Object.entries(finished).flatMap(([workItemId, { evidence, learned }]) =>
    createAgentOrchestrationProgressEvents({
      plan,
      workItemId,
      status: "merged",
      evidenceRefs: evidence,
      learnedMemoryRefs: learned, // (1)
      timestamp: at
    })
  );
  return { ...trace, events: [...trace.events, ...done] };
}
```

<!-- annotations -->
1. Ids of the memory records the work produced. They clear the `consolidate` gate.
<!-- tab: Deliver into a mailbox -->
A ready cycle with a mailbox session appends each work item's delegation message to it, where `omega agent-mailbox deliveries --session-id <id>` and `omega agent-mailbox claim` find them.

<!-- include: examples/docs/how-to/multi-agent/hma2/orchestration-plan.ts#L83-L99 -->
```ts
export async function dispatchInto(
  plan: AgentOrchestrationPlan,
  trace: InteractionTrace,
  storeFile = ".omega/agent-mailboxes.json"
) {
  const mailboxStore = new FileAgentMailboxStore(storeFile);
  const mailboxSession = await mailboxStore.saveSession(createAgentMailboxSession({
    objective: plan.objective,
    participants: plan.participants.map(({ endpoint }) => ({
      endpoint,
      role: endpoint.id === plan.initiator.id ? "main" : "worker"
    }))
  }));
  const scheduler = createAgentOrchestrationScheduler({ plan, trace, mailboxStore, mailboxSession });
  const cycle = await scheduler.runCycle(); // (1)
  return { cycle, sessionId: mailboxSession.id };
}
```

<!-- annotations -->
1. Delivery happens only when the receipt is `ready`, which is after the trace shows every item finished. A gated cycle delivers nothing.
<!-- tab: Run each item with an agent -->
Run each work item with its owner's agent, save the answer where the item expects its evidence, and record `merged` when the run returns or `failed` when it throws. Record a [supervised session](supervise-cli-coding-agents.md) the same way.

<!-- include: examples/docs/how-to/multi-agent/hma2/orchestration-agents.ts#L15-L54 -->
```ts
export const agents: Record<string, DefineAgentOptions> = {
  "agent:writer": {
    id: "writer",
    name: "Writer",
    instructions: "Write the requested release text in Markdown.",
    model: "openai:gpt-4o-mini",
    tools: []
  }
};

export async function runWorkItems(
  plan: AgentOrchestrationPlan,
  outDir: string,
  at = new Date().toISOString()
): Promise<InteractionTrace> {
  const trace = createAgentOrchestrationTrace(plan);
  const events = [...trace.events];
  for (const item of plan.workItems) { // (1)
    const written: string[] = [];
    let status: "merged" | "failed" = "merged";
    try {
      const run = await runAgent(agents[item.owner.id]!, item.objective, { maxTurns: 1 });
      for (const ref of item.expectedEvidence) {
        mkdirSync(dirname(join(outDir, ref)), { recursive: true });
        writeFileSync(join(outDir, ref), String(run.content));
        written.push(ref); // (2)
      }
    } catch {
      status = "failed"; // (3)
    }
    events.push(...createAgentOrchestrationProgressEvents({
      plan,
      workItemId: item.id,
      status,
      evidenceRefs: written,
      timestamp: at
    }));
  }
  return { ...trace, events };
}
```

<!-- annotations -->
1. In plan order, so `draft` finishes before `announce`, which depends on it.
2. The files saved from the run are its evidence.
3. A run that throws, such as on a vendor 429 or for an owner with no agent, fails the item, and `work_failed` gates the cycle.
<!-- /tabs -->

<details><summary>Source</summary>

Dispatch needs a mailbox session, and waits for a ready receipt (`packages/core/src/agent-orchestration-scheduler.ts:257-264`, `packages/core/src/agent-orchestration-scheduler.ts:311-368`); the consolidation message (`packages/core/src/agent-orchestration.ts:671-704`); the CLI's default mailbox store (`packages/cli/src/agent-mailbox-command.ts:421-425`); the CLI builds the scheduler with no mailbox, and its flags and exit codes (`packages/cli/src/orchestrate-command.ts:73-134`, `packages/cli/src/orchestrate-command.ts:188-196`); a failed record keeps `work_failed` (`packages/core/src/agent-orchestration.ts:1076-1081`, `packages/core/src/agent-orchestration.ts:1264-1279`). The first two variations are tested in `examples/docs/how-to/multi-agent/hma2/orchestration-plan.test.ts`, and the agent runs, with a 429, in `examples/docs/how-to/multi-agent/hma2/orchestration-agents.test.ts`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A cycle delivers work only after the trace shows it finished, so it cannot hand out work that is still to do. Hand work out through the [mailbox](../../orchestration/subagents.md#hand-work-over-omega-agent-mailbox) and gate with the cycle.
> - `omega orchestrate run` has no mailbox, so a ready cycle records its decision and delivers no work items.
> - No CLI command writes a trace: you build it in code, as in the third step.
> - A cycle checks recorded evidence. It does not run, retry or time out the work itself.

## If something goes wrong

**`--check` exits 1.** The cycle is gated. Each blocker line is an issue code and a work item, such as `review_missing:draft`, or a gate, such as `gate:review`. Find the code here:

| Gate | Passes when | Blocker codes |
| --- | --- | --- |
| `orient` | every required participant is in the trace | `missing_required_participant` |
| `divide` | every owner and reviewer is a participant, and every `dependsOn` names a work item | `unknown_owner`, `unknown_reviewer`, `dependency_missing` |
| `lease` | an item with context, memory or artifact refs has a context lease | `context_lease_missing` |
| `delegate` | every item was delegated | `delegation_missing` |
| `synchronize` | every item completed and closed its commitment, and every item it depends on completed too | `commitment_missing`, `commitment_open`, `work_unfinished`, `work_failed`, `dependency_unfinished` |
| `review` | every item that needs review has it: items with a reviewer, or all items under `reviewer_gate` (the default), `quorum_gate` (distinct non-owner eligible-role approvals meeting `quorumSize`), and `operator_gate` (explicit `operator` or `human` approval) | `review_missing`, `quorum_not_met`, `operator_approval_missing` |
| `integrate` | every item was integrated | `merge_missing` |
| `consolidate` | skipped when the learning loop is off; otherwise every merged item recorded `learnedMemoryRefs` | `learning_consolidation_missing` |
| none | every `expectedEvidence` ref was recorded | `expected_evidence_missing` |

**`review_missing` for an item with no reviewer.** The default `reviewer_gate` reviews every item. Record the review with `reviewedById`, or set `mergeStrategy: "owner_integrates"`.

**The command stops with `Plan input must have …`.** The plan file is missing that field (`objective`, `participants` or `workItems`). An empty list throws `Agent orchestration requires at least one participant.` or its work-item twin.

**Recording throws `Unknown orchestration work item: <id>`.** The id is not in the plan.

<details><summary>Source</summary>

Issues and gates (`packages/core/src/agent-orchestration.ts:1183-1491`), which items need review (`packages/core/src/agent-orchestration.ts:1503-1505`), the blocker lines (`packages/core/src/agent-orchestration-scheduler.ts:449-459`), the CLI's plan checks (`packages/cli/src/orchestrate-command.ts:256-271`) and the plan and progress errors (`packages/core/src/agent-orchestration.ts:361-367`, `packages/core/src/agent-orchestration.ts:479-484`).

</details>

## Related

<!-- cards -->
- [Orchestration plan options](run-an-orchestration-plan-options.md): every field of the plan, its participants and work items, progress records and the scheduler, with a tested example of each.
- [Orchestration plans](../../orchestration/index.md#orchestration-plans): where plans fit among the other primitives.
- [`omega orchestrate`](../../reference/cli.md#omega-orchestrate): every flag.
- [Subagents and delegated workers](../../orchestration/subagents.md): the agent mailbox a ready cycle can dispatch into.
<!-- /cards -->
