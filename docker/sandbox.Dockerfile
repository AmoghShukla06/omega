FROM node:22-bookworm-slim
# Omega execution sandbox: the image agent tool calls run in (DockerSandbox / the harness container
# provider). Node 22, Python 3, git, ripgrep, curl, jq and uv; no secrets, no build context beyond
# this file. Run it with no network, a read-only root filesystem and a writable /workspace (see the
# omega-sandbox service in docker-compose.yml).
ARG OMEGA_VERSION=1.8.2
LABEL org.opencontainers.image.title="omega-sandbox" \
      org.opencontainers.image.description="Omega execution sandbox: Node 22, Python 3, git, ripgrep, curl and jq, run as the unprivileged node user (uid 1000)" \
      org.opencontainers.image.source="https://github.com/future-agi/omega" \
      org.opencontainers.image.url="https://github.com/future-agi/omega" \
      org.opencontainers.image.vendor="Future AGI" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${OMEGA_VERSION}"
WORKDIR /workspace
COPY --from=ghcr.io/astral-sh/uv:0.13.10 /uv /uvx /usr/local/bin/
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 python3-pip python3-venv ca-certificates ripgrep curl jq \
  && rm -rf /var/lib/apt/lists/* \
  && chown node:node /workspace
USER node
ENV NODE_ENV=production \
    OMEGA_TOOLS_DIR=/workspace/.omega-tools \
    UV_TOOL_DIR=/workspace/.omega-tools/tools \
    UV_TOOL_BIN_DIR=/workspace/.omega-tools/bin \
    UV_CACHE_DIR=/workspace/.omega-tools/cache \
    UV_PYTHON_INSTALL_DIR=/workspace/.omega-tools/python \
    PATH=/workspace/.omega-tools/bin:${PATH}
CMD ["node", "--version"]
