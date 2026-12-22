# Swarm control-plane split

This is the implementation-facing extract of the swarm design's **Prior work and control-plane split** decision. The launch design remains the source of truth; this file keeps the repository decision reviewable alongside the code that consumes it.

## Prior work

The four unmerged branches were inspected against `origin/main` before batch 2 work began.

| Branch | Decision | Batch 2 consequence |
|---|---|---|
| `fix/a2a-scale-hardening` | Merge separately as A2A hardening. Do not copy its A2A transport, card, push, or conversation-slot code into the swarm hub. | The Ed25519 key-ring and canonical-signing work is a dependency for the batch 3 worker-identity gate, not for the interim batch 2 bearer. The remote-A2A slot limits do not replace swarm admission or queue leases. |
| `feat/mailbox-wal-checkpoint-compaction-retry` | Merge the complete branch before the server mailbox work. It contains the WAL lock/concurrency fix and the later cold-CLI sync, archive compaction, race retry, and bounded acknowledgement retry. | Reuse the mailbox interfaces and retry semantics. The Postgres hub mailbox must preserve the same append-if-current and idempotent acknowledgement contract; do not copy the file archive implementation into Postgres. |
| `fix/agent-mailbox-wal-lock-concurrency` | Drop as a standalone input. Its functional commits are ancestors of the checkpoint/compaction branch. | There must be one mailbox implementation path, not two competing WAL fixes. |
| `feat/society-lean-coordination-and-marble-adapter` | Port the lean handoff and bounded-call ideas, plus the focused `society-runtime` changes, when wiring the remote `workerExecutor`. Keep the MARBLE adapter as an optional benchmark adapter, not part of the hub or worker protocol. | The remote executor receives the existing `workerExecutor` contract and bounded, deduplicated handoffs. It does not introduce a second society wire format, a MARBLE dependency, or a second board stream. |

None of these branches changes the single-stream or `SocietyBoardModel` contract from batch 1. Batch 2 should merge or port the decisions above without re-opening the board interfaces.

## OSS and EE ownership

The control-plane boundary is explicit:

- **Omega OSS owns the swarm runtime.** `omega serve` exposes `/swarm/v1`, the queue and tenant-lease ownership, the SSE board stream, `/agent-mailboxes`, the interim swarm-scoped bearer, the embedded loopback SQLite hub, and the `omega worker --swarm` client. The remote executor, retry/plan cache, shard admission, mailbox sender stamping, and the remote width profile are OSS runtime behavior.
- **Omega OSS owns the existing Studio surface.** `/studio/v1` remains the local/open protocol surface, including society control, run control and approval routes. The new `/swarm/v1` mount sits above `studioMount`; it must not be hidden behind or routed through the hosted Console/Workspace APIs.
- **Omega EE owns hosted Console and Workspace control.** `/os/*` and `/workspace/*` are the hosted `omega fleet` surfaces. They continue to own hosted agent/process lifecycle, hosted conversations, hosted approvals, sandbox lifecycle, and provider/account policy. OSS must not add aliases for these routes or make the swarm hub depend on them. `fleet-command.ts` may keep its existing surface fallback, but the batch 2 swarm protocol is not a `/os` or `/workspace` protocol.
- **Pools are an OSS protocol with a phase-2 placement gate.** The pool schema may name E2B, Daytona, Modal, Omega, Docker, `command:<script>` and `byo`, and the extended provider registration can be prepared. Until the batch 3 security gate, actual batch 2 workers are limited to operator-owned VMs and local Docker with the hub-issued interim bearer. No provider key, hub credential or hosted-sandbox create request is sent by a batch 2 worker.
- **There is no EE-only dependency in the P2 proof.** The multi-host proof uses an OSS hub, Postgres, owned GCP VMs and the $0 fake executor. EE adapters can consume the stream later, but P2 does not require `/os`, `/workspace`, hosted sandboxes or a separate board model.

This split applies to every other batch 2 item: queue compaction and retries are OSS; the sharded hub is OSS; the remote executor and worker command are OSS; board SSE and remote controls are OSS; mailbox routes are OSS; pool drivers are gated OSS adapters; and the multi-host proof is OSS plus owned infrastructure. EE work is an adapter or hosted policy layer, never a second swarm protocol.

## Hub guarantees

What the `/swarm/v1` hub promises its planner, workers and operators. Each has a test in `packages/agent-server/src/serve/mounts/swarm*.test.ts`.

- **Results are durable and in order.** A member's one result row gets its sequence in the hub's SQLite file in the order the results settled, so a planner that resumes with `after` across a hub restart misses none and sees none twice. The row also marks the member's key as done: enqueuing it again returns the stored result.
- **Storage follows live work.** The queue compacts on a count or a timer, and the board keeps a snapshot and a short ring. Settled members leave the queue's memory; their result rows stay.
- **A member keeps its place on retry.** `retry` and `reassign` put a live member back in the queue as the same item in one event, and its planner keeps waiting for the one result.
- **Stopping reaches the worker.** Stopping the tree or the swarm, and a planner's own abort, end queued members at once and running ones at the worker's next heartbeat. A stopped swarm refuses new work until `release`.
- **Controls survive a restart.** Holds, pauses, waiting steer notes and receipts are in the SQLite file. A note stays there until the worker's heartbeat acknowledges that the member has it. A worker whose members take no input after they start, such as `--code-worker`, says so when it leases, and the hub answers `steer_unsupported`.
- **Bearers cross only encrypted hops.** The hub accepts TLS, or a loopback peer that forwarded nothing. Behind a proxy, set the server's public origin to its `https://` URL and have the proxy send `X-Forwarded-Proto`. A caller with no known bearer is refused before its body is read.
- **`/runs/claim-next` is not a swarm route.** A run-poll client has no fence to settle a member with, so the hub hands its members only to `/swarm/v1/lease`.

