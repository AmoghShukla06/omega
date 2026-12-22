# Remember a user
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/memory/hme2/remember-a-user.ts evidence=ci applies-to=sdk -->

Store user-scoped preferences for later searches, with identity checks separating users.

## When to use

- **Preferences should follow a user** into every new conversation ([steps](#steps)).
- **The agent should save a preference** when the user states one ([Let the agent save a preference](#let-the-agent-save-a-preference)).
- **Many users share one agent** ([Book for two users](#book-for-two-users)).

## When not to use

- **Only this conversation matters** ([Remember a conversation](remember-a-conversation.md)).
- **Organization-wide knowledge** ([Isolate tenants](isolate-tenants.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Memory in agents](../../memory/in-agents.md) first, and [Remember a conversation](remember-a-conversation.md) for memory within one session.
- No API key or model network call: `scriptedModel` from `@omega/core/testing`. Copy the four step blocks into one `.ts` file; variations are separate.

## Steps

<!-- steps -->
### Save profile facts at user scope

`put` requires a valid `scope`, string `content`, `tags` (an array, typed `string[]`) and `importance` (a finite number). User-scoped facts also require non-empty string `ownerId`; recall matches it to the run's `userId`. The store assigns ids and timestamps. See [other scopes and tenant requirements](../../memory/stores.md#what-put-refuses).

<!-- include: examples/docs/how-to/memory/hme2/remember-a-user.ts#L2-L14 -->
```ts
import { agent, runAgent, tool, type ModelProvider, type ModelRequest, type ToolDefinition } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";

export async function saveProfileFact(store: MemoryStore, input: { userId: string; content: string }) {
  const userId = Object.hasOwn(input, "userId") ? input.userId : undefined;
  const content = Object.hasOwn(input, "content") ? input.content : undefined;
  if (userId === undefined || content === undefined) throw new TypeError("Own userId and content are required.");
  return store.put({
    scope: "user", ownerId: userId, kind: "preference",
    tags: ["profile"], importance: 0.8, content
  });
}
```

### Search the profile across sessions

The policy searches `user` and `session` using the run's `userId` and `sessionId`. With memory enabled, `writeUserMessages: true` requests session-scoped input writes; gates can refuse them. Assistant writes are off here. Different-session turns are excluded; matching profiles are eligible, not guaranteed to reach the model.

<!-- include: examples/docs/how-to/memory/hme2/remember-a-user.ts#L16-L65 -->
```ts
export function concierge(model: ModelProvider, tools: ToolDefinition[] = []) {
  return agent({
    id: "travel-concierge",
    name: "Travel concierge",
    instructions:
      "Apply the traveller's seat and meal preferences from memory. " +
      "When asked to save a preference, use remember_preference if available. Reply in one sentence.",
    model: model.id,
    tools,
    memory: { enabled: true, scopes: ["user", "session"], writeUserMessages: true, topK: 5 }
  });
}

export async function ask(input: {
  store: MemoryStore; model: ModelProvider; userId?: string; sessionId: string;
  question: string; tools?: ToolDefinition[];
}) {
  const store = Object.hasOwn(input, "store") ? input.store : undefined;
  const model = Object.hasOwn(input, "model") ? input.model : undefined;
  const userId = Object.hasOwn(input, "userId") ? input.userId : undefined;
  const sessionId = Object.hasOwn(input, "sessionId") ? input.sessionId : undefined;
  const question = Object.hasOwn(input, "question") ? input.question : undefined;
  const tools = Object.hasOwn(input, "tools") ? input.tools : undefined;
  if (store === undefined || model === undefined || sessionId === undefined || question === undefined) {
    throw new TypeError("Own store, model, sessionId and question are required.");
  }
  return runAgent(concierge(model, tools), question, {
    providers: [model],
    memory: store,
    run: { sessionId, ...(userId === undefined ? {} : { userId }) }
  });
}

export function memoryContext(request: ModelRequest) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  if (typeof system !== "string") return "";
  const at = system.indexOf("Memory context");
  return at === -1 ? "" : system.slice(at);
}

export function bookFromMemory(request: ModelRequest) {
  const memory = memoryContext(request);
  const seat = /\b(window|aisle) seat\b/.exec(memory)?.[1];
  const meal = /\bvegetarian\b/.test(memory) ? "a vegetarian meal" : "the standard meal";
  return `Booked ${seat ? `a ${seat} seat` : "a seat"} on Friday's flight to Oslo, with ${meal}.`;
}

export function createModel() {
  return scriptedModel({ id: "scripted-concierge", turns: [bookFromMemory, bookFromMemory] });
}
```

Both scripted turns format supplied memory, without booking anything. `ask` registers its provider. For live calls, configure [OpenAI](../../integrations/models/openai.md#set-up), then use `runAgent` directly with an `openai:` model id and no `providers`.

### Let the agent save a preference

Optional: the tool snapshots the context's own `userId` and calls `remember()` at user scope. Without a signed-in user, it refuses.

<!-- include: examples/docs/how-to/memory/hme2/remember-a-user.ts#L67-L82 -->
```ts
export const rememberPreference = tool({
  name: "remember_preference",
  description: "Save a lasting preference of the signed-in traveller.",
  inputSchema: { preference: "string" },
  execute: async ({ preference }: { preference: string }, context) => {
    const userId = Object.hasOwn(context, "userId") ? context.userId : undefined;
    if (userId === undefined) {
      return { saved: false, reason: "No signed-in traveller, so nothing was saved." };
    }
    const saved = await context.remember({
      scope: "user", ownerId: userId, kind: "preference",
      tags: ["profile"], importance: 0.8, content: preference
    });
    return { saved: true, id: saved.id };
  }
});
```

### Book for two users

Alice has a profile; Bob has none. Both start new sessions with the defined `QUESTION`.

<!-- include: examples/docs/how-to/memory/hme2/remember-a-user.ts#L84-L102 -->
```ts
export const QUESTION = "Book me a seat on Friday's flight to Oslo and order my meal.";

export async function main() {
  const store = new InMemoryMemoryStore();
  await saveProfileFact(store, { userId: "alice", content: "Seat preference: a window seat on every flight." });
  await saveProfileFact(store, { userId: "alice", content: "Meal preference: vegetarian meals only." });
  const model = createModel();
  const results = [];
  for (const userId of ["alice", "bob"]) {
    const result = await ask({ store, model, userId, sessionId: `${userId}-tuesday`, question: QUESTION });
    const recalled = (result.memoriesRecalled ?? []).map((record) => `[${record.scope}] ${record.content}`);
    console.log(`${userId}, new session: ${result.content}`);
    console.log(`  recalled: ${recalled.join(" | ") || "nothing"}`);
    results.push(result);
  }
  return { store, model, results };
}

if (process.argv[1] === import.meta.filename) await main();
```
<!-- /steps -->

<details><summary>Source</summary>

The runtime passes the run's `userId` as the search query's `ownerId`, with its `orgId`, `workspaceId` and `sessionId` (`packages/core/src/contexts.ts:243-255`), and the user-scope gate checks that `ownerId` (`packages/memory/src/stores/memory.ts:13220-13221`). With memory and the respective write flags enabled, automatic conversation writes use `session` scope (`packages/core/src/runtime.ts:9719-9733`, `packages/core/src/runtime.ts:9754-9769`). A tool's context carries the run's `userId` (`packages/core/src/types.ts:1695-1696`, `packages/core/src/types.ts:1505`) and a `remember` function that resolves with the stored record, rejecting blocked writes (`packages/core/src/types.ts:1750-1755`). Record validation checks persistence, required fields and finite importance (`packages/memory/src/stores/memory.ts:11198-11215`, `packages/memory/src/stores/memory.ts:11233-11252`, `packages/memory/src/stores/memory.ts:13351-13372`); tenant-bound scopes require their own non-empty binding id (`packages/memory/src/stores/memory.ts:11380-11407`). `createMemoryRecord` assigns the id and timestamps (`packages/memory/src/stores/memory.ts:11157-11165`).

</details>

## Check that it works

<!-- verified-by: examples/docs/how-to/memory/hme2/remember-a-user.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/memory/hme2/remember-a-user.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/memory/hme2/remember-a-user.ts -->
```text
alice, new session: Booked a window seat on Friday's flight to Oslo, with a vegetarian meal.
  recalled: [user] Seat preference: a window seat on every flight. | [user] Meal preference: vegetarian meals only.
bob, new session: Booked a seat on Friday's flight to Oslo, with the standard meal.
  recalled: nothing
```

The fixture test asserts the displayed Alice/Bob output. Its scripted model formats supplied memory; it books nothing. Matching `userId` permits profile search, not guaranteed selection in other runs.

## Variations

### Recall by meaning

This variation uses a toy `embedder` to match a lunch question with a meal preference. Its tests assert recall with embeddings and none with `embedder: null`:

<details><summary>Imports</summary>

<!-- include: examples/docs/how-to/memory/hme2/recall-by-meaning.ts#L4-L5 -->
```ts
import { agent, runAgent } from "@omega/core";
import { InMemoryMemoryStore, type MemoryEmbedder, type MemoryStore } from "@omega/memory";
```

</details>

<!-- include: examples/docs/how-to/memory/hme2/recall-by-meaning.ts#L7-L42 -->
```ts
const TOPICS = [
  ["lunch", "dinner", "food", "meal", "meals", "vegetarian"],
  ["seat", "window", "aisle"]
];

/** A toy embedder: one number per topic, counting the text's words in that topic. */
export const topics: MemoryEmbedder = {
  id: "topics-v1",
  embed(text) {
    const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return TOPICS.map((topic) => words.filter((word) => topic.includes(word)).length);
  }
};

export async function askAboutLunch(memory: MemoryStore) {
  await memory.put({
    scope: "user",
    ownerId: "alice",
    kind: "preference",
    tags: ["profile"],
    importance: 0.8,
    content: "Meal preference: vegetarian meals only."
  });
  const concierge = agent({
    name: "Travel concierge",
    instructions: "Apply the traveller's preferences in the memory context. Reply in one sentence.",
    model: "openai:gpt-4o-mini",
    memory: { enabled: true, scopes: ["user"] }
  });
  const question = "What should I order for lunch on the train?"; // (1)
  return runAgent(concierge, question, { memory, run: { userId: "alice" } });
}

export async function main() {
  return askAboutLunch(new InMemoryMemoryStore({ embedder: topics })); // (2)
}
```

<!-- annotations -->
1. The test asserts no recall with `embedder: null`; this question shares no word with the stored fact.
2. `topics` needs no embedding account. This variation's `openai:gpt-4o-mini` needs provider setup; CI uses keyless `withReplay`. See [Embeddings](../../memory/embeddings.md).

The embedder changes the ranking, not which records a run may see. See [The embedding leg](../../memory/retrieval.md#the-embedding-leg).

### Change a preference

`put` adds a record on every call, so key each preference with a tag and delete the old value before storing the new one:

<details><summary>Imports</summary>

<!-- include: examples/docs/how-to/memory/hme2/change-a-preference.ts#L5-L5 -->
```ts
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";
```

</details>

<!-- include: examples/docs/how-to/memory/hme2/change-a-preference.ts#L7-L21 -->
```ts
export async function setPreference(store: MemoryStore, userId: string, key: string, text: string) {
  const tag = `preference:${key}`; // (1)
  const held = (await store.list("user")).filter( // (2)
    (record) => record.ownerId === userId && record.tags.includes(tag)
  );
  for (const record of held) await store.delete(record.id); // (3)
  return store.put({
    scope: "user",
    ownerId: userId,
    kind: "preference",
    tags: ["profile", tag],
    importance: 0.8,
    content: text
  });
}
```

<!-- annotations -->
1. One record per user and key, such as `seat`.
2. `list()` without an identity reads every user's records, with no tenant rule. On a large store, keep each preference's record id in your own database.
3. Later searches exclude deleted records; selection of the new value is not guaranteed.

To keep the old value as history, supersede it instead: see [Supersession and contested facts](../../memory/time-and-expiry.md#supersession-and-contested-facts).

### Put the profile in every prompt

To show a profile on every run, whatever the question, store it as a memory block owned by the user and list it in the policy's `sharedBlockIds`, building the agent per request: see [`sharedBlockIds` and `namespace`](../../memory/in-agents.md#sharedblockids-and-namespace).

### Combine org knowledge with user context

Add `org` to the policy's `scopes` and pass the run's `orgId` as well as its `userId`. One recall then searches the organization's records and the user's own, each admitted only for the ids the run carries. See [Run identity](../../memory/in-agents.md#run-identity-runinput).

Write shared `org` records without an `ownerId`. Recall withholds a record whose `ownerId` differs from the run's `userId`, whatever its scope: see [The admission law](../../memory/scopes-and-tenancy.md#the-admission-law).

<details><summary>Source</summary>

The embedding score is added before the score filter, so a record with no shared word can still be returned, and a record whose combined score is zero is not (`packages/memory/src/stores/memory.ts:12123-12129`, `packages/memory/src/stores/memory.ts:12174`). A record the scope and tenant gates refuse is skipped before it is scored (`packages/memory/src/stores/memory.ts:12106-12109`). `put` assigns a new id to every record, and `list()` without an `identity` applies no tenant rule, and a `"multi-tenant"` store refuses it (`packages/memory/src/stores/memory.ts:269-289`). The policy's `sharedBlockIds` are read from the agent (`packages/core/src/contexts.ts:4104`, `packages/core/src/contexts.ts:346`, `packages/core/src/contexts.ts:702-715`), and a block bound to another `ownerId` is left out of the run (`packages/core/src/contexts.ts:716-723`). An `org` record matches only a query with the same `orgId` (`packages/memory/src/stores/memory.ts:13193-13198`), and a record that names a different owner from the query is withheld in any scope (`packages/memory/src/stores/memory.ts:13161-13174`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Automatic conversation writes, when enabled and accepted, store the turn text, in the `session` scope unless `scopes` names `user` or `agent` and the run has that identity, not extracted profile facts. Write profiles in your app or a tool; see [writeUserMessages, writeAssistantMessages and tags](../../memory/in-agents.md#writeusermessages-writeassistantmessages-and-tags).
> - The default write gate refuses flagged secrets and masks detected personal data. See [Keep secrets out of memory](keep-secrets-out-of-memory.md).
> - `userId` is whatever your code passes. Take it from your own sign-in, not from the user's message.

## If something goes wrong

- A profile fact is not recalled: the run's `userId` is missing or differs from the record's `ownerId`, or the fact shares no word with the question ([Recall by meaning](#recall-by-meaning)). See [How it behaves under failure](../../memory/in-agents.md#how-it-behaves-under-failure).
- [`list()` shows a record that `search()` does not return](../../help/troubleshooting/memory.md#list-shows-a-record-that-search-does-not-return): the query names no user, so recall admits no `user` record.

## Related

<!-- cards -->
- [Cookbook 24: Cross-session user profile](../../../../examples/cookbook/24-cross-session-user-profile/README.md): the related cookbook recipe; the steps above use the standalone docs snippet.
- [Memory in agents](../../memory/in-agents.md): the memory policy, the run identity and the remember tool.
- [Isolate tenants](isolate-tenants.md): keep each organization's memory apart.
- [Erase a user's data](erase-a-users-data.md): delete a profile and prove it is gone.
<!-- /cards -->
