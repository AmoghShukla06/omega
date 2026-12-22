# LangGraph-wire mount (S1, S7)

`omega serve` answers the LangGraph Platform paths an unmodified LangGraph client
uses (`langgraph_sdk.get_client(url=..., api_key=...)`, `@langchain/langgraph-sdk`,
RemoteGraph, agent-chat-ui's `useStream`). The mount translates requests and answers
over the existing Studio routes. It adds no run semantics, no storage, and no auth
resource or action.

## Routes (exact allowlist, `translate.ts` `LANGGRAPH_ROUTES`)

| LangGraph | Studio operation |
| --- | --- |
| `GET /ok`, `GET /info` | none: public probes answered by the mount (see Probes) |
| `POST /runs/cancel` | `cancelRuns` (see Bulk cancel) |
| `POST /assistants/search` | `listEntries`, plus `listPresets` per entry, each authorized. Under a LangGraph owner filter no entry matches (an entry's metadata is fixed and empty), so only presets are listed, each under the caller's scope |
| `POST /assistants/count` | the same reads as search, counted (`graph_id`, `name`, `metadata`; no page) |
| `GET /assistants/{id}/graph?xray` | `getEntryGraph` of the assistant's entry, as `{nodes, edges}` (node `type` is `runnable`, Studio's kind is in `metadata`; `xray` is `true`, `false` or a depth). For a Python LangGraph entry an expanded subgraph is drawn as langgraph-api draws it: its inner nodes (`sub:inner`) only, with no `sub` container and no child `__start__`/`__end__`, the container's edges meeting the inner first and last node, and `conditional` sent only on a conditional edge; a subgraph the depth leaves collapsed stays one node. An Omega workflow's graph keeps its own nodes and sends `conditional` on every edge |
| `GET /assistants/{id}/schemas` | `getEntrySchemas` of the entry, as `{graph_id, input_schema, output_schema, state_schema, config_schema, context_schema}` (`null` where Studio declares none; `config_schema` and `context_schema` are declared only by a LangGraph bridge entry) |
| `GET /assistants/{id}/subgraphs[/{namespace}]?recurse` | `getEntrySubgraphs` of the entry (every level, read once), as `{namespace: {input_schema, output_schema, state_schema, config_schema, context_schema}}`. Namespaces join with `\|` (`parent\|child`). Without `namespace` the answer is the direct subgraphs, or every level with `recurse=true`; with `namespace` it is exactly that subgraph (a nested one needs `recurse=true`), and `{}` when it names nothing, as LangGraph's. A Python LangGraph entry answers the schemas its description carried for each compiled subgraph (`null` for one it did not); an Omega workflow's nested graphs answer their derived `state_schema` and `null` for the rest; an entry with no subgraph answers `{}`. `recurse` is `true`/`True`/`false`/`False`; any other value or query key is 422. A caller who may not read the entry gets the 404 the graph route gives |
| `POST /assistants/{id}/versions` | `getPreset`: one assistant per preset version, newest first (`metadata`, `limit`, `offset`); an implicit assistant has one |
| `POST /assistants/{id}/latest` `{version}` | `activatePresetVersion`; an implicit assistant is 422 |
| `POST /assistants` | `createPreset` on the entry `graph_id` names; `assistant_id` is the preset's `id`, and `if_exists` (`raise` or `do_nothing`) is Studio's `ifExists` beside it |
| `PATCH /assistants/{id}` | `updatePreset`: the given `config.configurable` and `context` replace those of the active version, and the given `metadata` merges into its metadata, shallow, inside the store's write (two updates at once both land); keys the server owns (`studio…`, `omega:…`) are left as stored; the rest is carried over, and a version is written only when something changed |
| `DELETE /assistants/{id}` | `deletePreset` (204); an implicit assistant is 409 |
| `GET /assistants/{id}` | `getEntry`, else `getPreset` (the implicit assistant, `assistant_id == graph_id`). The front admits it if either is allowed; the mount authorizes each read it makes and hides a refusal as 404. Under a LangGraph owner filter the entry read is that 404 and a preset is read under the caller's scope. |
| `POST /threads` | `createThread` |
| `POST /threads/search` | `listThreads` |
| `POST /threads/count` | `countThreads` (answers the bare integer) |
| `POST /threads/prune` | `pruneThreads` (`delete` strategy only) |
| `GET` / `PATCH` / `DELETE /threads/{id}` | `getThread` / `updateThread` / `deleteThread`; `PATCH` merges the given `metadata` into the thread's, shallow, a `null` kept as `null`, as LangGraph does; Studio's own `PATCH` replaces unless it sends `merge: true` |
| `GET /threads/{id}/state` | `getThreadState` |
| `POST /threads/{id}/state` (`update_state`) | `updateThreadState` |
| `GET /threads/{id}/state/{checkpoint_id}`, `POST /threads/{id}/state/checkpoint` | `getThreadState` (with `checkpointId`) |
| `POST /threads/{id}/copy` | `copyThread` |
| `POST /threads/{id}/history` | `queryThreadHistory` |
| `POST /threads/{id}/runs` (background), `POST /threads/{id}/runs/wait` | `createThreadRun` (both answer `Content-Location: /threads/{id}/runs/{run}`) |
| `POST /threads/{id}/runs/stream` | `createThreadRunStream` |
| `GET /threads/{id}/runs` | `listThreadRuns` |
| `POST /runs` (background), `/runs/wait` | `createRun` (both answer `Content-Location: /runs/{run}`) |
| `POST /runs/stream` | `createRunStream` |
| `POST /runs/batch` (a JSON array of 1 to 100 run bodies) | `createRunBatch` |
| `GET /threads/{id}/runs/{run}` | `getRun` |
| `POST .../cancel`, `GET .../join`, `GET .../stream` | `cancelRun`, `joinRun`, `streamRun` |
| `GET /threads/{id}/stream` (`threads.join_stream`) | `streamThread` |

Crons and the store. The front serves these itself, not Studio, so the mount hands
the translated request (Studio method, path, query and body) to the front mount that serves it
(`crons`, `memory-store`). That mount authorizes and answers it as it would the Studio route, and
this mount shapes the answer. A cron route gets the front's own decision exactly where its Studio
route does: create (`POST /runs/crons`, `POST /threads/{id}/runs/crons`) and delete skip it and
are decided in the cron mount, while search, count, update and every store route keep it (and
are then decided by the mount as well). Nothing is skipped because a request arrived on the
LangGraph mount. A cron the caller does not own answers the route's 404, the same as a missing
cron. A dispatch credential is refused on every one of these routes. Project `wrapBuiltin`
middleware wraps cron and store operations that arrive here, not on their direct `/studio/v1`
routes.

| LangGraph | Studio route | Operation (asked by) |
| --- | --- | --- |
| `POST /runs/crons` | `POST /studio/v1/crons` | `createCron` (action table) |
| `POST /threads/{id}/runs/crons` | `POST /studio/v1/threads/{id}/crons` | `createThreadCron` (action table) |
| `POST /runs/crons/search`, `/runs/crons/count` | `POST /studio/v1/crons/search`, `/count` | `listCrons` (cron mount: `runs:search`) |
| `PATCH /runs/crons/{id}` | `PATCH /studio/v1/crons/{id}` | `updateCron` (cron mount: `runs:update`) |
| `DELETE /runs/crons/{id}` | `DELETE /studio/v1/crons/{id}` | `deleteCron` (action table) |
| `PUT /store/items` | `PUT /studio/v1/store/items` | `putStoreItem` (store mount: `store:update`) |
| `GET /store/items?namespace=a.b&key=k` | `GET /studio/v1/store/items` | `getStoreItem` (`store:read`) |
| `DELETE /store/items` (body) | `DELETE /studio/v1/store/items` | `deleteStoreItem` (`store:delete`) |
| `POST /store/items/search` | `POST /studio/v1/store/items/search` | `searchStoreItems` (`store:search`) |
| `POST /store/namespaces` | `POST /studio/v1/store/namespaces` | `listStoreNamespaces` (`store:search`) |

| `POST /threads/{id}/commands` (v3 thread stream) | `POST /studio/v1/threads/{id}/runs`, or the waiting run's `POST /studio/v1/runs/{id}/resume` | `createThreadRun`, plus `resumeRun` (and `updateThreadState` for an `update` or `goto`) on the run it resumes |
| `POST /threads/{id}/stream/events` (v3 thread stream) | `GET /studio/v1/threads/{id}/stream` | `streamThread` |
| `GET /threads/{id}/stream/events` with `Upgrade: websocket` (v3 thread stream over WebSocket) | each operation on the socket as its route above, plus `GET /threads/{id}` for the handshake | `getThread` for the handshake; `streamThread` per subscription; the commands route's operations per command |

The v3 thread-stream protocol over SSE (`threads.stream` in `@langchain/langgraph-sdk` 1.17.0 and `langgraph_sdk` 0.4.14) is
served by `thread-stream.ts` on the existing run engine, with no run state of its own:

- **Commands.** `run.start` is a thread run start (translated as `POST /threads/{id}/runs` is, with `if_not_exists: "create"`).
  On a thread whose run waits, its input resumes that run. `input.respond` resumes the waiting run as a LangGraph command
  does, and waits up to 10 s for a run that is still running to be recorded as waiting (backing off from 100 ms to 1 s, and
  stopping when the client leaves). An answer naming a LangGraph interrupt id (32 hex) resumes by that id
  (`Command(resume={id: answer})`), so a stale or repeated answer is refused instead of answering the next interrupt.
  Answers use the protocol envelope `{type: "success" | "error", id, ...}`.
- **Event stream.** It reads Studio's thread stream with one fixed set of modes, and each frame goes through the v1/v2 frame
  translator before it is re-framed as protocol events. Each event gets a thread-wide `seq` built from the run's order and the
  Studio event seq, and an `event_id` built from the Studio id, so both are the same on every connection.
- **Replay.** `since` (or `Last-Event-ID` holding a `seq`) replays the events after it. Without a cursor, only the thread's
  current run is sent: a run still running or waiting, or the run a command started and whose end has not reached a stream
  more than 10 s ago. After that come live events. The stream stays open across runs and closes when the client leaves. A client that
  stops reading pauses Studio's stream (backpressure), so Studio's per-reader cap applies.
- **Limit.** The run part of `seq` is the run's order among the thread's runs, so deleting or rolling back a run renumbers
  the runs after it, and a cursor taken before that is stale.
- **WebSocket (`thread-stream-ws.ts`).** A `GET` upgrade on `/threads/{id}/stream/events` (`Upgrade: websocket`)
  is taken by the front server's `shouldUpgradeCallback` (Node.js 22.21 or later; on an older Node.js, and for any GET that is
  not that upgrade, the mount answers a fixed 405 before any credential check). Nothing on the socket is decided by the socket:
  each operation is re-issued, with the handshake's headers (less hop-by-hop, WebSocket, `Idempotency-Key` and
  `Last-Event-ID`), as its HTTP request to this server on loopback, so the front server admits it as that route and this mount
  answers it. The handshake is admitted as `GET /threads/{id}`: a refusal other than 404 opens the socket and closes it with
  4000 + the status after the client's first frame (or 2 s); a 404 opens it, since `run.start` on the socket creates the thread.
  `subscription.subscribe` is `POST /threads/{id}/stream/events` with the filter (`since` included) and sends that stream's
  events verbatim (same `seq`, `event_id`); its refusal answers the error envelope (404 `no_such_run`, 401/403
  `permission_denied`, 400/409/413/422 `invalid_argument`, else `unknown_error`) and closes the socket with 4000 + the status.
  `subscription.unsubscribe` stops one; `subscription.reconnect` is `not_supported`. Every other command is
  `POST /threads/{id}/commands` with the frame as body, and its answer goes back on the socket (a refusal as the error
  envelope; a 401 also closes 4401). Limits per socket: a 1 MiB message of at most 1024 fragments (1009 past it), 16
  subscriptions, 16 commands in flight, binary frames close 1003, a ping every 30 s (a silent client is dropped), and an
  outbound high-water mark of 1 MiB past which every subscription's stream and the client's own frames pause, and resume once
  the socket drains (a client still behind after 60 s is dropped). A handshake from a cross origin that the CORS settings do
  not allow credentials does not forward its `Cookie` or `Authorization`. Subscriptions are separate streams, so events of
  two subscriptions can interleave out of `seq` order. The server's close ends every socket with
  1001; a subscription whose stream ends under it sends an `id: null` error and closes 1011.