## Existing mutation routes without central RBAC

This is the input list for the batch 3 RBAC work. The routes below can change run, approval or steer state today without a uniform `authorizeOmegaOperation` check. Existing bearer admission, route-local filters, channel signatures, or the named-approver 403 are not a substitute for the central resource-scoped decision.

### Studio protocol routes

Run creation, continuation and control:

- `POST /studio/v1/runs`
- `POST /studio/v1/runs/stream`
- `POST /studio/v1/threads/{threadId}/runs`
- `POST /studio/v1/threads/{threadId}/runs/stream`
- `POST /studio/v1/runs/batch`
- `DELETE /studio/v1/runs/{runId}`
- `POST /studio/v1/runs/cancel`
- `POST /studio/v1/runs/{runId}/cancel`
- `POST /studio/v1/runs/{runId}/continue`
- `POST /studio/v1/runs/{runId}/resume`
- `POST /studio/v1/runs/{runId}/pause`
- `POST /studio/v1/runs/{runId}/rerun`
- `POST /studio/v1/runs/{runId}/steer`
- `POST /studio/v1/deployment/stop`
- `POST /studio/v1/deployment/resume`
- `POST /studio/v1/runs/{runId}/society/members/{taskId}/control`
- `POST /studio/v1/runs/{runId}/society/control`

Approval and interrupt decisions:

- `POST /studio/v1/interrupts/{interruptId}/resolve`
- `POST /studio/v1/interrupts/resolve`
- `POST /studio/v1/approvals/{interruptId}/decide`
- `POST /studio/v1/script-approvals`
- `POST /studio/v1/script-approvals/{approvalId}/wait`
- `POST /studio/v1/script-approvals/{approvalId}/decide`
- `POST /studio/v1/script-approvals/{approvalId}/withdraw`

`studioMount` is the catch-all serve mount for these paths, so the inventory includes the mount boundary as well as the Studio route declarations. `GET` list, stream and read routes are not mutation routes, but their resource scopes must still be applied when a mutation route derives ownership from a read.

### Other serve surfaces that mutate the same state

- **LangGraph mount:** run starts and continuations through `POST /threads/{thread_id}/runs`, `/threads/{thread_id}/runs/stream`, `/threads/{thread_id}/runs/wait`, `/runs`, `/runs/stream`, `/runs/wait`, `/runs/batch`; bulk and member cancellation through `POST /runs/cancel` and `POST /threads/{thread_id}/runs/{run_id}/cancel`; command/input responses through `POST /threads/{thread_id}/commands`; and native state writes through `POST /threads/{thread_id}/state`. These translate into the Studio run create, resume, cancel and state routes.
- **A2A mount:** `POST /a2a` and `POST /a2a/{entry}` JSON-RPC `SendMessage`, `SendStreamingMessage`, `message/send`, `message/stream`, `CancelTask` and `tasks/cancel`, plus their `/v1` REST aliases. Sending to a waiting task can resume it; cancel operations cancel the underlying Studio run. Card, task read and subscription operations are reads/streams, not mutations, but the same resource scope must carry through them.
- **MCP mount:** `POST /mcp` and `POST /mcp/{entry}` `tools/call` starts a run and can resolve or continue an approval-backed run. The mount's `resolveInterrupt`, `resume` and cancellation calls therefore belong to the same RBAC inventory even though the public path is `/mcp`.
- **Channel mounts:** `POST /channels/slack/{entryId}` and `/interactions`; `POST /channels/teams/{entryId}`; `POST /channels/telegram/{entryId}`; `POST /channels/gmail/{entryId}`; and `POST /channels/whatsapp/{entryId}`. These start runs, continue runs and/or decide approvals. The WhatsApp verification `GET` is not a mutation. Provider signatures and configured approver lists remain useful admission checks but do not replace resource-scoped RBAC.

### Hosted EE surfaces kept out of OSS

These are not OSS `/swarm/v1` routes and must not be silently treated as equivalent aliases, but the RBAC review must cover them in their hosted implementation:

- `/os/processes/{id}/{pause|resume|stop|kill|retry}` and `/os/agents/{id}/{pause|resume|stop|kill|retry}`;
- `/os/agents/{id}/deploy` and `/os/agents/{id}/runs`;
- `/workspace/workforce/agents/{id}/control`;
- `/workspace/conversations/{id}/{pause|resume|fork}`;
- `POST /workspace/approvals/{approvalId}`;
- `/os/sandboxes/{id}/{hibernate|resume|destroy}` and the browser input/tab controls under `/os/browser/sessions/{id}`.

The batch 3 ticket should either enforce `authorizeOmegaOperation` on these hosted equivalents and all of the OSS routes above, or document a deliberate equal-privilege exception. Securing only `/swarm/v1` is not sufficient.

## Batch 2 scope lock

The queue, retry/plan, hub, executor, worker, board stream, control, mailbox, pool and proof work must consume this split. The OSS hub is the only batch 2 control plane; the existing Studio routes are compatibility surfaces to secure in batch 3; and `/os`/`/workspace` are EE adapters, not alternate implementations.
