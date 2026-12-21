# `@omega/studio-adapter-bridge`

Studio entry adapter for agents running in separate Node.js or Python processes over the `omega-bridge/1` HTTP protocol.

## Overview

`@omega/studio-adapter-bridge` connects external framework runtimes (such as LangGraph Python/JS, Mastra, Vercel AI SDK, PydanticAI, Claude Agent SDK, or custom ASGI/HTTP callables) to `@omega/studio` and `@omega/agent-server` (`omega dev` and `omega serve`).

It provides:

- Bridge entry discovery and lifecycle management for `omega-bridge/1` subprocesses
- Bundled Python bridge modules (`dist/omega_bridge`) and isolated Node bridge runtime (`dist/node_runtime`)
- `./ambient-configurable`: ambient run configuration propagation across bridged child processes
- `./postgres-provision`: PostgreSQL checkpointer and store provisioning helpers for bridged deployments

## Entry points

- `@omega/studio-adapter-bridge`: bridge adapter, entry discovery, subprocess supervisor, and protocol client
- `@omega/studio-adapter-bridge/ambient-configurable`: ambient configurable context helpers
- `@omega/studio-adapter-bridge/postgres-provision`: PostgreSQL provisioning helpers for bridged runs

## License

Apache-2.0
