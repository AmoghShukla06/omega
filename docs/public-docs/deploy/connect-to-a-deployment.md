# Call a deployed agent from code
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/connect-to-a-deployment/call.ts applies-to=sdk -->

Run a deployed agent from your own code with `connect`, or give it to another agent as a tool with `asTool`, when a program rather than a person should ask it.

## Before you start

- A deployment, such as the one [Deploy to a control plane in five minutes](quickstart.md) makes, and `@omega/sdk` ([Installation](../get-started/installation.md)).
- The deployment's URL and its token file. With `--json`, `omega deploy` prints them as `url` and `tokenFile`; save that output to a file:

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/call.test.ts -->
```bash
omega deploy --control-plane https://deploy.example.com --token-file ~/deploy-token \
  --json > ~/support-bot.json
```

`omega deploy --local-docker --json` prints the same two fields. The token file holds the deployment's access token, not the workspace token. `omega deploy rotate-token` replaces it (with `--local-docker` for a local deployment); `omega deploy teardown --local-docker` without `--keep-data` deletes it.

## Steps

<!-- steps -->
### Connect

`connect` takes the deployment's URL and the token file's contents. It sends the token only as `Authorization: Bearer`, only to that URL, and follows no redirect. Nothing is sent before you call a method.

<!-- include: examples/docs/deploy/connect-to-a-deployment/call.ts#L3-L11 -->
```ts
import { readFileSync } from "node:fs";
import { agent, asTool, connect, runAgent, type RemoteAgentClient } from "@omega/sdk";

// Step 1: connect with the deployment's URL and the contents of its token file.
export function connectTo(file: string): RemoteAgentClient {
  const deployment = JSON.parse(readFileSync(file, "utf8")) as { url: string; tokenFile: string };
  const token = readFileSync(deployment.tokenFile, "utf8").trim();
  return connect(deployment.url, { token });
}
```

### Run the deployed agent

`runs.wait` starts a run of the `support` entry and waits for it to end. It asks for the response head early (`Prefer: respond-early`), so `onRunCreated` gets `{ run_id, thread_id }` while the run goes on; a run that fails after that head throws the same `RemoteAgentError` as without it. A failing callback throws `callback_failed` with the run's `runId` and `threadId`; Python's `on_run_created` works the same way. The [SDK reference](../reference/sdk-api.md) lists `connect` with the rest of `@omega/sdk`.

<!-- include: examples/docs/deploy/connect-to-a-deployment/call.ts#L14-L18 -->
```ts
export async function ask(support: RemoteAgentClient, question: string) {
  const run = await support.runs.wait({ entry: "support", input: question });
  console.log(run.status, JSON.stringify(run.output));
  return run;
}
```

### Stream a run

`runs.stream` starts a run and returns a stream for `for await`. It yields:

| Part | `id` | Meaning |
| --- | --- | --- |
| each run event | its number, as a string | `data` is the event. |
| `studio.replayed` | none | The end of the stored events. |
| `studio.end` | none | The status the run stopped with; the last part. |

<!-- include: examples/docs/deploy/connect-to-a-deployment/stream.ts#L4-L17 -->
```ts
// Start the run and read its stream to the end.
export async function streamAnswer(support: RemoteAgentClient, question: string) {
  const stream = await support.runs.stream({ entry: "support", input: question });
  const parts: Array<{ event: string; id: string | undefined }> = [];
  for await (const part of stream) parts.push({ event: part.event, id: part.id });
  return { runId: stream.run.id, lastEventId: stream.lastEventId(), parts };
}

// Open the same run again after the last id you saved: only later parts arrive.
export async function resumeAfter(support: RemoteAgentClient, runId: string, lastEventId: string) {
  const events: string[] = [];
  for await (const part of support.runs.joinStream(runId, { lastEventId })) events.push(part.event);
  return events;
}
```

