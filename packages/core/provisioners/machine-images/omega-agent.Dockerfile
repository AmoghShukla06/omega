# =================================================================================================
# The AGENT-READY machine image: a room with the agent inside.
#
# The machine plane (`packages/core/src/harness-os/machine/`) boots one container per tenant and
# leaves it idling (`sleep infinity`). Until this image existed the room was EMPTY - the reference
# template was `alpine:3.20`, which can sleep but cannot run agent work. This image is the same
# room with the Omega runtime, the omega CLI, and the toolchain agent work actually needs:
#
#   - node 22            - the Omega runtime itself
#   - git                - clone/commit/diff, the bread of agent work
#   - python3            - the second-most-requested interpreter in agent tasks
#   - curl + CA certs    - fetching over TLS
#   - build-essential    - gcc/g++/make, so `npm install` native deps and C toolchain tasks work
#   - procps             - ps/pgrep/pkill for process management inside the machine
#   - chromium           - session browser on the same machine as files and terminals
#   - @omega/core built  - the full core package, declaration emit and all
#   - @omega/cli built   - `omega` on PATH (a thin wrapper over packages/cli/dist/index.js)
#
# Boot it through the reference provisioner (`packages/core/provisioners/docker-machine.mjs`) with
# `spec.templateId = <this image's tag>`; execute work inside it through
# `createMachineExecSandboxProvider` (`packages/core/src/harness-os/machine/machine-exec-provider.ts`).
# The executed proof is `packages/core/src/harness-os-machine-exec.test.ts`.
#
# ## Size honesty
#
# The final image carries the CLI's deployed production dependency closure plus the C toolchain.
# Sources and build-only dependencies stay in the build stage. pnpm deploy assembles its own complete
# symlink/store layout; the final COPY never includes the development workspace or its old layers.
# Core's published provisioners remain available alongside its built JavaScript and declarations.
#
# The build context is trimmed by `omega-agent.Dockerfile.dockerignore` next to this file (BuildKit
# prefers `<dockerfile>.dockerignore` and REPLACES the repo-root rules, so the important denials -
# `**/node_modules`, `**/dist`, `**/.omega` (293 MB of runtime state) - are restated there).
# =================================================================================================

# ---- build ---------------------------------------------------------------------------------
# A real build with declaration emit, not a --noEmit typecheck: in this repo those are different
# things and only the former proves the packages can be consumed.
# Keep build/runtime on the same supported Debian release and immutable multi-platform base.
FROM node:22-trixie-slim@sha256:7b8a0c89c54499bee567618f96578e1a12a800f062fbdbfd1fb6a443fa6f6284 AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

COPY . .

# Every workspace importer's manifest is in the context, which is what --frozen-lockfile needs.
RUN pnpm install --frozen-lockfile

# "@omega/cli..." = the CLI and its workspace dependency closure (@omega/core among them), built in
# topological order. If this line fails, the fallback documented in the module header of the
# machine-exec provider is to build "@omega/core..." only and ship without the `omega` bin - do
# that HONESTLY (drop the omega wrapper below too), never by faking a bin that cannot run.
RUN pnpm --filter "@omega/cli..." build \
 && test -f /app/packages/core/dist/index.js \
 && test -f /app/packages/core/dist/index.d.ts \
 && test -f /app/packages/cli/dist/index.js

# Fail the BUILD, not the first exec, if the core barrel does not carry the machine plane.
RUN node -e "import('/app/packages/core/dist/index.js').then((m) => { \
      for (const name of ['createWarmMachinePool','createCommandMachineDriver','createMachineExecSandboxProvider']) { \
        if (m[name] === undefined) { throw new Error('missing export: ' + name); } \
      } \
      console.log('barrel exports the machine plane'); \
    })"

