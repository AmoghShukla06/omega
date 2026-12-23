# Omega agent server image: `omega serve` (@omega/agent-server) as a headless HTTP API on port 4100.
#
#   docker build -f docker/agent-server.Dockerfile -t omega-server:local .
#   docker run --rm -p 127.0.0.1:4100:4100 -v omega-server-data:/data omega-server:local
#
# The server serves the Studio project in /app/project: the bundled support-desk sample
# (packages/studio/samples/support-desk) unless you mount your own project there. A project under
# /app resolves @omega/* from /app/node_modules, so it needs no install of its own. Runs, the bearer
# token (/data/serve-token, created on first start, mode 0600) and tool output live in the /data volume.
# GET /health needs no token; every API call needs `Authorization: Bearer <contents of /data/serve-token>`.
# The Studio page is off here (OMEGA_SERVE_NO_STUDIO=1); docker/studio.Dockerfile serves it.
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
# tsc of packages/cli exceeds Node's default heap (~2 GB). An ARG, so it applies to this stage's RUN steps only.
ARG NODE_OPTIONS=--max-old-space-size=6144
# `omega serve` is a CLI command, so the server is the CLI closure: @omega/cli and every workspace
# package it depends on (@omega/agent-server, @omega/studio, @omega/studio-ui, @omega/core, ...).
RUN pnpm install --frozen-lockfile \
 && pnpm --filter "@omega/cli..." build
# Telemetry build defines: the release workflow passes them; a local build leaves them empty (no-op).
# Declared after the shared build step, so that step's cache layer stays the same across the images.
ARG OMEGA_POSTHOG_KEY=""
ARG OMEGA_POSTHOG_HOST=""
RUN node scripts/release/stamp-telemetry-key.mjs
# The runtime tree: production dependencies only, and of each built package its manifest, dist/, links
# and shipped files; no source, tests, docs, examples or scripts. Then the default project.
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
 && find /runtime/packages -path "*/dist/*" -type f \( -name "*.map" -o -name "*.d.ts" -o -name "*.d.mts" -o -name "*.tsbuildinfo" \) -delete \
 && test -f /runtime/packages/cli/dist/index.js \
 && test -f /runtime/packages/agent-server/dist/index.js \
 && mkdir -p /runtime/project \
 && cp -a packages/studio/samples/support-desk/. /runtime/project/ \
 && chmod -R a+rX,go-w /runtime

FROM node:22-bookworm-slim AS runtime
ARG OMEGA_VERSION=1.9.0
LABEL org.opencontainers.image.title="omega-server" \
      org.opencontainers.image.description="Omega agent server (omega serve): the Studio HTTP API, run as the unprivileged node user" \
      org.opencontainers.image.source="https://github.com/future-agi/omega" \
      org.opencontainers.image.url="https://github.com/future-agi/omega" \
      org.opencontainers.image.vendor="Future AGI" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OMEGA_VERSION}"
# The code stays root-owned and read-only to the server; only /data (runs, token, outbox) is node's.
RUN mkdir -p /app /data && chown node:node /data
WORKDIR /app
ENV NODE_ENV=production \
    OMEGA_SERVE_NO_STUDIO=1 \
    SUPPORT_DESK_OUTBOX=/data/outbox
COPY --from=build /runtime ./
USER node
VOLUME ["/data"]
EXPOSE 4100
# /health answers 200 once the project's worker is ready and 503 while it starts, fails or drains.
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4100/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "--", "/app/packages/cli/dist/index.js"]
CMD ["serve", "--project", "/app/project", "--host", "0.0.0.0", "--port", "4100", "--store", "/data/server.sqlite", "--token-file", "/data/serve-token", "--create-token-file", "--no-studio"]
