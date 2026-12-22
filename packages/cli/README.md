# `@omega/cli`

The terminal-first agent framework. `omega` is one binary: a guided setup, a full-screen chat
experience, an MCP manager, a doctor, and the build/run tooling for agent specs.

---

## Install

`@omega/cli` is developed as a pnpm-workspace package that depends on several in-repo `workspace:*`
packages. From a fresh clone, the one-command path builds and packs a standalone artifact, installs it
under `~/.local/share/omega`, and puts `omega` on your PATH:

```bash
./install.sh
```

`install.sh` (repo root) checks **Node.js 22.18.0 or later** (the runtime uses `node:sqlite` without an experimental flag and Node's default TypeScript type stripping), requires
**pnpm 10.12.1** (`npm install -g pnpm@10.12.1` if you don't have it; Node 25 and later no longer ship
`corepack`), runs a frozen `pnpm install`, builds `@omega/cli` and its dependencies, packs the standalone artifact,
then links its installed executable into `~/.local/bin`. The executable does not depend on the checkout
after installation. Override with `OMEGA_BIN_DIR=/somewhere/on/PATH` and
`OMEGA_INSTALL_DIR=/somewhere/else`. Reinstalling keeps the previous version until the new one has
started successfully, so a failed or interrupted reinstall leaves the old `omega` in place.

### Uninstall

The same installer owns the standalone artifact lifecycle:

```bash
./install.sh uninstall
./install.sh uninstall --purge
```

`uninstall` removes the installed CLI and its `omega` link, and only when both are the ones this
installer created; if anything does not match, it removes nothing. Running it again after a successful
uninstall is harmless.

Your data stays by default: `~/.omega` (or `$OMEGA_HOME`) and every project's `.omega` directory are
left as they are. `--purge` also removes `~/.omega` (or `$OMEGA_HOME`); it never removes a project's
`.omega` directory.

To build by hand, install and build the CLI with its workspace dependencies from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --filter '@omega/cli...' build
node packages/cli/bin/omega.mjs --version
node packages/cli/bin/omega.mjs help
node packages/cli/bin/omega.mjs validate --spec omega.agent.json
node packages/cli/bin/omega.mjs run --spec omega.agent.json --input "Hello, Omega"
```

These checkout commands use the same `bin/omega.mjs` entry declared in `package.json`; they do not
require a global install. The bin checks the Node version before loading the runtime and reports
how to build if `dist/index.js` is missing. The built-in `echo` provider returns `Echo: Hello, Omega`
without a model key; it does not call a model vendor. The run can write local state under `.omega`.
To open chat after building, run `node packages/cli/bin/omega.mjs chat`.

For a registry release, `pnpm --filter @omega/cli bundle` produces `dist-bundle/`, a package with no
`workspace:*` dependencies. It includes the normal CLI and lazy Ink TUI runtime, so its packed tarball
installs without fetching runtime npm dependencies.

### Verify the install

These commands make no network calls and write nothing:

```bash
omega --version
omega help
omega help --all
```

`omega` with no arguments prints a short two-step welcome; `omega --help` (or `omega help`) lists the
common commands; `omega help --all` lists every public command, and `omega <command> --help` prints every
option of one command.

---

## Studio threads

Read threads from a Studio server (separate from deployment-scoped `omega deploy threads`):

```bash
omega threads list --limit 20 --server http://127.0.0.1:4191 --token-file .omega/studio.token
omega threads get thread_123 --json --server http://127.0.0.1:4191 --token-file .omega/studio.token
```

Connections use **matched pairs**, in this order:

1. `--server` **and** `--token-file`;
2. `OMEGA_THREADS_SERVER` **and** `OMEGA_THREADS_TOKEN_FILE`;
3. the active profile's server **and** its profile token file.

The first tier with either setting must provide both nonempty settings. A partial tier
exits 2 before reading a token or making a request; it never borrows from another tier,
even when the URLs match. A complete higher-priority pair ignores lower tiers. Profile
token files must pass the private-file and profile-namespace guard. A flag or environment
token file that is missing, a directory or not readable exits 2 before any request; the
message names `--token-file` or `OMEGA_THREADS_TOKEN_FILE`, never the path. An unknown profile
does not prevent a complete flag or environment connection.

Servers must have an unambiguous HTTP(S) authority without userinfo, query or fragment;
a path prefix is allowed. HTTPS is required except for HTTP on loopback. URLs are
validated before token reads. Redirects are refused without following them, and a
30-second timeout covers both headers and the response body.

`list` reads **only the first server page**; it does not accept `--offset` or automatically
follow pagination. `--limit` accepts 1–200 and also caps the received rows if the server
ignores the limit. Human output shows at most 50 rows with 320-character lines. A notice
identifies rows hidden by the display cap; a separate notice identifies additional server
pages. JSON includes `total` and `nextOffset` (adjusted to the first row omitted by the
client limit), but this command cannot consume that continuation. Use a Studio API client
to retrieve further pages.

Both renderers project only the ID, status, creation/update timestamps and metadata keys;
names, runs, metadata values and arbitrary server fields are omitted. Thread IDs are opaque
nonempty strings, not restricted to ASCII or 128 characters, and are encoded as one URL
segment. Put options before `--` to address an option-like ID, for example
`omega threads get --json -- '--opaque'` with a configured environment/profile pair.
Dot-only IDs (`.` and `..`) and strings that cannot be URI-encoded are refused before any
request because the URL transport cannot preserve those segments safely.

Responses and serialized JSON output are independently bounded to 1 MiB. Bearer tokens'
literal and supported percent-encoded spellings are redacted from structured fields,
including metadata keys, before serialization or clipping. Controls are escaped or
sanitized. JSON is emitted as one valid line or withheld entirely if it cannot be encoded
safely. Use `omega threads --help` for both verbs. Invalid usage exits 2; request or response
failures exit 1. Failures write sanitized diagnostics to stderr and leave stdout empty,
including with `--json`.

## Local Studio

`omega dev` starts Omega Studio on this machine (loopback only, no account, no hosted service) for a project: every entry its `omega.studio.json` lists, each with its declared graph, schemas and load status.

```bash
omega dev                                   # the omega.studio.json in this directory
omega dev --project ./my-app --port 8788
omega dev --workflow ./workflow.mjs         # one module, as before
omega dev --allow-origin http://localhost:5173   # also answer a local page on another origin
omega dev --embed-origin http://localhost:3031   # let a local Future AGI frame Studio (its Studio tab)
omega dev --content-lane=off                # keep no prompts, model text or tool arguments for Calls
```

Outside a terminal, or with `--no-open`, a successful start prints a link to open, such as `http://127.0.0.1:<port>/#t=<key>` (the host follows `--host`). The key is this project's: one 256-bit token kept in `.omega/studio.key` (readable only by you), so a link carrying that key keeps working when `omega dev` starts again on the same host and port with the key unchanged; `omega dev --new-key` replaces it and older links stop working. When the output is not a terminal and a page may frame Studio (below), the local link is printed with a literal `<key>` in place of the key, and only the `Open in Future AGI` link carries it. `--token-file <path>` also writes it to a new file readable only by you, removed when `omega dev` stops; a symbolic link is refused, and a start whose token file cannot be written ends with exit 1. The page takes it out of the address bar and sends it as `Authorization: Bearer <key>`; Studio sets no cookie and reads no key from a URL. Except for `OPTIONS` and `GET`/`HEAD` of `/studio/v1/openapi.json`, API requests without it get `401`; a request whose `Host` is not an accepted loopback host gets `403` first, as does an `Origin` that is neither same-origin nor an `--allow-origin` page, except for a permitted framing origin's private-network `GET`/`HEAD` preflight for a public path with no requested headers. Studio refuses a non-loopback `--host`; use SSH port forwarding to reach it from another machine.

`omega dev` listens on port 4191 by default and takes any free port when that one is busy (an explicit `--port` never moves). No page may frame Studio (`frame-ancestors 'none'`, `X-Frame-Options: DENY`) unless `--embed-origin` names its origin, or Future AGI is configured: the origin of `FI_APP_URL`, else `https://app.futureagi.com` when `FI_API_KEY` and `FI_SECRET_KEY` are both set. Then `omega dev` also prints `Open in Future AGI: <app>/dashboard/studio#connect=<url>&t=<key>`. The `omega-embed/1` protocol lets an allowed host frame `<url>/?embed=1` and hand the framed page its key over `postMessage` (see `@omega/studio-protocol`). The printed Future AGI link carries the key in its URL fragment, which browsers omit from HTTP requests. Framing permission alone grants no API CORS access; cross-origin API calls need `--allow-origin`, and protected endpoints also require a valid key.

```json
{
  "name": "support-bot",
  "entries": [
    { "id": "router", "kind": "workflow", "module": "./src/router.ts", "export": "workflow",
      "inputSchema": { "type": "object", "properties": { "question": { "type": "string" } } } },
    { "id": "triage", "kind": "team", "module": "./src/team.ts", "export": "team", "env": ".env.triage" }
  ]
}
```

Each entry names a module (relative to the manifest; `.ts` files load through Node's type stripping), an export and its `kind`: `workflow` (a `defineWorkflow()` result or an `AgentWorkflow`), `team` (`defineTeam()`) or `agent`. Without a manifest, `omega dev` serves the `omega.workflow.json` and `omega.agent.json` an `omega init` project has. An entry that fails to load is listed with one named error (a package the module imports but the project has not installed says which and how to install it) while the others still serve. A workflow or team module that also exports `app` (`createOmega`) runs and continues through `app.runWorkflow` and `app.resumeWorkflow`, so its own tools and carried guardrails apply, also after a restart; a bare `AgentWorkflow` module may export `agents`, `runtime`, `runnerOptions` and, with `--workflow`, a `store`.

`env` (on the project or an entry) is a dotenv file or a map. Manifest environment settings are applied before entry modules load and only reach execution. Existing shell variables keep their values; conflicting values from two entries are refused because entries share one process. The server replaces literal manifest values of at least eight characters, including JSON-escaped forms, with `[redacted]` in every response body it sends. Shorter values remain unchanged, as in core's secret redaction. The API is at `/studio/v1` (`info`, `entries`, `entries/:id/graph?xray=N`, `entries/:id/schemas`), its OpenAPI document at `/studio/v1/openapi.json`, rendered at the local HTTP URL `http://127.0.0.1:<port>/docs`. `--disable-routes meta,ui` leaves route groups off. The page at `/` uses the same `/studio/v1` API with the printed key.

Runs live under `/studio/v1` too: threads (`POST /threads`, list with `search`, `entry`, `status`, `metadata`, `sort`; rename and delete), stateful runs on a thread (`POST /threads/:id/runs`), stateless runs that create no thread (`POST /runs`), background runs (`Prefer: respond-async` answers `202`; `GET /runs/:id/join` waits), `POST /runs/:id/cancel` (the run ends `cancelled` and keeps its checkpoints), run and thread state, checkpoints and newest-first history. `Idempotency-Key` on run and thread writes returns the same run or thread for 24 hours. `GET /runs/:id/stream` and `GET /threads/:id/stream` are Server-Sent Events whose ids are stored seqs, so a client that reconnects with `Last-Event-ID` gets exactly what it missed, after a restart too. Nothing is sent to another host unless `FI_API_KEY` and `FI_SECRET_KEY` are set (then traces go to Future AGI; `OMEGA_FI_TRACING=off` stops that).

Runs are kept in the SQLite dev store `.omega/studio/studio.sqlite` (`--store` names another file), on this machine only. Every checkpoint is saved as it happens and every event is logged before a viewer sees it, so a run cut off when `omega dev` was killed shows as `interrupted` at its last checkpoint after a restart, and `POST /studio/v1/runs/:id/continue` (or Continue on the page) finishes it under the same run id. The exception is a workflow approval claimed by a worker that exited before the resumed attempt logged its first event: that run stays `waiting` (see [recover a stranded workflow approval claim](../../docs/public-docs/help/known-issues.md#a-worker-exit-can-strand-a-workflow-approval-claim)). Runs kept by an older `omega dev` in `.omega/studio-runs.json` (or `--legacy-store <path>`) are listed read-only; that file is never written. Ended runs (succeeded, failed, cancelled) older than 30 days, or beyond 2 GB oldest first, are removed at start and hourly; a running, waiting, paused or interrupted run is never removed.

A run's stream can also be read in stream modes (`GET /studio/v1/runs/:id/stream?streamMode=values,messages`: `values`, `updates`, `messages`, `custom`, `tasks`, `checkpoints`, `debug`, `events`), each frame tagged with its mode and the namespace of the nested graph that made it. Model text for `messages` is kept with the run in the dev store on this machine only (traces keep lengths); `--content-lane=off` keeps lengths only. A run request may set `multitaskStrategy` (`reject`, `enqueue`, `interrupt`, `rollback`), `onDisconnect` (`cancel`, `continue`), `afterSeconds` and `durability` (`sync`, `exit`); `--max-concurrent-runs <n>` makes further runs wait as Queued; after a restart, queued and delayed runs the stopped server left start again (`--queued-runs-on-restart <resume|cancel>`, default `resume`). `POST /runs/:id/cancel?action=rollback` deletes a run with its checkpoints, and `POST /runs/:id/rerun` runs it again on its thread. On the page these are ⋯ > Events, ⋯ > Run options and ⋯ > Run again.

`omega runs list --server http://127.0.0.1:4191 --token-file <path> [--limit 1..1000] [--status <s>] [--json]` and `omega runs get <runId> --server <url> --token-file <path> [--json]` read Studio runs. Use a matched pair, in precedence order: both command-line flags; `OMEGA_RUNS_SERVER` (the Studio URL) and `OMEGA_RUNS_TOKEN_FILE` (the path to its bearer file); or the active profile's `studioServer` and `tokenFile`. Mixing sources exits 2 before a token file is read or a request is sent, even for identical URLs; an incomplete flag pair or an `OMEGA_RUNS_SERVER` without `OMEGA_RUNS_TOKEN_FILE` is refused before the profile registry is read. A flag or environment token file that is missing, a directory or not readable exits 2 before any request, naming `--token-file` or `OMEGA_RUNS_TOKEN_FILE` but never the path. Profile files also undergo the secure profile-file checks.

For an app agent's asked run, `omega trace get --run <runId> [--tree]` shows its trace. Both `omega trace get`
and `omega runs get` name the asking agent, run and call when the server supplies the link, and quote the question when it was retained. The asking run lists its
linked asked runs; `omega runs get` also lists pending, refused and unsent calls even without a recorded child.
A retained child can appear as `running` before the sending call returns.

For a timed-out ask with a linked run, `timed out, collected by collect-1` names the collection.
For `stopped waiting; answer can be collected later` or `refused (ask_refused_by_target)`, see
[Refused by policy or stopped waiting](../../docs/public-docs/reference/ask-agent-tools.md#refused-by-policy-or-stopped-waiting).
With the ask's handle recorded, the `tool ask_agent` tree line and the `asked run` line add
` · collect it: ask_agent_result {"askId":"<askId>"} in the same thread`. That is a tool call for the asking agent, not a
shell command: ask the agent to make it in the same conversation (in Studio Chat, [select **Collect** on the stopped row](../../docs/public-docs/reference/ask-agent-tools.md#collect-a-stopped-ask-in-studio-chat)).
After a successful collection, the next `omega trace get --run <runId> --tree` names the collecting call
(`collected by <callId>`). If the collection is refused, read the collect call's code with `--tree --json`
(`ask_unknown_handle`, `ask_ambiguous_handle` or `ask_unknown_agent`) and follow the canonical
[Resolve a collection refusal](../../docs/public-docs/reference/ask-agent-tools.md#resolve-a-collection-refusal), which gives each exact result message, Chat label and next tool call.
Without a recorded handle the line keeps `stopped waiting; answer can be collected later`; collect by agent with
`ask_agent_result {"agent":"<agent id>"}`, or `ask_agent_result {}` if only one ask is open, as in
[Collect an answer after an ask timeout](../../docs/public-docs/reference/ask-agent-tools.md#collect-an-answer-after-an-ask-timeout).
For `timed out` with no collection, see [When to resend a stopped ask](../../docs/public-docs/reference/ask-agent-tools.md#when-to-resend-a-stopped-ask).

On `collect failed in collect-1 (ask wait timed out) · check ask_agent_result's code with --tree --json`, use
[Check a failed or timed-out collection](../../docs/public-docs/reference/cli/trace.md#check-a-failed-or-timed-out-collection) for the command and reason-code lookup.
For the `ask_agent_result` row in a tree, see [Follow a collection in a trace tree](../../docs/public-docs/reference/cli/trace.md#follow-a-collection-in-a-trace-tree).

Terminal trace trees and run totals say `cost unknown (no call reported tokens)` if model calls ran but none reported tokens.
See [Check a run with unknown cost](../../docs/public-docs/reference/cli/trace.md#check-a-run-with-unknown-cost) for the command and the token fields to verify.

To follow a file trace's `asking workflow run (use with --run on the server)` line, copy the workflow run ID into
`omega trace get --run <workflow_run_id> --tree`. See [Open the asking run from a trace file](../../docs/public-docs/reference/cli/trace.md#open-the-asking-run-from-a-trace-file)
for local and remote commands, the output to look for, and [HTTP 404 recovery](../../docs/public-docs/reference/cli/trace.md#recover-from-a-run-not-found-error) with `omega runs list --json`.
Standalone Studio and `omega dev` can resolve an internal agent run ID from stored events. Through `omega serve`, use the workflow run ID
from the trace file’s mapping line or from `runs[].id` in `omega runs list --json`.

Remote `omega runs get --json` includes the run's `askCalls`, `pendingAsks` and `askedBy` when the server sends them.
Remote `omega runs list --json` lists workflow run IDs and omits those detail fields. To inspect recorded step agent run IDs, use `omega runs get <workflow-run-id> --json` and check `run.agentRuns`.
For example, with a configured Studio connection, `omega runs get <runId> --json | jq '.run.askCalls[]? | select(.ask.status == "refused") | .result.refusalSummary'`
reads the policy refusal summary from the local content lane. `totals.toolCalls` is a separate count.

A run Studio cancelled itself reports why in its `policy`: remote `get` and `list` show one more line under such a row, `cancelled: <reason> — <message>` (the reason is `interrupted`, `studio_restart_before_start` or `studio_restart_queued`; an interrupted run has no message), and `--json` passes `cancellationReason` and `cancellationMessage` through on the run as the server sent them. A reason outside those three is left out of the terminal line only.

Without a server, `list` and `get` use the local store as before. Remote `list` and `get` reject `--run-store` and unsupported filters. `export`, `search`, `pause`, `resume` and `cancel` always run locally: they ignore environment and profile connections, accept `--run-store`, and reject either explicit remote flag (exit 2).

Remote requests require HTTPS or loopback HTTP, refuse redirects and time out after 30 seconds. Responses are bounded to 1 MiB and 1,000 runs, with at most 50 terminal rows. Remote `list --json` returns `{store, runs, total, nextOffset}` (`nextOffset` is the first omitted row, `null` when the page is complete; a page whose total, row count and cursor disagree is refused as an invalid response); remote `get --json` returns `{store, run}`. Both retain shared summary fields and Studio workflow/thread identifiers without inventing local agent/session IDs. Tokens are redacted from output, and output that would still spell the bearer token, or that exceeds 1 MiB, is refused with nothing written. Server URLs must be written exactly as the URL parser reads them (no backslashes, whitespace, userinfo, percent-encoded or shortened hosts, or default ports). Remote diagnostics go to stderr with empty stdout, including with `--json`. Studio's `waiting` status is also accepted as `--status waiting_for_input`.

`omega crons list|search|count` and `omega assistants list|search|count` read a Studio server the same way, with their own matched pairs: `OMEGA_CRONS_SERVER` and `OMEGA_CRONS_TOKEN_FILE`, or `OMEGA_ASSISTANTS_SERVER` and `OMEGA_ASSISTANTS_TOKEN_FILE`, between the flags and the active profile. `omega crons search [--entry <id>] [--thread <id>|--no-thread] [--limit 1..1000] [--offset <n>]` and `count` read one `GET /studio/v1/crons` and match `entry` and `threadId` exactly (`--no-thread` matches only a null `threadId`). The server has no assistant search, so `omega assistants search` and `count` read the entry list (unless `--entry` names one) and then each entry's catalog in order. They filter by `--name` (a case-sensitive part) and `--metadata <json object>` (each key equal, as JSON, on the active version's `config.metadata`), and `search` sorts with `--sort-by id|entry|name|created|updated [--sort-order asc|desc]` before `--offset` and `--limit` (default 10). Invalid filters, and a flag or environment token file that is missing or unreadable, exit 2 before any request; a failed or malformed read exits 1, and nothing is retried. Without `--entry`, an entry list longer than 1000 ids exits 1 before any catalog is read; pass `--entry` to read one. `count` prints the number, or `{"count": n}` with `--json`.

`omega store namespaces [--prefix <json array>] [--suffix <json array>] [--max-depth 1..8] [--limit 1..100] [--offset <n>]` and `omega store get <key> --namespace <json array>` read a server's keyed store, with their own matched pair `OMEGA_STORE_SERVER` and `OMEGA_STORE_TOKEN_FILE` between the flags and the active profile. `namespaces` sends one `POST /studio/v1/store/namespaces` with only the options given and prints one namespace per line as dot-joined segments (a segment with a dot, space, quote or other shell character is single-quoted); `--json` prints the JSON array. `get` sends one `GET /studio/v1/store/items` and prints the item's value, then `createdAt` and `updatedAt` when the server recorded them; `--json` prints the whole item. `get` never sends `refresh_ttl`, so reading an item does not restart its TTL. Namespaces are JSON arrays of up to 8 nonempty strings of at most 128 bytes and keys are 1 to 256 bytes, as the server requires; anything else exits 2 before any request. A missing item exits 1 with `store item not found`; a failed or malformed read exits 1, and nothing is retried.

`omega interrupts list|get|resolve` answers the pauses that wait on a person (approvals, wait answers, breakpoints and tool calls) from the terminal, with its own matched pair `OMEGA_INTERRUPTS_SERVER` and `OMEGA_INTERRUPTS_TOKEN_FILE` between the flags and the active profile. `list [--status pending|resolved|withdrawn|all] [--thread <id>] [--run <id>]` sends one `GET /studio/v1/interrupts` with only those filters (the server lists pending ones by default) and pages its answer here with `--limit 1..1000` and `--offset <n>`; it prints id, run, thread, kind, status, a cut summary and created time, then the server's pending count, or `{interrupts, pending}` with `--json`. `get <interruptId>` sends one `GET /studio/v1/interrupts/<id>` and prints the whole question, the decisions it takes, its input, and a wait's answer schema or a breakpoint's nodes; `--json` prints the whole interrupt. For an approval decided with edited arguments, `get` prints `approve with edits` on its `Resolved` line, tags `Input` `(as asked, before the edit)` and lists each argument the approval sent on `Runs with` lines with `(edited; was <value>)` beside a changed one; `--json` adds `editedArguments` and keeps the server's `resolution` as sent. When an edited value is the server's placeholder `reviewer note withheld`, `get` also sends one `GET /studio/v1/info`: on a server with content capture off the value reads `Edited value withheld (content capture off)`, as in Studio. The actor reads as Studio names it, for example `by you (local)`. `resolve <interruptId>` takes exactly one of `--approve`, `--reject` (with `--reason`), `--continue`, `--answer <json>` or `--answer-file <path>` (a regular JSON file of at most 1 MiB), plus `--reason <text>` (at most 2000 characters), and sends exactly one `POST /studio/v1/interrupts/<id>/resolve` with `prefer: respond-async`; it is never retried. Conflicting or invalid options exit 2 before any read or request. A missing interrupt exits 1 with `interrupt not found`; an interrupt already decided (409) or a decision that does not fit (422) exits 1 naming the server's error code.

`omega approvals list|get|decide` reads and decides the same pauses as approval records (`omega.approval/v1` from `@omega/studio-protocol`): one shape for a tool call, a workflow approval step, a wait's answer and a breakpoint, with a title, the deny effect (`onDeny`), the risk, the subject, the decisions it takes and who may decide. It has its own matched pair `OMEGA_APPROVALS_SERVER` and `OMEGA_APPROVALS_TOKEN_FILE` between the flags and the active profile. `list [--status pending|resolved|withdrawn|expired|all] [--run <id>] [--thread <id>] [--kind <kind>] [--limit 1..200] [--cursor <c>]` sends one `GET /studio/v1/approvals` with those values as the server's query (the server pages: 50 by default, and a list prints `More: --cursor <next>` when there is another page); it prints id, run, kind, status, risk, a cut title and requested time, then the server's pending count, or the server's `{approvals, next, pending}` with `--json`. `get <approvalId>` sends one `GET /studio/v1/approvals/<id>` and prints the record, and for a decided one the outcome line (`Approved by <display>`, `Denied by <display>: <reason>`). `decide <approvalId>` takes exactly one of `--approve`, `--deny` (with `--reason`), `--edit key=value` (repeatable; a value is JSON when it parses, else text) or `--edits-file <path>` (a JSON object; both build the `edits` of decision `edit`), `--respond <text>` (the model's answer instead of the tool's result), `--answer <json>` or `--continue`, plus `--reason <text>` (at most 2000 characters), and sends exactly one `POST /studio/v1/approvals/<id>/decide` with `prefer: respond-async`; it is not retried. It prints the decision, its receipt and the outcome line; a repeat of the same decision (`duplicate: true`) says nothing changed and exits 0. `--deny` without `--reason`, and any conflicting or invalid option, exit 2 before any read or request. A missing approval exits 1 with `approval not found`; a refusal (403 `APPROVAL_NOT_ALLOWED`, 409 `APPROVAL_ALREADY_DECIDED`, 422 `APPROVAL_REASON_REQUIRED` or `APPROVAL_DECISION_NOT_ALLOWED`) exits 1 naming the code, its cause and what to do next.

`omega prices list`, `omega prices set <model> --input <usd> --output <usd>` and `omega prices rm <model> --yes` manage a Studio server's model price table, with their own matched pair `OMEGA_PRICES_SERVER` and `OMEGA_PRICES_TOKEN_FILE` between the flags and the active profile. Prices are US dollars per million input and output tokens (thinking is billed as output). `list` sends one `GET /studio/v1/prices` and prints each model's rates, its source (`built-in` or `you`), the date it was read or set, and the vendor page for a built-in row, then where your rows are kept and any reason they could not be read; `--json` prints the table as the server sent it. `set` sends one `PUT /studio/v1/prices/<model>` and prints the stored price (`--json`: `{"price": ...}`); a row you set wins over a built-in one, and calls already recorded keep the cost they were recorded with. `rm` sends one `DELETE /studio/v1/prices/<model>` and says whether a built-in price applies again (`--json`: `{"removed": <model>, "price": <row or null>}`); without `--yes` it exits 2 and sends nothing. A model id is 1 to 200 characters with no spaces or control characters, and not `.` or `..`; each rate is a plain decimal from 0 to 10000. Anything else exits 2 before any request. A 404 from `rm` exits 1 with `no price for that model`. A 409 from `set` (Studio could not read your prices file, so it does not overwrite it) exits 1. A failed or malformed answer also exits 1, and nothing is retried.

## First run

Connect a model, then chat:

```bash
omega setup
omega chat
```

`omega chat` **starts with no API key**. With no model connected and no backend named (on the command
line or by `omega setup`), it runs on an offline fallback that answers each message with a hint to
connect a model (type `/login`), and `--backend echo` gives you the deterministic echo model, which
repeats what you type. One exception: when `GOOGLE_APPLICATION_CREDENTIALS`, `OMEGA_VERTEX_SA` or
`OMEGA_VERTEX_CREDS` points at a readable service-account key and no backend is named, chat uses
Vertex AI and bills that Google Cloud project; it says so in one line on standard error. To talk to a
real model, store a key and pass a backend:

```bash
omega login anthropic --api-key
omega auth status
omega chat --backend anthropic
```

(Add `--model <id>` to pick a specific model within that backend.)

`omega login <vendor> --api-key` stores a key (for example `anthropic`, `openai`, `google`, `groq`,
`openrouter`, `xai`, `deepseek` or `mistral`; `omega login --help` lists every vendor). `omega auth
status` shows what is configured without printing secrets. If anything looks wrong, `omega doctor`
diagnoses your environment (`omega doctor --json` prints the same report as JSON, ready to attach to a
support request).

Common `omega chat` flags:

| Flag | Effect |
|---|---|
| `--backend <vendor>` | Which model provider to use. Without it, chat uses the backend `omega setup` saved, else the offline fallback above. |
| `--model <id>` | The specific model within that backend. |
| `--session <id>` | Open (and continue writing to) a specific durable session. |
| `--continue[=title]` | Reopen the most recently active session that has a saved turn, or the one whose title matches. A word after a bare `--continue` reopens the session whose title it matches, whole or in part. Typed at a terminal, a word that matches no title is a prompt for the most recently active session; without a terminal it exits 1. With a prompt after it (`--continue "<title>" "<prompt>"`) the word is always a title. |
| `--rsi` | Enable the per-turn self-improvement loop (experimental). |
| `--cost-budget-usd <n>` | Soft session spend budget; the HUD warns as a turn's projection nears it. |
| `--token-budget <n>` | Soft session token budget. |
| `--workspace <dir>` | Treat `<dir>` as the project root (sessions, config, and memory live under it). |
| `--yolo` | Skip the confirmation gate (`--dangerously-allow-all-tools` / `--full-access` are aliases). |

---

## Inside the chat: the slash-command surface

Chat is driven by `/` slash commands. You never need this page to find them; the chat shows them
itself:

- **``/help``** lists the command palette (also `/?`).
- **`Ctrl-P`** opens the searchable command palette overlay.
- **Typing `/`** filters commands inline as you type (input-completion).
- **``/keys``** shows the keyboard shortcuts (also `/keymap` to rebind them).

A representative slice of the surface (the full list is behind ``/help``):

| Command | What it does |
|---|---|
| ``/model`` | Choose which model to use. |
| ``/theme`` | Switch theme: `color · dark · auto · light · plain · nebula · matrix · ice`. |
| ``/vim`` | Toggle vim editing in the full-screen composer (line mode has no vim editing: there it only shows the preference). |
| ``/diff`` | See what files the last reply changed. |
| ``/undo`` / ``/redo`` | Undo / re-apply the last reply's file changes. |
| ``/review`` | Code-review a diff. |
| ``/compact`` | Fold older turns into a summary. Interactive chat folds automatically at 90% pressure; use `/compact --auto off` or start `omega chat --no-auto-compact` to opt out. |
| ``/queue`` | Manage commands queued to run after the current turn. |
| ``/tasks`` / ``/background`` | See and manage work running in the background. |
| ``/processes`` | Show and manage running processes (also `/ps`). |
| ``/memory`` | See what Omega remembers about you in this project. |
| ``/skills`` | Tools Omega has forged for itself, saved across sessions. |
| ``/mcp`` | Manage MCP servers from inside chat (see below). |
| ``/doctor`` | Run the same health check as `omega doctor`. |
| ``/exit`` | Leave. Your session is saved (also `/quit`). |

**Retrying a failed task.** When a researcher or coder task in a task tree fails, ask the chat to
retry it: the model calls `advance_task_tree` with the original dispatch receipt and `retryTaskId` set
to the failed task's id, for example `{"receiptId":"<original-receipt-id>","retryTaskId":"bg-2"}`. The
retry is a new attempt of the same task, and the failed attempt stays available to inspect. A retry
neither merges changes nor marks the tree as verified. It runs on the current turn's tool budget and
is refused when that budget is spent; a later turn does not add budget to a task that is already
running. Work that never started because the budget ran out stays pending (it is not recorded as a
failure): resume the task tree in a new turn. A stopped task keeps what it produced so far, and its
partial findings do not count as completed work for the tasks that depend on it.

The JSON for a background task can include an `executionReceipt`, which is also saved with the
session when the task finishes or fails. It lists the tools the task could use, each call's tool name
and outcome, any refusal codes and the tool budget, but never tool arguments, outputs or error text,
so you can tell a budget or permission refusal from a tool that was never called.

Terminal preferences you set with these commands (theme, skin, indicator, vim, verbose, model) persist
to `~/.omega/tui-preferences.json` and reopen the way you left them. Welcome tips are generated from
the command registry, so each tip uses the command's own palette summary.

---

## Remote deploy connections

Only `omega deploy status` (including `--watch`), `list`, `logs`, `revisions`, `metrics`,
`open`, `teardown` and `rollback` fall back to the active profile's `connection.controlPlane`.
Ordinarily these commands use explicit control-plane flags, then a selected saved target,
then the profile. A target selected with `omega deploy target use` or `OMEGA_DEPLOY_TARGET`
takes precedence over the profile. Conflicts between explicit values and `--target` remain errors.

Creating a deployment (including a bundle upload), `rotate-token`, all `cron`, `threads`,
`runs`, `github` and `previews` commands, local Docker and bundling do not use profile
connections. Their existing connection options are unchanged.

A profile can hold two token **paths**, each for a different service:

| Connection field | Set it with `/profiles connection set` | Audience |
| --- | --- | --- |
| `tokenFile` | `--token-file <absolute-path>` | Studio datasets, experiments and evaluators. Deploy never uses this bearer for management. |
| `controlPlaneTokenFile` | `--control-plane-token-file <absolute-path>` | Deploy management at this profile's `controlPlane` only. |

`/profiles connection set` replaces the **whole connection**. To add deploy management
without removing Studio access, repeat the existing `studioServer` and `tokenFile` along
with the new `controlPlane` and `controlPlaneTokenFile`. For example, in chat:

```text
/profiles connection set staging --studio-server https://studio.example.test --token-file /secure/studio.token --control-plane https://deploy.example.test --control-plane-token-file /secure/deploy.token
```

Use independently issued credentials, not two paths to the same file or copies of the
same bearer. An existing Studio connection does not grant deploy access,
including when Studio and the control plane share a host. `--token-file` or
`OMEGA_CONTROL_PLANE_TOKEN` cannot override a profile endpoint's credential. Pair an
explicit credential with `--control-plane <url>` or a saved target instead; neither
borrows a profile bearer. A missing field or mixed pairing exits 2 before a credential
read or request. Source bundles exclude the selected profile's two credential files;
if its stored connection is malformed, repair it before bundling or uploading.

Each configured bearer is read from an owner-only, singly linked regular file without
following file symlinks, checked against the profile namespace, and limited to 4 KiB. After stripping
ASCII edge whitespace it must contain one nonempty printable ASCII bearer with no
spaces. An invalid file exits 2 before a request, without printing its contents.

Profile-backed requests report `profile` once on stderr unless that label would reveal
the credential. Other connection sources do not print a label. JSON results remain on
stdout. A profile-backed rollback or teardown can suggest a status command pinned to
the original invocation's profile:

```sh
omega deploy status --profile-only 'staging' --name 'sample'
```

`--profile-only` ignores implicit targets and the active profile pointer. It resolves the
named profile's current settings or refuses; it never falls back to a different connection.
Do not combine it with another connection selector or an ambient management bearer. The
suggestion includes neither the profile token nor its path. The CLI omits the runnable
suggestion if redaction would change it or `OMEGA_HOME` is set in the invocation or shell,
even when both use the same override.

## Bot manifests for deployed agents

Generate a Slack or Teams bot manifest for one deployed agent; copy stdout into the platform's app manifest editor:

```bash
omega channels manifest slack --base-url https://agent.example --entry support --name "Support helper"
omega channels manifest teams --base-url https://agent.example --entry support --name "Support helper" \
  --app-id 00000000-0000-0000-0000-000000000001 --developer-name "Example developer" \
  --developer-url https://developer.example --privacy-url https://developer.example/privacy \
  --terms-url https://developer.example/terms
```

Print what the Meta dashboard needs for a WhatsApp number (offline; the verify token is named by its variable, never printed), print the Google Cloud setup for a Gmail mailbox (offline), and register a Telegram webhook for a deployed agent:

```bash
omega channels manifest whatsapp --url https://agent.example/channels/whatsapp/support --verify-token-env WHATSAPP_VERIFY_TOKEN [--json]
omega channels manifest gmail --url https://agent.example/channels/gmail/support --topic projects/my-project/topics/gmail-inbox \
  --push-service-account gmail-push@my-project.iam.gserviceaccount.com [--audience <value>] [--json]
omega channels setup telegram --url https://agent.example/channels/telegram/support \
  --token-env TELEGRAM_BOT_TOKEN --secret-env TELEGRAM_SECRET_TOKEN [--json]
```

`setup telegram` reads both secrets from the named variables (never from arguments), calls `setWebhook` (asking for the update kinds `omega serve`'s Telegram mount handles: messages and approval button presses) and `getWebhookInfo` on `https://api.telegram.org`, and prints the host and path, whether the webhook matches, the pending update count and the last error date (never its text); it exits 1 when the webhook does not match. The URL must be HTTPS without credentials, query or fragment.

`omega channels check --channels-config <file> [--json]` reads the file `omega serve` reads and makes one read-only identity call per entry (Slack `auth.test`, Telegram `getMe` and `getWebhookInfo`, a WhatsApp phone-number read, the Teams token request; Gmail entries are skipped). It prints one line per entry, `ok` or `failed` with a reason code, and exits 1 when any entry fails.

`manifest gmail` prints the `gcloud` commands that create the Pub/Sub topic, grant `gmail-api-push@system.gserviceaccount.com` the Publisher role on it and add the authenticated push subscription (the token audience defaults to `--url`), then the `omega serve --channels-config` entry to complete. The URL must end in `/channels/gmail/<entryId>`.

The Slack and Teams commands accept `--description`. Slack supports `--no-dms` and `--no-approvals`.
Teams supports `--version x.y.z` and repeatable `--scope personal|team|groupChat`;
without scopes it includes all three. Teams also prints `Messaging endpoint: <url>`
to stderr for Azure Bot configuration; package the manifest with `color.png` and `outline.png`.
Slack and Teams generation is offline: no files are written, environment variables read, or credentials needed.
Use `omega channels --help` for usage. Invalid flags or manifest values exit with code 2.

## Profiles

`omega profiles` manages the same local named tenants and connection metadata as
chat's `/profiles`; it adds no storage or remote requests.

```bash
omega profiles create work --label "Client work"
omega profiles list --json
omega profiles use work
omega profiles show
omega profiles connection set --studio-server https://studio.example.com --control-plane http://localhost:8080 --token-file /absolute/path/to/token
omega profiles connection show --json
omega profiles connection clear
```

`show` and `connection set|show|clear` accept an optional profile name, defaulting
to the active profile. `use` saves the next-launch default; `OMEGA_PROFILE` still
overrides it and existing sessions retain their namespace. Connection `set`
**replaces** the settings, rather than merging them. URLs must use HTTPS or
loopback HTTP, without credentials, query or fragment; token files must be
absolute paths. **Token file contents are never read or printed.**

List output marks the active profile with `*` and includes names, roles and
connection summaries. `list`, `show`, and `connection show` support `--json`:
list returns `{ active, profiles }`, show returns a profile with `name`, `role`,
`active`, optional `label`, and `connection`, and connection show returns
`{ name, connection }`. Unconfigured connections are `null`; configured ones
contain only `studioServer`, `controlPlane`, and/or the `tokenFile` path.
The existing operator/tenant access checks apply: a tenant's list still shows
other names and roles, but replaces their connections with
`connectionAccess: "denied"`; cross-profile show and connection operations fail.
As with the slash command, local creation and switching remain available; these
profiles isolate one local user's namespaces, not different OS users.
Output fields are printable and bounded (names 64, labels 120, connection values
4096 characters); list shows at most 100 profiles and reports `truncated: true`
and `total` in JSON when capped. Use `show <name>` for an omitted profile.
`omega profiles --help` lists all verbs; usage, validation and access errors exit 2.

## Sessions

Every chat is a durable, resumable session persisted under `<workspace>/.omega/chat-sessions.json`.
New turns continue the same record across processes.

From the shell:

```bash
omega chat --session parser-fix
omega chat --continue
omega chat --continue="parser fix"
omega chat --continue "add a test for the parser fix"
```

Bare `--continue` reopens the most recently active session in this project that has a saved turn,
so a launch closed before its first message is skipped; `--continue="<title>"` matches a session
by its ``/title`` (one match resumes; several lists the candidates so nothing is guessed). A word
after a bare `--continue` that matches one session's title, whole or in part, reopens that session, runs no
turn and says so; several matches are listed and nothing runs. A word that matches no title is a prompt when
the command is typed at a terminal: it runs as one turn in the most recently active session. Without a
terminal (a script, a pipe, a CI job) it exits 1. `omega chat --continue "<title>" "<prompt>"` sends the prompt
to the session with that title, and exits 1 with nothing sent when no title or several titles match.
`omega chat --continue -- "<prompt>"` and `omega chat --continue -p "<prompt>"` always send the prompt to the most recently active session, also from a script.

From inside chat:

- ``/sessions``: browse this project's resumable sessions (newest first). In the full-screen interface it
  opens the resume picker: most recently active first, each row with its age, title or first message,
  turns and id; the current session last; launches closed before their first message left out.
- ``/resume``: pick up a past conversation; new turns save there.
- ``/fork``: branch the current conversation into a new session and switch to it (lineage recorded).
- ``/history``: search or inspect the transcript (`--all <query>` searches every saved session).

---

## MCP servers

`omega mcp` manages the Model Context Protocol servers whose tools the chat agent bridges. After you
add a server at user scope (the default), the next `omega chat` bridges its tools automatically.

```bash
omega mcp list
omega mcp add filesystem npx -y @modelcontextprotocol/server-filesystem /tmp
omega mcp get filesystem
omega mcp disable filesystem
omega mcp enable filesystem
omega mcp test filesystem
omega mcp remove filesystem
```

`omega mcp list --json` (and `get`/`remove --json`) emit machine receipts for scripting. `omega mcp get`
shows env and header values as `[redacted]`; the config file keeps the real values. Disabling
keeps the config and just skips the server; enabling hot-reconnects it. Inside chat, ``/mcp`` does the
same live: ``/mcp disable <name>`` unloads its tools from the running session, ``/mcp enable <name>``
re-bridges them.

**Scopes matter for safety.** User-scope servers (`~/.omega/config.json`, the default) are trusted and
auto-load. Project-scope servers (`<workspace>/.omega/chat.config.json`) are never started
automatically. To run a repository's server, copy it to user scope.

For HTTP servers with OAuth, `omega mcp login <name>` authorizes them; tokens live in a `0600` token
store, never in config.

---

## Where things live

| Path | Contents |
|---|---|
| `~/.omega/config.json` | User-scope config: trusted MCP servers, defaults. |
| `~/.omega/tui-preferences.json` | Durable terminal preferences (theme, skin, vim, …), `0600`. |
| `~/.omega/chat-input-history.jsonl` | Cross-session composer input history for `↑` / `⌃R` recall. |
| `<workspace>/.omega/chat-sessions.json` | This project's durable chat sessions. |
| `<workspace>/.omega/chat.config.json` | Project-scope chat config (MCP servers here never auto-spawn). |
| `<workspace>/.omega/approval-rules.json` | Saved "always" approval rules, `0600`, hash-chained. |

---

## Building agent specs

Beyond chat, `omega` builds and runs declarative agent specs:

```bash
omega init my-agent
omega validate --spec my-agent/omega.agent.json
omega run --spec my-agent/omega.agent.json --input "do the thing"
```

`omega help --all` lists every command, grouped (agent specs, Studio, workflows, memory, evals,
releases, tools, code workers). `omega serve` serves a Studio project over HTTP; see [Local Studio](#local-studio).
The commands that talk to a hosted Omega server (`omega account`, `omega os`, `omega realtime`,
`omega runtime-session`) need the hosted Future AGI product; `omega help --all` lists them too.

---

## More docs

- [Documentation home](../../docs/public-docs/index.md) and the [quickstart](../../docs/public-docs/get-started/quickstart.md).
- [CLI reference](../../docs/public-docs/reference/cli.md) (generated from `omega help --all`) and
  [exit codes](../../docs/public-docs/reference/exit-codes.md).
- [Developer guide](../../docs/developer-guide/README.md): the SDK, step by step.
- [Cookbook](../../examples/cookbook/README.md): [03](../../examples/cookbook/03-cli-spec-agent/README.md) drives
  `init`, `validate`, `run`, `eval` and `contract` as a CI gate.
- `omega help --all`: every public command, always current.

---

## Change notes: task-tree society diagnostics

New society node artifacts can include `omega-society-execution-diagnostic/v0` in
their result's `execution` field. It retains canonical plan/dependency IDs, member
progress, node outcomes and validated criterion receipt references when a run fails
or reaches its existing deadline. Missing metadata is unavailable evidence, and
truncated metadata is explicitly counted. The artifact remains failed until the
normal completion checks succeed; diagnostics never establish deliverability.

The diagnostic projection contains no prompt, objective, criterion text, artifact
body, tool arguments/output or free-form error. Existing legacy artifact sections
still include their original prompt and result. Inspect the artifact explicitly;
the diagnostic is not automatically echoed into the parent model's tool context.

Each projection is capped at 32 KiB of compact UTF-8 JSON, 32 nodes, 128 member rows,
128 criterion receipts, 256 evidence references and 32 dependencies per member.
Unsafe or overlong identifiers become full SHA-256 references rather than truncated
identities. Usage is labelled `cli-provider-wrapper`, never summed across parent and
child snapshots, and is not complete billing evidence. A separately owned member
runtime is `observed` when its runner reports each model response's usage, as the
chat's tool-capable runners do, and `not-observed` otherwise. Existing saved records
without this field still load.

---

*Maintainers: if you edit the commands or flags this page names, run
`pnpm --filter @omega/cli exec vitest run src/chat/docs-examples.test.ts`. It executes and resolves
every snippet here against the real code, so keeping it green keeps this README honest.*
