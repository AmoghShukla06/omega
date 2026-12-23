# `@omega/studio`

Local-first, headless Omega Studio server for a project of entries (`omega dev`), or one caller-supplied `AgentWorkflow` fixture.

`StudioServerHandle.deploymentStop` provides serialized `stop({by, reason?, cancelInFlight?})`, `resume({by})` and `state()` returning `{stopped: {at, by, reason?, cancelInFlight} | null}`. Durable stores load `<store>.deployment-stop.json` at startup; invalid state refuses startup. `startStopped: true` persists the deployment actor before listening. Admission is refused before receipts/idempotency and at internal starts; reads, cancels and deletes stay available. `cancelInFlight: true` requests cancellation of runs already in progress; the stop state records the request, not the outcome of each cancellation. See the [emergency stop procedure](../../docs/public-docs/deploy/deployment-operations.md#emergency-stop-refuse-new-runs-and-cancel-runs-in-progress).

Studio itself does not enforce preset reads; embed it behind omega serve's front for preset read control. Under `omega serve`, after origin and bearer-token checks, node-source, session model-key set and forget, Try this call, deploy and sample operations, and stopping, resuming and erasing the deployment (`stopDeployment`, `resumeDeployment` and `eraseDeploymentData`), are for the deployment's operator only: the front server refuses a `user`, `channel` or `dispatch` principal with `403 forbidden` before any resource/action handler runs, and answers the serve bearer on a deployment without project authentication, or the platform's service identity, from Studio as in `omega dev`. There is no hot reload under `omega serve`: a saved node source is on the deployment's files and runs use it after the deployment restarts, and a redeploy from the project replaces it. A running deployment holds no Docker or control-plane credentials, so a deploy start and a deploy token read answer `409 deploy_unavailable` (the status reads idle) and `GET /studio/v1/info` does not list `deploy`.

## Projects

A top-level `webhooks` key in `langgraph.json` (LangGraph Platform's webhook URL policy, delivery headers and payload fields, described in langgraph-api's `WebhooksConfig` and at https://docs.langchain.com/langsmith/cli#configuration-file) is not applied. A Python or JavaScript project that sets it is refused when it loads, with `langgraph.json sets "webhooks": webhook settings, which Omega does not apply.` and no value in the message; remove the key to load the project. Per-run `webhook` URLs keep the checks of the run webhook path.

Imported Python LangGraph configurations support inline `env` maps via the validated `StudioProjectSource.langgraphEnv` metadata. Both loaders stage and register these values before imports; the protected loader forwards only declared names and preserves them across child restart. The automatic Python bridge refuses `NODE_*`, `LD_*`, `DYLD_*`, `OPENSSL_*`, `PATH` and `GCONV_PATH` inline variables before staging or spawning: these can change the Node supervisor, its executable search path or its native code loader before Python validates the project. In the protected Studio path, declared and effective inline values of at least four characters are masked in child stdout/stderr and served HTTP/SSE string values (not the ordinary eight-character manifest floor); shorter inline values are not masked. Structural masking preserves object keys, identifiers and event discriminants. Persisted run records, event logs, index state and native checkpoints retain raw execution values, like other run state; resume and Continue always use these raw records, never a masked response copy. See [honoured LangGraph settings](../../docs/public-docs/deploy/frameworks/langgraph.md#honoured-langgraphjson-settings) for an example, precedence, and inspection-only settings.

`discoverStudioProject(dir)` reads `omega.studio.json` (else `omega.workflow.json` / `omega.agent.json`, an `omega init` project; such a JSON entry runs with the tools and skills the `omega.capabilities.json` beside it declares, as `omega run` registers them: each skill real, each tool an explicit stub whose results say `stubbed`, anything undeclared still blocked by the agent contract; `src/project/init-capabilities.ts`; without that capabilities file, fallback JSON entries use the project's `tools.ts` and `skills.ts` exports, model providers and Studio runtime hooks from `src/project/init-project.ts`), and `loadStudioProject` applies its env and imports each entry (its `beforeImport` option hears every env value first; a throw there imports nothing): `src/project/` holds the manifest reader, the entry loader, env, and the entry kinds (`workflow`, `team`, `agent`; `entry-kinds.ts` is the registration seam). Each failure is that entry's own named load error (`missing_dependency`, `module_not_found`, `export_not_found`, `kind_mismatch`, `invalid_graph`, `env_conflict`, ...), so the rest still serve. `startStudioServer({ project, devStore })` serves it under `/studio/v1` (`src/routes/`; `routes/index.ts` is the route table and `routes/capabilities.ts` the advertised capabilities):

- `GET /studio/v1/info`: protocol and server versions, capabilities, project, store location, and whether Future AGI tracing is on.
- `GET /studio/v1/entries[/:id]`: every entry with its status, load error and fingerprint, before any run, and what it declares about itself for Home: `description` (its workflow's, team's or agent's own, one sentence) and `examples` (up to three inputs from its input schema's `examples`), each absent when not declared (`src/project/entry-about.ts`).
- `GET /studio/v1/entries/:id/graph?xray=N`: the graph as declared (`src/graph/`): exact nodes, edges and conditions, never an inferred edge, core's validation warnings, nested `workflow`/`map` graphs expanded to `N` levels under namespaced ids (`parent:child`) with an `xray_depth_cut` issue where the depth stops, and `sha256:` fingerprints over the canonical declaration.
- `GET /studio/v1/entries/:id/schemas`: the manifest's input schema, an agent's output schema, each carried tool's argument schema; `null` when not declared.
- `GET /studio/v1/entries/:id/subgraphs[/:namespace]?recurse=true|false` (`routes/subgraphs.ts`): the nested `workflow` and `map` graphs, each addressed by its namespaced node id (the id the graph route gives at full xray; the namespace path segment is URL-encoded, so `fan:inner` is `fan%3Ainner`), as an array in walk order with `parentNamespace`, `workflowId`, `name`, `mode` and the tools whose tool nodes sit directly in that subgraph. Without a namespace it lists the root's direct children (every level with `recurse=true`); with one it lists that subgraph, plus its descendants with `recurse=true`; an unknown namespace is 404 `subgraph_not_found`, any other `recurse` value or query key is 400, and an agent entry or a workflow with no nested graph answers an empty list. `schemas` has `input`, `output`, `config` and `context` as `null` for a child workflow (it declares none, so none is invented); a bridged Python LangGraph entry lists its compiled subgraphs (the groups its description drew, namespaced `parent:child`) with the schemas that description carried for each, as `{source: "langgraph", schema}`, and `null` for any it did not, and no tools and `state` derived from the child's `state.channels` (`append`/`messages` array, `merge` object, `sum` number, `last` any, with a declared default copied); unlike this entry-level `schemas` route, whose `state` stays `null`.
- `GET /studio/v1/openapi.json` and `GET /docs`: the contract and a self-contained page (no script, its CSP forbids loading anything).
- Threads (`src/threads/`, `routes/threads.ts`): create, list (`search`, `entry`, `status`, `metadata` (contained, as LangGraph's `metadata @> filter`: nested objects match partially, arrays when every element is contained), `sort`,
  `order`, `limit`, `offset`), get, rename (`PATCH`) and delete (refused while a run executes; deletes its runs).
  Threads and run links live in the dev store's own tables; a thread's status (`idle`, `busy`, `waiting`, `paused`,
  `interrupted`, `error`), its runs, last run and recency are derived on every read: the status is `studioShownThread`
  over its runs' index statuses and their tool calls waiting for a person (`src/calls/tool-waits.ts`, a held decision
  still waits), and the `status` filter lists exactly the threads that say it. LangGraph bridge runs with a current
  native interrupt checkpoint carry `runs[].nativeInterrupt: true`: their thread says `interrupted`, while the run
  stays `waiting` for resume. A selected bridge checkpoint without a native wait carries `false`; the newest effective
  bridge checkpoint supersedes older native waits by `runs[].bridgeCheckpointAt` (the checkpoint's creation time),
  not run admission order; outstanding approvals still take precedence. Reads retry lifecycle changes for at most
  three listing passes, then use the last coherent selection; an aborted request stops retries. An admitted
  running/queued run still makes the thread `busy`. Metadata filters, sorting
  and paging apply to bridge threads too; native state-values filtering is not supported. Deleting is refused while
  a run's attempt is live (a tool wait too).
- Runs (`routes/runs.ts`): `POST /threads/:id/runs` (stateful: the thread's entry, the thread id as session), `POST /runs` (stateless: no thread row; `entry` names one, default the first runnable entry; `onCompletion: "keep"`, as LangGraph's `on_completion`, starts it on a NEW thread created for it, owned and stamped as `createThread` would, and its view carries `threadId`, so its state and history can be read later; `delete`, the default, keeps none; a thread run refuses `keep`; also each item of `POST /runs/batch` and `POST /runs/stream`; under `omega serve` keep needs `threads:create` as well as `runs:create`, else `403`; under serve the body must carry a `Content-Length` of at most 1 MiB, else `400 invalid_run`; the thread id is server-made, so an explicit `sessionId` on an Omega Agents or bridge entry is refused with `409` and `fromThreadState` has no thread to read yet), `Prefer: respond-async` for a background run (`202`, then `GET /runs/:id/join`), run lists newest first, `GET /runs/stats` (`src/runs/run-stats.ts`: counts by status, lifecycle seconds, pending and running runs and worker capacity, computed in process, no per-run data), and `POST /runs/:id/cancel` (`src/runs/cancel.ts`). `Idempotency-Key` (24 hours) on run and thread writes is recorded at the run's first event, so a replay returns the same run and starts nothing.
- Run actions (`routes/run-actions.ts`): `POST /runs/:id/continue` and `POST /runs/:id/resume` (below), each `200` once the run stops executing or `202` with `Prefer: respond-async`, on the entry whose graph the run started with.
- State and history (`routes/state.ts`, `routes/history.ts`): `GET /runs/:id/state`, `GET /runs/:id/checkpoints[/:cp]`, `GET /threads/:id/state`, `GET /threads/:id/history`; history is newest first, paged with `limit` and `before`.
  Thread state defaults to its newest run's state (nulls before any run). Add `?checkpointId=<encoded-id>` to select a checkpoint from any run linked to that thread, in the same `StudioThreadState` shape with the owning `runId`.
  For example, `await client.threadState(threadId, { checkpointId: history.items[0].checkpoint.id })` selects a history item; `client.threadState(threadId)` is unchanged.
  Selected values, next/completed nodes, phase and superstep come only from that checkpoint. Its status follows the phase (`after_superstep` → `running`, `finished` → `succeeded`, otherwise `waiting` or `failed`); output is null except at a terminal finished checkpoint, which returns that run's output.
  Unknown, foreign-thread and stateless checkpoints return `404 checkpoint_not_found` with `details.checkpointId`; blank/whitespace or repeated `checkpointId`, or any other query key, returns `400 invalid_request` with `details.field`. The existing thread-read authorization applies.
- Streams (`src/stream/`, `routes/stream.ts`): `GET /runs/:id/stream` sends the persisted per-run event log after `Last-Event-ID` (`0` for all), then live events, then `studio.end` with the run's status; `studio.replayed` marks the end of the stored part. After a restart the same ids come from the same log. `GET /threads/:id/stream` carries every run of a thread with ids `runId:seq` and stays open for runs started later. Streams send heartbeat comments (`heartbeatMs`, default 15 s) and end when the server closes.

Chat (`src/chat/`, LG-035/036/038/039/040): the `agent` entry kind (`chat/agent-kind.ts`, registered in `entry-kinds.ts`) declares the agent and, beside it, the graph a chat turn runs on (input, the agent, output; the agent node's config names its model and tools). With an `app` export (createOmega) in the module, each turn runs through the module's own `app.runWorkflow` (in the worker under `omega dev`) on a conversation view of the app: the agent's top-level run starts from the turn's history and message (core's `RunInput.history`), so the model sees the conversation as messages; without one the agent is shown and refused for chat (`409 entry_unavailable`). The reply's streamed text is the local content lane's `modelStream.text` (the chat app hands its runtime to the attempt's taps, so the text is redacted across pieces and `--content-lane=off` keeps none of it, and the agent's `messages` frames carry it), and with the lane on the tool calls the model streams are copied onto the turn's `workflow.model.stream` events as `metadata.chat` for Studio's own event log and streams; the trace is never given them. `GET /threads/:id/chat` derives the transcript from the thread's runs (a finished reply's text is its step's stored output; tool calls carry the step's result ids, with arguments when they were streamed); `POST /threads/:id/chat/messages`, `.../turns/:turn/edit` and `.../replies/:run/retry` start ordinary stateful runs, one turn at a time (`409 thread_busy` while any run of the thread executes or waits to start: under `maxConcurrentRuns` a reply that waits `queued` for a slot is the chat's `activeRunId`, so the page follows it and Stop cancels it). Stop is the run's cancel. A stopped or failed reply stays in its transcript and is left out of the history later messages are given.

The chat routes build history from the thread's runs for Studio-built chat turns. This does not cover a LangGraph graph's thread state (`MessagesState`), which clients can write through thread state updates or run inputs.

Run presets (`src/presets/`, LG-032/037/044-054/083/134): named, versioned run configurations per entry, kept in the dev store (`studio_presets`, `studio_preset_versions` only ever inserted into, and one default per entry). A run naming a preset that was moved away from its entry (a version of it recorded that entry), or making it that entry's default, is `409 preset_moved`, naming both entries. Under `omega serve` a move is applied only to the entry the front decided (`x-omega-preset-move`, empty for none), checked against the preset as it is when Studio answers; otherwise it is `409 preset_moved`. A version request may leave out `config` (the latest version's is kept), set `context` or `metadata` on it, and change the preset's `name`, `description` (`null` clears it) or entry (`entryId`: `404 entry_not_found` when the project has no such entry; the configuration is checked against it, and the old entry's default is cleared when it was this preset; under `omega serve` with an auth policy, a move, by a version or by activating a version recorded on another entry, needs the create decision on that entry). Each version records the preset's name, description and entry with it (columns added to an existing store as NULL, so a store from an earlier Studio opens as it is and its old versions read `null`); activating a version brings back what it recorded. `POST /presets/search` and `/presets/count` filter every entry's presets in one place (`StudioPresetStore.search`: entry, name substring, the active version's metadata) and sort them; the route pages the result. A configuration is checked against the entry before it is stored (`plan.ts`): top-level `model`, `instructions` and `tools` change the entry's one changeable agent (refused, with the path, when it runs several), node fields must be ones the manifest's `configurable` declares and match its schema, except that an agent node takes its agent's `model`, `instructions`, `temperature` and `tools` with no declaration (checked as the agent's settings, and not passed to the node as node values), `context` must match the manifest's `contextSchema`. A run (`POST /runs`, `/threads/:id/runs`, or a chat write) resolves its preset when it starts (`resolve.ts`: named, `null` for as written, or the entry's default) against the entry as it is now, and carries it in its input metadata: `studioPreset` (`{ id, name, version, agents }`), the context as `metadata.context` and node values as `metadata.configurable`. Where the entry's code runs (the worker under `omega dev`), `apply.ts` copies each named agent's own spec with the preset's settings and hands the copies to the run as extra agents, which core resolves by id after the source's: the graph, its fingerprint, the app and the source files never change. Run views and chat replies report `preset`. A resume keeps what its run started with (`resume.ts`, called from `resume-input.ts`): it cannot carry `metadata.studioPreset` (400), and carries `metadata.context` or `metadata.configurable` only as exactly the run's own (409 otherwise, a nested addition included). On an entry that declares node fields, a run request's own `metadata.configurable` is refused (400): node values come from a preset, so a run record never names a value the run did not get.

LangGraph bridge presets also accept flat `config.configurable` user settings (catalog option `bridgeConfigurable: true`), independently of a context schema. They use the same 64 KiB serialized UTF-8 limit and top-level reserved-key rules as bridge runs; nested business data is allowed. `config.context` still requires the graph's context schema. Existing version selection, rollback and run provenance apply to both settings; a request's `metadata.configurable` replaces the preset's whole configurable object. Native presets retain their per-node `config.nodes` contract.

Local datasets and experiments (`src/datasets/`, `src/experiments/`, OD4; LG-056/136-139/141, local): a dataset is a JSON Lines file beside the dev store (`.omega/studio/datasets/scopes/<key hash>/<name>.jsonl` for the default store, one folder per scope; in memory, writing nothing, with an in-memory one), read whole on every request. `POST /studio/v1/datasets/:name/rows` with `{ step: { runId, nodeId, superstep? } }` keeps that step's turn as a test: the input the run was started with (a later turn's carries its earlier messages) and the answer it gave, with the step (the node's newest record at that superstep) as its source, since a test runs the whole entry again; `{ input, output? }` writes a row by hand; a new name makes the dataset. The dataset write applies Studio's string redactor to every string and object key in each row's input and output. It masks registered values of at least 8 characters, including manifest environment values and session model keys. Other credentials can remain, so review the file before committing it. `GET /datasets` (each with `entries`, the entries its rows were kept from), `GET`/`DELETE /datasets/:name` and `DELETE /datasets/:name/rows/:rowId` complete it; a line a hand edit broke is `409 invalid_dataset` naming the line, never skipped. `POST /studio/v1/experiments` (`{ dataset, entry, preset?, evaluators? }`, `202`) checks everything first (the entry runs here, the dataset has rows, core accepts the evaluators as a `WorkflowEvalSuite`, the preset fits, pinned to one version), then runs the rows in the background, one after another, each as an ordinary stateless Studio run of the entry (the `POST /runs` path: stored, streamed, cancellable, and under `maxConcurrentRuns` a row with no free slot waits `queued` like any run request: `row-run.ts`) with the row's input, the session `experiment-<id>-<row>` and `metadata.studioExperiment` (`{ id, dataset, rowId, index }`; the server's alone, like `studioPreset`: a client's run or resume carrying it is a `400`). In a row's run every tool call that asks first is approved at once (`tool-approvals/registry.ts`, STUDIO-10X §6.15), so a test of the Support sample never stops at one, and each such call's record says the tests approved it (`approval.reviewerId` `studio-tests`); ordinary runs still ask, and so does a fork or replay of a test's run, which is a person's run: its input leaves out `studioExperiment` (`fork/fork-plan.ts`), so it is never a row of the experiment. A run that stops for a person otherwise (a workflow's approval or wait step) has not ended: its row reads `waiting` (linked to the run) and the experiment waits until someone answers it and it ends (`wait-for-person.ts`); one cancelled or interrupted meanwhile fails its row, unscored. When a run ends, the stored run is scored by core's `evaluateWorkflowJudge` (`workflow-evals.ts`, the judge `app.evaluateWorkflow` uses, with its weighted average and pass rule; a test checks the scores equal `app.evaluateWorkflow` on the same suite); only deterministic judges that read the run are allowed (`STUDIO_EXPERIMENT_JUDGE_KINDS`: Studio keeps no trace). The experiment (`.omega/studio/experiments/<id>.json`) is written after every row, so `GET /studio/v1/experiments[/:id]` shows `done` of `total` while it runs; one whose runner is gone reads as `interrupted` and is never resumed silently. Experiments run through Studio's executor rather than inside `app.evaluateWorkflow`, whose runs are not stored or streamed, so that every result links to a stored run. `GET /studio/v1/experiments/:id/compare?baseline=:id` (`src/experiments/compare.ts`) turns each experiment into a core workflow eval run record (`createWorkflowEvalRunRecord`: a case per row, the stored run as its output, the experiment's judge scores as its results) over the rows both ran, and returns core's `compareWorkflowEvalRuns` with the rows paired and the verdict of the checks.


Experiment controls and bulk rows (`src/experiments/runner.ts`, `src/datasets/routes.ts`): `POST /studio/v1/experiments` also takes `concurrency` (1 to 16, default 1: the rows run in a pool of that many runs), `repetitions` (1 to 10, default 1: each row runs that many times, a row's repetitions together in `results`, each with its `repetition`; `GET` adds `rows`, one group per row with every repetition's score and their mean) and `split` (runs only the rows of that split; a split with no rows is `422 invalid_experiment` at `$.split`). Rows times repetitions may not pass 2000 runs (`$.repetitions`). A row's `split` (1 to 64 of `A-Z a-z 0-9 . _ : -`) is set when it is added, edited with `PATCH`, and cleared with `null`; it is one more field on the row's line in the `.jsonl` file, so no store schema changed. Experiment compare reads an experiment with repetitions as one result per row: the first repetition's run, the mean score, passed when every repetition passed. `POST /studio/v1/datasets/:name/rows:bulk` adds 1 to 1000 rows from JSON Lines (`Content-Type: application/x-ndjson`, one `{ input, output?, split? }` object per line) or CSV (`text/csv`, a header row naming `input`, `reference` or `output`, and `split`; input and reference cells are JSON). It is all or nothing: a bad line is `422 invalid_rows` with `details.errors` listing each one as `{ line, reason }` (without the value), and an unreadable `Content-Type` is `415`. It leaves one receipt ("Added tests"), honours `Idempotency-Key` like the other dataset writes, writes every string redacted, and answers `409 invalid_dataset` when the rows would pass the 10000 a dataset holds. The page's run form has the three fields, and a set of tests has Import rows (paste or file) that lists the refused lines.

Dataset scope under `omega serve` (`src/datasets/scope.ts`, `src/datasets/store.ts`, `src/experiments/routes.ts`): a dataset is identified by its scope and its name, so a name is unique within a scope and two scopes can each hold an `eval-set`. The scope is the authorization decision's stamp as a canonical serialization (own entries sorted by key; a caller with no stamp or filter has the unstamped key `{}`), and each key keeps its datasets in its own folder, `scopes/<32 hex characters of a SHA-256 hash of the key>/<name>.jsonl` under the datasets folder, so no scope or tenant text reaches a path; a name that fails the dataset-name pattern is refused before a path is built. The write that creates a dataset, `addDatasetRow` or `addDatasetRows`, puts it under the caller's scope (the front's `x-omega-thread-scope` header, not the request body) and refuses with `403` before anything is written a stamp (`x-omega-thread-stamp`) that does not satisfy that scope; without a scope it uses the stamp's key, and without either the unstamped key. Every dataset operation (`GET /datasets`, `GET`, `DELETE`, adding rows, `PATCH` and `DELETE` of a row) resolves its name inside the caller's key: another scope's dataset, and an unstamped one seen by a scoped caller, answer `404 dataset_not_found` exactly as a missing name does, and a create answers the same bytes whether or not the name exists in another scope. A caller with no filter, under handlers, sees only the unstamped datasets; a Studio without handlers has only unstamped datasets, so its behaviour is unchanged. Experiments record the key of their dataset (`datasetKey` in the experiment file, not shown in a response; a file without one ran on an unstamped dataset): `POST /experiments` reads the caller's own dataset, and a scoped list, read and compare show only the caller's experiments. A project from before this layout keeps its files as `<name>.jsonl` beside the folders; the first use of the store moves each one by an atomic rename into the unstamped key's folder with its content unchanged (idempotent, under the file's lock, and logging one line of counts: datasets moved and already moved). No store schema changed.

Every request passes `src/auth/` first: the Host must name this loopback server and an Origin must be this server or one of `allowOrigins` (else `403`); an allowed origin's preflight gets `204` with `Access-Control-Allow-Private-Network: true` when asked; then everything but `/`, `/index.html`, the page's `/assets/*`, `/docs` and the OpenAPI document needs this start's token as `Authorization: Bearer` (`401`). `startStudioServer` mints a new 256-bit token unless given one; the handle exposes `token` and `pageUrl` (`<url>/#t=<token>`), and `onAuthenticatedOrigin` hears each allowed origin (not Studio's own) the first time it authenticates. The authentication check holds the per-start token and its digest in memory.

Cancel never reports a failure: a run executing here is aborted cooperatively (the step in flight gets the signal, the runner records that superstep as a `failed`-phase checkpoint, no later node starts) and Studio's index says `cancelled`; core's record keeps the runner's own result. The step it stopped keeps the runner's `failed` record with the error `STUDIO_CANCELLED_STEP_ERROR` (`isStudioCancelledStep` in `@omega/studio-protocol`), which the page shows as Cancelled; a step that failed for its own reason in the same run stays Failed. A run nobody executes (interrupted, paused, waiting) is cancelled at once and its waiting record stays claimed, so nothing resumes it. By default `POST /runs/:id/cancel` blocks until the run stops (up to 30 s, then `503`). With `?wait=false` (as LangGraph's `runs.cancel(wait=False)`) an executing run is signalled and the answer is `202` with the run as it was at the signal (possibly still `running`, and still answered if a fast-stopping step lets a rollback delete it a moment later) at once; the stop, and an `action=rollback` deletion, finish in the background under the same 30 s deadline (a step that ignores the abort ends the background cancel with `run_failed`, logged, and releases only the cancellation hold: the thread stays busy while the attempt is active, and a rollback still owed is applied when the step returns; a failure there is logged, not answered; a rollback that finds the run already rolled back is not logged). A repeated cancel is independent: a run already `cancelled` answers `200` at once. Queued, paused and other unowned runs, and every refusal, answer as without `wait`. Only a value other than `true` or `false`, or a repeated `wait`, is a `400`.

Retention (`src/store/retention.ts`) runs at start and hourly: ended runs (succeeded, failed, cancelled) older than 30 days, then the oldest while the store exceeds 2 GB, are deleted whole in one transaction (Studio's row, event log, thread link, idempotency keys and core's record). Running, waiting, paused and interrupted runs are never deleted. It needs core's records in the dev store's own file; with another run store it deletes nothing. `StudioDevStore.open({ clock })` sets the time it uses.

Prompts (`src/prompts/`, `studio-prompt/1`): a prompt hub for `omega prompt push` and `pull`. A prompt is an append-only list of versions keyed by its id; each version is core's `PromptVersion` exactly as `promptVersionToJson` writes it, built on the server with `createPromptVersion`, so the local file store and Studio agree on fingerprints and version ids. `POST /studio/v1/prompts/{promptId}/versions` (keyed by `Idempotency-Key`, receipted) takes `{ name, role, template, variables, model?, label?, tags?, metadata?, previousVersionId }` and answers `201` with the new version, or `200` with `created: false` when the content matches the latest version. A `previousVersionId` that is not the latest (null or absent when versions exist) is `409 version_conflict` naming `details.latestVersionId`, and nothing is written; the check and the append are one transaction, so two pushes on one version cannot both win. `GET /prompts` (with `tag`), `GET /prompts/{id}/versions`, `GET /prompts/{id}/versions/{versionId|latest}` and `GET`, `PUT` and `DELETE /prompts/{id}/tags/{tag}` read the history and move tag pointers (a pointer is separate from a version's own immutable `tags`); no route deletes a version or a prompt. A template is at most 64 KiB, `variables` at most 100, `name` and `promptId` at most 200 characters, and a tag matches `^[a-z0-9][a-z0-9._-]{0,63}$` (`422 invalid_prompt` names the field). A template, name, label, model, variable name, description or default, tag or metadata string, or a tag name on a tag move, that holds one of the server's known secret values, a token shape core names (`secretValueShape`: OpenAI `sk-` and `sk-proj-`, Anthropic `sk-ant-`, GitHub `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` and `github_pat_`, Slack `xox[abposr]-`, Google `AIza`, and the other provider keys, AWS access key ids, private-key blocks and JSON Web Tokens in core's list, each a prefix plus a body of a minimum length) or one of core's skill-body secret patterns (`containsSecretPattern`) is `422 secret_in_prompt`, naming the field and the shape class ("what looks like an OpenAI API key (sk-…)") and leaving out the value. Prose that only mentions a prefix (`sk-learn`, "the sk- prefix", `ghp_ tokens`) is stored. The store checks the same shapes when it writes a version or a tag, so a route added later cannot skip the check. A secret of a shape outside these lists is not caught, so keep keys out of prompts. A write on `omega serve` needs a caller the server can name (`403 actor_required`). Under `omega serve` with authorization handlers a prompt is stamped by the write that creates it and stored under (scope, prompt id) in `studio_prompt_versions` and `studio_prompt_tags`: names are unique within a scope, so two scopes can each hold `greeting`, a prompt of another scope or an unstamped one answers as a missing prompt (`404 prompt_not_found`, byte for byte), and an unscoped caller sees only unstamped prompts. Without handlers every prompt is unstamped.

Studio replaces literal manifest environment values of at least eight characters in response string content (JSON, HTML and event streams), in raw and JSON-escaped forms; inline LangGraph values use the four-character floor described above. JSON keys, identifiers and event discriminants are not rewritten. This is serving/log masking, not encryption or at-rest redaction: local stores and native checkpoints contain raw run state. Dataset writes apply this replacement to input/output string values and object keys; shorter values remain unchanged, as in core's secret redaction. Under `omega dev` each worker names its values to the parent (which acknowledges them) before it imports any entry module, so a value added or rotated by a save is redacted even in what a worker printed as it died while loading (`info.worker.problem`, a `503`, `studio.worker.failed`); values only accumulate for the session, so one rotated out stays redacted in the runs that echoed it. A manifest that is not valid JSON is reported without the excerpt of the file `JSON.parse` would quote. `disabledRouteGroups` turns off `meta` or `ui`. There are no unversioned API routes: the page and every client use `/studio/v1`.

`startStudioServer` validates the workflow's shapes and core graph semantics, serves its graph, and executes the real `AgentWorkflowRunner` (or, for a fixture with an `app`, `app.runWorkflow`). It binds only to loopback and compares Origin scheme, hostname and effective port against the Host header, rejecting cross-port browser requests and DNS-rebinding hosts. Request bodies default to a 200,000-byte limit. On `close()` it drains connections: idle keep-alive sockets close at once and every response whose headers are not yet sent carries `Connection: close`, so pooled clients reach a replacement server on the same port. `fetch` (and so the protocol client, which also retries a GET or HEAD once when its pooled socket was already closed) and browsers reach the replacement; a plain `node:http` keep-alive `Agent` can still reuse its idle socket after the restart and get `ECONNRESET`.

## langgraph.json `ui` and `ui_config`

A Python `langgraph.json` may set `ui` (component names mapped to project file paths) and `ui_config` (an object); both reach the generative UI build described later in this README. A `ui` value that does not map names to component file paths fails to load with `langgraph.json ui must map names to component file paths.`, and a `ui_config` that is not an object fails with `langgraph.json ui_config must be an object.` A LangGraph.js project that sets either key fails to load with an error that names the key, for example `langgraph.json sets "ui": generative UI components (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project), which Omega does not apply.` Remove the key to load a LangGraph.js project.

## Tracing projects

A tracing project is a named group that runs are recorded into, so a run list can be narrowed to one. (A "project" in the rest of this page is the code project Studio loads; a tracing project is a different thing, kept in the dev store.) The protocol is `studio-project/1`.

- `POST /studio/v1/projects` creates one from `{ name, description? }` (the name is 1 to 128 letters, digits, spaces or `. _ : -`, starting with a letter or digit; a duplicate name within one scope is `409 project_exists`; see the scope bullet below) and answers `201 { protocol, project }`. `GET /studio/v1/projects` pages newest first with `limit` (1 to 200, default 50) and an opaque `cursor`; `GET`, `PATCH` and `DELETE /studio/v1/projects/{projectId}` read, rename and delete one. An unknown id is `404 project_not_found`.
- A project carries `{ protocol, id, name, description, createdAt, actor, runCount, lastRunAt }`. The counts come from the run tags, one grouped query per page.
- A run joins a project with `project` (its id or exact name) on any run start: `createRun`, a thread run, a batch item. An unknown value is `404 project_not_found` and nothing starts. A rerun keeps the original run's project unless it names another. The tag is the project's id, kept in its own table; it is not a field of the run.
- `GET /studio/v1/runs?project=<id>` keeps only the runs recorded into that project, together with every other filter. An unknown id is an empty page, not 404.
- Under omega serve a project is stamped and scoped like a preset. `createProject` is a stamping operation: the allow's `metadata` is stored with the project (the `stamp_json` column, absent from every reply), and a request body cannot set it. A caller whose `projects:read`, `projects:write` or `projects:delete` allow carries a `filter` lists, reads, renames, deletes and restores only the projects whose stamp holds every filter entry. Another scope's project and an unstamped one answer `404 project_not_found`, byte for byte as an unknown id does. A run, stateless or on a thread (`createThreadRun` and its stream), names a project (by id or name) only inside its own scope. The filter of its allow reaches the project check. Another scope's or an unstamped project answers `404 project_not_found` as an unknown project does, with nothing started. Project names are unique within a scope, not across scopes: two scopes can each hold a project named `support`, and a rename to a name only another scope uses succeeds. An unstamped project counts as one shared group (an unscoped caller creating a name an unstamped project holds gets `409 project_exists`). A name on a run resolves among the projects the caller covers; an unscoped caller prefers the unstamped project of that name, then the oldest. `?project=` with a project outside the scope is an empty page. A store that held table-wide unique names reads `needs-migration` and `migrate()` rebuilds the table with every project, its position and its run tags kept. A project written before stamping is shown to unscoped callers only. `runCount` and `lastRunAt` are null for a scoped caller.
- Each item of the run list carries `project`: the id of the project the run was recorded into, or `null`.
- A Python or TypeScript auth handler may be keyed `projects`, `projects:read`, `projects:write` or `projects:delete`. A handler keyed `projects:delete` decides a project's delete and restore on its own; without one, the `projects:write` handler decides them (its allow, refusal and filter), before a `projects` or `*` handler. A LangGraph `auth.path` policy decides them in the same order: the `projects` `delete` handler, then the `projects` `write` handler, then the resource, any-resource and global handlers.
- Deleting a project keeps its runs: they match no `?project=` filter and list with `deletedProject` (`{ id, name }`) while the project can be restored, for 10 minutes. After that window the purge removes the project row (name, description, actor, stamp), its run tags and the stored answers of its keyed project writes, on the SQLite file and on a Postgres run store. Its runs then list with `project` null and no `deletedProject`. The purge runs on project reads and writes, on run lists, on a run start that names a project, and on server start. It is idempotent, and a restore racing it at the window edge restores the project with every run tag or answers `404 project_not_found`. Deleting a run removes its tag.
- Writes take an optional `Idempotency-Key` and leave a receipt. Under `omega serve` a request that names no caller the server can identify is refused with `403 actor_required` and nothing is stored. The operations are decided as `projects:read` (list, get), `projects:write` (create, update) and `projects:delete` (delete, restore). Restoring undoes a delete, so a handler that refuses `projects:delete` refuses restores too.
- Under `omega serve`, a caller whose `runs` decision carries a `filter` only ever sees runs inside it, through `?project=` and every other route; `runCount` and `lastRunAt` are `null` for that caller, because a count across scopes would show runs it may not see. Names and descriptions are not scoped.
- The tables are `studio_projects` and `studio_run_projects`, created with the rest of the schema (additive; `SCHEMA_VERSION` stays `1`).

## Requirements

`omega dev` requires **Node 22.18.0 or later** for projects with TypeScript entry modules, including a TypeScript `--workflow` module. Startup refuses an older Node before starting the worker and names the minimum and the version found. This TypeScript-specific check does not apply to projects whose entries are only `.js` / `.mjs` (or to an empty project).

Studio uses Node's built-in type stripping, not a project's `tsx` loader, even when `tsx` is declared and installed. Keep type stripping enabled and use erasable TypeScript; enums, namespaces and parameter properties are not supported. Use const objects or a JS build step, and point the manifest or `--workflow` at the built JavaScript. Installing `tsx` does not bypass this requirement.

## The worker process

`omega dev` never imports a project's code itself. `StudioWorkerHost.start({ target, root })` (`src/worker/`) forks a worker (`worker-main.js`, or `studio-worker.mjs` beside the CLI bundle's files) that discovers and loads the project with the same loader, applies the manifest env in its own process, and describes the entries to the parent as JSON (declarations, never code). `startStudioServer({ dev: host, devStore })` serves that project; each runnable entry's fixture has an app whose runs and resumes go to the worker, so execution, persistence, Continue and cancel are the same code paths as in process. The channel is Node's IPC with typed frames (`ipc.ts`): every call is acknowledged with its result or an error, and the worker waits for the parent's acknowledgement of each runner event, which comes only after the parent recorded it, so the worker never runs ahead of what is durable. An error the parent's recorder throws fails the run in the worker exactly as a throwing `onEvent` would in process; an abort is sent across.

- **TypeScript** (`typescript.ts`): the worker uses Node's built-in type stripping (Node 22.18.0 or later, with stripping enabled); it never starts with a TypeScript loader preload. A project's installed `tsx` is advisory only. Unsupported syntax in a project declaring `tsx` becomes one plain entry load error naming the project-relative file and line when Node reports one: "Studio runs TypeScript with Node's type stripping; enums and namespaces aren't supported. Use const objects or a JS build step." Missing stripping support names the Node minimum or a JS build step, and ordinary syntax errors still say to fix the file and save.
- **Crashes**: a worker that exits on its own leaves the parent (its server, token, store and threads) up. The runs it was executing become `interrupted` at their last checkpoint (one a cancel had already stopped ends `cancelled`) (`StudioWorkerExited`, `503 worker_exited` for a request waiting on one), a new worker starts at once, and Continue finishes them there, except a workflow approval claimed before the resumed attempt logged its first event: that run stays `waiting` (see [recover a stranded workflow approval claim](../../docs/public-docs/help/known-issues.md#a-worker-exit-can-strand-a-workflow-approval-claim)). A worker that exits three times within 30 s is not started again until a file changes: the host is then `failed` with `failure: "crashes"` (a project that did not load is `failure: "load"`), and the page and terminal say the worker kept exiting, not that the project did not load. Under `omega serve` (`startupMode: "serve"`), where nobody saves a file, the host starts it again by itself after 30 s, then after twice as long each time, up to 5 minutes.
- **Reload** (`src/watch/`): a recursive `fs.watch` on the project (Node 22.13+) ignores `node_modules`, `.git`, `.omega`, build output, editor scratch files and Studio's own files inside the project (`ignoredFiles`: `omega dev` passes its `--store` file with its SQLite sidecars, `--legacy-store` and `--token-file`) and debounces a burst into one change. Given `since` (`omega dev` passes when its worker began loading the project), a file last changed before then is no change: the file system may report, after the watch began, files written just before `omega dev` started (a fresh copy or checkout), which the worker already loaded as they are; a file that is gone always is a change. `restart` (the default) gives in-flight runs a 10 s grace, then restarts the worker (runs still going are interrupted); `defer` waits for them; `off` does not watch. Requests that arrive meanwhile wait for the new worker. If the new worker cannot load the project (for example `omega.studio.json` stopped being valid JSON), the host stays up, says why, and the next save tries again. `omega dev` prints each reload and, when the new worker's env turns tracing to Future AGI on or off (`info.tracing`), says that too.
- **Debugger**: `inspectPort` (`omega dev --inspect[=<port>]`) starts the worker with the Node inspector on 127.0.0.1; `info.worker.inspector` and the printed line give its WebSocket URL, and `/json/list` on its port lists the worker.
- **Which core a project's code gets** (`src/module-scope.ts`, `src/worker/core-origin.ts`): once, when the worker loads the project and before any entry runs, it checks the two core packages the project resolves at load time. A workspace link at `node_modules/@omega/core` is reused only when it leads to the worker's own core and the worker runs unbundled; the CLI bundle's `studio-worker.mjs` has core built in, so there such a link is refused. An exact published `@future-agi/omega-core` installed inside the project is registered before the first entry runs. A link or published package that is present but fails these checks stops the project from loading with `ModuleScopeError` (`ERR_OMEGA_MODULE_SCOPE`); the error does not say which package caused it. Other copies are left alone: a plain directory (not a link) at `node_modules/@omega/core` is not checked, and a published core with no selected root export, a legacy string root, or an older core without the registration API loads without masking for that entry. Studio usually prints "project-core masking unavailable for an entry" when that happens, but not in every combination (for example when such a published core sits beside an admitted workspace link), so do not rely on the warning. This is a check at load time, not a guarantee: another process on the machine that changes `node_modules` or a link between the check and the load can change which core runs, and Studio prevents none of it. It applies to a developer's own workspace under `omega dev`, not to hosted, CI, shared or EE deployments.
- A `--workflow` module's own `store` export lives in the worker; the dev store reaches it there (`remote-store.ts`: save, get and list as calls, `saveIf` as a compare-and-set loop on the record's digest).

`GET /studio/v1/info` reports the worker (`pid`, `generation`, `state`, `typescript`, `inspector`, `reload`, `problem`, `failure`; `null` in process). `GET /studio/v1/dev/stream` sends `studio.worker.reloading` (the changed files, runs in flight, the grace), `studio.worker.reloaded` (`files` or `crash`, every entry's fingerprint, the entries that changed), `studio.worker.exited` and `studio.worker.failed` (`failure` `load` or `crashes`, and the `problem`): recent ones are replayed after `Last-Event-ID`, then `studio.replayed`, then live ones.

## Drift

A new run records the graph it started on (`src/drift/`): its entry's fingerprint and each top-level node's (the node with any child graph, and the carried agent or tool declaration it names), in the dev store beside the run (deleted with it). `GET /studio/v1/runs/:id/drift` compares that with what the entry declares now (a run without a record compares the graph stored with it): `graph` is `current` or `older` (or `unknown` when the entry is gone or did not load), with the changed, removed and added nodes (a node whose edges changed counts as changed) and the run bar's words, "Ran on an older graph · N nodes changed". Each checkpoint is `ok`, `warn` ("Code changed since this run · N nodes") or `blocked` when it relies on a node that no longer exists (completed, scheduled, next, or in its state): "Can't fork: node `fast` no longer exists".

## Time travel: replay, fork and thread copy

Bridge threads remain append-only for ordinary edited forks. Starting a thread run from an earlier checkpoint answers 409 `checkpoint_not_forkable` on an append-only thread (an Omega agent's or a bridge entry's), 422 when `input` is `null` (regenerate) on any other thread, and 409 `thread_busy` while the run that holds that checkpoint is still running. A native LangGraph bridge entry's thread run can be
rolled back (cancel `?action=rollback`, `multitaskStrategy: "rollback"`) while it executes its first attempt here:
its process restores the thread's checkpoints first, then Studio deletes the run (409 when the run ended, is not
executing, or the process did not confirm). Other bridge entries refuse rollback. A native LangGraph entry advertising
both `checkpointReplay: "idle-root-sdk-v1"` and **`stateEdit: "native-update-only-v1"`** (the Python adapter with
its owned SQLite saver) additionally supports `POST /studio/v1/threads/:id/state` with `values`, optional
`asNode` (the **native** node name), and optional `checkpointId` (a Studio checkpoint on this thread with a
root `state.bridge.sdkCheckpoint` mapping). Replay alone does not declare update-only semantics.
Without a checkpoint, Studio reads the current native root head under thread admission and selects its mapping;
an unmapped or unreadable head is refused with `409 invalid_run`, never silently edited from a stale mapping.
An explicit checkpoint still permits a deliberate historical edit. This calls native `update_state` only:
**no graph nodes run**. The `201` result's succeeded run, state and subsequent `GET /threads/:id/state` carry
the new native checkpoint identity, edited values and native `next`; its plan has `willRun: []`.
A later ordinary turn continues that edit once, under the Python adapter's continuation rules.
On a thread with no run yet, the same request writes the thread's first native checkpoint (native `update_state`
on a fresh thread) and `asNode` is required: without it the answer is `422 as_node_required`, and a
`checkpointId` is `422 checkpoint_not_found`. A bridge thread with native state that Studio never recorded is
refused with `409 invalid_run`. A thread with no run has no checkpoint to name, hence that 422. On a bridge thread that has
runs, a `checkpointId` none of them recorded answers `404 checkpoint_not_found`, as the state read does; one a run recorded
without a mapped native root checkpoint stays `422 checkpoint_not_found`. `seedBridgeThread(state, threadId, supersteps)` (in `src/fork/bridge-thread-state.ts`)
seeds an empty thread with LangGraph `threads.create` supersteps (at most 256 supersteps of 1 to 128 updates each) in the bridge's own
checkpointer: no node runs and no Omega run is recorded. A seed the bridge refuses or rolls back leaves no bridge
checkpoints; on an uncertain outcome Studio deletes the bridge thread and says whether that deletion was confirmed.

State-edit operations are durably marked. Continue of an interrupted edit recovers its recorded native commit
from root history without a second `update_state`; when no durable commit identity is known or history cannot
confirm it, Continue returns a clear `409 invalid_run` rather than replaying the mutation. Recovery searches at
most 100 native root checkpoints. Thread admission includes starts, forks, deletion, resume and Continue.
Resume of an older waiting run after a state edit refuses without consuming that wait. A pre-execution child
busy refusal also preserves the original waiting record. A busy thread returns `409 thread_busy`, and invalid
native values/nodes return `422 invalid_request`; these confirmed no-write attempts remain in the audit run
list but do not replace GET thread state. Unknown failures are not treated as no-write refusals.
Bridges without the explicit state-edit capability and Omega Agents retain their existing refusals. Omega
workflow state writes still create a paused fork as before; bridge state writes are not a general bridge fork API.

`POST /studio/v1/runs/:id/fork` (`src/fork/`) starts a NEW run on the run's thread from one of its checkpoints and never
changes the run it came from (its JSON reads the same before and after). With no `patch` it is a replay: the steps
after the checkpoint (after a step, waiting or failed; not where the run finished) run again. With a `patch` (RFC 6902
`replace`, `add` or `remove`, a JSON Pointer inside ONE node's output) it is a fork: only nodes that finished in that
step of an after-step checkpoint can be edited, and core's planner (`planWorkflowFork`) routes again with the runner's
own rules, so what runs next is what the edited output selects (the router fixture: `route`'s `/content` set to
`{"route":"slow"}` runs `slow, final` where a replay runs `fast, final`). The new run keeps only the decisions of
approval, wait and handoff gates that finished at or before the checkpoint: a replay of an approved run from its
waiting checkpoint pauses at the approval again. Refusals name the step or node to use: an earlier step (`422
patch_out_of_scope`), an approval or wait output (`422 patch_forbidden_node_kind`), a pointer that does not resolve, a
child workflow's node or checkpoint (`422 fork_child_level`: forks start at the parent level), a checkpoint relying on
a node that no longer exists (`409 checkpoint_not_forkable`, "Can't fork: node `fast` no longer exists"), and a changed
declaration without "Run with the current code" (`409 drift_not_acknowledged`; with `acknowledgeDrift` the new run
executes the current code). Drift compares declarations only (see Drift): a change inside a function, such as what a
function model answers or a constant it reads, is not seen, and the new run executes the code as it is now with no
warning, as every fork and replay does. A `__proto__` anywhere in a pointer is refused (`422 patch_invalid_pointer`).
`?dryRun=1` answers the plan (what runs first now and before, what can still run and what no longer can, the decisions
kept and asked again, the drift, and what a fork cannot rewind: sandbox files, outside services, memory,
model sampling) and creates nothing, with no receipt; a fork or replay writes a `run.fork` or `run.replay` receipt and
honours `Idempotency-Key`. The new run is seeded with the steps and checkpoints it inherits, so a crash mid-fork
Continues like any run. Its lineage (`src/lineage/`: relation, parent run and checkpoint, root, nodes edited and
inherited, reason) is on `GET /studio/v1/runs/:id` and each thread run names its parent (`parentRunId`, `relation`).
`POST /studio/v1/threads/:id/copy` copies a thread and every run on it under new ids (core's record through the run
store, then Studio's index row, events, recorded graph, link and lineage in one transaction), renaming every original
run and thread id inside them and copying no claim or owner, so a write to either thread leaves the other's runs as they
were; each run's local trace is copied too, renamed the same way; refused while a run of the thread executes.

A fork or replay may name `preset` (a setting's version, `{ id, version? }`, or `null` for the agents as written):
"Rerun from this step" with other settings (`src/fork/fork-settings.ts`). The new run drops the metadata the server
wrote for the parent's setting and runs with the named one, resolved against the entry as it is now (a setting that no
longer fits is refused before anything starts); the plan then carries `settings` (`preset`, `was`, and `changedNodeIds`:
the agent nodes that run again with settings other than the ones they had). Steps before the checkpoint are reused and
call no model; the dry run calls none either.

Bridge entries opt into checkpoint forks per entry with `checkpointReplay: "idle-root-sdk-v1"`.
Only a Studio checkpoint carrying a matching root `state.bridge.sdkCheckpoint` can be used: its native
`checkpointId` (not the Studio checkpoint id) is sent to bridge replay, creating a new run on the **same**
thread. Edited forks of bridge entries are not supported yet: any nonempty `patch` is refused with
`409 checkpoint_not_forkable` before transport admission or run creation. An omitted or empty patch replays
without edits. Validated runtime context and configurable settings follow the replay, and each new root SDK
checkpoint is mapped for subsequent replay. The SDK, not the one-node Omega envelope, owns native routing
and reducers; the preview lists only the recorded immediate frontier, not predicted downstream nodes or
code drift. Replay `busy` and `unsupported` refusals are respectively
`409 thread_busy` and `409 checkpoint_not_forkable`, without creating a run. Missing SDK identity and
bridges without this capability remain `409 checkpoint_not_forkable`; Omega Agent sessions remain
append-only. `Prefer: respond-async` returns the new run id once the child accepts HTTP 200, without waiting
for an execution frame. The recognized derived replay and state-edit capabilities are excluded from
resume/Continue workflow identity, so a capability-only upgrade does not invalidate waiting runs;
structural graph changes and unknown capability versions still refuse. Bridge state-write-and-pause (`POST /threads/:id/state`) is
not enabled by this fork support.

## A node's own code (`source-edit`)

`GET /studio/v1/entries/:id/nodes/:node/source` (`src/source-edit/`) answers the project file holding a node's own code
and where in it that code is: a tool step's tool or an agent step's agent (`toolStep("check", checkOrder, …)` leads to
`checkOrder`'s declaration, in the entry's module or in the file it imports by a relative path, one hop, resolved as
omega dev's loaders resolve it: `./tools.ts`, `./tools.js` written for `tools.ts`, `./tools` with each source extension,
`./lib` as `lib/index.ts`), else the step's own call (also for an import of a file that is not code, such as
`./data.json`), else the whole module with `range: null`. It is found by reading the files (`scan.ts`, `locate.ts`),
never by running or importing them, and the browser never names a path. `PUT` on the same path writes the whole file
back only while the file still has the `baseHash` it was read with (`409 source_changed` otherwise; Studio's check and
write of one file take turns, so two saves read at one hash are one save and one `409`), atomically (a
`.tmp` file beside it, which the watcher ignores, flushed, the mode kept, then renamed over the file); omega dev's
watcher reloads the worker on the rename, as on any save. `POST …/source/undo` with the file's current hash puts back
what Studio's last write replaced, only while the file is still exactly that write (an edit made since in your editor
is never overwritten); what undo can restore lives for this omega dev's life only. A save may leave code that does not
parse, and the entry then stops loading (no graph): Studio remembers, for this omega dev's life, each node's kind and the
exact place of its code in every version of a file it read or wrote, kept by the hash of that file and of the entry's
module (`memory.ts`, `node-file.ts`; a save that replaced only the node's code moves the place exactly). So a read after
such a save still answers the node's own tool or agent (never the step's call instead), a fix can be saved from there,
and undo goes to the file the node's last save went to, needing neither the graph nor code that parses; a place is used
only for exactly the bytes Studio saw (an edit made since in your editor gives the scanner's answer). An entry that does
not load and whose step Studio never saw is `404 not_found` saying so. A read-only file (no write bit) is read but never
written over, by a save or an undo (`422 source_not_editable`, in words). A file written with CRLF line endings only
keeps them: a save's LF line breaks (an editor gives them so) are written as CRLF. The guard (`guard.ts`) opens only
JavaScript or TypeScript files of at most 1 MB inside the project folder, compared by real path, with no symbolic link
anywhere below the project folder (none is followed, even one pointing back inside), no hard link (a second name may
be a file outside the project), and never under `node_modules`, `.git`, `.hg`, `.svn` or `.omega` (`403
source_outside_project` names the reason, and a file outside the project by its file name only). A file-system failure
is said the same way, naming the file by its path in the project and never by where it is on this machine: a module
that is gone (omega dev reloading it) is `404 not_found`, one that cannot be read or written (a folder without write
permission, a full disk) `422 source_not_editable` with the reason in words. These routes answer only on omega
dev with its worker (the `source-edit` capability; `409 source_edit_unavailable` elsewhere), only to a request from
this machine, and only to Studio's own page: an `Origin` other than the server's own is refused even when
`--allow-origin` allows it for other routes. Each write leaves a receipt ("Saved a change to a step's code"). Studio
writes source only here, when you press Save on a diff you reviewed; "keep this setting as a code change" (OD-8) is
still a copy, never a write.

## The page

`GET /` (and `/index.html`) serves the page `@omega/studio-ui` builds into its `dist/app` (`routes/ui-assets.ts`), with a fresh nonce on every response in its `Content-Security-Policy` (`default-src 'none'`; scripts only with the nonce, styles from this origin or with the nonce, requests only to this origin) and `Cache-Control: no-cache`. `GET /assets/{file}` serves the page's content-hashed script and style files, `immutable`; only files the build's `asset-manifest.json` lists are served, and no path is ever joined from the URL. When the page was not built, `/` answers `503` saying how to build it, and the API still works. The standalone CLI bundle carries the page as `studio-ui-app` beside its own files.

## Runs and events

- `POST /studio/v1/runs` (and a thread's runs) wait for the run by default: `200` returns the run as it stopped (succeeded, failed, waiting or paused).
- `Prefer: respond-early` (opt-in, on `POST /runs`, a thread's runs, `POST /runs/:id/rerun` and the chat writes) sends a waiting start's response head as soon as the run exists (at its first event, or once it is accepted `queued`), before the body that is sent when the run stops: `Location` and `Content-Location: /studio/v1/runs/{id}` name the run, `Studio-Thread-Id` names its thread (absent for a stateless run), and `studio-receipt-id` names the start's receipt, which is written under that id when the run stops, so it keeps the run's final status. The head is the only one: its status is `200` and the body that follows is the run as it ended, chunked, with no `Content-Length`. If the run cannot be answered after the head (a server error while it waits, such as `worker_exited` when omega dev stops), the body is a `StudioRunStartFailure`, `{ "status": 503, "error": { "code", "message", "details"? } }`, with the status the start answers without the opt-in, and that start leaves no receipt. LangGraph's clients read the run from these headers while the run goes on (`on_run_created`); `@omega/sdk` and `omega_client` send the opt-in on every waiting start. Without it a waiting start answers once, when the run stops, with the status of how it went (`503 worker_exited`, `500`), as before. A background start (`Prefer: respond-async`, which wins when both are sent), a stream start, a replay and a refusal answer once. `GET /runs/:id/join` takes it too: with it the join sends its `200` head at once (no `Location` or receipt, a join starts nothing) and the run when it stops executing, and a failure after the head is the same `StudioRunStartFailure` body with the connection left open; without it the join answers once, when the run stops. The cancel route does not take it, nor do continue, resume, fork, replay and the interrupt resolve routes: they answer once, when the run stops.
- `Prefer: respond-async` returns `202` after the runner's first actual event, with `status: "running"`, `endedAt: null` and the stable run `id`; `GET /runs/:id/join` waits for it.
- `GET /studio/v1/runs/:id` returns an active projection while execution or persistence is in progress, then the stored record. Persistence errors return `run_failed`, never an apparently successful stale record; the run itself is no longer `running` (its index row is `interrupted` at its last checkpoint, so `GET /runs` lists it that way and Continue finishes it, or `cancelled` when a cancel had decided its result).
- `GET /studio/v1/runs/:id/stream` replays the run's logged events and then live ones without a gap (see Streams above). Ids are the seqs the events were logged with, contiguous across a Continue.
- Reads observe this server's run transitions while awaiting the store. If a continuation starts and finishes during a read, the stale snapshot is discarded and read again; selecting an active projection or emitting stored replay is then synchronous. This boundary assumes the store itself supplies consistent reads; it does not coordinate activity in other Studio processes.
- Public run, accepted and active payloads omit core's internal resume claim, which lives at the stored record's top-level `metadata.workflowRunClaim`. The omission does not affect user data that uses the same key name. With [Studio content capture off](../../docs/public-docs/reference/cli/dev.md#studio-content-capture-off), the display and API mask uses reviewer decisions from all runs linked to the thread, including retries and sibling branches. It applies to run and step outputs and served request history, among the [content-lane projections](#calls-the-content-lane-and-the-local-trace). Neither projection rewrites the stored run record or changes execution input.
- `studio.end` is sent only after the final record is saved. It names the status the run stopped with. `studio.error` signals failed finalization or interrupted observation. Disconnects remove subscribers; a subscriber exceeding 1 MB of buffered frames is disconnected without blocking the runner. A single oversized frame also closes that stream; GET remains available.

## Seed runs for development (dev only)

To give the run list, `GET /studio/v1/runs/analytics` and the Monitor several days of data on a local dev store, build the
package and run its `dev:seed` script against the store's SQLite file while `omega dev` is stopped:

```sh
pnpm --filter @omega/studio build
OMEGA_STUDIO_DEV_SEED=1 pnpm --filter @omega/studio dev:seed --store .omega/studio/studio.sqlite --days 5 --runs 50
```

- It writes 50 runs (`--runs`, 1 to 5000) spread over the 5 days (`--days`, 1 to 90) before `--until` (an ISO instant;
  default: the current time), each with its own chosen start and end time. A relative `--store` is taken from the
  directory you started pnpm in.
- The runs cycle through the entries `triage`, `refunds` and `summarize` (`--entries a,b,c`). Every sixth run fails and
  every seventeenth is cancelled.
- Each run makes one or two model calls to `vertex:gemini-3.5-flash`, `vertex-maas:zai-org/glm-5-maas` (both priced by
  the built-in price table) and `seed:unpriced-local` (no price, so its calls count as unpriced with reason `no-price`).
- Part of the runs carry feedback scores under the keys `quality` (1 to 5), `helpful` (true or false) and `accuracy`
  (0 to 1).
- It writes through the store's own seams, as an executed run does: the run index (start, then settle), the run event
  log (step events and `studio.model.called` events priced by the store's `prices.json` and the built-in prices), the
  run's entry link and the feedback store. Run totals and analytics read the seeded runs like any other run.
- It refuses to run unless `OMEGA_STUDIO_DEV_SEED=1` is set, and refuses a run store URL (`postgres://…`), an
  in-memory store and a shell with `OMEGA_STUDIO_RUN_STORE_URL` set: it writes only a local dev store.
- It is a script of this package, not an `omega` command, so `omega --help` and `omega help --all` do not list it.
- Source: `src/dev/seed-runs.ts`, `scripts/dev-seed-runs.mjs`; test: `src/dev/seed-runs.test.ts`.

## Thread history

`GET /studio/v1/threads/:id/history` returns checkpoints newest first, with the newest run's checkpoints first. `limit` is 1–200 (default 20). For example, request `?limit=5`, then `?before=<returned-before>&limit=5` for the next page. `before` selects the strictly older tail across the thread's runs, excluding the named checkpoint, before applying the limit; the response's `before` is null when no more items remain.

An unknown checkpoint or one belonging to another thread or a stateless run returns `404 checkpoint_not_found`; a missing thread remains `404 thread_not_found`. Empty/invalid values, repeated parameters and unknown parameters return `400 invalid_request` with `details.field`. History has no offset paging. Each item's `metadata` holds `source` (`"input"` at superstep -1, `"loop"` otherwise), `step` and `run_id`, plus the top-level keys of the metadata its run was started with, recorded once at the run's start so a resume does not change them (keys starting with `studio`, and `workflowApprovals`, `workflowResumes`, `workflowRunClaim` and `threadState`, are left out). `metadata` is a URL-encoded JSON object that every item's metadata must match key by key, applied before `before` and `limit`; `checkpoint` starts the page at that checkpoint, inclusive. A `metadata` object nested deeper than 64 levels, `before` together with `checkpoint`, and `metadata` or `checkpoint` on a thread of a LangGraph bridge entry, or one with a LangGraph bridge run, return `400 invalid_request`. Run checkpoint history retains its existing error contract.

## Create and stream a run

`POST /studio/v1/runs/stream` (`createRunStream`) and `POST /studio/v1/threads/{threadId}/runs/stream` (`createThreadRunStream`) take exactly the ordinary create-run bodies, including multitask, delay, durability and disconnect policies. They start in the background as with `Prefer: respond-async`, then return `200 text/event-stream` using the existing GET stream's framing, stored sequence ids, replay marker and `studio.end`. `Location: /studio/v1/runs/{id}` identifies the run; `studio-receipt-id` identifies its one start receipt. An `Idempotency-Key` replay streams the same run and reuses that receipt.

```sh
curl -N "$STUDIO_URL/studio/v1/runs/stream?streamMode=values,updates" \
  -H "Authorization: Bearer $STUDIO_TOKEN" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-turn-1' -d '{"entry":"greet","input":"Ada"}'
```

Modes and `subgraphs` are query parameters, not body fields; `Last-Event-ID` has the same sequence-cursor meaning as GET stream. Invalid bodies, modes or cursors are refused as JSON before starting. Existing admission refusals remain JSON (`400`, `404`, `409`, `413`, `422`, `503`), including stop/drain gating. Serving authorization is unchanged: stateless creation requires `runs:create`, thread creation `threads:create_run` with the path thread's ownership context, not stream permission.

The start receipt is durable before SSE opens, including concurrent replays; retrying after a receipt-write failure repairs the missing receipt without creating another run. Creation admission ends before stream observation, so a delayed stream does not block deployment stop. Unlike an ordinary background start, this POST counts as a follower throughout creation: `onDisconnect: cancel` also observes a client lost before SSE headers or before the run receives its id.

## Stream modes and run policies

`POST /studio/v1/runs/cancel` accepts `{ "runIds": ["run-a", "run-b"] }` (1–100 distinct nonblank ids) or `{ "threadId": "thread-a", "status": "pending" }` (`pending`: queued, `running`: executing, `all`: both). Either form may add `"action": "rollback"` (default `interrupt`, like per-run cancel). Unknown fields and invalid selectors return `400 invalid_request` with `details.path`; all ids are looked up before any cancellation (`404` if unknown). The `200` body is `{ "cancelled": [...], "skipped": [...] }`, each in request order (thread form: newest first). Ended runs are skipped, including with rollback. Identifiers must be well-formed Unicode. Oversized bodies return `413`; cancellation deadlines return `503`. Each successful cancellation appends a run/thread-linked `run.cancel` receipt (`operationId: cancelRuns`); the receipt header names the last success, and earlier receipts survive a later failure. Skipped runs write no receipt. Other cancellation errors propagate; cancellation itself is not a transaction. In serve, every id is authorized as its own cancel, or the thread as `listThreadRuns`, before any body is forwarded.

- `GET /studio/v1/runs/:id/stream?streamMode=values,updates` (repeat it or separate with commas; `subgraphs=false` leaves nested graphs out) reads the run in modes (`src/stream/modes/`). Each stored event becomes zero or more frames whose SSE event is the mode and whose data is `{ mode, runId, seq, ns, data }`; only the last frame made from one event carries that event's seq as its id, so a reconnect resumes after the whole event. Frames are made from the run's durable event log as it executed, never from the finished record: `values` is the state each checkpoint persisted, `updates` the one node that finished, `messages` each streamed model piece with its `nodeId`, `custom` what the graph's code sent with `emitStudioCustom(name, data)`, `tasks` node starts, retries and results with their attempt, `checkpoints` each checkpoint with its state, `debug` all of those, and `events` every stored event as it is. `ns` is `[]` for the run's own graph and names the steps that lead to a nested graph (`["research", "deep"]`); it is null on `custom` frames.
- `GET /studio/v1/threads/:id/stream` takes the same `streamMode` and `subgraphs`; without a mode it sends raw run envelopes. Use `<runId>:<seq>` in `Last-Event-ID`. The stream sends stored frames, `studio.replayed` with the replay cursor in `data.lastEventId`, then live frames and per-run `studio.end` notices, including notices for replayed runs. `untilIdle=true` closes after replay and the last followed run. `untilIdle=afterLive` keeps an empty or history-only stream open for live work, then closes when the followed runs finish. `untilIdle=false` (default) stays open across runs. `cancelOnDisconnect=true` cancels runs still executing when the client leaves. Invalid lifetime options return `400 invalid_request`.
- If Studio ends a run mode stream or a thread stream because it cannot read or project the conversation, it sends a terminal `studio.error`. That server-side close does not cancel a run set to cancel on disconnect.
- The local content lane: core's events and traces keep model text lengths only. Studio wraps the runtime's model-stream callback so the stored copy of each delta event also carries its `modelStream.text`; Studio keeps that text in the dev store and serves it in its display streams. `contentLane: false` (`omega dev --content-lane=off`) attaches no streamed model text, and those `messages` frames carry `text: null`. Manifest env values of at least 8 characters (four for inline LangGraph values) are redacted across the pieces of one model answer before they are stored or sent; this streaming mask applies to the stored display text (`modelStream.text`). Execution state is separate from display redaction: for later Chat turns, the model receives history built from raw saved reply output, not stored lane text. With capture off, Studio applies the [thread-wide reviewer-instruction mask](#calls-the-content-lane-and-the-local-trace) to live and replayed run and thread streams, including on reconnect. A delta's text stops where a value could be starting (or a whole one would cross), and the rest waits for the next delta. What is still held is the possible start of a value, so only an answer that `completed` without a failure releases it, redacted, as the `modelStream.text` of that event (one more `messages` frame). An answer that `failed` releases nothing and sends text again only after a retraction or when a new answer starts (core fails the call either way), and a `retracted` draft (a live `modelRouter` route that broke part-way, or an answer a verifier refuted) drops what it held, so a value a model was cut off in the middle of reaches no client in part. A retraction is one `messages` frame with `retracted: true` and no text: drop the earlier pieces of that `callId` and `turn`. Joined that way, the pieces equal the step's output as the run view shows it.
- A run request (`POST /studio/v1/runs`, a thread's runs, and `POST /runs/:id/rerun`) may set `multitaskStrategy` for a thread with a run executing or queued: `reject` (`409 thread_busy`), `enqueue` (it waits until no run of the thread runs or waits ahead of it), `interrupt` (the busy run is cancelled and kept) or `rollback` (cancelled and deleted); without one the new run runs beside the busy one. `onDisconnect: cancel` cancels the run when the last client following it (a request waiting for it, whether the one that started it, a Continue or a resume, from the run's first event; and every stream of it, raw or in modes) goes away before it ends; a run nobody has followed yet is never cancelled for that, and `continue` (the default) lets it finish. `afterSeconds` (whole seconds, an integer >= 0; 0 is no delay; a non-integer or negative is refused with `400 invalid_run` naming `afterSeconds`; no one-day cap, only a 100-year sanity ceiling, `STUDIO_MAX_AFTER_SECONDS`, so the start stays a valid four-digit-year ISO date) keeps the run `queued` until then. `durability: exit` saves checkpoints only when the run stops: while it executes, the run's stored events keep only a checkpoint's id (`checkpointId`, `checkpointSaved: false`, no `checkpoint`), followers in this server still see each checkpoint as it happens, and when the run stops its stored events get their checkpoints in the same transaction as the run index. A run cut off mid-way (the process killed) therefore has no checkpoint anywhere on disk: it shows `interrupted` with no checkpoints, its `values` stream and `GET /checkpoints` are empty, and Continue refuses it with `409` and `details.checkpointsSaved: 0`; `sync` (the default) saves each as it happens. `maxConcurrentRuns` (`omega dev --max-concurrent-runs`) makes runs beyond it wait `queued`, in the order they were accepted. A queued run is listed, streamed (from its first event once it starts), joined and cancelled like any run; queued runs whose server stopped are adopted by the next server on the same store, at its start and by the sweep that repeats while a server runs, and start there (`queuedRunsOnRestart`, default `resume`; `omega dev --queued-runs-on-restart <resume|cancel>`). The takeover is one compare-and-set on the old owner (a managed revision's queue only after its lease expired), so of several servers sharing the store exactly one adopts a run; the run keeps its id, thread link, input and policy, waits under the new server's `--max-concurrent-runs`, its thread's order and its `afterSeconds` time (a time already past starts at once), and runs in the order the runs were accepted. A per-request `traceParent` was never stored, so an adopted run has none. A queued run a user cancelled, or one that has started, is never adopted. With `queuedRunsOnRestart: "cancel"`, for an experiment row (its in-process loop is gone) and for a run whose entry no longer loads, the next start cancels the run instead. A delayed (`afterSeconds`) run cancelled that way, before its start, says why: its view's `policy` has `cancellationReason: "studio_restart_before_start"` and `cancellationMessage: "Cancelled because Studio restarted before the delayed start"`, and the page shows that sentence on the cancelled turn. A queued run with no delay (waiting for its thread or a run slot) cancelled that way says so too: `cancellationReason: "studio_restart_queued"` and `cancellationMessage: "Cancelled because the server restarted before this run started."`. No run is cancelled by that sweep without a reason; a run a user cancels has none. The run view reports its `policy`.
- `POST /studio/v1/runs/:id/cancel?action=rollback` cancels the run, deletes it with its checkpoints and leaves a tombstone: a read of it answers `404` with `details.rolledBack: true`, and it leaves its thread's runs and history. `action=interrupt` (the default) keeps everything.
- `POST /studio/v1/runs/:id/rerun` ("Run again", the answer's "Run this turn again") makes a version of the run, not a separate turn. For a Studio-built chat turn, it uses chat retry on the original thread to rebuild history from that thread's runs. Other runs replay the stored input on the original entry and thread, or stateless if there is no thread. The original run stays inspectable. The new run names it twice: `policy.rerunOf`, and its lineage (`relation: "replay"`, `parentCheckpointId` and `parentStep` null: every step is its own), written once its run-index row exists (its first event, or its queued row), so a thread's runs list it under the run it repeats. A node the runner retried reports its `attempts` in the run's steps. Re-running from one of a run's checkpoints is replay, not this.
- `GET /studio/v1/runs/{id}?include=request` adds a `request` to the run view (the default view has none: request metadata is not published beside a run). It holds what the run was started with: `metadata`, the caller's metadata as the first start sent it (a resume does not change it) without the keys the server owns (`studio*`, `omega:*`, `workflowApprovals`, `workflowResumes`, `workflowRunClaim`, `threadState`; the projection a thread's history shows), and `input`, the workflow input. It is absent for a run whose record has neither (`src/threads/run-views.ts`, `readRunRequest`). The LangGraph wire reads it for a run object's `metadata` and `kwargs`.
- "Run again" on a run under a run preset repeats it under the same preset version (named by id and version, whichever version is active now), and on a run of the entry as written repeats it as written, whatever the entry's default preset is now; a run of an experiment's row repeats as a run of its own. The metadata the server wrote for them (`studioPreset`, `configurable` on an entry that declares node fields, `studioExperiment`) is left out of the repeat's request; its start writes the preset's again (`src/presets/rerun.ts`). A preset created again under a deleted id is another preset: every preset has an `incarnation` the server makes at create (random, kept by versions, renames and moves, not chosen by a client; a store from before it gets one per preset when it opens), and a run records the one it used (`studioPreset.incarnation`, read as `presetIncarnation` on the run view). "Run again", a resume, a continue, an experiment's rows, the call-try start, an A2A task and an MCP answer check it in one place (`src/presets/incarnation.ts`, `presetIncarnationMatches`): when the preset now behind the id has another incarnation the answer is `409 preset_replaced` with no preset fields (an A2A task reads as unknown, an MCP answer as an invalid request state). A run recorded before incarnations has none, so it is refused when the preset behind its id was created after the run started. A request's `preset` may carry `incarnation` to say which preset it read.

## Task trees

- An entry of kind `tree` is a closure a project module declares with `defineStudioEntry({ kind: "tree", run })` (from `@omega/studio-protocol`) and lists in `omega.studio.json` with `"kind": "tree"` and the `inputSchema` its form uses (`src/tree/`). Studio runs it as a workflow it makes, `input -> tree -> result`, whose `tree` step calls the `omega_task_tree` tool, so threads, runs, cancel, Run again, the durable log and every stream work for it as for any workflow. `run(input, { runTree, signal })` gets the run's input (a JSON object) and returns a `TreeResult`; the step's output is the finished tree (`StudioTreeResult`: every node of `TreeResult.nodes` with its parent, status, attempts, last evidence and last verdict).
- `runTree(goal, options)` is core's `runVerifiedTaskTree` with Studio watching (`src/tree/watch.ts`): it adds an `onEvent` (the caller's still gets every event), observes the solve, certify, decompose and reorganize ports, and decides nothing. Each tree event is sent at once to the run's `custom` stream as `omega.tree` (`StudioTreeEvent`): the event's task as core reports it (`parentId`, `depth`, `status`, `verdict`, `attempt`), the certificate's evidence and the output it checked, and every other task that changed since the previous event without an event of its own (children a decomposition planned, tasks a discovery pruned or revised). Studio adds `solve` (an attempt started) and `end`. The events are in the run's durable log, so `?streamMode=custom` replays them after a restart with the same seqs, and folding them (`foldStudioTree`) gives exactly `TreeResult.nodes`. A cancel ends a tree run at once (the runner stops waiting for the tree step); the tree itself stops at its next solve, certify or decompose, and nothing it sends after the cancel is logged. Evidence longer than 8,000 characters (`STUDIO_TREE_MAX_EVIDENCE`) is left out of its event, never cut, and `evidenceLeftOut` gives its length: Studio replaces a manifest env value only where it appears whole, so a cut through one would send its first characters. The tree step's output keeps the evidence whole.

## Societies

- An entry of kind `society` is a closure a project module declares with `defineStudioEntry({ kind: "society", run })` (from `@omega/studio-protocol`) and lists in `omega.studio.json` with `"kind": "society"` (`src/society/`). Studio runs it as a workflow it makes, `input -> society -> result`, whose `society` step calls the `omega_society` tool, so threads, runs, cancel, Run again, the durable log and every stream work for it as for any workflow. `run(input, { runSociety, signal })` gets the run's input (a JSON object) and returns a `SocietyTreeResult`; the step's output says how it ended (`StudioSocietyResult`: the root node, whether it succeeded and why, the merged artifact, the number of events and the metrics).
- `runSociety(charter, candidates, policy, options)` is core's `runSocietyTree` with Studio watching (`src/society/watch.ts`): it adds a journal (the caller's own journal, `onEvent` and `onNodeDiagnostic` still get theirs), wraps the role bidding model (every bid passes back unchanged) and passes the run's signal; it decides nothing. Every journaled event goes to the run's `custom` stream as `omega.society` at once, as core recorded it (`sequence` contiguous from 0); around them go `start` (the root goal and every candidate), each `bid`, each node's roster once its members settle (`formed`, from the `agent.society.formed` record of the runtime's own result) and `end`. They are in the run's durable log, so `?streamMode=custom` replays them after a restart. Event metadata over 16 KiB (`STUDIO_SOCIETY_MAX_METADATA`) is left out of its frame, never cut, and `metadataLeftOut` gives its size. A cancel stops the society at its next member task.

## Handoffs

- `GET /studio/v1/entries/{entryId}/handoffs` (`src/handoffs/`) projects the routes an entry's agent specs declare, on every request: for each agent node of the entry's own graph, every agent named in its `handoffs` or in one of its `handoffPolicies` is a route to each node running that agent, locked when the policy says `requireApproval: true`; a target the graph does not run is listed under `elsewhere`. It also gives the agents as declared (instructions, model, tools, allowed handoffs) and the workflow edges into agent nodes. Info lists the `handoffs` capability.
- While a run executes, every `agent.task.delegated` its own graph records (the runner writes these only to the app's trace sink) is stored in the run's durable log as a Studio event of kind `studio.handoff` (`src/handoffs/delegation-tap.ts`, installed with the other attempt taps; it shows in the `events` and `debug` stream modes, and never in `custom`, which stays the graph's own data): the task id, the edge, both parties, the objective and the approval requirements. A nested graph's delegations stay out. `foldStudioHandoffs` puts each on its route once per task id.

## Durable runs

The thread stream sends `studio.replayed` after writing the stored frames. Its `lastEventId` is the replay cursor. If reading the conversation for `values` fails, the stream reports `studio.error` and closes instead of sending a partial conversation as complete.

Give `startStudioServer` a `devStore` (`StudioDevStore.open({ location })`, which `omega dev` keeps at `.omega/studio/studio.sqlite`) and no run is lost. One SQLite file holds core's run records (a `SqliteWorkflowRunStore`, or the store a caller composes in) beside Studio's own tables, which never go inside a core record:

- The run index: one row per run with Studio's status, the process and attempt that own it, and the run as of its last checkpoint. Statuses are core's `succeeded`, `failed` and `waiting`, plus Studio's `running`, `paused` (stopped at a breakpoint; the core record says `waiting`), `interrupted` and `cancelled`.
- The event log: every runner event, appended with the next contiguous seq before any subscriber sees it. SSE ids are those seqs.

Every `workflow.checkpointed` event is written to the index when it happens. At startup (and on reads), a `running` run whose owner process is gone (or whose server in this process closed) is marked `interrupted`, keeping its exact last checkpoint id. Owner writes are fenced by the attempt that owns the run, so an attempt that was taken over writes nothing more. Without a `devStore`, the server keeps the index and log in memory beside the given `store`.

`GET /studio/v1/runs` lists every run newest first (indexed, core-only and legacy), with `status`, `lastCheckpointId` and `traceId`. A row's `traceId` is the one `GET /studio/v1/runs/:id` reports: a run executing in this process gives its live attempt's trace (a resume can mint a new one), any other run the trace of the source its view reads (index row, core record or legacy file); a queued run's is empty. Thread run lists carry it too. `GET /studio/v1/runs/:id` adds `lastCheckpointId`, `pause` for a paused run and `interruptedAt` for an interrupted one. An in-flight or interrupted run replays the event log (which also holds events after its last checkpoint); a settled run replays its record's events, which for runs Studio made are the same events with the same ids.

Both `GET /studio/v1/runs` and `GET /studio/v1/threads/{threadId}/runs` accept `status` (one or comma-separated `running,succeeded,failed,waiting,paused,interrupted,cancelled,queued`), `limit` (integer 1–1000; omitted means all) and `offset` (nonnegative safe integer, default 0). `GET /studio/v1/runs` also accepts `traceId` (1–256 characters): only the run whose trace id equals it is listed (normally 0 or 1 runs; a run executing a resume also matches its live attempt's trace), and it combines with `status` and paging; the thread list refuses `traceId`. Authorization scope is applied before status filtering and paging; order stays newest first. The response is `{ runs, total, nextOffset }`: `total` counts matching authorized runs before paging, and `nextOffset` is null at the end, including an empty page. Invalid values or unknown query keys return `400 invalid_request` with `details.field` naming the parameter. For example, `GET /studio/v1/runs?status=failed,interrupted&limit=20&offset=0` lists the first page to investigate; use its `nextOffset` for the next request.

`POST /studio/v1/runs/:id/continue` (`200`, or `202` with `Prefer: respond-async`) finishes an `interrupted` or `paused` run from its last checkpoint under the same run id. The body may name the `checkpointId` the caller saw (refused with `409` once the run moved on) and replace the run's `breakpoints`; input and metadata cannot change. The claim is one conditional update in the dev store, so of two concurrent Continues exactly one is accepted and the other gets `409 invalid_run`. A run whose core record is `waiting` (a breakpoint pause, or a resume cut off mid-run) also takes core's claim, or recovers the one its dead attempt held; a run waiting for an approval or reply is refused with a pointer to resume. With a fixture `app`, the continuation runs through `app.resumeWorkflow`, so workflow-carried tools and guardrails apply in a fresh process. Work after the last checkpoint runs again: Continue does not promise exactly-once side effects. If the worker exited before the approval attempt logged its first event, see [recover a stranded workflow approval claim](../../docs/public-docs/help/known-issues.md#a-worker-exit-can-strand-a-workflow-approval-claim). For an execution ID mismatch, see [approval dispatch execution ID does not match](../../docs/public-docs/help/known-issues.md#approval-dispatch-execution-id-does-not-match).

A run request accepts `breakpoints: { before?: nodeId[], after?: nodeId[] }`. For top-level steps in a native workflow, use `before` on an entry node to pause before it runs, or `after` on a terminal node to pause after its output is checkpointed. If no nodes remain, Continue finishes from that checkpoint without running the terminal node again. On a native workflow, an unknown node in a start or Continue request is refused with `400 invalid_breakpoint` and `details.reason: "breakpoint_unknown_node"` before anything runs. A paused run never shows as an approval; Resume and Continue keep the workflow's breakpoints.

A LangGraph bridge entry that describes its native graph pauses at that graph's own nodes: its breakpoints become LangGraph's per-run `interrupt_before` / `interrupt_after`, are checked against the described nodes (an unknown node, `__start__` or `__end__` is `422 breakpoint_unknown_node`; more than 256 names or a name over 120 characters is `400 invalid_breakpoint`) and are kept across Continue. Omega Agents runs, and bridge entries that describe no graph, have no steps Studio can pause. Nonempty breakpoint settings return `422 breakpoint_unknown_node` before a run is started or queued, a live setting is stored, or a Continue is claimed. Clearing is always accepted on a run that has not ended. If an older server stored unsupported breakpoints, Resume or Continue removes them, logs the run ID and dropped node IDs once, and proceeds.

Runs in a legacy JSON store (`legacyRuns`, which `omega dev` reads from `.omega/studio-runs.json`) are listed and served with `origin: "legacy"`; the file is never written. Resuming or continuing one first copies its record into the dev store.

`DELETE /studio/v1/runs/:id` returns `200 { "deleted": "<runId>" }` and a write receipt for a
`succeeded`, `failed`, `cancelled` or `interrupted` run. It removes the local record, checkpoints,
index, events, policies, notices, evaluations and thread link atomically; the thread and its other runs stay.
Queued, running, waiting and paused runs return `409 run_not_deletable` with `details.status`; cancel first.
Unknown runs return `404 not_found`. External/legacy records (including persisted `metadata.importedFrom` provenance)
that Studio cannot erase return 409, never false success. Append-only Omega Agent/bridge turns also return 409;
delete their whole thread instead. A chat reply with valid dependent chat turns or a pending native Chat send returns 409.
Pending sends reserve ancestry in SQLite across servers/processes sharing the store, until persisted or failed; dead owners do not block new sends or deletion.
Pending interrupts are withdrawn on committed deletion; new and previously synced withdrawals remain replayable with their original event ids.
Scoped withdrawals and deletion receipts use the surviving thread's current authorization stamps, never stale ownership.
Deletion remains available while the deployment is stopped. In serve mode, `runs:delete` policies receive the
run's persisted thread ownership context. Keyed deletes retain private thread provenance for 24 hours so retries
can recheck current ownership before replaying; this provenance never authorizes run reads or missing threads.
`Idempotency-Key` validation returns 400; keys starting with `p.v1.` are reserved for omega serve's per-user keys. Reuse for another request returns 422. If an earlier-format reservation exists, reconcile the earlier request; its row remains unchanged and expires after its normal 24 hours. Authorization is never bypassed.
Deleting a run commits its sealed receipt and exact response with the deletion. Studio attempts delivery after commit and recovers pending receipts on Studio start and before ordinary writes, not whenever a writable dev store is opened. A retry neither duplicates a receipt nor completes a replaced or expired key. If a pending row is malformed or disagrees with the recorded deletion, its keyed retry reports that repair is required. Other deletions can still recover, and that row does not fail an unrelated write that already took effect. Temporary storage failures remain retryable; recovery does not prevent an emergency stop from taking effect. While a pending receipt cannot be delivered, every other write, including cancel, bulk cancel, rollback and resume, is refused before it takes any effect, so nothing commits without its receipt. During an audit outage a waiting run (an Omega Agents run included) therefore has no usable control except the emergency stop. A stop whose receipt could not be written is still in effect; the next stop or resume writes that receipt once. The dev store is trusted local storage: these checks detect inconsistent records, not a coherent rewrite of the database. Keep dev stores with the same base name in separate directories so each has its own audit file.
Shared session/tenant runtime memories are not run-owned and remain;
the deleted run's memory endpoint returns 404. For example, send `DELETE /studio/v1/runs/run_123` with the normal bearer token.

## Generative UI (langgraph.json `ui`)

A LangGraph Python project that names components in `langgraph.json` (`"ui": { "agent": "./src/agent/ui.tsx" }`, optionally `ui_config`) gets them built when the project loads. Each `ui` key is a graph id; the file's default export maps component names to React components. esbuild bundles the file with Studio's frame runtime into one script, and a CSS import is injected by that script. `react` and `react-dom` imports resolve to the copy Studio carries, so a project needs no React of its own. The bundle is cached by content hash. A file that fails to build is listed as a UI build error that names it; the entry still loads.

- `GET /studio/v1/entries/{entryId}/ui` lists the entry's bundles (`name`, `file`, `hash`) and build errors. It is read with the same access as the entry itself.
- `GET /studio/v1/entries/{entryId}/ui/{name}.js` and `.css` serve a bundle: `Cache-Control: public, max-age=31536000, immutable`, an ETag from the hash, and `X-Content-Type-Options: nosniff`.
- `GET /studio/v1/ui-frame` is the one document that runs components. It is static, holds no project data and needs no token, because a frame loads by navigation and cannot send a header. Its policy is `default-src 'none'; connect-src 'none'; frame-ancestors 'self'` with a script hash and `'unsafe-eval'` for the bundle code that the page posts into it.
- Stream mode `ui` carries each `{ "type": "ui" }` or `{ "type": "remove-ui" }` item that the graph writes to the `custom` stream, in order, beside the unchanged `custom` frame.

Components are untrusted code. The page runs each in an iframe with `sandbox="allow-scripts"` (no `allow-same-origin`), so it has no Studio token, cookies or API access and runs in no Studio origin. The page fetches the bundle with its own credentials and posts the code into the frame; each frame load starts with a handshake: the page posts a hello with a fresh random nonce (128 bits) and posts nothing else to the frame before its `omega-ui:ready` reply, from that frame's own window, echoes the nonce. Every later message in either direction carries the nonce, and the frame bootstrap runs the bundle only when the load message carries it. If the frame loads a second document, the page posts nothing more to it and shows the failure placeholder. The frame answers with typed messages (`omega-ui:size`, `omega-ui:event`, `omega-ui:error`) that are checked against a fixed schema. Props pushed with push_ui_message are sent to the component frame as they are; do not put secrets in them.

A LangGraph.js project that sets `ui` is refused by name, as before.

## Waiting runs

`POST /studio/v1/runs/:id/resume` requires the current waiting `checkpointId`. The preferred body adds `approval: { nodeId, approved, reason }`; the server resolves the node's approval id and the gate's configured reason from core's current waiting request, never from browser-supplied graph configuration. Legacy synchronous callers may supply one matching `metadata.workflowApprovals` or `metadata.workflowResumes` decision. Sync continuation returns `200`; async continuation returns `202`.

A reject (`approved: false`) needs the decision's own `reason`, as on the interrupts route. Without one, or with a blank one, the resume is refused with `422 invalid_decision` (`details.field: "reason"`) and the run keeps waiting; a reject in the legacy `workflowApprovals` bag needs one the same way. The reason, trimmed, is passed to the workflow and kept on the `run.resume` receipt (`detail.decision`, `detail.reason`) and on the interrupt the resume resolves. An approve may carry one too.

Initial runs refuse the reserved top-level metadata keys `workflowApprovals`, `workflowResumes` and `workflowRunClaim`, and resumes refuse `metadata.workflowRunClaim`, each with `400 invalid_run` naming the field; nothing is stored or executed. The same names nested deeper in metadata or inside input are accepted as user data. Resumes preserve original input, identity, budgets and unrelated metadata. Extra unrelated metadata may be added but cannot replace original values. Forged, stale, multi-decision and duplicate requests are refused.

Resumption uses core claims and continuation records and requires a callable store method implementing atomic `saveIf`; otherwise `info.capabilities` omits `resume` and `continue`, and resume refuses with `409`. Workflow compatibility uses canonical JSON: object key insertion order does not matter, but changed values and array order do. This does not promise exactly-once external side effects. A continuation save failure retains its claim for explicit recovery rather than allowing a retry to repeat those side effects: a resume of it is refused, and the run shows `interrupted`, so only an explicit Continue (which recovers that claim) runs it again from its last checkpoint, which may repeat what ran after that checkpoint.

Claim conflicts return `409 invalid_run`. A claim-storage exception returns `503 storage_unavailable` with `details: { retryable: true, operation: "claim", outcome: "unknown" }`. Retrying is protected by the atomic claim check, not a guarantee of progress: if the failed write committed before throwing, its retained claim needs explicit store recovery. Studio never executes or automatically releases a claim with an unknown commit outcome.

## Guardrails

Studio's runner shares core's carried-guardrail preparation with `OmegaApp.runWorkflow` and workflow evals. Original `agent(...).spec` references supplied as runner agents or inline graph agents retain their executable checks, including on resume with a fresh runtime. Explicit runtime checks on plain specs remain effective. Functions are not serialized into stored JSON; reload the original workflow module (or explicitly register runtime checks) when resuming after a restart.

Deterministic regressions cover metadata-only waits, canonical compatibility, claim failures and recovery boundaries, payload projection, deferred GET/SSE interleavings, and secret-check refusals before any model invocation. They use local scripted models, not live-provider evidence.

## Shutdown limits

`close()` is shared/idempotent, requests cooperative cancellation, waits up to two seconds for runner/store settlement, and bounds HTTP connection cleanup and replica lease release to two seconds each. Interrupted results are failed, with an explicit warning that non-cooperative external work may still finish; they are not claimed as cancelled. A process that dies without closing (killed, crashed), or a close that misses its deadline, leaves its runs to show as `interrupted` on the next start. New deployment stop and resume calls are refused and control timers are stopped at shutdown entry. A settlement timeout or persistence error rejects close instead of claiming complete cleanup. Arbitrary JavaScript and already-started custom-store operations cannot be forcibly stopped. The CLI awaits Promise-returning store cleanup on a completed server shutdown and exposes cleanup errors through both `close()` and `wait`; after an incomplete shutdown it leaves the possibly-in-use store undisposed and reports the failure.

## The project change stream

`GET /studio/v1/changes/stream` tells a client every change to a run's status, a thread and what waits for a
person, for every run of the project, whoever made it: this server's page, another tab, the API, a script, or
another `omega dev` on the same store file. It sends the whole project once (`studio.snapshot`: each run's status
as `GET /runs/{runId}` reports it, with its attempt, last checkpoint and whether a tool call of it waits; every
thread as `GET /threads` reports it; the pending interrupts as `GET /interrupts` lists them), then
`studio.replayed`, then one `studio.changes` frame per change, each to be applied whole (`changes.ts` in the
protocol has the pure diff and apply). Frame ids are `<epoch>:<seq>`; a reconnect gets a fresh snapshot instead of a
replay. The server notices a change at once when an attempt starts or ends in it or an interrupt changes, within
100 ms from a signature of the store's light columns (any other writer, another process included), and marks a run
whose owner process died interrupted within about a second (a check every second, then the next 100 ms look;
`src/changes/`). It is an `api` route: the token, Host and
Origin checks apply as on every other stream. The Studio page reads every status it shows from this stream.

## Decisions, receipts and live breakpoints

Every pause that waits on a person has one interrupt row in the dev store (`studio_interrupts`): an approval
node's decision, a wait node's answer, or a breakpoint the run paused at. `GET /studio/v1/interrupts` is the
waiting list across runs (`?status=pending|resolved|withdrawn|all`, `runId`, `threadId`), and
`GET /studio/v1/interrupts/stream` sends `interrupt.created`, `interrupt.resolved` and `interrupt.withdrawn` from a
durable, replayable sequence. Rows are kept true to the runs after every write, on every list read, and every
half second while a stream is open; a run that executes or was interrupted keeps its rows as they are.

`POST /studio/v1/interrupts/:id/resolve {decision, reason?, answer?}` decides one: `approve`/`reject` an approval
(a reject without a reason is `422 invalid_decision`), `answer` a wait (checked against the wait node's
`config.answerSchema`; a mismatch is `422 invalid_answer` whose `details.problems` name each path, `$.plan`),
`continue` a breakpoint. The row is claimed with one conditional UPDATE under the receipt id the decision
reserves, so of two concurrent decisions exactly one wins and the other gets `409 interrupt_already_resolved` with
`details.receiptId` of the winner. Decisions on one run apply one after another, each at the checkpoint the run
waits at by then; the receipt is written only once the run has taken the decision. `Idempotency-Key` makes a
replay answer with the same receipt and decide nothing again. `POST /runs/:id/resume` (W1b) still accepts an
approval or a legacy control bag; a control bag value with `arguments` or `response` is refused (`409 invalid_run`):
edited input and an instruction go through the interrupts route. The decision is receipted, and the interrupt it
decides is marked resolved by that receipt.

An approval also takes `{decision: "approve", edits}` when its step declares `config.inputSchema` (edits that break it
are `422 invalid_tool_arguments`; a step without one refuses edits with `422 invalid_decision`), and
`{decision: "respond", response}`: decline with a non-blank instruction (`422 invalid_decision` when blank or sent with
`edits`). The control bag value becomes `{approved: true, arguments}` or `{approved: false, response}` (with the
decision's `reason` when it has one), which the step reads as its edited `input` or its `response`; who decided is the
receipt actor, and the value carries no `approvedBy`. Studio checks a step's explicit `config.allowedDecisions` before
validating edits or an instruction. The interrupt's `decisions` mirrors the normalized `allowedDecisions`:
`approve` for the original input, `edit` for changed input (submitted as `{decision: "approve", edits}`), and `reject`.
Duplicates and unknown entries are ignored; unsupported actions are omitted, and a value that is not a list allows
nothing. A policy that lists `reject` does not grant `respond`. The receipt detail records `edits`, or `response` and
`deliveredAs: "workflow_step_output"`; the resolution records `edits` or `response`. Edits and respond apply only to
the run's own top-level approval step: a
handoff gate, an approval inside a subworkflow or map step, and an approval that lists exact harness calls
(`input.requests[].callId`) take approve or reject (`422 invalid_decision`, `details.allowed`). Respond also needs a
step without an explicit policy that reads the decline (`required: false`, or a conditional edge out of it).
Plain approve and reject write the same `true` or `{approved, reason}` value as before.

`/studio/v1/approvals` shows the same rows as one record for every surface (`ApprovalRecordV1`, `src/approvals/`).
`GET /studio/v1/approvals` lists them oldest first with the `pending` count (`?status=pending|resolved|withdrawn|expired|all`,
`runId`, `threadId`, `kind`, `limit` from 1 to 200 with 50 by default, and the `cursor` a page's `next` names);
`GET /studio/v1/approvals/:id` reads one; `GET /studio/v1/approvals/stream` is the interrupt stream with each event as
`approval.requested`, `approval.resolved` or `approval.withdrawn`, under the same event ids. `POST /studio/v1/approvals/:id/decide
{decision, reason?, edits?, response?, answer?}` decides one through the same path as resolve (the claim, the receipt,
`Idempotency-Key`, `Prefer: respond-async`): `approve`, `deny` (a reason is required: `422 invalid_decision` with
`details.refusal.code` `APPROVAL_REASON_REQUIRED`), `edit` (the keys merge over the call's arguments), `respond` (a tool
call is answered in words and does not run; the model receives the text and the run goes on), `answer` and `continue`.
On the interrupts route the same `respond` is a tool call's `reject` with `response`. The same decision again answers
`200` with `duplicate: true`; a different one is `409 approval_already_decided` (`APPROVAL_ALREADY_DECIDED`). Under
`omega serve`, an approval step whose `config.approvers` lists identities or emails takes a decision only from one of
them (the serve auth user's identity or email, or the `user:<id>` actor), on every decision route: anyone else gets
`403 approval_not_allowed` (`APPROVAL_NOT_ALLOWED`), and a value that is not a non-empty list of strings refuses
everyone. A record names the decider by the serve auth user's display name (else email) while the server that took the
decision runs; serve stores no part of that user, so the receipt, an `Idempotency-Key` replay and a read after a restart
name the actor (`user:alice` reads as `alice`).

Every write (`POST`, `PUT`, `PATCH`, `DELETE` under `/studio/v1`) leaves one receipt, named in the
`studio-receipt-id` header: runs started, cancelled, continued or resumed, decisions, threads created, renamed or
deleted, breakpoints set. Writes without their own key honour `Idempotency-Key` too (a replay returns the first
answer and its receipt). Receipts are stored through core's `SqliteOmegaAuditLogStore` in its own file beside the
dev store (`.omega/studio/studio-audit.sqlite`). That store keeps no hash chain of its own at this base, so each
receipt carries Studio's chain (`seq`, `segment`, `previousHash`, `hash` = sha256 over its canonical JSON) inside the
entry's authorization metadata, and the authorization repeats the receipt's id, hash, action, actor, time and summary
(it must be exactly the authorization Studio writes for that receipt). The file also keeps the chain's head
(`studio_receipt_head`: how many rows it holds and the newest receipt's hash), written by a trigger in the same
transaction as each append, so rows removed from the end are caught as well as rows removed from the middle.

`GET /studio/v1/receipts` lists the stored receipts newest first, one per stored row, read from the file each time
(`total` counts every stored row, as verify's `length` does). Each carries `rowId`, the id of the row it was read
from (the audit log's entry id, unique per row; not part of the receipt or its hash), and the audit trail keys its
rows by it. So the audit trail shows what the file holds now: a receipt deleted while `omega dev` runs is gone from
the list at once, as after a restart, and verify reports the gap; a receipt id copied onto another row hides neither
row. `POST /studio/v1/receipts/verify` re-reads every stored row in storage order, and the head.

The chain is unkeyed: sha256 in a local file that the person running `omega dev` can write. It gives tamper
detection, not attribution. A receipt rewritten with its hash recomputed looks exactly like an edited link in the
receipt after it, so verify never says which side of a break changed. The rules are frozen so that no untampered
receipt is ever named:

- A receipt is named (`scope: "receipt"`, `hash_mismatch` or `envelope_mismatch`) only when its own record fails its
  check. The audit trail marks that row, by its id and the hash its stored row carries (null when it carries none).
  The list reads the same stored rows, so a receipt named after an edit to its own hash or id, while `omega dev`
  runs or after a restart, is listed with that id and hash and marked. Nothing is marked by its position: a row's
  own number can be forged, and a mark by position could land on an untampered receipt.
- Anything else is one chain-level break per segment (`scope: "chain"`, `unreadable`, `out_of_order`,
  `previous_hash_mismatch` or `head_mismatch`). This covers a row removed, duplicated, reordered or unreadable, a
  number or link that does not follow, a receipt rewritten consistently, or a head that disagrees. The break sits
  at the link that fails: "The receipt chain breaks between #k and #k+1: one of these was edited, or receipts were
  removed or reordered". When the stored head shows the break, ", or the chain's stored head was edited" is added,
  and a break before #1 says "at its start". The break names neither receipt. The audit trail marks none, and while
  the chain does not verify it shows no receipt as checked, on either side of any break.
- Where the next receipt goes comes from the last check of the stored chain (when the file is first read, at every
  verify, and before an append whenever the stored end is not where Studio left it), never from a receipt's own
  fields. After a chain-level break the next receipt starts a new segment (`segment` 2, `previousHash` null, and
  `opens` recording where the chain broke) at a number above every one the rows, the head or this process record,
  so no two stored receipts share a number and the break stays on record: verify does not say `ok` again.
- Studio keeps receipting after any edit of its head table or trigger. When the file is opened and before every
  append, both are put back if anything dropped or replaced them, including after a verify that found a break. They
  are found by name in any case: SQLite names are case-insensitive, so a table, view or index named
  `Studio_Receipt_Head` holds the head table's name and is replaced too. Any other trigger on the log or the head
  table is dropped, since the file is Studio's alone: one that refuses inserts, or one that freezes the head so that
  every write would look like a break and start a new segment. A head put back empty starts a new segment, as a
  missing head does. A dropped or replaced trigger is restored before the next write, so the chain does not break.

What it does not do: anyone who can write the file can rewrite the rows and the head together, and that verifies.
Deleting every row and the head while `omega dev` is stopped also verifies, as an empty chain. Nothing short of a
key held outside the file can tell those apart from a genuine chain, or say who edited it. A middle row made
unreadable while `omega dev` runs (the row count and the newest hash unchanged) is found at the next verify. Receipts
written before that stay in the broken segment, unmarked, and the next write after that verify
starts a new segment. Verify reads each row's audit record, not its `recorded_at` or entry id. A file with rows and
no head (its head deleted or dropped, or written before the head existed) is a chain-level break that says the head
may have been edited, until the next write starts a new segment and writes the head again. When the head and the
newest rows went together while `omega dev` was stopped, nothing records their numbers, so the new segment's
numbers start after the rows that are left. A receipt is appended after its write has acted, so a receipt that
cannot be written at all fails that request with 500 after the write happened. Causes are a read-only or full disk,
or a schema edit outside what Studio repairs (below). `POST /runs/:id/resume` still writes control bags (above), so
`resolve` is not yet the only writer of them.

The threat model: receipts are tamper-evident against edits to receipt rows and to the stored head, and Studio stays
usable after them. They are not a security boundary against a local user who can change the file's SQLite schema.
Studio repairs only its head table, its trigger and other triggers on its two tables (above); any other schema edit
is out of scope, documented rather than fixed. For example, the log table dropped while `omega dev` runs (`DROP
TABLE omega_audit_log`): verify and the list answer 500 (`no such table`), so the audit trail says "Something went
wrong", and every write still happens but answers 500 and leaves no receipt, until a restart. Core then creates the
table again, empty, verify reports a break at the chain's start that may be an edit of the head, and the next write
starts a new segment. The same holds for an index, constraint or collation added to the log table that makes its
inserts fail, or the table rebuilt in another shape.

`PUT /studio/v1/runs/:id/breakpoints {before?, after?}` replaces a run's breakpoints. Every attempt reads them
through a function core calls at each step boundary (the worker reads them again with every event it sends), so a
live run pauses at them from its next step on and a paused or interrupted run takes them to its Continue. An
unknown node returns `422 breakpoint_unknown_node`. An empty replacement clears the settings on any known run
that has not ended. Once the run has ended, even a clear returns `409` (the run already ended). Changing
breakpoints does not rewind an existing run. The fixture's `approval-pair`
and `wait-answer` entries exercise all of this (no model; `settle_order` is a fixture tool).

## Annotation queues

An annotation queue is a named list of stored runs for people to review (protocol `studio-annotation-queue/1`; LangSmith's
annotation queues). `POST /studio/v1/annotation-queues` makes one (`name`, optional `description`, `instructions` and up to 20
`feedbackKeys`; a duplicate name is 409 `queue_exists`); `GET /studio/v1/annotation-queues` and `GET .../{queueId}` read them with
their `counts` of `pending` and `done` items; `DELETE .../{queueId}` is refused with 409 `queue_not_empty` while items are pending
unless `?force=true`. `POST .../{queueId}/items` adds 1 to 100 run ids and answers `{ added, skipped }`, where a skipped run is
`not_found` or `already_queued`; `GET .../{queueId}/items?status=pending|done` pages the items newest first.

`POST .../{queueId}/next` holds the oldest pending item no one else holds for the caller for 30 minutes (asking again while holding one
renews it) and answers it with the run summary the run list returns, or 204 with no body when nothing is pending. `POST
.../{queueId}/items/{itemId}/review` writes each of 1 to 20 feedback items to the run through the run feedback store, with the same
bounds, source rule and per-run limit as `POST /studio/v1/runs/{runId}/feedback`, and marks the item done, all together or not at all:
an invalid feedback item is 422 and leaves the item pending. A live claim held by someone else is 409 `item_claimed`. `DELETE
.../{queueId}/items/{itemId}` takes an item out; the run and its feedback stay. Deleting a run removes its queue items.

Every write is receipted and takes an `Idempotency-Key`. Under omega serve a write needs a caller the server can name (403
`actor_required` otherwise). The operations are `annotationQueues:read`, `annotationQueues:write` and (deleting a queue)
`annotationQueues:delete` in the auth table. A handler keyed `annotationQueues:delete` decides a queue's delete on its own; without one,
the `annotationQueues:write` handler decides it. A LangGraph `auth.path` policy decides it in the same order, its `annotationQueues` `write` handler
before the resource, any-resource and global handlers. A caller whose runs decision carries a filter sees only runs inside it. An out-of-scope
run is `not_found` when added, its items are skipped in lists and claims, a review or removal of its item is 404 `item_not_found`, and
the queue's `counts` are `null`.

Queues are stamped and scoped like presets and tracing projects. `createAnnotationQueue` is one of the stamping operations, so the
allow's `metadata` is stored with the queue (`studio_annotation_queues.stamp_json`, added to an existing store on open), and a create
whose allow carries a `filter` that the stamp does not satisfy is refused 403 before anything is created. A caller whose queue allow
carries a `filter` lists only the queues stamped into it. A get, delete or item route on another scope's queue, or on a queue written
before stamping, answers 404 `queue_not_found` exactly as an unknown id does. A scoped delete removes a queue only when every item in
it, pending or done, belongs to a run inside the caller's scope; with `?force=true` or without, any other case answers the same fixed
409 `queue_not_empty`, which reveals no count and no scope, and removes nothing. An unscoped caller is unchanged.

## Tool calls that wait for a person

An entry module's `app` export may be a function of Studio's runtime hooks instead of an app:
`export function app(studio) { return createOmega({ ..., approveTool: studio.approveTool }); }`. Studio calls it
once when it loads the entry (in the worker under `omega dev`). The runtime then asks Studio's `approveTool` about
every tool call that needs approval (a `destructive` tool, or one whose approval policy or risk asks), and Studio
asks the person using it: the call becomes an interrupt of kind `tool` (`src/tool-approvals/`) whose `input` is the
model's arguments and whose `tool` names the tool, its call id, its argument schema and its `read-only` / `writes` /
`destructive` tag. It counts as waiting, shows in the waiting list, and is decided exactly once through
`POST /studio/v1/interrupts/:id/resolve` like every other pause: `approve`, optionally with `edits` (the arguments as
edited; checked against the tool's schema, `422 invalid_tool_arguments` names each path, and the runtime checks them
again before the call runs), or `reject` with a reason the model is told, or `respond` with a `response` the model reads as the call's result
(the call does not run; the receipt detail has `deliveredAs: "tool_result"`). An approve with changed edits and a
respond tell Core the receipt actor as `reviewerId`; a plain approve or reject tells it `local`. The edit check includes the runtime's own
(core's `validateAgainstSchema`), so an edit the runtime would refuse (`maxLength`, `maximum`, `oneOf`, ...) is a
`422` before anything is recorded. The receipt and the resolution record the edits. A tool whose approval policy lists
`allowedDecisions` (`annotations.approval.allowedDecisions`) exposes the same normalized list in `decisions`.
Studio refuses actions outside the list with `422 invalid_decision` before checking the payload or recording a
receipt. `edit` is a distinct action submitted as `{decision: "approve", edits}`; `reject` does not grant `respond`.
While the call waits the run stays `running` (the page shows it as Waiting for you).

The bridge is not durable. The call waits inside its attempt (over IPC from the worker); when the attempt ends with
the call undecided (it was cancelled, or the worker died and the run is `interrupted`) its row is `withdrawn`, a late
decision gets `409`, and Continue runs the step again, which asks again under a new row: nothing runs before a
decision. Stopping `omega dev` gracefully (Ctrl+C, SIGTERM) while a call waits interrupts the run the same way (a
run executing at a stop keeps its honest `failed` state). An app built outside Studio (a plain `createOmega` instance) keeps its own `approveTool`; without one,
calls that need approval are refused, as anywhere. Tool steps of the graph are not gated by Studio in this version.

Every tool call a step makes is in the run's event stream under its call id (`src/calls/step-hooks.ts`, through
core's workflow step hooks): `studio.tool.started`, `studio.tool.progress` for each update a tool step's tool reports
with core's `reportToolProgress`, and `studio.tool.finished` with `ok`, `error` and `durationMs`. A model's calls
inside an agent step report start and finish. A call that asked first and was approved keeps who approved it and why
in its own record (`approval: { reviewerId, reason }` on its `studio.tool.started`, run state kept on either content
lane): the person's actor, or `studio-tests` in a test's run; the step view and the story say it in words ("Approved by
the tests", "Approved by you"). The fixture's `support-tools` entry (a function model that calls the
destructive `write_file`, a read-only `export_report` that reports progress, and `sync_crm`, which fails when the
input sets `failSync`) exercises all of this; it writes into `OMEGA_STUDIO_FIXTURE_OUT` and counts writes in
`writes.log` there.

## Calls, the content lane and the local trace

Every model call an agent step makes is in the run's stream as `studio.model.called` (`src/calls/model-calls.ts`):
the model, the turn, when it was sent and how long it took, the tokens it reported (`usage: null` when it reported
none, and thinking as `reasoningTokens`), its `costUsd` as Studio priced it when it recorded the call (the tokens times
its model's price then; `null` when the model has no price or the call reported too few counts), the tools it asked
for, and its `content`: the prompt and the reply.
The prompt of a later turn is the transcript the runtime committed before it; a step's first prompt is the agent's
instructions and the step's input (`promptSource: "step-input"`: recalled memory or skills are not in it). A
streaming model's text goes out as it arrives in `studio.model.delta` events (a few tokens at a time). Tool call
events carry the call's `arguments` and `result`, and a call the model planned that never ran (rejected, refused) is
finished with `ran: false` and why. `GET /studio/v1/runs/:id/calls?nodeId=` folds one node's calls in order (a call
waiting for a person shows as `waiting`); the page's Calls tab reads it.

Prices, totals and model keys (`src/prices/`, `src/summary/`, `src/keys/`). The price table is core's built-in prices
plus the rows you set (`GET /studio/v1/prices`, `PUT` and `DELETE /studio/v1/prices/{model}`), kept in
`.omega/studio/prices.json`; a row you set wins, and a file that is not valid JSON is never overwritten.
`GET /studio/v1/runs/{runId}/totals` gives a run's numbers: wall time split exactly into agent time, time a person
took and idle time; model and tool calls; tokens; cost over the priced calls, with the models left unpriced and why;
and the step rows they add up from. The `GET /studio/v1/model-keys` route lists the providers Studio knows, by variable name
only. The `POST /studio/v1/model-keys` route checks a key and sets its provider's session environment variable.
The `DELETE /studio/v1/model-keys/{provider}` route restores the earlier variable. The `GET /studio/v1/entries/{entryId}/model-need` route says whether an entry's model has a key here. `/info` advertises `prices`, `run-totals`, `model-keys` and `model-key-status`; `omega serve` answers the two reads (`model-key-status`) but not the key writes.

See [Studio content capture off](../../docs/public-docs/reference/cli/dev.md#studio-content-capture-off) for the `omega dev` command, the later-turn API check, and the IDs to give the Studio operator if text shows.

The local content lane (`src/content-lane/`) keeps call content (prompts, model text, tool arguments and results) in
`.omega/studio` by default. With `omega dev --content-lane=off` (`contentLane: "off"`), Studio omits call content before the
call events are recorded or streamed: calls are still listed, with `content: null` and without arguments or text deltas.
Studio still saves execution state for Continue and later decisions. That recovery state is separate from displayed run
and step outputs, recorded Studio events, and trace exports. `omega serve` takes no content lane option: its server
records on the local lane.

With capture off, Studio masks literal copies of reviewer instructions from any run in the display and API views of
all runs linked to the thread, including retries and sibling branches. An unlinked run uses its own recorded decisions.
The mask covers Chat transcripts; run and join views, including step outputs and request history; run and thread state,
checkpoints and thread history; thread values, `extract` and `select`; live and replayed run and thread events; Calls,
traces, trace trees and run and thread totals; interrupt and receipt projections and replays, including interrupts on the
project change stream; and previews and creation of dataset rows from a run step. Local capture shows the text it recorded
without applying this mask.

The read-time mask applies to SQLite and Postgres run stores without rewriting stored run records, events or traces. Studio
also masks known notes as it records new compact events and traces with capture off. The mask matches literal text, not
paraphrases. Plain thread lists and search without a state projection do not carry run bodies or excerpts. Separate memory or
store data, experiment or evaluator records, and already serialized webhook bodies are outside this mask. An older thread copy
made with local capture can use surviving source records for review decisions. It cannot mask a note whose decision is absent
from both the copy and those records.

Display masking does not scrub execution state. The workflow or model receives the original instruction and an approved tool or
workflow receives the edited values. The mask does not cover edited argument values copied into output, tool results or replies.
Later Chat turns send raw stored reply history to the model. [Check the mask on a later Chat turn](../../docs/public-docs/reference/cli/dev.md#check-the-reviewer-note-mask-on-a-later-chat-turn), or see [Studio content capture off](../../docs/public-docs/reference/cli/dev.md#studio-content-capture-off) to keep an earlier reply out of a later turn's model input.

In off-lane API JSON, interrupt resolutions and receipts use `reviewer note withheld` for masked approval reasons and Respond instructions.
Masked edited values use the same JSON placeholder under their argument names, and such a receipt carries `editsWithheld: true`.
See [Studio content capture off](../../docs/public-docs/reference/cli/dev.md#studio-content-capture-off) for the separate labels shown in the Studio UI.
An edit carries the whole argument object, so when the projection has the reviewed arguments
(the interrupt's `input`), only a key whose value differs is masked: an interrupt resolution keeps an untouched key's value, and a
receipt leaves it out (`withholdDecisionNotes` / `withholdReceiptNotes` in `src/content-lane/review-decision-view.ts`). New off-lane
receipts seal the placeholders. A receipt sealed under local capture still holds its original values, and chain verification checks
the stored receipt even when the API masks its notes on read.

`GET /studio/v1/runs/{runId}` and its join response include `askCalls` when the run has finished
`ask_agent` or `ask_agent_result` calls, even while its agent step is still active. Each row has `callId`,
`toolName` and the structured `ask` outcome. The local lane includes the bounded `result`, including the refusal
message and `refusalSummary` for a policy refusal. The off lane omits `result`.

Terminal collection closes the open ask and adds `collectedBy.status` to that ask and its matching step and
checkpoint tool results. The original ask's status records what the send returned; `collectedBy.status` records
whether collection answered, failed or timed out.

The inspection outcome also names a retained child run, including when an ask timed out before the child replied.
While a sending call is in progress, `pendingAsks` lists the call ID and its child run and agent IDs if Studio
has a matching child record. The projection does not edit the execution log or checkpoint state in storage.

Each run also has a local trace (`src/calls/local-trace.ts`). Core's `FileTraceSink` writes its `TraceEvent`s to
`traces/<runId>.json` beside the store. The local trace omits prompts and model text but can contain diagnostic error text. With capture off, Studio masks known reviewer notes in new trace events and in served trace views; it does not scrub stored files. Each event names its Studio attempt.
Plain Continue, resume, and decisions that resume the same checkpoint start another attempt under the same workflow run ID.
A native decision with `update` or `goto` starts a new run. See
[Ask handle scope and restarts](../../docs/public-docs/reference/ask-agent-tools.md#ask-handle-scope-and-restarts)
for which authenticated caller can collect a handle after each action.

`GET /studio/v1/runs/:id/trace` reads the events as spans, with the run's `traceId` as its view reports it.
The page's ⋯ menu shows them as Trace. The trace reports the run's current state,
and a process that dies records no end, so the spans are settled against the run's status (`src/calls/trace-liveness.ts`):
the run's span says the run's status, as its header does; a step or call still open says `running` only while the run
runs it, and `interrupted` when its attempt stopped first; a wait says `waiting` only while the run can still be
waiting at it, then `waited`. A trace file whose run is gone is removed when Studio starts on the local SQLite run store; with a Postgres run store the
startup sweep is skipped and the file stays.

`GET /studio/v1/runs/{runId}/trace-tree` (`src/calls/trace-tree.ts`, capability `trace`) answers the turn as one tree:
each execution of a step with its input, output and error, the model and tool calls made inside it (model, tokens,
latency, cost priced or why not, and on the local content lane prompts, replies, arguments and results), and each wait
for a person, each with its start, its offset from the turn's start and its duration. Its header numbers and each
step's tokens and cost are the run totals', because both fold the run's events through one path that says which step
made a call (`src/summary/call-steps.ts`): the step open for its node, and for a call made inside a child workflow
(a `workflow` or `map` step's, at any depth) the step of the turn that ran the child, known from the child's stored
start (`studio.subgraph`). A step is never made up for a call; a call no step of the turn made sits at the turn's
level and counts in the run only.

An app agent's `ask_agent` can start a separate runtime run. Serve keeps that run under its actual `run_…` ID.
Read it with `GET /studio/v1/runs/{runId}` or the same run's `/calls?nodeId=<asked-agent-id>`, `/trace`,
`/trace-tree`, and `/totals` routes. Those reads describe only the asked agent's calls.

Token counts include only calls that report usage: `reportedCalls: 0` means no report, while a reported count can be
zero. If model calls ran with no token reports, Studio shows `cost unknown (no call reported tokens)`; see
[Check a run with unknown cost](../../docs/public-docs/reference/cli/trace.md#check-a-run-with-unknown-cost).
A failed provider request has a model row with `"status": "failed"` and no recorded response, on either content lane.

An `ask_agent_result` tree node can carry `collection: { callId, agentName, afterMs? }` naming the original
`ask_agent` call in the same run or an earlier turn of the same thread, workflow, and session. `afterMs`, when recorded, measures from the original call's start to the collecting answer.
This field does not include the ask handle; it is absent when the original ask could not be matched. See
[Follow a collection in a trace tree](../../docs/public-docs/reference/cli/trace.md#follow-a-collection-in-a-trace-tree).

The run, spans, and trace tree include the `askedBy` backlink. The asking run's `askedRuns` list links the child to
the sending `ask_agent` call. It reflects a terminal collection in the same or a later turn without changing the
send's own outcome.

A sending call in `/calls` or `/trace-tree` can carry a separate `askedRunId` link, such as `"askedRunId": "run_archivist"`
for a returned handle without a run ID. While a send is in flight, the row carries `askedRunId` and `askedAgentId`
if a retained child can be matched. The forward link reads `running`, and the row has no returned `ask` outcome.

In `GET /studio/v1/threads/{threadId}/chat`, the sending call's `ask.runId` can carry that same retained run ID even
if the ask timed out and a later call collected it. Chat takes the link from the record of the original ask, not
from the collector's result.

An asked run can send another ask after the root run settles. The nested run links to its immediate asking run
and shares the root run's access and retention rules.

For example, if `ask-1` in `workflow_run_concierge` starts `run_archivist`, the child view includes:

```json
{"askedBy":{"runId":"workflow_run_concierge","callId":"ask-1","agentId":"concierge","agentName":"Concierge"}}
```

Ask evidence is read-only, is kept and deleted with the asking run, and uses its scope and masks. It is not a
thread turn or a separate checkpoint. On the `off` content lane the calls retain timing and reported usage
without prompts, replies, arguments or results. Each asking run can keep up to 256 asked runs, including descendants.

Try this call (`src/call-try/`, capability `call-try`, local content lane only): `GET
/studio/v1/runs/{runId}/calls/{callId}/try` answers what the turn ran a recorded model call with (its model, and the
temperature and tools of the setting the turn ran with, else the agent's own) and that setting, reading only; `POST`
on the same path sends that one call again, with any changed model, temperature, messages or tools, through the
entry's own providers (in the worker under `omega dev`; an agent entry's are its module app's runtime's), and answers
the reply priced from the price table now and what changed. It makes no run, adds no event to the run and runs no tool
(a tool call the reply asks for is listed with its arguments); a write receipt records that nothing was applied. A call
made inside a child workflow is refused (409): its agent is declared in the child's graph.

## Run share links

A finished run (succeeded, failed or cancelled) can be shared as a public, read-only link. `POST /studio/v1/runs/{runId}/share` (optional body `{ "expiresInDays": 1..90 }`, default 30) freezes a redacted snapshot of the run's trace tree and answers 201 with the one-time `token` and `url`. The `url` is the shareable page path, `/studio/v1/shared/{token}`, with no scheme or host: join it with the origin of the page you are on or the server address you use, and give that full link to the reader. A browser that opens it sees a readable page. The token is 256 random bits and only its SHA-256 hash is stored, so it cannot be read back: `GET /studio/v1/runs/{runId}/share` and `GET /studio/v1/runs/{runId}/shares` answer without a token and with `url: null`.

- A run with a live share answers 409 `share_exists` unless you pass `?rotate=true`, which revokes the old link and issues a new one. A run that is still going answers 409 `run_not_terminal`.
- `DELETE /studio/v1/runs/{runId}/share` revokes at once; deleting or erasing the run or its thread revokes too.
- `GET /studio/v1/shared/{token}` is the only unauthenticated Studio route, and it has two answers. A browser (an `Accept` that names `text/html` and not `application/json`) gets a read-only HTML page rendered on the server: the run's question, its answer and its steps in plain words, when the link was shared and when it expires, with no script, no sign-in and no identifier. The page carries `Content-Security-Policy: default-src 'none'; style-src 'sha256-…'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. Any other client gets JSON: `{ protocol, run, sharedAt, expiresAt }`, where `run` is the trace tree without `runId`, without each node's `childRunId`, and without the runtime identifiers a step recorded (a field named `id`, `traceId`, `threadId`, `sessionId`, `workflowRunId`, `runId` or `spanId` whose value is a `run_…`, `trace_…`, `thread_…`, `session_…` or `workflow_run_…` id; a node id keeps its shape with an embedded run id replaced by `call`). An unknown, expired, revoked or refused token (and a switched-off feature) all get the same 404; the page says "This link has expired or was revoked". Answers carry `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`, `X-Content-Type-Options: nosniff` and `Vary: Accept`, and are rate limited per source address and per token. The token segment is redacted from logs, receipts and traces.
- Creating and revoking a share write a receipt (actor, run id, expiry); the token and the run's content are not recorded. Reads only increment the share's `access_count`.
- Under `omega serve` with auth handlers, sharing needs `runs:share` and `runs:read` on the run; without handlers the run's actor or an Owner/Admin may share. An unidentified caller gets 403 `actor_required`.
- Switch: on by default for `omega serve`; set `OMEGA_SERVE_RUN_SHARE=off` to turn it off, after which every share route answers 404 `share_disabled` ("Sharing is turned off on this server.") to a caller with a token, and the public read answers its one 404. Under `omega dev` the public read is served only on a loopback listener. A deployment can keep it off through its deployment configuration.