Any other path under `/threads`, `/runs`, `/assistants` or `/store` gets LangGraph's 404
`{"detail": "Not Found"}`. Every other root path (`/health`, `/metrics`, `/mcp`,
`/a2a`, channels, custom routes, `/studio/v1/...`) is matched
earlier or falls through unchanged. Custom routes cannot claim `threads`, `runs`, `crons`, `store` or
`assistants` (mounts/custom.ts `RESERVED`). `/ok` and `/info` are not reserved, so a
project's own custom route at one of those paths takes precedence.

## Bulk cancel (`POST /runs/cancel`, langgraph_sdk `runs.cancel_many`)

Body `{thread_id?, run_ids?, status?}` and query `?action=interrupt|rollback` (default interrupt; a `wait` query is accepted and not
carried); success is 204 with no body.
Body shape checked against `@langchain/langgraph-sdk` 1.17.0 (`client/runs`).

- `run_ids` (1 to 100 distinct) becomes Studio's `{runIds, action}`. With a `thread_id`, every id must belong to that
  thread and be readable by the caller; otherwise the whole request is 404 and nothing is cancelled.
- `thread_id` + `status` (`pending` | `running` | `all`) becomes `{threadId, status, action}`.
- 422 (fidelity limits): `status` without `thread_id` (Studio has no cross-thread selector; none is invented), a bare
  `thread_id` (what it selects was not verified against a pinned langgraph-api release, so it is refused rather than
  guessed), `run_ids` together with `status`, any other key or query parameter, more than 100 ids.
- Authorization is the existing `cancelRuns` admission: each run id is authorized as a single cancel, a thread selector as
  a read of the thread's runs, and any refusal is a 404 for the whole request. Runs that already ended are skipped silently.

## Probes

`GET /ok` and `GET /info` (exact paths, GET only) need no bearer, no `x-api-key`, no `authenticate` identity and no
auth-table yes, like `/health`. They are `open` mounts: the origin check and CORS headers still apply, so a browser UI
can call `/info` cross-origin and a disallowed Origin gets 403. A credential sent with them is ignored, never rejected.
Every other method and path on the mount (`POST /ok`, `/ok/`, `/info/`, every other route) keeps the token path.

- `GET /ok` is liveness: 200 `{"ok": true}` whenever the process serves, **while draining included** (a liveness
  probe that failed during a drain would have the orchestrator kill the pod and lose in-flight runs). This matches LangGraph.
