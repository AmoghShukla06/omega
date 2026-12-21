# @omega/sdk

A small, stable package for building governed agents with Omega: durable harnesses, agent processes, societies, governed commands, `runAgent`, `tool` and typed errors, plus clients for a deployed agent and project deployments. The runtime client is `connect`/`asTool`; `DeploymentClient` reuses the existing project control-plane client through a narrow `@omega/agent-server/deploy-client` export. Framework functions come from `@omega/core`; this facade does not duplicate either implementation.

## Install

Install `@future-agi/omega-sdk` from public npm with `npm install @future-agi/omega-sdk`. The hosted-server requirement for managed-agent specs, under "What is in it", still applies. To use it from a source checkout instead, follow the steps below.

### First run from a source checkout

Use Node.js 22.18.0 or later and the repository's pinned pnpm 10.12.1. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
node packages/sdk/examples/quickstart.mjs
node packages/cli/bin/omega.mjs --version
```

The [SDK quickstart](examples/quickstart.mjs) imports `defineHarness` from the built facade,
starts a governed agent, writes and verifies a local report, then stops the harness and removes
its temporary directory. It uses no model key. Its success condition is a `passed` verification
receipt and a `promote` decision; it exits nonzero if either is missing. This checks a local
command, not model quality. The separate CLI command checks the entry declared by its package
manifest; no global `omega` install is needed for either command.

In checkout examples, import the built facade with a relative path to `packages/sdk/dist/index.js`.
An installed package consumer imports the package root instead; the only export subpath is `.`.
Do not install the private workspace coordinates from a public registry.

### Package-root example

Once the SDK is installed from your package channel, save this as `first-run.mjs` in the consuming
project and run `node first-run.mjs`. The import below is the workspace spelling; release packaging
substitutes the package channel's SDK name. Do not copy it into an npm install command.
It runs one local Node.js command and persists its receipt under `.omega/first-run`.

<!-- sdk-first-run -->
```js
import { defineHarness } from "@omega/sdk";

const harness = await defineHarness({ name: "first-run", rootDir: ".omega/first-run", sandbox: "local" }).start();
try {
  const result = await harness.runGovernedCommand({
    command: process.execPath,
    args: ["-e", "process.exit(0)"],
    label: "first-run"
  });
  console.log(result.receipt.status);
  if (result.receipt.status !== "passed") process.exitCode = 1;
} finally {
  await harness.stop();
}
```

This example checks a process exit status, not an LLM response. For a prompt-and-tools agent use
`agent`, `tool` and `runAgent` with a configured provider. `createOmegaAgent` is the separate assembled
agent API exported by the [`agent-harness` workspace package](../agent-harness/package.json) at its
package root and `./agents` subpath, not by core or this SDK facade.

## Example

The excerpts below are parts of a larger runnable program, not standalone files.
From [cookbook 31](../../examples/cookbook/31-verified-claims/README.md), which runs without an API key: a durable harness whose `rootDir` keeps the memory event log and the promotion ledger across restarts.

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L28-L32 -->
```js
// 1. A durable harness. `rootDir` holds the memory event log (memory/events.jsonl) and the promotion
//    ledger (promotion/decisions.jsonl), so tiers survive a restart.
export async function startHarness(rootDir) {
  return defineHarness({ name: "config-auditor", rootDir, sandbox: "local" }).start();
}
```

The same cookbook asks the harness for a read-only memory view. Views hide unverified claims by default, so only facts that passed a check reach the next session:

<!-- include: examples/cookbook/31-verified-claims/index.mjs#L152-L156 -->
```js
// 6. What the next session is told: a memory view over the scope. Views hide unverified claims by
//    default (includeUnverified: false), so only promoted facts appear.
export function verifiedFacts(harness) {
  return harness.defineMemoryView({ id: "billing-facts", scope: SCOPE }).entries();
}
```

## What is in it

- `defineHarness(config).start()`: boots a durable, governed runtime (reality harness, promotion ledger, process kernel, memory log, sandbox, society scheduler). Save the returned handle as `harness`; its methods bind the internal dependencies for you. `defineAgentProcess`, `defineSociety`, `defineMemoryView` and `runGovernedCommand` are not top-level SDK exports.
- `harness.defineAgentProcess`: a one-file agent process with a governed context (sandboxed exec, scoped memory and artifacts, `verify` against reality, budgets). Budgets are checked when the process reports spend with `ctx.recordSpend`, which throws `budget_exceeded` once a limit is crossed. See [governed processes](../../docs/public-docs/orchestration/governed-processes.md) and [cookbook 44](../../examples/cookbook/44-crash-recovering-governed-process/README.md).
- `harness.defineSociety`: admits a roster of processes and returns a governed handle; it does not run anything by itself. See [societies](../../docs/public-docs/orchestration/society.md) and [cookbook 51](../../examples/cookbook/51-governed-crew-roster/README.md).
- `harness.defineMemoryView`: reads a scoped memory view; the verified-facts example above uses this bound method.
- `harness.runGovernedCommand`: setup, a command whose exit code is the ground truth, artifacts and a promotion decision, in one call. Call `await harness.stop()` when finished.
- `createOmega`, `agent`, `runAgent` and `tool`: the plain agent API from `@omega/core` ([cookbook 01](../../examples/cookbook/01-first-agent/README.md)).
- `toManagedAgentSpec`: maps a one-file agent definition to a managed-agent spec. Running that spec needs the managed daemon, which **needs a hosted Omega server**.
- `HarnessSdkError`, `SandboxError`, `RealtimeRoomError`, `isHarnessSdkError` and `isRealtimeRoomError`.
- `connect`, `asTool`, `RemoteAgentError` and `isRemoteAgentError`: the client for a deployed agent, below.
- `DeploymentClient`, `DeploymentClientError` and their types: project deployment operations against an `omega-deploy/1` control plane.

Every export is listed in the [SDK reference](../../docs/public-docs/reference/sdk-api.md).

## LangGraph-style client constructor

```ts
import { Client } from "@omega/sdk";

const client = new Client({ apiUrl: "https://agent.example.com", apiKey: "YOUR_BEARER_TOKEN" });
const entries = await client.entries();
```

`Client` delegates to one `connect(apiUrl, { token: apiKey })` client and exposes the same
resources and methods, including `store` and `evaluators`. Construction sends no request;
empty or non-string `apiUrl` values fail with `invalid_request`. A valid bearer token is
still required: omitting `apiKey` fails with the existing `invalid_token` error.
Existing server refusal status, code and details are unchanged; the wrapper adds no retries.

`ClientOptions` also takes request settings that apply to every request the client sends.
`connect(url, { token, fetch, defaultHeaders, timeoutMs, connectTimeoutMs, onRequest })` takes the same ones:

```ts
const client = new Client({
  apiUrl: "https://agent.example.com",
  apiKey: "YOUR_BEARER_TOKEN",
  defaultHeaders: { "x-team": "support" },
  timeoutMs: 30_000,
  onRequest: (url, init) => ({ ...init, headers: { ...init.headers, "x-path": url.pathname } }),
  callerOptions: { fetch: (input, init) => fetch(input, init) }
});
```

| Option | Effect |
| --- | --- |
| `defaultHeaders` | Sent on every JSON request and event-stream connection. A request's own `headers` win over them. A `null` or `undefined` value leaves the header out. Names the client sets itself are refused with `invalid_request` when the client is built; see the header rule below. Read once, when the client is built. |
| `timeoutMs` | Aborts a JSON request that has not answered in time with a `TimeoutError`, a whole number of milliseconds from 1 to 2147483647. A request's own `signal` still aborts it, whichever comes first. Event streams are not cut off by it; they use `idleTimeoutMs`. The blocking `runs.wait`, `runs.join` and `runs.cancel(runId, action, { wait: true })` joins are not cut off either, as in LangGraph: pass a `signal` to stop waiting. `request()` takes its own `timeoutMs`: a number replaces the client's, `null` removes it. |
| `connectTimeoutMs` | Off unless you set it. Bounds a `runs.join` (and the join of `runs.cancel(..., { wait: true })`) and a waiting start, which send `Prefer: respond-early`, until their response headers arrive; a whole number of milliseconds from 1 to 2147483647. A server that answers the token sends a join's headers at once and its body when the run settles, so the bound ends at the headers and the body wait has no limit. A server that ignores the token sends no head until the run ends, and a bound would fail every wait longer than it: set it only for a server that answers early. A `runs.cancel` that waits asks for no early head and has no such bound. On Node's global `fetch` (undici), `headersTimeout` is 300 seconds: a `runs.wait`, or a non-background `command.resume` that waits, whose response headers take longer than about five minutes still ends there, whatever these settings say. Its `bodyTimeout` is also 300 seconds, counted from the last byte: a `runs.join` (or the join of a cancel that waits) whose run sends nothing for more than about five minutes is cut at that point with a network error, although the bound above ended at the headers. Pass a `fetch` backed by a dispatcher with a longer `headersTimeout` and `bodyTimeout` (`callerOptions.fetch`, or `fetch` on `connect`) for runs that last longer. |
| `onRequest` | Called with the full `URL` and the prepared `RequestInit` before each request, stream connections and reconnects included. Its `headers` are a plain object with lower-case names. Return the init to send, or nothing to send the prepared one. An init without a `signal` keeps the prepared one (the caller's abort and the timeout); an init with its own `signal` is joined with it, so either ends the request. On a stream connection the hook is inside the idle timeout. If it throws, the request fails with that error and nothing is sent. |
| `callerOptions.fetch` | The fetch every request and stream connection uses, in place of the global `fetch`. `connect` takes it as `fetch`. LangGraph's `onFailedResponseHook` and `streamProtocol` are not offered, and `maxRetries` and `maxConcurrency` are accepted only as `0` and a positive integer, which name what this client does (no retries, no limit it adds): `Client` refuses every other value with `invalid_request` instead of ignoring it. |

The header rule is the same in the JavaScript and Python clients. Names are compared in lower case, a refusal is `invalid_request` and does not name a value, and nothing is dropped or replaced without a refusal.

| Header | `defaultHeaders` | `request()` |
| --- | --- | --- |
| `authorization` | refused: pass `apiKey` (`Client`) or `token` (`connect`); for another scheme, set it in `onRequest` | allowed only when it equals the client's own bearer token |
| `idempotency-key` | refused: use the method's `idempotencyKey` option | allowed |
| `last-event-id` | refused: the stream cursor belongs to the client | refused |
| `host`, `content-length`, `transfer-encoding`, `connection`, `keep-alive`, `te`, `upgrade`, `expect`, `proxy-*` | refused | refused |
| `accept`, `content-type`, `accept-encoding`, `origin`, `cookie`, `prefer` | refused | allowed, and the call's value wins |
| any other valid name (`x-*`, `traceparent`, `user-agent`) | allowed | allowed |

A header argument is a plain object, a `Map` or a `Headers` instance (from any realm); any other object (a generator, a `Set`, a `Date`, an array, a class instance) is refused with `invalid_request`, and a `Map` key that is not a string is refused with one fixed sentence that does not echo the key. A `Headers` instance has already merged a name given twice (`1, 2`), so the client sees one value. The one exception is `set-cookie`: `Headers` keeps each of its values as its own entry, so two of them are refused as a name given twice.

A request without a body carries no `content-type`, and `request()` refuses one given without a body. A name is a header token and appears once in any case; a value is a string of printable ASCII or tabs, trimmed of leading and trailing spaces and tabs, and a value that is empty after trimming is refused. A `null` or `undefined` value leaves out a header the caller may set, and is refused for a name the client owns. A refusal names the header, not the value.

A setting with the wrong shape fails with `invalid_request` when the client is built, before any request.
`store.putItem(namespace, key, value, { ttl })` takes LangGraph's TTL in minutes and sends whole `ttlSeconds` (at most 525600 minutes; decimal minutes such as 2.05 are sent as 123 seconds); null or left out sends no TTL, so the item does not expire; a value that is not positive, not whole seconds or above a year, or both `ttl` and `ttlSeconds`, is refused with `invalid_request` before any request.

In the Python client, `connect`, `async_connect`, `get_sync_client` and `get_client` take `headers=` for extra request headers sent on every request, the store methods take a per-call `headers=` sent over them, and the clients have `close()` with `with` and `aclose()` with `async with`.

### LangGraph-compatible client

```ts
import { Client } from "@omega/sdk/langgraph";

