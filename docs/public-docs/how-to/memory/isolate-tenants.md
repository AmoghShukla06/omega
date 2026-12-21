# Isolate tenants
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/memory/hme1/isolate-tenants.ts evidence=ci-replay applies-to=sdk -->

Serve several customer organizations from one memory store and one agent, so each run recalls only its own organization's and user's records and the knowledge you share on purpose.

## When to use

- **One agent serves several customer organizations** ([steps](#steps)).
- **Users' own notes must stay private** inside their organization ([Pass the caller's ids on every run](#pass-the-callers-ids-on-every-run)).
- **You must explain why a record was held back** ([Find out why a record was held back](#find-out-why-a-record-was-held-back)).

<details><summary>Source</summary>

The live test runs this on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/memory/hme1/isolate-tenants.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI the Acme user was told "a full refund within 30 days" and the Globex user "store credit … within 14 days", each with the shared support hours and nothing of the other's policy.

</details>

## When not to use

- **Each customer gets its own deployment and store.** Isolation is then by store, not by scope ([Memory stores](../../memory/stores.md)).
- **Callers are in another process** ([Serve memory over HTTP](serve-memory-over-http.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root. The check below runs the OpenAI provider against recorded responses, so it needs no API key.
- Read [Scopes and tenancy](../../memory/scopes-and-tenancy.md), and [Run identity](../../memory/in-agents.md#run-identity-runinput) for the ids a run carries.

## Steps

<!-- steps -->
### One store, many organizations

Give every record the tenant id its scope requires: `orgId` for `org`, `ownerId` for `user`. `put` refuses a record in one of those scopes without its id. The `global` scope needs no id, because every tenant can read it.

<!-- include: examples/docs/how-to/memory/hme1/isolate-tenants.ts#L4-L21 -->
```ts
import { agent, runAgent } from "@omega/core";
import { InMemoryMemoryStore, memoryAdmissionVerdict, type MemoryStore } from "@omega/memory";

export async function seedHelpdesk(store: MemoryStore) {
  const note = { tags: ["helpdesk"], importance: 0.7 };
  return {
    acmePolicy: await store.put({ ...note, scope: "org", orgId: "acme", // (1)
      content: "Acme refund policy: full refund within 30 days." }),
    globexPolicy: await store.put({ ...note, scope: "org", orgId: "globex",
      content: "Globex refund policy: store credit within 14 days." }),
    aliceNote: await store.put({ ...note, scope: "user", ownerId: "alice", // (2)
      content: "Alice wants refund updates by email." }),
    danNote: await store.put({ ...note, scope: "user", ownerId: "dan",
      content: "Dan wants refund updates by phone." }),
    hours: await store.put({ ...note, scope: "global", // (3)
      content: "Support hours: 09:00 to 17:00 UTC." })
  };
}
```

<!-- annotations -->
1. Readable only by a query that names `orgId: "acme"`.
2. Readable only by a query that names `ownerId: "alice"`.
3. Readable by everyone. Put only what every tenant may see here.

<details><summary>Source</summary>

`put` refuses a tenant scope without its id: `packages/memory/src/stores/memory.ts:11344-11371`. `global` admits every query: `packages/memory/src/stores/memory.ts:13212-13215`.

</details>

### Give the agent the scopes it recalls

The memory policy says which scopes the agent searches. It names no tenant: the ids come from each run.

<!-- include: examples/docs/how-to/memory/hme1/isolate-tenants.ts#L23-L28 -->
```ts
export const helpdesk = agent({
  name: "Helpdesk",
  instructions: "Answer the customer's question from the memory context in two sentences.",
  model: "openai:gpt-4o-mini",
  memory: { enabled: true, scopes: ["global", "org", "user"], topK: 5 } // (1)
});
```

<!-- annotations -->
1. Shared knowledge, the caller's organization, and the caller's own records.

### Pass the caller's ids on every run

Take `userId` and `orgId` from your authentication layer, not from what the user typed. The runtime searches with the run's `userId` as `ownerId`, its `orgId` and `workspaceId`, and its own agent and session ids.

<!-- include: examples/docs/how-to/memory/hme1/isolate-tenants.ts#L30-L35 -->
```ts
export const QUESTION = "What is your refund policy, and what are your support hours?";

export async function ask(store: MemoryStore, caller: { userId: string; orgId?: string }) {
  const result = await runAgent(helpdesk, QUESTION, { memory: store, run: caller }); // (1)
  return (result.memoriesRecalled ?? []).map((record) => record.content).join(" | ");
}
```

<!-- annotations -->
1. `run` carries the identity. A run that leaves out an id recalls nothing from the scope that needs it.

<details><summary>Source</summary>

The recall query built from the run: `packages/core/src/contexts.ts:243-255`. Each tenant scope admits a record only on a matching id: `packages/memory/src/stores/memory.ts:13176-13200`.

</details>

### Find out why a record was held back

`memoryAdmissionVerdict(record, query)` applies the same rules as a search to one record and names the rule that held it back. Use it in an admin view, or in a test that proves a tenant cannot see another's records. Here it runs after three callers ask the question.

<!-- include: examples/docs/how-to/memory/hme1/isolate-tenants.ts#L37-L49 -->
```ts
export async function main() {
  const store = new InMemoryMemoryStore();
  const seeded = await seedHelpdesk(store);
  console.log(`alice@acme: ${await ask(store, { userId: "alice", orgId: "acme" })}`);
  console.log(`dan@globex: ${await ask(store, { userId: "dan", orgId: "globex" })}`);
  console.log(`alice, no orgId: ${await ask(store, { userId: "alice" })}`);

  const verdict = memoryAdmissionVerdict(seeded.globexPolicy, {
    text: "", scopes: ["org"], orgId: "acme", ownerId: "alice" // (1)
  });
  console.log(`Globex policy for alice@acme: admitted=${verdict.admitted}, gate=${verdict.gate}`);
  return { store, seeded };
}
```

<!-- annotations -->
1. The identity to check, as a search would carry it.

<details><summary>Source</summary>

`packages/memory/src/stores/memory.ts:12901-12952`.

</details>
<!-- /steps -->

## Check that it works

The check script runs the three questions against recorded OpenAI replies and prints what each run recalled:

<!-- verified-by: examples/docs/how-to/memory/hme1/isolate-tenants.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/memory/hme1/isolate-tenants-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/memory/hme1/isolate-tenants-check.ts -->
```text
alice@acme: Support hours: 09:00 to 17:00 UTC. | Acme refund policy: full refund within 30 days. | Alice wants refund updates by email.
dan@globex: Support hours: 09:00 to 17:00 UTC. | Globex refund policy: store credit within 14 days. | Dan wants refund updates by phone.
alice, no orgId: Support hours: 09:00 to 17:00 UTC. | Alice wants refund updates by email.
Globex policy for alice@acme: admitted=false, gate=tenant_identity
```

Each caller recalled the shared hours, their own organization's policy and their own note, and nothing of the other company's. The run that left out `orgId` recalled no organization's policy: a missing id fails closed and does not fall back to every tenant. The test also checks each request's system prompt, so the model for Acme was not shown Globex's policy.

## Variations

- Search a tenant's memory without an agent: `store.search({ text, scopes: ["org"], orgId })` applies the same rules. Add `ownerId` too, and an `org` record that names a different owner is held back with `owner_mismatch`. See [The fail-closed recall gate](../../memory/scopes-and-tenancy.md#the-fail-closed-recall-gate).
- Offboard an organization: select the records it owns by their own `orgId`, and the ones its users own by `ownerId`, then erase each one. See [Erase a user's data](erase-a-users-data.md) and [Admin reads and deletes](../../memory/scopes-and-tenancy-admin.md#admin-reads-and-deletes).

<details><summary>Source</summary>

The owner rule after the tenant gate: `packages/memory/src/stores/memory.ts:13154-13167`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `list()` and `delete()` apply the tenant rule only when the call passes an `identity`; `search()` does so on every call. Pass it, or filter a list you hold with `filterMemoryRecordsForScopeIdentity`, before you show it. [Details](../../help/known-issues.md#list-and-delete-act-for-every-tenant-unless-you-pass-an-identity)
> - The records an agent writes from a conversation carry the user's `ownerId`, and the run's `orgId` only when the run sets one, so an offboarding that selects by `orgId` alone misses the records of runs that set none. See [Memory in agents](../../memory/in-agents.md).
> - Only the in-memory and file stores log which records each search returned; other record stores keep no read log. [Details](../../help/known-issues.md#read-access-log-covers-only-the-in-memory-and-file-stores)

## If something goes wrong

- `Refusing to store a memory record … (an org-scoped record must carry orgId)`: the record is in a tenant scope without its id. See [the troubleshooting entry](../../help/troubleshooting/memory.md#refusing-to-store-a-memory-record-the-read-path-would-reject-a-scope-scoped-record-must-carry-id) and [What put refuses](../../memory/stores.md#what-put-refuses).
- A run recalls nothing from a scope: the run did not carry the id that scope needs. Check the `run` you pass, and use `memoryAdmissionVerdict` on a record you expected.
- A user's note is missing from their run: every agent run searches with its session id, so a `user` record that carries a `sessionId` reaches only runs of that session. See [The admission law](../../memory/scopes-and-tenancy.md#the-admission-law).

<details><summary>Source</summary>

The session rule: `packages/memory/src/stores/memory.ts:13201-13211`; the run's session id is in every recall query: `packages/core/src/contexts.ts:254`.

</details>

## Related

<!-- cards -->
- [Scopes and tenancy](../../memory/scopes-and-tenancy.md): the six scopes, the admission law and admin operations.
- [Cookbook 25: multi-tenant memory](../../../../examples/cookbook/25-multi-tenant-memory/README.md): a helpdesk for two companies, with offboarding.
- [Agent options: `run`](../../components/agents-options.md#run-and-providerfrommodel): the per-call identity object `runAgent` takes.
- [`MemoryPolicy`](../../memory/in-agents.md#memorypolicy): every option of an agent's memory policy, `scopes` and `topK` among them.
<!-- /cards -->