- `GET /ok?check_db=<n>` with a non-zero integer is readiness: 200 `{"ok": true}` only when the server's health is
  `ok` (worker ready, not draining); otherwise 503 `{"ok": false}`. The 503 body names no state, host, DSN or error text
  (an Omega choice; LangGraph's own failure is an unhandled 500). `check_db=0`, an empty, absent or non-integer value
  all mean liveness. A drain that has started is never ready: `?check_db=1` answers 503 at once, bypassing the cache. Repeated `check_db` parameters use the first value. Otherwise the readiness answer is cached for 5 seconds, so a probe storm costs one health read. `check_db=1`
  reports worker and drain readiness; it does not read the store (no store probe was added).
- `GET /info` answers `{version, flags}` only: the compatible API version and boolean feature flags.
- Responses carry `cache-control: no-store`.

```yaml
livenessProbe:  { httpGet: { path: /ok, port: 8080 } }
readinessProbe: { httpGet: { path: "/ok?check_db=1", port: 8080 } }
```

## Admission

- The front server admits each allowlisted request as its Studio operation, with the
  same origin policy, CORS, authentication, auth action table decision, thread stamp,
  thread scope, caller-id create lock and per-user Idempotency-Key scoping as the
  Studio route.
- `x-api-key` is accepted only as the serve bearer. Alone, it is checked as
  `Bearer <key>`. Beside `Authorization`, the two must carry the same token (compared
  as SHA-256 digests in constant time), or the request is refused with 401. With custom
  authentication, the hook receives the headers unchanged.
- `x-api-key` is never forwarded upstream (proxy.ts). It is allowed in CORS request
  headers but never exposed. Core's `SENSITIVE_FIELD_NAMES` redacts it.
- Dispatch credentials (`omega-dispatch.*`, in either header) are refused with 401.
- Every refusal is `{"detail": "<text>"}`, and every text is authored by the mount from a fixed table
  (`translate.ts` `LANGGRAPH_ERROR_DETAILS`, `langgraphErrorDetail`). It never echoes a header, a body field
  value or Studio's error message. The only variable part is an id taken from the request **path** (at most 256
  characters, no control characters; otherwise it is left out). The texts:

  | Status | When | `detail` |
  | --- | --- | --- |
  | 404 | a thread, run or assistant path id is not found (or not visible to the caller: a hidden resource reads exactly like a missing one) | `Thread <id> not found`, `Run <id> not found`, `Assistant <id> not found` |
  | 422 | a run start names an assistant that is not UUID-shaped and is unknown or hidden | `Invalid assistant: must be a valid assistant UUID or a registered graph` |
  | 409 | `thread_busy` (multitask reject) | `Thread is busy with a run. Wait for it to finish or choose a different multitask strategy.` |
  | 409 | `thread_exists` | `Thread already exists.` |
  | 409 | `run_not_cancellable` / idempotency codes | fixed texts in the table |
  | 400, 422 | a request this mount refuses | a validation reason (for example `Request body is not valid JSON`); thread joins quote the selected modes when the parameters disagree, or up to five unsupported modes and their parameter names |
  | other | 401, 403, 413, 500, 502, and any code not in the table | the HTTP status text |

## Ids in bodies and queries (fi-security condition 3)

| Op | Id | How it is authorized |
| --- | --- | --- |
| `POST /threads` | `thread_id` | Becomes Studio `threadId` in the create body. It goes through the front's caller-id read check and create lock, exactly as on `createThread`. |
| `POST /threads` | `graph_id` | Becomes Studio `entryId` with no per-id check, as on Studio's own `createThread`. |
| `POST /threads` | `supersteps`, `metadata.graph_id` | With `supersteps`, the thread is created as any create (same decision, stamp and admission), then seeded through Studio `seedThread`, decided as its own operation (`threads:create`, then `runs:create`) on the new thread; `metadata.graph_id` (how the SDK sends `graph_id=`) names the thread's entry when the caller may read it. The answer is 200 with the thread, its `values` and its `interrupts` (from one state read) when the seed applied, 201 `{detail}` when it did not (no graph, an entry that cannot seed, a refused write), 400 for a superstep with no updates; a bad shape is 422 and a seed over Studio's request body limit is 413, and neither creates a thread. While the server drains, a create with `supersteps` is refused with 503 before the thread is made; while a revision switch holds its barrier it waits for an admission ticket first (503 `revision_switching` after 30 s, or 503 if the revision loses admission), as the seed route does. A create without them is not affected. |
| `POST /threads/search` | `ids` | Becomes Studio's `ids` filter, applied inside `listThreads`' authorized scope. |
| `POST /threads/search` | `metadata` | Becomes Studio's `metadata` filter, applied inside the same scope. |
| `POST /assistants` | `graph_id` | Becomes the entry of Studio's `createPreset`. The front authorizes that operation for that entry before the body is forwarded, as for a Studio create. |
| `GET /assistants/{id}/graph`, `/schemas` | `assistant_id` (path) | Resolved as `getPreset`, else `getEntry`, each authorized; the entry it names is then read as its own `getEntryGraph` or `getEntrySchemas`. The front admits a preset id on its `getPreset` decision when `getEntryGraph`/`getEntrySchemas` on the id itself is refused; the mount's read of the preset's real entry is still authorized. |
| `POST /assistants` | `assistant_id` | Becomes the preset's `id`; the entry's `createPreset` decision is the only admission. Studio's 409 stands for an entry id, a taken id (`raise`) and a preset of another entry. |
| `PATCH` / `DELETE /assistants/{id}`, `POST .../latest`, `.../versions` | `assistant_id` (path) | Authorized at the front as the preset operation, then as `getPreset` at the mount; a refusal hides as 404. |
| `POST /assistants/search` | `graph_id` | A filter over the authorized entries list. Each entry's presets are authorized as `listPresets`. A LangGraph owner filter leaves the entries out and lists the presets the caller's scope allows (the entry list is read without it, for ids only). |
| run starts | `assistant_id` | Authorized per id at the mount before forwarding (`getEntry`, else `getPreset`). An unauthorized or unknown id answers by its shape only, as LangGraph does: a UUID-shaped id is 404 (`Assistant not found`), any other id is 422 `Invalid assistant: must be a valid assistant UUID or a registered graph` (fixed: the body id is not echoed and no graph is listed; a hidden entry or preset answers exactly as a missing one). An entry that only a LangGraph filter hides (its metadata is fixed and empty) is read for the run only when the caller's own stamp (its thread create decision's metadata) satisfies that filter, as an owner filter's stamp does; any other filter answers as an unknown assistant (by id shape, as above), and an explicit refusal still hides it. The run is then the path thread's `createThreadRun` with `entry` and `preset` set. |
| `POST /threads/prune` | `thread_ids` | Each id is authorized as its own `deleteThread` at the mount, then pruned alone with this request's thread scope. A refused, missing or busy id is skipped and never named; `pruned_count` counts the deleted. |
| `POST /threads/count` | `metadata`, `status` | Studio count filters inside the caller's `countThreads` scope. |
| `DELETE /threads/{id}/runs/{run}` | `run_id` (path) | `getRun` is authorized and fetched first, and the path's thread must own the run (else 404), then `deleteRun`. |
| cron create | `assistant_id` | Authorized per id like a run start, then sent as the cron's `entry` and `preset`. |
| cron search and count | `assistant_id` | Authorized per id, then used as the `entry` filter. A preset id is refused with 422, because the cron view cannot tell presets of one entry apart. |
| cron update and delete | `cron_id` (path) | Becomes the Studio path id; the cron mount's decision (including its resource-hiding 404) applies. |
| `POST /threads/{id}/runs/crons` | `thread_id` (path) | Becomes the Studio path id; the cron mount authorizes it as `createThreadCron` with the thread's stored owner data. |
| store ops | `namespace` (query or body) | Carried as the namespace array; the store mount applies the caller's `storePolicy` scope to every op. |
| `POST /threads/{id}/history` | `before` | Becomes Studio's `before` query, scoped to the path's thread by Studio. A checkpoint id, a config (`{configurable: {checkpoint_id}}`) or the flat checkpoint object langgraph_sdk sends (`{thread_id, checkpoint_ns, checkpoint_id}`: same thread, root namespace) all name the checkpoint. |
| `POST /threads/{id}/history` | `metadata` | Becomes Studio's per-key `metadata` filter, scoped to the path's thread by Studio. `{}` and null are no filter. |
| `POST /threads/{id}/history` | `checkpoint` | `checkpoint_id` becomes Studio's `checkpoint` (with `limit` 1), scoped to the path's thread by Studio; the answer is that checkpoint or `[]`, including for an id the thread does not hold. `checkpoint_ns` must be empty, `checkpoint_map` empty and `thread_id` the path's. |
| run starts with `command` | the waiting run | Not a body id: the newest `waiting` run of the path's thread (`listThreadRuns`, authorized). Its resume is decided as `resumeRun` on that run (a refusal is 404), and a `command.update` or `command.goto` also as `updateThreadState` on the path's thread (a refusal is 403). The answer's join or stream is decided as `joinRun` or `streamRun`. |
| `POST /threads/{id}/state` | `checkpoint_id`, `checkpoint.checkpoint_id` | Becomes Studio's `checkpointId` in the update body. Studio looks it up among the path thread's own runs only (`checkpoint_not_found`, 422, otherwise), so a checkpoint of another thread is never read. `checkpoint.thread_id` must be the path's thread. |
| `GET /threads/{id}/state/{checkpoint_id}`, `POST /threads/{id}/state/checkpoint` | checkpoint id | Becomes Studio's `checkpointId` query on the path thread's `getThreadState`; Studio finds it among that thread's runs only (404 otherwise). |
| run-id ops | `run_id` (path) | The path's thread must own the run. `getRun` is authorized and fetched first, and a run of another thread is a 404. |

