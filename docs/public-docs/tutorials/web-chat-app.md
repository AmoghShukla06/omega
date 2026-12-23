# Build a web chat app
<!-- page: type=tutorial status=ready evidence=ci-replay applies-to=sdk -->

Build a chat page in the browser over an Omega agent. The reply streams in as the model writes it, each conversation survives a reload and a server restart, the agent asks before it cancels an order, and a Stop button ends a run. It needs no frontend framework and no package beyond Omega: `node:http`, `node:sqlite` and one HTML file.

## What you'll build

<!-- learn -->
- How to stream a run to a browser as server-sent events: text as it is written, tool calls, then the answer
- How to read that stream in plain JavaScript with `fetch`, and draw tokens and tool chips as they arrive
- How to keep each conversation as a thread in SQLite, send it back as history, and show it again after a reload
- How to pause a run at a risky tool call, and let the person approve it, change its arguments or reject it from the page
- How a Stop button cancels the run on the server, and how `maxModelCalls` caps a turn that would not stop
- How to serve it with a health check and a bind address
<!-- /learn -->

A shop assistant that looks orders up and cancels them. Six steps, each a complete server that adds one thing to the one before it. At the end the customer asks to cancel an order, changes the refund to store credit on the approval card, and approves; the next cancel they reject. This is what the page receives and sends:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 4 -->
```text
$ Please cancel order A-1042.
page <- tool     {"id":"call_s4-1","name":"cancel_order","argumentKeys":["orderId","refundTo"]}
page <- approval {"id":"<id>","tool":"cancel_order","arguments":{"orderId":"A-1042","refundTo":"card"},"reason":"Cancelling cannot be undone."}
page -> POST /approvals/<id> {"approved":true,"arguments":{"orderId":"A-1042","refundTo":"store_credit"}}
page <- delta    "Order A-1042 is cancelled, and $42.00"
page <- delta    " is on its way to your store credit."
page <- done     {"threadId":"<thread>","content":"Order A-1042 is cancelled, and $42.00 is on its way to your store credit."}
$ Cancel order A-1043 as well.
page <- tool     {"id":"call_s4-3","name":"cancel_order","argumentKeys":["orderId","refundTo"]}
page <- approval {"id":"<id>","tool":"cancel_order","arguments":{"orderId":"A-1043","refundTo":"card"},"reason":"Cancelling cannot be undone."}
page -> POST /approvals/<id> {"approved":false,"reason":"Keep this one."}
page <- delta    "All right: order A-1043"
page <- delta    " stays as it is."
page <- done     {"threadId":"<thread>","content":"All right: order A-1043 stays as it is."}
cancelled: A-1042 store_credit
```

