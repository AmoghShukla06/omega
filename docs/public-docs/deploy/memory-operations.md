# Operate memory stores
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/memory-operations applies-to=cli,sdk -->

Back up, check, restore, prune and consolidate the files that hold agent memory, and know what a crash, a restart or a growing store costs them.

## When to use

- **Nightly backups.** Export a snapshot and keep its hash ([Back up a record store](#back-up-a-record-store)).
- **Proof of no edits.** Record the log's head ([Record the event log's head](#record-the-event-logs-head)).
- **A growing store.** Prune and consolidate on a schedule ([Prune and consolidate](memory-operations-recovery.md#prune-and-consolidate-on-a-schedule)).
- **After a crash.** See [What a crash leaves behind](memory-operations-recovery.md#what-a-crash-leaves-behind).

## When not to use

- **Moving memory to another backend.** Use a [portable bundle](../memory/portability.md) ([Move memory between backends](../how-to/memory/move-memory-between-backends.md)).
- **Erasing one person's data.** See [Erasure and retention](../memory/erasure-and-retention.md).
- **A database store.** Use its own backup tools ([Stores](../memory/stores.md)).

## Before you start

- A built checkout. On this page `omega` is `node packages/cli/dist/index.js` ([Installation](../get-started/installation.md)).
- Know which store your agents write: a record store such as `FileMemoryStore`, or an event log. [Memory concepts](../memory/concepts.md#two-memory-systems-record-store-and-event-log) explains the two.

## Steps

<!-- steps -->
### List the files to back up

| File | Written by | Safe to copy while in use |
| --- | --- | --- |
| `.omega/memory.json` | `omega memory`, its default `--store` | Yes: each write replaces the whole file with one rename, so a copy holds one complete version |
| `.omega/chat-memory.json` | `omega chat` | Yes, for the same reason |
| `.omega/memory-consolidation-receipts.json`, `.omega/memory-consolidation-rollbacks.json` | `omega memory consolidation cycle`, `receipt` and `rollback` | Yes, for the same reason |
| An event log's `.jsonl` file | `createMemoryEventLog({ filePath })` | Yes: it is only appended to, and a copy that ends inside a line loses that line when it is opened |
| `<log>.vectors.jsonl` | the event log's embedding cache | Optional: it is rebuilt from the embedder |
| A SQLite database (`SqliteMemoryStore`, the SQLite event store) | the store | Use SQLite's online backup, or stop the writer and copy the database with its `-wal` and `-shm` files |
| `<store>.lock`, `<store>.*.tmp` | a write in progress | No: leave them out |

`omega memory` and `omega chat` keep separate files, so pass `--store` on every command.

A sealed store (the default) also needs its key. Copy `<store>.key` apart from the store, or run `omega memory key export --store <file>` and keep the output in a secret store: it writes to stdout only, and it is refused for a store the key does not open. Treat that output as a secret. A keyfile beside the store protects only against that file leaking alone, so a deployment should give the key through the `key` option or `OMEGA_MEMORY_FILE_KEY` from a secret store.

### Back up a record store

Export a snapshot bundle and record its SHA-256 beside it. A restore refuses a bundle that does not match its fingerprint, but anyone who can edit the bundle can recompute that, so the hash kept beside it proves a backup is the one you made:

<!-- verified-by: examples/docs/deploy/memory-operations/drill.test.ts -->
```bash
omega memory snapshot export --out backups/nightly.json --label nightly
shasum -a 256 backups/nightly.json > backups/nightly.json.sha256
```

Copy both files off the machine.

### Record the event log's head

`verifyChain()` proves that a log's events are consistent. It cannot see events cut off the end, or a file rewritten with every hash recomputed. Record the newest event's position and hash where the log's host cannot write, and check against it:

<!-- include: examples/docs/deploy/memory-operations/chain-head.ts#L1-L29 -->
```ts
// Anchor an event log's hash chain outside the log. `verifyChain()` proves the events that loaded
// are consistent; a head recorded elsewhere also proves that none were cut off or rewritten.
import { createMemoryEventLog, createMemoryScopeRef, type MemoryEventLog } from "@omega/memory";

export interface ChainHead {
  readonly seq: number;
  readonly eventHash: string;
}

/** The newest event's position and hash. Store it where the log's host cannot write. */
export function chainHead(log: MemoryEventLog): ChainHead {
  const last = log.list().at(-1);
  if (last === undefined) throw new Error("The log is empty.");
  return { seq: last.seq, eventHash: last.eventHash };
}

/** Check a log against a head recorded earlier: consistent, and still holding that event. */
export function checkAgainstHead(log: MemoryEventLog, head: ChainHead): string {
  const chain = log.verifyChain(); // (1)
  if (!chain.ok) return `chain broken at seq ${chain.brokenAtSeq} (${chain.reason})`;
  const event = log.list().find((candidate) => candidate.seq === head.seq);
  if (event === undefined) {
    return `seq ${head.seq} is missing: events were cut off the end`; // (2)
  }
  if (event.eventHash !== head.eventHash) {
    return `seq ${head.seq} has another hash: history was rewritten`; // (3)
  }
  return `ok: ${chain.checkedEvents} events, complete up to seq ${head.seq}`;
}
```

<!-- annotations -->
1. An edited, removed or inserted event breaks the chain here.
2. The recorded head is gone: the tail was lost.
3. The head has a new hash: the history before it was rewritten.
<!-- /steps -->

For restore steps, scheduled pruning and consolidation (`applyRetentionPolicy`, `runConsolidationCycle`), durability tables and crash verification, see [Memory restore, maintenance and crash recovery](memory-operations-recovery.md).

## Check that it works

The drill backs up a store with the commands above, empties it, checks the backup and restores it:

<!-- verified-by: examples/docs/deploy/memory-operations/drill.test.ts -->
```bash
node --import tsx examples/docs/deploy/memory-operations/drill.ts
```

<!-- output-of: node --import tsx examples/docs/deploy/memory-operations/drill.ts -->
```console
$ omega memory put --content "Vendor invoices are net-45." --importance 0.8 --workspace-id acme
memory mem_1 stored (workspace) source=user gate=admitted at=<time>

$ omega memory put --content "Deploys need two approvals." --importance 0.8 --workspace-id acme
memory mem_2 stored (workspace) source=user gate=admitted at=<time>

$ omega memory snapshot export --out backups/nightly.json --label nightly
snapshot bundle memb_1 exported to backups/nightly.json

$ shasum -a 256 backups/nightly.json > backups/nightly.json.sha256

$ : > .omega/memory.json

$ omega memory list
Listing records of ALL tenants (no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id given).

$ shasum -a 256 -c backups/nightly.json.sha256
backups/nightly.json: OK

$ rm -f .omega/memory.json.*.tmp

$ omega memory snapshot restore --bundle backups/nightly.json --replace-operations
snapshot memv_1 restored as memv_2

$ omega memory list
Listing records of ALL tenants (no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id given).
mem_1 workspace Vendor invoices are net-45.
mem_2 workspace Deploys need two approvals.

$ omega memory operations
<time> record.put mem_1
<time> record.put mem_2
<time> snapshot.create memop_1
<time> snapshot.restore memop_2
```

An emptied store reads as a new, empty one (the drill hides its `OMEGA_MEMORY_EMPTY_SEALED_STORE` warning and numbers ids), so the list is empty before the restore. The restored operation log shows both writes. The head check, run against three copies of one event log:

<!-- verified-by: examples/docs/deploy/memory-operations/chain-head.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/memory-operations/chain-head-drill.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/memory-operations/chain-head-drill.ts -->
```text
the log as it is: verifyChain ok; ok: 5 events, complete up to seq 3
the last two lines cut: verifyChain ok; seq 3 is missing: events were cut off the end
an event edited and every hash recomputed: verifyChain ok; seq 3 has another hash: history was rewritten
```

## Configuration

### Sizing

No memory file shrinks, except one with an [`automaticRecordLimit`](../memory/stores.md#bound-the-records-a-chat-writes-automaticrecordlimit), as `omega chat` sets on its own. Deleting half a store's records makes its document larger, and a retention sweep makes a log larger:

<!-- verified-by: examples/docs/deploy/memory-operations/growth.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/memory-operations/growth.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/memory-operations/growth.ts -->
```text
record store, 100 records: 83108 bytes (records 27692 bytes, operation log 50092 bytes)
after deleting 50: 95108 bytes, 50 records, 150 operation-log entries
event log, 6 events: 2958 bytes
after retention removes all 6: 6554 bytes, 12 events (6 tombstones), chain ok: true
```

| What grows | With | Why |
| --- | --- | --- |
| Recall time | The records in the queried scopes | Every record a query admits is scored before the limit applies, however selective the text is |
| A file-store write | The document | Each write rewrites the whole document |
| A file, deletes included | Every write | The operation log keeps every change, except those of the chat turns an `automaticRecordLimit` removed; a log keeps tombstones |
| Process memory, with an embedder | Records × dimensions | In-memory and file stores hold each vector as a `number[]`: 6 KB per record at the default 768 dimensions. Divide your heap limit by 6 KB for the most records whose vectors fit, before the records and their operation log take their share. `node -p "v8.getHeapStatistics().heap_size_limit"` prints the limit; `NODE_OPTIONS=--max-old-space-size=<MB>` raises it |
| Queries after a restart, with a local embedder | Uncached records admitted by each query | In-memory and file stores keep vectors only in the process and fill that cache lazily during search, not at restart. Exact lookups skip embedding |
| The first query after a start, with the BM25 or graph leg | Every record | Those indexes are built in the process, during that query |
| Traffic to pgvector | The records in the queried scopes and tenant | In exact mode each search reads those records, then the admitted vectors; in ANN mode at most `2 * annLimit` indexed records and their nearest vectors, in one statement |
| A search on the core `SqliteMemoryStore` | The rows in the queried scopes | It reads and scores every row in those scopes, with no embedding or graph leg |

To measure recall on your machine, pass the sizes to try:

```text title="Example output (yours will differ)"
$ node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/memory-operations/recall-cost.ts 1000 10000 100000
records  selective query  broad query
   1000           2.0 ms       2.3 ms
  10000          15.4 ms      20.2 ms
 100000         173.1 ms     233.1 ms
```

Split scopes so that each query admits fewer records, and set a time to live on transient facts ([Time to live](../memory/time-and-expiry.md#time-to-live)).

<details><summary>Source</summary>

A search runs every record through the query's admission check, scores each one it admits, and sorts them all before the limit applies (`packages/memory/src/stores/memory.ts:11736-11742`, `packages/memory/src/stores/memory.ts:12285`). The embedding index is an in-process `Map<string, number[]>` on each store (`packages/memory/src/stores/memory.ts:2853`, `packages/memory/src/stores/memory.ts:3463`), and the default dimension is 768 (`packages/core/src/vertex-embedder.ts:72`). Searches pass only admitted records to the embedding path (`packages/memory/src/stores/memory.ts:2966-2974`, `packages/memory/src/stores/memory.ts:3643-3652`), which embeds cache misses lazily and skips exact lookups (`packages/memory/src/stores/memory.ts:435-479`); the optional gist leg also skips exact lookups (`packages/memory/src/stores/memory.ts:472-488`). The BM25 and graph indexes take in every record they have not seen during a search (`packages/memory/src/memory-lexical-recall.ts:239-261`, `packages/memory/src/memory-graph-recall.ts:187-209`). pgvector's search reads only the rows the query may see: the admissible rows in exact mode, or the ANN candidates in ANN mode (`packages/memory/src/backends/memory-pgvector.ts:458-482`, `packages/memory/src/backends/memory-pgvector.ts:647-664`). The core SQLite store selects the rows in the scopes that pass its SQL tenant and kind filters, and scores them with no embedding or graph leg, and with a BM25 leg only when the store is opened with `lexical` (`packages/core/src/sqlite.ts:290-303`, `packages/core/src/sqlite-memory-legs.ts:59-73`). `recall-cost.test.ts` checks the measuring script.

</details>

## If something goes wrong

| What you see | Why | Do this |
| --- | --- | --- |
| `omega memory list` prints only its `Listing records of ALL tenants` line, but the chat agent remembers | `omega chat` writes `.omega/chat-memory.json`; `omega memory` reads `.omega/memory.json` | Pass `--store .omega/chat-memory.json` |
| `…not a valid sealed envelope…` (`sealed_damaged`) from every `omega memory` command, a restore included | The store file has content that is not a sealed envelope, such as cut-off JSON or another program's JSON file (a store does not read another file's records, and leaves the file as it is). An empty file is not this error: it reads as a new, empty store | Move the file aside (`mv .omega/memory.json .omega/memory.json.damaged`), then [restore a backup](memory-operations-recovery.md#restore-a-record-store) |
| `backups/nightly.json: FAILED` from `shasum -c` | The bundle changed after the backup | Use another backup |
| `Refusing to restore a memory snapshot bundle whose content does not match its fingerprint …` | The bundle was edited or damaged after export | Use another backup, or pass `--allow-fingerprint-mismatch` for a bundle you edited on purpose |
| Every search throws `Temporal envelope protocol must be omega-memory-temporal/v1; refusing to guess at an unknown format.` | A record holds a malformed `metadata.omegaTemporal`, and every search reads it | `omega memory list` still works. Copy the file, stop the writers, and remove that key from the records whose `protocol` is not `omega-memory-temporal/v1` |
| One write took about 10 seconds, the next was fast | A killed writer left its lock, which the next writer breaks at 10 seconds old | Nothing, unless it repeats: then find what keeps crashing |
| `MemoryFileLockError: The memory file lock was broken by another writer … The write did NOT land.` | Another writer broke this write's lock | Retry the write; do not ignore the error |
| `MemoryFileLockError: Timed out after 30000 ms waiting for the memory file lock; refusing to write without it.` | Writers queued for 30 seconds | Fewer writers per file, or more files |
| `EACCES: permission denied, symlink '…' -> '…/memory.json.selection-dispatch.lock'` | The directory is not writable, and the write's dispatch lock is created there first | Fix the directory's permissions |
| A record you edited by hand is missing from `list` and `search` | The store cannot read it. `loadReport().unreadable` names it and the reason, and every write keeps it in the file | Fix the field the reason names, or restore from a backup |
| `MemoryDocumentFormatError: … none of the memory document keys …` | `--store` points at a JSON file that is not a memory store, and a store opened with `encryption: false` refuses to replace it. A default (sealed) store refuses the same file earlier, with `sealed_damaged` (see the row above) | Pass the right `--store` path |
| `MemoryDocumentFormatError: … has a non-array records collection …` | The document's `records`, `blocks`, `links` or `operations` is not a list, as a bad hand edit leaves it; writes refuse to replace it | In a copy, make it a list again, or [restore a backup](memory-operations-recovery.md#restore-a-record-store): a restore replaces a damaged document, but not a foreign file |
| ``MemoryQueryValidationError: A memory query needs `text` as a string`` | The query has no `text` | Send `text` with each query |
| Recall still answers, but ranks worse | A vector source failed, and the search fell back to the in-process leg or to lexical and graph scores | Monitor the vector backend itself, not only recall |

<details><summary>Source</summary>

`examples/docs/deploy/memory-operations/troubleshooting.test.ts` and `drill.test.ts` reproduce the rows from the empty store to the missing `text`; the rows that edit the JSON by hand open the store with `encryption: false`. A sealed store refuses a foreign file as `sealed_damaged`, and a store opened with `encryption: false` refuses it in `packages/memory/src/stores/memory-file-document.ts:56-87`, a collection that is not a list in `packages/memory/src/stores/memory-file-document.ts:92-100` (which a restore replaces: `packages/memory/src/stores/memory.ts:4849-4872`), and a query without `text` in `packages/memory/src/stores/memory-store-guards.ts:23-44`. The lock errors are raised at `packages/memory/src/memory-file-lock.ts:272-319`. The vector-source fallback is `packages/memory/src/memory-vector-capability.ts:231-264`.

</details>

> [!WARNING]
> **Limits.**
> - `omega memory event-log verify <file>` verifies a JSONL event log read-only, and `omega memory event-log repair --store <file>` cuts a failed JSONL or SQLite log back to its last verified event after copying it (a Postgres store needs the library's `repairMemoryEventLog`); no CLI command prunes one, so use the library for that.
> - A log keeps its chain head on the same machine, in `<filePath>.anchor.json` beside a file log or in an anchor table of a SQLite or Postgres store, and checks it on load; for a head outside the log's host, pass `anchorSink` or copy the anchor off the machine. [Event log](../memory/event-log-integrity.md#the-anchor)
> - No memory file shrinks.
> - The store root may be a symlink: the store resolves it once when it opens, and the file lock is taken inside the resolved root. A symlink at the document name or at the lock name is refused. The lock does not follow bind mounts: processes that reach one store through different bind mounts do not share it.
> - If the directory of a record store or an event log is moved or replaced, also by a restored backup, while a process has it open, that process's reads and writes are refused (`MEM_STORE_FILE_REFUSED`) until it opens the store or log again. A process holds at most 64 record store and 64 event log directories open; past that limit a replacement [may go unnoticed](../help/known-issues.md#a-process-with-many-stores-open-may-not-notice-a-replaced-directory). On Linux, writes go through a handle on the directory, so a swap mid-write cannot redirect them. macOS, Windows and Linux without `/proc/self/fd` have none: another store's directory swapped in mid-rename can still lose its file. The write then fails, but that file comes back only from a backup, so do not swap store directories under a running process.

## Related

<!-- cards -->
- [Stores](../memory/stores.md): every store and its options.
- [Event log](../memory/event-log.md): the hash chain, torn tails and `fsync`.
- [Consolidation and snapshots](../memory/consolidation-and-snapshots.md): snapshots, scope bundles and compaction.
- [Erasure and retention](../memory/erasure-and-retention.md): retention policies and what erasure reaches.
<!-- /cards -->
