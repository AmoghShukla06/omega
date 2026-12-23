# Resolve many approvals at once
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/deploy/resolve-many applies-to=sdk -->

Approve or reject several workflow approvals in one request with `client.interrupts.resolveMany(items)`.

## When to use

- Several approvals are pending at **the same run's current waiting checkpoint**.
- You want one receipt per decision, in the order you sent them.
- If one decision is invalid, none of the decisions should be applied.

## When not to use

- **Approvals belong to different runs or checkpoints.** Resolve them separately.
- **A deployed run's tool call is waiting for approval.** Resolve that call on its own with `interrupts.resolve`, which uses the single-interrupt route shown in [Answer an approval over HTTP](../../deploy/answer-an-approval.md). For tool approvals your own app handles in process, see [Approve tool calls from a web UI](approve-tool-calls-from-a-web-ui.md).
- **You want to continue a breakpoint.** A batch accepts only workflow approvals and waits. Continue a breakpoint with `interrupts.resolve`.

## Before you start

- A deployment's URL and token, and the [JavaScript client](../../deploy/connect-to-a-deployment.md).
- A workflow with parallel approval nodes, so several approvals wait at one checkpoint. The example reviews two refund requests; it does not send payments or call a model.

The [Python client](../../deploy/connect-from-python.md) has the same calls: `client.runs.wait(...)`, `client.interrupts.list(run_id=...)`, and `client.interrupts.resolve_many(...)`. Item keys stay `interruptId`. The tested Python example is `examples/docs/how-to/deploy/resolve-many/resolve_many.py`.

The web-UI example's tool approvals are in-process callbacks, not deployment interrupts; this example uses workflow approval nodes.

<details><summary>Source</summary>

Python calls: `sdks/python/omega_client/src/omega_client/__init__.py:2237-2240`, `sdks/python/omega_client/src/omega_client/__init__.py:873`, `sdks/python/omega_client/src/omega_client/__init__.py:877-884`. Batch eligibility and the shared checkpoint requirement: `packages/studio/src/interrupts/decisions.ts:131-159`, `packages/studio/src/interrupts/decisions.ts:166-176`. Single-interrupt resolve in the JavaScript client: `packages/sdk/src/remote/client.ts:1490-1491`. The web-UI example's tool policy, in-process approval callback and custom HTTP server: `examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts:15-24`, `examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts:36-53`, `examples/docs/how-to/deploy/hd/approve-tool-calls-from-a-web-ui.ts:90-119`.

</details>

## Steps

<!-- steps -->
### Start a review run

These functions use the test's `refund-review` entry. For your deployment, substitute your own workflow entry and input.

<!-- include: examples/docs/how-to/deploy/resolve-many/resolve-many.ts#L7-L12 -->
```ts
// Step 1: start the fixture's two parallel refund reviews; no model or money is involved.
export async function startReview(client: RemoteAgentClient) {
  const run = await client.runs.wait({ entry: "refund-review", input: "Review sample refunds." });
  if (run.status !== "waiting") throw new Error("Expected a run waiting for review.");
  return run;
}
```

### List the waiting approvals

Filter by `runId` and `status: "pending"`, then choose the workflow approvals you intend to review. The response's `pending` count covers all pending interrupts within your authorization scope, not only your filtered list. With the example's deployment token, that count is server-wide.

<!-- include: examples/docs/how-to/deploy/resolve-many/resolve-many.ts#L14-L21 -->
```ts
// Step 2: list this run's pending interrupts. `pending` counts the whole server, not this filter.
export async function listWaiting(client: RemoteAgentClient, runId: string) {
  const listed = await client.interrupts.list({ status: "pending", runId });
  return {
    ...listed,
    interrupts: [...listed.interrupts].sort((a, b) => a.nodeId.localeCompare(b.nodeId))
  };
}
```

### Check a refused request

A missing interrupt makes the batch fail with 409 `invalid_interrupt_batch`. The example sends a valid first decision and a missing second interrupt, catches the refusal, then reads the waiting list again: both original approvals are still pending.

This is a request refusal, not a reviewer's `reject` decision. A valid `reject` is applied along with the rest of the batch and needs a nonblank reason.

<!-- include: examples/docs/how-to/deploy/resolve-many/resolve-many.ts#L23-L43 -->
```ts
// Step 3: a valid first item plus a nonexistent second is refused; neither is decided.
// Deliberately exercise this only against the disposable local fixture.
export async function showRefusal(client: RemoteAgentClient, runId: string, validId: string) {
  const before = await listWaiting(client, runId);
  try {
    await client.interrupts.resolveMany([
      { interruptId: validId, decision: "approve" },
      { interruptId: "interrupt-does-not-exist", decision: "approve" }
    ]);
  } catch (error) {
    if (!(error instanceof RemoteAgentError) || error.code !== "invalid_interrupt_batch") {
      throw error;
    }
    const after = await listWaiting(client, runId);
    if (JSON.stringify(after.interrupts) !== JSON.stringify(before.interrupts)) {
      throw new Error("A refused batch changed the waiting list.");
    }
    return { status: error.status, code: error.code, before, after };
  }
  throw new Error("Expected the batch to be refused.");
}
```

