# Approve tool calls from a web UI
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts applies-to=sdk -->

Pause a run at a risky tool call, show the call to a person in your web page, and continue the run with their decision.

## When to use

- **An agent must not refund, delete or send anything** before someone clicks Approve ([steps](#steps)).
- **The reviewer works in your web app,** not a terminal ([Show the approval in the page](#show-the-approval-in-the-page)).
- **A refusal should reach the model,** so it can tell the user ([Apply the decision the page posts](#apply-the-decision-the-page-posts)).

<details><summary>Source</summary>

The live test serves the page's `askTheBrowser()` and `decide()` and runs its `chat()` in a real Chromium, with the agent on a real model; the test clicks the card's buttons: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs --test examples/docs/how-to/deploy/hd/browser.live.test.ts`. CI does not run it. Recorded on Gemini 3.5 Flash: the card showed `refund_order {"amountUsd":30,"orderId":"A-30"}: Refunds move money.`; Approve ran it. For $500, Refuse kept the tool from running and the model said the refund was refused.

</details>

## When not to use

- **The reviewer is at the terminal** ([Require approval](../tools/require-approval.md)).
- **Nobody is online when the agent runs.** Queue the request ([Keep approvals across restarts](../tools/keep-approvals-across-restarts.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- [Stream events to a browser](stream-events-to-a-browser.md): this page reuses its `openEventStream` and `readEvents` helpers, and adds an `approval` event to the stream.
- [Approvals and human in the loop](../../components/approvals-and-hitl-options.md#approvetool) explains `approveTool` and every field of a request and a decision.

## Steps

<!-- steps -->
### Mark the tool as needing a person

<!-- include: examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts#L3-L31 -->
```ts
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  agent,
  runAgent,
  tool,
  type ToolApprovalDecision,
  type ToolApprovalHandler
} from "@omega/core";
import { openEventStream, readEvents, type Send } from "./stream-events-to-a-browser.ts";

// Step 1: a tool that always needs a person.
export const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order in full.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: { approval: { mode: "always", reason: "Refunds move money." } }, // (1)
  execute: ({ orderId, amountUsd }: { orderId: string; amountUsd: number }) => ({
    orderId,
    refundedUsd: amountUsd
  })
});

export const supportAgent = agent({
  name: "Support agent",
  instructions: "Refund an order when the customer asks, then confirm in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [refundOrder]
});
```

<!-- annotations -->
1. `mode: "always"` sends every call of this tool to the run's `approveTool`, with this reason.

### Send each approval to the page, and wait

<!-- include: examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts#L33-L53 -->
```ts
// Step 2: send each approval to the browser, and wait for its answer.
const waiting = new Map<string, (decision: ToolApprovalDecision) => void>();

export function askTheBrowser(send: Send, signal: AbortSignal, timeoutMs = 300_000) {
  const handler: ToolApprovalHandler = (request) =>
    new Promise((resolve) => {
      const settle = (decision: ToolApprovalDecision) => {
        clearTimeout(timer);
        waiting.delete(request.id);
        resolve(decision);
      };
      const noAnswer = { approved: false, reason: "Nobody answered in time." };
      const timedOut = { ...noAnswer, metadata: { declineCause: "timed_out" } };
      const timer = setTimeout(() => settle(timedOut), timeoutMs); // (1)
      signal.addEventListener("abort", () => settle(noAnswer), { once: true }); // (2)
      waiting.set(request.id, settle);
      const { id, toolName, arguments: args, reason } = request;
      send("approval", { id, tool: toolName, arguments: args, reason }); // (3)
    });
  return handler;
}
```

<!-- annotations -->
1. With no answer in five minutes, the call is refused. `declineCause: "timed_out"` tells the model that nobody answered.
2. When the page closes, the run is aborted, and this clears the waiting entry and its timer.
3. The page gets the approval id, the tool, its arguments and the reason. The run waits on this promise.

### Apply the decision the page posts

<!-- include: examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts#L55-L85 -->
```ts
// Step 3: apply the decision the browser posts.
async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export async function decide(req: IncomingMessage, res: ServerResponse, id: string) {
  const body = await readJson(req);
  const settle = waiting.get(id);
  if (settle === undefined) return json(res, 404, { error: "No approval waits with that id." });
  if (typeof body?.approved !== "boolean") {
    return json(res, 400, { error: 'Send {"approved": true} or {"approved": false}.' });
  }
  const reviewerId = "reviewer"; // (1)
  if (body.approved) settle({ approved: true, reviewerId });
  else {
    const reason = typeof body.reason === "string" ? body.reason : "The reviewer refused.";
    settle({ approved: false, reason, reviewerId, metadata: { declineCause: "denied" } }); // (2)
  }
  json(res, 200, { ok: true });
}
```

<!-- annotations -->
1. Take the reviewer from your sign-in, as in [Protect an agent endpoint](protect-an-agent-endpoint.md). It is recorded with the decision.
2. The `reason` is what the model reads. `declineCause: "denied"` tells it a person refused the call.

### Stream the run with this handler

<!-- include: examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts#L87-L126 -->
```ts
// Step 4: stream the run, with the approval handler for this request.
export const PAGE_ORIGINS = ["http://127.0.0.1:3000", "http://localhost:3000"]; // where your page is served from

export function createApprovalServer(timeoutMs?: number): Server {
  return createServer(async (req, res) => {
    const { origin } = req.headers;
    if (origin !== undefined && !PAGE_ORIGINS.includes(origin)) return json(res, 403, { error: "Wrong origin." }); // (1)
    const decision = /^\/approvals\/([\w-]+)$/.exec(req.url ?? "");
    if (req.method === "POST" && decision !== null) return decide(req, res, decision[1]!);
    if (req.method !== "POST" || req.url !== "/chat") return json(res, 404, { error: "No route." });
    const message = (await readJson(req))?.message;
    if (typeof message !== "string") return json(res, 400, { error: 'Send {"message": "..."}.' });
    const send = openEventStream(res);
    const caller = new AbortController();
    res.on("close", () => caller.abort());
    try {
      const result = await runAgent(supportAgent, message, {
        approveTool: askTheBrowser(send, caller.signal, timeoutMs), // (2)
        run: {
          signal: caller.signal,
          onModelStreamEvent: (event) => {
            if (event.kind === "model.stream.delta") send("delta", event.content);
          }
        }
      });
      send("done", { content: result.content });
    } catch (error) {
      console.error(error);
      if (!caller.signal.aborted) send("error", { message: "The agent could not answer." });
    }
    res.end();
  });
}

export async function main(port = 3000) {
  const server = createApprovalServer();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`POST http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`);
  return server;
}
```

<!-- annotations -->
1. Browsers send the calling page's `Origin`, so another site cannot start a run or approve a call.
2. Each request gets its own handler, bound to its own stream and abort signal.

### Show the approval in the page

<!-- include: examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts#L128-L150 -->
```ts
// Step 5: in the browser, show each approval and post the reviewer's answer.
export interface Approval {
  readonly id: string;
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly reason: string;
}

export async function chat(
  base: string,
  message: string,
  review: (approval: Approval) => Promise<{ approved: boolean; reason?: string }>,
  onEvent: Send
) {
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(body) });
  for await (const { event, data } of readEvents(await post("/chat", { message }))) {
    onEvent(event, data);
    if (event !== "approval") continue;
    const approval = data as Approval;
    await post(`/approvals/${approval.id}`, await review(approval)); // (1)
  }
}
```

<!-- annotations -->
1. `review` is your page's dialog: it shows the tool, the arguments and the reason, and resolves with the reviewer's choice.
<!-- /steps -->

<details><summary>Source</summary>

The runtime builds the request with a new `approval_` id, awaits the handler, and rejects the run when its signal aborts during the wait: `packages/core/src/runtime.ts:10938-10947`, `packages/core/src/runtime.ts:11016-11033`. It keeps only `approved`, `reason`, `reviewerId`, `metadata`, a reviewer's `response` and `result`, and an approval's edited `arguments` of the decision: `packages/core/src/approval-arguments.ts:55-88`. A refusal becomes a failed tool result whose `refusedBy` comes from `declineCause`: `packages/core/src/runtime.ts:11512-11544`.

</details>

## Check that it works

The check starts the server and plays the page twice: the reviewer approves a $30 refund and refuses a $500 one. The model's four turns are recorded OpenAI responses, so no key and no network are needed:

<!-- verified-by: examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui-check.ts -->
```text
$ ask: Refund order A-7, it arrived broken.
browser <- approval {"id":"<id>","tool":"refund_order","arguments":{"orderId":"A-7","amountUsd":30},"reason":"Refunds move money."}
browser -> POST /approvals/<id> {"approved":true}
browser <- delta "Done: order A-7 is"
browser <- delta " refunded, $30."
browser <- done {"content":"Done: order A-7 is refunded, $30."}
$ ask: Refund order B-9.
browser <- approval {"id":"<id>","tool":"refund_order","arguments":{"orderId":"B-9","amountUsd":500},"reason":"Refunds move money."}
browser -> POST /approvals/<id> {"approved":false,"reason":"Over the $100 limit: a manager must approve."}
browser <- delta "I could not refund order B-9:"
browser <- delta " a manager has to approve it."
browser <- done {"content":"I could not refund order B-9: a manager has to approve it."}
tool results the model saw:
  {"orderId":"A-7","refundedUsd":30}
  {"approval":"rejected","refusedBy":"operator","promptShown":true,"reason":"Over the $100 limit: a manager must approve."}
