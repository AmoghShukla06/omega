# Erase a user's data
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/memory/hme1/erase-a-users-data.ts evidence=ci applies-to=sdk -->

Delete every memory record a user owns when they ask you to, and keep a receipt for each deletion that proves what was removed.

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root. Nothing here calls a model, so you need no API key.
- Read [Erasure and retention](../../memory/erasure-and-retention.md) for what erasure reaches, and [Tenant ids on every record](../../memory/scopes-and-tenancy.md#tenant-ids-on-every-record) for `ownerId`.

## Steps

<!-- steps -->
### Know what the store holds

The example store is a `FileMemoryStore`. Alice owns two records, one linked to the other. A support note names her but belongs to a workspace, and Bob owns one record.

<!-- include: examples/docs/how-to/memory/hme1/erase-a-users-data.ts#L3-L33 -->
```ts
import { createDecipheriv, createHash } from "node:crypto";
import { FileThreadStore, type ThreadStore } from "@omega/core";
import { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileMemoryStore,
  isMemoryConnector, supportsMemoryBlockErasure,
  memoryDeletionReceiptToJson,
  verifiablyDeleteMemories,
  verifiablyEraseMemoryBlock,
  type MemoryBlockCreateInput,
  type MemoryConnector,
  type MemoryStore
} from "@omega/memory";

export const PHONE = "+351 912 345 678";

export async function seedShop(store: FileMemoryStore) {
  const orgId = "shop";
  const profile = await store.put({ scope: "user", ownerId: "alice", orgId, tags: ["profile"],
    content: "Alice Martins prefers email.", importance: 0.6 });
  const chat = await store.put({ scope: "session", ownerId: "alice", orgId, sessionId: "chat-1",
    agentId: "shop-assistant", tags: ["conversation"], importance: 0.3,
    content: `My phone number is ${PHONE}.` }); // (1)
  await store.createLink({ sourceId: chat.id, targetId: profile.id, kind: "about" });
  await store.put({ scope: "workspace", workspaceId: "support", orgId, tags: [], importance: 0.5,
    content: "Alice Martins reported the invoice bug on 12 September." }); // (2)
  await store.put({ scope: "user", ownerId: "bob", orgId, tags: [], importance: 0.5,
    content: "Bob prefers SMS." });
}
```

<!-- annotations -->
1. The shape of the record an agent stores from a user's message when `writeUserMessages` is on: `session` scope, with the run's `userId` as `ownerId`.
2. Owned by the `support` workspace, not by Alice.

<details><summary>Source</summary>

The automatic write of a user message: `packages/core/src/runtime.ts:9723-9736`.

</details>

### Find the user's records

`list()` without an `identity` returns every tenant's records, which an erasure needs. A `"multi-tenant"` store refuses it, and `verifiablyDeleteMemory` with it: erase through a `"single-org"` handle to the same data ([A call with no identity](../../memory/scopes-and-tenancy-admin.md#a-call-with-no-identity)). Select the records the user owns by `ownerId`, and by `orgId` too in a store that holds more than one organization: two organizations can both have a user `alice`. Return records that only mention her for a person to review: deleting one would also delete what it says about others.

<!-- include: examples/docs/how-to/memory/hme1/erase-a-users-data.ts#L35-L48 -->
```ts
export async function findUserData(
  store: MemoryStore, userId: string, name: string, orgId: string
) {
  if (typeof orgId !== "string" || !orgId.trim() || orgId !== orgId.trim()) {
    throw new Error("Provide one non-empty orgId without surrounding whitespace.");
  }
  const records = (await store.list()).filter((record) => record.orgId === orgId); // (1)
  return {
    owned: records.filter((record) => record.ownerId === userId),
    mentions: records.filter(
      (record) => record.ownerId !== userId && String(record.content).includes(name) // (2)
    )
  };
}
```

<!-- annotations -->
1. An admin read: without an identity, no tenant rule applies to it.
2. A name match, for review only.

<details><summary>Source</summary>

Without an `identity`, `list()` filters by scope only in a `"single-org"` store (`packages/memory/src/stores/memory.ts:4484-4494`).

</details>

### Erase and verify

Supply the complete session registry and the thread store for an application that stores transcripts. See [Erase stored transcripts](erase-stored-transcripts.md) for ownership, shared keys and summary snapshots.

<!-- include: examples/docs/how-to/memory/hme1/erase-a-users-data.ts#L50-L96 -->
```ts
// Each row binds one principal to a physical thread key. The application supplies all bindings.
interface TranscriptErasure {
  registry: readonly { orgId: string; userId: string; sessionId: string }[];
  threadStore: Pick<ThreadStore, "load" | "clear">;
}

export async function eraseUser(
  store: MemoryStore, userId: string, name: string, log: string, orgId: string,
  transcripts?: TranscriptErasure
) {
  const { owned, mentions } = await findUserData(store, userId, name, orgId);
  await refuseSharedBlockEdits(store, userId); // (1)
  const mine = new Set<string>(), others = new Set<string>();
  for (const row of transcripts?.registry ?? []) {
    (row.orgId === orgId && row.userId === userId ? mine : others).add(row.sessionId);
  }
  const sessions = [...new Set([...mine,
    ...owned.flatMap((record) => typeof record.sessionId === "string" ? [record.sessionId] : [])])];
  const blocks = await checkUserBlocks(store, userId, orgId, sessions); // (2)
  const skippedSharedTranscripts: string[] = [], exclusiveTranscripts: string[] = [];
  for (const key of mine) {
    (others.has(key) ? skippedSharedTranscripts : exclusiveTranscripts).push(key); // (3)
  }
  if (exclusiveTranscripts.length > 0) {
    const threadStore = transcripts?.threadStore;
    if (typeof threadStore?.clear !== "function") throw new Error("Transcript store must support clear.");
    for (const key of exclusiveTranscripts) {
      await threadStore.clear(key);
      if ((await threadStore.load(key)).length) throw new Error("Transcript replay is not empty.");
    }
  }
  const receipts = await verifiablyDeleteMemories(store, owned.map((record) => record.id), {
    reason: "GDPR Art. 17 request REQ-88",
    requestedBy: "dpo@shop.example" // (4)
  }); // (5)
  for (const receipt of receipts) {
    if (!receipt.found || !receipt.verified || receipt.auditContentResidual) { // (6)
      throw new Error(`Erasure of ${receipt.recordId} is incomplete.`);
    }
    await appendFile(log, `${JSON.stringify(memoryDeletionReceiptToJson(receipt))}\n`); // (7)
    console.log(`erased ${receipt.scope} record: keyed digest ${receipt.contentSha256?.length} hex, ` + // (8)
      `links cascaded ${receipt.cascadedLinkIds.length}, ` +
      `log entries redacted ${receipt.auditEntriesRedacted}`);
  }
  await eraseCheckedBlocks(store, blocks, log);
  return { mentions, skippedSharedTranscripts };
}
```

<!-- annotations -->
1. Refuses before any erase when the user edited a block with no owner ([Blocks the user edited but does not own](#blocks-the-user-edited-but-does-not-own)).
2. The session ids of the user in this organization: the registry rows bound to the user and the sessions of the user's records. Against them, `checkUserBlocks` runs every block check before any transcript, record or block is erased, so a block the step refuses leaves the store as it was.
3. A key that another principal shares stays in the store and goes on the returned list for a person to decide. A load-only thread store is sufficient when every matching key is shared; exclusive keys require a callable `clear`.
4. `reason` and `requestedBy` are copied onto the receipt.
5. One request: [copies inside it verify](../../memory/erasure-known-limits.md).
6. Check `found` first: an id that matches nothing also reads `verified: true`. `auditContentResidual` is true when the store could not scrub its log.
7. The receipt holds a keyed digest of the erased text, not the text.
8. An HMAC under the store's key: it differs per key, so the example prints its length.

<details><summary>Source</summary>

Links, delete with redaction, log scrub and re-read: `packages/memory/src/memory-deletion.ts:125-177`, `packages/memory/src/memory-deletion.ts:184-193`. The receipt's fields: `packages/memory/src/memory-deletion.ts:200-217`. On a store with a data key, a live record that holds the erased text keeps the receipt at `verified: false` when it has the erased record's owner, has no owner and is in the erased record's workspace or session, has no readable place, or has metadata that links it to the erased record or to another record of that owner; a record of another owner with no such link is not compared: `packages/memory/src/memory-deletion.ts:194`, `packages/memory/src/memory-deletion.ts:721-738`, `packages/memory/src/stores/memory-audit-erasure-copy.ts:1096-1101`. The keyed digest: `packages/memory/src/memory-deletion.ts:279-288`, `packages/memory/src/stores/memory-audit-digests.ts:85-101`.

</details>

### Erase the user's blocks

Follow [Erase a user's memory blocks](erase-owned-memory-blocks.md) to check organization binding and verify deletion of block text and audit entries.

<!-- annotations -->
4. The runtime stamps `metadata.sessionId` on a new session block. The tag must match that id for the requested organization or a run with no organization. User-scope tags use the owner id and need no session ids.

### Blocks the user edited but does not own

If the preflight refuses, [replace the affected shared blocks](replace-an-edited-shared-block.md) before retrying.

### Check what is left

`FileMemoryStore` keeps its operation log in its records' file, so reading the file proves the text is gone from disk, not only from recall.

<!-- include: examples/docs/how-to/memory/hme1/erase-a-users-data.ts#L208-L230 -->
```ts
export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-erase-"));
  const file = join(dir, "memory.json");
  await seedShop(new FileMemoryStore(file, { writeGate: { redactPii: false } }));

  const store = new FileMemoryStore(file, { writeGate: { redactPii: false } });
  const log = join(dir, "erasures.jsonl");
  const threadStore = new FileThreadStore({ directory: join(dir, "threads") });
  const registry = [{ orgId: "shop", userId: "alice", sessionId: "shop/alice/private" }];
  await threadStore.append("shop/alice/private", [{ role: "user", content: PHONE }]);
  const { mentions, skippedSharedTranscripts } = await eraseUser(store, "alice", "Alice Martins", log, "shop",
    { registry, threadStore });
  for (const record of mentions) console.log(`review by hand: ${record.content}`);
  for (const id of skippedSharedTranscripts) console.log(`shared transcript, review by hand: ${id}`);

  const left = await store.list();
  const onDisk = async (path: string) => (await readStoreText(path)).includes(PHONE); // (1)
  console.log(`records left: ${left.length}, owned by alice: ` +
    `${left.filter((record) => record.ownerId === "alice").length}`);
  console.log(`phone number in memory.json: ${await onDisk(file)}, ` +
    `in erasures.jsonl: ${await onDisk(log)}`);
  return { dir, file, log, left };
}
```

<!-- annotations -->
1. A plain text search of the whole file, operation log included. `readStoreText` unseals it with its keyfile.

<details><summary>Source</summary>

The file holds records, links and operations in one document (`packages/memory/src/stores/memory.ts:5049-5059`), and a scrub rewrites it (`packages/memory/src/stores/memory.ts:4568-4580`).

</details>
<!-- /steps -->

## Check that it works

<!-- verified-by: examples/docs/how-to/memory/hme1/erase-a-users-data.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/memory/hme1/erase-a-users-data.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/memory/hme1/erase-a-users-data.ts -->
```text
erased user record: keyed digest 64 hex, links cascaded 1, log entries redacted 3
erased session record: keyed digest 64 hex, links cascaded 0, log entries redacted 1
review by hand: Alice Martins reported the invoice bug on 12 September.
records left: 2, owned by alice: 0
phone number in memory.json: false, in erasures.jsonl: false
```

Alice’s records and their link are gone. Neither file contains the phone number. Bob’s record stays; the support note needs review.

<details><summary>Source</summary>

A delete without redaction keeps the record in its log entry (`packages/memory/src/stores/memory.ts:4554-4561`).

</details>

## From a server

`omega serve --memory-store .omega/chat-memory.json` runs this set erase ([every route](../../reference/cli/serve.md#serving-the-chats-memory---memory-store)).

| Body | Erases | Answer |
| --- | --- | --- |
| `{ "ownerId": "owner-a" }` | Every record owner-a owns, in every session | `erased` and `verified` counts and one receipt per record. One set erase: identical copies of a fact in two sessions verify together, so each receipt reads `verified: true` |
| `{ "sessionIds": ["sess-a1", "sess-a2"] }` | Every record those chat sessions wrote | The same shape |
| No serve token, or a request from an app user | Nothing: the route is for the operator only | `401`, or `403 forbidden` for an app user |

```text
POST /studio/v1/memory/erase
authorization: Bearer <token>
content-type: application/json

{ "ownerId": "owner-a" }

200
{ "erased": 5, "verified": 5, "receipts": [
  { "recordId": "mem_9c40", "found": true, "deleted": true, "auditContentResidual": false, "verified": true, "setErase": true } ] }
(receipt fields shortened; one receipt per erased record)
```

<details><summary>Source</summary>

The request and answer types: `packages/studio-protocol/src/memory-project.ts`. The selection (owner, workspace, or a listed session): `examples/demos/memory-journey/erase-user.mjs`.

</details>

## Limits

This procedure covers one store, not snapshots, exports, backups, derived records or data owned by another tenant. Read [what erasure does and does not reach](../../memory/erasure-and-retention-mechanics.md#what-erasure-does-and-does-not-reach) before promising removal.

## If something goes wrong

- `found: false`: no record matched. Check the id returned by `put` or `list()`; a previous request may have erased it.
- `auditContentResidual: true` also means `verified: false`: the store cannot prove its audit content was scrubbed, or you passed `redactAuditContent: false`. See [What erasure does and does not reach](../../memory/erasure-and-retention-mechanics.md#what-erasure-does-and-does-not-reach).
- `verified: false` with `danglingLinkIds`: `cascadeLinks` was off. See [Erasure and retention: how it behaves under failure](../../memory/erasure-and-retention.md#how-it-behaves-under-failure).

<details><summary>Source</summary>

`packages/memory/src/memory-deletion.ts:148-195`. `put` stores a copy made by `createMemoryRecord` (`packages/memory/src/stores/memory.ts:3387-3423`), which mints a new id (`packages/memory/src/stores/memory.ts:11128-11136`).

</details>

### CLI and receipt options

See [Erase a record](../../memory/cli.md#erase-a-record) for CLI use. Disabling `cascadeLinks` or `redactAuditContent` can leave data behind.

| From the command line | Run |
| --- | --- |
| Erase the records a user owns as one request, one receipt per record in `.omega/erase-receipts/`; exit 3 when a receipt reads `verified=false` ([Erase a user's records](../../memory/cli.md#erase-a-users-records)) | `omega memory erase --user alice --org-id shop --reason "GDPR Art. 17 request REQ-88" --requested-by dpo@shop.example` |
| List those records first and erase nothing | `omega memory erase --user alice --org-id shop --dry-run` |
| Re-check the receipt folder against the store later, for example after a restart; exit 3 when a receipt fails ([Erase a user's records](../../memory/cli.md#erase-a-users-records)) | `omega memory erase --verify-receipts --receipt-dir .omega/erase-receipts` |
| Erase what a user stored through an `omega chat` project: `--user` matches `ownerId` only, and chat stores the project as `workspaceId` with no owner | `omega memory erase --workspace-id <project> --sessions <a,b> --store .omega/chat-memory.json` |
| Erase the same project's memory blocks with its records, one receipt per block (`--blocks`) | `omega memory erase --workspace-id <project> --blocks --store .omega/chat-memory.json` |
| Erase the saved chat sessions of a user of `omega chat --user <id>` with the user's records, one receipt per session (`--transcripts`; the sessions are in `.omega/chat-sessions.json` unless `--session-store` names another store) | `omega memory erase --user dana --transcripts --store .omega/chat-memory.json` |
| Erase a chat project's records, blocks and saved sessions as one request; the last line reads `not erased here: nothing` | `omega memory erase --workspace-id <project> --blocks --transcripts --store .omega/chat-memory.json` |
| Erase one block by label, with its receipt (exit 3 when it reads `verified=false`) | `omega memory block delete --label <label> --workspace-id <project> --store .omega/chat-memory.json` |

A receipt with an `auditVerificationReason` names [what to run next](../../memory/erase-guard.md#when-a-receipt-reads-verified-false).

<details><summary>Source</summary>

The CLI calls `verifiablyDeleteMemory` for `--verify` and `--erase` (`packages/cli/src/memory-command.ts:737-781`). What each option leaves behind, and how the receipt reports it: `packages/memory/src/memory-deletion.ts:28-45`, `packages/memory/src/memory-deletion.ts:148-195`.

</details>

## Related

<!-- cards -->
- [Erasure and retention](../../memory/erasure-and-retention.md): every option of `verifiablyDeleteMemory`, `redactContent`, and retention policies.
- [Cookbook 30: GDPR erasure](../../../../examples/cookbook/30-gdpr-erasure/README.md): an assistant that forgets a customer, with a review step and the CLI.
- [Isolate tenants](isolate-tenants.md): offboard a whole organization.
- [`omega memory` flags: `delete`](../../memory/cli-options.md#delete): every flag of an erasure from the command line.
<!-- /cards -->