const client = new Client({ apiUrl: "https://agent.example.com", apiKey: "YOUR_BEARER_TOKEN" });
const threads = await client.threads.search({ limit: 5 });   // Thread[], a real Array
const history = await client.threads.getHistory("thread-1"); // ThreadState[], a real Array
```

Code written against `@langchain/langgraph-sdk` changes its import to `@omega/sdk/langgraph`. This `Client` takes the options above and delegates to the `Client` of the package root, so every resource and method is the same, with one difference: `threads.search` answers a real array of threads and `threads.getHistory` a real array of ThreadState items, as `ThreadsClient.search` and `ThreadsClient.getHistory` do in `langgraph-sdk` 1.17. `Array.isArray` is true, and `JSON.stringify`, `concat`, spread, `flat` and `structuredClone` act as on any array. The page's `total` and `nextOffset` are not in those answers: page with `offset` and read the count with `threads.count`. `getHistory` there takes `select`. The `Client` of the package root and the client of `connect()` keep the plain page (`threads`, `total`, `nextOffset`; `order`, `items`, `before`).

## Call a deployed agent

An agent server (`omega serve`, which is also what `omega deploy` runs) answers the `/studio/v1` API. `connect(url, { token })` returns a typed client for it. The client sends the token only as a bearer header, and it talks to no host but `url`: it follows no redirect, and refuses one with a `redirect_refused` error.

`omega deploy` prints the deployment's URL and its token file. With `--json`, they are the `url` and `tokenFile` fields:

```sh
omega deploy --local-docker --json > deployment.json
```

```js
import { readFileSync } from "node:fs";
import { asTool, connect } from "@omega/sdk";

const { url, tokenFile } = JSON.parse(readFileSync("deployment.json", "utf8"));
const support = connect(url, { token: readFileSync(tokenFile, "utf8").trim() });

const run = await support.runs.wait({ input: "Where is order 7?" });
console.log(run.status, run.output);