```

The approved call ran, and the model was shown its result. The refused call did not run: the model was shown who refused it and why, and answered the customer from that. The edge cases use the same `createApprovalServer` and `readEvents` on `127.0.0.1`: a 50 ms timeout, a closed page, an unknown id and two decisions on one id:

<!-- verified-by: examples/docs/how-to/tools/ht2/approve-tool-calls-from-a-web-ui-edges.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/approve-tool-calls-from-a-web-ui-edges.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/approve-tool-calls-from-a-web-ui-edges.ts -->
```text
timeout 50 ms: events approval, delta, done
  the model read {"approval":"rejected","refusedBy":"no_answer","promptShown":true,"reason":"Nobody answered in time."}
page closed, then POST /approvals/<id>: 404
POST /approvals/approval_unknown: 404
first decision: 200
second decision on the same id: 404
```

A timeout refuses the call with `refusedBy: "no_answer"`. A closed page aborts the run.

<details><summary>Source</summary>

`askTheBrowser` settles the wait on the timer, on the request's abort signal, or on a posted decision, and each path removes the id from the waiting map (`examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts:37-48`). `decide` answers 404 when the id is not in that map (`examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts:72-74`), and the server aborts the run when the response closes (`examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts:101`).

</details>

## Variations

<!-- tabs -->
<!-- tab: Decide later -->
Here the run keeps the request open while it waits for the reviewer's answer. When the decision can take hours, let the run finish instead: queue the call in a file-backed inbox, and have the web page list `controller.store.listRequests({ status: "pending" })` and call `controller.approve(id, { reviewerId })`. The approval's grant covers later calls for as long as the tool's permission declares. [Keep approvals across restarts](../tools/keep-approvals-across-restarts.md) builds that inbox, and [Cookbook 13](../../../../examples/cookbook/13-durable-approval-inbox/README.md) runs it with the CLI.
<!-- /tabs -->

<details><summary>Source</summary>

The controller's store lists requests, and `approve` and `reject` decide one: `packages/core/src/permissions.ts:210`, `packages/core/src/permissions.ts:711-718`. A grant lasts for the most restrictive duration among the tool's permissions: `packages/core/src/permissions.ts:1232-1237`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The waiting approvals live in the server's memory, and a restart loses them with the runs that wait on them. Run one server process, or route each decision to the process that holds its run.
> - This page's buttons approve or refuse a call as the model made it. A decision can also carry edited `arguments` ([Edit a call before it runs](../../components/approvals-and-hitl.md#edit-a-call-before-it-runs)), and a handler can answer in the tool's place ([how](../tools/require-approval.md#answer-in-the-tools-place)); this page's `decide` route passes no such answer. [Details](../../help/known-issues.md#an-approval-cannot-answer-in-the-tools-place)
> - The routes do not check who decides: put them behind your authentication.

## If something goes wrong

- **The run ends with the call refused as `Tool approval is required, but no approval handler is configured.`** The run had no `approveTool`.
- **403 `Wrong origin.`** The address in your browser is not in `PAGE_ORIGINS`: add it. Behind a proxy, use the public one.
- **The decision gets 404 `No approval waits with that id.`** The approval was already decided, timed out, or its page closed, or the decision reached another server process.
- **An `error` event with `The agent could not answer.`** The model call failed: see the server's log and [Model provider errors](../../help/troubleshooting/model-provider-errors.md).

<details><summary>Source</summary>

With no handler, the runtime refuses with that message: `packages/core/src/runtime.ts:11029-11032`.

</details>

## Related

<!-- cards -->
- [Approvals and human in the loop](../../components/approvals-and-hitl.md#ask-a-person): approval policies, requests and decisions.
- [Stream events to a browser](stream-events-to-a-browser.md): the event stream this page extends.
- [Approvals](../../deploy/approvals.md): routes, CLI and refusals.
- [Keep approvals across restarts](../tools/keep-approvals-across-restarts.md): approvals that outlive the run.
- [Cookbook 13](../../../../examples/cookbook/13-durable-approval-inbox/README.md): a file-backed approval inbox, approved from the CLI.
- [Build a web chat app](../../tutorials/web-chat-app.md): next, these approvals in a whole chat page, with edited arguments, threads and a Stop button.
<!-- /cards -->
