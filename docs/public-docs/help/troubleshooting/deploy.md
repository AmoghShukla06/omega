# Deploy
<!-- page: type=troubleshooting status=ready applies-to=sdk,cli,web -->

Errors when you run Omega as a service: workers, deployment checks, logins on a host with no terminal, the web console and the client for a managed server. Container and cluster errors are on [Docker](../../deploy/docker.md#if-something-goes-wrong) and [Kubernetes](../../deploy/kubernetes.md#if-something-goes-wrong).

## `omega serve needs a bearer token.`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/what-you-see.ts serve -->
```console
$ omega serve
omega serve needs a bearer token. Give it with --token-file <path> (or --token-file <path> --create-token-file to make one) or the OMEGA_SERVE_TOKEN variable. A token is 32 random bytes in base64url, for example: node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
(exit status 1)
```

**Why.** `omega serve` serves a Studio project (the entries of its `omega.studio.json`) in production and requires a bearer token to start: every request but those the [server contract](../../../../packages/agent-server/README.md) lists must carry it. It reads the token from `--token-file` or `OMEGA_SERVE_TOKEN`, not from a token value on the command line. The Omega runtime API server that `--server` commands call is a different server, provided by the managed Future AGI service.

**Fix.** Give `omega serve` a token file (`--token-file <path> --create-token-file` writes a new one, 0600), or use `omega deploy --local-docker`, which makes one for the deployment. To run agent specs without a server, queue runs in a run store and drain them with a worker you supervise, or embed the runtime in a server of your own:

<!-- verified-by: examples/docs/deploy/self-hosting/host-check.test.ts -->
```bash
omega run --spec omega.agent.json --input "Digest for today" --durable --queued --run-store .omega/runs.sqlite
omega worker --run-store .omega/runs.sqlite --worker-id host-1 --max-runs 1
```

**Related:** [Self-hosting](../../deploy/self-hosting.md#queue-runs-and-drain-them-with-a-worker) · [Embed an agent in a Node server](../../deploy/embed-in-a-node-server.md)

<details><summary>Source</summary>

The token check: `packages/agent-server/src/serve/token.ts:97`.

</details>

## `Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions provider.`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/what-you-see.ts missing-base-url -->
```console
$ omega worker --run-store .omega/runs.sqlite --provider chat-completions --max-runs 1
Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions provider.
(exit status 1)
```

**Why.** `--provider chat-completions` talks to an OpenAI-compatible endpoint, and it has no default URL.

**Fix.** Set `OMEGA_MODEL_BASE_URL` and `OMEGA_MODEL` in the worker's environment, as the next entry's fix does, or pass `--base-url` and `--model`.

**Related:** [Point the worker at a real model](../../deploy/self-hosting.md#point-the-worker-at-a-real-model)

<details><summary>Source</summary>

`packages/cli/src/cli-main.ts:7739-7748`.

</details>

## `$.model: No provider is registered for model '<model>'.` from a worker

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/what-you-see.ts provider-id -->
```console
$ OMEGA_MODEL_BASE_URL=http://127.0.0.1:<port>/v1 OMEGA_MODEL=local-model omega worker --run-store .omega/runs.sqlite --provider chat-completions --max-runs 1
Worker: omega-worker-<pid>
Provider: omega-gateway
Run store: .omega/runs.sqlite
Dispatched: 1
Stopped: max-runs
Trace events: 5

- durable_run_<id>: failed (Agent contract blocked:
$.model: No provider is registered for model 'digest-model'. Pass --provider-id digest-model on omega worker, or queue the run with --backend <vendor> --model digest-model.)
Hint: no provider serves model 'digest-model'. Start omega worker with --provider <kind> --model digest-model, or add --provider-id digest-model to serve it with this worker's provider.

Exit 2: 1 drained run failed: durable_run_<id>
(exit status 2)
```

**Why.** A worker registers its provider under `--provider-id`, `omega-gateway` by default, and, without `--provider-id`, also under the model it runs (`--model`, else `OMEGA_MODEL`). The queued spec's `model` names a model this worker does not run, so the agent contract blocks the run. The run is `failed`, the worker exits 2, and the `Hint:` line names the flags that serve the model.

**Fix.** A `failed` run is terminal: correcting the worker does not requeue it. Submit a new run with the original spec, input and run store:

<!-- verified-by: examples/docs/help/troubleshooting/hl2/deploy/what-you-see.test.ts -->
```bash
omega run --spec omega.agent.json --input "Digest for today" --durable --queued --run-store .omega/runs.sqlite
```

Then start the worker on the model the spec's `model` names. `--provider-id` only renames the worker's provider, which still sends its own model, so use it only when the worker already runs that model under another name:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/what-you-see.ts fix-provider-id -->
```console
$ OMEGA_MODEL_BASE_URL=http://127.0.0.1:<port>/v1 OMEGA_MODEL=local-model omega worker --run-store .omega/runs.sqlite --provider chat-completions --model digest-model --max-runs 1
Worker: omega-worker-<pid>
Provider: omega-gateway
Run store: .omega/runs.sqlite
Dispatched: 1
Stopped: max-runs
Trace events: 13

- durable_run_<id>: succeeded

Exit 0: Drained 1 run; none failed.
```

**Related:** [Durable runs from the CLI](../../orchestration/durable-runs.md#durable-runs-from-the-cli) · [Exit codes](../../reference/exit-codes.md#workflows-and-workers)

<details><summary>Source</summary>

The provider id (`packages/cli/src/cli-main.ts:7739-7740`) and the worker's exit code (`packages/cli/src/worker-exit-code.ts:50-62`).

</details>

## `Omega server at <url> is unreachable: nothing is listening there (connection refused).`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/what-you-see.ts server-unreachable -->
```console
$ omega worker --server http://127.0.0.1:<port> --max-runs 1
Omega server at http://127.0.0.1:<port> is unreachable: nothing is listening there (connection refused). Host 127.0.0.1, port <port>. POST /runs/claim-next did not run. The request was never sent, so nothing on the server changed. Start an Omega runtime server (the hosted one is part of the hosted Future AGI product, not included in the open-source packages; this CLI's `omega serve` serves a Studio project, not this API), or pass --server <url> pointing at a running Omega server.
(exit status 1)
```

**Why.** With `--server`, a worker claims runs from an Omega server over HTTP, and nothing answered at that address. The message names the cause and says the request was not sent.

**Fix.** Point `--server` at a running server, or drop it and drain a local run store, as in the first entry's fix.

**Related:** [What reaches the managed product](../../concepts/open-core.md#how-it-works)

<details><summary>Source</summary>

`omegaServerUnreachableMessage` (`packages/cli/src/omega-server-unreachable.ts:85-100`), and the causes, the "never sent" sentence and the remedy it joins (`packages/cli/src/omega-server-unreachable.ts:20-41`).

</details>

## `Deployment not ready: Deployment target <id> health check failed.`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/what-you-see.ts health -->
```console
$ omega deployment check --id support-api --kind kubernetes --environment production --endpoint http://127.0.0.1:<port>/healthz --expected-status 200 --out deployment.json
Deployment not ready: Deployment target support-api health check failed.
(exit status 1)

$ node -p 'require("./deployment.json").health.error'
fetch failed
```

**Why.** `omega deployment check` sent one `GET` to `--endpoint`, and no answer arrived: nothing listened (as here), the host did not resolve, or the answer took longer than `--timeout-ms` (5 seconds by default). An answer that arrives but is not a 2xx that `--expected-status` names, or lacks the `--expected-body-contains` text, fails with `… responded but missed health expectations (<status>).` instead. The command exits 1, and `--out` keeps the reason in `health.error`.

**Fix.** Read the reason as above, then check the URL the way the command does:

```text title="Not run by CI: your deployment's URL"
curl -i "$HEALTH_URL"
```

**Related:** [Check a deployment](../../how-to/production/check-a-deployment.md)

<details><summary>Source</summary>

The request and its checks (`packages/core/src/deployments.ts:402-412`), the two failure summaries (`packages/core/src/deployments.ts:426`, `packages/core/src/deployments.ts:433-442`), the flags (`packages/cli/src/deployment-command.ts:160-168`), and the exit status and `--out` file (`packages/cli/src/deployment-command.ts:76-97`).

</details>

## `Deployment not ready: Deployment adapter <adapter> has N readiness findings for <id>.`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/what-you-see.ts readiness -->
```console
$ omega deployment check --id support-api --kind kubernetes --environment production --endpoint http://127.0.0.1:<port>/healthz --expected-status 200 --adapter kubernetes --required-capability health_check,rollback --observed-capability health_check --credential-ref OPENAI_API_KEY --out deployment.json
Deployment not ready: Deployment adapter kubernetes has 3 readiness findings for support-api.
(exit status 1)

$ node -e 'for (const f of require("./deployment.json").target.metadata.deploymentAdapterReadiness.findings) console.log(f.kind, "-", f.summary)'
missing_capability - Deployment adapter kubernetes is missing required capability rollback.
missing_credential - Deployment adapter kubernetes is missing credential ref OPENAI_API_KEY.
missing_rollback - Deployment adapter kubernetes requires rollback proof before launch.
```

**Why.** The endpoint was healthy, but the deployment lacks something the check requires: a capability you listed as required and not observed, a credential reference not resolved, or a rollback target. The second command lists each finding from the `--out` file.

**Fix.** Resolve each finding: pass `--observed-capability` for what the deployment has, `--resolved-credential-ref` for each credential it can read, and `--rollback-ref` when `rollback` is required.

**Related:** [Check a deployment](../../how-to/production/check-a-deployment.md)

<details><summary>Source</summary>

`packages/cli/src/deployment-command.ts:76-97`.

</details>

## `Refusing without acknowledgment. Re-run interactively, or use --api-key.`

**What you see** from a subscription login on a host with no terminal (a container or CI job), after a warning:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/what-you-see.ts login -->
```console
$ omega login openai --oauth < /dev/null
Refusing without acknowledgment. Re-run interactively, pass `--accept-subscription-terms`, or use `--api-key`.
(exit status 1)
```

**Why.** The ChatGPT subscription login (`omega login openai --oauth`, or `--reuse` for a Codex login) asks you to acknowledge a warning first, and with no terminal there is no one to answer. Nothing is stored. Inside `omega chat` this message does not appear: the ChatGPT row of the login menu asks on a card in the chat instead ([Set up and log in](../../chat/setup-and-login.md#log-in)).

**Fix.** On a server, use an API key: `omega login <vendor> --api-key`, or the vendor's key variable in the service's environment.

**Related:** [Keep state and pass credentials](../../deploy/docker.md#keep-state-and-pass-credentials)

<details><summary>Source</summary>

`packages/cli/src/auth-command.ts:1068-1099`; the chat's card answers it at `packages/cli/src/chat/tui/oauth-login-relay.ts:65-111`.

</details>

## `omega web` answers `403` with `"error":"forbidden"`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/deploy/web.ts -->
```text
own page:        200
other origin:    403 {"error":"forbidden","reason":"cross-origin request from \"https://evil.example\" refused (only this server's own page may call it)"}
other Host name: 403 {"error":"forbidden","reason":"Host \"evil.example\" is not this local server (use 127.0.0.1, localhost or [::1])"}
```

**Why.** The console refuses a request whose `Origin` is not its own page, and on a loopback bind one whose `Host` is not a loopback name. A page opened through another host name gets the second refusal.

**Fix.** Open the console at the address it printed. To reach it from another machine, forward the port over SSH:

```text title="Not run by CI: it connects to your server"
ssh -L 8080:127.0.0.1:8080 you@server
```

**Related:** [Security](../../deploy/web-gui.md#security)

<details><summary>Source</summary>

`packages/cli/src/web-command.ts:331-366` and `packages/cli/src/web-command.ts:468-482`.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Some open-source servers listen over plain HTTP. [Details](../known-issues.md#some-open-source-servers-listen-over-plain-http)

## Related

<!-- cards -->
- [Self-hosting](../../deploy/self-hosting.md): what the open-source packages run, and where state lives.
- [Run the CLI in Docker](../../deploy/docker.md): the image and its own errors.
- [Deploy on Kubernetes](../../deploy/kubernetes.md): manifests, Helm and lease errors.
- [Web console](../../deploy/web-gui.md): `omega web` and its security checks.
<!-- /cards -->