const stream = await support.runs.stream({ input: "Where is order 8?" }, { streamMode: ["updates", "messages"] });
for await (const part of stream) console.log(part.event, part.data);
```

With `streamMode`, `streamSubgraphs: false` (LangGraph's name; `subgraphs: false` is the same switch) leaves out nested graphs' frames on `runs.stream` and `runs.joinStream`. Unlike LangGraph, whose default is `false`, nested frames are included when neither is given. Pass one name, not both; a bad value is refused before any request.

`runs.create`, `runs.wait` and `runs.stream` take LangGraph's `onRunCreated` callback: it is called once with `{ run_id, thread_id }` (`thread_id` left out for a stateless run) as soon as the run is known, and it is awaited, so an `async` callback that rejects reaches the caller like one that throws. For `create` and `stream` that is when the start answers (before the stream opens). `wait` sends its start with `Prefer: respond-early`, and so do `runs.rerun` and `threads.chat.send`, `edit` and `retry` when they wait: the server sends the `200` head as soon as the run exists, with `Content-Location: /studio/v1/runs/{id}` and, for a thread run, `Studio-Thread-Id`, and the body when the run stops. `wait` calls the callback from that head, while the run goes on and before `wait` returns. A run that cannot be answered after the head comes as the error document `{ status, error }` (`StudioRunStartFailure`) in the body, and the call throws the same `RemoteAgentError` (`status`, `code`, `message`, `details`) as for that status without the opt-in, such as `503 worker_exited` or `500`. Waiting calls that do not send the opt-in get no early head, and `onRunCreated` is not called from a head on those paths: `runs.continue`, `runs.resume`, `runs.fork`, `interrupts.resolve`, and a command resume through the interrupt routes answer once, when the run stops, and `create` and `stream` call it when their start answers. A `200` head followed by a body that ends with no data is refused with `RemoteAgentError` `invalid_response` and status `200`. A server that does not know the token answers once, when the run stops, and the callback is read from the body instead (a start accepted `queued` is reported before the wait begins). The callback is called once, from the head or else the body. With a `command` resume it reports the resumed run: `runs.wait` with a command that carries `update` or `goto` asks for the early head, and the server sends it with the run that carries on as soon as that run is known; a command with `resume` alone answers the waiting interrupts through the interrupt routes, which send no early head, so its callback is called when the run has answered (a POST of that command to the thread's runs with `Prefer: respond-early` does get the head). An error the callback throws or rejects with ends the call with a `RemoteAgentError` with code `callback_failed`, the original error as its `cause`, and the run that started in `error.runId` and `error.threadId` (`threadId` is `undefined` for a stateless run): the run started and goes on, so those ids are how to read it (`runs.get`, `runs.join`) or stop it (`runs.cancel`). `wait` does not join the run after a failed callback. Streams take `onConnected` (awaited each time a connection opens, with `kind` `initial` or `reconnected` and the `attempt`) and `onReconnect` (before each reconnect, with the `attempt`, `delayMs`, the `cause` and the `lastEventId`). An error either throws ends the stream with a `RemoteAgentError` with code `callback_failed` and the original error as its `cause`. With `streamMode`, `runs.stream` and `runs.joinStream` take `streamNamespaces`, a list of namespaces to keep: a frame's `ns` steps joined with `|` (`"research|deep"`), at or below one of them, where `""` is the run's own graph. The server sends every frame and the client drops the others. Frames with no `ns` are kept: custom frames, whose graph the server does not name (LangGraph's client filters custom output by namespace), and the `studio.*` frames; there is no subagent rule as in LangGraph. An empty list keeps everything. A callback or list of the wrong type, or `streamNamespaces` without `streamMode`, is refused with `invalid_request` before any request.

- `assistants`: the server's run presets, with versions, a diff, activation (a rollback without a redeploy) and a default. A run request names one as `preset`.
- `evaluators`: list, get, getVersion, create and delete named, versioned experiment evaluators.
- `experiments`: start an experiment (a dataset run through an entry and scored), list, get and compare experiments.
- `datasets`: `list`, `get`, `delete`, `addRow`, `updateRow` and `deleteRow` for the local datasets `omega serve` keeps, and `runs.testRow(runId, { nodeId, superstep? })` for the row that keeping a step as a test would write (nothing is stored). Each sends one request, takes no idempotency key and does not retry.
- [`datasets.addRows(name, rows, { batchSize, idempotencyKey, signal })`](../../docs/public-docs/how-to/deploy/add-dataset-rows-in-bulk.md) sends validated rows in batches with a key per batch and no automatic retries. Save a unique upload ID and pass it as `idempotencyKey` (1 to 200 visible ASCII characters); the default is random per call. `replayed` counts acknowledged batches from an earlier submission. First-batch SDK errors expose `batch`, `firstRow`, `rowCount`, `refused`, `outcome` and `idempotencyKey`. Later failures return a plain `{name, message, status, code, outcome}` in `errors[0].error`. A 4xx refuses the current attempt, except a 409 without `invalid_dataset` has outcome `unknown`. For an unknown write, [replay the complete original upload with the saved ID and a fresh signal](../../docs/public-docs/how-to/deploy/add-dataset-rows-in-bulk.md#reconcile-an-uncertain-write). If the server reports an invalid token file at startup, [use a fresh path and keep the store](../../docs/public-docs/how-to/deploy/add-dataset-rows-in-bulk.md#use-a-fresh-token-file).
- `threads`: create, search, count, read, rename, delete, state, history, copy and stream.
- `runs`: `create` (in the background), `createBatch(runs, { idempotencyKey?, signal? }?)` (1–100 stateless requests, returning runs in order; no retries), `wait`, `stream` and `joinStream` (in stream modes, resumed with `Last-Event-ID` after a drop), `get`, `list`, `join`, `cancel`, `state`, `evaluate`, `evaluations` and `delete(runId, { idempotencyKey?, signal? }?)` (returns the server's `{ deleted: string }`, plus `receiptId` when the server names the write receipt the deletion left; a second string/thread ID is unsupported and refused with `invalid_request`; no retries).
- `interrupts`: list, read and resolve what waits on a person.
- `assistants.list`, `get`, `create`, `createVersion`, `activate`, `setLatest`, `diff`, `setDefault` and `delete`, `runs.get` and `runs.state` take `{ signal }` as a final options argument. A value that is not an `AbortSignal` is refused with `invalid_request` before any request, and a signal that has fired stops the request. Store items and search matches carry `createdAt` and `updatedAt` with the same values as `created_at` and `updated_at` (null where the server sends none).
- `receipts`: `list({ runId?, threadId?, interruptId?, limit?, signal? }?)` reads the audit trail of writes, newest first, and `verify({ signal? }?)` checks its hash chain and names the first break. Options are checked before any request; neither retries.
- `runs.cancelMany({ runIds, action?, signal? })` or `runs.cancelMany({ threadId, status, action?, signal? })` cancels 1–100 runs by id, or a thread's `pending` (queued), `running` or `all` (queued and running) runs, in one `POST /studio/v1/runs/cancel` (`action` is `interrupt` by default, or `rollback`); it returns the server's `{ cancelled, skipped }`, refuses other selectors with `invalid_request` before any request, and does not retry.
- `crons`: create, create for a thread, list, count, search, get, update, pause, resume, run now and delete scheduled runs.
- `request(method, path)`: any other `/studio/v1` operation, with the same token and errors.

A refusal is a `RemoteAgentError` with the server's `status`, `code` and `details`. No error carries the token.

The token is the token file's contents. The container's `OMEGA_SERVE_TOKEN` holds the token's `sha256:` digest, which the server checks tokens against; `connect` refuses a digest with `invalid_token`, and a server answers a digest sent as the bearer with the same 401 `invalid_token` it gives any token it does not accept. A request with no token gets 401 `unauthorized`, and on a deployment with project authentication every 401 is `unauthorized`.

`asTool(client, { name, description, entry, assistant })` wraps the deployed agent as a tool in the shape `tool()` returns. Give it to another agent's `tools`, and that agent calls the deployment like a local tool. Each call starts a run in the background, follows the run's stream until it ends and returns its output. The stream carries the server's heartbeats, so a proxy's idle timeout does not cut a long run short, and a dropped connection resumes where it stopped. A run that does not succeed fails the call with the reason.

- Stopping the calling run cancels the deployed run.
- When the stream is lost for another reason (its reconnects run out, it is refused or redirected, or the server ends it with an error), the tool reads the run once, waiting at most 10 seconds. A run that ended returns its output, or fails the call with the reason, as usual. A run still going, or one the read cannot see, is cancelled: the call fails with the stream's `code` and the run's id in `details.runId`. To run it again, make a new call with a new call id.
- When the runtime gives the tool call an id, the run starts with an `Idempotency-Key` made from that id and the calling run's id. A retried or resumed call then gets the same run instead of starting a second one. The key replays the first run for 24 hours, including a cancelled or failed one, so a call stopped once does not run again under the same call id.
- A `signal` passed to `runs.wait`, `runs.join` or a stream only stops waiting or reading, and the run goes on (unless its request set `onDisconnect: "cancel"`). Call `runs.cancel(runId)` to stop it.
- A run request may set LangGraph's `ifNotExists` (`"create"` or `"reject"`; thread runs only: `"create"` creates the thread with the `threadId` together with the run), `onDisconnect` (`"cancel"` or `"continue"`) and `durability` (`"sync"` or `"exit"`). `runs.create`, `runs.wait` and `runs.stream` send them as written and refuse another value, or `ifNotExists` without a `threadId`, with `invalid_request` before any request. `runs.createBatch` refuses an item with `ifNotExists` (batch runs are stateless), or with an `onDisconnect` or `durability` value that is not allowed, before the request.

```js
const supportTool = asTool(support, { name: "support_agent", description: "Answers questions about orders.", entry: "support" });
```

`runs.create`, `runs.wait` and `runs.stream` take LangGraph's `{ command: { resume, update, goto } }` (`RemoteRunCommand`) with a `threadId` to resume the thread's run waiting at an interrupt, and return, wait for or stream the run that carries on. `resume` answers the interrupt (one: its answer, or an object whose one key is its id; several: an object keyed by interrupt id, answering some or all of them; a key is the id an `__interrupt__` item carries, or a bridged entry's LangGraph id, and it names one of this thread's waiting interrupts: an id of another thread's interrupt, an id already answered, or an id that names no interrupt is refused with nothing decided; with one interrupt waiting, an object is an id map only when every key is an interrupt id (an interrupt id is a 32-hex LangGraph id, or a listed id `<run>:wait:...` or `<run>:approval:...` whose run is this thread's run, a UUID, or a server run id `<prefix>_<uuid>`, such as the native `workflow_run_<uuid>`), and any other object is the answer). `update` writes state channels before the run carries on (an object, or a list of `[channel, value]` pairs, which LangGraph's `Command(update=...)` takes too, sent as given), and `goto` names the node or nodes to run next: a node name, a Send `{ node, input }` (LangGraph's `Send` instance too), or a list of them. A command with `update` or `goto` goes in the thread's run request (`POST /studio/v1/threads/{threadId}/runs` with `{ command }`), and the server resumes the waiting run with it: a LangGraph entry takes all three as one native `Command`; a native workflow takes `update` and `goto` beside `resume`, as one decision that answers the interrupt in a new run on the thread, which writes the update and adds the `goto` targets to the step that resumes the waiting node (the waiting node still resumes with its answer; a `goto` target does not use up the trigger it would run on, so a join runs again when its trigger comes, and the nodes a target's edges lead to run again even if they already ran, and so do the nodes those lead to, which can make the run wait again; a `goto` to a wait or approval that has its answer asks it again; edges that close a loop do not trigger a node again, and a `goto` into a loop keeps the earlier behaviour there). A `goto` without `resume` runs its targets and the new run waits at the same node again. A command with only `update` is refused with a 400 `invalid_run` naming `command.resume`, a target the workflow does not have with a 409 `invalid_run` naming `command.goto` and the node, and a waiting run outside the runs the front authorized (one that paused after the check) with a retryable 409 `invalid_run`: send the command again. The client sends a native `goto` as it sends any other: the server decides. An `update` or `goto` that is undefined is left out. `graph`, other keys, a command with none of the three, an undefined or `null` `resume` (an id-keyed undefined answer is refused after the list; an id-keyed `null` answer is sent), a `null` `update` or `goto`, an empty `update` (an object or a list) with neither a `resume` nor a `goto`, a malformed `update` or `goto`, a non-null `input` and other run fields are refused before any request. An empty `update` beside a `resume` or a `goto` is sent as given and changes nothing, as in LangGraph. A `command: null` on the request is no command, as in LangGraph: the request starts a run. The client refuses a malformed command with `invalid_request` before sending; a server that receives one answers `invalid_run` (400), except that a `goto` to a node a LangGraph bridge entry's graph does not have is a 409 `invalid_run` (the bridge's resume check, which every resume of that entry shares). A `resume`-only command is not deduplicated across retries: `idempotencyKey` goes on the resolve request only, so a retry after the interrupt was answered fails with `no_waiting_interrupt`; find the resumed run with `runs.list({ threadId })`. A command with `update` or `goto` sends `idempotencyKey` on its run request, so a retry with the same key answers with the same run.

The run stream store (`createRunStreamStore`) and `useStream` from `@omega/sdk/react` take the same command: `submit(undefined, { command: { resume, update, goto } })`, or `resume(value)`, resumes the store's thread (or `threadId`) and streams the resumed run into the same snapshot, clearing `interrupt` when it opens (a refused answer keeps it, and a second resume while one is in flight shares the first); the client's refusals become the snapshot's `error` before any request.

### Run calls written the LangGraph SDK way

Each run call also takes the form `@langchain/langgraph-sdk` 1.17.0 uses, told by its arguments: a string (or `null`) first starts a run, and a thread id then a run id reads one. An Omega call (an object first, or a run id alone) keeps its form and its answer.

```ts
const run = await client.runs.create(threadId, assistantId, { input, metadata });       // the run, plus run_id, thread_id, assistant_id
const values = await client.runs.wait(threadId, assistantId, { input });                // the run's output; raises run_failed or run_cancelled
const soft = await client.runs.wait(threadId, assistantId, { input, raiseError: false }); // { __error__: { error, message } } on failure
for await (const part of client.runs.stream(threadId, assistantId, { input, streamMode: "values" })) { /* ... */ }
const runs = await client.runs.list(threadId, { limit: 5, status: "success", select: ["status"] }); // an array
await client.runs.get(threadId, runId); await client.runs.join(threadId, runId); await client.runs.cancel(threadId, runId, true, "rollback");
```

- `assistantId` is read as a preset id first (`GET /studio/v1/presets/{assistantId}`, with the call's own `headers` and `params`); when no preset has that id (404), it is the entry of that name, as in the Python client. Any other failure of that read ends the call. A payload `entry` that differs from such an entry name is refused. A `null` thread id is a stateless run. `onRunCreated` on `create`, `wait` and `stream` is called with `{ run_id, thread_id }`, `thread_id` null for a stateless run.
- `runs.stream(threadId, assistantId, payload)` returns its stream at once and opens it on the first read. Its `streamMode` defaults to `values` and nested graphs are left out unless `streamSubgraphs` is true. `messages-tuple` is the server's own mode (LangGraph's message pair). The Omega form `runs.stream(request, options)` still returns a promise.
- `frameView: "langgraph"` (stream and joinStream options, either form) shows a stream as LangGraph's does: `metadata` first, `values` frames as the state, a failed run or a failed stream as an `error` event, and `end` last. The default is the server's frames, with `studio.end`.
- `runs.wait` and `runs.join` in this form answer with the run's output. For the run itself, call the Omega form: `runs.wait(request, { threadId })` and `runs.join(runId)`.
- `get`, `join`, `delete`, `cancel` and `joinStream` with a thread id check that the run is on that thread (`run_not_found` otherwise); `delete` and `cancel` check before they act. `headers` and `params` are added to each request of the call, but cannot replace `Authorization`. `cancelOnDisconnect` cancels the run when a `joinStream` is left, closed or aborted before the run ended (and when a `join` is aborted).
- `joinStream(threadId, runId, options)` refuses `streamNamespaces`, `checkpointId`, `onReconnect`, `onConnected` and `maxReconnectAttempts` by name with `invalid_request` before any request; the Omega form `joinStream(runId, options)` takes the callbacks and the namespace filter. `cancel(threadId, runId, wait, action, { signal })` honours the signal; a `reason` is refused by name, as this server records none.
- `list` filters take LangGraph's `success`, `error` and `pending` for `succeeded`, `failed` and `queued`; `timeout` has no equivalent and is refused.
- `durability` (`"sync"`, `"exit"` or `"async"`) is sent as given; on a LangGraph bridge entry `"async"` saves checkpoints in the background, and any other entry saves them as `"sync"`. `streamResumable`, `feedbackKeys` and `checkpointDuring` are accepted and not sent. `onCompletion` is sent as the server takes it.
- Refused by name, before any request: `config` and `context` (unless empty), `checkpoint` and `checkpointId` (this server has no such run fields; fork a run with `runs.fork` to start from a checkpoint), `langsmithTracing`, `strictResume`, `version` and `params`; `runs.cancelMany` with a status alone or a thread with run ids.

### Cancel and wait for a run

`runs.cancel(runId, action?, options?)` accepts `{ wait?: boolean, signal?: AbortSignal }`
(`RemoteCancelOptions`, exported from the package root). Like `runs.join`, it takes the
run id alone, not LangGraph's leading thread id.

```js
const stopped = await support.runs.cancel(runId, "interrupt", { wait: true });
console.log(stopped.status);
```

Without `wait`, or with `wait: true`, the cancel is one `POST /studio/v1/runs/{runId}/cancel`
with `{}` that the server answers once the run has stopped. With `wait: false` the call sends
`?wait=false` (with `&action=rollback` for a rollback): the server answers `202` as soon as
the executing run is signalled, with the run as it was at the signal (possibly still
`running`), and finishes the stop, and any rollback, in the background under its 30 s
deadline. A run nobody executes, and every refusal, answer as without `wait`. A server older
than this change answers `?wait=false` with `400` "unknown cancel parameter wait"; use a
server that has it, or omit `wait`.
The action defaults to `interrupt`; `rollback` adds `?action=rollback` and deletes the run
rather than keeping its steps and checkpoints.

Rollback returns the cancel response without joining, even with `wait: true`.
With `wait: true`, a successful interrupt is followed by exactly one
`GET /studio/v1/runs/{runId}/join`, with no body or query. The call returns that joined
run unchanged once it stops executing (including when paused or waiting), not the
cancel response. `wait: true` is a client option and sends no parameter; `wait: false` is
the `?wait=false` described above. A non-boolean value is refused with `invalid_request`
before any request.

A refused cancel never joins. Refusals from either request retain their `RemoteAgentError`
status, code and details; neither request retries, including on 503. A refused join
is surfaced rather than replaced by the cancel response. The same `signal` is passed to both requests; aborting does not undo an accepted
cancellation.

### Forking with shared state

`client.runs.previewFork(runId, request)` and `client.runs.fork(runId, request)`
accept a `RemoteForkRequest`. Its `patch` can be the legacy node-operation array
or a `RemoteForkPatch` envelope with optional `nodes` and `state` lists:

```ts
await client.runs.previewFork(runId, {
  checkpointId,
  patch: { state: [{ channel: "count", update: 2 }] }
});
```

Each `RemoteForkStatePatchOperation` contributes through the channel's declared
reducer; it does not replace the aggregate. Contributions apply in order, including
repeated channels. Mixed envelopes may also edit node outputs. Empty or absent
operations replay the checkpoint; the server allows at most 100 operations total.
Both methods transmit either patch form unchanged.

### Experiments

`client.experiments` starts a dataset run through an entry in the background and reads it back; the server's JSON is returned unchanged:

| Method | Request | Result |
| --- | --- | --- |
| `start(body, { idempotencyKey?, signal? }?)` | `POST /studio/v1/experiments` | The experiment as it begins (HTTP 202) |
| `list({ dataset?, entry? }?, options?)` | `GET /studio/v1/experiments` | `{ experiments }`, newest first |
| `get(experimentId, options?)` | `GET /studio/v1/experiments/{id}` | The experiment with every row's result |
| `compare(experimentId, baselineId, options?)` | `GET /studio/v1/experiments/{id}/compare?baseline={baselineId}` | Verdict, changes and paired rows |

An empty id, dataset or entry, a start body with a getter, or a blank `idempotencyKey` fails before any request. `start` sends a copy of the body's own data fields, and sends an `Idempotency-Key` header only when `idempotencyKey` is given: a retry with the same key and body answers the first experiment instead of starting another. `start` returns while rows still run: read it again with `get` until its `status` is not `running`.

### Named evaluators

`client.evaluators` exposes the evaluator registry without changing the server's JSON:

| Method | Request | Result |
| --- | --- | --- |
| `list(query?, options?)` | `GET /studio/v1/evaluators` | `{ evaluators, total }` |
| `get(name, options?)` | `GET /studio/v1/evaluators/{name}` | Latest evaluator version |
| `getVersion(name, version, options?)` | `GET /studio/v1/evaluators/{name}/versions/{version}` | One immutable version |
| `create(body, options?)` | `POST /studio/v1/evaluators` | Created or unchanged latest version |
| `delete(name, options?)` | `DELETE /studio/v1/evaluators/{name}` | `{ protocol: 1, evaluator, versions }` |

Every method accepts `{ signal }` as its final options argument and encodes path segments.
`list` sends only own `limit` and `offset` fields. The server defaults them to 100 and zero;
`limit: 0` returns an empty page. Results are in name order, and `total` counts names, not versions.

The create body is `{ name, judge, description? }`, where `judge` is a server-validated
experiment evaluator specification. **Creating an existing name creates a new version when
its judge or description changes.** Identical input returns the unchanged latest version
(HTTP 200 rather than 201). A version contains `name`, `judge`, optional `description`,
`version` and `createdAt`. Deleting a name removes every version.

For an evaluator already registered as `quality`:

```js
const page = await support.evaluators.list({ limit: 20, offset: 0 });
const latest = await support.evaluators.get("quality");
const saved = await support.evaluators.create({
  name: latest.name, judge: latest.judge, description: "Checks response quality"
});
const pinned = await support.evaluators.getVersion("quality", saved.version);
```

Non-object create bodies, missing/non-string/empty names, and versions outside positive
safe integers are refused with `invalid_request` before a request. The server validates
name syntax, judge specifications, descriptions and pagination. Server refusals retain
status, code and details, including `invalid_evaluator`, `evaluator_not_found`,
`version_not_found` and `payload_too_large`. Nothing is retried, including on 503.
The package root exports `RemoteEvaluators`, `RemoteEvaluatorCreate`, `RemoteEvaluatorVersion`,
`RemoteEvaluatorList`, `RemoteEvaluatorDeleted` and `RemoteEvaluatorQuery`.
### Resolve interrupts together

`interrupts.resolveMany(items, options?)` sends one
`POST /studio/v1/interrupts/resolve` with `{ resolutions: items }`. Use distinct
open waits or approvals at one run's current waiting checkpoint. The server
validates the whole batch before deciding anything and returns `{ receipts: [...] }`
in request order; the client returns that JSON unchanged.

```js
const result = await support.interrupts.resolveMany([
  { interruptId: "wait-id", decision: "answer", answer: "Proceed" },
  { interruptId: "approval-id", decision: "approve" }
], { background: true, idempotencyKey: "decision-batch-1" });
console.log(result.receipts);
```

`background: true` sends `Prefer: respond-async` (202 once decisions are recorded);
`idempotencyKey` sends `Idempotency-Key`, whose replay returns the same receipts
for 24 hours. Both options are omitted by default, as with single `resolve`.
Empty or non-array inputs, non-object items, and missing, non-string or blank
`interruptId` fields raise `RemoteAgentError` with `invalid_request` before any
request. The server checks decision semantics, duplicates, ownership and checkpoint
validity. Refusals preserve status, code and details, including named ownership
refusals. Nothing is retried, even on 503, and there is no fallback to individual
resolves. Public types are `RemoteInterruptResolution`,
`RemoteInterruptsResolveRequest` and `RemoteInterruptsResolved`.

### Edit an approval or answer it with an instruction

`interrupts.resolve(id, body)` and `resolveMany` send the body as given. An
interrupt's `decisions` list what it takes:

- `{ decision: "approve", edits }` approves a tool call with edited arguments, or
  an approval step that declares `inputSchema` with edited input. The server
  checks `edits` against that schema (422 `invalid_tool_arguments`). Core reads
  the edit as the decision's `arguments`.
- `{ decision: "respond", response, reason? }` declines a tool call or an approval
  step and sends `response`, a non-blank instruction of at most 16 KiB. Core reads
  it as the decision's `response`: a tool call's result for the model, or the
  approval step output's `response` for the workflow. The receipt records
  `deliveredAs` (`tool_result` or `workflow_step_output`).

```js
await support.interrupts.resolve("approval-id", {
  decision: "respond",
  response: "Mention the migration in the release notes."
});
```

An approval that lists exact harness calls takes approve or reject only.

### Create a cron in LangGraph's keyword form

`crons.create(assistantId, { schedule, input?, metadata?, webhook?, webhookContext?, multitaskStrategy?, durability?, timezone?, onRunCompleted?, enabled?, checkpointDuring?, streamMode?, streamSubgraphs?, streamResumable? })` and `crons.createForThread(threadId, assistantId, keywords)` read the assistant's entry once (`GET /studio/v1/presets/{assistantId}`, the route `remoteGraph` reads) and send it with the assistant as the cron's `preset`; an omitted `input` is sent as `null`, and `onRunCompleted` also sets `newThread: true` on `create`.

- `enabled: false` creates the cron paused (`paused: true` on the wire): it has no next run and fires nothing until `crons.resume`. `enabled: true` creates it running. On `crons.update`, `enabled: false` pauses and `enabled: true` resumes. Give `enabled` or `paused`, not both.
- `checkpointDuring` is sent as `durability`: `true` as `"async"` (checkpoints are saved during the run, as LangGraph maps it) and `false` as `"exit"`. Give `durability` as well only when it agrees.
- `streamMode` (a mode or a list of modes), `streamSubgraphs` and `streamResumable` are carried into the run each firing starts, and the run reports them under `policy.streamMode`, `policy.streamSubgraphs` and `policy.streamResumable`.
- The snake_case spellings `checkpoint_during`, `stream_mode`, `stream_subgraphs` and `stream_resumable` are accepted. One name in both spellings is refused.
- `endTime` (an ISO 8601 string or a `Date`; `end_time` too) stops the schedule: no firing is due at or after it. `config` (only `configurable`) and `context` ride each firing's run as `metadata.configurable` and `metadata.context`. `interruptBefore` and `interruptAfter` (or the snake_case names) are node lists, sent as the run's `breakpoints`. A wrong value for any name above is refused with `invalid_request` before any request.
- `crons.update` also takes `endTime` (`null` clears it), `config`, `context`, `interruptBefore`, `interruptAfter`, `webhook` (`null` clears it), `durability`, `multitaskStrategy` and `onRunCompleted` (only on a cron created with `onRunCompleted`; the server refuses it on another).
- `crons.search` and `crons.count` take `assistantId` (the assistant a cron was made from, or the entry it runs); `crons.search` takes `select`, a list of cron fields (`metadata` and `updatedAt` show only when selected). `payload` cannot be selected: a cron's run input is not shown.

`createForThread` refuses `onRunCompleted` the same way, because a thread's cron has no new thread per firing. The body form is unchanged; it also takes `paused`, `streamMode`, `streamSubgraphs` and `streamResumable`.

### Update and run crons

`crons.update(cronId, patch, options?)` changes an existing cron with one
`PATCH /studio/v1/crons/{cronId}` and returns its `RemoteCron` view (never its input).
The exported `RemoteCronUpdate` type accepts `paused`, `enabled`, `schedule`, `timezone`, `input`,
`metadata`, `streamMode`, `streamSubgraphs` and `streamResumable`; the stream fields are checked as in a create and
are carried into each later firing's run (the update call itself does not stream). Only supplied own fields are
sent, an `undefined` value counts as not supplied (in a create too), and the caller's patch is not mutated.
`enabled` is LangGraph's name for the opposite of `paused`: `{ enabled: false }` is sent as
`{ paused: true }`.

```js
const cron = await support.crons.create({ schedule: "@daily", input: { report: "summary" } });
await support.crons.update(cron.id, {
  schedule: "0 9 * * *",
  timezone: "Europe/Berlin",
  input: { report: "weekly" },
  metadata: { source: "reports" }
});

