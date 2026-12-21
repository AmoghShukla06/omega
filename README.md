<a id="omega"></a>

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/omega-hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/omega-hero-light.png">
  <img alt="Omega — Next-generation framework for long-running, proactive, ever-running agent teams built to achieve goals and self-improve." src="docs/assets/readme/omega-hero-light.png" width="100%">
</picture>

<br>

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-34D399?style=flat-square&labelColor=0c0f19)](LICENSE)
[![Node runtime](https://img.shields.io/badge/node-%3E%3D22.18-4F7BFF?style=flat-square&labelColor=0c0f19&logo=nodedotjs&logoColor=8FB0FF)](docs/public-docs/get-started/installation.md)
[![TypeScript framework, Python client](https://img.shields.io/badge/TypeScript%20framework-Python%20client-4F7BFF?style=flat-square&labelColor=0c0f19&logo=typescript&logoColor=8FB0FF)](#python)
[![Docker Ready](https://img.shields.io/badge/docker-compose%20ready-34D399?style=flat-square&labelColor=0c0f19&logo=docker&logoColor=34D399)](docs/public-docs/deploy/docker.md)

<br>

[Docs](https://docs.futureagi.com/docs/omega/) · [Install](#option-a-install-with-npm-recommended) · [Quickstart](#60-second-quickstart) · [Code Examples](#build-in-typescript-multi-agent-teams--ever-running-agents) · [Evaluations](#frontier-benchmarks) · [Comparisons](#how-omega-compares-memory--agent-harnesses) · [Architecture](#architecture) · [Why Always Omega](#why-always-omega) · [Cookbook](examples/cookbook/README.md)

</div>

---

Many agent frameworks are built around a single request and response: you prompt, the agent answers, and the process ends. Work that spans hours or days, survives a crash, remembers across sessions, or involves a team of specialists needs more than that. Omega is built for that kind of work; [Why Omega](docs/public-docs/get-started/why-omega.md) compares it with other frameworks, including where they lead.

**Omega is the next-generation open-source TypeScript framework for long-running, proactive, ever-running agent teams built to achieve goals and self-improve.** Give an agent — or an entire autonomous organization — a goal, connect your tools and memory, and let them plan, act proactively on schedules and live events, persist across crashes, collaborate as a team, self-improve on verified outcomes, and drive real outcomes continuously.

<a id="python"></a>**Python:** agents, tools and teams are defined in TypeScript (Node.js 22.18+). From Python, call a served Omega agent with the zero-dependency [`omega-client`](docs/public-docs/deploy/connect-from-python.md) (`pip install omega-client`, against `omega serve`), or run an existing Python framework agent, such as a LangGraph graph, through the [framework adapters](docs/public-docs/deploy/frameworks/index.md).

- **Goal-driven autonomy** — hand over an objective, budget, and guardrails; Omega decomposes the mission into parallel tracks, delegates to specialists, adapts around obstacles, and keeps pushing until the goal is achieved.
- **Proactive & ever-running** — engineered for always-on agents that wake on webhooks, Slack/WhatsApp events, schedules, and sleep-time memory dreaming, surviving crashes across hours, days, and weeks via durable workflows and tenant leases.
- **True multi-agent teams** — scale from a single powerhouse agent to coordinated societies with specialist roles, peer collaboration, structured debate, elastic crews, shared spend budgets, and live steering.
- **Complete, unified stack** — native **Omega Memory** (<!-- n: memory-backends -->32<!-- /n --> pluggable stores, `10M+`-token horizon with opt-in reconstructive memory `reconstructive: true`, zero vector DB), `400` OSS connectors + virtual MCP router (`-82.04%` prompt tokens), isolated Docker/browser/desktop execution, <!-- n: connect-vendors -->35<!-- /n --> model providers, `44` TypeScript packages (`33` workspace packages) + Python client, auto-updating TUI (`omega chat`), and visual Studio.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/omega-constellation-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/omega-constellation-light.svg">
  <img alt="Omega autonomous team lifecycle: Set the Goal, Form the Team, Act Proactively, Run Forever, Ship Outcomes" src="docs/assets/readme/omega-constellation-light.svg" width="100%">
</picture>

<br>

<p><img src="docs/assets/readme/hero.gif" width="820" alt="Terminal recording: an autonomous three-agent SRE, Reviewer, and Developer team investigates a live checkout outage in parallel, dynamically spawns a follow-up specialist squad when the first lead proves downstream, traces deploy d-4812 setting payment timeout to 0 ms, and delivers the root cause and fix under one shared budget."></p>

<p><sub>Live runtime demo with scripted stand-ins playing the models; the multi-agent orchestration, team delegation, and budget engine are real. <a href="examples/docs/readme/hero-demo.ts">Read the script</a> · <a href="#build-in-typescript-multi-agent-teams--ever-running-agents">See TypeScript examples</a>.</sub></p>

</div>

## 60-Second Quickstart

Omega runs on macOS and Linux. CI tests Linux x64; macOS has no CI job yet. On Linux, the chat shell sandbox needs unprivileged user namespaces, which Ubuntu 23.10 and later restrict by default ([Installation](docs/public-docs/get-started/installation.md#before-you-start)). Windows support is partial: CI runs only the subagent tests there, and that job doesn't block merges ([Node versions and operating systems](docs/public-docs/help/versioning.md#node-versions-and-operating-systems)).

### Option A: Install with npm (recommended)

Install the `omega` CLI from npm. It needs Node.js <!-- n: node-declared -->>=22.18.0<!-- /n -->:

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
npm i -g @future-agi/omega
omega --version
```

No Node, or an older one? Homebrew installs Node for you:

<!-- verified-by: .github/workflows/publish.yml -->
```bash
# Linux: Homebrew builds this formula from source (no bottle yet), so first run: sudo apt-get install -y build-essential
brew install future-agi/tap/omega
```

Other ways to get Omega:

| Channel | Command | Use it when |
| --- | --- | --- |
| npx | `npx @future-agi/omega --version` | You want to try the CLI without installing it |
| GitHub Releases installer | `curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh \| sh -s -- --github` | You want a self-updating copy in `~/.local/bin/omega`, checked against `SHA256SUMS.txt` (needs the same Node as npm) |
| Docker | `docker pull ghcr.io/future-agi/omega-server:latest` | You want the server and Studio in containers: [Option B](#option-b-docker-stack-docker-compose-up) |
| Source | `./install.sh` in a clone | You want to work on Omega itself: [Option C](#option-c-build-from-source-cli-and-python-sdk) |
| TypeScript libraries | `npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory` | You build agents in code: [Build in TypeScript](#build-in-typescript-multi-agent-teams--ever-running-agents) |
| Python client | `pip install omega-client` | You call a served agent from Python. Use a venv; Debian and Ubuntu need `python3-venv` first |

<details>
<summary>Every install command in one block</summary>

<!-- verified-by: scripts/release/install-remote.test.mjs -->
```bash
# npm global install or zero-install npx
npm i -g @future-agi/omega
npx @future-agi/omega --version

# Or via Homebrew (macOS / Linux)
# Linux: Homebrew builds this formula from source (no bottle yet), so first run: sudo apt-get install -y build-essential
brew install future-agi/tap/omega

# TypeScript runtime, SDK, and Memory libraries (npm)
npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory

# Python client (PyPI; on PEP 668 externally-managed Linux/macOS Python, run inside a venv: python3 -m venv .venv && .venv/bin/pip install omega-client, or use uv/pipx; on Debian/Ubuntu first run sudo apt install python3-venv python3-pip)
pip install omega-client

# Prebuilt multi-arch container images (GHCR)
docker pull ghcr.io/future-agi/omega-server:1.0.1   # ghcr.io/future-agi/omega-*

# Or GitHub Releases installer (SHA-256 verified against SHA256SUMS.txt, self-updating → ~/.local/bin/omega; requires Node.js >=22.18.0 and exits non-zero if missing)
# Don't have Node 22.18+? Use Homebrew above (bundles Node 22) or install Node 22 first: nvm install 22  (https://nodejs.org)
sh -eu -c 'f=$(mktemp); trap "rm -f \"$f\"" EXIT; curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh -o "$f" && sh "$f" --github'
```

</details>

#### First run, no API key

The `echo` backend answers offline, so you can check the install before you add a key:

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
omega chat --backend echo "hello there"
```

It prints `Echo: hello there` and exits. To scaffold a project and open it in Studio, still with no key:

<!-- verified-by: examples/docs/get-started/project-dev.test.ts -->
```bash
omega init app
cd app && npm install
omega dev
```

`omega init app` writes a support-agent template that runs on the echo model. `omega dev` starts Studio on `127.0.0.1` and prints the link to open.

#### Connect a model

`omega setup` asks which provider you use, stores its key and names the default model. It needs an interactive terminal; in a script or CI it prints the non-interactive commands and exits.

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
omega setup          # guided provider setup (names the default model; change it with /model)
omega chat           # launch the interactive TUI chat
```

You can skip the wizard and pass a key through the environment. A key alone doesn't pick a provider, so name the model too:

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
export OPENAI_API_KEY=<your key>
omega chat --model openai:gpt-6.3-astra
```

To keep a key for later runs, use `omega login <vendor> --api-key --key <key>`. Omega connects to <!-- n: connect-vendors -->35<!-- /n --> model providers (Ollama among them), plus Vertex AI. Fast-path commands such as `--version` and `--help` start in `33.2 ms`, the TUI draws its first frame in `34.9 ms`, and a full interactive TUI boot takes about `1.5 s`.

> **Google Cloud users:** if no `--backend`, `--model` or saved backend picks a provider, and `GOOGLE_APPLICATION_CREDENTIALS` (or `OMEGA_VERTEX_CREDS`, `OMEGA_VERTEX_SA`) points at a readable service-account key, `omega chat` uses Vertex AI and bills that Google Cloud project.

#### Hello agent in TypeScript

Run `npm install @future-agi/omega-core`, set `OPENAI_API_KEY`, and save this as `hello.mts` ([full file](examples/docs/readme/hello-agent.ts)):

<!-- include: examples/docs/readme/hello-agent.ts#L4-L11 -->
```ts
import { runAgent } from "@future-agi/omega-core";

const model = process.env.OMEGA_MODEL ?? "openai:gpt-6.3-astra";
const result = await runAgent(
  { name: "Greeter", instructions: "Answer in one short sentence.", model },
  "Say hello to someone who just installed Omega.",
);
console.log(result.content);
```

`node hello.mts` prints the model's greeting. The Node version Omega needs runs TypeScript files directly. Set `OMEGA_MODEL` to another `vendor:model` to switch providers.

#### Updates and rollback

**Built-in SHA-256-verified auto-updates + 1-command rollback:** standalone bundle installs that record or configure a release source — via `scripts/install-remote.sh --github` (GitHub Releases) or by setting `OMEGA_RELEASE_BASE_URL` / `"releaseBaseUrl"` in `~/.omega/config.json` — check for newer releases asynchronously without blocking startup, verify every tarball's SHA-256 before atomic staging and swap, and preserve the previous release so you can revert after an update:

<!-- verified-by: packages/cli/src/update/auto-update.test.ts -->
```bash
omega update                  # check for a newer release (requires a configured release source)
omega update --yes            # verify SHA-256 and update in place
omega update rollback         # revert to the previous version in 1 command (after an update)
```

> **Note:** Omega intentionally ships with no hardcoded default release server. Self-updates apply to standalone bundles with a recorded or configured release source (`scripts/install-remote.sh --github`, or `OMEGA_RELEASE_BASE_URL` / `"releaseBaseUrl"` in `~/.omega/config.json`). Source checkouts update in place via `omega update` (fast-forward `git pull` + rebuild), npm registry installs update via `npm install -g @future-agi/omega@latest`, and local checkout installs built with `./install.sh` record no release source (so `omega update` exits non-zero without making network requests and prints the next step: `git pull && ./install.sh`, the GitHub Releases installer, or setting `OMEGA_RELEASE_BASE_URL`).

Set `OMEGA_NO_AUTO_UPDATE=1` (or `OMEGA_AUTO_UPDATE=0`) to keep background checks read-only, or `OMEGA_NO_UPDATE_CHECK=1` to disable all update checks.

| Channel | Install | Verify | Upgrade | Rollback | Uninstall |
| --- | --- | --- | --- | --- | --- |
| **GitHub Releases installer** | `curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh \| sh -s -- --github` | `omega --version && omega update --check` | `omega update --yes` | `omega update rollback --yes` | `rm -rf ~/.local/share/omega ~/.local/bin/omega` |
| **Homebrew** | `brew install future-agi/tap/omega` | `omega --version && omega update --check` | `brew upgrade future-agi/tap/omega` | `brew reinstall future-agi/tap/omega` | `brew uninstall future-agi/tap/omega` |
| **npm** | `npm i -g @future-agi/omega` | `omega --version && omega update --check` | `npm i -g @future-agi/omega@latest` | `omega update rollback --yes` (or `npm i -g @future-agi/omega@<version>`) | `npm uninstall -g @future-agi/omega` |
| **Source checkout** | `git clone https://github.com/future-agi/omega.git && cd omega && ./install.sh` | `omega --version && omega update --check` | `omega update` (or `git pull && ./install.sh`) | `omega update rollback` | `rm -f ~/.local/bin/omega` |

### Option B: Docker stack (`docker compose up`)

Run the agent HTTP server and local Omega Studio with only [Docker Engine and Compose](https://docs.docker.com/get-docker/) installed, either using the prebuilt images on GHCR (`ghcr.io/future-agi/omega-*`, which start in seconds; `OMEGA_VERSION` picks the release tag; the command below sets it to `latest`, the newest release, because the default in `docker-compose.yml` lags behind new releases) or by building from source via `docker-compose.build.yml` (expect ~5–9 min for a first cold build). CI builds and smoke-tests all six images on every pull request:

<!-- verified-by: .github/workflows/docker-publish.yml -->
```bash
git clone https://github.com/future-agi/omega.git && cd omega
cp .env.example .env                                   # add your vendor key
OMEGA_VERSION=latest docker compose up -d --wait      # pulls the newest prebuilt images (:4100 & Studio :4110)
docker compose exec omega-studio cat /data/serve-token # Studio bearer token for :4110 (created on startup)
docker compose exec omega-server cat /data/serve-token # Server bearer token for API calls on :4100 (distinct from Studio token)
```

To build images locally from source instead (tagged `:dev` so pulled release tags are never overwritten):

<!-- verified-by: .github/workflows/docker-publish.yml -->
```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d --wait
```

Open `http://localhost:4110` and paste the Studio token; use the separate `omega-server` token for API calls to `http://localhost:4100` (the two tokens differ). `GET /health` needs no token; every other call sends `Authorization: Bearer <token>`. Both services bind to `127.0.0.1`, run as the unprivileged `node` user (`uid 1000`), and serve the bundled support-desk sample until you mount your own project at `/app/project`. If your host UID is not `1000`, export `OMEGA_STORE_KEY=$(openssl rand -base64 32)` and pass `--user "$(id -u):$(id -g)" -e HOME=/tmp -e OMEGA_STORE_KEY` when bind-mounting host paths into `omega-cli` ([Keep state and pass credentials](docs/public-docs/deploy/docker.md#keep-state-and-pass-credentials)).

| Service | Image & Dockerfile | Start command |
| --- | --- | --- |
| `omega-server` | `ghcr.io/future-agi/omega-server` ([`docker/agent-server.Dockerfile`](docker/agent-server.Dockerfile)): headless `omega serve` API | `docker compose up` |
| `omega-studio` | `ghcr.io/future-agi/omega-studio` ([`docker/studio.Dockerfile`](docker/studio.Dockerfile)): Studio web app and API | `docker compose up` |
| `omega-cli` | `ghcr.io/future-agi/omega-cli` ([`Dockerfile`](Dockerfile)): `omega` CLI and TUI | `docker compose --profile cli run --rm omega-cli <command>` |
| `omega-sandbox` | `ghcr.io/future-agi/omega-sandbox` ([`docker/sandbox.Dockerfile`](docker/sandbox.Dockerfile)): **Local/self-hosted tool container (Node <!-- n: node-tested -->22<!-- /n --> + Python 3, no network, read-only root)** — distinct from Future AGI Cloud's multi-tenant `runsc` Hosted Sandboxes | `docker compose --profile sandbox up -d` |
| `omega-computer-use` | `ghcr.io/future-agi/omega-computer` ([`docker/computer-use`](docker/computer-use/Dockerfile)): desktop container (`uid 1000`, no network) | `docker compose --profile computer-use up -d` |
| `omega-browser-takeover` | Local-build dev image `omega-browser-takeover:dev` ([`docker/browser-takeover`](docker/browser-takeover/Dockerfile), `docker-compose.yml` only — not pushed to GHCR; loopback + VNC/CDP auth) | `docker compose --profile computer-use up -d` |

[Docker deployment guide →](docs/public-docs/deploy/docker.md)

#### Call the server from Python (`omega-client`)

With the stack up, list the agents `omega-server` serves from Python. Listing needs no model key; the bearer token is the one `omega-server` wrote to `/data/serve-token` on startup ([full file](examples/docs/readme/connect.py)):

<!-- include: examples/docs/readme/connect.py#L4-L10 -->
```python
import os

from omega_client import connect

client = connect(os.environ.get("OMEGA_URL", "http://127.0.0.1:4100"), os.environ["OMEGA_TOKEN"])
for entry in client.entries()["entries"]:
    print(f"{entry['id']} ({entry['kind']}): {entry['label']}")
```

Run it from the checkout root, with `omega-client` installed in a virtual environment (Python 3.10+; on Debian/Ubuntu first run `sudo apt install python3-venv python3-pip`):

<!-- verified-by: examples/docs/readme/connect.test.ts -->
```bash
python3 -m venv .venv && .venv/bin/pip install omega-client
OMEGA_TOKEN=$(docker compose exec omega-server cat /data/serve-token) .venv/bin/python examples/docs/readme/connect.py
```

It prints the bundled support-desk sample's entries:

```text
support (workflow): Support
research-team (team): Research team
order-router (workflow): Order router
draft-review (workflow): Draft and review
```

Start runs, threads and streams with the same client ([Connect from Python](docs/public-docs/deploy/connect-from-python.md)).

### Option C: Build from source, CLI, and Python SDK

Requires Node.js release 22.18 or later (CI tests Node <!-- n: node-tested -->22<!-- /n -->), pnpm <!-- n: pnpm-version -->10.12.1<!-- /n -->, and Git ([Installation](docs/public-docs/get-started/installation.md); expect ~4–5 min for a first cold `pnpm build`).

```bash
git clone https://github.com/future-agi/omega.git
cd omega
# install.sh installs dependencies and builds the CLI itself; run no pnpm build before it
./install.sh   # links standalone omega into ~/.local/bin/omega (ensure ~/.local/bin is on PATH)
```

Run the incident-team outage proof below with no API key:

<!-- verified-by: examples/docs/readme/incident-team.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/readme/incident-team-output.ts
```

Try the terminal agent offline from the checkout root with the `echo` backend:

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
omega_checkout="$PWD"
omega() { node "$omega_checkout/packages/cli/dist/index.js" "$@"; }
echo "hello there" | omega chat --backend echo --json
```

On a real backend, `omega chat` connects to <!-- n: connect-vendors -->35<!-- /n --> vendors or Vertex AI ([Terminal agent tutorial](docs/public-docs/tutorials/terminal-agent.md)). For Python clients against `omega serve`, install the zero-dependency Python 3.10+ SDK from PyPI (`pip install omega-client`) or from [`sdks/python/omega_client`](sdks/python/omega_client/README.md).

## Build in TypeScript: Multi-Agent Teams & Ever-Running Agents

> **Published packages:** in your own project, install and import `@future-agi/omega-*`, for example `npm install @future-agi/omega-core` and `import { agent, createOmega, defineCrew } from "@future-agi/omega-core"`. The snippets below import the published `@future-agi/omega-core` package, so they paste into a new project. Don't install `@omega/*` from npm; that scope belongs to someone else.
>
> **Model key:** the snippets below call OpenAI unless you set `OMEGA_MODEL=<vendor>:<model>`, so they need `OPENAI_API_KEY` or the key of the vendor you pick ([Connect a model](#connect-a-model)). To run one live from a checkout, use `node --import tsx --import ./examples/docs/_shared/workspace-preload.mjs <file>`, for example `node --import tsx --import ./examples/docs/_shared/workspace-preload.mjs examples/docs/orchestration/crew/crew.ts`.
>
> **The docs preload is offline only:** `./examples/docs/_shared/preload.ts` is for the keyless proofs and docs tests only. It replaces `fetch` with the docs network guard, a test stand-in for model calls: Omega prints `OMEGA_MODEL_FETCH_TEST_STAND_IN`, and a run that needs a real model fails with `NetworkBlockedError`.

### 1. Run a multi-agent team (`defineCrew`)

Define specialist agents once, connect their tasks through `context`, and kick off the team with a single call ([full file](examples/docs/orchestration/crew/crew.ts)):

<!-- include: examples/docs/orchestration/crew/crew.ts#L3-L33 -->
```ts
import { agent, createOmega, createProviderFromModel, defineCrew } from "@future-agi/omega-core";

export async function main() {
  const model = process.env.OMEGA_MODEL ?? "openai:gpt-6.3-astra";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({ id: "researcher", name: "Researcher", instructions: "Find facts.", model }),
      agent({ id: "writer", name: "Writer", instructions: "Write plainly.", model })
    ]
  });
  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "research",
        agent: "researcher",
        description: "List two facts about {topic}.", // (1)
        expectedOutput: "Two short bullet points."
      },
      {
        id: "summary",
        agent: "writer",
        description: "Write one sentence about {topic} for {audience}.",
        expectedOutput: "One sentence.",
        context: ["research"] // (2)
      }
    ]
  });
  return crew.kickoff({ topic: "tides", audience: "children" }); // (3)
}
```

1. `{topic}` and `{audience}` bind dynamically at kickoff — reuse the same specialist team across any input or schedule.
2. `context: ["research"]` passes the Researcher's output directly to the Writer automatically.
3. `crew.kickoff(...)` orchestrates the team under shared budgets, tracing, and guardrails — swap in any of <!-- n: connect-vendors -->35<!-- /n --> model providers per agent.

### 2. Run ever-running, crash-durable background agents (`DurableRunController`)

Submit a goal once into durable storage; background workers claim, execute, and resume runs across crashes, restarts, and separate processes ([full file](examples/docs/orchestration/durable-runs/smallest-example.ts)):

<!-- include: examples/docs/orchestration/durable-runs/smallest-example.ts#L3-L36 -->
```ts
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  createOmega,
  createProviderFromModel
} from "@future-agi/omega-core";

export async function main(storePath = ".omega/runs.json") {
  const model = process.env.OMEGA_MODEL ?? "openai:gpt-6.3-astra";
  const app = createOmega({ providers: [createProviderFromModel(model)] });
  const controller = new DurableRunController({
    runtime: app.runtime, // (1)
    store: new FileDurableRunStore(storePath) // (2)
  });

  const triage = {
    id: "ticket-triage",
    name: "Ticket triage",
    instructions: "Reply with the ticket's category and urgency in one sentence.",
    model,
    tools: []
  };
  const queued = await controller.submit(triage, {
    input: "Ticket 102: I was charged twice for one order."
  });
  console.log(`submitted ${queued.agent.id}: ${queued.status}`);

  const worker = new DurableRunWorker({ controller, workerId: "worker-1" }); // (3)
  const result = await worker.run();
  for (const run of result.runs) console.log(`${run.status}: ${run.status === "failed" ? (run.error ?? "unknown error") : run.output?.content}`);
  console.log(`${result.workerId} ran ${result.dispatched}, then stopped: ${result.stoppedReason}`);
  return { queued, result };
}
```

1. `controller.submit(...)` persists the goal and state immediately without blocking the caller.
2. `FileDurableRunStore` checkpoints every step to disk (swap in Postgres/SQLite + multi-node tenant leases for clustered fleets).
3. `DurableRunWorker` drains queued goals continuously and recovers automatically if a worker restarts mid-run.

### 3. Give agents memory that lasts (Omega Memory)

Store a fact once in a `FileMemoryStore`, and a later run that opens the same file recalls it through the agent's memory policy. This snippet needs no API key: its model is a local stand-in ([full file](examples/docs/readme/memory.ts)):

<!-- include: examples/docs/readme/memory.ts#L4-L23 -->
```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, FileMemoryStore, runAgent, type ModelProvider } from "@future-agi/omega-core";

export async function main(path = join(mkdtempSync(join(tmpdir(), "omega-memory-")), "memory.json")) {
  const memory = new FileMemoryStore(path); // (1)
  await memory.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: [], importance: 0.8 });

  const offline: ModelProvider = { id: "offline", supports: ["text"], generate: async () => ({ content: "Noted." }) }; // (2)
  const concierge = agent({
    name: "Concierge", instructions: "Answer from memory.", model: "offline",
    memory: { enabled: true, scopes: ["user"] } // (3)
  });
  const later = await runAgent(concierge, "Which seats do I like?", { providers: [offline], memory: new FileMemoryStore(path), run: { userId: "ada" } });
  console.log(`recalled: ${later.memoriesRecalled?.map((record) => record.content).join(", ")}`); // (4)
  return later;
}

if (process.argv[1] === import.meta.filename) await main();
```

1. `FileMemoryStore` keeps records in one file, so they outlive the process; here the file is in a fresh temporary directory, so pass your own path to keep it.
2. The stand-in model answers without a network call; use a real `model` such as `openai:gpt-6.3-astra` in your agents.
3. The memory policy: recall searches the `user` scope, so the run for `userId: "ada"` gets Ada's records and no one else's.
4. `memoriesRecalled` lists what recall put in front of the model.

Run it from the checkout root with `node --import tsx --import ./examples/docs/_shared/workspace-preload.mjs examples/docs/readme/memory.ts`; it prints `recalled: Ada prefers aisle seats.` ([Omega Memory docs](docs/public-docs/memory/index.md)).

Explore more runnable examples: [multi-agent handoffs](examples/docs/concepts/b/multi-agent-patterns.ts) · [self-improving agents](examples/docs/concepts/b/self-improvement.ts) (SDK-only: the `omega living-agents` CLI records runs and reports history, and the improvement tick runs from code, see [living agents](docs/public-docs/production/living-agents.md)) · [hierarchical incident team](examples/docs/readme/incident-team.ts) · [durable crash recovery](docs/public-docs/concepts/durability.md).

## Scale from one agent to an ever-running autonomous organization

Start with a single goal-driven agent and scale all the way to persistent, multi-agent organizations on the exact same runtime:

| Stage | Pattern | What you unlock | Guide |
| --- | --- | --- | --- |
| `01` | **Autonomous agent** | A goal-driven agent with tools, persistent memory, and session continuity via `runAgent`. | [Quickstart →](docs/public-docs/get-started/quickstart.md) |
| `02` | **Proactive & always-on** | Crash-resumable durable workflows, event/webhook/Slack/WhatsApp triggers, schedules, and sleep-time memory dreaming. | [Durable workflows →](docs/public-docs/concepts/durability.md) |
| `03` | **Collaborative team** | Multi-agent societies with dynamic role routing, specialist handoffs, peer collaboration, and debate. | [Societies →](docs/public-docs/orchestration/society.md) |
| `04` | **Autonomous organization** | Hierarchical goal trees, elastic parallel crews, shared USD spend budgets, tenant leases, and live human steering. | [Goal trees →](docs/public-docs/how-to/multi-agent/verify-a-task-tree.md) |

### Omega Agents: workspace agents in one call

`createOmegaAgent` from `@future-agi/omega-agent-harness/agents` (workspace name `@omega/agent-harness/agents`) assembles a workspace agent with bounded file tools, a todo plan, named sessions, local memory, and approval on every write. Specialists, MCP servers, a sandboxed shell, and durable approvals are opt-in, with no host shell by default.

<!-- verified-by: examples/omega-agents/research-report/index.test.mjs -->
```bash
node examples/omega-agents/research-report/index.mjs   # plan, memory, checked report
```

<!-- verified-by: examples/omega-agents/coding-task/index.test.mjs -->
```bash
node examples/omega-agents/coding-task/index.mjs       # reviewer fix, test-gated
```

[Omega Agents guide →](docs/public-docs/components/omega-agents.md) · [Workspace examples →](examples/omega-agents/README.md)

<a id="frontier-benchmarks"></a>
## Sealed internal evaluations (December 2026)

Our headline December 2026 evaluations measure the open-source Omega runtime and harnesses across sealed pure single-model suites (`claude-opus-5-5`, GPT-6.3 Astra, GPT-6.2 Astra, `deepseek/deepseek-v4.1-flash-1017`). Additional internal runs cover memory, policy, tool-use, coding, and paired harness evaluations, plus a separate internal evaluation of **TrajectDB** (`v1.4.0` parity cohort vs unreleased ClickHouse master). Every figure below reports a **sealed internal Future AGI evaluation** synced with [`release/benchmark-claims.json`](release/benchmark-claims.json) (not an independently audited third-party leaderboard ranking); raw per-task JSONL artifacts are not committed to this repository and are available on request.

> **Evidence boundary & opt-in disclosures (Keyless CI vs. sealed internal artifacts):**
> - **Keyless CI subset (reproducible in public CI):** Public CI in this repository runs only the keyless governance holdout, ingestion format, and live-source lanes (`node packages/bench/dist/memory-eval-cli.js --benchmarks holdout,formats,livesource`) alongside the unit, cookbook, and documentation suites with zero credentials or external datasets. The repository reference [`docs/public-docs/memory/benchmarks.md`](docs/public-docs/memory/benchmarks.md) publishes no external leaderboard score. Per [`bench/README.md`](bench/README.md), local OSS `pnpm bench` scorer ports marked `PORT`, `OURS`, or `UNKNOWN` are local results, never official benchmark scores.
> - **Sealed internal December 2026 artifacts:** All external benchmark figures below come from Future AGI's sealed internal December 2026 runs (raw per-task artifacts available on request, not committed to OSS) and are **not independently verified third-party leaderboard entries**.
> - **Omega Memory reconstructive retrieval is opt-in (`reconstructive: true`):** All December 2026 Omega Memory measurements (`LongMemEval-S`, `BEAM 10M`, `MAB @262K`, `LoCoMo10`) require opting into active reconstructive retrieval (`reconstructive: true` in `packages/core/src/contexts.ts`). Default memory mode leaves `reconstructive: false` for byte-identical compatibility; see [Memory systems compared](docs/public-docs/help/background/memory-comparison.md) and [Memory evaluation](docs/memory/05-evaluation.md) for the July–August 2026 default-store head-to-head baseline.

### Sealed December 2026 Pure Single-Model & `TrajectDB` Suite

| Domain | Benchmark & Scope | Backbone / Engine | Sealed Internal Result | Provenance & Comparability Disclosure |
| --- | --- | --- | --- | --- |
| **Terminal** | Terminal-Bench 4.1 (`66/66` official Harbor tasks) | Pure single-model `claude-opus-5-5` | **65.15%** (`43/66` strict ITT, `v60-k1`; `43/65 = 66.15%` excl. 1 zero-call preflight timeout) | Sealed internal Dec-2026 Harbor run (CPU `42/63`, GPU `1/3`, CI `[53.11%, 75.52%]`; not independently audited on `tbench.ai`; not in OSS `pnpm bench` catalog; artifacts on request) |
| **Terminal (2.1)** | Terminal-Bench 2.1 (`89/89` tasks) | Pure single-model GPT-6.2 Astra | **87.64%** (`78/89` ITT; `78/88 = 88.64%` non-refused) | Sealed internal Dec-2026 pure single-model run (`v6.0-Single`, `0` retries, `0/15` NOP; not independently audited; artifacts on request) |
| **Repository Coding** | SWE-bench Pro V2 (partial run: `208` of `642` preregistered tasks graded, `21` infra-disconnect tasks excluded; `0/208` NOP) | Pure single-model GPT-6.3 Astra (`Omega Code Harness`) | **94.71%** (`197/208` ON vs `190/208 = 91.35%` OFF, `+3.37 pp`, `12W/5L`, `p = 0.1435` NS) | Sealed internal Dec-2026 pure single-model cohort (`HARD-51` `48/51`, `Stratified-36` `35/36`; initial `115` cohort `111/115 = 96.52%`; prior `claude-opus-5-5` Stratified-36 `34/36 = 94.44%`; not independently audited; artifacts on request) |
| **Repo Q&A** | SWE-Atlas-QnA-AA (`124/124` tasks, `--network=none` Docker) | Pure GPT-6.2 Astra (`Omega v4.1`) · Dec-14 GPT-6.3 Astra (`Omega v5.2`) | **60.48%** (`75/124` vs `57/124` OFF, `+14.51 pp`) · Dec-14 GPT-6.3 Astra: **43.55%** (`54/124` vs `46/124` OFF, `+6.45 pp`, `-15.0%` input tok) | Sealed internal Dec-2026 paired ablations (GPT-6.2 Astra `p = 0.000534`, `92.34%` crit.; Dec-14 GPT-6.3 Astra `xhigh` w/ exact 5-vote GPT-6 Luna judge: `14W/6L`, `p = 0.1153`, `1,094/1,306 = 83.77%` crit., `6,058/6,058` 100% pure; not independently audited; artifacts on request) |
| **Competitive Coding** | LiveCodeBench v6 (`175/175` tasks) | Pure single-model `claude-opus-5-5` | **95.43%** (`167/175`; `167/167 = 100.00%` exact-gradable) | Sealed internal Dec-2026 pure single-model run on contamination-controlled post-cutoff tasks (not independently audited; artifacts on request) |
| **Algorithms** | Codeforces GM-100 (`100/100` tasks, `2,979` hidden tests) | Pure single-model `claude-opus-5-5` | **92.00%** (`92/100`) | Sealed internal Dec-2026 pure single-model run on Grandmaster-tier competitive programming problems (not independently audited; artifacts on request) |
| **Frontend / Visual** | Design2Code-HARD | Pure single-model `claude-opus-5-5` | **0.9619** | Sealed internal Dec-2026 pure single-model visual/layout fidelity evaluation (not independently audited; artifacts on request) |
| **Multi-Server MCP** | MCP-Bench (`96/96` paired & live multi-server MCP tasks) | `claude-opus-5-5` (Virtual MCP) · GPT-6.3 Astra (`v11`) | **0.7699** (`opus-5-5`) · **0.7111** vs `0.6681` OFF (`6.3-astra`, `+0.0430`) | Sealed internal Dec-2026 runs (`6.3-astra` `96/96` paired: `69W/3T/24L`, `p = 2.59e-8`, `-73.82%` prompt tokens, `-65.71%` tool calls; `opus-5-5`: `-82.04%` prompt tokens; not independently audited; artifacts on request) |
| **Dynamic Agentic** | Meta GAIA2 (`800/800` Core 5 + `mini` ablation) | Pure single-model `claude-opus-5-5` (`v3.2`) | **71.25%** (`570/800` Core 5) · `mini` **68.12%** vs `35.62%` OFF (`+32.50 pp`) | Sealed internal Dec-2026 runtime evaluation (`mini` `109/160` vs `57/160`, `58W/6L`, `p = 9.03e-12`; not independently audited; no leaderboard rank claim; artifacts on request) |
| **Trajectory Systems DB** | TrajectDB (`24`-query, `10.34M` spans, Hot SSD) | Native Rust `TrajectDB` (`v1.4.0` parity cohort) vs ClickHouse master `26.12.1.1499` | **1.94× per-query median** (`1.44×` P50 `22.5 ms` vs `32.4 ms`, `2.16×` P95 excl. `A5`/`A6`) | 0-cache `24/24` exact parity; needle-query footnote: including 2 rare `0.002%` full-text needle queries (`A5`/`A6`) yields a `138.6×` 24-query tail Cold P95 (`86.5 ms` vs `11,991.2 ms`; internal evaluation, not independently audited, artifacts on request) |

<details>
<summary>Additional sealed internal evaluations, memory & paired suites, and comparability disclosures</summary>

Every evaluation below is a **sealed internal December 2026 Future AGI run** (not an independently audited third-party leaderboard ranking; raw per-task JSONL artifacts are not committed to this repository and are available on request):

- **Omega Memory suites (opt-in reconstructive memory `reconstructive: true`; default `reconstructive: false` in `packages/core/src/contexts.ts`; not in the OSS `pnpm bench` catalog):**
  - **LongMemEval-S** (`500/500`, verbatim `get_anscheck_prompt`, dual judges): `claude-opus-5-5` **98.60% J1 (`493/500`) / 98.80% J2 (`494/500`)** (`492/500` unanimous; v3.1: `97.00%` `485/500`; earlier `0`-ingest-LLM-call configuration: `96.40%` J1 / `96.80%` J2, `-77.55%` tokens, `30/30` abstention). Dec-14 GPT-6.3 Astra (`2,213/2,213` 100% pure): **OFF `74/500` (`14.80%` J1) / `75/500` (`15.00%` J2) → ON `468/500` (`93.60%` J1 & J2)** (`+78.80 pp`, `396W/2L`, `p = 2.46e-115`; internal evaluation, not independently verified).
  - **BEAM 10M** (`200/200`, `115.68M` tokens, GPT-5.6 Luna judge): `claude-opus-5-5` answerer (`Omega Memory v5.5`) **75.74% Partial / 72.12% Strict** (`443.5×` compression, `99.82%` verbatim quote grounding; `+9.34 pp` over published Mastra OM `66.4%`). GPT-6.3 Astra (`v6.0`): **66.98% Partial / 63.28% Strict** (`580.4×` compression; internal evaluation, not independently verified).
  - **MAB @262K** (`200/200`): **96% Single-Hop / 62% Multi-Hop** (`+41.00 pp` over C-BM25 on multi-hop; internal evaluation, not independently verified).
  - **LoCoMo10** (`1,986` Qs, Cat 1–5): **98.64% J1 / 96.17% J2** (Cat 5 abstention `94.62%`; internal evaluation, not independently verified).
- **Policy, tool-use, coding & multi-agent internal evaluations:**
  - **tau2-bench v1.0.1** (`2,224` eps, 3 domains, pure `claude-opus-5-5`; OSS `pnpm bench tau2-bench` covers `tau2-telecom` only as `OURS`): **91.37% macro `pass^1`** (`p = 0.0270` vs OFF; micro `90.79% pass^1 / 83.68% pass^4` under GPT-5.6 Sol low UserSim, paired `+1.72 pp pass^1 / +3.75 pp pass^4`; Airline `87.50%`, Retail `86.18%`, Telecom `98.68%`; external `taubench.com` uses GPT-5.2 UserSim; internal evaluation, not independently verified).
  - **tau3 Banking Knowledge** (`776` eps, query-blind under GPT-5.6 Sol low UserSim): **74.23% `pass^1` / 55.67% `pass^4`** (`+23.71 pp` vs OFF, `p = 6.53e-16`, `-56.9%` KB calls; internal evaluation, not independently verified).
  - **BFCL v4** (`5,106` same-model causal ablation pairs, `claude-opus-5-5`): **85.69% overall** (`78.22% → 85.69%`, `+7.47 pp`) and **81.87% multi-turn** (`69.38% → 81.87%`, `+12.50 pp`); 4-split multi-turn cohort (`800/800`): **81.50%** (`652/800`, `+13.12 pp`, `p = 9.10e-21`, `-78.5%` irrelevance errors; internal evaluation, not independently verified).
  - **AutomationBench Public-600** (`600/600`): **63.00%** (`378/600` on Claude Fable 5.2; Workflow-OS v9.1-Fast on `claude-opus-5-5` scores `60.50%` at `2.87x` speedup `92.9 s` vs `267.5 s`; internal evaluation, not independently verified).
  - **Terminal-Bench 2.0** (`89/89`, Harbor `0.24.0`): Dec-14 pure `deepseek/deepseek-v4.1-flash-1017` (`Omega v7.0-Single`, `6,680/6,680` HTTP 200) scores **73.03%** (`65/89` strict ITT, 95% CI `[63.00%, 81.16%]`, `90.30%` KV). List USD drops `-47.3%` vs Dec-3 (`$24.83` = `$0.382/sol.` vs OpenCode `$0.207` & Pi `$0.231`; `$6.63` billed = `$0.102/sol.`), beating DeepAgents (`+12.36 pp`, `p = 0.0127`). Two-vendor Fusion (GPT-6.2 Astra + Fable 5.2) scores **85.39%** (`76/89`, `[76.60%, 91.26%]`, `$0.80/task`, `87.36%` `76/87` non-EOL; overlaps published `84.7%` 95% CI; internal evaluation, not independently verified).
  - **SWE-bench Multilingual** (`300/300`, 9 langs, 41 repos, Dec-2026 GPT-6.2 Astra): **79.33%** (`238/300`, Wilson 95% LB `74.39%`; matched paired-60 control vs `mini-SWE-agent 2.4.6` is `86.67%` vs `83.33%`, `+3.33 pp`, `2W/0L`, `p = 0.50`, non-significant; internal evaluation, not independently verified).
  - **Aider Polyglot-225** (`225/225`, 6 langs): **99.56%** (`224/225`, official `--tries 2`), **217/225** blind, and **94.67%** (`213/225`, zero-hidden-test self-improvement run on `claude-opus-5-5`, C++ `100%`, Python `97.06%`, Rust `96.67%`, isolated data-only grader firewall `8/8` tamper attempts blocked; matched bare seed `94.22%` `212/225`, `+1` task lift; internal evaluation, not independently verified).
  - **GAIA Validation** (`165/165`, 3-lead cross-family ensemble — GPT-6 Astra, Grok 4.6, Claude Opus 5 + Claude Opus 5 verifier; OSS `pnpm bench gaia-validation` is local port `UNKNOWN`): **96.97%** (`160/165`, L1 `98.11%`, L2 `97.67%`, L3 `92.31%`, `$1.22/task`, `+3.03 pp` over strongest solo lead Grok 4.6 `93.94%`, Wilson 95% CI `[93.10%, 98.70%]`; internal evaluation, not independently verified).
- **Multimodal & paired/subset evaluations (explicitly labeled as subset/cohort/internal suites):**
  - **ViDoRe V1 / V2 / V1+V2 / V3** (`22` splits, `n=7,442`, `$0` cloud GPU): **92.74% / 78.15% / 88.57% / 67.97%** (`Mode B` two-stage local retrieve-then-rerank, `8.38 GB` RAM; Mode A serverless default `81.14%` v1 hard / `76.02%` v2; internal evaluation, not independently verified).
  - **Mem-Gallery** (`20/20`, `n=1,711`): **88.27%** Judge / `90.48%` R@5 (`+9.79 pp` vs Naive Caption; internal evaluation, not independently verified).
  - **Hardened Computer Use (WebVoyager `n=150` subset of `643`)**: **54.00%** (`81/150`) strict overall and **74.77%** (`80/107`) on non-CAPTCHA executable tasks (`+18.69 pp` paired over raw Playwright, `p = 3.59e-5`, zero CAPTCHA bypass), plus **30/30 (100%)** adversarial dual-origin traps blocked with `0/10` benign false positives (OSS `pnpm bench webvoyager` uses local grader class `OURS` in `bench/README.md`; internal evaluation, not independently verified).
  - **Video-MME (`n=900` stratified 1/3 cohort of `2,700`)**: **91.22%** (`821/900`) w/o subtitles (`+17.44 pp` vs subtitle-only; internal evaluation, not independently verified).
  - **ConvoMem (`n=600` subset)**: **89.33%** (`536/600`; Long `86.67%` vs FC128k `44.33%`; abstention at >150 convs `76%` vs `92%` sparse RAG; internal evaluation, not independently verified).
  - **Living Action Memory (internal `40×5` recurring workflow suite)**: Pass@1 `65.0%` → **81.5%** (`92.74%` steady-state across non-shifted episodes; internal evaluation, not independently verified).
- **Runtime & CLI Performance**: `33.2 ms` CLI cold start (fast-path commands such as `--version` and `--help`), `34.9 ms` TUI first-frame dispatch (`1,527 ms` full PTY Ink TUI boot across `40/40` PTY slash commands and `7` TrueColor themes), `191.8 KB gz` Studio UI initial chunk (`898.0 KB gz` Vite bundle total), and `0/10,000` unauthorized irreversible tool calls under the cryptographic pre-commit gate.

</details>

## How Omega compares: Memory & Agent Harnesses

### Memory Engines: Omega Memory vs Mem0, Zep, Supermemory, Letta & Mastra OM

Apache-2.0 Omega ships **Omega Memory** built in — a zero-vector-DB episodic and semantic memory engine (`$0` self-hosted across <!-- n: memory-backends -->32<!-- /n --> pluggable stores, `0` ingest LLM calls required). **Opt-in & internal-evaluation disclosure:** The sealed internal December 2026 Omega Memory measurements below (not independently audited; raw artifacts available on request) require opting into active reconstructive retrieval (`reconstructive: true` in `packages/core/src/contexts.ts`; default is `reconstructive: false`). For July–August 2026 head-to-head measurements of Omega's default store mode (`reconstructive: false`) against cognee `1.4.0` and Mem0 `2.0.15`, see [Memory systems compared](docs/public-docs/help/background/memory-comparison.md) and [Memory evaluation](docs/memory/05-evaluation.md).

| Memory Engine | Sealed Internal Accuracy & Efficiency | Architecture & Features | Cost & TCO (OSS & Managed Cloud) |
| --- | --- | --- | --- |
| **Omega Memory** *(opt-in `reconstructive: true`; default `false`)* | **`98.60%` J1 (`493/500`) / `98.80%` J2 (`494/500`)** LongMemEval-S on `claude-opus-5-5` & Dec-14 matched GPT-6.3 Astra ablation **`93.60%` (`468/500`) vs `14.80%` (`74/500`) OFF** (`+78.80 pp`, `396W/2L`, `p = 2.46e-115`); **`98.64%` J1 / `96.17%` J2** LoCoMo10 (`+3.17 pp` vs published Supermemory `93.0%`); **`75.74%` Partial / `72.12%` Strict** BEAM 10M on `claude-opus-5-5` (`v5.5`, `443.5×` compression, `99.82%` grounding, `+9.34 pp` vs published Mastra OM `66.4%`) and **`66.98%` / `63.28%`** on GPT-6.3 Astra (`v6.0`, `580.4×` cut); **`96%` SH / `62%` MH** MAB @262K *(sealed internal Dec-2026 evaluations, not independently audited; artifacts on request)* | Zero vector DB, zero embeddings required, opt-in reconstructive memory (`reconstructive: true`), <!-- n: memory-backends -->32<!-- /n --> pluggable stores, free Bitemporal Graph UI, automated Dreaming (`$0` BYOK) | **OSS Apache-2.0 `$0`** self-hosted · Future AGI Cloud: **`$0` retrieval**, **`$62.50/mo` managed (`$29/mo` BYOK)** |
| **Mem0** | Metered Add + Retrieval extraction pipeline | Graph Explorer & Dream paywalled behind `$249/mo` Pro | Starter `$19/mo` · Pro `$249/mo` · **`$249–$400+/mo`** (Omega **73–83% cheaper** managed, `$0` OSS) |
| **Zep** | `1 credit = 350 bytes` (`$5,750–$7,670/GB` ingested); `$0` retrieval (`1–7d` API logs) | Bi-temporal graph (Graphiti); limited sleep-time consolidation; no native multimodal | Flex `$125/mo` · Flex Plus `$375/mo` · **`$562.50+/mo`** (Omega **88% cheaper** managed, `$0` OSS) |
| **Supermemory** | Published refs: `93.0%` / `90.8%` LoCoMo10 (`-3.17 pp` vs Omega J2); `94.0%` Sonnet 5.5 / `91.4%` GPT-6.2 Sol LongMemEval-S | `$5/1M` searches · `$5/1M` text · `$10/1M` rich (PDFs/S3/HIPAA gated to Scale); no bitemporal graph or automated Dreaming | Pro `$19` (3 seats) · Max `$100` · **`$399/mo` Scale floor** (Omega **83% cheaper** managed, `$0` OSS) |
| **Letta Cloud** | Per-agent caps (`+$0.10/active agent/mo`), `50 MiB/repo` cap | Sleep-time compute tied to Letta runtime; `$20/seat/mo` team tax | Pro `$20/mo` · Teams Pro `$20/seat/mo` · **`$600+/mo`** (Omega **89% cheaper** managed, `$0` OSS) |
| **Mastra OM** | Published BEAM 10M reference: `66.4%` Partial / `64.6%` Strict (Omega Memory **`+9.34 / +7.52 pp`**) | Observational memory using ingest-time LLM calls (vs Omega `0` ingest LLM calls) | Open-source self-hosted (`$0` license + ingest LLM token cost) |

### Omega CLI & Agent Harness: Same-Model Head-to-Head (`deepseek/deepseek-v4.1-flash-1017`)

Strict apples-to-apples internal comparison: every harness below ran the **exact same model** (`deepseek/deepseek-v4.1-flash-1017`), identical unmodified Harbor `0.24.0` containers, and stock headless flags — zero model advantage (not independently audited; raw artifacts available on request):

| Harness | TB 2.0 Full (`89/89`) | TB 2.0 Prereg. Hard-30 | TB 4.1 Hard Panel (`k16`) | Spend / KV Cache (TB 2.0) | Capabilities Beyond Single-Loop CLI |
| --- | --- | --- | --- | --- | --- |
| **Omega CLI & Harness (`Dec-14`, `v7.0-Single`)** | **73.03%** (`65/89` ITT; `4/4 easy, 43/55 med, 18/30 hard`) | **50.00%** (`15/30`; `60.0%` hard diff.) | **43.75%** (`7/16` verif., `0` caps, `3` excl.) | **`90.30%` KV** · **`$24.83` list (`$0.382/sol.`, `-47.3%` vs Dec-3)** · **`$6.63` billed (`$0.102/sol.`)** | Multi-agent teams, ever-running workflows, Omega Memory (<!-- n: memory-backends -->32<!-- /n --> stores), virtual MCP router (`-82.04%` tokens), `33.2 ms` CLI; Dec-3 pre-upgrade `66/89` (`$47.13` list) |
| **Claude Code (`2.1.325`)** | `64.04%` (`57/89`) | `46.67%` (`14/30`) | `25.00%` (`4/16`, `6` turn + `3` time caps) | `$29.63` list (`$0.520/solved`, `717 s`) | Single-agent coding CLI (Dec-14 Omega `+8.99 pp` NS `15W/7L`, `p = 0.134`, & **`1.75×`** TB 4.1 `k16`) |
| **LangChain DeepAgents (`0.2.16`)** | `60.67%` (`54/89`) | `40.00%` (`12/30`) | `18.75%` (`3/16`, `8/16` recursion crashes) | `$22.11` list (`$0.410/solved`, `607 s`) | Agent CLI (Dec-14 Omega **`+12.36 pp` sig. win** `14W/3L`, `p = 0.0127`, `+10.00 pp` Hard-30 NS `3W/0L` `p = 0.25`, **`2.33×`** TB 4.1 `k16`, zero crashes) |
| **Pi (`1.7.0`)** | `74.16%` (`66/89`) | `46.67%` (`14/30`) | `25.00%` (`4/16`, `0` caps) | `$15.26` list (`$0.231/solved`, `316 s`) | Fast, low-cost single-agent loop (TB 2.0 tie `p = 1.0`, `9W/10L`; lower list cost `$0.231` vs `$0.382/sol.`, Omega `$0.102/sol.` billed + teams/workflows/memory) |
| **OpenCode (`1.19.6`)** | `75.28%` (`67/89`) | `56.67%` (`17/30`) | `18.75%` (`3/16`, `2` time limits) | `$13.85` list (`$0.207/solved`, `421 s`) | Fast, low-cost single-agent loop (TB 2.0 statistical tie `p = 0.839`, `11W/13L`; lower list cost `$0.207` vs `$0.382/sol.`, Omega `$0.102/sol.` billed + teams/workflows/memory) |

- **Matched-model speed vs Stock Codex (`k16` same model & containers):** With Omega's sticky KV-cache prefixing (`94.30%` KV cache hit rate), Omega runs **`2.19×` faster than Stock Codex** (`973.5 s` vs `2,133.0 s`).
- <sub>Protocol notes: TB 2.0 (`89/89`, Harbor `0.24.0`, `TM=1.0`, `0` retries) ran identical `deepseek/deepseek-v4.1-flash-1017` across all arms. Dec-14 Omega scored `65/89 (73.03%)`, `90.30%` KV, `$24.83` list (`$0.382/solved`, `-47.3%` vs Dec-3 `$47.13`), `$6.63` OpenRouter billed (`$0.102/solved`), `14W/3L` (`p = 0.0127`) vs DeepAgents, and `15W/7L` vs Claude Code (`p = 0.134`). TB 4.1 `k16` (`80` trials, Dec 2 internal hard panel) ran identical `deepseek/deepseek-v4.1-flash-1017`; `claude-opus-5-5` TB 4.1 (`v60-k1`, `65.15%`, `43/66` strict ITT) and other internal suites appear in [Sealed internal evaluations (December 2026)](#frontier-benchmarks).</sub>

## Architecture

Everything runs in your own Node.js process, against your vendor keys and your database, under Apache-2.0.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/omega-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/omega-architecture-light.svg">
  <img alt="Omega layered architecture diagram covering Surfaces, Orchestration, Memory, Tools and Models, Runtime Core, and the Autonomy and Control Spine" src="docs/assets/readme/omega-architecture-light.svg" width="100%">
</picture>

</div>

### Capabilities

| Capability | What ships in Omega | Docs |
| --- | --- | --- |
| **Long-running & proactive workflows** | Crash-resumable durable workflows, event/webhook/Slack/WhatsApp handlers, sleep-time memory dreaming, `maxConcurrency`, wait deadlines, and multi-node tenant leases. | [Durability →](docs/public-docs/concepts/durability.md) · [Workflows →](docs/public-docs/orchestration/workflows.md#workflows-as-steps) |
| **Autonomous teams, debate & elastic crews** | Plan goals into dynamic DAGs, route by role fit, collaborate across specialists, run structured debate, and spin up elastic parallel crews under one shared budget. | [Societies →](docs/public-docs/orchestration/society.md) · [Cost & budgets →](docs/public-docs/production/cost-and-budgets.md) |
| **Adaptive goal trees & structured contracts** | Automatically split complex missions into parallel child agents, enforce optional domain predicates, and bind JSON Schema, Zod, or Standard Schema outputs with auto-repair. | [Goal trees →](docs/public-docs/how-to/multi-agent/verify-a-task-tree.md) · [Structured output →](docs/public-docs/components/structured-output.md) |
| **Omega Memory & <!-- n: memory-backends -->32<!-- /n --> memory stores** | Long-horizon memory (opt-in reconstructive memory `reconstructive: true`, default `false`; `0` ingest LLM calls, zero vector DB) or <!-- n: memory-backends -->32<!-- /n --> stores behind one interface (Postgres/pgvector, SQLite, Redis, Qdrant, Neo4j) with 7 embedders. | [Memory stores →](docs/public-docs/integrations/memory/index.md) · [Embeddings →](docs/public-docs/memory/embeddings.md) |
| **MCP client/server, virtual router & Tool Forge** | `400` OSS connectors (`171` native REST + `227` remote MCP + `2` local/curated; `2,235` typed tools; Future AGI Cloud/EE catalogs `2,405` connectors separately), virtual MCP router (`-82.04%` prompt bloat), expose agents over stdio/HTTP, and opt into sandboxed Tool Forge synthesis. | [MCP server →](docs/public-docs/integrations/tools/mcp-server.md) · [Tool forge →](docs/public-docs/components/tool-forge.md) |
| **Approvals, guardrails & isolated sandboxes** | Fail-closed approval policies with risk thresholds, secret/PII/regex guardrails, cryptographic pre-commit gates, run middleware, and isolated Docker, browser, and desktop sandboxes. | [Approvals →](docs/public-docs/components/approvals-and-hitl.md) · [Guardrails →](docs/public-docs/production/security-guardrails.md#guardrails) · [Middleware →](docs/public-docs/components/middleware-and-wrappers.md#run-middleware) |
| **Auto-updating CLI/TUI, Studio UI & Python SDK** | <!-- n: cli-families -->92<!-- /n --> CLI command families (`omega chat`, `omega dev`, `omega serve`), `33.2 ms` fast-path CLI startup (`--version`/`--help`), local visual graph Studio, and zero-dependency Python client. | [CLI reference →](docs/public-docs/reference/cli.md) · [Python SDK →](sdks/python/omega_client/README.md) |

## Model providers

Pass any `vendor:model` string—Omega speaks OpenAI Responses, Anthropic Messages, OpenAI-compatible Chat Completions, Vertex AI Gemini, Amazon Bedrock Converse, Cohere, IBM watsonx.ai, and SAP AI Core. CI verifies every prefix below against recorded wire formats ([test](examples/docs/get-started/hello.test.ts)):

| Vendor | Prefix Example | Environment Variable |
| --- | --- | --- |
| OpenAI | `openai:gpt-6.3-astra` | `OPENAI_API_KEY` |
| Anthropic | `anthropic:claude-sonnet-4-6` | `ANTHROPIC_API_KEY` |
| Google Gemini | `google:gemini-3.5-flash` | `GEMINI_API_KEY` |
| Groq | `groq:openai/gpt-oss-120b` | `GROQ_API_KEY` |
| OpenRouter | `openrouter:qwen/qwen3-coder` | `OPENROUTER_API_KEY` |
| xAI | `xai:grok-4` | `XAI_API_KEY` |
| DeepSeek | `deepseek:deepseek-chat` | `DEEPSEEK_API_KEY` |
| Mistral | `mistral:mistral-large-latest` | `MISTRAL_API_KEY` |
| Azure OpenAI | `azure:my-gpt-4o` | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT` |

Also routes `vertex:<model>` ([Vertex AI](docs/public-docs/integrations/models/vertex-ai.md)), `ollama:<model>` ([local setup](docs/public-docs/how-to/models/use-a-local-model.md)), `bedrock:<id>` ([AWS Bedrock](docs/public-docs/integrations/models/aws-bedrock.md)), `cohere:` ([Cohere](docs/public-docs/integrations/models/cohere.md)), `watsonx:` ([IBM watsonx.ai](docs/public-docs/integrations/models/watsonx.md)), `sap-ai-core:` ([SAP AI Core](docs/public-docs/integrations/models/sap-ai-core.md)), and the [models.dev catalog](docs/public-docs/integrations/models/models-dev.md). See [Models and providers](docs/public-docs/components/models-and-providers.md) for custom provider objects.

<details>
<summary>Source</summary>

The prefix routes, endpoints, key variables and the missing-key refusal (`packages/core/src/models.ts:6855-6865`, `packages/core/src/models.ts:7061-7149`); an `azure:` call without a key sends no credential header (`packages/core/src/azure-openai-endpoint.ts:136-142`); `runAgent` builds the provider from the model string when you pass no providers (`packages/core/src/framework.ts:2960-2985`).

Tool approval follows the explicit policy, risk threshold and destructive annotation (`packages/core/src/runtime.ts:11253-11286`); the default threshold is high (`packages/core/src/runtime.ts:2445`). The keyless cases run in `examples/docs/readme/approval-policy.test.ts`.

</details>

## What you can build

Every showcase and cookbook recipe below runs from a checkout with no API key and is tested by CI on every pull request.

| Project | What happens |
| --- | --- |
| [Engineering team](docs/public-docs/showcases/engineering-team.md) | A planner splits a feature across engineers; tests they cannot edit judge the output. |
| [Research society](docs/public-docs/showcases/research-society.md) | Researchers run in parallel; a check keeps only claims grounded in source text. |
| [Support organization](docs/public-docs/showcases/support-org.md) | Triage routes to specialists; a non-duplicate refund waits for manager approval. |
| [Document Q&A (RAG)](examples/cookbook/26-document-qa-rag/README.md) | Answers over Markdown, CSV, and HTML with exact chunk citations. |
| [Approval-gated ops agent](examples/cookbook/12-approval-gated-ops-agent/README.md) | Ships to staging; your approval handler blocks production deploys. |
| [Payment saga](examples/cookbook/42-payment-saga/README.md) | Resumes after a crash without double-charging; failed orders roll back cleanly. |
| [CI release gate](examples/cookbook/54-ci-release-gate/README.md) | Promotes an agent only when its contract, evals, and health check pass. |
| [Slack and WhatsApp handlers](examples/cookbook/63-slack-and-whatsapp-handlers/README.md) | One on-call agent across both apps; invalid signatures and unknown senders are refused. |

[Browse by use case](docs/public-docs/get-started/use-cases.md) · [<!-- n: tutorial-pages -->22<!-- /n --> tutorials](docs/public-docs/get-started/use-cases.md) · [All <!-- n: cookbook-recipes -->78<!-- /n --> recipes](examples/cookbook/README.md) · [All showcases](docs/public-docs/showcases/index.md) · [Omega Hub](docs/public-docs/showcases/community.md)

## Why always Omega

Stop stitching together an orchestration wrapper, a separate memory SaaS, a workflow engine, an MCP proxy, and a bespoke coding CLI. **Omega is built to be the one next-generation framework you reach for on every AI agent project** — from a single always-on assistant to an entire autonomous organization running 24/7 ([architecture comparison](docs/public-docs/get-started/why-omega.md#how-omega-compares)):

| What you're building | What Omega provides |
| --- | --- |
| **Ever-running, proactive autonomous agents** | Durable crash-resumable workflows, webhooks, Slack/WhatsApp handlers, sleep-time memory dreaming, and multi-node tenant leases — engineered to run for weeks, not seconds. |
| **Multi-agent teams & autonomous organizations** | Dynamic role-based societies, specialist delegation, peer debate, elastic parallel crews, hierarchical goal trees, and shared USD spend budgets in one runtime. |
| **Deterministic workflows, graphs & pipelines** | Stateful branching workflows, retries, wait deadlines, structured output contracts, and pause/resume HITL approvals — without boxing you into rigid static-only graphs. |
| **Long-horizon 10M-token memory & trajectory DB** | **Omega Memory** (opt-in reconstructive memory `reconstructive: true`, default `false`: sealed internal `98.60%` J1 / `98.80%` J2 LongMemEval-S, `75.74%` Partial / `72.12%` Strict BEAM 10M, `0` ingest LLM calls, zero vector DB), <!-- n: memory-backends -->32<!-- /n --> pluggable memory stores, and native Rust **TrajectDB** (`1.94×` per-query median on the `v1.4.0` parity cohort vs unreleased ClickHouse master). |
| **Interactive TUI & autonomous coding agents** | Auto-updating `omega` CLI & TrueColor TUI (`33.2 ms` fast-path CLI startup, `34.9 ms` TUI first-frame), <!-- n: connect-vendors -->35<!-- /n --> model providers, and sealed internal pure single-model `claude-opus-5-5` evaluations (`65.15%` `43/66` Terminal-Bench 4.1 `v60-k1`, `95.43%` `167/175` LiveCodeBench v6, `92.00%` `92/100` Codeforces GM-100, `0.9619` Design2Code-HARD, `94.44%` `34/36` SWE-bench Pro V2, `0.7699` MCP-Bench). |
| **Enterprise MCP, browser & computer-use automation** | Native MCP client/server, `400` OSS connectors (`2,405` Cloud/EE catalogued connectors separately), virtual MCP router (`-82.04%` prompt tokens), OpenAPI tools, Tool Forge, and hardened Docker, browser, and desktop sandboxes. |
| **TypeScript, Python & visual Studio** | Zero-lock-in Apache-2.0 monorepo (`44` TypeScript packages — `33` workspace packages under `packages/*` — plus zero-dependency Python client `sdks/python/omega_client`), authenticated `omega serve` HTTP server, `6` Docker images, and local `omega dev` Studio. |

<details>
<summary>Technical architecture & runtime notes</summary>

- **Runtime & SDKs**: Core runtime is TypeScript on Node.js (`>=22.18.0`); Python applications connect via the zero-dependency `sdks/python/omega_client` against `omega serve` (`docker compose up`). `omega dev` serves local visual Studio on loopback; hosted multi-tenant Console lives on the Future AGI platform.
- **Approvals & guardrails**: Approval handlers approve, edit arguments, or refuse when a tool's approval policy and risk threshold require it (a declared guardrail with no check is reported `unenforced` and the run goes on with a warning; only one of severity `block` refuses to start, unless `strictGuardrails: false`; see [known behaviors](docs/public-docs/help/known-issues.md#guardrails-without-a-check-are-not-enforced)).
- **Memory store matrix**: 21 of <!-- n: memory-backends -->32<!-- /n --> memory stores run conformance tests against real servers/engines/emulators and 9 hosted SaaS stores run against API test harnesses ([store matrix](docs/public-docs/integrations/memory/index.md#compare-the-stores)).
- **Tool Forge**: Opt-in by default; bind forged tools to an isolated sandbox container for production execution.

</details>

**Upgrading from a legacy single-purpose framework?** Drop-in migration guides: [LangChain](docs/public-docs/get-started/migrate/from-langchain.md) · [LangGraph](docs/public-docs/get-started/migrate/from-langgraph.md) · [OpenAI Agents SDK](docs/public-docs/get-started/migrate/from-openai-agents-sdk.md) · [Mastra](docs/public-docs/get-started/migrate/from-mastra.md) · [Vercel AI SDK](docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md) · [CrewAI](docs/public-docs/get-started/migrate/from-crewai.md) · [Genkit](docs/public-docs/get-started/migrate/from-genkit.md) · [Mem0](docs/public-docs/get-started/migrate/memory-from-mem0-and-others.md)

## Open source and the Future AGI platform

This repository is the complete Apache-2.0 framework with zero dependency on private services ([open-core boundary](docs/OPEN-CORE-BOUNDARY.md)).

| Layer | Omega Open Source (`future-agi/omega`) | Future AGI Platform ([details](docs/public-docs/deploy/managed-offering.md)) |
| --- | --- | --- |
| **Runtime & Orchestration** | `44` TypeScript packages (`33` workspace packages under `packages/*`) + Python SDK (`omega-client`), `@future-agi/omega-core`, societies, adaptive goal trees, durable workflows, Omega Memory, <!-- n: memory-backends -->32<!-- /n --> memory stores | Same open-source core, consumed downstream |
| **Connectors & MCP** | `400` OSS connectors (`171` native REST + `227` remote MCP + `2` local/curated; `2,235` typed tools) + virtual MCP router | `2,405` Cloud/EE catalogued connectors (`1,533` spec-generated REST + `872` official MCP servers; `27,058` native typed tools) |
| **Developer Surfaces** | `omega` CLI & TUI, local `omega dev` Studio UI, `omega serve` HTTP server, Python SDK, 6 Docker images | Hosted multi-tenant Omega Console, team RBAC, billing, and organization ops |
| **Execution & Sandboxes** | Self-hosted Docker stack, local container sandboxes, computer-use containers, tenant leases | Managed control plane, warm-pool sandboxes, fleet deployments |
| **Observability** | Local traces + standard OpenTelemetry (`OTEL_EXPORTER_OTLP_ENDPOINT`) | Optional Observe trace export (off unless `FI_API_KEY` and `FI_SECRET_KEY` are both set) |

### Give your coding agent the docs via MCP

Run once from the root of your Omega checkout to attach the commit-matched documentation server to Claude Code:

<!-- include: examples/docs/get-started/mcp/claude-code.sh -->
```text
# Claude Code: run this once from the root of your Omega checkout.
# --scope user makes the docs available in every project on this machine.
claude mcp add --transport stdio --scope user omega-docs -- node "$PWD/scripts/docs/mcp/server.mjs" --auto-build
```

[Setup for Cursor, Windsurf, and other coding agents →](docs/public-docs/get-started/coding-agents.md)

## Documentation & Community

- **Docs site**: [docs.futureagi.com/docs/omega](https://docs.futureagi.com/docs/omega/) · in-tree sources: [docs/public-docs](docs/public-docs/index.md)
- **Community**: [Discord](https://discord.com/invite/n2tCUKBkAw) for questions and discussion · [Future AGI blog](https://futureagi.com/blog/) · [GitHub Issues](https://github.com/future-agi/omega/issues/new/choose) for bugs
- **Start here**: [Docs home](docs/public-docs/index.md) · [Learning path](docs/public-docs/get-started/learning-path.md) · [Multi-agent patterns](docs/public-docs/concepts/multi-agent-patterns.md) · [Concepts](docs/public-docs/concepts/index.md) · [Self-hosting](docs/public-docs/deploy/self-hosting.md) · [CLI reference](docs/public-docs/reference/cli.md)
- **Step-by-step tutorials (<!-- n: tutorial-pages -->22<!-- /n -->)**:
  - *Multi-agent*: [supervisor team](docs/public-docs/tutorials/supervisor-team.md) · [plan and execute](docs/public-docs/tutorials/plan-and-execute.md) · [support desk](docs/public-docs/tutorials/support-desk.md) · [research assistant](docs/public-docs/tutorials/research-assistant.md) · [coding agent](docs/public-docs/tutorials/coding-agent.md) · [terminal agent](docs/public-docs/tutorials/terminal-agent.md)
  - *Knowledge & data*: [chatbot with memory](docs/public-docs/tutorials/chatbot-with-memory.md) · [document Q&A](docs/public-docs/tutorials/document-qa.md) · [extract documents](docs/public-docs/tutorials/extract-documents.md) · [summarize feedback](docs/public-docs/tutorials/summarize-feedback.md) · [SQL analyst](docs/public-docs/tutorials/sql-analyst.md) · [data analyst](docs/public-docs/tutorials/data-analyst.md)
  - *Tools & production*: [approval workflow](docs/public-docs/tutorials/approval-workflow.md) · [inbox assistant](docs/public-docs/tutorials/inbox-assistant.md) · [agent skills](docs/public-docs/tutorials/agent-skills.md) · [browse the web](docs/public-docs/tutorials/browse-the-web.md) · [computer use](docs/public-docs/tutorials/computer-use.md) · [web chat app](docs/public-docs/tutorials/web-chat-app.md) · [voice agent](docs/public-docs/tutorials/voice-agent.md) · [guard a support agent](docs/public-docs/tutorials/guard-a-support-agent.md) · [ship to production](docs/public-docs/tutorials/ship-to-production.md) · [share your agent](docs/public-docs/tutorials/share-your-agent.md)
- **Production & tenancy**: `omega serve` requires a bearer token on every protected route ([server contract](packages/agent-server/README.md)); [tenancy & identity](docs/public-docs/concepts/tenancy-and-identity.md) and [tenant leases](docs/public-docs/deploy/multinode.md) isolate multi-node writes.
- **Releases & changelog**: Workspace packages follow synchronized semantic versioning ([Changelog](CHANGELOG.md) · [Versioning policy](docs/public-docs/help/versioning.md)).
- **Contributing & security**: Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md), and run `pnpm verify` before opening a pull request. File bugs in [GitHub Issues](https://github.com/future-agi/omega/issues/new/choose); report vulnerabilities privately per [SECURITY.md](SECURITY.md).

## License & Telemetry

Licensed under [Apache License 2.0](LICENSE). The CLI and TUI send anonymous usage events and scrubbed crash reports by default (never prompts, file contents, paths, command arguments, or API keys), never in CI or test environments, and you can turn them off any time with `omega telemetry off`, `OMEGA_TELEMETRY=0`, or `DO_NOT_TRACK=1` ([Telemetry and crash reporting](docs/public-docs/chat/telemetry.md)). Update checks and catalog fetches in `omega chat` can also be disabled completely ([details](docs/public-docs/get-started/installation.md#what-omega-contacts-on-its-own)). Future AGI tracing activates only when both `FI_API_KEY` and `FI_SECRET_KEY` are set; set `OMEGA_FI_TRACING=off` to disable tracing or `OMEGA_FI_CAPTURE_CONTENT=false` to omit prompts, answers, and tool payloads ([Future AGI tracing](docs/public-docs/integrations/observability/futureagi.md)).

<div align="right"><a href="#omega">Back to top ↑</a></div>
