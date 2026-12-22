# langgraph_sdk (Python) against the LangGraph-wire mount

The official `langgraph_sdk` client, version pinned in
`src/serve/langgraph-sdk-conformance/requirements.lock` (0.4.14), drives `omega serve` on loopback with real Python
graphs (`src/serve/langgraph-sdk-conformance/graph.py`: an interrupt, a subgraph, a streaming model node, a slow node).
`src/serve/langgraph-sdk-conformance.integration.test.ts` runs the driver once per client flavor (sync and async) and
surface and pins every row below; both flavors give the same answer on every row. State answers are compared with the
same graph under LangGraph alone (in-memory saver, no Omega code).

Run it: `OMEGA_CLOUD_PROCESS_TESTS=1 [PYTHON=<venv>/bin/python] pnpm --filter @omega/agent-server exec vitest run src/serve/langgraph-sdk-conformance.integration.test.ts`
(Linux, a built workspace, and a Python 3.12.3 venv with `langgraph`, `aiosqlite` and the pinned `langgraph-sdk`).

Outcomes: **pass**, **fixed** (was a gap, fixed in the mount, passes now), **refused by design** (the answer is the
documented refusal and the test pins its status), **documented limit** (passes, with the answer a limit gives), **needs Studio** (a capability Studio does not have), **open gap**
(fixable in the mount, not fixed yet). A pass row checks the call against what LangGraph answers where the row says
"state"; a stream row checks that the mode's events arrive (and, for `subgraphs`, that they are namespaced), not that
every payload equals LangGraph's. The `values`, `custom`, `events` and `tasks` payloads keep Studio's shape; a Python graph's
`checkpoints` and `debug` payloads keep LangGraph's step, tasks and checkpoint keys, and no stream sends a closing `end` frame
(checked against langgraph-api 0.18.4, `langgraph dev`; mounts/langgraph/README.md, Fidelity limits).

## assistants

| Method | Our answer | Outcome |
| --- | --- | --- |
| `search` (`graph_id`) | the entry's implicit assistant | pass |
| `search` (`response_format="object"`, `limit`, `sort_by`) | `{assistants, next}` | pass |
| `count` | integer | pass |
| `get` | the assistant | pass |
| `get_graph(xray=True)` | `{nodes, edges}` | pass |
| `get_graph[xray-oracle]` (xray `true`, `1`, `2`, `false` on a graph with a compiled subgraph) | the nodes and edges of LangGraph's own `get_graph(xray).to_json()`: `sub:inner`, with no `sub`, `sub:__start__` or `sub:__end__`; `conditional` only on a conditional edge | fixed (the mount kept the container, its child start and end, and `conditional: false` on every edge) |
| `get_schemas` | `{graph_id, input_schema, ...}` | pass |
| `get_subgraphs` | the entry's subgraphs, as `langgraph dev` (langgraph-api 0.18.4) answers them | pass |
| `create` (`config`, `name`, `metadata`, `if_exists`) | a preset | pass |
| `update` (`config`, `metadata`) | a new version; `metadata` merges into the stored metadata (earlier keys stay), as `langgraph dev` does | fixed (replaced the stored metadata) |
| `update` (`metadata`), two calls at the same time | both land: the merge is made inside the store's write, from the stored version | fixed (the later call replaced the earlier one's keys) |
| `update` (`metadata` naming a key the server owns: `studio…`, `omega:…`) | the key is left as stored; the other keys merge | pass (Omega only: the reference stores any key) |
| `update` (`name`) | 422 | refused by design: a new version cannot rename (README, Fidelity limits; `mounts/langgraph/translate.ts:664`) |
| `get_versions` | one assistant per version | pass |
| `set_latest` | the assistant at that version | pass |
| `delete` | 204, no longer listed | pass |

## threads