await support.crons.pause(cron.id);
// An explicit run is allowed even while scheduled firings are paused.
const immediateRun = await support.crons.run(cron.id, { idempotencyKey: "reports-manual-1" });
console.log(immediateRun.id, immediateRun.status);
await support.crons.resume(cron.id);
```

- Supply at least one field and no unknown fields. `paused` and `enabled` must be booleans,
  and giving both is refused,
  `schedule` and `timezone` must be non-empty strings, and `metadata` must be a plain
  object. Invalid patch shapes are refused locally with `invalid_request` before any
  request. The server validates schedule syntax, time zones and run-request limits.
- `input` accepts any JSON value, including `null`. Input and metadata replace the
  stored values rather than merging them; `{ metadata: {} }` clears metadata. Omitted
  fields stay unchanged. Schedule or time-zone changes recompute the next firing;
  a paused cron keeps `nextRunAt: null`.
- `crons.run(cronId, options?)` sends `POST /studio/v1/crons/{cronId}/run` with `{}`
  and returns the server's `RemoteRun` from its 202 response without waiting for it
  to finish. It uses the cron's stored run settings, even while paused, without
  changing its schedule, firing timestamps or firing records.
- Set `options.idempotencyKey` to send `Idempotency-Key`. The server accepts printable
  keys of at most 255 characters; reusing a key for the same cron returns the first
  run instead of starting another. Without a key, another call can start another run.
- Both methods accept `options.signal`. Aborting stops the request, not work the
  server has already started. Use `runs.cancel(runId)` to stop a known run.
- Changing input or metadata, and starting a run now, also require the creation
  permissions for that cron. Pausing, resuming and schedule/time-zone changes use
  update permissions. Server refusals keep their `RemoteAgentError` status, code and
  details. Neither method retries, including after a 503.

`crons.pause` and `crons.resume` remain available as the `{ paused: true }` and
`{ paused: false }` shortcuts. Cron ids are encoded as single URL path segments.

### Search assistants by graph and sort before paging

`assistants.search({ entry?, graphId?, name?, metadata?, sortBy?, sortOrder?, limit?, offset? })`
asks the server (`POST /studio/v1/presets/search`) and returns one page of matching
assistants. `graphId` aliases `entry` and is sent as `entryId`; supplying different values
for both is refused before any request. `name` is a case-insensitive part of the name, and
`metadata` must equal the active version's `config.metadata` values.

```js
const assistants = await support.assistants.search({
  graphId: "support", sortBy: "updated_at", sortOrder: "desc", limit: 10, offset: 0
});
```

`sortBy` accepts `name`, `created_at` or `updated_at` (`createdAt` and `updatedAt` also work);
`assistant_id` and `graph_id` are refused with `invalid_request` before any request, because
the server cannot sort by them. `sortOrder` is `asc` (the default with a sort key) or `desc`.
Without `sortBy` the server's order applies: newest first. `limit` is 1 to 1000 (default 10) and
`offset` defaults to 0; a `limit` above 100 is read 100 at a time. `assistants.count({ entry?,
graphId?, name?, metadata?, signal? })` is one `POST /studio/v1/presets/count` with the same filters:
`graphId` (LangGraph's `graph_id`) is sent as the same `entryId` as `entry`, must be a non-empty
string and must agree with `entry` when both are given, or the call is refused with
`invalid_request` before any request, as `search` does. An auth decision that returns a
`filter` for a preset search or count is refused with 403, because presets cannot be scoped.
Server refusals preserve status, code and details; nothing is retried and no partial result is returned.

### Update an assistant's configuration

`assistants.update(assistantId, body, options?)` is LangGraph's name for
`assistants.createVersion(assistantId, body)`: create a new version and make it
active. Both send one `POST /studio/v1/presets/{assistantId}/versions` with the
same body and headers and return the server's assistant answer.

```js
const assistant = await support.assistants.update("as_1", {
  config: { instructions: "Answer briefly.", tools: [] },
  note: "Use a concise answer without tools"
});
console.log(assistant.activeVersion);
```

The body carries the **whole configuration** in `config`, with an optional
`note`. It **replaces, never merges**, the previous configuration: include every
configuration field you want the new version to keep. No existing version is
read or merged by the client, and no separate activation request is needed.
Use `activate` or `setLatest` to select an already-saved version instead.

`assistants.getVersions(assistantId, { metadata, limit, offset, signal })` lists an assistant's versions, newest first. With `metadata`, it keeps the versions whose own `config.metadata` holds every key given, equal as JSON. The server has no versions route that filters, so the client filters the one read of the assistant before `offset` and `limit`.

Both `update` and `createVersion` refuse a non-object body (including null or an
array) with `invalid_request` before any request; the server validates the
configuration's fields. `update` accepts `{ signal }` as its optional third
argument. Neither name retries, including on 503, and server refusals retain
their `RemoteAgentError` status, code and details.


#### LangGraph's keyword form

`assistants.create(graphId, options)` and `assistants.update(assistantId, options)`
also take LangGraph's keywords (`graphId` is the entry id). A request that carries a field only
the plain body has, and whose `config` is not `configurable` alone, is the plain body and is sent
as given: `id`, `note` or `default` with a `config` on `create`; `entryId`, `note`,
`description: null` or a `config` of the server's own keys on `update`. Otherwise a request is
read as LangGraph's form when it has `metadata`, `context`, `assistantId` or `ifExists` (or no
`config`) on `create`, or `metadata`, `name`, `description`, `graphId` or `context` on `update`,
or when its `config` holds only `configurable` (the plain `config` has no such key). Any other
request is the plain body above. Python's `config=` keyword is the same form.

```js
const assistant = await support.assistants.create("support", {
  name: "Concise", description: "Short answers", metadata: { team: "docs" },
  config: { configurable: { instructions: "Answer briefly." } }
});
await support.assistants.update(assistant.id, { config: { configurable: { instructions: "Answer in two lines." } } });
```

`name` is the entry id when left out; a value of `null` counts as not given. In `config.configurable`, the keys `model`, `instructions`,
`tools` and `nodes` set those assistant settings and every other key becomes its flat
`configurable` settings; `metadata` is the version's metadata and `context` its run context
(`config.context`, checked against the entry's context schema: an entry without one refuses a
context with 422 `invalid_context`).

On `create`, `assistantId` is the new assistant's id (sent as the server's `id`): 1–128 of
`A-Z a-z 0-9 _ : . -`, not starting with a dot or dash (the server makes one when it is left out).
The server's answer is returned as it comes: the assistant (201); when the id is taken,
`ifExists: "raise"` (the default) is a 409 `preset_exists`, and `ifExists: "do_nothing"` is that
assistant as it is (200, under `omega dev` and under `omega serve` without authorization
functions), or the same 409 `preset_exists` under `omega serve` with authorization functions. A
deleted assistant's id can be used again. The plain body takes the same as `id` and `ifExists`
(`RemoteAssistantCreate`).

On `update`, each keyword makes the next version. `config`, when given, is the whole configuration;
without it the latest version's configuration is kept and `metadata` or `context` set its own.
`name` and `description` rename and describe the assistant, and `graphId` moves it to that entry:
the configuration is checked against the new entry, a missing entry is a 404 `entry_not_found`,
and the assistant stops being its old entry's default. Each version records the assistant's name,
description and entry with it, and `activate` or `setLatest` bring back the ones that version
recorded. A version saved by an earlier server has `null` for each and changes none of them.
On `omega serve` with an auth policy, a move (by `graphId`, or by activating a version recorded on
another entry) needs the create decision on that entry. A run that names an assistant moved away
from its entry, "Run again" included, is a 409 `preset_moved` that names both entries. Each assistant has an `incarnation`, which a version, a rename or a move leaves as it is; an id deleted and created again has another one. A run records the incarnation it used, and "Run again", a resume or a continue of a run whose assistant was created again under its id is a 409 `preset_replaced` (no assistant fields in the answer).
`createVersion` takes the same changes as a plain body (`RemoteAssistantVersionCreate`: `config`
is optional, and `description: null` clears the description).

```js
const pro = await support.assistants.create("support", {
  assistantId: "support-pro", ifExists: "do_nothing", name: "Pro", context: { tier: "pro" }
});
await support.assistants.update(pro.id, { name: "Pro desk", graphId: "desk" });
```

A malformed value (an `assistantId` that breaks the rule, an `ifExists` other than the two, a
`context` that is not an object, an empty `name`) is refused by name with `invalid_request` before
any request, and so is any option LangGraph does not have, such as a typo, or a plain-body field like
`note` beside a `config` that holds only `configurable`: it is named, not dropped. So is a
`config` key that is neither `configurable` nor one of the server's own.

### Read an assistant's graph and schemas

Use LangGraph-style assistant reads when you have an assistant id rather than an entry id:

```js
const graph = await support.assistants.getGraph("as_1", { xray: 2 });
const schemas = await support.assistants.getSchemas("as_1");
```

`getGraph(assistantId, { xray?, signal? })` and
`getSchemas(assistantId, { signal? })` each make two sequential GET requests:
first `/studio/v1/presets/{assistantId}`, then
`/studio/v1/entries/{entryId}/graph` or `/studio/v1/entries/{entryId}/schemas`,
using the assistant's own `entryId`. The second response is returned unchanged
as `RemoteGraphDocument` or `RemoteEntrySchemas`, not converted into a LangGraph
Graph object. The assistant configures runs; it does not replace its entry's graph.

`xray` behaves exactly as in `support.graph(entryId, options)`: a positive number
is sent only on the graph request, while omitted, zero or negative values send
no `xray` query. The server validates any supplied depth. Both methods accept
an optional `signal` for both reads.

An empty or non-string assistant id raises `RemoteAgentError` with
`invalid_request` before any request. An assistant response without its own
non-empty string `entryId` raises `invalid_response` after the first read.
A refusal of either request stops the call and preserves its status, code and
details; nothing is retried, including on 503. If you already have an entry id,
use `support.graph(entryId)` or `support.schemas(entryId)` for a single request.

`assistants.getSubgraphs(assistantId, { namespace?, recurse?, signal? })` resolves
that same preset, then reads its graph at `xray=1`. With `recurse: true`, it reads
once more at the first graph's own `xray.available` depth when greater than 1.
The result maps visible subgraph node ids to flattened own descriptor fields and
immediate `nodes`/`edges` selected by their own `parentId`, including collapsed
descriptors. `namespace` selects an exact id, plus colon-delimited descendants
when recursing. This is **graph structure, not per-subgraph schemas**: the client
reads `graph?xray=` only. Studio's `GET /studio/v1/entries/{entryId}/subgraphs[/{namespace}]`
route (`StudioClient.entrySubgraphs`) answers the per-subgraph state schema and tools. Unknown own option keys, invalid ids,
non-string namespaces and non-boolean recurse values fail before requests;
inherited options are ignored. All reads share the signal and never retry.
The package root exports `RemoteAssistantSubgraphsOptions`,
`RemoteAssistantSubgraph` and `RemoteAssistantSubgraphs`.

```js
const subgraphs = await support.assistants.getSubgraphs("as_1", {
  namespace: "research", recurse: true
});
console.log(subgraphs.research?.nodes); // Immediate child nodes, not schemas.
```

`threads.create` and `threads.update` take LangGraph's `ttl`: a whole number of minutes or `{ strategy: "delete", ttl }`, sent as `{ strategy: "delete", ttlMinutes }` (1 to 525600; `null` on update clears it; under `omega serve` a sweep deletes the thread once that many minutes pass without activity and every run on it has finished; an interrupted or waiting run keeps it), and `threads.create` takes `graphId`, sent as `entryId`; other strategies, out-of-range minutes, a `null` ttl on create, an entry id the server refuses, `graphId` with `entryId`, and an update with nothing to change are refused with `invalid_request` before any request.

### Prune threads

```ts
const result = await support.threads.prune(["thread-1", "thread-2"], {
  strategy: "delete", // the default; "keep_latest" keeps each thread and its newest checkpoint
  signal: controller.signal,
});
console.log(result.deleted, result.pruned, result.skipped, result.prunedCount);
```

`threads.prune(threadIds, options?)` sends one POST to `/studio/v1/threads/prune`
and returns the body unchanged. IDs must be 1–1000 distinct nonempty strings;
invalid IDs, a strategy other than `delete` or `keep_latest`, and malformed options
are refused locally before any request. Threads are pruned independently, not
all-or-nothing. The `deleted` and `skipped` arrays each retain request order; skips
report `thread_busy` or `thread_not_found` (also used for unauthorized threads).
With `delete`, `prunedCount` equals `deleted.length`. Each thread that is
deleted or trimmed leaves its own receipt; `receiptFailed` names threads whose receipt
could not be written. A failure part way through keeps the earlier removals and its
error does not name them, so list the threads to see which remain. There are no automatic retries. See the [protocol contract](../studio-protocol/thread-prune.README.md).

`strategy: "keep_latest"` (LangGraph's) keeps each thread and its newest checkpoint,
and removes older checkpoints: older runs that ended go whole, and the newest run
keeps its steps and its last checkpoint, so `getState` answers as before,
`getHistory` returns the one checkpoint, and Continue, a fork or a rerun work from
it. A waiting or paused older run keeps its checkpoints (it can still go on from
them), and so does a newest run waiting at an interrupt; runs the project's own
run store holds are kept too. The answer's `pruned` lists each thread kept, with
`checkpointId`, `deletedRunIds`, `keptRunIds`, `removedCheckpoints` and
`keptCheckpoints`; `deleted` is empty and `prunedCount` equals `pruned.length`. A
bridge thread or an Omega Agents session is skipped with `checkpoint_not_prunable`,
since its checkpoints live with the agent's own process or session.

```ts
const trimmed = await support.threads.prune(["thread-1"], { strategy: "keep_latest" });
console.log(trimmed.pruned, trimmed.skipped);
```

`threads.chat` reads and writes a thread's conversation: `get(threadId, { leaf, signal })`, `send(threadId, message, { after, model, preset, background, idempotencyKey, signal })`, `edit(threadId, turnId, message, options)` and `retry(threadId, runId, options)`; a write answers the reply's run, which streams on `runs.stream`.

### Read thread state and history

`threads.getState(threadId)` is LangGraph's name for `threads.state`: one
authenticated GET to `/studio/v1/threads/{threadId}/state`, with no request body.
`threads.getHistory(threadId, options?)` is LangGraph's history. On the client of `connect()` (and the `Client` of the package root) its answer is the
history page (`order`, `items`, `before`), as `threads.history(threadId, page?)` answers it. On the client of
`@omega/sdk/langgraph` it is the array of ThreadState items `langgraph-sdk` answers, so `history[0].values` and
`for (const state of history)` work on a real `Array`; see "LangGraph-compatible client" below.

```js
const current = await support.threads.getState("thread-1");
console.log(current.state?.values, current.values, current.interrupts);
const page = await support.threads.getHistory("thread-1", { limit: 20 });
console.log(page.items, page.before);
// On the client from @omega/sdk/langgraph, getHistory answers the array of ThreadState items:
//   const history = await lg.threads.getHistory("thread-1", { limit: 20 });
//   console.log(history[0].values, history[0].checkpoint);
```

`getState` answers `RemoteThreadState<S>`: `threadId`, `runId` and `state` (the
latter two are null before the first run) with LangGraph's ThreadState keys beside
them: `values`, `next`, `checkpoint`, `parent_checkpoint`, `created_at`, `metadata`,
`tasks` and `interrupts`. A key the response already holds is kept (a bridged
Python LangGraph graph sends its own `native` view, and `checkpoint`,
`parent_checkpoint`, `created_at`, `metadata` and `tasks` come from it); the others
come from the state. A checkpoint reference built here is `{ thread_id,
checkpoint_ns: "", checkpoint_id, checkpoint_map: {} }`, and `getState(threadId,
item.checkpoint)` takes it back.

The `getHistory` of the LangGraph-compatible client answers an array of ThreadState items, newest first, one per
checkpoint of the page: `values` (the checkpoint's state), `next`, `tasks`,
`created_at`, `checkpoint`, `parent_checkpoint`, `metadata` (`source`, `step`,
`run_id` and the run's own start metadata) and `interrupts`. A bridged Python graph's
items are its native LangGraph views. Otherwise `tasks` and `interrupts` are empty
lists (a checkpoint of this server records neither), and `parent_checkpoint` is the next older item of the
page, `null` for the page's last. For an older page pass the last item's
`checkpoint` as `before` (`{ before: history.at(-1).checkpoint }`); the page of `connect()` carries its `before` (`{ before: page.before }`). `select` belongs to the LangGraph-compatible client.

The answer is array-like, not an `Array`: it iterates and has `length`, indexes and Array's
methods, but `Array.isArray` is false and `JSON.stringify` writes the page, as `threads.history`
does. `Array.from(history)` makes the array. `select` keeps the named fields of each item, and
`values.<key>` one key of `values`. Omitted options send no query parameters and
leave the server's defaults intact (limit 20, allowed range 1–200). The server validates page values.

The `interrupts` of a state are `{ value, id }`, one per interrupt that waits, and each `id`
is the row id of `interrupts.list` (`GET /studio/v1/interrupts`), so `interrupts.resolve(id, ...)` answers it and
`command.resume` keyed by it resumes the run. By kind of pause:

| Pause | `value` | `id` |
| --- | --- | --- |
| Bridged LangGraph `interrupt()` | The value passed to `interrupt()`, unwrapped (from the native view's `interrupts`). Parallel interrupts are one entry each. | `<runId>:wait:langgraph:id:<interrupt id>` |
| Tool approval | The approval request (`kind: "approval"`, `approvalId`, `reason`). | `<runId>:approval:<approvalId>` |
| Native wait | The wait (`kind: "wait"`, `resumeKey`, `reason`). | `<runId>:wait:<resumeKey>`; a wait that comes back in a loop has `<resumeKey>#pass<n>` as its key, and one that waits again after it was answered or withdrawn ends in `#<n>`. |

