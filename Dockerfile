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
# Keep the browser cache in a shared, readable location so the unprivileged runtime user can launch it.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=build --chown=node:node /runtime ./
RUN npx --yes playwright@1.65.1 install --with-deps chromium \
 && chmod -R a+rX /ms-playwright
USER node
# An absolute path, so `-w` can make a mounted directory the working directory.
ENTRYPOINT ["node", "--", "/app/packages/cli/dist/index.js"]
CMD ["help"]