Python ([Connect from Python](connect-from-python.md#read-a-stream)) matches:

| | TypeScript | Python |
| --- | --- | --- |
| Start a run | `await runs.stream(body)` | `runs.stream(body)` |
| The started run | `stream.run` | `stream.run` |
| Last id read | `stream.lastEventId()` | `stream.last_event_id` |
| Resume | `runs.joinStream(runId, { lastEventId })` | `runs.join_stream(run_id, last_event_id=...)` |

Closing a stream leaves the run going. See also the [raw HTTP stream](../how-to/deploy/call-a-deployment-with-langgraph-names.md#read-a-runs-event-stream-over-http).

<details><summary>Source</summary>

The stream and its `run`: `packages/sdk/src/remote/client.ts:1400-1404`; `lastEventId()` and `close()`: `packages/sdk/src/remote/types.ts:2310-2315`; the run stream route: `packages/studio/src/stream/run-stream.ts:28-61`.

</details>

### Answer an approval

A run that stops at an approval stays `waiting` for a decision. [Answer an approval over HTTP](answer-an-approval.md) lists its pending interrupt and approves or rejects it with `curl`.

### Use a graph-shaped client

For a graph-shaped interface, wrap the connected client with `remoteGraph`: `const graph = remoteGraph(support, { entry: "support" });`. `graph.withConfig({ configurable: { thread_id: "thread-1" } })` binds a facade to an existing thread.

- `invoke` returns the output of a `succeeded` run; a `waiting` run returns `{ __interrupt__, runId }`; other statuses throw `RemoteAgentError` with code `run_not_succeeded`.
- `stream(input, {}, { streamMode: "values" })` returns an async iterable of `RemoteStreamPart`; closing it closes the stream.
- `getState()` returns the latest thread state, and `getStateHistory()` returns one page of raw checkpoint states.

Both need `configurable.thread_id`; any call with `configurable.checkpoint_id` fails `invalid_request`.

### Give it to another agent

`asTool` wraps the deployment as a tool in the shape `tool()` returns. Each call starts a background run, follows its stream to the end and returns its output. A run that does not succeed fails the call; stopping the caller cancels the deployed run.

<!-- include: examples/docs/deploy/connect-to-a-deployment/call.ts#L21-L33 -->
```ts
export function triage(support: RemoteAgentClient) {
  const supportTool = asTool(support, {
    name: "support_agent",
    description: "Answers questions about orders.",
    entry: "support"
  });
  return agent({
    name: "Triage",
    instructions: "Ask support_agent about any order, then pass its answer on.",
    model: "openai:gpt-4o-mini",
    tools: [supportTool]
  });
}
```

When the runtime gives the call an id, the run starts with an Idempotency-Key made from it and the calling run's id. The key replays the first run for 24 hours, even a cancelled or failed one, so a stopped call does not rerun under the same call id.

### Run both

<!-- include: examples/docs/deploy/connect-to-a-deployment/call.ts#L36-L42 -->
```ts
export async function main(file = process.argv[2] ?? "support-bot.json") {
  const support = connectTo(file);
  const run = await ask(support, "Where is order 7?");
  const result = await runAgent(triage(support), "Where is order 7?");
  console.log(result.content);
  return { run, result };
}
```
<!-- /steps -->

## Check that it works

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/call.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/connect-to-a-deployment/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/connect-to-a-deployment/check.ts timeout=120 -->
```text
succeeded "Echo: Where is order 7?"
Support says: Echo: Where is order 7?
```

The first line is the deployed agent's run, with its status and output (`support-bot` is on the `echo` model, which repeats the question); the second is the calling agent's reply. In CI, the deploy command runs against a stand-in control plane, and the calling model's answers are recorded. `omega serve` on `127.0.0.1` serves the same project, given the saved token's `sha256:` digest as a deployment's container gets it.

## If something goes wrong

A refusal is a `RemoteAgentError` with the server's `status`, `code` and `details`; `isRemoteAgentError(error, code)` checks one. No error carries the token.

| Code | When | What to do |
| --- | --- | --- |
| `invalid_token` | The token is empty, it is the token's `sha256:` digest, or it has a space, a line break or a non-ASCII character; or the server answered 401 `invalid_token` because it does not accept the token (malformed, unknown, expired or a digest). A LangGraph route (`{"detail":"Unauthorized"}`) and an A2A HTTP+JSON route (`UNAUTHENTICATED`) send no code in that 401 body; there the `WWW-Authenticate: Bearer error="invalid_token"` challenge marks it. | Pass the token file's contents. The digest is what the server checks tokens against. |
| `invalid_url` | The URL is not an `http` or `https` URL, or it has a user name, a password, a query or a fragment. | Pass the URL `omega deploy` printed, and the token as `{ token }`. |
| `unauthorized` | The request carried no token, or the deployment's project authentication refused it (HTTP 401). | Read the token file again: on a control plane, `omega deploy rotate-token` replaces the token. With project authentication (the message starts `No valid project identity.`), keep the bearer and send a user credential in `x-omega-project-authorization`; from the CLI, add `--project-auth-file`, as [project authentication](project-auth.md) describes. |
| `redirect_refused` | The URL answered with a redirect, which the client does not follow. | Connect to the deployment's own URL. |
| `network_error` | Nothing answered at the URL. | Check the URL, and that `omega deploy status` reports the deployment live. |

### A digest sent to the server

`connect` refuses a `sha256:` digest before sending. Other code that sends it as a bearer token gets the server's 401. Here `URL`, `TOKEN` and `RUN_ID` are set as in [Answer an approval over HTTP](answer-an-approval.md#start-a-run):

<!-- verified-by: examples/docs/deploy/connect-to-a-deployment/stream.test.ts -->
```bash
DIGEST=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)
curl -si -H "Authorization: Bearer sha256:$DIGEST" "$URL/studio/v1/runs/$RUN_ID"
```

```text
HTTP/1.1 401 Unauthorized
cache-control: no-store
x-content-type-options: nosniff
www-authenticate: Bearer error="invalid_token"
content-type: application/json; charset=utf-8
content-length: 250

{"error":{"code":"invalid_token","message":"This request's bearer token is not accepted by this agent server. Pass the bearer token itself, not its sha256 digest: the contents of the token file that omega serve token wrote or omega deploy printed."}}
```

On protected Studio routes, default bearer authentication returns 401 `invalid_token` for a rejected nonblank `Authorization` header, including one with a wrong serve token or a digest sent as the bearer. An absent or blank header gets 401 `unauthorized`.

<details><summary>Source</summary>

The SDK refusal: `packages/sdk/src/remote/client.ts:2141-2145`. The server's check hashes the presented bearer value: `packages/agent-server/src/serve/revision-control.ts:9-16`, `packages/studio-protocol/src/auth.ts:49-54`; the 401 and its challenge: `packages/agent-server/src/serve/front-server.ts:519-524`, `packages/agent-server/src/serve/auth/credential-refusal.ts:18-43`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `connect` and `asTool` are new in `@omega/sdk`: their names and options may still change before the package is published.

## Related

- [Deploy to a control plane in five minutes](quickstart.md).
- [`omega deploy`](../reference/cli/deploy.md).
- [SDK and core exports](../reference/sdk-api.md).
- [Record feedback on a run from code](../how-to/deploy/record-run-feedback.md).
- [Answer an approval over HTTP](answer-an-approval.md).