| Method | Our answer | Outcome |
| --- | --- | --- |
| `create` (`metadata`) | thread | pass |
| `create` (`thread_id`, `if_exists="do_nothing"`) | the existing thread | pass |
| `create(supersteps=[...])` (`threads.create[supersteps]`) | on a Python LangGraph graph (`graph_id=` travels as `metadata.graph_id`): 200, the thread with its `values` and its `interrupts` (`{task id: [{value, id}]}` for each native task that waits, `{}` for none), both from one state read; the supersteps are applied in order as native checkpoints and `runs.list` is `[]`; `get_state` shows the values and the first run continues from them. No graph, an unknown graph, a workflow entry or a refused write: 201 `{detail: "Thread <id> was created, but there were problems updating the state."}`, the thread exists. A superstep with no updates: 400 `No updates provided`, the thread exists. While the server drains: 503 before any thread is made; while a revision switch holds its barrier the create waits for an admission ticket before any thread is made (503 `revision_switching` after 30 s, or 503 if the revision loses admission), as Studio's seed route does. A bad shape, an update without `as_node`, or more than 256 supersteps or 128 updates in a superstep: 422, no thread | fixed (422 `supersteps is not supported`). Differences: the 201 detail carries no cause text; `status` reads `idle` (the reference says `interrupted` for a thread with pending nodes); a `command` update is 422 here (the reference answers 500); the 256-superstep and 128-update caps are Studio's and the reference has none, so an oversize create is 422 here before the thread is created (a deliberate difference); a seed body over the Studio request body limit (`maxRequestBodyBytes`, 200000 bytes by default) but under the mount's 1 MiB is 413 before the create, no thread; `get_history` lists no checkpoint before the first run (Studio's history is its runs' checkpoints); the answer holds no `error` or `run_priority` |
| `get`, `update`, `search`, `count` | as LangGraph | pass |
| `get_state` | the graph's own `values`, `next`, `tasks` with the interrupt (equal to the oracle) | fixed (answered Omega's node-output view and `next: ["agent"]`) |
| `get_state(subgraphs=True)` | state | pass |
| `get_state(checkpoint_id=...)`, `get_state(checkpoint=...)` | that checkpoint: its `values`, `next` and `parent_checkpoint` equal the history item's and the same graph under LangGraph alone (the read needs the thread-read decision before anything is read: `src/serve/langgraph-wire-state-checkpoint-auth.test.ts`) | fixed (`parent_checkpoint` was null) |
| `get` after a graph `interrupt()` | `status: "interrupted"`, as `langgraph dev` reports it | fixed (answered `error`) |
| `search(status="interrupted")` | finds the thread that waits at the interrupt | fixed (answered `[]`) |
| `copy` of a thread that waits at an interrupt | a new thread with the same state and the same interrupt, as `langgraph dev` copies it | fixed (409 busy) |
| `get_history(limit)`, `get_history(before=<id>)` | each native checkpoint once, newest first, as LangGraph lists them (checked with an interrupting graph, after `update_state` and after a resume, against the same graph under LangGraph alone) | fixed (Omega's `waiting` run marker led the list; the `update_state` checkpoint and a step a resume records again were each listed twice; `limit` counted the duplicates) |
| `get_history(before=<checkpoint object>)` | the page before it | fixed (422: only an id or a config was read) |
| `get_history(metadata={...})` | only matching checkpoints | fixed (422: a metadata filter was refused; Studio's own filter is passed) |
| `get_history(checkpoint={...})` | that checkpoint, or `[]` | documented limit: the filter is carried (README, history filters), but on a bridge thread Studio matches `checkpoint` against the *native* checkpoint id, which this mount never sends; an Omega id read from a history answer therefore answers `[]` |
| `update_state` (no `as_node`) | `{checkpoint}`; the next state read shows the edit | fixed (state read showed Omega's view, so the edit was not visible) |
| `update_state(as_node=...)` | `{checkpoint}`; the edit applied | fixed (same) |
| `update_state(as_node=<undeclared>)` | 400, as langgraph-api 0.18.4 answers (`Node <name> does not exist`); the detail here is the fixed `Node does not exist`: the name is not echoed, which differs from the reference by design (row `threads.update_state[unknown-node]` checks the status and that the name is absent) | fixed (422 `Unprocessable Entity`) |
| `copy` | a new thread | pass |
| `join_stream` | stored `values`, `studio.replayed`, then live `values` from a run started on the same thread | pass; both Python client flavors exercise the default `run_modes` selection, and `thread-join.mjs` covers explicit JavaScript SDK modes and resume |
| `stream` (thread-stream protocol, SSE) | `run.start` over `POST /threads/{id}/commands`, then `values` events over `POST /threads/{id}/stream/events` | fixed (404: the routes were absent). The full v3 contract, for this client and `@langchain/langgraph-sdk`, over SSE and over WebSocket, is `src/serve/langgraph-sdk-v3.integration.test.ts` |
| `prune` (`delete`) | `{pruned_count}` | pass |
| `prune(strategy="keep_latest")` | 422 | refused by design: `delete` only (README, Fidelity limits; `mounts/langgraph/translate.ts:418`) |
| `delete` | 204, then 404 | pass |
| `threads.search[select]` | each thread projected onto the selected fields; `context` 422, as langgraph-api answers (`values`, `interrupts` and `config` are their own rows) | fixed |
| `threads.search[sort_by=thread_id]` | id order, descending when `sort_order` is absent | fixed |
| `threads.search[sort_by=status]` | LangGraph status-word order (the mount sorts the first 200 threads Studio lists), descending when `sort_order` is absent, equal statuses in creation order; the status filter, `offset`, `limit` and `select` apply after the sort | fixed |
| `threads.search[select=values]` | each thread's `values` as `get_state` answers them (a read the caller may not make, or a thread with no state, answers `null`, as langgraph-api does) | fixed |
| `threads.search[select=interrupts]` | `{task id: [{value, id}]}` as `get_state` answers each waiting task's interrupts, read with `values` in one state read per thread; `{}` for a thread with no native state or a read the caller may not make | fixed |
| `threads.search[select=config]` | `{"configurable": {}}` on every thread, with no state read; langgraph-api answers a thread that has never run `{}` (and omits `interrupts`) | documented limit (a fresh thread) |
| non-UUID thread ids | accepted (Omega's own ids are `thread_<uuid>`) | documented limit |

## runs

| Method | Our answer | Outcome |
| --- | --- | --- |
| `create`, `get`, `list` | run objects with `metadata` (`graph_id`, `assistant_id`, the caller's own keys) and `kwargs` (`input`, `config.recursion_limit`, `durability`) | fixed (the run objects carried neither). Documented limits: Studio does not keep a run's `command`, `stream_mode`, `interrupt_before`/`interrupt_after`, `webhook`, `feedback_keys`, `cancel_reason`, `priority` or `created_by`, so those are absent; `config.configurable` and `context` are kept but never sent back (they may hold credentials); `metadata` has no `created_by`, and Omega's own record keys (resume lineage, trace ids) are not shown |
| `wait` (thread) | the graph's final values (equal to the oracle); a run paused at `interrupt()` also answers `__interrupt__`, the pending interrupts' `id` and `value` | fixed (answered Omega's run view; a paused run had no `__interrupt__`). Documented limit: LangGraph's wait adds `response_schema: null` to each interrupt, and its `join` of a paused run answers `__interrupt__` alone; Omega's `join` answers the values beside it |
| `join` | the same | fixed |
| `wait` (`thread_id=None`) | the graph's own values, as for a thread run | fixed (answered Omega's run view: a stateless run now answers its graph's values; the conformance driver checks it with the stateless venv) |
| `stream` modes `values`, `updates`, `messages-tuple`, `custom`, `debug`, `events`, `tasks`, `checkpoints` | each mode's events arrive | pass (payload shapes: see above) |
| `stream(stream_subgraphs=True)` | namespaced `updates\|<ns>` events | pass |
| `stream` (stateless) | values events | pass |
| `stream[no-end]` | the last frame is a mode frame; no `end` event, on a thread stream or a stateless one | fixed (every stream ended with `event: end`) |
| `stream[metadata-frame]` | `metadata` first, with `run_id` (and Omega's `thread_id`) | documented limit: langgraph-api's frame is `{run_id, attempt}`; `attempt` is not sent because a Studio run can resume on the same run id |
| `stream[checkpoints-payload]` | `metadata.step`, task names and `next` per checkpoint equal the oracle graph's `stream(stream_mode="checkpoints")`; no native checkpoint id on the wire | fixed (a Python graph's checkpoints lost `step` and `tasks`) |
| `stream[debug-checkpoint]` | a debug checkpoint payload carries `checkpoint` and `parent_checkpoint` beside `config` and `parent_config` | fixed (both keys were absent; on a Python graph they, `config`, `parent_config` and task `state` hold the thread and namespace only, with no native checkpoint id or `checkpoint_map`) |
| `join_stream` | values events | pass |
| `join_stream[idle]` | a join on a thread with no runs sends `studio.replayed` with a null cursor, waits for the next run, and closes once the runs it followed have ended; a client that leaves releases it. langgraph-api 0.18.4 sends heartbeat comments instead of a replay marker and keeps the connection open after the run ends | empty-thread marker, wait, and closure covered by `langgraph-wire-thread-join.test.ts` |
| `create_batch` | one run per payload | pass |
| `cancel` (`wait`, `action`) | run `interrupted` | pass |
| `cancel_many` (`thread_id` + `run_ids`; `thread_id` + `status`) | 204 | pass |
| `delete` | 409 | refused by design: Studio keeps a bridge run's session append-only, "delete its thread instead" (`packages/studio/src/routes/runs.ts:172`; README, Fidelity limits) |
| `wait(command={"resume": ...})` after an interrupt | the resumed graph's final values (equal to the oracle) | fixed |
| `stream(command=...)`, `create(command=...)` then `join` | resumed run | pass / fixed (the join value) |
| `wait(interrupt_before=[...])` | `next` is the breakpoint node | fixed (`next` showed `["agent"]`) |
| `multitask_strategy` `reject` (409), `enqueue`, `interrupt`, `rollback` | as LangGraph | pass |
| `if_not_exists="create"` / `"reject"` | thread created / 404 | pass |
| `runs.create[unknown-assistant]`, `runs.wait[unknown-assistant]` (and `stream`, stateless, `create_batch`) | 422 `UnprocessableEntityError`, as LangGraph; fixed reason, no id echo, no graph list; a UUID-shaped id stays 404 | fixed |

## crons and store

| Method | Our answer | Outcome |
| --- | --- | --- |
| `crons.create`, `create_for_thread`, `count`, `update`, `delete` | as LangGraph | pass |
| `crons.create` (`webhook`) | 422 with the authored `webhook_unavailable` sentence (the reference accepts a resolvable host) | refused by design: Future AGI delivers run events; README "Crons and the store" |
| `crons.create` (`schedule="not a schedule"`) | 422 (the reference: 422 with its own reason text) | fixed (answered 400) |
| `crons.create` (`stream_mode`) | 422 | refused by design: `stream_*` are accepted only empty on a cron (README "Crons and the store") |
| `crons.search` | cron objects, now with `metadata` and the cron's own `updated_at`; `end_time` is `null` when absent | pass |
| `crons.search` (`select=["cron_id","schedule"]`) | only the named fields; `payload` and `user_id` are 422 | fixed (any `select` was 422) |
| `crons.search` (`select` naming `metadata`, `updated_at`) | the cron's real `metadata` and `updated_at` | fixed (neither was sent; `updated_at` copied `created_at`) |
| `crons.search` (`sort_by="updated_at"`) | 422 | refused by design: Studio sorts `created_at` or `next_run_date` only |
| `crons.search` (`limit=101`) | 422 | refused by design: limits are 1 to 100 |
| `store.put_item`, `get_item`, `search_items`, `list_namespaces`, `delete_item` | as LangGraph | pass |
| `store.search_items` (item shape) | every item carries `score` (`null` when unranked), as the reference does | fixed (the key was absent) |
| `store.search_items` (`filter={"n": {"q": 3}}`, stored `{"n": {"q": 3}}` and `{"n": {"q": 3, "r": 1}}`) | both items: a plain object in a filter matches as a recursive subset, as the reference does (a list matches by length and order) | fixed (the serve store compared the object whole and answered the first only; on a Python LangGraph project's store the filter was 400). One translation, in `store_filter.py`, answers the same on SQLite and Postgres: leaf conditions on the paths (`json_type`/`json_extract` on SQLite, `#>` on Postgres) inside the one query, so limit and offset apply after the filter. A dotted leaf alone was not the answer (SQLite answers it, Postgres reads the dot as part of a key); `@>` was not taken (it reads a list as an unordered subset) |
| `store.search_items` (`filter={"n": {"q": null}}`, or `true` against a stored `1`, or a key the stored value lacks) | the reference reads a missing key as `None` and `True == 1`, so `{"q": null}` also matches an item with no `q`, and `{"q": true}` matches `1`; this server answers only a stored `null`, and only a stored `true`, as a missing key never matches | documented limit |
| `store.search_items` (`filter={"n": {"q": {"$gt": 2}}}`, an operator below the top-level field) | the reference raises on an item with no `q`; the Python LangGraph project Store and the serve store both answer 400 | documented limit: the native Stores cannot answer it identically |
| `store.search_items` (`limit=101`) | 422 | refused by design: limits are 1 to 100 |
| `store.put_item` (`ttl=0`) | 422 | refused by design: `ttl` is 1 minute to one year |
| `store.list_namespaces` (`max_depth=0`) | 422 | refused by design: `max_depth` is 1 to 8 |

## auth (langgraph.json `auth.path`)

These rows are pinned by `src/serve/langgraph-wire-auth-owner-filter.test.ts` (raw wire requests, a real Python `langgraph_sdk.Auth` worker), not by the driver: each is checked against what `langgraph dev` (langgraph-api 0.18.4) answered for the same `auth.py` (a global `@auth.on` that adds an owner to the metadata and returns it as the filter, the same filter returned plain, and the same handler on `threads` only).

| Method | Our answer | Outcome |
| --- | --- | --- |
| `runs.wait(None, graph)`, `runs.stream(None, graph)` under a global owner filter | 200 with the graph's values; a thread kept by an interrupt carries the owner stamp, so only its owner lists it | fixed (500: the stateless create asked for a stamp the worker did not send) |
| `assistants.search`, `assistants.count` under a global owner filter | 200 and only the caller's own assistants (a graph's implicit assistant has no metadata, so it is not listed, as a system assistant is not in `langgraph dev`) | fixed (500) |
| `assistants.get`, `get_graph`, `get_schemas`, `get_subgraphs` of a graph id under a global owner filter | 404 | fixed (502 and 500) |
| `assistants.create` under a global owner filter | 200; the creator reads, lists and counts it and another caller gets 404 | fixed (500) |
| `runs.wait(thread, graph)` under a global owner filter | 200 on the caller's own thread, 404 on another caller's thread, and 404 when the run names another caller's assistant | fixed (502) |
| `store.put_item`, `get_item` under a global owner filter | Under a global owner filter, wire PUT and GET return 500 `{"detail":"Internal Server Error"}`; with the handler scoped to threads only, PUT returns 204 and GET returns 200 with the stored item. | documented limit: Store authorization fails closed because the namespace and key are unavailable to check a handler's allow decision. |

## Totals (per client flavor; sync and async agree)

114 rows: 61 pass unchanged, 35 fixed, 11 refused by design, 7 documented limits, 0 needs Studio, 0 open gaps. 61 + 35 + 11 + 7 + 0 + 0 = 114.

Fixed rows and their commits (RED first, then the fix):

1. `threads.get_history(before=<checkpoint object>)`: RED "history before takes the checkpoint object the SDK sends (red)", FIX "the LangGraph-wire history accepts the checkpoint object as before".
2. `get_state`, `update_state`, `update_state(as_node)`, `runs.wait`, `runs.join`, `wait`/`create` with `command.resume`, `wait(interrupt_before)` (state and values read as the graph's own channel values) and `get_history(metadata)`: RED "wait, join and thread state answer a Python graph's own channel values (red)" with "compare the client's answers with the same graph under LangGraph alone, history metadata filter (red)", FIX "LangGraph-wire state, history, wait and join answer a Python graph's own channel values".
N. `runs.stream[no-end]`: RED "WIRE-STREAM-NO-END-*" (stream frames test), FIX "LangGraph wire: streams end by closing, with no closing end frame". `runs.stream[checkpoints-payload]` and `runs.stream[debug-checkpoint]`: RED "WIRE-CHECKPOINTS-NATIVE-STEP-TASKS", "WIRE-DEBUG-CHECKPOINT-KEYS", FIX "LangGraph wire: a Python graph's checkpoint and debug frames keep step, tasks and checkpoint keys". `get_graph[xray-oracle]`: RED "WIRE-XRAY-FLATTEN", "WIRE-XRAY-COLLAPSED", FIX "LangGraph wire: get_graph draws an expanded Python subgraph by its inner nodes". `stream[debug-checkpoint]` native ids: RED "WIRE-DEBUG-NO-NATIVE-CHECKPOINT-ID", FIX "LangGraph wire: a Python graph's debug checkpoint frames keep thread and namespace only".
3. `runs.create[unknown-assistant]`, `runs.wait[unknown-assistant]`: RED "WIRE-UNKNOWN-ASSISTANT-422", FIX "a LangGraph run start naming an unknown assistant answers 422 by id shape".
4. `threads.search[select]`: RED "WIRE-THREAD-SEARCH-SELECT", FIX "threads.search takes select".
5. `threads.search[sort_by=thread_id]`: RED "WIRE-THREAD-SEARCH-SORT-THREAD-ID", FIX "threads.search takes sort_by thread_id".
6. `threads.search[sort_by=status]`, `threads.search[select=values]`: RED "WIRE-THREAD-SEARCH-SORT-STATUS", "WIRE-THREAD-SEARCH-SORT-STATUS-PAGED", "WIRE-THREAD-SEARCH-SELECT-VALUES" (`langgraph-wire-threads-assistants.test.ts`; guards "WIRE-THREAD-SEARCH-SELECT-CONTEXT-STILL-422", "WIRE-UPDATE-STATE-NULL-VALUES-NO-AS-NODE-STILL-422", "WIRE-UPDATE-STATE-EMPTY-VALUES-STILL-422", all in `langgraph-wire-threads-assistants.test.ts`, and "WIRE-THREAD-SEARCH-SELECT-VALUES-NATIVE-SEEDED" in `langgraph-wire-thread-seeded-native.test.ts`: a seeded thread that has not run shows its native values to a caller who may read its state, and `null` to one who may not); FIX "threads.search takes sort_by status and select values".
7. `threads.search[select=interrupts]` and `threads.search[select=config]`: RED "WIRE-THREAD-SEARCH-SELECT-INTERRUPTS", "WIRE-THREAD-SEARCH-SELECT-CONFIG", "WIRE-THREAD-SEARCH-SELECT-CONFIG-NO-READ", "WIRE-THREAD-SEARCH-SELECT-INTERRUPTS-STATE-REFUSED", "WIRE-THREAD-SEARCH-SELECT-VALUES-INTERRUPTS-ONE-READ", "WIRE-THREAD-SEARCH-SELECT-INTERRUPTS-READ-THROWS-ISOLATED" (`langgraph-wire-threads-assistants.test.ts`; guard "WIRE-THREAD-SEARCH-SELECT-CONTEXT-STILL-422"; the driver rows prove non-empty interrupts); FIX "threads.search takes select of interrupts and config". The `config` row is a documented limit for a thread that has never run.
8. `threads.create[supersteps]`: RED "WIRE-THREAD-CREATE-SUPERSTEPS-NO-GRAPH-201-DETAIL", "WIRE-THREAD-CREATE-SUPERSTEPS-EMPTY-UPDATES-400-THREAD-CREATED", "WIRE-THREAD-CREATE-METADATA-GRAPH-ID-BINDS-ENTRY", "WIRE-THREAD-CREATE-SUPERSTEPS-WORKFLOW-GRAPH", "WIRE-THREAD-CREATE-IF-EXISTS-SUPERSTEPS", "WIRE-THREAD-CREATE-SUPERSTEPS-AUTH-STAMP", "WIRE-THREAD-CREATE-SUPERSTEPS-OVER-CAP-422-NO-THREAD", "WIRE-THREAD-CREATE-SUPERSTEPS-OVER-BODY-LIMIT-413-NO-THREAD" (`langgraph-wire-threads-assistants.test.ts`), "WIRE-THREAD-CREATE-SUPERSTEPS-DRAINING-503-NO-THREAD" (`langgraph-wire-thread-create-draining.test.ts`), "WIRE-THREAD-CREATE-SUPERSTEPS-ANSWERS-INTERRUPTS" (`langgraph-wire-thread-seeded-native.test.ts`), "TRANSLATE-THREAD-CREATE-SUPERSTEPS-ACCEPTED" (`langgraph-wire.test.ts`), "STUDIO-THREAD-SEED-ROUTE" (`packages/studio/src/fork/bridge-thread-seed-route.test.ts`), "STUDIO-THREAD-SEED-AUTH" (`auth/actions-seed.test.ts`), "STUDIO-THREAD-SEED-UNAUTHENTICATED", "STUDIO-THREAD-SEED-CROSS-TENANT", "STUDIO-THREAD-SEED-NO-STATE-WRITE-PERMISSION" (`thread-seed-auth.test.ts`), "SEED-1-RACE-SEED", "SEED-1-RACE-STATE", "SEED-1-MISSING-STAYS-MISSING", "SEED-1-DRAIN" (`thread-seed-race.test.ts`), "STUDIO-THREAD-SEED-OWNER-AFTER-BODY", "STUDIO-THREAD-STATE-OWNER-AFTER-BODY" (`bridge-thread-seed-route.test.ts`) and the driver row; the retired guard "WIRE-THREAD-CREATE-SUPERSTEPS-STILL-422" is replaced by them (guards kept: "WIRE-THREAD-CREATE-SUPERSTEPS-MALFORMED-422", "WIRE-THREAD-CREATE-SUPERSTEPS-EMPTY-PLAIN", "WIRE-THREAD-CREATE-UNKNOWN-FIELD-STILL-422", "WIRE-THREAD-CREATE-IF-EXISTS-UNCHANGED"). FIX "Seed a thread from threads.create supersteps and read a seeded thread's native state" and "Add the Studio thread seed route and its serve authorization".
3. The five `auth` rows above: RED "a global owner filter over the LangGraph wire (stateless runs, assistants, thread runs)", FIX "serve a global owner filter over the LangGraph wire: stateless runs, assistants and runs naming a graph". These rows are pinned by the auth test file named in that section; the SDK driver does not run them.
3. `crons.create(webhook)`, `crons.create(schedule)` and every Studio 400 on a cron create or update: RED "CRON-WEBHOOK-422-AUTHORED-DETAIL", "CRON-BAD-SCHEDULE-422", "CRON-UPDATE-STUDIO-400-IS-422", "LANGGRAPH-DETAIL-WEBHOOK-UNAVAILABLE" (`langgraph-wire-crons.test.ts`, `langgraph-error-detail.test.ts`); FIX "Answer cron and store requests on the LangGraph wire as the reference does".
4. `crons.search(select)`, search `metadata` and `updated_at`, `end_time: null`: RED "CRON-SEARCH-SELECT-PROJECTS", "CRON-SEARCH-METADATA-UPDATED-AT", "CRON-END-TIME-NULL"; same FIX.
5. `store.search_items` item `score`: RED "STORE-SEARCH-SCORE-NULL" (`langgraph-wire.test.ts`); same FIX.
6. `store.search_items` nested-object filter: RED "STORE-NESTED-FILTER-SUBSET-SERVE", "STORE-NESTED-FILTER-PAGE", "STORE-NESTED-FILTER-SHAPES" (`memory-store-search.test.ts`), "STORE-NESTED-FILTER-SUBSET-SQLITE" and "STORE-NESTED-FILTER-SUBSET-POSTGRES" (`test_langgraph_store_search.py`, `test_langgraph_store_shared.py`), "STORE-NESTED-FILTER-SUBSET-HTTP" (`store-unify-python-langgraph.integration.test.ts`), and the driver row `store.search_items[nested]`, now out of `GAPS`; FIX "Match a nested object in a store search filter as a subset".
7. `update_state(as_node=<undeclared>)`: RED "Add failing tests for update_state with an undeclared node" (`PY-UNKNOWN-STATE-NODE-CODE`, `STUDIO-UNKNOWN-NODE-REFUSAL`, `LG-UNKNOWN-NODE-STATUS`, `LG-WIRE-UNKNOWN-NODE-400`), FIX "update_state naming an undeclared node answers 400".

## Omega agent entries

The same suite also drives `agent` entries (not Python graphs): one on the keyless `echo` model, which answers in one piece, and one on a
Chat Completions endpoint that streams (a stub on loopback). The Python client runs each row in both flavors
(`langgraph-sdk-conformance/agent-driver.py`); the JavaScript client, `@langchain/langgraph-sdk` 1.17.0, runs the same rows plus a
useStream-style consumer (`langgraph-sdk-conformance/agent-stream.mjs`, which needs `LANGGRAPH_JS_SDK_DIR`, a directory where the SDK is installed).
Every client process runs under the connect recorder in `langgraph-sdk-conformance/egress-guard`, which refuses any destination that is not
loopback; the last test reads its log. A Python graph's frames are not touched by these rows (the `runs` rows above pin them).

| Method | Our answer | Outcome |
| --- | --- | --- |
| `runs.stream(stream_mode="messages-tuple")` | one `[AIMessageChunk, metadata]` pair per model delta; one pair with the whole answer from a model that does not stream; the chunks' content joins to the answer | pass |
| `runs.stream(stream_mode="messages")` | `messages/metadata`, then `messages/partial` with the content so far; the last partial is the answer | pass |
| `threads.get_state` | `values.messages` is the thread's conversation in order: for each run, the input's user turns, then the agent's answer with its streamed frames' id (after two runs, `[human, ai, human, ai]`); a run that is resumed or joined adds no message twice; `update_state` with an existing message id and role edits its content in place for the new checkpoint and following turns, preserving earlier checkpoints; a run started from an earlier checkpoint follows the turns before that checkpoint, not the thread's later turns; `input`, `nodes` and `steps` stay | pass |
| `runs.stream(stream_mode="values")` | a values frame carries `messages` from the checkpoint at which an agent step has succeeded (the user turns and the answer together, after the turns of the runs it follows, read when the run starts, so a queued run carries the run before it); frames before that carry none, because the user turn is added together with the answer, not when the input is known | pass |
| useStream-style loop (JavaScript) | the reply rendered from `values.messages` is the text the chunks streamed, under one id | pass |

Documented limits: a stream resumed with `Last-Event-ID` between the start and the end of a one-piece model's step has no frame for that
answer (it is in the state). A state that already has its own `messages`, and one no agent step has answered, are returned as they are.