## Fidelity limits

- Assistant writes: `if_exists: "do_nothing"` on a taken `assistant_id` is 409 under `omega serve` with authorization functions (LangGraph returns the existing assistant; a preset carries no owner stamp to prove the caller made it). Without authorization functions it answers the existing assistant unchanged. A new version cannot rename: a `name`, `description` or `graph_id` in `PATCH` is 422, and `DELETE`'s `delete_threads` is not carried. `config` keys other than `configurable` (`tags`, `recursion_limit`) are 422 when non-empty. A configuration Studio refuses (422 with its path) is 422 here.

- A background create answers the run `pending` while Studio has it queued or already running, as LangGraph Platform does. A GET of the same run can read `running` right after, and a `status=pending` run list may not include it. Only the create answer is changed; GET run and the run list report Studio's own status. A run id in `Content-Location` is the id of the Studio answer.
- A wait answers `Content-Location` too, but Studio answers a wait only after the run has stopped, so a client's `on_run_created` (`onRunCreated`) fires when the run ends, not when it is created. The header is set also when the wait answers `__error__`. A refused request answers no `Content-Location`.
- Thread-search `select` of `interrupts` or `config` on a thread that has never run: langgraph-api 0.18.4 answers `{}` for `interrupts` on a fresh thread as the whole item (the key is absent) and `config` as `{}`; here every thread answers `interrupts` `{}` and `config` `{"configurable": {}}`. After a run (with or without `configurable` settings) the reference answers `{"configurable": {}}` as here.
- `values` (state, history, the `values` stream, `/threads/{id}/runs/wait`, join) is Omega's
  checkpoint state (node outputs and the state root), not LangGraph channel values, except that `/threads/{id}/runs/wait`
  and a join of a Python LangGraph bridge thread's newest run answer the graph's own channel values (see below).
- A Python LangGraph bridge thread's `GET /threads/{id}/state` and history rows answer from the bridge's native
  ThreadState: `values`, `next`, `tasks` and `interrupts` are native's, and `metadata` is native's `source`, `step`
  and `parents` plus `run_id`. `checkpoint.checkpoint_id` stays Omega's id, so it is accepted back as `before`
  (a string or `{configurable:{checkpoint_id}}`); a native checkpoint id is never sent (a subgraph task's `checkpoint` is always null) and answers
  `checkpoint_not_found` if sent back. In history, `parent_checkpoint` is the previous row's Omega id when it is on the same page,
  else null; on `GET /threads/{id}/state` (the head) it is null. An addressed state read (`GET /threads/{id}/state/{checkpoint_id}`,
  `POST /threads/{id}/state/checkpoint`) names the row history lists after it: the next distinct native checkpoint's Omega id, the
  addressed checkpoint's twins and Omega's `waiting`/`finished` markers skipped. That lookup is its own thread-history read (authorized as such, at most
  9 Studio pages of 8 rows); it is null when that read is refused, at the first checkpoint, or past that bound. Several Omega checkpoints can map to one native row (an `update_state` records two,
  a resume records a paused step again, and a run adds its own `waiting` and `finished` markers): history lists each native checkpoint
  once, by its newest Omega id, and drops the markers, so the list holds the checkpoints LangGraph lists. A `limit` counts those
  checkpoints (the mount reads further Studio pages to fill it), and a page after `before` does not list the twins of that row: the mount finds that row by its Omega id in the
  thread's history (the same POST history read and decision, without the request's `metadata` filter) among the newest 1800 Studio
  rows and skips its native checkpoint. Past that bound, or when the bridge cannot answer that row's native state, the row's
  twins can still be listed. That lookup is made only when the page lists a native checkpoint, and it ends early, with the same page,
  when the row cannot be a twin of a listed one: when its first 200 rows miss the row and the page lists one native checkpoint, one
  `checkpoint` read of that native (as Studio answers it on threads of at most 2000 native checkpoints) can show that the row is not
  that native's. When that read cannot, the lookup costs one Studio call more than without it.
  Subgraph namespaces are not carried (`checkpoint_ns` is `""`).
- A `wait` or `join` of a Python LangGraph bridge run that paused at `interrupt()` answers its channel values and `__interrupt__`, the
  pending interrupts' `id` and `value`. (LangGraph's wait adds `response_schema: null` to each, and its join of a paused run answers
  `__interrupt__` alone.)
- A run object carries `metadata` and `kwargs` from what Studio keeps of the run's request (`request` on Studio's run view): `metadata`
  is `graph_id`, `assistant_id` and the caller's own keys (no `created_by`, no key the server owns, none of Omega's record metadata;
  a caller's own `graph_id`, `assistant_id` or `created_by` key is dropped, so the generated ids answer; a run Studio keeps no
  request for answers its record metadata instead);
  `kwargs` is `input`, `config.recursion_limit` (when set) and `durability`. `config.configurable` and `context` are kept by Studio and
  never sent back, because they may hold credentials. Studio does not keep a run's `command`, `stream_mode`, `interrupt_before`,
  `interrupt_after`, `webhook`, `feedback_keys`, `cancel_reason` or `priority`, so a run object has none of them. A run list reads each
  run as its own run (authorized as `getRun`); a run the caller may not read as its own keeps only the list item's fields.
- Studio has no `timeout` run status, so the mount never reports one. A user or
  multitask cancel is `interrupted`. A cancel caused by a server restart is `error`.
- `POST /threads/{id}/runs/{run}/cancel` takes `wait` as `1`/`0` (what langgraph_sdk sends) or `true`/`false`, at most once (any
  other value is 422), and passes it to Studio: `wait=0` answers 204 once the executing run is signalled, without waiting for its
  step to return or the cancel to settle (an `interrupt` run then reads `interrupted` once it stops; a `rollback` run is deleted);
  `wait=1`, or no `wait`, answers 204 after the cancel settles.
- `GET /threads/{id}/runs` clamps `limit` and `offset` instead of answering 422, as native LangGraph may for an
  out-of-range value: `limit` above 200 is truncated to 200 with no signal (200 is Studio's scan ceiling, not
  LangGraph's), a negative one is 0 (an empty page), and a missing, empty or non-numeric value (`abc`, `NaN`,
  `Infinity`) is the default (10 and 0). For `status=error` or `status=interrupted` only the first 200 runs of the
  thread are scanned, so `offset` is capped at 200 and an `offset` of 200 or more answers `[]`.
