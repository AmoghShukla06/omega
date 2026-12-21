# Store options
<!-- page: type=reference status=ready evidence=ci applies-to=sdk -->

Reference options for blocks, links, filters and projections on [memory stores](stores.md).

## When to use

Read this page to look up block, link, filter or projection fields on a memory store. Store setup, retrieval legs and `MemoryQuery` are on [Memory stores](stores.md#when-to-use).

## When not to use

[Memory stores](stores.md#when-not-to-use) explains when a simpler thread store fits better.

## `MemoryBlockCreateInput` and `MemoryBlockUpdateInput`

A [memory block](../reference/glossary.md#memory-block) is named text that an agent gets in every run's context, such as a persona or a style guide. `createBlock` takes a `MemoryBlockCreateInput`, and `updateBlock(id, patch)` a `MemoryBlockUpdateInput`.

<!-- fields: MemoryBlockCreateInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `label` | `string` | Yes | — | Short name shown in context packs and projections. |
| `content` | `string` | Yes | — | The block text. Cut to `limit` characters when `limit` is set. |
| `scope` | `"global"` \| `"org"` \| `"workspace"` \| `"agent"` \| `"user"` \| `"session"` | Yes | — | Scope the block belongs to. Block filters and projections select by it. |
| `description` | `string` | No | — | What the block is for. Stored with the block; the runtime does not read it. |
| `namespace` | `string` | No | — | Namespace for grouping blocks. A block filter (and `MemoryPolicy.namespace`) that names a namespace matches only blocks in it. When omitted, the block has no namespace and only filters that name none match it. |
| `ownerId` | `string` | No | — | Owner (user) the block belongs to. A filter naming a different owner excludes it, and agent runs add it to context only for the same `userId`. When omitted, the block is not bound to a user. |
| `workspaceId` | `string` | No | — | Workspace the block belongs to. A filter naming a different workspace excludes it, and agent runs add it to context only for the same `workspaceId`. When omitted, the block is not bound to a workspace. |
| `agentIds` | `string[]` | No | `[]` | Agents the block is attached to. A filter naming an agent matches a block whose list contains it, and matches every block whose list is empty. Duplicates are removed. |
| `tags` | `string[]` | No | — | Tags for filtering; a tag filter matches a block carrying any of its tags. Duplicates are removed. |
| `readOnly` | `boolean` | No | `false` | When `true`, `updateBlock` refuses a patch that changes `content` (other fields can still change). |
| `limit` | `number` | No | — | Maximum content length in characters. Longer content is cut to it on create and on every update. When omitted, content is not cut. |
| `metadata` | `JsonObject` | No | — | Free-form JSON stored with the block. |

<!-- /fields -->

<!-- fields: MemoryBlockUpdateInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `label` | `string` | No | — | New label. |
| `content` | `string` | No | — | New content. Refused on a `readOnly` block unless it equals the current content. Cut to `limit`. |
| `description` | `string` | No | — | New description. |
| `namespace` | `string` | No | — | New namespace. |
| `ownerId` | `string` | No | — | New owner (user) binding. |
| `workspaceId` | `string` | No | — | New workspace binding. |
| `agentIds` | `string[]` | No | — | Replaces the list of attached agents (duplicates removed). |
| `tags` | `string[]` | No | — | Replaces the tags (duplicates removed). |
| `readOnly` | `boolean` | No | — | Turns the content lock on or off. |
| `limit` | `number` | No | — | New maximum content length. The current or new content is cut to it. |
| `metadata` | `JsonObject` | No | — | Replaces the metadata object. |

<!-- /fields -->

- `label`, `content` and `scope` are required on create.
- `description` and `metadata` are stored for you; the runtime does not read them.
- `namespace`, `ownerId`, `workspaceId`, `agentIds` and `tags` decide which blocks a filter returns and which runs get them. An agent run adds a block bound to `ownerId` or `workspaceId` only for the same `userId` or `workspaceId` ([Memory in agents](in-agents.md#sharedblockids-and-namespace)).
- `readOnly` refuses a patch that changes `content`.
- `limit` cuts `content` to that many characters on create and on every update.

A patch changes only the fields it names; an optional field cannot be cleared. Every change adds 1 to `version`, and `attachBlock` and `detachBlock` add or remove one agent id.

<!-- include: examples/docs/memory/stores/options/memory-block-create-input/blocks.ts#L5-L34 -->
```ts
export async function main() {
  const store = new InMemoryMemoryStore();
  const persona = await store.createBlock({
    label: "persona",
    content: "You are the Acme travel desk. Answer in one sentence, always politely.",
    scope: "workspace",
    description: "Tone for every travel agent", // (1)
    namespace: "travel",
    workspaceId: "acme",
    agentIds: ["trip-helper"], // (2)
    tags: ["tone"],
    readOnly: true, // (3)
    limit: 40, // (4)
    metadata: { owner: "travel-team" }
  });

  let refused = "";
  try {
    await store.updateBlock(persona.id, { content: "Be rude." });
  } catch (error) {
    refused = (error as Error).message;
  }
  const retagged = await store.updateBlock(persona.id, {
    tags: ["tone", "reviewed"],
    readOnly: false // (5)
  });
  const attached = await store.attachBlock(persona.id, "billing-helper");
  const forBilling = await store.listBlocks({ agentId: "billing-helper", namespace: "travel" });
  return { persona, refused, retagged, attached, forBilling };
}
```

<!-- annotations -->
1. Stored with the block, not read by the runtime.
2. Only `trip-helper` gets this block.
3. A patch that changes `content` is refused with `Memory block is read-only: <id>`.
4. The content is cut to its first 40 characters.
5. The patch turns the lock off; the version goes from 1 to 2, and attaching `billing-helper` makes it 3.

## `MemoryLinkCreateInput`

A link is a typed edge between two records or blocks, created with `createLink`.

<!-- fields: MemoryLinkCreateInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `sourceId` | `string` | Yes | — | Id of the record or block the link starts from. Not checked for existence. |
| `targetId` | `string` | Yes | — | Id of the record or block the link points to. Not checked for existence. |
| `kind` | `"about"` \| `"supports"` \| `"contradicts"` \| `"updates"` \| `"derived_from"` \| `"part_of"` \| `"next"` \| `"custom"` | Yes | — | What the link means. `contradicts` and `updates` links feed the conflict review (contradictions and supersessions); the other kinds are structure for projections and graph views. |
| `label` | `string` | No | — | Human-readable label for the link. |
| `weight` | `number` | No | `0.7` | Strength of the link, clamped to [0, 1]. A non-finite value is refused. |
| `metadata` | `JsonObject` | No | — | Free-form JSON stored with the link. |

<!-- /fields -->

- `sourceId` and `targetId` are not checked: a link to an id that does not exist is stored.
- `kind` is one of `about`, `supports`, `contradicts`, `updates`, `derived_from`, `part_of`, `next` or `custom`. The `contradicts` and `updates` kinds feed the conflict review of an agent's write gate ([Memory in agents](in-agents-options.md#memorywriteconflictpolicy)). The other kinds are structure for projections.
- `weight` is clamped to between 0 and 1 (default 0.7), and a value that is not a finite number is refused.
- `label` and `metadata` are stored as given.

<!-- include: examples/docs/memory/stores/options/memory-link-create-input/links.ts#L5-L34 -->
```ts
export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (content: string) =>
    store.put({ scope: "global", content, tags: [], importance: 0.5 });
  const early = await put("The office opens at 08:00.");
  const late = await put("The office opens at 09:00.");

  const link = await store.createLink({
    sourceId: late.id,
    targetId: early.id,
    kind: "updates", // (1)
    label: "new opening hours",
    weight: 3, // (2)
    metadata: { ticket: "OPS-12" }
  });
  let refused = "";
  try {
    const ends = { sourceId: late.id, targetId: early.id };
    await store.createLink({ ...ends, kind: "about", weight: NaN }); // (3)
  } catch (error) {
    refused = (error as Error).message;
  }
  const dangling = await store.createLink({
    sourceId: late.id,
    targetId: "mem_x", // (4)
    kind: "about"
  });
  const deleted = await store.deleteLink(dangling.id);
  return { link, refused, deleted, remaining: await store.listLinks() };
}
```

<!-- annotations -->
1. The newer record updates the older one.
2. Stored as 1.
3. Refused: `Refusing to store a memory link the read path would reject (weight must be finite …)`.
4. The target does not exist, and the link is stored anyway. `deleteLink` removes it.

## `MemoryBlockFilter`

The argument of `listBlocks`. Every field is optional, the fields combine, and `listBlocks()` with no filter returns every block.

<!-- fields: MemoryBlockFilter -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `ids` | `string[]` | No | — | Keep only blocks with these ids. |
| `agentId` | `string` | No | — | Drop blocks attached only to other agents. A block attached to no agent is kept. |
| `ownerId` | `string` | No | — | Drop blocks bound to a different owner (user). A block bound to no owner is kept. |
| `workspaceId` | `string` | No | — | Drop blocks bound to a different workspace. A block bound to no workspace is kept. |
| `namespace` | `string` | No | — | Keep only blocks in this namespace. |
| `scope` | `"global"` \| `"org"` \| `"workspace"` \| `"agent"` \| `"user"` \| `"session"` | No | — | Keep only blocks in this scope. |
| `tags` | `string[]` | No | — | Keep only blocks that carry at least one of these tags. An empty list does not filter. |

<!-- /fields -->

- `ids`, `namespace` and `scope` are exact. A filter that names a namespace skips blocks with none, and `ids: []` returns no block.
- `tags` is any-of, like the `tags` of a search.
- `agentId`, `ownerId` and `workspaceId` keep a block that is not bound on that dimension. A block whose `agentIds` is empty is attached to every agent, so any `agentId` returns it.

This is the rule of an admin view, not of a search. `listBlocks({ ownerId: "ada" })` also returns blocks bound to no owner, and leaving `ownerId` out returns every owner's blocks. To list only Ada's own blocks, filter the result on `block.ownerId`. An agent run loads its shared blocks through this filter, then drops every block bound to an owner or workspace the run does not name ([Memory in agents](in-agents.md#sharedblockids-and-namespace)).

<!-- include: examples/docs/memory/stores/options/memory-block-filter/filters.ts#L11-L44 -->
```ts
  const persona = await store.createBlock({
    label: "persona",
    content: "Answer as the Acme travel desk.",
    scope: "workspace",
    workspaceId: "acme",
    namespace: "travel",
    agentIds: ["trip-helper"],
    tags: ["tone"]
  });
  const note = (label: string, content: string, rest: Partial<MemoryBlockCreateInput>) =>
    store.createBlock({ label, content, scope: "global", ...rest });
  await note("glossary", "PNR means booking reference.", { namespace: "travel", tags: ["terms"] });
  await note("ada", "Ada flies economy.", { scope: "user", ownerId: "ada", namespace: "travel" });
  await note("bob", "Bob flies business.", { scope: "user", ownerId: "bob" }); // (1)
  await note("invoices", "Quote amounts in EUR.", {
    scope: "workspace",
    workspaceId: "globex",
    agentIds: ["billing-helper"]
  });

  const labels = async (filter?: MemoryBlockFilter) =>
    (await store.listBlocks(filter)).map((block) => block.label).sort();
  return {
    all: await labels(),
    ids: await labels({ ids: [persona.id] }),
    noIds: await labels({ ids: [] }), // (2)
    tripHelper: await labels({ agentId: "trip-helper" }), // (3)
    ada: await labels({ ownerId: "ada" }), // (4)
    acme: await labels({ workspaceId: "acme" }),
    travel: await labels({ namespace: "travel" }), // (5)
    user: await labels({ scope: "user" }),
    tagged: await labels({ tags: ["tone", "terms"] }), // (6)
    noTags: await labels({ tags: [] })
  };
```

<!-- annotations -->
1. `bob` is bound to an owner. `glossary` is bound to nobody and attached to no agent.
2. `ids: []`: no block.
3. `agentId`: every block except `invoices`, which is attached to another agent only.
4. `ownerId: "ada"`: every block except `bob`. The blocks bound to no owner stay.
5. `namespace: "travel"`: `persona`, `glossary` and `ada`. `bob` has no namespace.
6. `tags`: any of the two, so `persona` and `glossary`.

The test runs the same filters on `FileMemoryStore` and the core `SqliteMemoryStore` and gets the same blocks.

## `MemoryOperationFilter`

The argument of `listOperations`. Every field is an exact match, the fields combine, and `listOperations()` with no filter returns the whole log.

<!-- fields: MemoryOperationFilter -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `kind` | `"block.attach"` \| `"block.create"` \| `"block.detach"` \| `"block.update"` \| `"link.create"` \| `"link.delete"` \| `"record.consolidate"` \| `"record.delete"` \| `"record.put"` \| `"record.temporal"` \| `"record.update"` \| `"snapshot.create"` \| `"snapshot.restore"` | No | — | Keep only entries of this operation kind, such as `record.put` or `block.update`. |
| `actorAgentId` | `string` | No | — | Keep only entries whose actor had this agent id. |
| `actorUserId` | `string` | No | — | Keep only entries whose actor had this user id. |
| `memoryId` | `string` | No | — | Keep only entries about this record. |
| `blockId` | `string` | No | — | Keep only entries about this block. |
| `linkId` | `string` | No | — | Keep only entries about this link. |
| `limit` | `number` | No | — | Return only the most recent this many matching entries, oldest first. When omitted, every match is returned. |

<!-- /fields -->

- `kind` selects one of the kinds listed under [The operation log](stores.md#the-operation-log).
- `actorAgentId` and `actorUserId` match the `actor` a write passed ([`MemoryStoreMutationOptions`](stores.md#memorystoremutationoptions)). An entry written with no actor matches neither, so pass `actor` on every write you want to find this way.
- `memoryId`, `blockId` and `linkId` select the entries about one object. Each entry names only its own object: a `link.create` entry carries the link id, not the ids of the two ends.
- `limit` applies after the other fields and keeps the newest matches. `limit: 0` returns nothing.

<!-- include: examples/docs/memory/stores/options/memory-operation-filter/log.ts#L9-L30 -->
```ts
  const bot = { agentId: "support-bot", userId: "ada" }; // (1)
  const kept = await store.put(fact("Refunds take five days."), { actor: bot });
  const dropped = await store.put(fact("Refunds take ten days."));
  await store.delete(dropped.id, { actor: { userId: "grace" } });
  const tone = { label: "tone", content: "Be brief.", scope: "global" as const };
  const block = await store.createBlock(tone, bot);
  const link = await store.createLink({ sourceId: block.id, targetId: kept.id, kind: "about" });

  const kinds = async (filter?: MemoryOperationFilter) =>
    (await store.listOperations(filter)).map((operation) => operation.kind);
  return {
    all: await kinds(),
    puts: await kinds({ kind: "record.put" }),
    byBot: await kinds({ actorAgentId: "support-bot" }), // (2)
    byGrace: await kinds({ actorUserId: "grace" }),
    aboutDropped: await kinds({ memoryId: dropped.id }), // (3)
    aboutBlock: await kinds({ blockId: block.id }),
    aboutLink: await kinds({ linkId: link.id }),
    lastTwo: await kinds({ limit: 2 }), // (4)
    lastPut: (await store.listOperations({ kind: "record.put", limit: 1 }))[0]?.memoryId,
    droppedId: dropped.id
  };
```

<!-- annotations -->
1. The actor, recorded on the `record.put` and `block.create` entries it wrote.
2. `actorAgentId`: those two entries. The second put and the link were written with no actor.
3. `memoryId`: the put and the delete of one record.
4. `limit: 2`: the last two entries, `block.create` and `link.create`.

## `MemoryProjectionOptions`

`project(options)` returns the store as a graph for a view. It has `nodes` (records, blocks, and one node per scope, agent, workspace, user, session and tag), `edges` (from those nodes to what they hold, and one per link), a `timeline` and `stats`. These options choose what it draws. The five filter fields also select what [`snapshot()`](consolidation-and-snapshots.md#snapshots-of-a-record-store) versions and what a conflict review covers.

<!-- fields: MemoryProjectionOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `scope` | `"global"` \| `"org"` \| `"workspace"` \| `"agent"` \| `"user"` \| `"session"` | No | — | Keep only records and blocks in this scope. When omitted, every scope is covered. |
| `agentId` | `string` | No | — | Drop records bound to a different agent, and blocks attached to other agents only. Records and blocks bound to no agent are kept. |
| `ownerId` | `string` | No | — | Drop records and blocks bound to a different owner (user). Unbound ones are kept. |
| `workspaceId` | `string` | No | — | Drop records and blocks bound to a different workspace. Unbound ones are kept. |
| `namespace` | `string` | No | — | Keep only blocks in this namespace. Records are not filtered by it. |
| `includeOperations` | `boolean` | No | `true` | Whether `project()` adds the store's latest 100 operations to the timeline. These entries are not filtered by `scope`, `agentId`, `ownerId` or `workspaceId`, and they carry record content, so turn them off for a view that must respect tenants. Only `false` leaves them out. |

<!-- /fields -->

- `scope` keeps the records and blocks of one scope.
- `agentId`, `ownerId` and `workspaceId` drop records and blocks bound to a different agent, owner or workspace, and keep those bound to none, like the block filter. For a block, `agentId` drops only one attached to other agents.
- `namespace` narrows blocks only; records have no namespace.
- There is no `orgId` or `sessionId` field. To show one organization, narrow by scope and filter the nodes.
- A link is drawn only when both of its ends are shown.

`includeOperations` (default `true`) adds the latest 100 operation-log entries to the `timeline`, as well as one item per shown record and block, in time order. Only `false` leaves them out, and `stats.operations` is then 0. The entries come from the whole log, whatever the other fields say, and carry the records' content: set `includeOperations: false` on a view you show to one tenant.

<!-- include: examples/docs/memory/stores/options/memory-projection-options/project.ts#L7-L45 -->
```ts
  const fact = { tags: [], importance: 0.5 };
  const acme = await store.put({
    ...fact, scope: "workspace", workspaceId: "acme", content: "Acme"
  });
  await store.put({ ...fact, scope: "workspace", workspaceId: "globex", content: "Globex" });
  const hours = await store.put({ ...fact, scope: "global", content: "Hours" });
  await store.put({ ...fact, scope: "agent", agentId: "trip-helper", content: "Seat maps" });
  await store.put({ ...fact, scope: "user", ownerId: "bob", content: "Bob" });
  await store.createBlock({
    label: "travel-tone",
    content: "Be brief.",
    scope: "workspace",
    workspaceId: "acme",
    namespace: "travel",
    agentIds: ["trip-helper"]
  });
  await store.createBlock({ label: "billing-tone", content: "Be formal.", scope: "global" });
  const link = await store.createLink({ sourceId: acme.id, targetId: hours.id, kind: "about" });

  const view = async (options?: MemoryProjectionOptions) => {
    const projection = await store.project(options); // (1)
    const shown = projection.nodes.filter(
      (node) => node.kind === "record" || node.kind === "block"
    );
    return {
      shown: shown.map((node) => (node.kind === "block" ? node.label : node.detail)),
      linkDrawn: projection.edges.some((edge) => edge.id === link.id), // (2)
      operations: projection.stats.operations
    };
  };
  return {
    all: await view(),
    acme: await view({ workspaceId: "acme" }), // (3)
    ada: await view({ ownerId: "ada" }),
    billingHelper: await view({ agentId: "billing-helper" }),
    workspaceScope: await view({ scope: "workspace" }),
    travel: await view({ namespace: "travel" }), // (4)
    noLog: await view({ includeOperations: false }) // (5)
  };
```

<!-- annotations -->
1. `project()` with no options draws everything.
2. Whether the link from `Acme` to `Hours` is drawn.
3. `workspaceId: "acme"`: every record except `Globex`, and both blocks. The link is drawn.
4. `namespace: "travel"`: every record, and only the `travel-tone` block.
5. `includeOperations: false`: the same nodes, and `stats.operations` is 0 instead of 8.

The test also checks `agentId`, `ownerId` and `scope`: with `scope: "workspace"` the `Hours` record is not shown, so the link is not drawn.


<details><summary>Source</summary>

The block and link inputs: `packages/memory/src/stores/memory.ts:1282-1438`.

`MemoryBlockFilter` and `MemoryOperationFilter`: `packages/memory/src/stores/memory.ts:1369-1412`; the block match, where an unbound block passes `agentId`, `ownerId` and `workspaceId`: `packages/memory/src/stores/memory.ts:13484-13507`; the operation match: `packages/memory/src/stores/memory.ts:13509-13529`; `limit` keeps the last matches: `packages/memory/src/stores/memory.ts:3839-3842`; the core store applies the same rules: `packages/core/src/sqlite.ts:3570-3604`, `packages/core/src/sqlite.ts:613-620`. An agent run's shared blocks: `packages/core/src/contexts.ts:701-729`. `MemoryProjectionOptions`: `packages/memory/src/stores/memory.ts:1482-1509`; `project` takes the latest 100 operations, unfiltered: `packages/memory/src/stores/memory.ts:3860-3868`; the record rule and the block filter it builds: `packages/memory/src/stores/memory.ts:13949-13963`, `packages/memory/src/stores/memory.ts:13456-13464`; nodes, edges and timeline: `packages/memory/src/stores/memory.ts:13535-13656`, `packages/memory/src/stores/memory.ts:13965-13987`. `snapshot` and the conflict review select with the same fields: `packages/memory/src/stores/memory.ts:3870-3883`, `packages/memory/src/stores/memory.ts:13662-13668`.

</details>

## Related

<!-- cards -->
- [Memory stores](stores.md): built-in stores, retrieval legs, `MemoryStoreMutationOptions` and `MemoryQuery`.
- [Truth and promotion](truth-and-promotion.md): memory projections and conflict review.
- [Memory backends](../integrations/memory/index.md): database-backed stores.
<!-- /cards -->