Where the interrupts list cannot be read, an entry keeps the store's base id (the form in the table without a `#`
suffix). `command.resume` answers a bridged interrupt or a wait with its answer, and an approval with a decision: `"approve"` or `"reject"`,
`true` or `false`, or `{ decision: "approve" | "reject", reason? }`; any other answer to an approval is refused with `invalid_request`
before an answer is sent.

Both `getState(threadId, { checkpointId, signal })` and `state` can read a
checkpoint belonging to the thread; omitting the checkpoint sends the original
query-free request. For example, `await support.threads.getState("thread-1", { checkpointId: "cp-1" })`.
The optional `checkpoint` object accepts `checkpoint_id` or `checkpointId`;
all supplied ids must match. Options must be own data fields: unknown keys,
accessors, blank ids and a `subgraphs` that is not a boolean are refused locally.
`subgraphs: true` adds `subgraphs` to the result (or `subgraphsUnavailable` for a run kind that records no child
workflows): the waiting or failed child states of the selected checkpoint, which is the one named by `checkpointId`,
else the newest run's last. `subgraphs: false` returns the unchanged state. `signal` cancels the request. These are not the full LangGraph options.
`getHistory(threadId, { limit, before, metadata, checkpoint, select, signal })` also takes
LangGraph's `metadata` filter (`{ run_id: runId }` keeps the items whose metadata,
`source`, `step`, `run_id` and the run's own start metadata, holds every key with
an equal value) and `checkpoint` selector (`"cp-1"` or `{ checkpoint_id: "cp-1" }`:
the page starts there); `checkpoint` with `before`, a bad value, other keys and
extra positional arguments are refused. These local refusals reject with `RemoteAgentError`
code `invalid_request` before any request rather than silently ignoring options.
Server refusals preserve status, code and details. Neither alias retries,
including on 503, or automatically fetches another page. The original `state`
and `history` names remain available.

