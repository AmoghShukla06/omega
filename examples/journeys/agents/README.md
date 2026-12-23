# Agents journey: serve, Studio, local deploy, call it

One agent, from an installed `omega` to a call on its local Docker deployment. The agent answers through `fake-model.mjs`, a scripted stand-in for an Ollama server on this machine, so no model provider is called.

| File | What it is |
| --- | --- |
| `walk.sh` | The whole walk as one script. It exits 0 when every step passed |
| `walk.mjs` | The browser steps, in headless Chromium through Playwright |
| `fake-model.mjs` | The scripted model: `POST /api/chat`, answering `Scripted reply from the local fake model. You said: <your message>` |
| `omega.agent.json` | The agent: `Support`, on `ollama:journey-fake` |

## Before you start

Node 22.18 or later, pnpm 10.12.1, a clone of the repository ([Installation](../../../docs/public-docs/get-started/installation.md)), Docker on Linux, and Playwright with Chromium. The fake model listens on the `docker0` bridge gateway, which Docker Desktop keeps inside its VM. After `pnpm install` at the repository root, the walk finds Playwright in the workspace (`packages/studio-ui` depends on it); install Chromium once with `pnpm --filter @omega/studio-ui exec playwright install chromium`. To use another Playwright, set `OMEGA_WALK_PLAYWRIGHT` to its `index.mjs`, for example `<checkout>/node_modules/.pnpm/playwright@1.60.0/node_modules/playwright/index.mjs`. When none loads, the walk's `Playwright loads` check fails and prints each place it looked with the error it got there.

## Run the whole walk

| Run | You see | If it fails | Source |
| --- | --- | --- | --- |
| `examples/journeys/agents/walk.sh` from the checkout | `CHECK ok` lines, then `WALK PASSED (transcript <work>/transcript.txt)` | The `CHECK FAIL` line names the step; its output is in `<work>/logs/`. `--keep-going` walks on past a failed step | `walk.sh` |
| `walk.sh --no-build` | The same walk on the checkout's current build: `pnpm pack:cli --no-build` bundles and packs it | A stale build: run it without `--no-build` | `walk.sh` |

## The steps a user runs

In the commands below, `omega` is the installed CLI, and `<fake>` is the address `fake-model.mjs` prints.

| Step | Run | You see | If it fails | Source |
| --- | --- | --- | --- | --- |
| 1. Pack | `pnpm pack:cli --out <packs>` at the repository root: it installs and builds the workspace, bundles the CLI and runs `npm pack` of `packages/cli/dist-bundle` | After pnpm's own `>` header, seven lines: `pack-cli: step 1/4` to `step 4/4`, `pack-cli: the steps' output is in <packs>/pack-cli.log`, `CLI tarball: <packs>/omega-cli-1.9.0.tgz`, then the install line, `npm install -g <packs>/omega-cli-1.9.0.tgz` | The log's last 20 lines, then `pack-cli: step <n> (<step>) failed with exit <code>; its output is in <packs>/pack-cli.log`. `npm pack` in `packages/cli` itself stops with `EUNSUPPORTEDPROTOCOL`; pack the bundle with `pnpm pack:cli` | `scripts/pack-cli.mjs` |
| 2. Install | The last line it printed, here with a fresh prefix: `npm install -g --prefix <dir> <packs>/omega-cli-1.9.0.tgz` | `omega --version` prints `1.9.0` | `omega requires Node.js 22.18 or later`: install Node 22.18 or later first | `packages/cli/scripts/bundle.mjs` |
| 3. Fake model | `node fake-model.mjs 127.0.0.1 0` | `fake model listening on http://127.0.0.1:<port>` | `EADDRINUSE`: give another port than `0` | `fake-model.mjs` |
| 4. Serve | `OLLAMA_HOST=<fake> omega serve --token-file .omega/serve/token --create-token-file` in a folder with `omega.agent.json` | `  Studio  http://127.0.0.1:8080/`, in the `Ready:` block | `omega serve needs a bearer token`: add `--token-file` | [`omega serve`](../../../docs/public-docs/reference/cli/serve.md) |
| 5. Studio | Open the printed Studio URL, paste the contents of `.omega/serve/token`, message Support | `Studio needs the server token.`, then the Support card, then the scripted reply | `That server token was not accepted. Check it and paste it again. If it still fails, ask your operator for a new server token.`: paste the file's contents, not its `sha256:` digest | `packages/studio-ui/src/connection/reconnect-copy.ts` |
| 6. Deploy | `omega deploy --local-docker --env OLLAMA_HOST=http://<bridge gateway>:<port>`, managed, the default | `Building the runtime image ... from this omega's own package`, then `Deployed <name> revision 1 to local Docker`, the URL, `Call it` with the call line, and `Next steps`. This first-deploy summary prints no token file row and no health line; the call line's `--token-file` names the token file | `was built for an older omega serve`: add `--rebuild-runtime`, as it says | [`omega deploy`](../../../docs/public-docs/reference/cli/deploy.md#from-an-installed-omega) |
| 7. Call it | The health check, `printf 'Authorization: Bearer %s\n' "$(cat <token file>)" \| curl -H @- <url>/health` (the walk writes it from the printed URL and token file when the summary prints none, and fails the step when it finds neither), then the printed `omega runs create --entry agent --input '"Hello"' --wait --server <url> --token-file <token file>` line, as printed | `"status":"ok"`, then the agent's answer as plain text: `Scripted reply from the local fake model. You said: Hello` | `<run id>  failed` and an `error:` line, exit 1: the model address is not one the container reaches | [`omega runs`](../../../docs/public-docs/reference/cli/runs.md#start-list-and-read-runs) |
| 8. Status, stop and start | `omega deploy status --local-docker`, `omega deploy stop --local-docker --yes`, then `omega deploy start --local-docker --yes` | `<name>: revision 1 running, health 200 ok` (exit 0), `Stopped <name> (new runs refused; the container keeps running)`, then `Started <name>: <url>` and the call line answers again | Exit 1 from status after the start: the first line says why | [`omega deploy`](../../../docs/public-docs/reference/cli/deploy.md#omega-deploy-status) |

For step 6, the fake model listens on the Docker bridge gateway, which `docker network inspect bridge` prints. An earlier omega's runtime image on the same Docker host is reused as it is. So the walk adds `--rebuild-runtime --runtime-image omega-journey-runtime:walk-<pid>`: it builds the runtime from the omega it installed, into its own tag, and removes the tag at the end. Inside the container, `127.0.0.1` is the container itself. Nothing in the walk runs a privileged container or uses the host network.

## The Studio button

Studio's Deploy button deploys from `omega dev`, not from `omega serve`. From an installed omega it runs the managed default under the project's default name, and the panel says `Deployed.` It builds `omega-serve-runtime:local` when that tag is missing. The walk tears that deployment down at the end, and removes the tag when the walk built it. When the panel says `The deployment did not finish`, the `omega dev` terminal prints `Studio Deploy:` lines that say why.