- `thread.values` is omitted. Read it from `GET /threads/{id}/state`.
- Run `checkpoint_during`, `feedback_keys` and `kwargs` are accepted only when
  empty. `command` is carried (see "Commands" below). Thread-search `values` is also accepted only when empty. Thread-search `select` projects each thread onto the listed fields (`thread_id`, `created_at`, `updated_at`, `metadata`, `status`, `values`, plus `extracted` with `extract`), after the mount's status filter; `values` is each thread's state values read as `GET /threads/{id}/state` reads them (`null` for a thread with no state or a state the caller may not read, as langgraph-api answers); `interrupts` is `{task id: [{value, id}]}` for each task of the thread's native (Python LangGraph) state that waits, read with `values` in the same one state read per thread (at most 8 in flight, a read that fails or that the caller may not make answers `{}`, as a thread with no state does; an Omega-graph thread, the paused one included, answers `{}`); `config` is always `{"configurable": {}}` and reads no state (nothing from run settings is echoed); `context` is 422 `select has an unsupported value`, as langgraph-api answers. `sort_by: "thread_id"` sorts by id, descending when `sort_order` is absent, as LangGraph does. `sort_by: "status"` sorts by the LangGraph status word, descending when `sort_order` is absent, equal statuses in creation order; the mount scans the first 200 threads Studio lists, sorts them, then applies the `status` filter, `offset`, `limit` and `select`, so a thread past the 200th is not seen. Thread ids that are not UUIDs (Omega's own are `thread_<uuid>`) are accepted: a documented fidelity limit.
- Thread-search `extract` is supported for `values.` paths: dot keys and non-negative `[n]`
  indexes (`values.messages[0].content`), up to 10 aliases of 1 to 64 letters, digits,
  `_` or `-`. Each thread answers `extracted` (`null` where a path is absent). Another root
  (`metadata.x`, `thread_id`), bare `values`, a negative or non-integer index, an index with
  a leading zero (other than `[0]`) or over 15 digits, a stray `]` in a key, an empty
  segment, and a path over Studio's limits (256 characters, 32 parts) are refused with 422.
  An alias named `__proto__` is kept as an ordinary key. The values are Omega checkpoint state (the same note as
  `values` above), and LangGraph's negative indexes (`[-1]`) are not supported. Search
  scope, paging and the status filters are unchanged: it is one list read. Each listed
  thread's `extracted` then passes the same state read as `select` `values` (one read per
  thread, at most 8 in flight, shared with `values` and `interrupts`): a thread whose state
  the caller may not read, or whose read fails, answers each alias `null`, as a thread with
  no state does.
- History filters:
  - Studio matches each top-level metadata key by canonical JSON equality. Platform matches JSONB containment, so a nested partial object matches there but not here.
  - The filter sees Studio's item metadata (`source`, `step`, `run_id` and the run's start metadata keys), but each returned item's `metadata` carries only `step` and `run_id`.
  - Root namespace only.
  - The route is admitted as `queryThreadHistory`, not `getThreadHistory`: a policy that denies `getThreadHistory` must also deny `queryThreadHistory`.
  - `before` plus `checkpoint` is refused (422).
  - On a bridge thread Studio matches `checkpoint` against the native checkpoint id, which this mount does not expose: an Omega checkpoint id there answers `[]`.
- Run `context`, `config.configurable` and `config.recursion_limit` are carried to Python
  LangGraph bridge entries (see "Run settings" below). `config.tags`, `config.run_name`
  and `config.metadata` are validated and dropped: Studio has no carrier for them, and
  merging `config.metadata` would set Studio's own metadata keys by a second path.
  Every other `config` key (`run_id`, `max_concurrency`, `callbacks`, ...) is 422.
- `POST /assistants/search` `select` projects each assistant onto the listed fields
  (`assistant_id`, `graph_id`, `name`, `description`, `config`, `context`, `metadata`,
  `version`, `created_at`, `updated_at`; empty means all) after sorting and paging; anything
  else is the fixed 4xx. `response_format` is applied by the SDK client-side and is never
  sent, so a `response_format` body key stays refused. While rows remain past the page the
  answer carries `X-Pagination-Next: <next offset>` (a number, never an id), which the SDK
  reads for `response_format="object"`. On this list route an allowed cross-origin page adds
  `x-pagination-next` to `Access-Control-Expose-Headers`, so browser JS clients can read it; no other route exposes it,
  and `x-api-key` is never exposed.
- `x-api-key` is admission material only: it is never forwarded to Studio or to project
  middleware (the serve token is also scrubbed from middleware output).
- `GET /threads/{id}/stream` accepts repeated `stream_mode` and comma-separated `stream_modes` as used by the JavaScript SDK. Both spellings may appear together if they agree. The default is `values` when neither is sent; `run_modes` selects `values` and `messages-tuple`. HTTP 422 `Unsupported stream mode` names the rejected value and its parameter. Replace it with a listed choice or omit both parameters for `values`. If the 422 detail lists different selections for `stream_mode` and `stream_modes`, send one parameter or use the same set in both.
  Stored frames precede `studio.replayed`, which exposes `data.lastEventId`. An empty or history-only join remains open for live work. It closes after its followed live work ends, without a successful `end` frame. A failed run sends `error`.
  Event IDs use `<runId>:<seq>`; `Last-Event-ID` resumes inside that run (`-1` is no header). `cancel_on_disconnect=true` requests cancellation of runs still executing when the client leaves. The default lets them run. `streamThread` admission hides a thread outside the caller's scope as 404.
  See [the LangGraph SDK chat guide](../../../../../../docs/public-docs/deploy/frameworks/langgraph.md#stream-an-omega-agent-with-the-langgraph-sdk) for setup, recovery and the message edit contract.
- A join stream's `Last-Event-ID: -1` (the SDK default) means replay from the start and
  is sent to Studio as no header.
- Status filters follow the status the objects report. `interrupted` and `error` on a run
  list or thread search span several Studio statuses (and, for runs, the cancellation
  reason), so the mount reads one Studio page of at most 200 and filters and pages that
  page itself; results beyond the first 200 candidates are not reached.
- Run list items carry no preset, so they show `assistant_id` as the entry id. A cancelled
  list item is read as its own run (one authorized read each) to learn whether a restart
  cancelled it, so a list and `GET` of the run agree on `error` and `interrupted`; if that
  read fails the item shows `interrupted`. A run list the mount filters (`status=error`,
  `status=interrupted`, `limit=0`) reads its candidates in list order, in at most 2 rounds
  (`offset + limit` and at least 25, or all of them when there are no more than twice that,
  then the rest), only until `offset + limit` of them match; `limit=0` reads none. Candidates
  after that are never read, so an auth hook sees no `getRun` decision for them.
- An id that is both an entry id and a preset id is the entry's implicit assistant: the mount
  reads the entry first, then the preset, as Studio's resolver does.
- `/threads/{id}/runs/wait` and join answer `{}` when the run's state cannot be read (a policy refusal
  or an unavailable state hides as an empty answer).