Level: intermediate. Time: about 40 minutes. Uses: [Streaming](../components/streaming.md), [Short-term memory](../components/short-term-memory.md), [Approvals and human in the loop](../components/approvals-and-hitl.md), [Middleware and call limits](../components/middleware-and-wrappers-limits.md#limit-model-and-tool-calls).

The project, as it sits in the repository:

<!-- tree: examples/docs/tutorials/web-chat-app -->

## When to use

- **Users chat in a browser and should see the reply as it is written.** See [step 1](#1-stream-one-turn) and [step 2](#2-show-the-page).
- **A conversation must survive a reload and a server restart.** See [step 3](#3-keep-threads-across-reloads).
- **An action needs the user's OK on the page.** See [step 4](#4-ask-before-acting).
- **Users must be able to stop a run, and each run needs a cap.** See [step 5](#5-stop-a-run-and-cap-it).

## When not to use

- **You already have a frontend app and server.** Send the run's events from your server: [Stream events to a browser](../how-to/deploy/stream-events-to-a-browser.md).
- **Your users are in Slack.** Use [Build a support desk](support-desk.md).
- **You want a ready local console for yourself, not a page for users.** See the [Web GUI](../deploy/web-gui.md).

## Before you start

- A built checkout ([Installation](../get-started/installation.md)) on Node.js <!-- n: node-tested -->22<!-- /n -->, release 22.18 or later. It ships `node:sqlite`, so there is no database server to install.
- No API key. Every Checkpoint below starts the step's server on a free port on 127.0.0.1, plays the page against it, and answers the model's requests with recorded OpenAI replies. Nothing leaves your machine. [Run it on a real model](#run-it-on-a-real-model) switches to your own key and a real browser.
- [Stream events to a browser](../how-to/deploy/stream-events-to-a-browser.md) and [Approve tool calls from a web UI](../how-to/deploy/approve-tool-calls-from-a-web-ui.md) show the two techniques this app combines, one at a time.

Run it from your checkout: the steps live in `examples/docs/tutorials/web-chat-app/`. The first command runs every Checkpoint as a test, and drives the finished page in Chromium, which it requires. The second prints one step's Checkpoint:

<!-- verified-by: examples/docs/tutorials/web-chat-app/checkpoints.test.ts -->
```bash
pnpm docs:snippets --only tutorials/web-chat-app
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 1
```

The directory doubles as a starting point for your own app: its `README.md` says which files to copy.

## 1. Stream one turn

The agent is a shop assistant with one read-only tool over your orders:

<!-- include: examples/docs/tutorials/web-chat-app/01-stream-a-turn.ts#L15-L41 -->
```ts
/** The shop's orders. Replace them with your order database. */
export const ORDERS: Record<string, { item: string; status: string; totalUsd: number }> = {
  "A-1042": { item: "Desk lamp", status: "shipped", totalUsd: 42 },
  "A-1043": { item: "Office chair", status: "processing", totalUsd: 180 }
};

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look an order up by its id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }) => {
    const order = ORDERS[orderId];
    return order === undefined ? { orderId, error: "No such order." } : { orderId, ...order };
  }
});

export function shopAssistant(model: string, tools: ToolDefinition[] = [lookupOrder]) {
  return agent({
    name: "Shop assistant",
    instructions:
      "You help the customers of an online shop. Look an order up before you answer about it, " +
      "and change an order only when the customer asks. Answer in one or two sentences.",
    model,
    tools
  });
}
```

A run reports what the model does through `onModelStreamEvent`. Forward the two events a chat page needs, as server-sent events. `server.ts` holds the plumbing every step shares, including `openEventStream`, which writes one `event:` line and one `data:` line per event:

<!-- include: examples/docs/tutorials/web-chat-app/01-stream-a-turn.ts#L43-L52 -->
```ts
/** Forward what the run streams to the page: the text as it is written, and each tool call. */
export function forward(send: Send) {
  return (event: ModelStreamEvent) => {
    if (event.kind === "model.stream.delta" && typeof event.content === "string") {
      send("delta", event.content); // (1)
    } else if (event.kind === "model.stream.tool_call") {
      send("tool", modelStreamEventToJson(event).toolCall); // (2)
    }
  };
}
```

<!-- annotations -->
1. A piece of the answer, in order. Every model call of the run streams here.
2. `modelStreamEventToJson` keeps the call's id, its tool name and its argument keys, not the argument values, so the page can show which tool runs without showing what it was given.

`POST /chat` checks the request, opens the stream and runs the turn. The turn itself is a function, so the next steps can change it without touching the route:

<!-- include: examples/docs/tutorials/web-chat-app/01-stream-a-turn.ts#L54-L85 -->
```ts
/** What POST /chat does once the event stream is open. */
export type Turn = (turn: {
  message: string;
  body: Record<string, unknown>;
  send: Send;
  signal: AbortSignal;
}) => Promise<void>;

/** The page's message to the error event. The cause stays in the server's log. */
export const couldNotAnswer = (_error: unknown) => "The agent could not answer.";

export function chatRoute(turn: Turn, explain = couldNotAnswer): Handler {
  return async (req, res) => {
    const body = await readJson(req);
    const message = body?.message;
    if (body === undefined || typeof message !== "string" || message.trim() === "") {
      return json(res, 400, { error: 'Send {"message": "..."}.' }); // (1)
    }
    const send = openEventStream(res);
    const caller = new AbortController();
    res.on("close", () => caller.abort()); // (2)
    try {
      await turn({ message, body, send, signal: caller.signal });
    } catch (error) {
      if (!caller.signal.aborted) {
        console.error(error);
        send("error", { message: explain(error) }); // (3)
      }
    }
    res.end();
  };
}
```

<!-- annotations -->
1. A bad request is refused before the stream opens. Once the `200` is sent, the status cannot change.
2. When the page closes the connection, the run's signal aborts. Step 5 uses this.
3. After the stream opens, a failure can only arrive as an event. The page gets a fixed message, and the cause stays in the server's log.

The first turn runs the agent, and ends with the whole answer:

<!-- include: examples/docs/tutorials/web-chat-app/01-stream-a-turn.ts#L87-L101 -->
```ts
export function answer(provider: ModelProvider): Turn {
  return async ({ message, send, signal }) => {
    const result = await runAgent(shopAssistant(provider.id), message, {
      providers: [provider],
      run: { signal, onModelStreamEvent: forward(send) } // (1)
    });
    send("done", { content: result.content }); // (2)
  };
}

export async function main(provider = createProviderFromModel("openai:gpt-4o-mini"), port = 3000) {
  const server = createAppServer({ "POST /chat": chatRoute(answer(provider)) });
  console.log(`POST ${await listen(server, port)}/chat`);
  return server;
}
```

<!-- annotations -->
1. The run stops when `signal` aborts, and the model request in flight with it.
2. `done` repeats the answer whole, for a page that missed a piece.

**Checkpoint.** The page gets the tool call first, from the first model call. The runtime runs the tool, and the second model call streams the answer in two pieces:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 1 -->
```text
page <- tool     {"id":"call_lookup","name":"lookup_order","argumentKeys":["orderId"]}
page <- delta    "Order A-1042, a desk"
page <- delta    " lamp, has shipped."
page <- done     {"content":"Order A-1042, a desk lamp, has shipped."}
```

The test behind it also checks that the model was asked to stream. A request with no message, or with a body over 16 KiB, gets 400 before any model call, and a failed model call ends the stream with one `error` event.

## 2. Show the page

The page is `public/index.html`: a list of messages, a text box, and Send, Stop and New chat buttons. Its script is plain JavaScript inside the file, so the browser runs it as it is, with no build step. Serve it at `GET /`:

<!-- include: examples/docs/tutorials/web-chat-app/02-show-the-page.ts#L7-L18 -->
```ts
export function pageRoutes(): Routes {
  return { "GET /": file(new URL("./public/index.html", import.meta.url), "text/html; charset=utf-8") };
}

export async function main(provider = createProviderFromModel("openai:gpt-4o-mini"), port = 3000) {
  const server = createAppServer({
    ...pageRoutes(), // (1)
    "POST /chat": chatRoute(answer(provider))
  });
  console.log(`open ${await listen(server, port)}`);
  return server;
}
```

<!-- annotations -->
1. The routes of the steps before are spread into the next server, so each step adds routes rather than rewriting them.

The browser's own reader of server-sent events, EventSource, can only send GET requests. The page posts its message with `fetch`, and reads the response body as a stream:

<!-- include: examples/docs/tutorials/web-chat-app/public/index.html#L36-L96 -->
```html
    // Step 2: read the event stream, and show the reply as it arrives.
    async function* readEvents(response) {
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
          const block = buffer.slice(0, end); // (1)
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (data !== undefined) yield { event, data: JSON.parse(data) };
        }
      }
    }

    function bubble(role, text = "") {
      const node = document.createElement("div");
      node.className = `bubble ${role}`;
      node.append(document.createElement("div"), document.createElement("span"));
      node.lastChild.textContent = text; // (2)
      $("#messages").append(node);
      return node;
    }

    function chip(reply, name) {
      const node = document.createElement("span");
      node.className = "chip";
      node.textContent = name;
      reply.firstChild.append(node);
    }

    async function send(message) {
      bubble("user", message);
      const reply = bubble("assistant");
      page.controller = new AbortController();
      setBusy(true);
      try {
        const response = await fetch("/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message, threadId: page.threadId }),
          signal: page.controller.signal // (3)
        });
        if (!response.ok) throw new Error(`The server answered ${response.status}.`);
        for await (const { event, data } of readEvents(response)) {
          if (event === "delta") reply.lastChild.textContent += data;
          else if (event === "tool") chip(reply, data.name);
          else if (event === "thread") remember(data.id);
          else if (event === "approval") reply.append(approvalCard(data));
          else if (event === "error") fail(reply, data.message);
        }
      } catch (error) {
        if (error.name === "AbortError") note(reply, "Stopped.");
        else fail(reply, error.message);
      } finally {
        setBusy(false);
      }
    }
```

<!-- annotations -->
1. Events are separated by a blank line, and one network chunk can hold part of an event or several.
2. Text goes in with `textContent`, not `innerHTML`, so a reply cannot inject markup into the page.
3. Step 5's Stop button aborts this controller.

**Checkpoint.** The same server serves the page and the stream:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 2 -->
```text
GET /       200 text/html; charset=utf-8
  the page has: message, send, stop, new
POST /chat  200 tool, delta, delta, done
```

Run step 2 with a key, as in [Run it on a real model](#run-it-on-a-real-model), and open the address it prints: ask "Where is my order A-1042?", and a `lookup_order` chip appears, then the answer word by word.

## 3. Keep threads across reloads

The model remembers nothing between requests. A conversation is the transcript you keep and send back as `history`, as [Short-term memory](../components/short-term-memory.md#carry-the-conversation-with-history) explains. Keep one transcript per thread, in SQLite:

<!-- include: examples/docs/tutorials/web-chat-app/03-keep-threads.ts#L11-L37 -->
```ts
export interface Threads {
  load(threadId: string): Message[];
  save(threadId: string, messages: readonly Message[]): void;
  close(): void;
}

export function openThreads(file: string): Threads {
  const db = new DatabaseSync(file); // (1)
  db.exec(
    "CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, messages TEXT NOT NULL, updated_at TEXT NOT NULL)"
  );
  const select = db.prepare("SELECT messages FROM threads WHERE id = ?");
  const upsert = db.prepare(
    "INSERT INTO threads (id, messages, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET messages = excluded.messages, updated_at = excluded.updated_at"
  );
  return {
    load(threadId) {
      const row = select.get(threadId) as { messages: string } | undefined;
      return row === undefined ? [] : (JSON.parse(row.messages) as Message[]); // (2)
    },
    save(threadId, messages) {
      upsert.run(threadId, JSON.stringify(messages), new Date().toISOString());
    },
    close: () => db.close()
  };
}
```

<!-- annotations -->
1. `node:sqlite` is part of Node, so there is nothing to install. It prints an experimental warning on stderr when it loads.
2. A thread that has not been saved is an empty transcript.

In this step, the turn belongs to a thread. The page names the thread it is in; a new conversation gets a new id from the server, which the first event of the stream tells the page:

<!-- include: examples/docs/tutorials/web-chat-app/03-keep-threads.ts#L39-L57 -->
```ts
/** The thread the page names, or a new one. The first event tells the page which. */
export function threadOf(body: Record<string, unknown>, send: Send) {
  const named = typeof body.threadId === "string" && /^[\w-]{1,64}$/.test(body.threadId);
  const threadId = named ? (body.threadId as string) : randomUUID();
  send("thread", { id: threadId });
  return threadId;
}

export function answerInThread(provider: ModelProvider, threads: Threads): Turn {
  return async ({ message, body, send, signal }) => {
    const threadId = threadOf(body, send);
    const result = await runAgent(shopAssistant(provider.id), message, {
      providers: [provider],
      run: { signal, history: threads.load(threadId), onModelStreamEvent: forward(send) } // (1)
    });
    threads.save(threadId, result.messages.filter((m) => m.role !== "system")); // (2)
    send("done", { threadId, content: result.content });
  };
}
```

<!-- annotations -->
1. The stored transcript goes in as `history`, between the system prompt and the new message.
2. `result.messages` is the whole transcript: the system prompt, the history, the new message, and every tool call and result of the run. Keep everything but the system prompt, so a changed prompt applies to old threads too. A run that fails or is stopped saves nothing.

The page needs less than the model: each message, and the tools each answer used. `GET /threads/:id` gives it that:

<!-- include: examples/docs/tutorials/web-chat-app/03-keep-threads.ts#L59-L77 -->
```ts
/** What the page shows of a transcript: each user turn, and each answer with the tools it used. */
export function transcript(messages: readonly Message[]) {
  const turns: { role: "user" | "assistant"; text: string; tools: string[] }[] = [];
  for (const message of messages) {
    const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const text = parts.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (message.role === "user") turns.push({ role: "user", text, tools: [] });
    if (message.role !== "assistant") continue; // (1)
    if (turns.at(-1)?.role !== "assistant") turns.push({ role: "assistant", text: "", tools: [] });
    const reply = turns.at(-1)!;
    reply.text += text;
    reply.tools.push(...(message.toolCalls ?? []).map((call) => call.name));
  }
  return turns;
}

export function threadRoute(threads: Threads): Handler {
  return (_req, res, [threadId]) => json(res, 200, { id: threadId, turns: transcript(threads.load(threadId!)) });
}
```

<!-- annotations -->
1. Tool results stay on the server. An answer's tool calls become its chips.

The page keeps the thread id in `localStorage`, and draws the stored thread when it loads:

<!-- include: examples/docs/tutorials/web-chat-app/public/index.html#L110-L131 -->
```html
    // Step 3: keep the thread id, and show the stored thread after a reload.
    function remember(threadId) {
      page.threadId = threadId;
      localStorage.setItem("threadId", threadId); // (1)
    }

    async function restore() {
      if (page.threadId === null) return;
      const response = await fetch(`/threads/${encodeURIComponent(page.threadId)}`);
      if (!response.ok) return;
      const { turns } = await response.json(); // (2)
      for (const turn of turns) {
        const node = bubble(turn.role, turn.text);
        for (const name of turn.tools) chip(node, name);
      }
    }

    function newChat() {
      page.threadId = null;
      localStorage.removeItem("threadId"); // (3)
      $("#messages").replaceChildren();
    }
```

<!-- annotations -->
1. The `thread` event of each reply carries the id.
2. The page draws the turns as it drew the live ones.
3. New chat forgets the id. The next message starts a new thread.

**Checkpoint.** Turn 1 starts a thread on one server. A second server opens the same database file, as after a restart, and turn 2 continues the thread. The model was sent turn 1, its tool call and result included, and answered from it:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 3 -->
```text
turn 1 started a new thread
  page <- done     {"threadId":"<thread>","content":"Order A-1042, a desk lamp, has shipped."}
the server restarts
turn 2 on the same thread
  page <- done     {"threadId":"<thread>","content":"The desk lamp cost $42.00."}
GET /threads/<thread>
  user       Where is my order A-1042?
  assistant  [lookup_order] Order A-1042, a desk lamp, has shipped.
  user       How much did it cost?
  assistant  The desk lamp cost $42.00.
```

## 4. Ask before acting

Cancelling an order cannot be undone, so `cancel_order` waits for the customer every time:

<!-- include: examples/docs/tutorials/web-chat-app/04-ask-before-acting.ts#L18-L32 -->
```ts
/** Orders cancelled so far, as "<order> <refundTo>". Replace it with your order system. */
export const cancelled: string[] = [];

export const cancelOrder = tool({
  name: "cancel_order",
  description: "Cancel an order, and refund it to the card or as store credit.",
  inputSchema: { orderId: "string", refundTo: { type: "string", enum: ["card", "store_credit"] } },
  annotations: { risk: "high", approval: { mode: "always", reason: "Cancelling cannot be undone." } }, // (1)
  execute: ({ orderId, refundTo }: { orderId: string; refundTo: string }) => {
    const order = ORDERS[orderId];
    if (order === undefined) return { orderId, error: "No such order." };
    cancelled.push(`${orderId} ${refundTo}`);
    return { orderId, cancelled: true, refundUsd: order.totalUsd, refundTo };
  }
});
```

<!-- annotations -->
1. `mode: "always"` sends every call of this tool to the run's `approveTool` handler, with this reason. With no handler, the call is refused.

The handler sends the approval request down the stream and waits. The page's answer arrives on another request, so the waiting calls are kept by approval id:

<!-- include: examples/docs/tutorials/web-chat-app/04-ask-before-acting.ts#L34-L55 -->
```ts
export function createApprovals(timeoutMs = 300_000) {
  const waiting = new Map<string, (decision: ToolApprovalDecision) => void>(); // (1)
  const stopping = { approved: false, reason: "The server is stopping." };
  let closed = false;

  function ask(send: Send, signal: AbortSignal): ToolApprovalHandler {
    return (request) =>
      new Promise((resolve) => {
        if (closed) return resolve(stopping); // (4)
        const settle = (decision: ToolApprovalDecision) => {
          clearTimeout(timer);
          waiting.delete(request.id);
          resolve(decision);
        };
        const noAnswer = { approved: false, reason: "Nobody answered in time." };
        const timer = setTimeout(() => settle({ ...noAnswer, metadata: { declineCause: "timed_out" } }), timeoutMs);
        signal.addEventListener("abort", () => settle(noAnswer), { once: true }); // (2)
        waiting.set(request.id, settle);
        const { id, toolName, arguments: args, reason } = request;
        send("approval", { id, tool: toolName, arguments: args, reason }); // (3)
      });
  }
```

<!-- annotations -->
1. One map per server, so two servers in one process do not see each other's approvals.
2. When the page closes the connection, the waiting call is refused and leaves the map.
3. The page gets the approval id, the tool, the model's arguments and the reason. The run waits on this promise.
4. Once `close()` has run, a new approval is refused at once and the page is not asked. Step 6 calls it when the server stops.

`POST /approvals/:id` settles the call. A browser sends the calling page's `Origin`, and `server.ts` answers 403 when it is another site's, so no other page can approve a call. Besides Approve and Reject, the page can approve with changed arguments: the runtime checks them against the tool's input schema, runs the call with them, and tells the model what ran ([Edit a call before it runs](../components/approvals-and-hitl.md#edit-a-call-before-it-runs)):

<!-- include: examples/docs/tutorials/web-chat-app/04-ask-before-acting.ts#L57-L84 -->
```ts
  const route: Handler = async (req, res, [id]) => {
    const body = await readJson(req);
    const settle = waiting.get(id!);
    if (settle === undefined) return json(res, 404, { error: "No approval waits with that id." });
    const edited = body?.arguments;
    const editIsObject = typeof edited === "object" && edited !== null && !Array.isArray(edited);
    if (typeof body?.approved !== "boolean" || (edited !== undefined && !editIsObject)) {
      return json(res, 400, { error: 'Send {"approved": true, "arguments"?: {...}} or {"approved": false}.' });
    }
    const reviewerId = "customer"; // (1)
    if (!body.approved) {
      const reason = typeof body.reason === "string" ? body.reason : "The customer said no.";
      settle({ approved: false, reason, reviewerId, metadata: { declineCause: "denied" } });
    } else if (edited === undefined) settle({ approved: true, reviewerId });
    else settle({ approved: true, arguments: edited as JsonObject, reason: "The customer changed it.", reviewerId }); // (2)
    json(res, 200, { ok: true });
  };

  /** For a server that stops: refuse every approval that waits, and every one asked from now on. */
  function close() {
    closed = true;
    for (const settle of waiting.values()) settle(stopping); // (3)
  }

  return { ask, route, close, waiting: () => waiting.size };
}

export type Approvals = ReturnType<typeof createApprovals>;
```

<!-- annotations -->
1. Take the reviewer from your sign-in. It is recorded with the decision.
2. `arguments` is the whole set the call runs with, not a patch. An edit that fails the schema is refused, and the tool does not run at all.
3. Every waiting call is refused with "The server is stopping.", which the model reads as the tool's result.

The turn gives the agent the new tool and the run its handler:

<!-- include: examples/docs/tutorials/web-chat-app/04-ask-before-acting.ts#L86-L97 -->
```ts
export function answerAndAsk(provider: ModelProvider, threads: Threads, approvals: Approvals): Turn {
  return async ({ message, body, send, signal }) => {
    const threadId = threadOf(body, send);
    const result = await runAgent(shopAssistant(provider.id, [lookupOrder, cancelOrder]), message, {
      providers: [provider],
      approveTool: approvals.ask(send, signal), // (1)
      run: { signal, history: threads.load(threadId), onModelStreamEvent: forward(send) }
    });
    threads.save(threadId, result.messages.filter((m) => m.role !== "system"));
    send("done", { threadId, content: result.content });
  };
}
```

<!-- annotations -->
1. Each request gets its own handler, bound to its own stream and abort signal.

In the page, an `approval` event draws a card with the reason, one field per argument, and three buttons. Edit unlocks the fields; Approve sends them only when they were unlocked:

<!-- include: examples/docs/tutorials/web-chat-app/public/index.html#L133-L180 -->
```html
    // Step 4: show each approval with Approve, Edit and Reject, and post the decision.
    function approvalCard({ id, tool, arguments: args, reason }) {
      const card = document.createElement("form");
      card.className = "approval";
      card.innerHTML = `<p></p><fieldset disabled></fieldset>
        <button name="approve">Approve</button>
        <button name="edit" type="button">Edit</button>
        <button name="reject" type="button">Reject</button>`;
      card.querySelector("p").textContent = `${tool}: ${reason}`;
      const fields = card.querySelector("fieldset");
      for (const [key, value] of Object.entries(args)) {
        const label = document.createElement("label");
        label.textContent = `${key} `;
        const input = document.createElement("input");
        input.name = key;
        input.value = typeof value === "string" ? value : JSON.stringify(value);
        label.append(input);
        fields.append(label);
      }
      card.elements.edit.onclick = () => (fields.disabled = false); // (1)
      card.onsubmit = (event) => {
        event.preventDefault();
        const edited = fields.disabled ? {} : { arguments: readFields(fields, args) };
        decide(card, id, { approved: true, ...edited }); // (2)
      };
      card.elements.reject.onclick = () => decide(card, id, { approved: false, reason: "Keep this one." });
      return card;
    }

    function readFields(fields, original) {
      const edited = {};
      for (const [key, value] of Object.entries(original)) {
        const text = fields.elements[key].value;
        edited[key] = typeof value === "string" ? text : JSON.parse(text); // (3)
      }
      return edited;
    }

    async function decide(card, id, decision) {
      for (const control of card.elements) control.disabled = true;
      const response = await fetch(`/approvals/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(decision)
      });
      const said = decision.approved ? (decision.arguments ? "Approved with your changes." : "Approved.") : "Rejected.";
      note(card, response.ok ? said : "This request no longer waits for an answer."); // (4)
    }
```

<!-- annotations -->
1. The fields stay read-only unless the customer chooses to edit.
2. Approve without Edit sends `{"approved": true}`, so the call runs as the model made it.
3. A field that held a number or a list is parsed back from JSON.
4. A 404 means the request is not waiting any more: it timed out, or Stop ended its run.

**Checkpoint.** The first cancel ran with the customer's store credit, and the model read that the call was edited, so its answer names store credit. The second was rejected before `execute` ran, and the model read who refused it and why:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 4 -->
```text
$ Please cancel order A-1042.
page <- tool     {"id":"call_s4-1","name":"cancel_order","argumentKeys":["orderId","refundTo"]}
page <- approval {"id":"<id>","tool":"cancel_order","arguments":{"orderId":"A-1042","refundTo":"card"},"reason":"Cancelling cannot be undone."}
page -> POST /approvals/<id> {"approved":true,"arguments":{"orderId":"A-1042","refundTo":"store_credit"}}
page <- delta    "Order A-1042 is cancelled, and $42.00"
page <- delta    " is on its way to your store credit."
page <- done     {"threadId":"<thread>","content":"Order A-1042 is cancelled, and $42.00 is on its way to your store credit."}
$ Cancel order A-1043 as well.
page <- tool     {"id":"call_s4-3","name":"cancel_order","argumentKeys":["orderId","refundTo"]}
page <- approval {"id":"<id>","tool":"cancel_order","arguments":{"orderId":"A-1043","refundTo":"card"},"reason":"Cancelling cannot be undone."}
page -> POST /approvals/<id> {"approved":false,"reason":"Keep this one."}
page <- delta    "All right: order A-1043"
page <- delta    " stays as it is."
page <- done     {"threadId":"<thread>","content":"All right: order A-1043 stays as it is."}
cancelled: A-1042 store_credit
```

The test also checks the refusals:

- An unknown id, or a second decision on the same id, gets 404.
- A decision that is not `true` or `false` gets 400.
- An edit to a refund method the schema does not allow does not run.
- A request nobody answers in time is refused.

The browser test does the same round trip in Chromium. It types the message, clicks Edit, changes `refundTo`, clicks Approve and reads the final reply. Then it reloads the page and finds the thread again.

## 5. Stop a run, and cap it

The Stop button aborts the page's `fetch`:

<!-- include: examples/docs/tutorials/web-chat-app/public/index.html#L182-L188 -->
```html
    // Step 5: Stop aborts the request; the server then stops the run.
    function setBusy(busy) {
      $("#send").disabled = busy;
      $("#stop").disabled = !busy;
    }

    $("#stop").onclick = () => page.controller?.abort(); // (1)
```

<!-- annotations -->
1. Stop is enabled while a reply streams, and while an approval waits.

The server half has been there since step 1: the closed connection aborts the run's signal. The model request in flight stops, a waiting approval is refused and withdrawn, and the turn is not stored. What step 5 adds is a cap on a turn nobody stops, such as a model that calls the same tool again and again:

<!-- include: examples/docs/tutorials/web-chat-app/05-stop-and-limits.ts#L16-L35 -->
```ts
export function answerWithinLimits(provider: ModelProvider, threads: Threads, approvals: Approvals): Turn {
  return async ({ message, body, send, signal }) => {
    const threadId = threadOf(body, send);
    const result = await runAgent(shopAssistant(provider.id, [lookupOrder, cancelOrder]), message, {
      providers: [provider],
      approveTool: approvals.ask(send, signal),
      maxModelCalls: 6, // (1)
      run: { signal, history: threads.load(threadId), onModelStreamEvent: forward(send) } // (2)
    });
    threads.save(threadId, result.messages.filter((m) => m.role !== "system")); // (3)
    send("done", { threadId, content: result.content });
  };
}

export function explain(error: unknown) {
  if (error instanceof OmegaRunLimitExceededError) {
    return "That took too many steps, so I stopped. Please ask again, more simply."; // (4)
  }
  return couldNotAnswer(error);
}
```

<!-- annotations -->
1. The most model requests one turn may make. The request past it is not sent, and the run throws `OmegaRunLimitExceededError`.
2. The same signal as before: Stop still works on a capped turn.
3. A turn that hits the cap stores nothing, so the thread stays as it was.
4. The page's message for this one error. Pass `explain` to `chatRoute`, and every other error keeps the fixed message.

**Checkpoint.** Stop is pressed while the cancel waits for an answer: the run ends with an `AbortError`, the approval is withdrawn, nothing is cancelled and nothing is stored. Then a model that keeps looking up the same order is cut off after six calls:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 5 -->
```text
Stop while the approval waits
  page <- approval {"id":"<id>","tool":"cancel_order","arguments":{"orderId":"A-1043","refundTo":"card"},"reason":"Cancelling cannot be undone."}
  page aborts its request
  the run ended with AbortError
  approvals waiting: 0, orders cancelled: 0, messages stored: 0
A turn that keeps calling the model
  page <- error    {"message":"That took too many steps, so I stopped. Please ask again, more simply."}
  tool calls streamed: 6
```

## 6. Ship it

The finished server puts every route together, and adds a health check:

<!-- include: examples/docs/tutorials/web-chat-app/06-ship-it.ts#L12-L44 -->
```ts
export function createChatServer(provider: ModelProvider, threads: Threads, approvals = createApprovals()) {
  return createAppServer({
    "GET /healthz": (_req, res) => {
      threads.load("healthz"); // (1)
      json(res, 200, { ok: true });
    },
    ...pageRoutes(),
    "GET /threads/:id": threadRoute(threads),
    "POST /approvals/:id": approvals.route,
    "POST /chat": chatRoute(answerWithinLimits(provider, threads, approvals), explain)
  });
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  provider = createProviderFromModel("openai:gpt-4o-mini")
) {
  const threads = openThreads(env.THREADS_DB ?? "threads.db");
  const approvals = createApprovals();
  const server = createChatServer(provider, threads, approvals);
  const host = env.HOST ?? "127.0.0.1"; // (2)
  console.log(`listening on ${await listen(server, Number(env.PORT ?? 3000), host)}`);
  const stop = () => {
    server.close(); // (3)
    approvals.close(); // (4)
  };
  process.once("SIGTERM", stop);
  server.on("close", () => {
    process.off("SIGTERM", stop);
    threads.close();
  });
  return server;
}
```

<!-- annotations -->
1. The health check reads the database, so a database the server cannot read answers 500 instead of 200.
2. 127.0.0.1 by default, so nothing outside the machine reaches a server you are trying out. In a container, set `HOST=0.0.0.0`. When people open the app at another address, set `PAGE_ORIGIN` to it, such as `https://chat.example.com` with no slash at the end, or `server.ts` answers 403.
3. `server.close()` refuses new connections and lets the turns in flight finish; then the database closes.
4. No decision can reach a server that has stopped listening, so `approvals.close()` refuses the approvals that wait, and any asked later. The run goes on at once instead of waiting for the approval timeout, 5 minutes by default, so the model answers the customer and the turn ends.

**Checkpoint.** `main` reads `HOST`, `PORT` and `THREADS_DB`, and the health check answers:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 6 -->
```text
listening on http://127.0.0.1:<port>
GET /healthz 200 {"ok":true}
GET /        200 text/html; charset=utf-8
```

The test behind it also runs the SIGTERM handler while a cancel waits on the card. The cancel is refused and does not run at all, and the turn ends with the model's answer and is stored.

To put it behind a real address, follow [Embed an agent in a Node server](../deploy/embed-in-a-node-server.md) for the server's place in a larger app, and [Ship to production](ship-to-production.md) for the container image, the traces, the spend cap and the release gate. Put the routes behind your sign-in: [Protect an agent endpoint](../how-to/deploy/protect-an-agent-endpoint.md) checks a bearer token before the stream opens.

## Run it on a real model

Every step file runs on a real model when you run it yourself. From step 2 on, it prints the address of the page. The code does not change: a `vendor:model` argument names the model, else `OMEGA_LIVE_MODEL`, else Gemini on Vertex AI when `OMEGA_LIVE_VERTEX=1`, else OpenAI. Step 6 is the finished app.

> [!CAUTION]
> These commands call the vendor's API with your key, and the vendor bills your account. Each message makes two or three model calls.

<!-- tabs sync=provider -->
<!-- tab: OpenAI -->
```text title="Not run by CI: calls OpenAI"
export OPENAI_API_KEY="<your OpenAI API key>"
node --import tsx examples/docs/tutorials/web-chat-app/06-ship-it.ts
```
<!-- tab: Anthropic -->
```text title="Not run by CI: calls Anthropic"
export ANTHROPIC_API_KEY="<your Anthropic API key>"
node --import tsx examples/docs/tutorials/web-chat-app/06-ship-it.ts anthropic:claude-sonnet-4-6
```
<!-- tab: Google Gemini -->
```text title="Not run by CI: calls the Gemini API"
export GEMINI_API_KEY="<your Gemini API key>"
node --import tsx examples/docs/tutorials/web-chat-app/06-ship-it.ts google:gemini-3.5-flash
```
<!-- tab: Vertex AI -->
```text title="Not run by CI: calls Vertex AI"
export OMEGA_LIVE_VERTEX=1
export OMEGA_VERTEX_CREDS=/path/to/key.json
node --import tsx examples/docs/tutorials/web-chat-app/06-ship-it.ts
```

The project comes from the key file, or from `OMEGA_VERTEX_PROJECT` when you set it. [Use Vertex AI](../how-to/models/use-vertex-ai.md) covers the service account.
<!-- /tabs -->

Then open `http://127.0.0.1:3000`, and ask "Where is my order A-1042?", then "Please cancel it." A live model writes its own sentences, and may ask you which refund you want before it calls `cancel_order`. The approval card appears whenever it calls `cancel_order`.

One run of step 6 on `vertex:gemini-3.5-flash`, on 2026-10-06, made 4 model calls. A real Chromium asked both questions and clicked Approve on the card. This is the page's text at the end, one line per element; the card's two fields hold the model's arguments, which page text does not show:

```text title="Captured output (yours will differ)"
Shop assistant
Where is my order A-1042?
lookup_order
Your order A-1042 for a desk lamp has been shipped.
Please cancel it.
cancel_order
cancel_order: Cancelling cannot be undone.
orderId
refundTo
Approve
Edit
Reject
Approved.
I have successfully cancelled your order A-1042 and refunded the $42.00 to your card.
Send
Stop
New chat
```

What to look at:

- Each answer follows the tool it used: `lookup_order` for the status, `cancel_order` for the cancel.
- The card came up before anything was cancelled. The answer below `Approved.` comes from the call that ran after the click.
- This model did not ask which refund you want, and its answer says the money went to the card. Click Edit on the card to change `refundTo` before you approve.
- The order had shipped, and `cancel_order` cancelled it anyway: the tool checks only that the order exists. A real shop's tool checks the status too.

## Challenges

1. Orders over $100 are cancelled by phone, not in the chat. Refuse those cancels before the page is asked, and keep asking the customer about the rest.

<details><summary>Solution</summary>

<!-- include: examples/docs/tutorials/web-chat-app/challenges/01-policy-first.ts#L6-L21 -->
```ts
export function refuseLargeCancels(approvals: Approvals, limitUsd = 100): Approvals {
  return {
    ...approvals,
    ask(send, signal) {
      const person = approvals.ask(send, signal);
      return (request, context) => {
        const order = ORDERS[String(request.arguments.orderId)];
        if (request.toolName === "cancel_order" && order !== undefined && order.totalUsd > limitUsd) {
          const reason = `Orders over $${limitUsd} are cancelled by phone, not in the chat.`;
          return { approved: false, reason, reviewerId: "cancel-policy" }; // (1)
        }
        return person(request, context); // (2)
      };
    }
  };
}
```

<!-- annotations -->
1. The policy answers first. The page does not see this request, and the model reads the reason.
2. Every other call goes to the person, as before. Pass `refuseLargeCancels(createApprovals())` to `createChatServer`.

</details>

2. A customer asks the shop to forget a conversation. Add `DELETE /threads/:id`, which erases the stored thread.

<details><summary>Solution</summary>

<!-- include: examples/docs/tutorials/web-chat-app/challenges/02-forget-a-thread.ts#L7-L25 -->
```ts
export function openForgettingThreads(file: string) {
  const threads = openThreads(file);
  const db = new DatabaseSync(file);
  const remove = db.prepare("DELETE FROM threads WHERE id = ?");
  return {
    ...threads,
    forget: (threadId: string) => Number(remove.run(threadId).changes) > 0, // (1)
    close() {
      db.close();
      threads.close();
    }
  };
}

export function forgetRoute(threads: { forget(threadId: string): boolean }): Handler {
  return (_req, res, [threadId]) => {
    res.writeHead(threads.forget(threadId!) ? 204 : 404).end(); // (2)
  };
}
```

<!-- annotations -->
1. True when a thread was there to delete.
2. 204 when the thread is gone, 404 when there was none. New chat in the page can call it before it forgets the id.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - No React hooks package and no adapter for the AI SDK UI message stream ship with Omega. The page here is plain JavaScript over server-sent events; a React or Vue page reads the same stream with the same `fetch` loop.
> - Waiting approvals live in the server's memory. A clean stop refuses them, a crash loses them with the runs that wait on them, and a decision must reach the process that holds its run.
> - The routes check no sign-in, and a thread id is the only key to its transcript. Put them behind your authentication.
> - Two turns on one thread at the same time each save their own transcript, and the last one wins. Nothing trims a long thread: see [Long conversations](../components/short-term-memory.md#long-conversations).

## What you learned

- Without an output-stage check or active final-answer verifier, `onModelStreamEvent` reports live text pieces and tool calls. With either check, it publishes tool presentation before dispatch and terminal text after checks ([Publication after checks](../components/streaming.md#publication-after-checks)). Server-sent events carry these publications to the page.
- A conversation is the transcript you store and send back as `history`. `result.messages` holds it, tool turns included.
- A tool with `approval: { mode: "always" }` waits for `approveTool`. The handler can wait on a person, and a decision can carry edited `arguments`, which the runtime checks against the schema before the call runs.
- The run's `signal` stops it from outside, and `maxModelCalls` stops it from inside.

## Next steps

<!-- cards -->
- [Ship to production](ship-to-production.md): evals, a spend cap, traces, a container image and a release gate.
- [Approvals and human in the loop](../components/approvals-and-hitl.md): approval policies, and requests and grants recorded in a permission store.
- [Streaming](../components/streaming.md): every stream event, and which providers emit them.
- [Embed an agent in a Node server](../deploy/embed-in-a-node-server.md): the server patterns this app is built on.
<!-- /cards -->