### Apply the decisions together

Send a nonempty array of distinct `interruptId` values and their decisions. The example approves the first refund and rejects the second with a reason.

The client sends `POST /studio/v1/interrupts/resolve` with a `resolutions` array.

<!-- include: examples/docs/how-to/deploy/resolve-many/resolve-many.ts#L45-L56 -->
```ts
// Step 4: approve one review and reject the other in a single request. Rejection needs a reason.
export async function resolveReviews(
  client: RemoteAgentClient, approveId: string, rejectId: string
) {
  return client.interrupts.resolveMany([
    { interruptId: approveId, decision: "approve" },
    {
      interruptId: rejectId, decision: "reject",
      reason: "The second refund needs an order check."
    }
  ]);
}
```

### Read the receipts

The response has a `receipts` array, one receipt per input item in request order. Read each receipt's `interruptId`, `detail.decision` and `detail.reason`; a rejection reason is trimmed, kept on the receipt and passed to the workflow.

<!-- include: examples/docs/how-to/deploy/resolve-many/resolve-many.ts#L58-L70 -->
```ts
// Step 5: the response is { receipts }, not runs. Receipts follow the request's item order.
export function readReceipts(batch: RemoteInterruptsResolved) {
  return batch.receipts.map((receipt) => {
    const detail = receipt.detail;
    if (detail === null || typeof detail !== "object" || Array.isArray(detail)) {
      throw new Error("Expected receipt detail.");
    }
    return {
      id: receipt.id, interruptId: receipt.interruptId,
      decision: detail.decision, reason: detail.reason
    };
  });
}
```

### Resolve in the background

`background: true` sends `Prefer: respond-async`; the server answers 202 with the receipts. A `fetch` option on `connect()` observes the status:

<!-- include: examples/docs/how-to/deploy/resolve-many/run-fixture.ts#L23-L36 -->
```ts
export async function backgroundWithSdk(url: string, token: string) {
  const statuses: number[] = [];
  const observing: RemoteFetch = async (input, init) => {
    const response = await fetch(input, init);
    if (init?.method === "POST" && input.endsWith("/studio/v1/interrupts/resolve")) statuses.push(response.status);
    return response;
  };
  const client = connect(url, { token, fetch: observing });
  const run = await startReview(client);
  const waiting = await listWaiting(client, run.id);
  await client.interrupts.resolveMany(waiting.interrupts.map((item) => ({ interruptId: item.id, decision: "approve" as const })),
    { background: true });
  return statuses;
}
```

On the wire, `POST /studio/v1/interrupts/resolve` takes a `{ resolutions }` body and that header:

<!-- include: examples/docs/how-to/deploy/resolve-many/run-fixture.ts#L39-L49 -->
```ts
export async function backgroundOnTheWire(url: string, token: string) {
  const client = connect(url, { token });
  const run = await startReview(client);
  const waiting = await listWaiting(client, run.id);
  const response = await fetch(`${url}/studio/v1/interrupts/resolve`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", prefer: "respond-async" },
    body: JSON.stringify({ resolutions: waiting.interrupts.map((item) => ({ interruptId: item.id, decision: "approve" })) })
  });
  return { status: response.status, receipts: ((await response.json()) as { receipts: unknown[] }).receipts.length };
}
```

### Run the steps

Connect with `OMEGA_URL` and `OMEGA_TOKEN`. The example starts the `refund-review` workflow, lists its approvals, demonstrates a refused request, and then applies the valid batch. Run the refusal demonstration only against a disposable fixture.

From the repository root, the launcher serves the `refund-review` project on 127.0.0.1 behind a generated token, runs `main()`, then both background forms, and prints their results:

<!-- verified-by: examples/docs/how-to/deploy/resolve-many/run-fixture.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/resolve-many/run-fixture.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/deploy/resolve-many/run-fixture.ts timeout=120 -->
```text
{"receipts":["approve","reject"],"pendingAfter":0,"sdkBackgroundStatuses":[202],"wireBackground":{"status":202,"receipts":2}}
```

The TypeScript file imports the SDK types and error class:

<!-- include: examples/docs/how-to/deploy/resolve-many/resolve-many.ts#L3-L5 -->
```ts
import {
  connect, RemoteAgentError, type RemoteAgentClient, type RemoteInterruptsResolved
} from "@omega/sdk";
```