- A middleware failure on a LangGraph route answers Omega's `custom_http_error` body, not `{detail}`.
- Stream payloads on this mount take LangGraph's shapes (`translate.ts` `createLangGraphFrameTranslator`, given the run id and thread id);
  Studio's own `/studio/v1` stream and its frames are unchanged. `messages` is the `[chunk, metadata]` tuple.
  - `custom`: a bridge graph's `get_stream_writer()` value (stored with `name: "langgraph"`) is sent raw; an Omega
    `emitStudioCustom(name, data)` keeps `{name, data}`, the value Omega code wrote.
  - `tasks`: a start is `{id, name, input: null, triggers: []}` (the step's input is not stored, so `null`); a finished
    or failed step is `{id, name, error, interrupts: [], result: [[node, output]]}` (`result` is `[]` for a failed
    step); a retry is dropped, and so is a waiting
    step (no result is sent for a paused task, so a resume sends exactly one; the pause shows in `values`/`__interrupt__`
    and the run status). A failed step carries only `{error, message: "The run failed."}`: `error` is a class name from `LANGGRAPH_ERROR_CLASSES` (`translate.ts`) read off the start of the stored text, else `RunError`; the stored error text, stack and paths never reach a frame, in `tasks` or `debug`. `id` is `<runId>:<superstep>:<node>:<attempt>`, stable so a start and its result share
    it; it is not a LangGraph uuid.
  - `checkpoints`: `{config: {configurable: {thread_id, checkpoint_ns, checkpoint_id}}, metadata: {source: "loop", step,
    run_id}, values, next, parent_config: null, tasks: []}`; a null superstep or checkpoint id is omitted. A Python LangGraph bridge run's
    checkpoint keeps LangGraph's own `metadata` (`source`, `step`, `parents`, plus `run_id`), `values`, `next` and `tasks`; its `config` and
    `parent_config` carry `thread_id` and `checkpoint_ns` only, and a task's `state` likewise, because a native checkpoint id is never sent (see above).
  - `debug`: `{type: "checkpoint" | "task" | "task_result", step, timestamp?, payload}` with the payloads above; a checkpoint payload also
    carries `checkpoint` and `parent_checkpoint` (`{thread_id, checkpoint_ns, checkpoint_id}`, or null), taken from that payload's own `config` and `parent_config`.
    On a Python LangGraph bridge run those two keys hold the thread and namespace only, and so do the payload's `config`, `parent_config` and
    each task's `state`: no native checkpoint id or `checkpoint_map` is sent in a debug frame;
    Studio's `{type: "event"}` frames are dropped. `timestamp` is the stored event's own time when it has one (tasks);
    checkpoints carry none, and none is invented. A Python LangGraph bridge's own `tasks` payloads and `debug` task parts are already
    LangGraph's and pass through unchanged; its `debug` checkpoint parts pass through with the configs reduced as above.
  - `events`: astream_events v2 records for step start (`on_chain_start`, `data.input` null), step success
    (`on_chain_end`), a model delta (`on_chat_model_stream`) and a custom event (`on_custom_event`); every other
    stored kind is dropped, and only the fields mapped here are copied, so the raw event log is not sent. A bridge model
    chunk copies only `type`, `id`, `name` and `tool_call_chunks` of the stored message, with the piece's text as `content`.
  - Subgraph frames keep the `event: <mode>|<ns>` naming.
- No stream sends a closing `event: end` frame (langgraph-api sends none, checked against langgraph-api 0.18.4): a stream ends when it closes. A stream whose run ends `interrupted` in Studio sends nothing after its last frame (no error frame).
- A stream's first frame is `event: metadata` with `{run_id, thread_id}` (`{run_id}` for a stateless stream). langgraph-api's frame is `{run_id, attempt}`; `attempt` is not sent, because a Studio run can resume on the same run id and no honest attempt number exists (a documented limit), and `thread_id` is Omega's addition.
- `POST /threads/count` refuses `values`, and `status` `interrupted` or `error` (each spans several Studio
  statuses and Studio counts one): 422. `DELETE` of a run that is not finished answers 409, and so does `DELETE` of a Python LangGraph bridge run
  (Studio keeps that session append-only: delete the thread instead).
- `POST /threads/prune` takes `strategy` `delete` only; `keep_latest` is refused with 422 (Omega keeps no
  per-thread checkpoint trimming).
- Durability `async` reaches Studio as `async`. A Python LangGraph bridge entry runs the graph with durability `async` (checkpoints are saved in the background); any other entry saves each checkpoint as it happens, as `sync`. `GET /info` reports `flags.run_durability_async: true`.
- A run start's `checkpoint_id` or `checkpoint.checkpoint_id` (S1 r3) becomes Studio's `checkpointId`, resolved only in the
  path thread's runs. The thread's head checkpoint (agent-chat-ui's follow-up submits) changes nothing, on any thread kind.
  An earlier checkpoint with a new input starts a run seeded from that checkpoint's node state (`metadata.threadState`),
  on a native thread only (409 on bridge and Omega Agents threads, 409 while the holder run is busy). An earlier checkpoint
  with `input: null` (regenerate) is 422: not supported yet. A checkpoint of another thread, or an unknown one, is 404.
  A non-empty `checkpoint_ns` or `checkpoint_map`, a `checkpoint.thread_id` other than the path's, two different ids and an
  unknown `checkpoint` key are 422. A run that names any checkpoint other than the thread's current head needs the
  thread-read decision (`getThreadState`) as well as the run-start decision, on `runs`, `runs/stream`, `runs/wait` and
  Studio's own thread run routes alike; a caller denied either is refused with that decision's status and nothing is
  copied or started. Studio decides the head by exact equality with the thread's current head checkpoint, so an unknown,
  stale or foreign id takes the read decision too and answers the same as an earlier one. `fromThreadState` seeds from the
  head only. A `command` beside any checkpoint id is the same fixed 422 (the resume never reads a checkpoint). A non-empty
  `config.configurable.checkpoint_id` or `checkpoint_ns` is still 422 and is never folded into the body's checkpoint id.
  The front reads the run body to find the checkpoint, so under a project policy a run that names one needs a JSON body with a
  Content-Length of at most 1 MiB (as `onCompletion: "keep"` does); any other body is refused 403 unless it names the head.
  Batch items are stateless and refuse `checkpointId`.
  A join with a `checkpoint_id` or `checkpoint` query is one fixed 422, whichever checkpoint it names: a join follows a run that
  exists and starts nothing.
- `/threads/{id}/runs/wait` and join answer a failed run (or one cancelled by a restart) with
  `{"__error__": {"error": "RunError", "message": "The run failed."}}`. A failed run's stream ends
  with `event: error`, and closes. The texts are fixed.
- Project HTTP middleware (`http.middleware`) wraps LangGraph routes as it wraps the
  Studio operations they reach.
- `messages-tuple` reads Studio's `messages-tuple` mode through one table row. Each piece
  becomes `[<the message>, {"langgraph_node", "ls_model_name", ...}]`, from any node, and
  retracted pieces are dropped. For a Python LangGraph bridge entry the message is the
  native chunk, with its `tool_call_chunks`, `tool_calls`, `usage_metadata`, `additional_kwargs`
  and `response_metadata` as the lane redaction left them. Subgraph frames are
  `event: <mode>|<ns>`. Null checkpoint ids and supersteps are omitted.
- `messages` (the mode Python and older JS clients read) sends `event: messages/metadata`
  once per message id (`{<id>: {"metadata": {...}}}`, no SSE `id:`), then `event:
  messages/partial` for each piece. For a message that has no bridge fields the partial is
  `[{"type": "ai", "content": <accumulated so far>, "id"}]`. For a Python LangGraph bridge chunk
  it is the sum of the message's chunks so far, as langgraph-api sends it: `type`
  `AIMessageChunk`, `content` (the accepted text, or the merged block list), `additional_kwargs` and
  `response_metadata` merged as langchain-core merges them, `tool_call_chunks` merged by index,
  `usage_metadata` added, and `tool_calls` and `invalid_tool_calls` parsed from the accumulated
  `tool_call_chunks` (an argument that is not complete JSON is parsed as far as it goes; one that is
  not a JSON object is an invalid tool call). Only those fields, `name`, `id` and `chunk_position`
  are carried, from an explicit list; any other field of the bridge message is dropped. A whole bridge
  message (a type that is not a `...Chunk`) is `messages/complete` with `content`, `type`, `id` and,
  when the message has them, `additional_kwargs`, `response_metadata`, `name`, `tool_calls`,
  `invalid_tool_calls`, `usage_metadata`, `tool_call_id`, `artifact` and `status`; streamed chunks
  get no `messages/complete`, as in LangGraph. The recorded frames in `langgraph-wire-messages.fixture.json` are
  langgraph-api's own (`langgraph-wire-messages-oracle.py` regenerates them with langgraph 1.2.24,
  langchain-core 1.8.4 and langgraph-api 0.18.4). The message id is the bridge message id,
  else Studio's call id, else `omega-<node>-<turn>`. The SSE `id:` rides the partial or
  complete frame only. LangGraph has no retraction: a retracted piece sends nothing and the
  next partial for that id restarts from the accepted text. A stream resumed with
  `Last-Event-ID` accumulates from the resume point only; use `-1` to replay from the start.
- A preset shows the `configurable`, `context` and `metadata` its version holds, on `GET
  /assistants/{id}`, `POST /assistants/search` and the version list, each version with its own. An
  implicit assistant has `version: 1`, no timestamps and empty `metadata`; its `configurable` and
  `context` are those of the entry's default preset (the preset a run that names none applies),
  or `{}` when the entry has none or the caller may not read it. `POST /assistants/search` lists a
  preset only when `GET /assistants/{id}` would answer it for that caller.
- Bridge (Python LangGraph) entries return only what the bridge frames carry. A field
  the bridge frames do not carry is omitted, never invented.
- Every LangGraph-wire response, streams, refusals and errors included, carries
  `x-request-id`. A valid inbound one (a single value of 1 to 128 of `A-Za-z0-9._:-`)
  is echoed; anything else is replaced by a generated UUID. The same id goes to
  Studio on every forwarded request and sub-read, and browsers can read it
  (`access-control-expose-headers`). It carries no principal data and grants nothing.
- `GET /openapi.json` (and HEAD) answers an OpenAPI 3.1 document of this mount: every
  route in `LANGGRAPH_ROUTES` under LangGraph's operation names, with the shape the mount
  answers (a JSON array for the assistant and thread searches, the thread history and the
  run list; 204 with no body for deleting a thread and cancelling runs; one JSON object
  otherwise), the fixed `{detail}` refusal bodies (400, 401, 403, 404, 409, 413, 422, 429,
  502, 503) and the `bearer` and `x-api-key` schemes. Bodies are generic JSON: no field
  Studio does not hold is invented. It is open like `GET /studio/v1/openapi.json` (no
  token, no project auth handler asked), so it lists only these routes: no custom route
  or mount prefix, deployment name, revision, server version or Studio operation name.
  `/openapi.json` is reserved: a custom route or mount cannot take it. `/docs` links it in serve mode.
  Any other method on it is the mount's `{detail}` 404, as for any unknown path.

## Run settings (`context`, `config`)

A run start's non-empty `context` becomes Studio's run `metadata.context` and a
non-empty `config.configurable` becomes `metadata.configurable`, which Studio hands a
Python LangGraph bridge graph as its runtime context and configurable. `/info` reports
`run_context`, `run_configurable`, `run_recursion_limit`, `run_command` and `run_checkpoint`, all `true`.

An unmodified RemoteGraph succeeds on every entry. What each SDK sends was captured from the
real clients (Python langgraph 1.2.22, JavaScript @langchain/langgraph 1.7.5): Python sends
`config: {"configurable": {}}` and adds `recursion_limit`, `tags` and `metadata` only when the
caller set them, and drops `thread_id` and the checkpoint keys from `configurable`; JavaScript
always sends `tags`, `metadata`, `recursion_limit` (25 by default) and a `configurable`
with only the caller's own keys, and copies `thread_id` and the checkpoint keys into `metadata`.
Both add `stream_mode`, `stream_subgraphs` and `if_not_exists: "create"`.

- `config.recursion_limit` (an integer from 1 to 2147483647) becomes Studio's
  `metadata.recursionLimit` only when the assistant's entry is a Python LangGraph bridge
  entry. For every other entry it is validated and dropped (Studio reads
  `recursionLimit` as free metadata there). A body `metadata.recursionLimit` that
  differs on a bridge entry is 422. Any other value is 422. A preset assistant costs one
  more `getEntry` read to learn the entry kind, hidden as 404 when refused. JavaScript's
  RemoteGraph always sends `recursion_limit`, so a caller allowed `getPreset` but not
  `getEntry` gets that 404 on every preset run from it (fail closed), where the Studio route
  would run.
- `config.configurable.thread_id` is dropped when it equals the path's thread and is 422
  otherwise; `checkpoint_id` and `checkpoint_ns` are dropped when null or empty and are
  422 otherwise (branching from a checkpoint is not carried). Any other `configurable`
  key is carried as below.
- Beside a `command`, `config` is validated the same way, but the resumed run keeps the
  settings it started with: `recursion_limit` is dropped, and a non-empty
  `configurable` is 422.
- A `configurable` key named `__proto__` is 422 everywhere (on a plain object it would
  set the prototype and vanish without a word).
- For `context` and a non-empty `configurable`, the assistant's entry must be a bridge entry with framework `langgraph` (for a preset,
  its entry, read as `getEntry` and hidden as 404 when refused). Any other entry answers
  422, because the settings would do nothing there. Empty settings (`{}`, what clients
  send by default) are accepted everywhere and not carried.
