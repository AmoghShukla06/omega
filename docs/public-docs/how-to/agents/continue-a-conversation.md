# Continue a conversation
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/agents/ha/continue-a-conversation.ts evidence=ci-replay applies-to=sdk -->

Keep a conversation going across requests and process restarts, so the agent can answer "Which order did I mention?" from an earlier turn.

## When to use

- **A chat that spans requests,** where each request starts a new process ([steps](#steps)).
- **A server that restarts** but must keep each user's thread ([Continue after a restart](#continue-after-a-restart)).
- **A web chat app** with a thread per conversation ([Build a web chat app](../../tutorials/web-chat-app.md)).

<details><summary>Source</summary>

The live test runs this on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/agents/ha/continue-a-conversation.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI, with a new app for each turn, the second turn answered "You mentioned order number A-1042."

</details>

## When not to use

- **Facts that must outlive one conversation.** Store them as memory ([Remember a user](../memory/remember-a-user.md)).
- **One question, one answer.** `runAgent` with no history is enough ([Agents](../../components/agents.md)).

## Before you start

- A built checkout ([Installation](../../get-started/installation.md)). The check below needs no API key.
- Read [Short-term memory](../../components/short-term-memory.md): an `OmegaSession` from `app.session()` keeps a conversation's identity, not its turns. The turns are yours to keep.

## Steps

<!-- steps -->
### Build the app once

Create the `OmegaApp` when your process starts, and reuse it for every request.

<!-- include: examples/docs/how-to/agents/ha/continue-a-conversation.ts#L5-L27 -->
```ts
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FileMemoryStore,
  agent,
  createOmega,
  createProviderFromModel,
  type Message,
  type OmegaApp
} from "@omega/core";

export function createChatApp() {
  return createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Order desk",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini"
      })
    ]
  });
}
```

### Load the conversation so far

The transcript is a JSON array of `Message` objects, one file per conversation here. Use your database the same way.

<!-- include: examples/docs/how-to/agents/ha/continue-a-conversation.ts#L30-L37 -->
```ts
export async function loadHistory(file: string): Promise<Message[]> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as Message[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; // (1)
    throw error;
  }
}
```

<!-- annotations -->
1. No file: a new conversation. Any other error, such as a damaged file, is thrown rather than read as an empty history.

### Answer with the history, then save it

<!-- include: examples/docs/how-to/agents/ha/continue-a-conversation.ts#L40-L49 -->
```ts
export async function reply(app: OmegaApp, dir: string, conversationId: string, text: string) {
  if (!/^[\w-]+$/.test(conversationId)) throw new Error(`Bad conversation id: ${conversationId}`);
  const file = join(dir, `${conversationId}.json`); // (1)
  const history = await loadHistory(file);
  const result = await app.session({ id: conversationId }).run(text, { history }); // (2)
  const transcript = result.messages.filter((message) => message.role !== "system"); // (3)
  await mkdir(dir, { recursive: true });
  await writeFile(file, JSON.stringify(transcript));
  return result;
}
```

<!-- annotations -->
1. The conversation id becomes a file name, so the line above refuses anything but letters, digits, `_` and `-`.
2. `history` goes between the system prompt and the new message. The session gives the run the conversation's id as its `sessionId`.
3. `result.messages` starts with the system message, which the runtime adds again on every run. Save the rest.

### Continue after a restart

<!-- include: examples/docs/how-to/agents/ha/continue-a-conversation.ts#L52-L58 -->
```ts
export async function main(dir = ".omega/conversations") {
  const first = await reply(createChatApp(), dir, "c-42", "My order number is A-1042.");
  const second = await reply(createChatApp(), dir, "c-42", "Which order did I mention?"); // (1)
  console.log(`first answer: ${first.content}`);
  console.log(`second answer: ${second.content}`);
  return { first, second };
}
```

<!-- annotations -->
1. A new app stands for a restarted process. The conversation continues from the saved file.
<!-- /steps -->

<details><summary>Source</summary>

The runtime places `history` between the system message and the new user turn (`packages/core/src/runtime.ts:11225-11229`, `packages/core/src/types.ts:1513-1522`). A session retains identity defaults and metadata, not a conversation transcript or cancellation signal (`packages/core/src/framework.ts:2729-2761`); each call combines its own run options with those defaults (`packages/core/src/framework.ts:2834-2852`).

</details>

## Check that it works

The check runs `main()` in a temporary directory against two recorded OpenAI replies, and prints what the second request sent:

<!-- verified-by: examples/docs/how-to/agents/ha/continue-a-conversation.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/agents/ha/continue-a-conversation-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/agents/ha/continue-a-conversation-check.ts -->
```text
first answer: Noted: your order number is A-1042.
second answer: You mentioned order A-1042.
the second request sent:
  user: My order number is A-1042.
  assistant: Noted: your order number is A-1042.
  user: Which order did I mention?
c-42.json holds 4 messages
```

The second request came from a new app, and still carried the first turn. Sent without `history`, the same request holds only "Which order did I mention?".

## Variations

<!-- tabs -->
<!-- tab: Structured replies -->
`runJson` on the session takes the same `history`, and returns the run beside the value:

<!-- include: examples/docs/how-to/agents/ha/continue-a-conversation.ts#L61-L67 -->
```ts
export async function replyAsJson(app: OmegaApp, history: Message[], text: string) {
  const { value, run } = await app.session({ id: "c-42" }).runJson(text, {
    history,
    output: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] }
  });
  return { value, history: run.messages.filter((message) => message.role !== "system") }; // (1)
}
```

<!-- annotations -->
1. The run's transcript, to save as before.
<!-- tab: Recall instead of replay -->
With the `"session"` memory preset, the runtime stores each question and answer, and recalls the ones that match the next question into the system prompt. You send no `history`:

<!-- include: examples/docs/how-to/agents/ha/continue-a-conversation.ts#L70-L83 -->
```ts
export function createRecallingApp(memoryFile: string) {
  return createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory: new FileMemoryStore(memoryFile), // (1)
    agents: [
      agent({
        name: "Order desk",
        instructions: "Answer in one sentence.",
        model: "openai:gpt-4o-mini",
        memory: "session" // (2)
      })
    ]
  });
}
```

<!-- annotations -->
1. A `FileMemoryStore` keeps the stored turns across restarts.
2. Recall from the `session` and `agent` scopes, at most 6 records, and store every question and answer.

Recall sends only the stored turns that match, and no tool calls. [Short-term memory](../../components/short-term-memory.md#let-memory-recall-earlier-turns) compares the two ways.
<!-- /tabs -->

<details><summary>Source</summary>

The `"session"` preset enables memory and both conversation-write flags (`packages/core/src/framework.ts:7678-7680`). When memory and the corresponding flag are enabled, the runtime attempts to store the user input and final answer as session records, rather than the tool-call transcript (`packages/core/src/runtime.ts:9789-9802`, `packages/core/src/runtime.ts:9823-9838`). A screened-out write is skipped, and a persistence failure is traced without failing the completed run (`packages/core/src/runtime.ts:9754-9783`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Nothing trims `history`. A conversation that outgrows the model's context window fails with the vendor's error; see [Long conversations](../../components/short-term-memory.md#long-conversations).
> - With no `writeScope`, the memory the runtime writes after a run goes to the session scope unless `scopes` names `user` or `agent` and the run has that identity, so the `"session"` preset cannot carry facts to a new conversation. See [writeUserMessages, writeAssistantMessages and tags](../../memory/in-agents.md#writeusermessages-writeassistantmessages-and-tags).
> - Two requests to one conversation at the same time each read the same saved transcript, and the later save wins. Serialise the requests of one conversation.
> - `app.session()` accepts every run option but keeps only the identity fields, so a `history` or `signal` given to it is ignored. Pass them to each `run`.

<details><summary>Source</summary>

The session keeps its id, agent, user, org, workspace and metadata, and nothing else from its options (`packages/core/src/framework.ts:2749-2761`), whose type extends the run options except `journal` (`packages/core/src/framework.ts:688-694`); a `journal` there throws a `TypeError` (`packages/core/src/framework.ts:8366-8370`).

</details>

## If something goes wrong

- [Model provider errors](../../help/troubleshooting/model-provider-errors.md): the vendor refuses a request whose history is too long.
- [Running agents](../../help/troubleshooting/running-agents.md): `Unknown agent` and other errors a session run throws.

## Related

<!-- cards -->
- [Short-term memory](../../components/short-term-memory.md#carry-the-conversation-with-history): `history`, sessions and long conversations in depth.
- [Agent options](../../components/agents-options.md#omegasessionoptions): every option of `app.session()`.
- [Remember a conversation](../memory/remember-a-conversation.md): session memory written to a JSON file.
- [Cancel a run](cancel-a-run.md): stop a turn that takes too long.
<!-- /cards -->
