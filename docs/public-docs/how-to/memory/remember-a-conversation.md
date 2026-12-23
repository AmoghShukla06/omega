# Remember a conversation
<!-- page: type=how-to status=ready backed-by=examples/cookbook/23-session-memory-assistant applies-to=sdk -->

Give a chat assistant memory of what the user said earlier in the same conversation, written to a JSON file by `FileMemoryStore`.

## When to use

- **A chat assistant must recall what the user said earlier** in the conversation ([steps](#steps)).
- **The conversation needs a file-backed memory store** ([Run each turn against the same store](#run-each-turn-against-the-same-store)).
- **Long conversations need a cap** ([Clear or cap a conversation](#clear-or-cap-a-conversation)).

## When not to use

- **The whole transcript fits in the prompt** ([Send the whole transcript instead](#send-the-whole-transcript-instead)).
- **Facts must carry over to new conversations** ([Remember a user](remember-a-user.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)).
- Familiarity with [Memory in agents](../../memory/in-agents.md).
- No API key required; the recipe uses a scripted model.

## Steps

<!-- steps -->
### Give the agent a memory policy

The policy lives on the agent. Before each run, the runtime searches the store's `session` scope and puts up to `topK` records in the system prompt. After each run, `writeUserMessages` and `writeAssistantMessages` store the user's turn and the final answer. `workingMemory: false` offers the model no tool, so each turn is one call.

<!-- include: examples/cookbook/23-session-memory-assistant/index.mjs#L12-L31 -->
```js
import { join } from "node:path";
import { FileMemoryStore, runAgent } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. The memory policy lives on the agent. After each run the runtime stores the user's turn and the
//    answer (`writeUserMessages`, `writeAssistantMessages`). Before each run it recalls up to `topK`
//    records from the listed `scopes` into the system prompt. A session-scoped record is recalled
//    only by a run that passes the same `sessionId`. `workingMemory: false` offers the model no tool, so each turn is one call.
export function tripAssistant(model) {
  return {
    id: "trip-assistant",
    name: "Trip assistant",
    instructions:
      "You keep track of one traveller's trip. When they tell you a detail, confirm it in one short sentence. " +
      "When they ask a question, answer from the memory context if it holds the answer; otherwise say you have nothing noted.",
    model: model.id,
    memory: { enabled: true, scopes: ["session"], writeUserMessages: true, writeAssistantMessages: true, topK: 5, workingMemory: false }
  };
}
```

In your app, set `model` to a model id such as `openai:gpt-4o-mini` and leave out `providers`: `runAgent` builds the vendor's provider. The recipe passes a scripted stand-in that needs no key.

### Run each turn against the same store

Pass the same store, and the conversation's `sessionId`, to every turn. Each turn here opens a new `FileMemoryStore` over the same path, as a restarted process would, so turn 2 recalls from the file.

<!-- include: examples/cookbook/23-session-memory-assistant/index.mjs#L55-L63 -->
```js
// 3. One turn. Each call opens a new FileMemoryStore over the same file, the way a restarted process
//    would, so anything turn 2 recalls made the round trip through the file.
export async function runTurn({ storePath, model, sessionId, userId = "traveller-1", input, agent = tripAssistant(model) }) {
  return runAgent(agent, input, {
    providers: [model],
    memory: new FileMemoryStore(storePath),
    run: { ...(sessionId !== undefined ? { sessionId } : {}), userId }
  });
}
```

### Hold the conversation

Two turns in session `trip-1`, with the scripted model that the recipe's `createModel()` returns. No history passes between them: the second answer can only come from memory.

<!-- include: examples/cookbook/23-session-memory-assistant/index.mjs#L65-L80 -->
```js
if (isMain(import.meta.url)) {
  const storePath = join(tempDir("omega-cookbook-23-"), "memory.json");
  const model = createModel();
  const turns = [
    "My flight to Lisbon leaves at 07:40 from gate B12.",
    "When does my flight leave, and from which gate?"
  ];
  for (const input of turns) {
    const result = await runTurn({ storePath, model, sessionId: "trip-1", input });
    console.log(`user: ${input}`);
    console.log(`assistant: ${result.content}`);
    console.log(`  recalled ${result.memoriesRecalled?.length ?? 0}, stored ${result.memoriesWritten.length} (scope ${result.memoriesWritten[0]?.scope})`);
  }
  const onDisk = await new FileMemoryStore(storePath).list();
  console.log(`memory file: ${onDisk.length} records, all in session trip-1: ${onDisk.every((record) => record.sessionId === "trip-1")}`);
}
```
<!-- /steps -->

<details><summary>Source</summary>

Recall searches the policy's `scopes` with the run's `sessionId`, `userId`, `orgId` and `workspaceId`. It asks for `topK` records, or more under budget-first recall, which then keeps the records that fit its token budget (`packages/core/src/contexts.ts:243-255`, `packages/core/src/contexts.ts:332-337`). The two automatic writes are `packages/core/src/runtime.ts:9723-9772`. With no `providers`, `runAgent` builds the provider from a `vendor:model` string (`packages/core/src/framework.ts:2991-2995`).

</details>

## Check that it works

<!-- verified-by: examples/cookbook/23-session-memory-assistant/index.test.mjs -->
```bash
node examples/cookbook/23-session-memory-assistant/index.mjs
```

<!-- output-of: node examples/cookbook/23-session-memory-assistant/index.mjs -->
```text
user: My flight to Lisbon leaves at 07:40 from gate B12.
assistant: Noted: your Lisbon flight leaves at 07:40 from gate B12.
  recalled 0, stored 2 (scope session)
user: When does my flight leave, and from which gate?
assistant: Your flight leaves at 07:40 from gate B12.
  recalled 2, stored 2 (scope session)
memory file: 4 records, all in session trip-1: true
```

Turn 1 recalls nothing and stores two records. Turn 2 recalls both from the file, and the scripted model answers from the memory context in its system prompt. The recipe's test also checks what the model saw each turn, and that a run in another session recalls nothing.

## Variations

### Remember across sessions

A new `sessionId` starts with an empty memory, because the runtime writes every turn at `session` scope. To carry facts such as preferences into the next conversation, store them at `user` scope: see [Remember a user](remember-a-user.md).

### Send the whole transcript instead

Recall brings back only the stored turns that match the new question. To give the model every earlier turn, keep the transcript yourself and pass it with each run: see [Continue a conversation](../agents/continue-a-conversation.md).

### Clear or cap a conversation

`topK` caps how many records one run recalls, and `contextBudget` their tokens. Neither caps what the store keeps, and each turn here adds two records. An agent's recall makes one extra model call, charged to you, when more memories match than it keeps; the call reads the question and up to 100 matching memories. Turn it off with retrieval: { answerTimeSelection: false }. When a conversation ends, delete its records:

<details><summary>Imports</summary>

<!-- include: examples/docs/how-to/memory/hme2/clear-a-conversation.ts#L8-L8 -->
```ts
import { FileMemoryStore, type MemoryStore } from "@omega/memory";
```

</details>

<!-- include: examples/docs/how-to/memory/hme2/clear-a-conversation.ts#L10-L16 -->
```ts
export async function clearConversation(store: MemoryStore, sessionId: string) {
  const records = (await store.list("session")).filter( // (1)
    (record) => record.sessionId === sessionId
  );
  for (const record of records) await store.delete(record.id); // (2)
  return records.length;
}
```

<!-- annotations -->
1. `list()` without an identity reads every conversation's records, with no tenant rule, so filter by `sessionId` yourself.
2. A deleted record is not recalled again, but `FileMemoryStore` keeps its text in the file's operation log. To remove it from disk too, see [Erase a user's data](erase-a-users-data.md).

### Use another store

`memory` takes any `MemoryStore`. Without it, each `runAgent` call gets a new in-memory store, so nothing carries between turns. For a database, see [Choose a store](../../memory/in-agents.md#choose-a-store) and the [memory backends](../../integrations/memory/index.md).

<details><summary>Source</summary>

A run without a `sessionId` gets a new one (`packages/core/src/runtime.ts:2754`). `topK` is the search limit and the entry cap, and `contextBudget` the token budget (`packages/core/src/contexts.ts:215-218`, `packages/core/src/contexts.ts:332-333`). `FileMemoryStore` logs a put with the new record and a delete with the deleted one (`packages/memory/src/stores/memory.ts:4203-4207`, `packages/memory/src/stores/memory.ts:4584-4590`), and writes that log to the same file as the records (`packages/memory/src/stores/memory.ts:5078-5085`). A `session` record matches only a query with the same `sessionId` and the same owner (`packages/memory/src/stores/memory.ts:13239-13249`). An app built with no `memory` gets a new `InMemoryMemoryStore` (`packages/core/src/runtime.ts:2417`), and `runAgent` builds a new app on every call (`packages/core/src/framework.ts:2996-3002`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Automatic writes go to `session` unless `scopes` names `user` or `agent` (no `writeScope`). See [the write scope](../../memory/in-agents.md#writeusermessages-writeassistantmessages-and-tags).
> - Each turn passes the default write gate: a turn matching a configured secret detector is refused (the run goes on, and the trace records `memory.write.rejected`), and personal data is stored masked. See [Keep secrets out of memory](keep-secrets-out-of-memory.md).
> - A `session` record is recalled by a run that names its `sessionId` and the same user as the record (or no user, for a record written with none). A run that names no user does not recall a user's records. Use session ids that your users cannot guess.
> - With `encryption: false`, `FileMemoryStore` keeps the conversation in clear text. See [clear text](../../help/known-issues.md#a-file-store-with-encryption-off-keeps-clear-text-and-redaction-alone-is-not-erasure).
> - Recall matches words and their stems, so a question that shares no word with the stored turn, even after stemming, may recall nothing. See [known issues](../../help/known-issues.md#recall-matches-words-not-meaning).

<details><summary>Source</summary>

A record that names an owner is withheld from a query that names a different one, whatever the record's scope (`packages/memory/src/stores/memory.ts:13161-13172`). A `session` record also needs the query's owner to equal its own, both absent counting as equal (`packages/memory/src/stores/memory.ts:13208-13218`).

</details>

## If something goes wrong

- Turn 2 recalls nothing: the runs do not share a `sessionId` or a store. See [How it behaves under failure](../../memory/in-agents.md#how-it-behaves-under-failure).
- [`MemoryFileLockError: Timed out after 30000 ms waiting for the memory file lock`](../../help/troubleshooting/memory.md#memoryfilelockerror-timed-out-after-30000-ms-waiting-for-the-memory-file-lock-refusing-to-write-without-it): too many processes write the same memory file at once.

## Related

<!-- cards -->
- [Cookbook 23: Session memory assistant](../../../../examples/cookbook/23-session-memory-assistant/README.md): the recipe these steps come from.
- [Memory in agents](../../memory/in-agents.md): every field of the memory policy, and what the model sees.
- [Remember a user](remember-a-user.md): a profile that follows the user into new sessions.
- [Keep secrets out of memory](keep-secrets-out-of-memory.md): screen what is stored.
<!-- /cards -->