# Prepare only publishable workspace files and production dependencies. The temporary manifest
# projection affects packaging inside this build stage, never the repository or dependency versions.
RUN node -e "const fs=require('node:fs');for(const dir of fs.readdirSync('/app/packages')){const p='/app/packages/'+dir+'/package.json';if(!fs.existsSync(p))continue;const m=JSON.parse(fs.readFileSync(p,'utf8'));m.files=m.files||['dist'];fs.writeFileSync(p,JSON.stringify(m));}" \
 && pnpm --filter @omega/cli --prod --legacy deploy /runtime/packages/cli \
 && ln -s packages/cli/node_modules /runtime/node_modules \
 && for package in /runtime/packages/cli/node_modules/@omega/*; do \
      name="$(basename "$package")"; test "$name" = cli || ln -s "cli/node_modules/@omega/$name" "/runtime/packages/$name"; \
    done \
 && test -f /runtime/packages/core/dist/index.d.ts \
 && test ! -d /runtime/packages/core/src \
 && test ! -d /runtime/packages/cli/src \
 && test ! -e /runtime/node_modules/.bin/vitest \
 && test ! -e /runtime/node_modules/.bin/esbuild

# ---- runtime -------------------------------------------------------------------------------
FROM node:22-trixie-slim@sha256:7b8a0c89c54499bee567618f96578e1a12a800f062fbdbfd1fb6a443fa6f6284 AS runtime
LABEL omega.multinode.demo="1"
LABEL org.opencontainers.image.title="omega agent machine"
LABEL org.opencontainers.image.description="Per-tenant machine image: Omega runtime + omega CLI + git/python3/curl/build tools. Idles until told to work."

# The agent toolchain. build-essential is deliberate (native npm deps, C tasks); procps gives the
# in-machine process management (`ps`, `pkill`) that agent work and diagnostics lean on. uv is a
# user-space Python tool manager; its tool, cache and managed-Python directories are configured below
# so installs do not need root or a global write.
# Debian's Google service credentials are unused by the session browser. Remove them before this
# layer is committed: deleting them later would leave credentials in the saved image's history.
COPY --from=ghcr.io/astral-sh/uv:0.13.10 /uv /uvx /usr/local/bin/
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends \
      git python3 python3-venv curl ca-certificates build-essential procps chromium \
 && rm -f /etc/chromium.d/apikeys \
 && test ! -e /etc/chromium.d/apikeys \
 && rm -rf /var/lib/apt/lists/*

# Node 22's base still bundles an older npm dependency closure. Keep the package manager usable
# for agent work, with the supported release that includes the patched tar/pacote dependencies.
RUN npm install --global --ignore-scripts --no-audit --no-fund npm@11.19.1 \
 && test "$(npm --version)" = "11.19.1" \
 && npm cache clean --force

WORKDIR /app

# Copy the prepared runtime tree only. Development files never enter a final saved image layer.
COPY --from=build /runtime ./

# `omega` on PATH: a thin exec wrapper over the built CLI (its package.json bin is dist/index.js).
RUN printf '#!/bin/sh\nexec node /app/packages/cli/dist/index.js "$@"\n' > /usr/local/bin/omega \
 && chmod 0755 /usr/local/bin/omega \
 && omega --version

# Workspaces and HOME must also be writable when the provisioner selects a host UID that is not
# node's UID. Sticky directories support those numeric users without making the shipped /app tree
# writable. This is one tenant per machine, not isolation between users or workspaces in it.
RUN mkdir -p /workspaces /home/omega/.omega-tools \
 && chown node:node /workspaces /home/omega /home/omega/.omega-tools \
 && chmod 1777 /workspaces /home/omega /home/omega/.omega-tools
ENV HOME=/home/omega \
    OMEGA_TOOLS_DIR=/home/omega/.omega-tools \
    UV_TOOL_DIR=/home/omega/.omega-tools/tools \
    UV_TOOL_BIN_DIR=/home/omega/.omega-tools/bin \
    UV_CACHE_DIR=/home/omega/.omega-tools/cache \
    UV_PYTHON_INSTALL_DIR=/home/omega/.omega-tools/python \
    PATH=/home/omega/.omega-tools/bin:${PATH}

# All system/global package installation above stays in root build steps. uv installs Python tools
# into the writable per-tenant tool directory; project-local npm installs (including native
# compilation) run in a workspace with the writable HOME. Runtime apt/global writes are not granted.
USER node

# A machine idles until told to work. The reference provisioner passes this explicitly; the CMD
# makes a bare `docker run` of this image behave identically.
CMD ["sleep", "infinity"]