`threads.patchState(threadId | { configurable: { thread_id } }, metadata, options?)` is LangGraph's `patchState`,
for this server's thread metadata: it reads the thread, merges `metadata` over its own (a shallow merge) and updates
once. That is two requests, so a write between them is not seen and the merge is not atomic. A config that names a
`checkpoint_id` is refused with `invalid_request`: a checkpoint's metadata is not editable here. It answers the updated thread.

`threads.updateState(threadId, values, options?)` names the checkpoint to write at with `checkpointId`, or with
LangGraph's `checkpoint` object: `{ checkpoint: { checkpoint_id: "cp-1" } }` (or `checkpointId`, with an optional
`checkpoint_ns`). Both are sent as `checkpointId`; ids that differ, an unknown key or a blank id reject with
`invalid_request` before any request.

A `checkpoint_ns` selects a subgraph, by the namespace `getState(threadId, { subgraphs: true })` reports (`node`, or
`parent:child`); "" is the thread's own graph. `getState(threadId, { checkpoint: { checkpoint_ns: "research" } })` returns
that child's state (map items need the child's `checkpoint_id` too); `getHistory(threadId, { checkpoint: { checkpoint_ns:
"research" } })` lists its checkpoints, each item with `checkpointNs`; and `updateState(threadId, values, { checkpoint: {
checkpoint_id: childCheckpoint, checkpoint_ns: "research" } })` writes into that child at one of its checkpoints, as a
new paused run whose child resumes from the edit. A namespace at any depth (`parent:child`, `parent:child:leaf`) works the same way: its finished-step
checkpoints are listed by `getHistory` and written by `updateState` (`as_node_required` when two nodes finished in that step). A namespace
with no checkpoint id is sent as given, as LangGraph's `update_state` takes it: the write lands on the newest writable
checkpoint of that namespace (one after a step with a next step, else the last checkpoint of a finished child). A
namespace with none answers 404 `checkpoint_not_found`; a namespace below a direct child the thread recorded, where no run
stored any checkpoint at that namespace, answers 422 `fork_child_level`, whose details name that child (`nodeId`). A
namespace that does hold stored checkpoints answers 404 `checkpoint_not_found` when none of them fits (for example an
`asNode` that finished at none), and a named id that no checkpoint of the namespace has answers 404 at any depth. A map's items need the child's `checkpoint_id` to pick one. A `checkpoint` object with neither an
id nor a non-empty namespace rejects with `invalid_request` before any request.

