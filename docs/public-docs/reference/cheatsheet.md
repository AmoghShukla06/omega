# Cheatsheet
<!-- page: type=reference status=ready -->

The most-used Omega CLI commands, package installs, and TypeScript SDK entry points on one screen.

## Install

- Global CLI: `npm install -g @future-agi/omega`
- Standalone TypeScript project (Node 22.18+): `npm init -y && npm pkg set type=module && npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory`
- Python client: `pip install omega-client`

> Always install and import `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory`. Do not install `@omega/*` from public npm; that scope belongs to an unrelated third party.

## CLI commands

| Command | Purpose |
| --- | --- |
| `omega init` | Scaffold a new Omega project in the current directory |
| `omega chat` | Start an interactive terminal session with tools and approval gates |
| `omega run "<prompt>"` | Run a single non-interactive task and print the answer |
| `omega web` | Launch the local web GUI on `127.0.0.1` |
| `omega serve` | Start the HTTP agent server |
| `omega doctor` | Verify Node, provider keys, sandbox posture, and local setup |
| `omega memory status` | Inspect the active memory store |
| `omega deploy --platform --token-file <path> --name <name>` | Deploy an agent to the hosted platform |

## TypeScript SDK (`@future-agi/omega-core`)

| Export | Purpose |
| --- | --- |
| `createOmega({ providers, agents })` | Build an Omega application runtime |
| `createProviderFromModel(spec)` | Resolve a provider from `<vendor>:<model>` (for example `openai:gpt-6.3-astra`) |
| `agent({ id, name, instructions, model })` | Declare an agent specification |
| `defineCrew({ app, tasks })` | Compose multi-agent tasks with `context` dependencies and `.kickoff(inputs)` |
| `DurableRunController` / `DurableRunWorker` | Submit and resume crash-durable background runs backed by `FileDurableRunStore` |

## Common environment variables

| Variable | Purpose |
| --- | --- |
| `OMEGA_MODEL` | Default `<vendor>:<model>` string (for example `openai:gpt-6.3-astra`) |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY` | Provider API credentials |
| `FI_API_KEY` / `FI_SECRET_KEY` | Future AGI Observe tracing credentials |

See [Quickstart](../get-started/quickstart.md), [CLI reference](cli.md), and [Environment variables](env.md) for full details.