<!-- include: examples/docs/how-to/deploy/resolve-many/resolve-many.ts#L72-L92 -->
```ts
// Step 6: run the steps against the local fixture and print one credential-free JSON line.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const run = await startReview(client);
  const waiting = await listWaiting(client, run.id);
  const [first, second] = waiting.interrupts;
  if (waiting.interrupts.length !== 2 || first === undefined || second === undefined ||
      first.kind !== "approval" || second.kind !== "approval" ||
      first.checkpointId !== second.checkpointId) {
    throw new Error("Expected two approvals at the same waiting checkpoint.");
  }
  const refused = await showRefusal(client, run.id, first.id);
  const batch = await resolveReviews(client, first.id, second.id);
  const receipts = readReceipts(batch);
  const remaining = await listWaiting(client, run.id);
  const result = { runId: run.id, waiting, refused, batch, receipts, remaining };
  console.log(JSON.stringify(result));
  return result;
}
```
<!-- /steps -->

<details><summary>Source</summary>

Connecting: `packages/sdk/src/remote/client.ts:204-206`. Starting a run and waiting: `packages/sdk/src/remote/client.ts:1092-1102`, `packages/sdk/src/remote/client.ts:1103-1105`, `packages/sdk/src/remote/client.ts:1396-1399`. JavaScript list and batch calls: `packages/sdk/src/remote/client.ts:1575-1577`, `packages/sdk/src/remote/client.ts:1581-1592`. The request, receipt and options types: `packages/sdk/src/remote/types.ts:1481-1512`. List filtering and pending count: `packages/studio/src/interrupts/routes.ts:50-87`. Batch validation before the run resumes: `packages/studio/src/interrupts/decisions.ts:132-178`. Rejection reasons: `packages/studio/src/interrupts/decision.ts:30-35`, `packages/studio/src/interrupts/decision.ts:145-150`. Receipt fields: `packages/studio/src/interrupts/decisions.ts:243-268`. Receipt ordering: `packages/studio-protocol/src/interrupt.ts:181-182`.

</details>

## Check that it works

The test starts a real `omega serve` on 127.0.0.1 with an isolated store and a deterministic workflow, and runs both clients against it in separate runs. No model key is needed.

<!-- verified-by: examples/docs/how-to/deploy/resolve-many/resolve-many.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts --test \
  examples/docs/how-to/deploy/resolve-many/resolve-many.test.ts
```

It checks that a refusal preserves the waiting approvals. For a successful approve/reject batch it checks the receipt order and recorded decisions.

## Limits

> [!WARNING]
> **The batch is one checkpoint's decisions, not a transaction across runs.**
> - Only workflow `approval` and `wait` interrupts can be batched; live `tool` approvals and breakpoints cannot.
> - Every item must still be pending at the same current waiting checkpoint.
> - Validation happens before the batch resumes the workflow. This does not promise to roll back later workflow actions if the resumed run fails.
> - By default, the request returns when the resumed run stops executing. Use `background: true` or `Prefer: respond-async` to receive the receipts with HTTP 202 once the decisions are recorded and the run carries on.

<details><summary>Source</summary>

Batch validation, starting one execution, and releasing the claims if the batch is not taken: `packages/studio/src/interrupts/decisions.ts:132-216`. Response timing and receipts: `packages/studio/src/interrupts/routes.ts:155-175`. JavaScript background option: `packages/sdk/src/remote/types.ts:1533-1538`; it sends the header at `packages/sdk/src/remote/client.ts:1581-1592`. The server answers 202 when the request prefers async: `packages/studio/src/interrupts/routes.ts:157-166`. `connect()`'s `fetch` option: `packages/sdk/src/remote/types.ts:2491-2492`.

</details>

## If something goes wrong

- **409 `invalid_interrupt_batch`.** An interrupt has left the pending state, is missing, or belongs to another run/checkpoint. Refresh the waiting list before choosing a new batch.
- **422 `invalid_interrupt_batch`.** Check for duplicate ids or an unsupported interrupt kind.
- **422 `invalid_decision`.** Use a decision allowed by that interrupt and include a reason when rejecting.
- **422 `invalid_answer`.** A batched Omega `wait` needs an answer that fits its [answer schema](../../orchestration/workflows-execution.md#answer-schema-of-a-wait-step).
- **401.** Check that the token belongs to this deployment; do not print it in logs.

<details><summary>Source</summary>

Batch refusals: `packages/studio/src/interrupts/decisions.ts:132-160`, `packages/studio/src/interrupts/decisions.ts:168-188`. Invalid decisions: `packages/studio/src/interrupts/decision.ts:41-46`. Invalid answers: `packages/studio/src/interrupts/decision.ts:74-87`, `packages/studio/src/interrupts/decision.ts:126-127`. Bearer-token refusal: `packages/agent-server/src/serve/front-server.ts:516-522`.

</details>

## Related

<!-- cards -->
- [Approvals](../../deploy/approvals.md): the reference.
- [Approve tool calls from a web UI](approve-tool-calls-from-a-web-ui.md): review live tool calls.
- [Call a deployed agent from code](../../deploy/connect-to-a-deployment.md): connect, start runs and read results.
- [Connect from Python](../../deploy/connect-from-python.md): Python client setup.
<!-- /cards -->
