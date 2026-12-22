FROM node:22-bookworm-slim
# Omega execution sandbox: the image agent tool calls run in (DockerSandbox / the harness container
# provider). Node 22, Python 3, git, ripgrep, curl and jq; no secrets, no build context beyond this
# file. Run it with no network, a read-only root filesystem and a writable /workspace (see the
# omega-sandbox service in docker-compose.yml).
ARG OMEGA_VERSION=1.9.0
LABEL org.opencontainers.image.title="omega-sandbox" \
      org.opencontainers.image.description="Omega execution sandbox: Node 22, Python 3, git, ripgrep, curl and jq, run as the unprivileged node user (uid 1000)" \
      org.opencontainers.image.source="https://github.com/future-agi/omega" \
      org.opencontainers.image.url="https://github.com/future-agi/omega" \
      org.opencontainers.image.vendor="Future AGI" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OMEGA_VERSION}"
WORKDIR /workspace
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 python3-pip ca-certificates ripgrep curl jq \
  && rm -rf /var/lib/apt/lists/* \
  && chown node:node /workspace
USER node
ENV NODE_ENV=production
CMD ["node", "--version"]