`updateState` also takes langgraph-js's form, `updateState(threadId, { values, checkpoint, checkpointId, asNode })`. The two forms
share one argument, so a plain `values` object is told from the options object by its keys: an object that holds `values` and only
option keys (`values`, `checkpoint`, `checkpointId`, `asNode`, `reason`, `acknowledgeDrift`, `signal`), with no options argument,
is read as the options form. State that has a key named `values` beside only such names is therefore ambiguous: write it as
`updateState(threadId, [state])` (a one-element list is read as the values), as `updateState(threadId, { values: state })`, or
with a non-empty options argument (`updateState(threadId, state, { asNode: "plan" })`), which reads the first argument as the
values; an empty options object does not. The answer carries the new checkpoint as `checkpoint`, with `checkpoint_map: {}`.

### Evaluate a stored run

`runs.evaluate(runId, request, options?)` scores a terminal stored run **without
executing it again**. It sends one `POST /studio/v1/runs/{runId}/evaluations`
with the request unchanged and returns the persisted evaluation from the 201
response. Supply `{ evaluators }`, where `evaluators` contains one to twenty
inline evaluator definitions or registry references supported by the server.
The server validates them and pins the resolved evaluators in the result.

```js
// Given a stored run id and evaluator definitions or references for this server:
const evaluation = await support.runs.evaluate(runId, { evaluators });
console.log(evaluation.score, evaluation.passed, evaluation.judges);
const history = await support.runs.evaluations(runId);
console.log(history.evaluations);
```

`runs.evaluations(runId, options?)` makes one GET to the same path and returns
`{ protocol, evaluations }` unchanged, not a bare array. History is newest first,
with timestamp ties kept in the server's insertion order, and is empty before
the first evaluation. Deleting the run deletes its evaluations.

Both methods encode the run id as one path segment and reject an empty or
non-string id with `invalid_request` before any request. `evaluate` also rejects
a non-object request, including `null` and arrays. The server validates the
request's fields. Both accept `{ signal }`; aborting the request does not undo
an evaluation already persisted. Neither method retries, including after a 503
or a lost response, and neither sends an idempotency key.

Server refusals keep their `RemoteAgentError` status, code and details: 404
`not_found`, 409 `run_not_terminal` or `run_not_scorable`, and 422
`invalid_experiment`, including `details.path`. Public types are
`RemoteRunEvaluationRequest`, `RemoteRunEvaluation` and `RemoteRunEvaluationList`;
nested evaluator and judge records remain JSON objects, passed through unchanged.

### List runs by status

`runs.list({ threadId?, status?, traceId?, limit?, offset? })` supports LangGraph-style status
filtering and paging while keeping the existing list response, not returning a bare array. `traceId` keeps the runs of one trace (one non-empty id of at most 256 characters); it filters across threads, so it is refused with `threadId` before any request:

```js
const page = await support.runs.list({
  threadId: "thread-1", status: "failed", limit: 10, offset: 10
});
for (const run of page.runs) console.log(run.id, run.status);
```

Studio filters by `status` before applying `offset` and `limit`, then returns the
matching runs newest first. `page.total` counts all matches before paging; use
`page.nextOffset` as the next request's `offset`, or stop when it is `null`.
An offset past the end returns an empty `runs` array and preserves the total.

The client makes one `GET /studio/v1/runs`, or `GET /studio/v1/threads/{threadId}/runs`
when `threadId` is set. With `status`, `limit` and `offset` all omitted or `undefined`,
the request has no query parameters and returns all runs in scope. Otherwise:

- `status` accepts one of `succeeded`, `failed`, `waiting`, `running`, `paused`,
  `interrupted`, `cancelled` or `queued`, or a non-empty array of distinct statuses
  to keep runs in any of them, for example `status: ["failed", "cancelled"]`. An
  array is sent as one comma-separated `status` value in the given order; a single
  status is sent as before. An empty array, a duplicate, a member that is not a
  string and an unknown status raise `RemoteAgentError` with code `invalid_request`
  before dispatch. LangGraph's `runs.list` takes one status.
- `limit` is a whole number from 1 to 1000 (default 10); `offset` is a whole
  number from 0 to `Number.MAX_SAFE_INTEGER` (default 0). Invalid values,
  including `null`, raise `RemoteAgentError` with code `invalid_request` before dispatch.
- The client sends these options as query parameters and returns the server's
  page unchanged. A response without its own `runs` array raises `invalid_response`.
  Server errors retain their status, code and details; the client does not retry.

### Search threads and filter by status

`threads.search` is LangGraph's search, with `sortBy` and `sortOrder` for `sort` and `order`; `sortBy` takes `updatedAt`, `createdAt`, `name`, `id` or `status`, and langgraph-sdk's `updated_at`, `created_at` and `thread_id`, while `state_updated_at` is refused (without echoing it) because this server has no such sort. On the client of `connect()` it answers the page
(`threads`, `total`, `nextOffset`), as `threads.list` does; on the client of `@omega/sdk/langgraph` it answers the array of matching threads that
`langgraph-sdk` answers (`for (const thread of await client.threads.search(...))`, `found[0]`, `Array.isArray(found)`), with the count from `threads.count`. A thread `status` of `search` and `count` takes LangGraph's
`interrupted` as the list of Omega statuses it covers, `interrupted`, `paused` and `waiting`, sent in one request
(`status=interrupted,paused,waiting`; the server also takes that comma list, or a repeated `status`, from any caller); `list` sends the one status
given. Any other status is sent as given.

### Count threads and crons

`threads.count` and `crons.count` use LangGraph's count names and return a number:

```js
const threadCount = await support.threads.count({ entry: "support", status: "idle" });
const cronCount = await support.crons.count({ entry: "support", threadId: null });
```

