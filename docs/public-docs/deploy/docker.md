# Run the CLI in Docker
<!-- page: type=how-to status=ready backed-by=examples/docs/deploy/docker applies-to=cli -->

Build the repository's image and run `omega` commands in a container, for a host or a CI job that has Docker but no Node.js or pnpm.

## When to use

- **A host or CI job with Docker but no Node.js.** Build the image once and run `omega` commands in it ([Build the image](#build-the-image)).
- **Run state that must outlive the container.** Mount the project, pass `-w` and run with `--durable` ([Keep state and pass credentials](#keep-state-and-pass-credentials)). For Omega Agents sessions and memory, persisted files alone are not portable: the [workspace identity must still match](docker-environments.md#omega-agents-state-in-containers).
- **A model server you run beside the container.** Pass `--backend gateway` and `OMEGA_MODEL_BASE_URL` ([Configuration](#configuration)).
- **The web console on one machine.** Publish it on the host's loopback ([`omega web` in a container](#omega-web-in-a-container)).

<details><summary>Source</summary>

`examples/docs/deploy/docker/image.docker.test.ts` builds this image and runs the page's commands in containers: `OMEGA_DOCS_DOCKER=1 OMEGA_DOCS_LIVE_OLLAMA=qwen2.5:0.5b node --import tsx --test examples/docs/deploy/docker/image.docker.test.ts`. CI does not run it. It reads the two `docker run` commands from this page, substitutes the image tag and `$PWD`, and keeps `--backend openai` and key forwarding only when both `OMEGA_DOCS_LIVE=1` and a non-empty `OPENAI_API_KEY` are set. Otherwise it drops `--backend openai` and `-e OPENAI_API_KEY`, so the state run uses the free `echo` model; the invocation above does not itself opt into OpenAI. For the web command it also replaces `--rm` with `-d --name <container>` and the fixed host port with an ephemeral loopback port (`examples/docs/deploy/docker/image.docker.test.ts:35`, `examples/docs/deploy/docker/image.docker.test.ts:65-72`, `examples/docs/deploy/docker/image.docker.test.ts:187-193`). A recorded run on Colima passed 6 of 6, before the run stores were encrypted; the store-key test added since has no recorded run yet:

- `--version` printed `1.0.0` as the `node` user.
- The state command with the echo substitution printed `Echo: hello` and left a 5,086-byte `.omega/runs.json`, then plain JSON, in the mounted directory on the host. Without `--durable` no `.omega/` appeared. Without `-w` it exited 1 (the message read `ENOENT: no such file or directory, open 'omega.agent.json'` when this was run; `omega run` now says `cannot read the agent spec omega.agent.json: no such file`).
- `--backend gateway` to Ollama `qwen2.5:0.5b` on the host answered `ready`.
- The `omega web` command answered 200 on a published loopback port, and `docker stop` ended it with exit 0 after 0.3 s.

</details>

## When not to use

- **Your service already runs Node.js.** Import the SDK instead ([Embed an agent in a Node server](embed-in-a-node-server.md)).
- **Several replicas share your tenants.** Use the multinode image ([Run several nodes](multinode.md), [Kubernetes](kubernetes.md)).
- **You want a provider to run a server with accounts.** Future AGI runs that service ([Use Omega with the Future AGI platform](managed-offering.md)).

## Before you start

- Docker, or a runtime with a compatible `docker` command, such as Colima.
- Pull a prebuilt GA v<!-- n: version:@omega/cli -->1.8.2<!-- /n --> container image from GitHub Container Registry (`ghcr.io/future-agi/omega-*`, for example `docker pull ghcr.io/future-agi/omega-server:1.8.2`), or use a checkout of `https://github.com/future-agi/omega` to build the CLI image from source below.
- The local CLI Dockerfile holds the CLI, not a multi-tenant server. [Self-hosting](self-hosting.md) says what runs where.

## Steps

<!-- steps -->
### Keep secrets out of the build context

The Dockerfile copies the whole build context into its build stage, whose layers keep it. `.dockerignore` keeps out dependencies, build output, `.env` files, memory backups and `.omega/` state:

<!-- include: .dockerignore -->
```text
.git
.github
**/node_modules
**/dist
**/coverage
.omega
design-review
# Not image inputs: the benchmark corpora, research experiments and shared test fixtures at the
# repository root. Docker matches these from the context root only, so packages/bench (a workspace
# package) and package-level fixtures stay in.
bench/
experiments/
fixtures/
# Test files never reach an image: every package build excludes them (tsconfig `exclude`).
**/*.test.*
# Local secrets and state: the Dockerfile copies the whole context into the
# build stage, whose layers keep it, so these must never reach it.
# scripts/check-dockerignore.test.mjs holds this list to Docker's matching rules.
.env
.env.*
**/.env
**/.env.*
!.env.example
backup.json
memory-backup.json
**/*-backup.json
**/.omega
```

A test holds these rules to Docker's matching rules. Anything else in your checkout goes into the build stage, key files included, so build from a clean clone:

<!-- verified-by: scripts/check-dockerignore.test.mjs -->
```bash
node --test scripts/check-dockerignore.test.mjs
```

### Build the image

<!-- include: Dockerfile -->
```dockerfile
# Public Omega CLI/TUI image. The hosted product's server images are not built from this repository.
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
# tsc of packages/cli exceeds Node's default heap (~2 GB) and dies with "JavaScript heap out of memory".
# An ARG, so the larger heap applies to this build stage's RUN steps only, never to the runtime image.
ARG NODE_OPTIONS=--max-old-space-size=6144
# Build the CLI and the workspace packages it depends on, then deploy only what it runs with: its
# dist/ and its production dependencies, the workspace ones copied in as packed packages.
RUN pnpm install --frozen-lockfile \
 && pnpm --filter "@omega/cli..." build
# Telemetry build defines: the release workflow passes them; a local build leaves them empty (no-op).
# Declared after the shared build step, so that step's cache layer stays the same across the images.
ARG OMEGA_POSTHOG_KEY=""
ARG OMEGA_POSTHOG_HOST=""
RUN node scripts/release/stamp-telemetry-key.mjs
# The runtime tree: production dependencies only, and of each package the CLI needs (the ones built
# above) its manifest, dist/, links and shipped files; no source, tests, docs, examples or scripts.
# A plain-ESM package with no build step (packages/hub: src/index.mjs, no dist/) ships its JavaScript,
# its JSON Schema and its templates instead.
RUN rm -rf node_modules packages/*/node_modules \
 && pnpm install --frozen-lockfile --offline --prod \
 && mkdir -p /runtime/packages \
 && cp -a package.json pnpm-workspace.yaml node_modules /runtime/ \
 && for dir in packages/*; do \
      if [ -d "$dir/dist" ]; then \
        mkdir -p "/runtime/$dir"; \
        for part in package.json dist node_modules provisioners README.md LICENSE; do \
          if [ -e "$dir/$part" ]; then cp -a "$dir/$part" "/runtime/$dir/"; fi; \
        done; \
      elif [ -f "$dir/src/index.mjs" ]; then \
        mkdir -p "/runtime/$dir"; \
        for part in package.json src schema template index.d.ts README.md LICENSE; do \
          if [ -e "$dir/$part" ]; then cp -a "$dir/$part" "/runtime/$dir/"; fi; \
        done; \
      fi; \
    done \
 && find /runtime/packages -path "*/dist/*" -type f \( -name "*.map" -o -name "*.d.ts" -o -name "*.d.mts" -o -name "*.tsbuildinfo" \) -delete

FROM node:22-bookworm-slim AS runtime
# OCI image metadata. A release build overrides version, revision and created with `--label`.
ARG OMEGA_VERSION=1.8.2
LABEL org.opencontainers.image.title="omega-cli" \
      org.opencontainers.image.description="Omega CLI/TUI: terminal-first agent framework, run as the unprivileged node user" \
      org.opencontainers.image.source="https://github.com/future-agi/omega" \
      org.opencontainers.image.url="https://github.com/future-agi/omega" \
      org.opencontainers.image.vendor="Future AGI" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OMEGA_VERSION}"
# /app and the tree in it are owned by, and run as, the image's unprivileged `node` user (uid 1000),
# not root, so state written from the default working directory (/app/.omega) can be created.
RUN mkdir -p /app && chown node:node /app
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /runtime ./
USER node
# An absolute path, so `-w` can make a mounted directory the working directory.
ENTRYPOINT ["node", "--", "/app/packages/cli/dist/index.js"]
CMD ["help"]
```

The build stage installs the locked dependencies and builds `@omega/cli` with the workspace packages it depends on. It then reinstalls production dependencies only and gathers the [runtime tree](#what-the-image-contains), the only thing the runtime stage copies.

<!-- verified-by: examples/docs/deploy/docker/image.docker.test.ts -->
```text title="Not run by CI: builds the image from the checkout"
docker build -t omega-cli .
```

### Run a command

The entrypoint is the CLI in exec form. The words after the image name are an `omega` command, `help` is the default, and `node` runs as PID 1, so `docker stop` reaches it directly.

```text title="Not run by CI: runs one command and removes the container"
docker run --rm omega-cli --version
docker run --rm -e NODE_NO_WARNINGS=1 omega-cli help
```

### Keep state and pass credentials

Mount your project and make it the working directory with `-w`. This CLI durable-run example is not a migration procedure for Omega Agents sessions or memory; see the [workspace-identity constraint](docker-environments.md#omega-agents-state-in-containers). Pass keys by name, so each value comes from your environment. `--durable` records the run in `.omega/runs.json` under the working directory, which is your mounted project on the host. Without `--durable`, `omega run` keeps no state.

Run `export OMEGA_STORE_KEY=$(openssl rand -base64 32)` once and save the value for later shells: it encrypts the store, and without it `--rm` deletes the container's own key, leaving the store unreadable.

> [!WARNING]
> A value passed with `-e`, and every `omega deploy --local-docker --secret` value, is a container environment variable. It stays out of logs, but anyone who can use the Docker socket on that host (which is root-equivalent) can read it with `docker inspect`. For secrets that are not readable from the container's configuration, deploy to a control plane; see [omega deploy](../reference/cli/deploy.md).

> [!CAUTION]
> This command calls OpenAI with your key, and OpenAI bills your account.

<!-- verified-by: examples/docs/deploy/docker/image.docker.test.ts -->
```text title="Not run by CI: runs a spec on OpenAI"
docker run --rm -e OPENAI_API_KEY -e OMEGA_STORE_KEY -e NODE_NO_WARNINGS=1 -e OMEGA_NO_UPDATE_CHECK=1 \
  -v "$PWD:/work" -w /work \
  omega-cli run --spec omega.agent.json --input "hello" --backend openai --durable
```

Without `--backend`, only the built-in `echo` model is registered: a spec with another `model` stops with `No provider is registered for model …`. Without `-w`, the container starts in `/app`: a relative `--spec` is not found (`omega run: cannot read the agent spec …: no such file`), and with an absolute one the run state goes to `/app/.omega` and leaves with the container.
<!-- /steps -->

<details><summary>Source</summary>

`omega run` registers the `echo` provider and resolves a real one only when `--backend` is given (`packages/cli/src/cli-main.ts:1498-1517`), and a durable run writes `.omega/runs.json` under the working directory (`packages/cli/src/cli-main.ts:1568`).

</details>

For Omega Agents state in containers and deployment environment details, see [Docker deployment environments and container state](docker-environments.md).

## Check that it works

See [Check that it works](docker-image.md#check-that-it-works).

## What the image contains

See [What the image contains](docker-image.md#what-the-image-contains).

## Configuration

Pass these with `-e NAME` (the value comes from your shell) or `--env-file`:

| Variable | Effect in the container |
| --- | --- |
| `NODE_NO_WARNINGS` | `1` hides Node.js warnings on stderr. The CLI drops the SQLite one itself. |
| [`OMEGA_NO_UPDATE_CHECK`](../reference/env.md#network-and-updates) | Any non-empty value turns off the update check that `omega chat` starts. |
| [`OMEGA_OFFLINE`](../reference/env.md#network-and-updates) | `1` keeps full-screen `omega chat` from refreshing its model list (the models.dev catalog and each connected provider's own model list). |
| [`OPENAI_API_KEY`](../reference/env.md#model-endpoints), [`ANTHROPIC_API_KEY`](../reference/env.md#model-endpoints), other vendor keys | The key that `--backend <vendor>` uses for `omega run`, `omega chat` and `omega web`. |
| [`OMEGA_MODEL_BASE_URL`](../reference/env.md#model-endpoints), [`OMEGA_MODEL`](../reference/env.md#model-endpoints), [`OMEGA_MODEL_API_KEY`](../reference/env.md#model-endpoints) | An OpenAI-compatible endpoint for `--backend gateway`, such as a model server you run. |
| [`OMEGA_STORE_KEY`](../reference/env.md#stores-and-paths) | Encrypts the run, session and approval stores under `.omega/`. Unset, the container makes `/home/node/.omega/store.key`, which `--rm` deletes, and with that key gone the store it wrote cannot be read again. Make one with `openssl rand -base64 32`, save it, and pass the same value to every container that shares the store. |
| [`OMEGA_HOME`](../reference/env.md#stores-and-paths) | Moves `~/.omega` (stored logins, user config, custom providers). Point it at a mounted path to keep a login across containers. |
| [`OTEL_EXPORTER_OTLP_ENDPOINT`](../reference/env.md#tracing) | Sends traces to your collector. |

For automatic tracing, see [Automatic trace export policy](../production/observability.md#automatic-trace-export-policy).

- **Keys.** Pass keys as variables. Do not copy `~/.omega/connect.json` into an image.
- **Working directory.** Commands that keep state write under `.omega/` in the working directory, so `-w` and a mount decide where it lives. For Omega Agents sessions and memory, the workspace directory must also retain its canonical real path, device and inode; a mount or `-w` alone does not satisfy this [identity constraint](docker-environments.md#omega-agents-state-in-containers). The container runs as uid 1000, so mount a directory that uid can write to, or pass `--user` with your own uid.
- **Home.** Logins made with `omega login` inside the container land in `/home/node/.omega`, which leaves with the container unless `OMEGA_HOME` points at a volume.

[Environment variables](../reference/env.md#network-and-updates) lists every variable, and [Self-hosting](self-hosting.md#state-and-secrets) lists every file Omega writes.

<details><summary>Source</summary>

`OMEGA_NO_UPDATE_CHECK` is read at `packages/cli/src/update/update-command.ts:621-623`, and only `omega chat` starts the check (`packages/cli/src/chat-command/update-notice.ts:31-48`). `OMEGA_OFFLINE=1` keeps the models.dev catalog off the network (`packages/cli/src/connect/models-dev.ts:176-177`), and the full-screen chat is what loads it (`packages/cli/src/chat/tui/App.tsx:1504-1508`). `omega run --backend` resolves a provider the way `omega chat` does (`packages/cli/src/cli-main.ts:1495-1514`), `omega web` mirrors that (`packages/cli/src/web-command.ts:160-175`), and the gateway backend needs `OMEGA_MODEL_BASE_URL` (`packages/cli/src/chat/backend-resolution.ts:376-382`). `OMEGA_HOME` replaces `~/.omega` (`packages/cli/src/connect/store.ts:191-202`), where the credentials, `config.json` and `providers.json` live (`packages/cli/src/connect/store.ts:228-231`, `packages/cli/src/chat/config.ts:519`, `packages/cli/src/chat/custom-providers/path.ts:9`). `omega run` adds an OTLP exporter to its trace when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (`packages/cli/src/cli-main.ts:1551`, `packages/core/src/default-trace-sink.ts:407-422`).

</details>

### Compose

`docker-compose.yml` is the open-source Docker stack. `docker compose up -d` starts two services from prebuilt GHCR release images (`docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d` builds local `:dev` images instead without overwriting release tags), and profiles add the rest:

<!-- include: docker-compose.yml -->
```yaml
# Omega open-source Docker stack.
#
#   cp .env.example .env              # add a model provider key
#   docker compose up -d              # pull prebuilt GA release images (server :4100, studio :4110)
#   docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d
#                                     # build locally as :dev without overwriting release tags
#
# Profiles add the other images: `--profile cli` (omega-cli), `--profile sandbox` (omega-sandbox) and
# `--profile computer-use` (omega-computer-use, omega-browser-takeover).
#
# `.env` is interpolated into THIS file by compose; it is not forwarded into the containers. The
# provider and Future AGI Gateway credentials are forwarded explicitly (x-omega-env below), so model
# calls inside the containers work with any configured provider. Ports bind to 127.0.0.1 only: put
# TLS and your own access control in front before exposing them beyond this machine.

x-omega-env: &omega-env
  OPENAI_API_KEY: ${OPENAI_API_KEY:-}
  ANTHROPIC_API_KEY: ${ANTHROPIC_API_KEY:-}
  GEMINI_API_KEY: ${GEMINI_API_KEY:-}
  GOOGLE_API_KEY: ${GOOGLE_API_KEY:-}
  OPENROUTER_API_KEY: ${OPENROUTER_API_KEY:-}
  FUTUREAGI_API_KEY: ${FUTUREAGI_API_KEY:-}
  AGENTCC_API_KEY: ${AGENTCC_API_KEY:-}
  AGENTCC_BASE_URL: ${AGENTCC_BASE_URL:-}
  OMEGA_API_KEY: ${OMEGA_API_KEY:-}
  OMEGA_GATEWAY_URL: ${OMEGA_GATEWAY_URL:-}
  OMEGA_SAMPLE_MODEL: ${OMEGA_SAMPLE_MODEL:-}
  OMEGA_MODEL: ${OMEGA_MODEL:-}
  GOOGLE_APPLICATION_CREDENTIALS: ${GOOGLE_APPLICATION_CREDENTIALS:-}
  OMEGA_VERTEX_CREDS: ${OMEGA_VERTEX_CREDS:-}
  OMEGA_VERTEX_SA: ${OMEGA_VERTEX_SA:-}
  GOOGLE_CLOUD_PROJECT: ${GOOGLE_CLOUD_PROJECT:-}
  GOOGLE_CLOUD_LOCATION: ${GOOGLE_CLOUD_LOCATION:-}

services:
  # The agent server: `omega serve` as a headless API (no Studio page) over the project in
  # /app/project (the bundled support-desk sample; mount your own project there to serve it).
  # API calls need the bearer token: docker compose exec omega-server cat /data/serve-token
  omega-server:
    image: ghcr.io/future-agi/omega-server:${OMEGA_VERSION:-1.8.2}
    environment: *omega-env
    ports:
      - "127.0.0.1:${OMEGA_PORT:-4100}:4100"
    volumes:
      - omega-server-data:/data
    healthcheck:
      test: ["CMD-SHELL", "test -s /data/serve-token && node -e \"fetch('http://127.0.0.1:4100/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval: 5s
      timeout: 5s
      retries: 20
      start_period: 5s
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    restart: unless-stopped

  # Studio: the web app and its API on the same project. Open http://localhost:4110 and paste
  # the token from: docker compose exec omega-studio cat /data/serve-token
  omega-studio:
    image: ghcr.io/future-agi/omega-studio:${OMEGA_VERSION:-1.8.2}
    environment: *omega-env
    ports:
      - "127.0.0.1:${OMEGA_STUDIO_PORT:-4110}:4110"
    volumes:
      - omega-studio-data:/data
    healthcheck:
      test: ["CMD-SHELL", "test -s /data/serve-token && node -e \"fetch('http://127.0.0.1:4110/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""]
      interval: 5s
      timeout: 5s
      retries: 20
      start_period: 5s
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    restart: unless-stopped

  # The CLI/TUI image: prints help and exits. Run commands with
  #   docker compose run --rm omega-cli <command>
  omega-cli:
    profiles: [cli]
    image: ghcr.io/future-agi/omega-cli:${OMEGA_VERSION:-1.8.2}
    command: ["help"]
    user: "${UID:-1000}:${GID:-1000}"
    environment: *omega-env

  # The execution sandbox: no network, read-only root filesystem, a throwaway writable /workspace,
  # every capability dropped. It stays up for `docker compose --profile sandbox exec omega-sandbox bash`.
  # Default pulls the prebuilt GHCR release image (`ghcr.io/future-agi/omega-sandbox:${OMEGA_VERSION:-1.8.2}`;
  # set `OMEGA_SANDBOX_IMAGE` in `.env` to override). Building from
  # source via docker-compose.build.yml tags `omega-sandbox:dev` and `omega-agent-sandbox:latest`.
  omega-sandbox:
    profiles: [sandbox]
    image: ${OMEGA_SANDBOX_IMAGE:-ghcr.io/future-agi/omega-sandbox:${OMEGA_VERSION:-1.8.2}}
    command: ["sleep", "infinity"]
    network_mode: none
    read_only: true
    tmpfs:
      - /workspace:rw,size=512m,uid=1000,gid=1000,mode=0755
      - /home/node:rw,size=64m,uid=1000,gid=1000,mode=0755
      - /tmp:rw,size=256m,mode=1777
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]

  # The computer-use desktop (Xvfb, JWM, xdotool, scrot): started the way
  # @omega/computer-use-provider starts it, with no network, read-only, as uid 1000. Its VNC
  # server listens on the container's loopback only; no port is published.
  omega-computer-use:
    profiles: [computer-use]
    image: ghcr.io/future-agi/omega-computer:${OMEGA_VERSION:-1.8.2}
    network_mode: none
    read_only: true
    user: "1000:1000"
    tmpfs:
      - /tmp:rw,size=64m,mode=1777
      - /home/omega:rw,size=128m,uid=1000,gid=1000,mode=0755
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]

  # The browser take-over container (local-build dev image, not pushed to GHCR): headful Chromium on
  # a virtual display, the human view over authenticated noVNC (:6080) and the agent's CDP (:9222),
  # both published on host loopback only. Xvfb, x11vnc, websockify, and Chromium run unprivileged as
  # omega-chromium; all Linux capabilities are dropped except SETUID/SETGID for privilege drop. VNC
  # always requires password auth (set a non-empty VNC_PASSWORD of at least 8 non-whitespace chars to
  # enable noVNC on 127.0.0.1:6080 — standard RFB VNCAuth uses the first 8 bytes; when unset,
  # websockify binds container loopback only with an ephemeral random password). CDP opens only behind
  # a bearer token, installed once, as root, within 30 s of the container starting; with none by then
  # the token bridge exits and CDP stays closed until the container restarts:
  #   TOKEN=$(openssl rand -hex 32)
  #   printf '%s\n' "$TOKEN" | docker compose --profile computer-use exec -T -u root \
  #     omega-browser-takeover /usr/local/lib/omega-browser-takeover/accept-cdp-token
  # The image name is the one the harness's take-over provider uses by default.
  omega-browser-takeover:
    profiles: [computer-use]
    build:
      context: docker/browser-takeover
    image: omega-browser-takeover:dev
    environment:
      VNC_PASSWORD: ${VNC_PASSWORD:-}
    shm_size: "1gb"
    tmpfs:
      - /run/omega-cdp:rw,noexec,nosuid,nodev,size=64k,mode=0700,uid=0,gid=0
    ports:
      - "127.0.0.1:6080:6080"
      - "127.0.0.1:9222:9222"
    cap_drop: [ALL]
    cap_add: [SETUID, SETGID]
    security_opt: ["no-new-privileges:true"]

volumes:
  omega-server-data:
  omega-studio-data:
```

<!-- include: .env.example -->
```text
# Model providers (set the key for whichever vendor you use). docker compose forwards these five
# into the containers; Omega supports more providers (GROQ_API_KEY, XAI_API_KEY, MISTRAL_API_KEY, ...,
# listed in docs/public-docs/components/models-and-providers.md): add such a key to `x-omega-env` in
# docker-compose.yml, or use the Future AGI gateway below, to reach them from the Docker stack
OPENAI_API_KEY=
ANTHROPIC_API_KEY=
GEMINI_API_KEY=
GOOGLE_API_KEY=
OPENROUTER_API_KEY=

# Optional: Future AGI one-key gateway (or custom gateway URL + key)
FUTUREAGI_API_KEY=
AGENTCC_API_KEY=
OMEGA_GATEWAY_URL=
OMEGA_API_KEY=
# Optional: Future AGI gateway base URL for the one-key route (defaults to OMEGA_GATEWAY_URL when unset)
# AGENTCC_BASE_URL=

# Optional: the model, as <vendor>:<model>, for the README examples and the support-desk sample that
# docker compose serves (the sample defaults to the first vendor key set above, or Vertex)
# OMEGA_MODEL=openrouter:qwen/qwen3-coder
# Optional: override the support-desk sample model only (wins over OMEGA_MODEL there)
# OMEGA_SAMPLE_MODEL=openai:gpt-4o-mini
# Optional: Google Vertex AI credentials for vertex:gemini-3.5-flash: a service-account JSON path
# (checked in the order OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS)
# GOOGLE_APPLICATION_CREDENTIALS=
# OMEGA_VERTEX_CREDS=
# OMEGA_VERTEX_SA=
# Optional: Vertex project (defaults to the service account's project) and region (for example us-central1)
# GOOGLE_CLOUD_PROJECT=
# GOOGLE_CLOUD_LOCATION=

# Docker stack (docker compose up): host ports for the agent server and Studio, bound to 127.0.0.1
OMEGA_PORT=4100
OMEGA_STUDIO_PORT=4110

# Optional: release image tag for all five published GHCR services (`omega-server`, `omega-studio`,
# `omega-cli`, `omega-sandbox`, `omega-computer-use`). Leave commented to use docker-compose.yml's
# default (`1.8.2`), or uncomment / export to pin another release or `latest` across every profile.
# OMEGA_VERSION=1.8.2

# Optional: override the execution sandbox image tag. Leave empty to follow `OMEGA_VERSION` via
# docker-compose.yml (`ghcr.io/future-agi/omega-sandbox:${OMEGA_VERSION:-1.8.2}`). For local source builds
# via `docker compose -f docker-compose.yml -f docker-compose.build.yml --profile sandbox build`,
# set `omega-sandbox:dev` or `omega-agent-sandbox:latest`.
OMEGA_SANDBOX_IMAGE=

# Optional: noVNC password for omega-browser-takeover (`--profile computer-use`), 8+ non-whitespace chars
# VNC_PASSWORD=

# Optional: hosted Omega Sandbox / platform API credentials
# FUTUREAGI_OMEGA_API_KEY=
# OMEGA_BASE_URL=
```

- `omega-server` pulls `ghcr.io/future-agi/omega-server` (or builds `docker/agent-server.Dockerfile` as `omega-server:dev` with `docker-compose.build.yml`) and runs `omega serve` with no Studio page on port 4100, published on `127.0.0.1:${OMEGA_PORT:-4100}`. `omega-studio` pulls `ghcr.io/future-agi/omega-studio` (or builds `docker/studio.Dockerfile` as `omega-studio:dev`) and runs `omega serve --studio` on port 4110, published on `127.0.0.1:${OMEGA_STUDIO_PORT:-4110}`. Both serve the support-desk sample in `/app/project`, keep runs and a bearer token created on first start (`/data/serve-token`, mode `0600`) in a named volume, run as `node` with every capability dropped, and report `/health` to Docker's health check.
- Compose reads `.env` to fill in this file. The provider and Future AGI Gateway variables in `x-omega-env` (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OMEGA_API_KEY`, `OMEGA_GATEWAY_URL`) are forwarded into the server, Studio and CLI containers; nothing from the host is mounted.
- `omega-cli` (profile `cli`) runs the release CLI image (`omega-cli:dev` when built via `docker-compose.build.yml`), prints `help` and exits.
- `omega-computer-use` pulls `ghcr.io/future-agi/omega-computer` (or builds `docker/computer-use` as `omega-computer:dev` with `docker-compose.build.yml`) and `omega-browser-takeover` (profile `computer-use`) builds `docker/browser-takeover`. The desktop runs the way `@omega/computer-use-provider` starts it: no network, read-only, as UID `1000`. The take-over container publishes noVNC (6080) and CDP (9222) on loopback only, and CDP opens only behind a bearer token installed through `accept-cdp-token` within 30 seconds of the container starting; with none by then, CDP stays closed until the container restarts.
- `omega-sandbox` (profile `sandbox`) defaults to `ghcr.io/future-agi/omega-sandbox:${OMEGA_VERSION:-1.8.2}` (overridable via `OMEGA_SANDBOX_IMAGE` in `.env`). Building `docker/sandbox.Dockerfile` (`node:22-bookworm-slim` with `git`, Python 3, `pip`, CA certificates, `ripgrep`, `curl` and `jq`) with `docker-compose.build.yml` tags `omega-sandbox:dev` and `omega-agent-sandbox:latest`, the image Omega's Docker sandbox uses when none is named. The image's own command prints `node --version`; compose keeps the container up (`sleep infinity`) for `docker compose exec`, with no network, a read-only root filesystem, every capability dropped, and `tmpfs` mounts for `/workspace`, `/home/node` and `/tmp`, as the image's `node` user (UID/GID `1000:1000`), selected after package installation. The image's `/workspace` belongs to `node`.

For direct sandbox-image runs, Docker's `--user UID:GID` overrides the image user. On POSIX,
use the non-root workspace owner's UID/GID for a writable bind mount; on Windows, prepare
permissions for `1000:1000` or explicitly select another non-root user. A mount hides the
image directory's ownership, and the image does not change ownership of host files.
The image's `USER` alone does not drop capabilities or set `no-new-privileges` on direct runs.
`0:0` runs as ROOT and is not recommended, including with direct `docker run --user 0:0`.

Omega launchers have separate user-selection policies: the harness container provider drops
capabilities and prevents privilege gain by default, but may not override the
image's user to match a mounted workspace. See the identity requirements below. The separate
reference machine provisioner's defaults and `OMEGA_MACHINE_DOCKER_USER` override are documented
in the [core README](../../../packages/core/README.md#reference-docker-machine-provisioner);
that environment variable does not configure the harness container provider.

Run `docker compose -f docker-compose.yml -f docker-compose.build.yml --profile sandbox build omega-sandbox` to build the local `:dev` sandbox image. To run tool calls in the sandbox image, name its tag as the `image` of a [`DockerSandbox`](../components/sandbox.md#dockersandbox) policy, or as `container.image` of a [harness sandbox provider](../components/sandbox.md#harness-sandbox-providers). For the harness provider, setting `container.image` alone is insufficient on root-owned private mounts: configure the workspace identity as described next. No Omega code reads `OMEGA_SANDBOX_IMAGE`.

### Harness sandbox workspace identity

With the default portable workspace lifecycle, the harness creates an owner-private `0700`
workspace on the host and bind-mounts it at `/workspace`. The mount hides the Dockerfile's
`chown node:node /workspace`; that image-layer ownership cannot make a private host mount writable.

| Harness host | Unset `container.user` | Workspace requirement |
| --- | --- | --- |
| Native Linux, non-root harness | The harness's effective UID and real GID | Native bind mounts preserve that owner's identity. No root override is needed. |
| Linux when the harness runs as root | The image's user, `node` (`1000:1000`) | A root-owned `0700` workspace is inaccessible to `node`; explicitly choose the user below, or run the harness as a non-root workspace owner. |
| macOS/Colima or Docker Desktop | The image's user, `node` (`1000:1000`) | Check the ownership visible inside the VM. If a root-owned private mount denies access, consider the explicit user override below. Do not assume a macOS UID has the same mount access inside the VM. |

Prefer a non-root user with verified mount access: set `container: { user: "UID:GID" }`
in the harness config, replacing `UID:GID` with that user's IDs.
For a direct provider, use `createContainerSandboxProvider({ user: "UID:GID" })`.

If a **verified root-owned private mount** denies access and you intentionally accept root execution,
merge this fragment into the configuration passed to `defineHarness`.
Replace the image tag if you built a different one.

<!-- sandbox-root-mapped-workspace -->
<!-- include: examples/docs/deploy/docker/harness-root-workspace.json -->
```json
{
  "sandbox": "container",
  "container": {
    "image": "omega-agent-sandbox:latest",
    "user": "0:0"
  }
}
```

[`container.user`](../components/sandbox-options.md#containersandboxoptions) passes Docker's
`--user` explicitly. For `createContainerSandboxProvider`, put the same `image` and `user`
fields directly in its config. `user: null` preserves the image user; it does not restore root.
`0:0` runs as ROOT and is not recommended.
This is an explicit operator opt-in, **not** a non-root execution mode.
The provider still defaults to `--cap-drop ALL`,
`--security-opt no-new-privileges`, a read-only root filesystem and no network; do not disable
those controls to solve mount permissions.

Prefer a non-root Linux harness, or a backend and
non-root `container.user` whose access to the private mount you have verified. Do not make the
host workspace world-writable: its owner-private permissions are part of the lifecycle boundary.
Dedicated-uid lifecycle mode separately defaults to its proven UID; the table describes portable mode.

If the container cannot enter `/workspace` at start, or a first read/write reports
`permission denied`, `EACCES` or `EPERM`, compare the selected user with the mount's ownership
as seen inside the VM. An unmounted `node --version` or `/workspace` write does not test this case.
The provider does not detect this mismatch or choose the override automatically.

A `container_start_failed` message containing those permission markers includes the `container.user` repair hint.
A nonzero command result with those markers in stderr appends the same hint to its returned stderr.
These case-insensitive text checks do not prove an ownership mismatch.
The CLI passes through other failure text and successful command results; daemon and image errors receive no hint.
The hint does not change exit codes, user selection, mounts or isolation flags.

`packages/core/src/sandbox-image-workspace.test.ts` covers the identity/argument contract and has
an opt-in mounted-workspace regression for root Linux and macOS root-mapped backends. These live
runs are not part of the deterministic checks and must be qualified on the deployment's backend;
no live result for the new defaults is claimed here.

### `omega web` in a container

`omega web` binds `127.0.0.1` by default, which a published port cannot reach. `--host 0.0.0.0 --allow-remote` makes it reachable and prints a warning: the [web console](web-gui.md) signs a caller in only with the one-time address it prints, which a remote caller cannot see unless you show it, and that bind drops its Host check. `--allow-remote` serves plain HTTP, and the server prints one warning saying so. Publish the port on the host's loopback only, as below. A TLS-terminating proxy in front of it, such as Caddy's `reverse_proxy 127.0.0.1:8787`, is required for any network you do not fully control; it should send `X-Forwarded-Proto: https`, which marks the session cookie `Secure`.

<!-- verified-by: examples/docs/deploy/docker/image.docker.test.ts -->
```text title="Not run by CI: the web console on http://127.0.0.1:8787 of the host"
docker run --rm -e NODE_NO_WARNINGS=1 -p 127.0.0.1:8787:8787 \
  omega-cli web --host 0.0.0.0 --allow-remote --port 8787
```

`SIGTERM` closes the server and exits 0, so `docker stop` returns without waiting for its timeout. Requests in flight get 5 seconds to finish and the rest are cancelled, so a reply that is still streaming delays the exit by a few seconds at most.

<details><summary>Source</summary>

The bind default and the warning: `packages/cli/src/web-command.ts:416`, `packages/cli/src/web-command.ts:1895-1910`. The signal handler: `packages/cli/src/web-command.ts:1961-1975`; the close: `packages/cli/src/web-command.ts:686`.

</details>

### The multinode image

`examples/multinode/deploy/Dockerfile` packages the [multinode](multinode.md) reference node. It is the one to copy for a server-shaped container:

<!-- include: examples/multinode/deploy/Dockerfile#L49-L101 -->
```dockerfile
FROM node:22-bookworm-slim AS runtime
LABEL omega.multinode.demo="1"
LABEL org.opencontainers.image.title="omega multinode reference node"
LABEL org.opencontainers.image.description="Reference node over harness-os/tenant-lease. NOT the hosted product's OS daemon."

# The synchronous Postgres client. Without this the image can only run the SQLite control plane,
# which is single-host by nature and therefore not what a replica set needs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

# The whole tree, because node.mjs imports `../../packages/core/dist/index.js` by relative path and
# that dist re-exports @omega/memory through pnpm's node_modules symlinks. Copying /app wholesale
# keeps both intact; carving it up would silently break one or the other.
COPY --from=build /app ./
RUN chmod -R a+rX,go-w /app

# The durable state root. Mount a volume here, one PER REPLICA: a node's claims ledger is its own,
# and two nodes sharing a state root would be two nodes sharing an identity's worth of bookkeeping.
# Pre-created and chowned so a named volume mounted here inherits an ownership the `node` user can
# write to.
RUN mkdir -p /var/lib/omega-node && chown -R node:node /var/lib/omega-node
ENV OMEGA_STATE_DIR=/var/lib/omega-node

# A published port DNATs to the container's IP, so a loopback-only listener would refuse every
# request from outside. Overridable, but this is the only sane default INSIDE a container.
ENV OMEGA_BIND_HOST=0.0.0.0
ENV OMEGA_PORT=8080
EXPOSE 8080

USER node

# Fail the BUILD, not the first request, if the barrel does not carry the lease plane.
RUN node -e "import('/app/packages/core/dist/index.js').then((m) => { \
      for (const name of ['createTenantLeasePostgresStore','createTenantLeaseSqliteStore','createTenantLeaseManager','createTenantAdmission','renderSql','parseRows','TenantLeaseError']) { \
        if (m[name] === undefined) { throw new Error('missing export: ' + name); } \
      } \
      console.log('barrel exports the tenant-lease plane'); \
    })"

# /healthz never touches the store, so a healthy replica means "this process is serving", not
# "the control plane is reachable". Those are different facts and conflating them would make a
# database blip look like three dead replicas.
HEALTHCHECK --interval=2s --timeout=3s --start-period=3s --retries=30 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.OMEGA_PORT||'8080')+'/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# exec form, so the node process is PID 1 and receives SIGTERM directly. That matters: SIGTERM is
# what releases every lease before exit, and a shell wrapper swallowing it would turn every
# graceful stop into a TTL wait.
ENTRYPOINT ["node", "/app/examples/multinode/node.mjs"]
```

- It runs as the `node` user and installs `postgresql-client`, because the Postgres lease store runs `psql`.
- It sets `OMEGA_BIND_HOST=0.0.0.0` and `OMEGA_STATE_DIR=/var/lib/omega-node`. Mount one volume there per replica.
- Its `/healthz` check reports that the process serves, not that the lease store is reachable.
- Its build context comes from `Dockerfile.dockerignore` beside it, which BuildKit uses instead of the root `.dockerignore`. That file admits only the workspace manifests, `packages/core`, `packages/memory`, `scripts` and `examples/multinode`, then restates the secret rules last. The same test checks it.

[Deploy on Kubernetes](kubernetes.md) runs this image as a replica set.

## If something goes wrong

| What you see | Why | Fix |
| --- | --- | --- |
| `No API key for openai. Set OPENAI_API_KEY and run again. …`, exit 1 | No key reached the container | Pass `-e OPENAI_API_KEY`, or use `--env-file` |
| `omega update — no release server is configured …`, exit 1 | The image is not a git checkout, and no valid release source is available from the environment, user config or an accepted installer record | Rebuild the image from a newer checkout |
| The published port of `omega web` gives no reply | It listens on the container's loopback | Add `--host 0.0.0.0 --allow-remote` and publish on `127.0.0.1` |
| `EACCES: permission denied, mkdir '/work/.omega'` | uid 1000 cannot write the mounted directory | Pass `--user "$(id -u):$(id -g)" -e HOME=/tmp -e OMEGA_STORE_KEY` (with `OMEGA_STORE_KEY` exported) |
| Harness container cannot enter `/workspace`, or its first workspace read/write reports `permission denied` / `EACCES` | The sandbox image defaults to `node`; a root-owned private bind mount hides the image-layer ownership | Verify the mount identity; on root-mapped private mounts explicitly set `container.user: "0:0"`, keeping capability drop and no-new-privileges. See [Harness sandbox workspace identity](#harness-sandbox-workspace-identity). |

[Deployment troubleshooting](../help/troubleshooting/deploy.md) collects deployment errors.

<details><summary>Source</summary>

Release-server resolution checks `OMEGA_RELEASE_BASE_URL`, then the user config's `releaseBaseUrl`, with no default (`packages/cli/src/update/release-source.ts:114-121`, `packages/cli/src/update/release-source.ts:371-379`). The command also accepts an installer-recorded fallback when the install ownership check passes (`packages/cli/src/update/installer-release-source.ts:54-88`); with no source, a user-invoked update exits 1 (`packages/cli/src/update/update-command.ts:408-415`). The image-context check: `.github/workflows/ci.yml:149-150`. The example and output jobs: `.github/workflows/ci.yml:331-340`, `.github/workflows/ci.yml:418-420`. The image build and run: `.github/workflows/ci.yml:794-801`.

</details>

> [!WARNING]
> **Limits.**
> - Docker CI builds and smoke-starts the six-image Compose stack and the multinode reference image. The multinode image is built from source and is not published.
> - The image is a CLI. Its `omega serve` serves a Studio project, not the Omega runtime API. [Self-hosting](self-hosting.md)
> - Prebuilt release images (`omega-server`, `omega-studio`, `omega-cli`, `omega-sandbox`, `omega-computer`) are published on GitHub Container Registry (`ghcr.io/future-agi/omega-*`) for release tags.

## Related

<!-- cards -->
- [Self-hosting](self-hosting.md): what open source Omega runs, and where its state lives.
- [Multinode](multinode.md): several nodes that each own a disjoint set of tenants.
- [Sandbox](../components/sandbox.md): run tool calls in containers.
- [Environment variables](../reference/env.md): every variable the CLI reads.
<!-- /cards -->
