# Host Omega yourself
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/self-hosting applies-to=cli,sdk -->

Run agents from open-source Omega on machines you control, as CLI processes or inside your own Node service, and keep their state and credentials where a restart cannot lose them.

> **Self-hosted tracing:** For Omega or the Future AGI SDKs' default HTTP transport, set `FI_TRACES_URL` to your own collector's full traces URL, for example `http://localhost:4318/tracer/v1/traces` on the Compose host (not Django's port 8000), before or together with `FI_API_KEY` and `FI_SECRET_KEY`.
>
> Keep `FI_BASE_URL` as the Future AGI API address. With neither set, trace content and both keys go to Future AGI cloud.
>
> Compose publishes port 4318 only on loopback; containers and remote clients need a collector address they can reach.

## When to use

- **Scheduled runs on your server.** Queue them and drain them with a worker ([Queue runs](#queue-runs-and-drain-them-with-a-worker), [Run it on a schedule](#run-it-on-a-schedule)).
- **A model you host.** Point the worker at it ([Point the worker at a real model](#point-the-worker-at-a-real-model)).
- **Data that stays on your machines.** Keep `.omega/` on durable storage ([State and secrets](#state-and-secrets)).

<details><summary>Source</summary>

`examples/docs/deploy/self-hosting/worker.live.test.ts` runs the "Point the worker at a real model" step against a local Ollama: `OMEGA_DOCS_LIVE_OLLAMA=qwen2.5:0.5b node --import tsx --test examples/docs/deploy/self-hosting/worker.live.test.ts`. CI does not run it. In a recorded run, `omega worker --provider chat-completions --provider-id local-llm` printed `Provider: local-llm`, `- durable_run_1: succeeded` and `Exit 0: Drained 1 run; none failed.`

</details>

## When not to use

See [When not to use](self-hosting-check-and-network.md#when-not-to-use).

## Before you start

- A host meeting [What you need on the host](#what-you-need-on-the-host) with the `omega` CLI installed (`npm install -g @future-agi/omega` or `install.sh`; see [Installation](../get-started/installation.md)). In a source checkout you can also invoke it as `node packages/cli/dist/index.js`.
- [What you can run](#what-you-can-run) lists open-source processes; no Omega runtime API server is provided.

## Steps

<!-- steps -->
### Keep the agent in a spec file

A spec is an agent JSON file read by `omega run`, `omega worker` and `omega validate`. This example uses the built-in, keyless `echo` model:

<!-- include: examples/cookbook/41-nightly-scheduled-agent/omega.agent.json -->
```json
{
  "id": "nightly-digest",
  "name": "Nightly digest",
  "instructions": "Write tonight's digest of the day's support tickets in three bullet points.",
  "model": "echo"
}
```

### Queue runs and drain them with a worker

`omega run --durable --queued` stores a run in a run store; `omega worker` claims queued runs and executes them. Several workers can drain one store, and no two claim the same run:

<!-- verified-by: examples/docs/deploy/self-hosting/host-check.test.ts -->
```bash
omega run --spec omega.agent.json --input "Digest for today" --durable --queued --run-store .omega/runs.sqlite
omega worker --run-store .omega/runs.sqlite --worker-id host-1 --max-runs 1
```

### Point the worker at a real model

The worker serves one provider: `echo`, `chat-completions`, `anthropic`, `vertex`, or a vendor such as `bedrock` with `--model`. A queued spec's `model` must equal the provider id: for `local-llm`, pass `--provider-id local-llm`.

> [!CAUTION]
> These workers call model endpoints with your key, billing its account.

```text title="Not run by CI: a worker for an OpenAI-compatible endpoint"
OMEGA_MODEL_BASE_URL=https://llm.internal/v1 OMEGA_MODEL=qwen3-32b OMEGA_MODEL_API_KEY="<your key>" \
  omega worker --run-store .omega/runs.sqlite --provider chat-completions --provider-id local-llm --watch
```

### Keep state on durable storage

Keep `<workspace>/.omega/` on durable storage, but do not treat that mount as a workspace migration.

**Omega Agents sessions and memory:** Stored sessions and memory scopes bind to the workspace directory's canonical real path, filesystem device, and inode. If replacing a container, rehosting, or remounting changes any of those three values, existing sessions and memory scopes are refused.

Restarting the same container with the same volume continues saved state when all three values and session configuration match. Interrupted sessions are refused and not replayed.

**Recovery limit:** No identity-changing container replacement or rehost recovery is supported. Do not hand-edit stored identities or remove checks; no command or API rebinds stored state to a new workspace identity.

Pass keys as environment variables, and keep `~/.omega/connect.json` off images. [State and secrets](#state-and-secrets) lists every file.

### Run it on a schedule

The CLI has no scheduler that runs by itself: cron starts each tick. [Cookbook 41](../../../examples/cookbook/41-nightly-scheduled-agent/README.md) queues a nightly run at most once per night and drains it, and [Durable runs](../orchestration/durable-runs.md#when-a-worker-dies-stale-recovery) puts a killed worker's run back in the queue.
<!-- /steps -->

<details><summary>Source</summary>

`omega run --durable --queued` submits to the run store (`packages/cli/src/cli-main.ts:1540-1554`). The worker's providers and their default ids are `packages/cli/src/cli-main.ts:7822-7888`, and a claim is atomic, so several workers can drain one store ([Durable runs](../orchestration/durable-runs.md#durable-runs-and-workers)).

</details>

## Check that it works

See [Check that it works](self-hosting-check-and-network.md#check-that-it-works).

## What you can run

| You want | Run | State it keeps | Read |
| --- | --- | --- | --- |
| One agent run from a script or CI | `omega run --spec … --input …` | None | [Agents](../components/agents.md) |
| Background runs, drained by workers | `omega run --durable --queued`, then `omega worker --run-store …` | A JSON or SQLite run store | [Durable runs](../orchestration/durable-runs.md) |
| An agent on a schedule | cron runs `omega durable-task due-run` and `omega worker` | The run store, plus your schedule file | [Cookbook 41](../../../examples/cookbook/41-nightly-scheduled-agent/README.md) |
| An agent inside your own service | `runAgent` or `createOmega` in your Node program | Whatever stores you give it | [Embed in a Node server](embed-in-a-node-server.md) |
| Agents on a model server you run | `--provider chat-completions` on the worker, or an OpenAI-compatible provider in code | None | [Use a local model](../how-to/models/use-a-local-model.md) |
| A browser chat on your own machine | `omega web` on `127.0.0.1` | In memory | [Web console](web-gui.md) |
| Your own assistant on Telegram | `omega gateway --platform telegram --allow <id>` | `<workspace>/.omega/` | [Telegram DM bot](gateway-bot.md) |
| Several server processes that split tenants | `examples/multinode/node.mjs` and `router.mjs` | A SQLite or Postgres lease store | [Multinode](multinode.md) |
| A Studio project as a production server | `omega serve --token-file <path>`, or `omega deploy --local-docker` to run it in Docker | A SQLite run store (`--store`); with `--run-store-url postgres://…` the runs, their events, threads, keys and notices are on Postgres and the rest stays in `--store` | [`packages/agent-server`](../../../packages/agent-server/README.md) |
| The CLI in a container | the root `Dockerfile` | What you mount | [Docker](docker.md) |
| Traces in your own collector | `OTEL_EXPORTER_OTLP_ENDPOINT` | None | [Environment variables](../reference/env.md#tracing) |

These commands require a managed Future AGI server; the public CLI refuses or requests `--server`:

| Command | What the public CLI does |
| --- | --- |
| `omega personal start` | Prints `… is not included in the public CLI. It needs a hosted Omega server (--server), which is part of the hosted Future AGI product, not included in the open-source packages.` and exits 1 |
| `omega worker --server <url>` | Claims runs from that server's queue; with no server there, exits 1 |
| `omega runtime-session …`, `omega realtime …`, `omega permissions watch` | Asks for `--server` and exits 1 |
| `omega os …` | Calls an OS daemon at `OMEGA_OS_URL`; with none reachable, exits 1 |
| `omega gateway connect \| approve \| status \| disconnect` | Writes and reads the gateway server's configuration in `~/.omega/` |

[Open core](../concepts/open-core.md) explains the split, and the [CLI reference](../reference/cli.md) marks each command that needs a server.

<details><summary>Source</summary>

`examples/docs/deploy/self-hosting/host-check.test.ts` runs every refusal in the second table. The `personal start` refusal is `packages/cli/src/cli-main.ts:782-785`; `omega serve`'s token check is `packages/agent-server/src/serve/token.ts:97`.

</details>

## What you need on the host

| Need | Why |
| --- | --- |
| Node.js <!-- n: node-tested -->22<!-- /n -->, release 22.18 or later | The SQLite stores use `node:sqlite`. CI tests on this major |
| pnpm <!-- n: pnpm-version -->10.12.1<!-- /n --> | The version pinned in the root `package.json`, for the build |
| A built checkout, for CLI use and repository examples | Follow [Installation](../get-started/installation.md#clone-and-build) to clone, install dependencies and build |
| `psql`, for the memory event log's Postgres store, and as a fallback for the harness Postgres stores | The memory event log runs one `psql` per statement. The harness stores (leases, work queue, society, process kernel, promotion ledger, node registry) keep one connection in a worker thread and run `psql` only with `OMEGA_POSTGRES_BRIDGE=psql`, a `psqlCommand`, or a connection the worker cannot open |

<details><summary>Source</summary>

The SQLite stores load `node:sqlite` and refuse to open without it, as the core stores (`packages/core/src/sqlite.ts:2566-2577`) and the lease store (`packages/core/src/harness-os/tenant-lease/sqlite-store.ts:387-398`) show; [Installation](../get-started/installation.md) gives the Node.js release that ships it. The pnpm version is the `packageManager` field (`package.json:143`). The installation guide builds and runs the checkout (`docs/public-docs/get-started/installation.md:80-105`); configured npm coordinates are declared in `release/distribution.json:2-7`, and publication receipts for the shipped `@future-agi/omega*` packages are recorded in `release/npm-publish-receipts.json`. Each query of the memory event log's default Postgres bridge is one `psql` process (`packages/memory/src/event-log/postgres-store.ts:322-358`); the harness stores share the worker-thread bridge in `packages/core/src/harness-os/runtime/psql-bridge.ts`.

</details>

## State and secrets

| Path | Written by | Treat it as |
| --- | --- | --- |
| `<workspace>/.omega/` | `omega run --durable`, `omega worker`, `omega chat`, `omega gateway`, `omega release` and others | Application state: run stores, chat memory and sessions, releases. Mount it on durable storage; for Omega Agents sessions and memory, also observe the [workspace-identity constraint and recovery limit](#keep-state-on-durable-storage) |
| `~/.omega/connect.json` | `omega login`, `omega setup`, `omega auth` | A secret: stored model credentials, mode `0600` in a `0700` directory |
| `~/.omega/store.key` | the first save of a run, session or approval file store when `OMEGA_STORE_KEY` is unset | A secret: the key that encrypts those stores, mode `0600`. Back it up with the stores; hosts or containers that share a store set the same `OMEGA_STORE_KEY` instead. It does not separate processes of one user ([Encryption at rest](../orchestration/durable-runs.md#encryption-at-rest)) |
| `~/.omega/config.json`, `~/.omega/providers.json` | `omega mcp`, you | Configuration; custom providers can hold keys |
| `~/.omega/update-check.json`, `~/.omega/models-dev.json` | the update check, full-screen `omega chat` | Caches |
| `$OMEGA_CONFIG_DIR` (or Linux `$XDG_CONFIG_HOME/omega`) | credentials and user configuration | Configuration; default remains `~/.omega` unless a split root is selected |
| `$OMEGA_STATE_DIR` (or Linux `$XDG_STATE_HOME/omega`) | live chat sessions and runtime state | State; default remains `~/.omega` unless a split root is selected |
| `$OMEGA_CACHE_DIR` (or Linux `$XDG_CACHE_HOME/omega`) | update and model-list caches | Safe-to-delete cache; it never contains credentials |
| `~/.omega/gateway.json`, `gateway-pairing.json`, `gateway-identity.json`, `gateway-salt` | `omega gateway connect \| approve`, the pairing gate | Secrets for the gateway server: bot tokens, webhook secrets, pairing records. Each is mode `0600`. The local Telegram bot does not read them |

See [Encrypted stores](encrypted-stores.md).

The command runs in `<workspace>`. Set `OMEGA_HOME` to keep all user data under one compatibility root, or set `OMEGA_CONFIG_DIR`, `OMEGA_STATE_DIR` and `OMEGA_CACHE_DIR` to split it. On Linux, the corresponding `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` roots are honored when the Omega-specific variables are unset. `OMEGA_PROFILE` puts named profiles in subdirectories. `omega doctor` prints the resolved folders. [Installation](../get-started/installation.md#what-gets-written-where) lists each command's writes.

On servers, log in with an API key or its environment variable. Without a terminal, ChatGPT subscription login (`omega login openai --oauth` or `--reuse`) prints `Refusing without acknowledgment.`, points to `--api-key`, stores nothing and exits 1.

<details><summary>Source</summary>

Credential file modes: `packages/cli/src/connect/store.ts:125-126`; the gateway files and their mode: `packages/gateway/src/fs-stores.ts:6-20`. `OMEGA_HOME` and `OMEGA_PROFILE`: `packages/cli/src/connect/store.ts:141-172`. The refusal without a terminal: `packages/cli/src/auth-command.ts:1006-1010`.

</details>

## Network: what Omega contacts on its own

See [Network](self-hosting-check-and-network.md#network-what-omega-contacts-on-its-own).

## How the pieces behave under failure

| Failure | What happens | Read |
| --- | --- | --- |
| A worker is killed during a run | The run stays `running`; a worker started with `--recover-stale-after-ms` puts it back in the queue, and it runs again from the start | [Durable runs](../orchestration/durable-runs.md#when-a-worker-dies-stale-recovery) |
| Cron misses a night | The next tick queues the missed night, once | [Cookbook 41](../../../examples/cookbook/41-nightly-scheduled-agent/README.md) |
| `omega web` restarts | Its sessions and in-memory memory are gone | [Web console](web-gui.md) |
| The Telegram bot restarts | Started again in the same working directory, it resumes its saved conversation; `--new-session` starts a fresh one | [Run a messaging bot as a service](gateway-bot.md) |
| A multinode node crashes | Its tenants wait for the lease to run out; its late writes are refused | [Multinode](multinode.md#how-it-behaves-under-failure) |

## If something goes wrong

| What you see | Why | Do this |
| --- | --- | --- |
| `omega serve needs a bearer token. …`, exit 1 | It does not start without one | Pass `--token-file <path> --create-token-file` |
| A worker run fails with `Agent contract blocked: $.model: No provider is registered for model '…'. Pass --provider-id … on omega worker, or queue the run with --backend <vendor> --model ….`, exit 2 | The spec's `model` is not a model this worker runs | Start the worker with `--model` equal to the spec's `model` (or pass `--provider-id` when the worker already runs that model), or queue with `--backend <vendor> --model …` |
| `Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions provider.`, exit 1 | The worker has no endpoint | Set `OMEGA_MODEL_BASE_URL`, or pass `--base-url` |
| `Refusing without acknowledgment. …`, exit 1 | A subscription login with no terminal | Use `omega login <vendor> --api-key`, or the vendor's key variable |

[Deployment troubleshooting](../help/troubleshooting/deploy.md) collects more.

> [!WARNING]
> **Limits.**
> - Open-source servers need a token beyond loopback but speak plain HTTP: put your own TLS in front of anything you expose. [Details](../help/known-issues.md#some-open-source-servers-listen-over-plain-http)
> - Workers, bots and nodes are plain processes: supervise and restart them yourself.
> - Run stores use JSON or SQLite files: workers sharing a store share one host. SQLite lease stores likewise serve one host.
> - Use the [source-checkout installation](../get-started/installation.md#clone-and-build) for the CLI and repository examples; the CLI does not provision infrastructure.

## Related

<!-- cards -->
- [Run the CLI in Docker](docker.md): the container image and what it holds.
- [Multinode](multinode.md): several nodes, each owning a set of tenants.
- [Operate memory stores](memory-operations.md): backups and restores.
- [Durable runs](../orchestration/durable-runs.md): run stores, workers and recovery.
<!-- /cards -->