- `threads.count(filter?, options?)` sends one `POST /studio/v1/threads/count` with the `search`, `entry`, `status`, `metadata`, `values` and `ids` filters (1 to 100 distinct thread ids in the server's id format; a `null` search, entry, status or ids leaves that filter out) and returns the server's `count`. Pagination, sorting, selection, extraction and any other field are refused with `invalid_request` before any request. A response without its own non-negative whole-number `count` is refused with `invalid_response`.
- `crons.count(filter?, options?)` sends one `POST /studio/v1/crons/count` with the `entry`, `threadId` and `paused` filters given (`enabled`, LangGraph's opposite of `paused`, is sent as `paused`) (`{}` for none) and returns the server's `count`; `threadId: null` (crons on no thread) has no server filter, so the client pages `POST /studio/v1/crons/search` 100 at a time, oldest first (`createdAt` ascending), and counts crons whose own `threadId` is null. An `entry` or `threadId` must be a non-empty string (`threadId` may be null) and `paused` or `enabled` a boolean, not both; any other filter or options key (such as `assistantId`) and invalid filters are refused with `invalid_request` before any request.
- `threads.search`, `threads.list` and `threads.count` accept `values`, a JSON object matched key by key against each thread's current state values; `search` and `list` also accept `extract`, 1 to 10 `{ alias: "dot.path" }` entries returned as each thread's `extracted` (null where a path is missing). A `values` that is not a plain object, an `extract` with more than 10 entries or a non-string path, and `extract` on `count` are refused with `invalid_request` before any request. When the run `threads.state` would use has no records, `threads.state` answers `not_found`, while `values` and `extract` read the next-older readable run; a thread with no readable run has `values` `{}` and each `extract` path `null`.
- `threads.search`, `threads.list` and `threads.count` accept `ids`, 1 to 100 thread ids (`search` and `list` drop duplicates and send them comma-joined; `count` sends the list in its request body) that narrow every other filter; `search` and `list` also accept `select`, a list of top-level thread fields (`id` is returned), and then answer the selected threads (`threads.list` answers a `RemoteThreadSelectedList`, `threads.search` the page that is also the list of them). An `ids` that is not an array of nonblank strings without commas, an unknown `select` field, and `select` on `count` are refused with `invalid_request` before any request.
- `crons.count(filter?, options?)` reads `GET /studio/v1/crons` once and counts exact matches locally. The optional filters are `entry` and `threadId`; leaving either out matches all values for that field. `threadId: null` matches only crons with their own `threadId` set to null, not a missing field. An `entry` must be a non-empty string and a `threadId` must be a string or null; invalid filters are refused with `invalid_request` before any request.

Both methods accept `{ signal }` as the second argument, including after an omitted filter (`count(undefined, { signal })`). Neither retries, including on a 503; server refusals preserve their `RemoteAgentError` status, code and details.

### Search crons

`crons.search(filter?, options?)` uses LangGraph's search name and returns an array of
crons as the server sent them, not a list envelope. It sends `POST /studio/v1/crons/search`
with `limit` and `offset` and the filters and sort given:

```js
const crons = await support.crons.search({ entry: "support", paused: false, sortBy: "next_run_at", sortOrder: "asc", limit: 10 });
```

- `entry`, `threadId` (non-empty strings) and `paused` (a boolean) match exactly on the server; omitting one leaves that field unrestricted.
- `enabled` (a boolean) is LangGraph's name for the opposite of `paused` and is sent as `paused`: `enabled: true` keeps running crons only. Giving both `paused` and `enabled` is refused. `crons.count` takes `enabled` too.
- `sortBy` is `createdAt` (default) or `nextRunAt`, also accepted as `created_at`, `next_run_at` and LangGraph's `next_run_date`; `sortOrder` is `asc` or `desc` (default, newest first). Before this release search returned crons oldest first; pass `sortOrder: "asc"` for that order.
- `limit` is a whole number from 1 to 1000 (default 10); a limit above 100 is requested in successive pages of 100, stopping at a short page or the server's `total`. `offset` is a whole number from 0 to `Number.MAX_SAFE_INTEGER` (default 0).
- `threadId: null` (crons on no thread) has no server filter: the client pages the search 100 at a time with the other filters, keeps crons whose own `threadId` is null, and returns `limit` of those from `offset`.
- A read of more than one page is not a snapshot: each page is a separate request, so a cron created, deleted or rescheduled between pages shifts the later ones. A cron already returned (same `id`) is not returned again, but one can be missed. A count of `threadId: null` reads oldest first, so a cron created while it pages lands after the pages already read.

Invalid filters or pagination, and a filter or options key search does not read (such as LangGraph's `assistantId`: the server has no assistant filter for crons yet, so filter by `entry`), fail with `invalid_request` before any request. A response
without its own `crons` array fails with `invalid_response`. Pass `{ signal }` as the second
argument, including `search(undefined, { signal })`. No request is retried, including on
503; server refusals preserve their `RemoteAgentError` status, code and details.

### Breakpoints

`runs.getBreakpoints(runId)` reads `{ runId, breakpoints: { before, after }, live }`.

A run's memory and drift: `runs.getMemory(runId)` reads its current memory (or why the entry offers none), `runs.createMemory(runId, { content, tags?, scope? }, { idempotencyKey? })` adds one, `runs.deleteMemory(runId, recordId, { idempotencyKey? })` removes one, and `runs.drift(runId)` says whether the run ran on its entry's current graph, which nodes changed, and which checkpoints can still be forked. Each sends one request and does not retry; arguments the server would refuse are refused first with `invalid_request`.
`runs.setBreakpoints(runId, { before, after })` replaces both lists and returns the same shape;
leaving a side out clears it to `[]`. Both methods accept an optional final `{ signal }`.
Use node ids from your top-level graph and, when replacing breakpoints, a run that has not ended:

```js
const current = await support.runs.getBreakpoints(liveRunId);
await support.runs.setBreakpoints(liveRunId, { before: ["review"], after: [] });

const run = await support.runs.create({
  input: "Review this answer.",
  interruptBefore: ["review"],
  interruptAfter: ["draft"]
});
```

`runs.create`, `runs.wait` and `runs.stream` accept LangGraph's `interruptBefore` and
`interruptAfter` names. They are sent as `breakpoints.before` and `breakpoints.after`, not
as extra fields. Do not supply an alias and its matching `breakpoints` side together, even
if both lists are equal or empty: the client refuses that with `invalid_request` before
sending anything. An alias for one side can accompany the native name for the other.
The aliases and replacement lists must be arrays of non-empty strings; `[]` is allowed.
Breakpoint reads, replacements and run-start requests are not retried. Server refusals keep
their `RemoteAgentError` status, code and details, including 409 for a run that already ended
and the server's 422 breakpoint validation codes.

### Model selection

On servers supporting model selection, `listModels(entryId?)` returns a `RemoteModelList` envelope with `models`: each `RemoteModel` has `id`, `provider`, `displayName`, `available` and optional `reason`.

```js
const { models } = await support.listModels("support");
const chosen = models.find((model) => model.available);
if (chosen) await support.runs.wait({ input: "Where is order 7?", model: chosen.id });
```

`runs.create`, `runs.wait` and `runs.stream` accept `model`; `asTool` accepts it in options, and `remoteGraph` in default config, `withConfig` or per-call config.
Thread create/update accept `model: string | null`; `null` clears the thread override. Changes apply from the next run, not to a run already in progress.
The server resolves run > thread > preset > agent. Omission keeps the existing defaults; `run.model`, when present, records `{ requested?, effective, source }`.
Unknown models return 400 `model_unknown`; unavailable models return 422 `model_unavailable`, preserved as `RemoteAgentError` rather than silently falling back.

### Graph-shaped remote calls

`remoteGraph(client, { entry?, assistant?, config? })` is a thin, source-checkout
RemoteGraph-style facade over `connect`, not a new transport or full LangGraph replacement.
An assistant is an id or `{ id, version? }`; without `entry`, its entry is looked up.

```js
import { remoteGraph } from "@omega/sdk";

// Reuse the connected client and an existing server thread.
const graph = remoteGraph(support, { entry: "support" })
  .withConfig({ configurable: { thread_id: "thread-1" }, metadata: { source: "app" } });
const answer = await graph.invoke("Where is order 7?");
for await (const part of graph.stream("And order 8?", {}, { streamMode: ["values", "updates"] })) {
  console.log(part.event, part.data);
}
const snapshot = await graph.getState();
const checkpoints = await graph.getStateHistory({}, { limit: 10 });
```

- `remoteGraph` is not a drop-in for `@langchain/langgraph`'s `RemoteGraph`. `stream` yields `RemoteStreamPart` frame
  objects, not tuples, unless `frameView: "langgraph"` is given on the client's run streams; a paused run does not throw
  `GraphInterrupt`, and `invoke` returns `{ __interrupt__: [...], runId }`, so callers check for that key. A failed run that
  reached its recursion limit throws `RemoteAgentError` with code `recursion_limit` and the message "The run reached its
  recursion limit (N)." (without the number when the run records none).
- `invoke(input, config?)` returns the succeeded run's output. A `waiting` run returns
  `{ __interrupt__: [{ value, id }, ...], runId }`, LangGraph's item: `value` is the interrupt's payload (the `input` of its
  `client.interrupts` record) and `id` its `client.interrupts` id, with none of the Omega record's other fields. A run the
  interrupts list holds no row for gives its approvals, else its pause, in the same shape. A `langgraph`-view stream of a
  run that ends waiting carries one `__interrupt__` part per pause in `updates` and `values`: a bridge entry's own server part
  is kept (its id is rewritten to the interrupts id only when it is a LangGraph id the interrupts rows carry as
  `langgraph:id:<id>`), and a workflow with no such part gets the client's. Every other returned
  status, including `paused`, `interrupted`, `failed` and `cancelled`, throws
  `RemoteAgentError` with code `run_not_succeeded` and details `{ runId, status }`.
- `invoke` and `stream` take LangGraph's Command, `{ resume }` or a LangGraph `Command` instance (an object input with an own `resume` is read as one): its `resume`, `update` and `goto` resume the waiting run of the thread in `configurable.thread_id` through `client.runs.wait` / `client.runs.stream`, as those methods take them, refusing no thread id, `graph` and a Command beside other input keys before any request; `batch` refuses a Command input.
- `stream(input, config?, { streamMode? }?)` yields unchanged `RemoteStreamPart` objects,
  including control frames; its default mode is `values`. Closing the iterator closes
  the underlying stream, not the server run. `signal` stops invoke requests or streaming;
  state/history methods do not support signal cancellation in this sub-slice.
- `withConfig` returns a new facade. Defaults and call overrides shallow-merge
  `configurable` and `metadata` separately; the newer `signal` wins.
- `getState(config?)` requires an effective `configurable.thread_id` and returns the
  latest `{ values, next, config, metadata: {}, tasks: [], createdAt: null }`. Its config
  contains the thread id and a `checkpoint_id` when available. The endpoint supplies
  neither metadata nor tasks. Only `updateState` uses a `checkpoint_id`; the other calls
  refuse a non-null one with `invalid_request` rather than pretending to select or replay it.
- `getStateHistory(config?, { limit?, before?, filter? }?)` also requires a thread id. `limit`
  defaults to 10, `before` is a cursor or a config (`{ configurable: { checkpoint_id } }`), and
  `filter` is a metadata filter. It returns
  a promise of one array of raw `RemoteCheckpointState` items, newest first, not mapped
  graph snapshots. Use `client.threads.history` for the server's continuation cursor.
- `updateState(config, values, asNode?)` writes the thread's state through
  `client.threads.updateState`: one request, nothing runs, and the next run continues from the
  written state. It writes at the config's `checkpoint_id` when one is set, else at the server's
  newest writable checkpoint (the checkpoint at the end of a finished run is not writable), and
  resolves to a config with the new run's id.
- `getGraph(config?, { xray?, signal? }?)` returns the entry's graph document from `client.graph`
  unchanged, not a LangGraph `Graph` object; `xray: true` opens nested graphs one level, an integer that many.
- Next sub-slices: mapped/paginated graph history.

#### Batch execution

`graph.batch(inputs, config?, { returnExceptions? }?)` invokes inputs **sequentially**,
waiting for each run to settle before starting the next, and returns results in input
order. A single config is broadcast; a config array supplies one config per input.
Defaults and `withConfig` still apply. Unequal array lengths raise `invalid_request`
before any request, even with `returnExceptions: true`. Empty inputs return `[]`
without requests (the config array, if supplied, must also be empty).

```js
const answers = await graph.batch(["Where is order 7?", "And order 8?"], {
  metadata: { source: "batch-example" }
});
const results = await graph.batch(["First question", "Second question"], [
  { configurable: { thread_id: "thread-1" } },
  { configurable: { thread_id: "thread-2" } }
], { returnExceptions: true });
```

By default, the first refusal rejects the batch and later inputs are not started.
With `returnExceptions: true`, that input's slot contains its `RemoteAgentError`,
including the original status, code and details, and execution continues. Waiting
interrupts remain ordinary results, as with `invoke`. Nothing is retried.

## Manage project deployments

`DeploymentClient` is separate from `connect(url, { token })`. It addresses a project control
plane's `/workspace/deployments` API, not a deployed agent's `/studio/v1` API. Use that control
plane's base URL and bearer token; do not substitute the deployed agent's runtime token.

```ts
import { DeploymentClient, type DeploymentCreateInput } from "@omega/sdk";

// Supply these from your application; bundle is a prepared project bundle, not a path.
function projectDeployments(baseUrl: string, token: string, bundle: DeploymentCreateInput["bundle"]) {
  const deployments = new DeploymentClient({ baseUrl, token });
  return deployments.create({ name: "support", bundle });
}
```

| Call | Result / required input |
| --- | --- |
| `create({ name, bundle, ... })` | Uploads the bundle and waits for `live`; unchanged create options also accept settings, secret names and status callbacks. |
| `list()` | Deployment summaries. |
| `get(id)` | Deployment detail, including revisions. |
| `revisions(id)` | Revisions newest first, read from deployment detail. |
| `rollback(id, revision, { expectLive, idempotencyKey? })` | Requests a rollback to a previously live revision; `expectLive` is the revision you observed live. |
| `logs(id, { source: "build" \| "runtime", follow?, signal? })` | Async iterable of line/end events; followed streams use the existing reconnect behavior. |

Creation derives its retry key from the deployment input. Rollback accepts an explicit retry key;
reuse it only for the same change. `DeploymentClientError` preserves the existing typed refusal
fields. The class also retains its existing `find`, `health`, `rotateToken` and `delete` methods.
The SDK re-exports the class itself, not a wrapper or another HTTP transport. Only its narrow
client module loads; importing the SDK does not import the agent-server root barrel.

To work with one region, as `omega deploy --region` does, pass `region` with that region's
endpoint: `new DeploymentClient({ baseUrl: regionalBaseUrl("eu"), region: "eu", token })`.
`regionalBaseUrl` reads the endpoint from `OMEGA_DEPLOY_REGION_ENDPOINTS` (or an `env` you pass)
and checks the whole map first. The client asserts the region on `list` and `get` and sends it with
each `create`. A control plane that serves another region refuses with `wrong_region`; the error's
`requestedRegion` and `endpoint` say where it is served, and the client never follows that endpoint.

This is a source-checkout API addition. Both packages remain private; it is not a publication
receipt or a claim that a compatible hosted control plane is available. Existing runtime
`connect(url, { token })`, threads, runs, streams and `asTool` are unchanged.

## What it does not include

Apart from the agent-runtime and project-deployment clients above, `@omega/sdk` contains the framework functions listed here. The portable project deployment protocol is not the Future AGI platform SDK: platform sandboxes, runs, connectors, keys and datasets belong to that separate SDK.

Install the Python package with `pip install futureagi`, or the TypeScript package with `npm i @future-agi/sdk`.

[Use Omega with the Future AGI platform](../../docs/public-docs/deploy/managed-offering.md) says what stays in Omega and what the Future AGI SDK takes over. The operator daemon, the managed cloud service, billing and the console are not part of this package either; see the [open-core boundary](../../docs/OPEN-CORE-BOUNDARY.md).

## License

Apache-2.0. See [`LICENSE`](./LICENSE) (identical to the repository root [`LICENSE`](../../LICENSE)).