- A request whose own `metadata` already has `context` or `configurable` beside the
  matching setting answers 422 instead of one replacing the other.
- Studio's own checks apply unchanged: `context` needs a declared context schema and must
  match it, and `configurable` refuses LangGraph's reserved keys (`thread_id`,
  `checkpoint_*`, `__*`) and more than 64 KiB. Their refusals arrive as `{detail}` with
  Studio's status (409 or 422).
- With a preset assistant, the request's `context` or `configurable` replaces the
  preset's whole object (Studio lets request metadata win); LangGraph merges per key.

## Commands (`command` on `/runs`, `/runs/wait`, `/runs/stream`)

A run start with a non-empty LangGraph `command` (`resume`, `update`, `goto`) resumes
the path thread's waiting run with Studio's `resumeRun` and that same `command`. This
is LangGraph's `Command(resume=..., update=..., goto=...)` on the Python LangGraph
bridge, including `resume` as a map of interrupt ids to answers when several
interrupts wait.

- The thread's newest `waiting` run is resumed, under its own run id: `/runs` answers
  that run, `/runs/wait` joins it, and `/runs/stream` streams it from the last event it
  had stored before the resume (`metadata.run_id` is that run). LangGraph would start a
  new run id.
- Nothing waiting on the thread is 409. An assistant of another graph than the waiting
  run's is 409. Studio's own refusals keep their status as `{detail}`: a command on a
  compiled breakpoint, a `goto` to no node of a graph that describes its topology, or a
  command on another kind of entry (409), or a malformed command (400).
- With a command, `input` must be absent or null. `metadata`, `multitask_strategy`,
  breakpoints, `webhook`, `after_seconds`, `durability` and the run
  settings are accepted only empty. `on_disconnect` is accepted only as `continue`
  because the resume runs detached from the request. An empty `command` is an
  ordinary run start; so is one that only holds empty forms (`update: {}`, `graph: null`,
  `goto: []`), because Python's RemoteGraph sends `goto: []` beside every command and
  JavaScript's adds `lg_name: "Command"` (accepted and ignored; any other value is 422).
  A `resume` that is only `null` is 422: LangGraph reads `resume=None` as no resume, and
  starting a new run on a waiting thread would not be what the caller meant. `if_not_exists`
  is accepted as `create` or `reject` (RemoteGraph always sends `create`; a thread with
  no waiting run is 409 either way).
- A refused decision answers as the Studio route for that operation does: `resumeRun`,
  `joinRun`, `streamRun` and `listThreadRuns` hide as 404, `updateThreadState` is 403.
  Each is decided before anything is resumed.
- An `Idempotency-Key` on a command start is refused with 422: Studio's resume keeps no
  key, so a retry would resume whatever waits next instead of replaying the answer.
- Refused with 422: the Send form of `goto` (`{node, input}`) and `update` as
  `[[key, value], ...]` pairs, which need the bridge capability
  `commandInput: "send-pairs-v1"` (not on this server), and `graph` (`Command.PARENT`),
  which Studio has no carrier for.

## Stateless runs

`POST /runs*` bodies take the same fields as a thread run plus `on_completion`.
`delete` (the default) matches Studio: a stateless run creates no thread, so its
object and stream metadata carry no `thread_id`. `keep` runs on a new thread created
with it: the run is decided as a thread create (`threads:create`, stamp and scope
included), so a caller who may not create threads gets 403 `{detail}` and nothing is
created, and the thread belongs to its creator like any thread they made. `POST /runs`
and each `/runs/batch` item answer the run with its `thread_id`; `POST /runs/wait`
names `/threads/{thread_id}/runs/{run_id}` in `Content-Location`; `POST /runs/stream`
carries `thread_id` in its `metadata` frame. The kept thread then holds the run's
state and history through the thread routes. Any other `on_completion` value answers
422 `{detail}`. Each run's `assistant_id` in a batch is authorized as its own read
before any run starts.

