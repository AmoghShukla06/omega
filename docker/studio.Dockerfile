# Omega Studio image: the Studio web app (@omega/studio-ui) and its API (@omega/studio), served by
# `omega serve --studio` on port 4110.
#
#   docker build -f docker/studio.Dockerfile -t omega-studio:local .
#   docker run --rm -p 127.0.0.1:4110:4110 -v omega-studio-data:/data omega-studio:local
#
# Open http://localhost:4110 and paste the token from /data/serve-token when the page asks for it
# (`docker compose exec omega-studio cat /data/serve-token`). The page and /health need no token;
# every API call does. The project is /app/project: the bundled support-desk sample unless you
# mount your own there. Runs, the token and tool output live in the /data volume.
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
# tsc of packages/cli exceeds Node's default heap (~2 GB). An ARG, so it applies to this stage's RUN steps only.
ARG NODE_OPTIONS=--max-old-space-size=6144
# The CLI closure (`omega serve`): it depends on @omega/studio, which depends on the @omega/studio-ui page bundle.
# The same instruction as the root Dockerfile and docker/agent-server.Dockerfile, so one build cache serves all three.
RUN pnpm install --frozen-lockfile \
 && pnpm --filter "@omega/cli..." build
# Telemetry build defines: the release workflow passes them; a local build leaves them empty (no-op).
# Declared after the shared build step, so that step's cache layer stays the same across the images.
ARG OMEGA_POSTHOG_KEY=""
ARG OMEGA_POSTHOG_HOST=""
RUN node scripts/release/stamp-telemetry-key.mjs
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
 && test -d /runtime/packages/studio/dist \
 && test -d /runtime/packages/studio-ui/dist \
 && mkdir -p /runtime/project \
 && cp -a packages/studio/samples/support-desk/. /runtime/project/ \
 && chmod -R a+rX,go-w /runtime

FROM node:22-bookworm-slim AS runtime
ARG OMEGA_VERSION=1.9.0
LABEL org.opencontainers.image.title="omega-studio" \
      org.opencontainers.image.description="Omega Studio: the web app and API for building, running and inspecting agents, run as the unprivileged node user" \
      org.opencontainers.image.source="https://github.com/future-agi/omega" \
      org.opencontainers.image.url="https://github.com/future-agi/omega" \
      org.opencontainers.image.vendor="Future AGI" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OMEGA_VERSION}"
# The code stays root-owned and read-only to the server; only /data (runs, token, outbox) is node's.
RUN mkdir -p /app /data && chown node:node /data
WORKDIR /app
ENV NODE_ENV=production \
    SUPPORT_DESK_OUTBOX=/data/outbox
COPY --from=build /runtime ./
USER node
VOLUME ["/data"]
EXPOSE 4110
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4110/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "--", "/app/packages/cli/dist/index.js"]
# --studio serves the page on a non-loopback --host (the container's 0.0.0.0) behind the bearer token.
CMD ["serve", "--project", "/app/project", "--host", "0.0.0.0", "--port", "4110", "--store", "/data/studio.sqlite", "--token-file", "/data/serve-token", "--create-token-file", "--studio"]
