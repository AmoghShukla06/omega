# Move memory between backends
<!-- page: type=how-to status=ready backed-by=examples/cookbook/34-portable-memory-and-byo-backend applies-to=sdk -->

Move a team's memory out of one store and into another, and prove on the way that nothing changed and that the new store recalls the same answers.

## When to use

- **You are switching memory stores,** such as to a backend you wrote ([steps](#steps)).
- **You must prove nothing changed** on the way ([Verify and import](#verify-and-import)).
- **Your own backend must pass the same tests** as the built-in ones ([Prove the backend with the conformance kit](#prove-the-backend-with-the-conformance-kit)).

## When not to use

- **You only want another built-in store.** Change the store you pass ([Stores](../../memory/stores.md)).
- **You copy a few records** ([Copy records between stores](#copy-records-between-stores)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Portability](../../memory/portability.md) first. It documents the bundle format, every export option and every violation code.
- No API key. Only the recipe's last step, not shown here, runs a scripted agent.

## Steps

<!-- steps -->
### Export a sealed bundle

`exportPortableMemoryBundleFromStore` hash-chains every record, with the store's operation log, and seals the lot. Recall probes record what the source returned for each query, in order. `exporterId` names who exported it in the manifest ([`ExportPortableMemoryOptions`](../../memory/portability.md#exportportablememoryoptions)). Keep `seal.bundleHash` where the bundle cannot change it: the seal has no key, so it proves the bundle intact, not who made it.

<!-- include: examples/cookbook/34-portable-memory-and-byo-backend/index.mjs#L15-L56 -->
```js
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createForgeEmbedder, runAgent, tool } from "@omega/core";
import {
  InMemoryMemoryStore,
  aggregate,
  aggregateByType,
  captureMemoryRecallProbes,
  exportPortableMemoryBundleFromStore,
  holdoutDataset,
  importPortableMemoryBundle,
  ingestCorpus,
  memoryStoreRanker,
  parsePortableMemoryBundle,
  runMemoryStoreConformance,
  runRetrieval,
  seedMemoryStoreExact,
  serializePortableMemoryBundle,
  verifyPortableMemoryRecall
} from "@omega/memory";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted, toolOutputs } from "@omega/core/testing";

// 1. The memory to move, and the questions it must still answer afterwards.
export async function seedSource(store) {
  await store.put({ scope: "org", orgId: "acme", content: "Invoices above 50000 USD need two approvers.", tags: ["policy"], importance: 0.9 });
  await store.put({ scope: "org", orgId: "acme", content: "The quarter closes on the 3rd business day.", tags: ["policy"], importance: 0.7 });
  await store.put({ scope: "workspace", workspaceId: "finance", content: "Northwind invoices arrive on the 1st of each month.", tags: [], importance: 0.5 });
}
export const PROBE_QUERIES = [
  { text: "invoice approvers", scopes: ["org"], orgId: "acme" },
  { text: "Northwind invoices", scopes: ["workspace"], workspaceId: "finance" }
];

// 2. Export. The bundle hash-chains every record (and the store's operation log) and seals the lot.
//    Recall probes record what the source returned for each query, in order. Keep seal.bundleHash
//    somewhere the bundle cannot change it: the seal has no key, so it proves integrity, not origin.
export async function exportBundle(source) {
  const recallProbes = await captureMemoryRecallProbes(source, PROBE_QUERIES);
  const bundle = await exportPortableMemoryBundleFromStore(source, { exporterId: "ops@acme", recallProbes });
  return { text: serializePortableMemoryBundle(bundle), pinnedHash: bundle.seal.bundleHash, bundle };
}
```

### Write your backend

A `MemoryStore` is four methods: `put`, `search`, `list` and `delete`. This one appends every write to a JSONL file and ranks with `InMemoryMemoryStore`. Its `restoreSnapshot` lets the conformance kit seed records with their ids and timestamps.

<!-- include: examples/cookbook/34-portable-memory-and-byo-backend/index.mjs#L58-L108 -->
```js
// 3. Your backend. A MemoryStore is four methods: put, search, list, delete. This one persists every
//    write to a JSONL file (put your database here) and ranks with InMemoryMemoryStore, so recall
//    follows the reference law. restoreSnapshot lets the conformance kit seed exact records.
export class JsonlMemoryStore {
  #file;
  #index;

  constructor(file, legs = {}) {
    this.#file = file;
    this.#index = new InMemoryMemoryStore(legs);
  }

  static async open(file, legs = {}, orgId = undefined) {
    const store = new this(file, legs); // `this`, so a subclass opens as itself
    const rows = new Map();
    for (const line of existsSync(file) ? readFileSync(file, "utf8").split("\n") : []) {
      if (line === "") continue;
      const op = JSON.parse(line);
      if (op.put !== undefined) rows.set(op.put.id, op.put);
      else rows.delete(op.delete);
    }
    // Rebuild the index with the stored ids and timestamps intact (put would mint new ones); orgId is the organization reopening it.
    if (rows.size > 0) await store.#index.restoreSnapshot({ ...(await store.#index.exportSnapshot()), records: [...rows.values()] }, { allowFingerprintMismatch: true, ...(orgId === undefined ? {} : { orgId }) });
    return store;
  }

  async put(input, options) {
    const record = await this.#index.put(input, options);
    appendFileSync(this.#file, `${JSON.stringify({ put: record })}\n`);
    return record;
  }

  async delete(id, options) {
    const removed = await this.#index.delete(id, options);
    if (removed) appendFileSync(this.#file, `${JSON.stringify({ delete: id })}\n`);
    return removed;
  }

  search(query) {
    return this.#index.search(query);
  }

  list(scope, options) {
    return this.#index.list(scope, options);
  }

  async restoreSnapshot(bundle) {
    writeFileSync(this.#file, bundle.records.map((record) => `${JSON.stringify({ put: record })}\n`).join(""));
    return this.#index.restoreSnapshot(bundle);
  }
}
```

### Prove the backend with the conformance kit

`runMemoryStoreConformance` seeds the same records into your store and into a reference `InMemoryMemoryStore`, runs the same queries on both, and demands identical results. It also checks that tenants cannot see each other's records. `legs: "options"` makes the kit hand your store its retrieval legs: the deterministic `createForgeEmbedder()`, and the lexical and graph legs. See [`MemoryStoreConformanceSubject`](../../memory/portability.md#memorystoreconformancesubject).

<!-- include: examples/cookbook/34-portable-memory-and-byo-backend/index.mjs#L117-L134 -->
```js
// 4. Prove the backend. The kit seeds the same records into your store and into a reference
//    InMemoryMemoryStore, runs the same queries with every retrieval leg on, and demands byte-identical
//    results; it also checks that perturbed inputs change the output and that tenants cannot leak.
export async function proveBackend(dir, StoreClass = JsonlMemoryStore) {
  let opened = 0;
  return runMemoryStoreConformance(
    {
      name: StoreClass.name,
      legs: "options",
      create: async (legs, bundle) => {
        const store = await StoreClass.open(join(dir, `${StoreClass.name}-kit-${(opened += 1)}.jsonl`), legs);
        await seedMemoryStoreExact(store, bundle);
        return store;
      }
    },
    { embedder: createForgeEmbedder(), lexical: true, graph: true }
  );
}
```

### Verify and import

Check the pinned hash first. `parsePortableMemoryBundle` verifies the chain offline, `importPortableMemoryBundle` refuses a bundle that does not verify, and `verifyPortableMemoryRecall` replays the probes against the destination.

<!-- include: examples/cookbook/34-portable-memory-and-byo-backend/index.mjs#L136-L144 -->
```js
// 5. Move. The pinned hash is checked first; parsing verifies the chain offline; import refuses an
//    unverified bundle outright; the recall probes are replayed against the destination.
export async function moveInto(text, destination, pinnedHash) {
  const { bundle, verification } = parsePortableMemoryBundle(text);
  if (bundle === undefined) return { verification, imported: 0, refused: true };
  if (bundle.seal.bundleHash !== pinnedHash) return { verification, imported: 0, refused: true, reason: "bundle hash does not match the pinned hash" };
  const result = await importPortableMemoryBundle(bundle, destination);
  return { ...result, recall: await verifyPortableMemoryRecall(bundle, destination) };
}
```
<!-- /steps -->

<details><summary>Source</summary>

The export reads every record with `store.list()` and the operation log when the store has one (`packages/memory/src/memory-portability.ts:278-297`). The seal is an unkeyed SHA-256 over the canonical JSON (`packages/memory/src/memory-portability.ts:256-276`, `packages/memory/src/event-log/hash-chain.ts:73-75`). Import verifies first, refuses on any violation, and, into a store without `importPortableState` such as this one, puts each record without its id and timestamps (`packages/memory/src/memory-portability-transfer.ts:127-203`). The probes are compared by content in rank order (`packages/memory/src/memory-portability-transfer.ts:265-292`). The manifest records `exporterId` (`packages/memory/src/memory-portability.ts:246-248`). A `legs: "options"` subject is created with the reference's legs, graph and lexical on by default (`packages/memory/src/memory-store-conformance.ts:393-397`, `packages/memory/src/memory-store-conformance.ts:457`), and `createForgeEmbedder` has no randomness (`packages/core/src/runtime-tool-forge.ts:289-314`). The kit passes a store only when every compared arm is identical and a cross-tenant sweep finds no leak (`packages/memory/src/memory-store-conformance.ts:30-39`).

</details>

## Check that it works

<!-- verified-by: examples/cookbook/34-portable-memory-and-byo-backend/index.test.mjs -->
```bash
node examples/cookbook/34-portable-memory-and-byo-backend/index.mjs
```

```text title="Example output (yours will differ: the hash)"
exported 3 records, 2 recall probes; pinned hash 342288437a41…
tampered copy: refused=true, imported 0: content_hash_mismatch, entry_hash_mismatch, bundle_hash_mismatch
conformance JsonlMemoryStore: PASS, canary fired: true
conformance TopThreeStore: FAIL, canary fired: true (arm base expected identical and observed different; arm gist expected identical and observed different)
moved: imported 3; recall probes matched 2/2; after reopen ok=true
held-out recall@5: default 0.714, graph 0.714, graph + hybrid 1.000
agent: Policy: Invoices above 50000 USD need two approvers.
```

A copy with one amount changed is refused whole, naming what was altered. The kit passes the JSONL store and fails `TopThreeStore`, a recipe variant whose search stops at three results. The real move imports three records, and both probes recall the same contents in the same order, before and after the file is reopened. The recipe then measures retrieval and runs an agent on the new store.

## Variations

### Switch backends without changing code

Write your code against the `MemoryStore` type, and choose the store in one place at start-up. An agent takes any store as `memory`. Results are the same across stores only for stores that pass the conformance kit: see [The conformance kit](../../integrations/memory/custom-backend.md#the-conformance-kit).

### Copy records between stores

An import into a store without `importPortableState`, like the one above, assigns new ids and timestamps. `InMemoryMemoryStore` and `FileMemoryStore` keep the timestamps, and keep the ids too with `importPortableMemoryBundle(bundle, store, { preserveIds: true })` ([Portability](../../memory/portability.md#importing)). To keep them in another store, copy with `seedMemoryStoreExact`, which uses the destination's `putExact` or `restoreSnapshot`:

<!-- include: examples/docs/how-to/memory/hme2/copy-records.ts#L3-L13 -->
```ts
import {
  InMemoryMemoryStore,
  seedMemoryStoreExact,
  type MemoryConnector,
  type MemoryStore
} from "@omega/memory";

export async function copyRecords(source: MemoryConnector, destination: MemoryStore) {
  const snapshot = await source.exportSnapshot(); // (1)
  await seedMemoryStoreExact(destination, snapshot); // (2)
}
```

<!-- annotations -->
1. `exportSnapshot` exists on `InMemoryMemoryStore` and `FileMemoryStore`.
2. With `putExact`, which every store in [Memory backends](../../integrations/memory/index.md) has, each record is added as is. `InMemoryMemoryStore`, `FileMemoryStore` and the core `SqliteMemoryStore` have only `restoreSnapshot`, which replaces the destination's contents. With neither, it throws.

### Sealed export and import

A bundle is also an offline backup. `verifyPortableMemoryBundle` checks one with no store, no network and no key, and reports every violation it finds. To move one tenant rather than the whole store, select its records yourself and seal them with `exportPortableMemoryBundle`.

<details><summary>Source</summary>

`seedMemoryStoreExact` is `packages/memory/src/memory-store-conformance.ts:136-155`. `InMemoryMemoryStore` and `FileMemoryStore` implement snapshots (`packages/memory/src/stores/memory.ts:2988-2992`), a restore replaces the store's whole contents (`packages/memory/src/stores/memory.ts:2954-2956`), the core `SqliteMemoryStore` restores by deleting every row first and defines no `putExact` (`packages/core/src/sqlite.ts:666-707`), and each backend store defines `putExact`, as in `packages/memory/src/backends/memory-pgvector.ts:339`. The offline verifier is `packages/memory/src/memory-portability.ts:299-305`, and `exportPortableMemoryBundle` seals any records you pass (`packages/memory/src/memory-portability.ts:220-224`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `exportPortableMemoryBundleFromStore` takes no scope filter: a bundle carries every record of every tenant in the store.
> - Into a store without `importPortableState`, import assigns new ids and timestamps, and only the bi-temporal pointers are rewritten: other ids inside imported records still point at the source's. Use the result's `idMap` for them. See [Portability](../../memory/portability.md#importing).
> - A bundle keeps what the store held at export time, including content erased later. See [known issues](../../help/known-issues.md#erasure-stops-at-the-store).
> - The conformance kit compares ranking on its own small corpus. It does not test concurrent writers, restarts or large stores.

## If something goes wrong

- `refused: true` on import: the bundle does not verify. `verification.violations` names each problem: see [Verification and violation codes](../../memory/portability.md#verification-and-violation-codes).
- A probe does not match after the move: the new store ranks differently. Run the conformance kit on it. See [How it behaves under failure](../../memory/portability.md#how-it-behaves-under-failure).
- [Memory troubleshooting](../../help/troubleshooting/memory.md): errors from the stores.

## Related

<!-- cards -->
- [Cookbook 34: Portable memory and your own backend](../../../../examples/cookbook/34-portable-memory-and-byo-backend/README.md): the recipe these steps come from.
- [Portability](../../memory/portability.md): the bundle format, export options and violation codes.
- [Custom backend](../../integrations/memory/custom-backend.md): write a store, and hold it to the conformance kit.
- [Memory operations](../../deploy/memory-operations.md): backups, migrations and retention in production.
<!-- /cards -->