`POST /runs/wait` (and `POST /threads/{id}/runs/wait` and a run's `join`) answer a succeeded Python LangGraph
run with the graph's own final values, exactly what LangGraph returns for the same graph, and `values` in the
`/runs/stream` answer ends with the same values. No checkpoint id or Omega bookkeeping appears in them. Every other
entry kind, and a run that did not succeed, keeps Studio's node-output answer or LangGraph's fixed `__error__`.

## Thread writes

- `update_state` writes `values` (an object of 1 to 100 keys, or null with `as_node` named: the node's own output at the
  checkpoint is written back as a new checkpoint, with the same values) as `as_node` (Studio's default node when omitted) at a
  checkpoint of the thread (the newest run's newest writable one by default, or a named checkpoint of any of the thread's
  runs), as `updateThreadState`: it is a new paused run that executes nothing. It
  answers `{checkpoint: {thread_id, checkpoint_ns: "", checkpoint_id}}` of the new state.
- A checkpoint config is accepted for the root namespace of the path's thread only. A subgraph `checkpoint_ns`, another
  `thread_id`, a `checkpoint_map`, a `checkpoint` and `checkpoint_id` that disagree, a `values` that is not an object (a list,
  empty, or null without `as_node`) and any unknown field are refused with 422 before a request is made. `langgraph dev`
  (langgraph-api 0.18.4) answers 200 for null values without `as_node` and for `{}` with `as_node`; this mount answers 422.
  A thread of a LangGraph bridge agent answers 422 for null values with `as_node` too (the bridge takes only a values object).
- `GET /threads/{id}/state/{checkpoint_id}` and `POST /threads/{id}/state/checkpoint` read the state at a checkpoint. `subgraphs`
  is accepted and ignored: `tasks` is always `[]`, as on every state read here.
- `POST /threads/{id}/copy` takes no fields (a body with any field is 422) and answers the copy as a LangGraph thread (`thread_id`
  is the new id). Studio names the copy `<name> (copy)`.
- Studio refusals keep their status and answer a fixed `{detail}`: 404 no thread or checkpoint, 409 `thread_has_no_state`,
  `thread_busy` or `checkpoint_not_forkable`, 422 `as_node_required` or `checkpoint_not_found`, 403 a policy denial, and
  400 for an `as_node` the root graph does not declare in a state edit (fixed detail; the name is not echoed). An undeclared
  `as_node` on a functional entrypoint or in a subgraph state edit (`checkpoint_ns`) still answers 422 `invalid_state_update`.
  The bridge decides an undeclared node after Studio has recorded the attempt's run; before the 400 answers, that run, its
  thread link, events and lineage are deleted, so no failed run is listed and no stored row holds the name. This holds where
  Studio keeps the run records itself (the `omega serve` store); a project module's own run store keeps the attempt as a failed run.
  The policy is asked as `updateThreadState`, `getThreadState` and `copyThread` on the path thread, so an ownership check on
  the thread applies; a copy's stamp comes from the `copyThread` decision.
- `/info` flags `update_state` and `thread_copy` are `true`.

### Crons and the store

- A cron body carries `schedule`, `timezone`, `input` (default `null`), `metadata`,
  `webhook`, `multitask_strategy`, `durability`, `end_time`, `enabled`, `config`, `context` and, for a stateless cron,
  `on_run_completed` (which also sets Studio's `newThread: true`). `end_time` is Studio's `endTime` (an ISO 8601 time; no
  firing is due at or after it; anything else is refused with 422). `enabled: false` creates the cron paused, and a PATCH
  `enabled` sets `paused`. `config.configurable` and `context` become the cron's `config` and `context`, which each firing's
  run takes as `metadata.configurable` and `metadata.context`; they are checked as a run body's are (`config.recursion_limit`
  is refused, `tags`, `run_name` and `config.metadata` are validated and dropped, a foreign `thread_id` or a checkpoint in
  `configurable` is refused) and, when non-empty, reach only a Python LangGraph bridge entry: any other entry answers 422 on
  create and on PATCH (the PATCH reads the cron's own entry, as the cron). `interrupt_before`, `interrupt_after`,
  `checkpoint_during` and `stream_*` are accepted only empty. Absent, `null`, empty and default values (`enabled: true`,
  `config: {configurable: {}}`) behave as before. On PATCH, `null` means unchanged for every field, `end_time` included.
  A thread cron takes no `on_run_completed`.
- A cron's view does not hold the run's input, so the LangGraph cron has no `payload`, and `user_id` is not sent. A cron
  search asks Studio for every field the wire maps plus `metadata` and `updatedAt`, so a search answers the cron's own
  `metadata` and `updated_at`; a create, update or count answer has no `metadata`, and its `updated_at` equals `created_at`
  (follow-up). `select` on a search keeps the named fields (the mount projects each cron); `payload`, `user_id` and `now` are
  refused with 422 and a named reason. `end_time` is `null` when the cron has none. `assistant_id` is the cron's entry and
  `thread_id` is `null` for a stateless cron. Studio's cron row always holds a timezone, so a cron created without one answers
  `"timezone": "UTC"` where the reference answers `null` (follow-up: the row must keep whether one was given).
- Refused by design, each answered 422 (the reference accepts them): `stream_mode` and the other `stream_*` fields on a cron create
  (accepted only empty); a cron search `sort_by` of `updated_at` or `cron_id` (Studio sorts by `created_at` or `next_run_date`);
  a cron search `limit` above 100; a store search `limit` above 100; a namespaces `max_depth` or `limit` of 0; a put `ttl` of 0 or less
  (`ttl` is in minutes, up to one year). A cron `webhook` is refused with 422 and the authored sentence of the `webhook_unavailable`
  code: Future AGI delivers run events (the `runEvents` option), and this server does not deliver a webhook itself. A bad schedule
  is 422, and Studio's other 400 refusals of a cron create or update are 422 as well, as a run start's are (a refused provider
  file id stays 400). Store-route 400s are unchanged.
- A cron create, search, count and update answer 200 (a create is Studio's 201 there). A cron delete answers 200 `{}`.
  A cron count answers a bare number. A cron name of `search` or `count` under PATCH or DELETE is a cron id, not
  the operation. A delete, like every `DELETE` here except `DELETE /store/items`, ignores any request body.
- Store item answers carry `namespace`, `key`, `value`, `created_at` and `updated_at`.
  A put answers 204. A missing (or expired, or out-of-scope) item answers `GET` with 200 `null`, as LangGraph does,
  and `DELETE` of it with 204; a policy denial that hides the item stays Studio's 404. `ttl` is in minutes and becomes whole `ttlSeconds` (at most one
  year). A search answers `{"items": [...]}` (each item has a `score`: a number when ranked, else `null`) and a namespaces
  list answers `{"namespaces": [...]}`; limits are 1 to 100. A namespace label with a dot
  cannot be read by `GET /store/items`, which splits its dotted query value.
- A search `filter` value that is a plain nested object (`{"n": {"q": 3}}`) is compared whole (deep equality) on the serve store, where
  the reference matches it as a subset; on a Python LangGraph project's store it is refused with 400. The project store's native
  filters take `{"n.q": 3}` only on SQLite (Postgres answers no rows for a dotted path), so the nested form is a follow-up.

## Request body limits

- A request body nested deeper than 512 arrays or objects (Studio's body-depth limit) is refused with 422 and the fixed
  `{"detail":"Unprocessable Entity"}` before it is parsed or translated, on every route that reads a body. The check scans
  the text that is parsed (a chunked body is counted whole; a body that is still compressed fails to parse and is also 422),
  ignores brackets inside strings, and never echoes the body. Nothing is forwarded to Studio for a refused body.
- The serve proxy never forwards a client's `x-omega-cron-cleanup` header (any case, repeated or comma-joined), so a client
  `DELETE` of a cron is an ordinary delete.
