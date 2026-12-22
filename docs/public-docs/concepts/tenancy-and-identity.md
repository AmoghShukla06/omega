# Tenancy and identity
<!-- page: type=concept status=ready -->

Tenancy in Omega is carried by identity fields: a run's `userId`, `orgId`, `workspaceId` and `sessionId`, the agent's id, a work item's `tenantId`, and a chat user's link to an account. Each part of the runtime that holds data for more than one tenant checks the field it depends on.

```mermaid title="Where each identity field is checked"
flowchart LR
  R["A run: userId, orgId, workspaceId, sessionId, agent id"] --> M["Memory recall: a scoped record needs the matching id"]
  R --> A["Syscall audit ledger: agent id and session id on each decision"]
  W["A work item: tenantId"] --> Q["Work queue: deduplication and fair share per tenant"]
  C["A chat message: platform and user id"] --> G["Gateway: pairing, then a link to an account"]
  N["A server node"] --> L["Tenant lease: one owner per tenant, fenced writes"]
  class M,Q,G,L ok
```

## When to use

- **One deployment serves many people:** set `userId`, `orgId` and `workspaceId` on each run. See [How it works](#how-it-works).
- **What the agent remembers about one user must not reach another:** recall fails closed. See [The memory model](memory-model.md).
- **Background work from one customer must not starve another:** see the [Fair work queue](../../../examples/cookbook/43-fair-work-queue/README.md) recipe.
- **Several tenants share several nodes:** see [Run several nodes with tenant leases](../deploy/multinode.md).

## When not to use

- **A single-user tool on your laptop:** leave the fields unset, as in [Your first agent](../../../examples/cookbook/01-first-agent/README.md). A run that names no user does not recall a record bound to a user.
- **You need authentication:** the runtime does not authenticate these fields. Sign the user in first, then set `userId`; for a chat bot, the gateway links a sender to an account, as in the [Pairing-gated bot](../../../examples/cookbook/65-pairing-gated-bot/README.md) recipe.

## Why it exists

One deployment of an agent usually serves many people. What the agent remembers about one of them must not reach another, background work from one customer must not starve another's, and a record of who did what has to name them.

A tenant boundary that relies on every caller remembering to filter fails the first time someone forgets. So the checks sit in the runtime, and memory recall fails closed: a record bound to a user is not recalled by a run that names a different user, or by one that names no user at all.

## How it works

### Identity on a run

You pass the fields on each run, as options of `app.run` or `runAgent`'s `run` option, or once for a series of runs with `app.session({ userId, ... })`:

| Field | What it scopes | When it is missing |
| --- | --- | --- |
| `userId` | Recall of `user`-scoped records, which must carry the same owner. It also reaches tools and traces, and is the owner on the automatic conversation writes | No `user` record is recalled |
| `orgId` | Recall of `org`-scoped records | No `org` record is recalled |
| `workspaceId` | Recall of `workspace`-scoped records. It also reaches tools and traces | No `workspace` record is recalled |
| `sessionId` | Recall of `session`-scoped records, and where the automatic conversation writes go | A new id is generated, so the run starts a new session |
| The agent's `id` | Recall of `agent`-scoped records | Set for every agent |

Before the first model call, the runtime searches memory with the run's identity: `userId` as the owner, `orgId`, `workspaceId`, the agent id and the session id. A record in a tenant scope is admitted only when the query carries the same id. When the owner, workspace, agent or session id is set, a record of any scope that names a different one is excluded too.

A `global` record has no tenant gate of its own: every run that recalls the `global` scope can see it, unless the record names a different owner, workspace, agent or session.

A run's configured `journal` keys each tool call by `userId`, `orgId`, `workspaceId` and `sessionId` too (a generated session id does not count), so runs with different ids do not replay each other's calls. See [crash recovery](../components/runtime-and-context-options.md#crash-recovery-journal). A workflow's agent steps run under the workflow run's ids, `orgId` included, so this holds for their recall and their journaled calls as well ([OmegaWorkflowRunOptions](../orchestration/workflows-options.md#omegaworkflowrunoptions)).

The run below stores one fact for Alice, then asks the same question as Alice, as Bob and with no user:

<!-- include: examples/docs/concepts/b/tenancy-and-identity.ts#L3-L34 -->
```ts
import { agent, createOmega, createProviderFromModel, InMemoryMemoryStore } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  await memory.put({
    scope: "user", // (1)
    ownerId: "alice",
    content: "Alice is on the Pro plan, billed yearly.",
    tags: ["billing"],
    importance: 0.8
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory,
    agents: [
      agent({
        name: "Billing helper",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini",
        memory: { enabled: true, scopes: ["user"] } // (2)
      })
    ]
  });

  const runs = [];
  for (const userId of ["alice", "bob", undefined]) {
    const result = await app.run("Which plan am I on?", userId ? { userId } : {}); // (3)
    console.log(`${userId ?? "no userId"}: recalled ${result.memoriesRecalled?.length ?? 0}`);
    runs.push(result);
  }
  return runs;
}
```

<!-- annotations -->
1. A `user`-scoped record belongs to one owner.
2. The agent recalls the `user` scope. Recall still needs the run's identity to match.
3. Only the first run carries `userId: "alice"`. The other two get nothing, and their model does not see the fact.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/b/tenancy-and-identity-output.ts -->
```text
alice: recalled 1
bob: recalled 0
no userId: recalled 0
```

<details><summary>Source</summary>

The fields on a run: `packages/core/src/types.ts:1496-1549`. The recall query: `packages/core/src/contexts.ts:242-254`. The automatic writes: `packages/core/src/runtime.ts:9767-9820`. The query fields and their fail-closed rule: `packages/memory/src/types.ts:1071-1096`. The tenant gate: `packages/memory/src/stores/memory.ts:12973-12979`, `packages/memory/src/stores/memory.ts:13207-13259`.

</details>

### Identity outside a run

| Where | Field | What is enforced |
| --- | --- | --- |
| Work queue | `tenantId` on each item | At most one live item per tenant and idempotency key, so one tenant's key does not deduplicate another's work. Leasing picks among tenants by weighted fair share; items with no tenant share one default bucket |
| Syscall audit ledger | The principal, and the agent and session ids | Every allow and deny records the principal's id, and a tool call from the runtime also records the agent's id and the session id |
| Gateway | The platform and the platform user id | An unknown sender does not reach the agent. The gateway issues a one-time pairing code; when the owner approves it, the user is linked to an account, and later messages resolve to that account |
| Gateway sessions | The chat, and the user in a group | A direct chat is one session; in a group or channel, each user gets a session of their own |
| Tenant leases | A tenant id and a fencing token | One server node owns a tenant at a time. Every acquisition gets a larger token, and the store refuses a write made under an older one |
| Durable task journal | A `memory_write` step's record tenancy, and an epoch's `tenancy` | A `memory_write` step's default key covers its record's tenancy, and an `activity` or `compute` step's covers the epoch's `tenancy` when the epoch names one. A step refuses another tenancy's entry under its key, an explicit `idempotencyKey` included, with `OmegaDurableTaskEpochTenancyError` (`operation: "run"`). Replay, recovery planning and compensation take the same `tenancy`: they keep an entry only when every tenancy it names matches it, drop another tenant's entries, and refuse with the same error an epoch holding an entry they cannot place, such as one that names no organization or fewer ids than `tenancy`. A `tenancy` that names no organization, owner or workspace (only `agentId`, say) reads only the entries that name no organization. The entries they read are refused when they name more than one organization (no organization counts as one), two owners or two workspaces, or when an entry's tenancy cannot be read. The runtime tool journal throws the same error, with `operation: "tool_replay"`, when the entry under a tool call's key records other ids than the run's. Name `tenancy` on every epoch, replay, plan and compensation of a shared journal. A `memory_write` step's undo, with or without `consolidation`, removes or puts back only that step's record ([run options](../orchestration/durable-runs-options.md#runomegadurabletaskepochinput), [what the tenancy check does not separate](../help/known-issues.md#the-durable-task-tenancy-check-reads-only-the-ids-each-side-names)) |

<details><summary>Source</summary>

`packages/core/src/harness-os/process-queue/queue.ts:4-12`, `packages/core/src/harness-os/process-queue/scheduler.ts:6-14`, `packages/core/src/harness-os/process-queue/scheduler.ts:38-39`, `packages/core/src/operation-authorization.ts:54-67`, `packages/core/src/harness-os/syscall/table.ts:244-254`, `packages/core/src/runtime.ts:7885-7895`, `packages/gateway/src/pairing.ts:1-11`, `packages/gateway/src/identity-store.ts:1-6`, `packages/gateway/src/session-key.ts:1-25`, `packages/gateway/src/runner.ts:105-108`, `packages/core/src/harness-os/tenant-lease/types.ts:1-24`. The work-queue case is pinned by `examples/docs/concepts/b/tenancy-and-identity.test.ts`. The durable journal's default keys: `packages/core/src/durable-task.ts:3064-3096`. Its epoch-level replay, recovery planning and compensation list the task and epoch and check the entries' tenancy first: `packages/core/src/durable-task.ts:1077-1083`, `packages/core/src/durable-task.ts:1360-1365`, `packages/core/src/durable-task.ts:2215-2223`, `packages/core/src/durable-task-epoch-tenancy.ts:145-207`. The journal cases are pinned by `examples/docs/help/known-issues/durable-runs.test.ts`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The runtime does not authenticate these fields. It isolates by the ids the caller passes, so authenticate the user before you set `userId`. A gateway sender's id is only as trustworthy as the webhook's signature check.
> - `orgId` scopes recall and is stamped on the runtime's automatic writes. Those writes are `session` records owned by `userId` by default; `memory.scopes` can pick `user` or `agent`, and `memory.writeScope` any scope, `org` included.
> - `MemoryStore.list()` returns every tenant's records in a scope unless the call passes `{ identity }`; a `"multi-tenant"` store refuses the call without one. Pass it, or filter the result with `filterMemoryRecordsForScopeIdentity` ([details](../help/known-issues.md#list-and-delete-act-for-every-tenant-unless-you-pass-an-identity)).
> - Learning items promoted by the learning engine go only to the `agent` or `global` scope, because the engine knows no user, workspace, org or session.

<details><summary>Source</summary>

`packages/core/src/types.ts:1515-1533`, `packages/gateway/src/runner.ts:107-108`, `packages/core/src/runtime.ts:9757-9808`, `packages/memory/src/stores/memory.ts:285-289`, `packages/memory/src/stores/memory.ts:13184-13190`, `packages/core/src/learning.ts:1841-1848`, `packages/core/src/learning.ts:7547-7548`.

</details>

## Where you meet it

- [Scopes and tenancy](../memory/scopes-and-tenancy.md): every memory scope, its gate, and the admin operations that cross tenants.
- [Isolate tenants](../how-to/memory/isolate-tenants.md): one store, many customers.
- [Short-term memory](../components/short-term-memory.md): sessions and `app.session()`.
- [Scheduling and queues](../orchestration/scheduling-and-queues.md): the work queue and its fairness weights.
- [Pair users with a bot](../how-to/deploy/pair-users-with-a-bot.md) and [Multi-node tenant leases](../deploy/multinode.md).

## Terms

- [Memory scope](../reference/glossary.md#memory-scope)
- [Session](../reference/glossary.md#session)
- [Work queue](../reference/glossary.md#work-queue)
- [Agent](../reference/glossary.md#agent)

## Next steps

<!-- cards -->
- [Scopes and tenancy](../memory/scopes-and-tenancy.md): the memory side in full.
- [Isolate tenants](../how-to/memory/isolate-tenants.md): set it up for a multi-customer app.
- [The governed runtime](governed-runtime.md): the audit ledger and the work queue in context.
<!-- /cards -->
