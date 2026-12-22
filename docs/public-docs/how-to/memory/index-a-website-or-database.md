# Index a website or database
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/memory/hme1/index-a-website-or-database.ts evidence=ci applies-to=sdk -->

Keep a website and a database table in one tenant's memory, so search and agent recall can answer from them and cite the page or row.

## When to use

- **Your docs site should answer questions** ([Crawl the website into memory](#crawl-the-website-into-memory)).
- **A database table is the source of truth** ([Sync rows from a database](#sync-rows-from-a-database)).
- **Every answer must cite the page or row** ([Search and cite the source](#search-and-cite-the-source)).

## When not to use

- **The sources are files** ([Answer questions over documents](answer-questions-over-documents.md)).
- **The agent should query the database live.** Give it a SQL tool instead ([SQL analyst](../../tutorials/sql-analyst.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root. The database step uses Node's built-in `node:sqlite` module. Nothing here calls a model, so you need no API key.
- Read [Ingestion](../../memory/ingestion.md), in particular [Live sources: databases and crawlers](../../memory/ingestion.md#live-sources-databases-and-crawlers).
- The example crawls a small site that its check script serves on `127.0.0.1`, so no request leaves your machine.

## Steps

<!-- steps -->
### Crawl the website into memory

`crawlPuller` crawls from the seed URL, and `ingestMemoryFeed` writes each page under the tenant you name. The crawler honours `robots.txt`, stays on the seed's host, skips anything that is not HTML, and removes text repeated across pages.

<!-- include: examples/docs/how-to/memory/hme1/index-a-website-or-database.ts#L3-L22 -->
```ts
import { DatabaseSync } from "node:sqlite";
import {
  crawlPuller,
  databasePuller,
  httpCrawlFetch,
  InMemoryMemoryStore,
  ingestMemoryFeed,
  nodeSqliteClient,
  type MemoryStore
} from "@omega/memory";

const ACME = { scope: "org", orgId: "acme" } as const;

export async function syncWebsite(store: MemoryStore, seed: string) {
  const puller = crawlPuller({ seeds: [seed], fetch: httpCrawlFetch({ allowPrivateNetwork: true }) }); // (1)
  const receipt = await ingestMemoryFeed(puller, {
    feedId: "acme-site", binding: ACME, actor: "nightly-crawler" // (2)
  }, { store });
  return { receipt, log: puller.log() };
}
```

<!-- annotations -->
1. The real HTTP transport. `maxPages` defaults to 50, `maxDepth` to 2 and `delayMs` to 200.
2. Checked before the first request. A page cannot name a tenant.

<details><summary>Source</summary>

Scope, `robots.txt` and content-type decisions: `packages/memory/src/ingest/connector-crawl.ts:248-285`. With no `allowHosts`, the scope is the seeds' hosts: `packages/memory/src/ingest/crawl-policy.ts:251-254`. The defaults: `packages/memory/src/ingest/connector-crawl.ts:117-120`. Cross-page template removal: `packages/memory/src/ingest/connector-crawl.ts:359-385`, `packages/memory/src/ingest/crawl-boilerplate.ts:128-158`. The binding check before the pull: `packages/memory/src/ingest/source-pull.ts:199-218`.

</details>

### Sync rows from a database

`databasePuller` runs your queries, and each row becomes one record of `column: value` lines. Join in the SQL, so one row holds one whole fact. `nodeSqliteClient` adapts Node's SQLite. For another database, write a `MemoryDatabaseClient` with a `dialect` and a `query(sql, params)` method.

<!-- include: examples/docs/how-to/memory/hme1/index-a-website-or-database.ts#L24-L35 -->
```ts
export async function syncDatabase(store: MemoryStore, db: DatabaseSync) {
  const puller = databasePuller({
    client: nodeSqliteClient(db, "erp"),
    queries: [{
      name: "erp.supplier_contracts",
      sql: `select s.id as supplier_id, s.name as supplier, c.owner, c.renews_on
            from suppliers s join contracts c on c.supplier_id = s.id`, // (1)
      keyColumns: ["supplier_id"] // (2)
    }]
  });
  return ingestMemoryFeed(puller, { feedId: "erp", binding: ACME, actor: "erp-sync" }, { store });
}
```

<!-- annotations -->
1. Arbitrary SQL: two tables, one record per supplier.
2. The row's citation key, stable when rows are reordered.

<details><summary>Source</summary>

One query is one document: `packages/memory/src/ingest/puller-database.ts:47-85`. The key and the rendered row: `packages/memory/src/ingest/connector-database.ts:190-200`, `packages/memory/src/ingest/connector-database.ts:249-271`. The adapter and the client interface: `packages/memory/src/ingest/puller-database.ts:105-118`, `packages/memory/src/ingest/connector-database.ts:98-108`.

</details>

### Search and cite the source

Every record carries `metadata.ingest`: the `sourceUri` of the page or query, and for a row, a `sourceUnit` whose `key` is the key columns' values. Search as usual, with the tenant's id, and read the citation off the hit.

<!-- include: examples/docs/how-to/memory/hme1/index-a-website-or-database.ts#L37-L44 -->
```ts
export async function cite(store: MemoryStore, text: string) {
  const [hit] = await store.search({ text, scopes: ["org"], orgId: "acme", limit: 1 });
  const ingest = hit?.record.metadata?.ingest as {
    sourceUri: string; sourceUnit?: { key?: string }
  };
  const row = ingest.sourceUnit?.key !== undefined ? `, row ${ingest.sourceUnit.key}` : "";
  return `${hit?.record.content.replaceAll("\n", "; ")} <- ${ingest.sourceUri}${row}`; // (1)
}
```

<!-- annotations -->
1. A database source reads `<dialect>://<database>/<query name>`.

<details><summary>Source</summary>

The source URI of a query: `packages/memory/src/ingest/connector-database.ts:354-357`. What each chunk's `metadata.ingest` holds: `packages/memory/src/ingest/pipeline.ts:463-498`.

</details>
<!-- /steps -->

## Check that it works

The check script serves the site on loopback and runs the three steps:

<!-- verified-by: examples/docs/how-to/memory/hme1/index-a-website-or-database.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/memory/hme1/index-a-website-or-database-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/memory/hme1/index-a-website-or-database-check.ts -->
```text
website: 3 pages, 3 records
  skipped /internal/roadmap.html: robots.txt disallows it for "*"
  skipped /catalog.pdf: content type application/pdf is not HTML
  skipped https://social.example/acme: outside the declared crawl scope
  removed from 3 pages: Questions about an order? Call the sales desk on 800 555 0100, weekdays 9 to 5.
database: 1 query, 2 records
Unopened paper can be returned within 30 days for a full refund. <- /returns.html
supplier_id: S-100; supplier: Tejo Pulp; owner: Dana Reyes; renews_on: 2027-03-31 <- sqlite://erp/erp.supplier_contracts, row supplier_id=S-100
```

Three pages were kept. The crawl log says why each other link was skipped, and which line it removed from every page. The two supplier rows became two records. Each search hit names its page or its row.

Run the same two syncs again on a schedule. A page is stored as document `acme-site::<url>` and a query as `erp::<name>`, so a re-sync replaces them instead of adding copies. An agent whose memory policy recalls the `org` scope finds these records when its run carries `orgId: "acme"`: see [Answer questions over documents](answer-questions-over-documents.md).

<details><summary>Source</summary>

The document id: `packages/memory/src/ingest/source-pull.ts:176-178`. Replacement is keyed on the document id and the whole tenancy: `packages/memory/src/ingest/pipeline.ts:312-319`.

</details>

## Variations

- Preview a crawl with `crawlSite(options)`: it fetches and decides exactly like `crawlPuller`, and writes nothing. See [`crawlSite`](../../memory/ingestion.md#crawlsite).
- Ingest one file you already have, rather than a live source, with `ingestMemorySource`, which picks one of `defaultMemoryConnectors()`: see [Answer questions over documents](answer-questions-over-documents.md). Text you already hold goes to `ingestMemoryDocument` instead.
- To see how a document will split before you store it, call `chunkMemoryDocument`, which picks a chunker by format, or a chunker directly, such as `chunkProseDocument` for plain text. See [Chunkers](../../memory/ingestion.md#chunkers).

<details><summary>Source</summary>

`crawlPuller` runs `crawlSite` and then parses the pages it kept: `packages/memory/src/ingest/connector-crawl.ts:359-370`. `ingestMemoryDocument` chunks text it is handed: `packages/memory/src/ingest/pipeline.ts:184-196`. `chunkMemoryDocument` detects the format and routes to its chunker: `packages/memory/src/ingest/chunk-dispatch.ts:85-88`. The prose chunker takes plain text and Markdown: `packages/memory/src/ingest/chunk.ts:75-83`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - A re-sync replaces the pages it fetches and keeps the ones it does not find on this pass, so a page removed from the site stays in memory unless you delete it. A query is one document, so deleted rows do leave with the next sync.
> - The crawler runs no JavaScript. A site that renders its text in the browser yields little or nothing.
> - Replacing a page or a query deletes the old records and scrubs their text from the operation log of a store with `redactMemoryOperations` (`InMemoryMemoryStore`, `FileMemoryStore`). Another store's log keeps it.
> - One sync writes at most 500 documents and one crawl stops at `maxPages`, 50 by default, unless you raise `maxDocuments` and `maxPages`. The receipt warns when the feed stops at its cap.

<details><summary>Source</summary>

`packages/memory/src/ingest/connector-crawl.ts:19-22`, `packages/memory/src/ingest/connector-crawl.ts:117-118`, `packages/memory/src/ingest/source-pull.ts:128`, `packages/memory/src/ingest/source-pull.ts:218-222`, `packages/memory/src/ingest/source-pull.ts:280-285`.

</details>

## If something goes wrong

- `Document "acme-site" is org-scoped but carries no orgId.`: the binding lacks the id its scope needs, and the crawl did not start. See [Ingestion: how it behaves under failure](../../memory/ingestion.md#how-it-behaves-under-failure).
- A page you wanted is in the log's `skipped` list: the reason names the rule. `robots.txt` and the host scope are options of the crawl; see [`MemoryCrawlOptions`](../../memory/ingestion-options.md#memorycrawloptions).
- The receipt's `ok` is `false`: read `documents[].error` for each page or query that failed. The rest of the feed was still written.

<details><summary>Source</summary>

The binding error: `packages/memory/src/ingest/pipeline.ts:144-153`. Per-document failures: `packages/memory/src/ingest/source-pull.ts:273-283`.

</details>

## Related

<!-- cards -->
- [Ingestion](../../memory/ingestion.md): connectors, chunkers, feeds, crawlers and database pullers, with every option.
- [Cookbook 27: website and database knowledge](../../../../examples/cookbook/27-website-and-database-knowledge/README.md): the same two sources, answered by an agent with citations.
- [Isolate tenants](isolate-tenants.md): what the binding means at recall time.
- [Ingestion options: `MemoryCrawlOptions`](../../memory/ingestion-options.md#memorycrawloptions): every crawl option, then the feed and the database puller.
<!-- /cards -->
