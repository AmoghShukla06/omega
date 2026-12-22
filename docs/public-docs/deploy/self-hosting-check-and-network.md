# Self-hosting check, network and alternatives
<!-- page: type=reference status=ready applies-to=cli,sdk -->

## When not to use

- **A managed server with accounts.** Future AGI operates this service ([Use Omega with the Future AGI platform](managed-offering.md)).
- **Services ask questions over HTTP.** Embed the agent ([Embed an agent in a Node server](embed-in-a-node-server.md)).
- **Tenants across nodes.** See [Run several nodes](multinode.md).

## Check that it works

### With the installed `omega` CLI

Save the `omega.agent.json` spec above and run it directly with the keyless `echo` model to verify the CLI and durable worker queue on your host:

<!-- verified-by: examples/docs/deploy/self-hosting/host-check.test.ts -->
```bash
omega run --spec omega.agent.json --input "Digest for today"
omega run --spec omega.agent.json --input "Digest for today" --durable --queued --run-store .omega/runs.sqlite
omega worker --run-store .omega/runs.sqlite --worker-id host-1 --max-runs 1
```

Expected output:

<!-- verified-by: examples/docs/deploy/self-hosting/host-check.test.ts -->
```text
$ omega run --spec omega.agent.json --input "Digest for today"
echo: Digest for today

$ omega run --spec omega.agent.json --input "Digest for today" --durable --queued --run-store .omega/runs.sqlite

Durable run: durable_run_1
Run store: .omega/runs.sqlite

$ omega worker --run-store .omega/runs.sqlite --worker-id host-1 --max-runs 1
Worker: host-1
Provider: echo
Run store: .omega/runs.sqlite
Dispatched: 1
Stopped: max-runs
Trace events: 8

- durable_run_1: succeeded

Exit 0: Drained 1 run; none failed.
```

### In a source checkout (maintainer harness)

From a built `future-agi/omega` checkout, the repository harness runs the full check (writing the spec, queueing and draining one run, listing remaining state, and verifying tokenless `omega serve` refuses to start):

<!-- verified-by: examples/docs/deploy/self-hosting/host-check.test.ts -->
```bash
node --import tsx examples/docs/deploy/self-hosting/host-check.ts
```

<!-- output-of: node --import tsx examples/docs/deploy/self-hosting/host-check.ts -->
```console
$ omega run --spec omega.agent.json --input "Digest for today" --durable --queued --run-store .omega/runs.sqlite

Durable run: durable_run_1
Run store: .omega/runs.sqlite

$ omega worker --run-store .omega/runs.sqlite --worker-id host-1 --max-runs 1
Worker: host-1
Provider: echo
Run store: .omega/runs.sqlite
Dispatched: 1
Stopped: max-runs
Trace events: 8

- durable_run_1: succeeded

Exit 0: Drained 1 run; none failed.

$ find .omega -type f
.omega/runs.sqlite

$ omega serve
omega serve needs a bearer token. Give it with --token-file <path> (or --token-file <path> --create-token-file to make one) or the OMEGA_SERVE_TOKEN variable. A token is 32 random bytes in base64url, for example: node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
(exit status 1)
```

The file listing shows only the run store. The `omega serve` command serves a Studio project and requires a token.

## Network: what Omega contacts on its own

Beyond configured model endpoints, tools and collectors, `omega chat` automatically checks for updates and refreshes its model list (the models.dev catalog and each connected provider's own model list, at most every 6 hours). Neither request runs for `omega run`, `omega worker`, `omega web` or `omega gateway`. Set `OMEGA_NO_UPDATE_CHECK=1` and `OMEGA_OFFLINE=1` on servers anyway; see [Installation](../get-started/installation.md#what-omega-contacts-on-its-own). Setting both `FI_API_KEY` and `FI_SECRET_KEY` opts every run into [Future AGI tracing](../integrations/observability/futureagi.md); without them, nothing goes there.

Outside git checkouts, including Docker images, `omega update` uses `OMEGA_RELEASE_BASE_URL` first, then `releaseBaseUrl` in the user config (`~/.omega/config.json` by default), then an installer-recorded release source when the install ownership check accepts it. There is no default release server. If none supplies one, it prints `no release server is configured, so there is nothing to check (no network request was made)` and exits 1. If one of these settings holds a value that is not an http(s) address, it names that setting, makes no request and exits 1.

<details><summary>Source</summary>

The CLI's list of its automatic requests and their opt-outs is `packages/cli/src/chat/privacy-surface.ts:31-54`. The update check starts from `omega chat` only (`packages/cli/src/chat-command.ts:622`, `packages/cli/src/chat-command/update-notice.ts:31-48`) and stops at a non-empty `OMEGA_NO_UPDATE_CHECK` (`packages/cli/src/update/update-command.ts:751-753`). The full-screen chat loads the catalog (`packages/cli/src/chat/tui/App.tsx:1442-1446`), which stays off the network with `OMEGA_OFFLINE=1` (`packages/cli/src/connect/models-dev.ts:182-183`). The release server is resolved from the environment, then the persisted config, with no default (`packages/cli/src/update/release-source.ts:114-121`, `packages/cli/src/update/release-source.ts:335-379`). The update command first applies the installer-recorded fallback, subject to the install ownership check (`packages/cli/src/update/installer-release-source.ts:54-88`, `packages/cli/src/update/update-command.ts:420-423`). With no source, a user-invoked update prints the explanation and exits 1 (`packages/cli/src/update/update-command.ts:359-361`, `packages/cli/src/update/update-command.ts:424-427`).

</details>
