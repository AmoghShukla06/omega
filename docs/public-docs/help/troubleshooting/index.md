# Troubleshooting
<!-- page: type=landing status=ready -->

Find the page for the error on your screen. Paste the message into search (`/` or ⌘K): every entry is headed by the exact text it explains, and shows the cause, the fix and a tested example.

For `TUI-TURN-001` with "An exact deterministic answer cannot settle without successful local-executor evidence" or "Message stopped: you declined the script", see [When an exact answer is withheld](../../chat/orchestration-script-runs.md#when-an-exact-answer-is-withheld). For an orchestration script that reads `network_disabled` or "This script uses the network", see [Network access is off](../../chat/orchestration-script-runs.md#network-access-is-off).

Start with `omega doctor`, which checks Node.js, keys, MCP servers and configuration in one go ([Diagnostics](diagnostics.md)).

<!-- cards cols=2 -->
- [Install and build](install-and-build.md): Node.js, pnpm, builds and imports.
- [Running agents](running-agents.md): `omega run`, `omega worker` and `runAgent`.
- [Models and keys](models-and-keys.md): model strings, providers and missing keys.
- [Model provider errors](model-provider-errors.md): the vendor's HTTP errors and timeouts.
- [Tools and MCP](tools-and-mcp.md): tool definitions, refused calls, MCP servers.
- [Memory](memory.md): stores, scopes and recall.
- [Workflows and durable runs](workflows-and-durable-runs.md): runs that pause, resume or queue.
- [Societies and subagents](societies-and-subagents.md): groups of agents.
- [Evals and releases](evals-and-releases.md): suites, judges and release gates.
- [Channels and gateway](channels-and-gateway.md): Slack, Telegram, WhatsApp and webhooks.
- [Sandbox and shell](sandbox-and-shell.md): commands and workspaces.
- [Windows and WSL](windows-and-wsl.md): run Omega from Windows against a WSL repository.
- [Deploy](deploy.md): containers and servers.
- [Diagnostics](diagnostics.md): `omega doctor` and the other checks.
<!-- /cards -->

## Install and build

| If you see | Read | Tested example |
| --- | --- | --- |
| `Omega requires Node.js 22.18.0 or later` or `pnpm not found` from `install.sh` | [Install and build](install-and-build.md) | [what-you-see.test.ts](../../../../examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.test.ts) |
| `does not provide an export named` | [Install and build](install-and-build.md#syntaxerror-the-requested-module-omegacore-does-not-provide-an-export-named-createomegaapp) | [what-you-see.test.ts](../../../../examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.test.ts) |
| `Cannot find package '@omega/agent-server'` | [Install and build](install-and-build.md#error-err_module_not_found-cannot-find-package-omegaagent-server) | [what-you-see.test.ts](../../../../examples/docs/help/troubleshooting/hl1/install-and-build/what-you-see.test.ts) |

## Running agents from the CLI

| If you see | Read | Tested example |
| --- | --- | --- |
| `Agent contract blocked:` and `No tool is registered for` | [Running agents](running-agents.md#agent-contract-blocked-tools0-no-tool-is-registered-for-search_docs) | [cli.test.ts](../../../../examples/docs/help/troubleshooting/hl1/running-agents/cli.test.ts) |
| `Agent contract blocked:` and `No provider is registered for model` | [Models and keys](models-and-keys.md#omega-run-no-provider-for-model-vertexgemini-35-flash) | [cli.test.ts](../../../../examples/docs/help/troubleshooting/hl1/models-and-keys/cli.test.ts) |
| `Provider unavailable:` | [Models and keys](models-and-keys.md#provider-unavailable-no-openai-credential-found) | [cli.test.ts](../../../../examples/docs/help/troubleshooting/hl1/models-and-keys/cli.test.ts) |
| `omega: no --backend given, so chat is using Vertex AI` | [Models and keys](models-and-keys.md#omega-no---backend-given-so-chat-is-using-vertex-ai-gemini-35-flash-because-google_application_credentials-is-set) | [cli.test.ts](../../../../examples/docs/help/troubleshooting/hl1/models-and-keys/cli.test.ts) |
| `omega run` answers `Echo: …` | [Running agents](running-agents.md#omega-run-answers-echo-) | [cli.test.ts](../../../../examples/docs/help/troubleshooting/hl1/running-agents/cli.test.ts) |
| `Exit 0: No run was available to drain.` | [Running agents](running-agents.md#omega-worker-exits-straight-away-exit-0-no-run-was-available-to-drain) | [cli.test.ts](../../../../examples/docs/help/troubleshooting/hl1/running-agents/cli.test.ts) |
| `Run <id> is still running` after `kill -9` of a worker | [Running agents](running-agents.md#a-killed-workers-run-stays-running-run-id-is-still-running) | [killed-worker-transcript.test.ts](../../../../examples/docs/orchestration/durable-runs/killed-worker-transcript.test.ts) |

## Models and providers

| If you see | Read | Tested example |
| --- | --- | --- |
| `Unknown model vendor 'olama'` | [Models and keys](models-and-keys.md#unknown-model-vendor-olama) | [local-model.test.ts](../../../../examples/docs/help/troubleshooting/hl1/models-and-keys/local-model.test.ts) |
| `Model provider … failed: 401` | [Model provider errors](model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-401) | [what-you-see.test.ts](../../../../examples/docs/help/troubleshooting/hl1/model-provider-errors/what-you-see.test.ts) |
| `context_length_exceeded` or `prompt is too long` | [Model provider errors](model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-400-context_length_exceeded) | [what-you-see.test.ts](../../../../examples/docs/help/troubleshooting/hl1/model-provider-errors/what-you-see.test.ts) |
| `Model provider … failed: 429` | [Model provider errors](model-provider-errors.md#model-provider-openaigpt-4o-mini-failed-429-rate_limit_exceeded) | [retry.test.ts](../../../../examples/docs/help/troubleshooting/hl1/model-provider-errors/retry.test.ts) |
| `TimeoutError: The operation was aborted due to timeout` | [Model provider errors](model-provider-errors.md#timeouterror-the-operation-was-aborted-due-to-timeout) | [timeout.test.ts](../../../../examples/docs/help/troubleshooting/hl1/model-provider-errors/timeout.test.ts) |
| `TypeError: fetch failed` | [Model provider errors](model-provider-errors.md#typeerror-fetch-failed) | [what-you-see.test.ts](../../../../examples/docs/help/troubleshooting/hl1/model-provider-errors/what-you-see.test.ts) |
| `OmegaFinalResponseRequiredError` | [Running agents](running-agents.md#omegafinalresponserequirederror-the-model-returned-no-user-visible-content-during-turn-1) | [turns.test.ts](../../../../examples/docs/help/troubleshooting/hl1/running-agents/turns.test.ts) |
| `Structured output failed validation` or `Structured output expected JSON` | [Running agents](running-agents.md#structured-output-failed-validation-capital-is-required) | [typed-reply.test.ts](../../../../examples/docs/help/troubleshooting/hl1/running-agents/typed-reply.test.ts) |
| `OmegaSpendBudgetExceededError` | [Running agents](running-agents.md#omegaspendbudgetexceedederror-paid-model-provider-openaigpt-4o-mini-has-no-valid-positive-price-table-entry) | [budget.test.ts](../../../../examples/docs/help/troubleshooting/hl1/running-agents/budget.test.ts) |

## Tools and MCP

| If you see | Read | Tested example |
| --- | --- | --- |
| `tool withdrawn` | [Recover a withdrawn tool](tools-and-mcp.md#if-a-tool-call-returns-tool-withdrawn) | — |
| `stopped at step …: tool withdrawn` or `tool failed: tool withdrawn` | [Composite or CodeAct step refused](../../components/tools-options.md#composite-step-unavailable-or-codeact-tool-withdrawn) | [Core regression](../../../../packages/core/src/tool-withdrawal-nested.test.ts) |
| `withheld tools:` or `TUI-MCP-006` | [MCP server outage and reconnect](tools-and-mcp.md#check-the-mcp-supervisor-in-full-screen-chat) | [CLI regression](../../../../packages/cli/src/chat/tui/mcp-toggle.test.ts) |
| `tool.withdrawn`, `tool.restored` or `toolWithdrawn` | [Filter a tool withdrawal trace](tools-and-mcp.md#filter-a-tool-withdrawal-trace) | [CLI trace tests](../../../../packages/cli/src/trace-list-command.test.ts) |
| `ok: false` with an `Invalid input for` error | [Fix the tool arguments](tools-and-mcp.md#invalid-input-for-get_order-inputorderid-must-be-a-string-fix-the-arguments-and-call-the-tool-again) | [order-desk.test.ts](../../../../examples/docs/help/troubleshooting/hl1/tools-and-mcp/order-desk.test.ts) |
| `Tool approval is required, but no approval handler is configured.` | [Tools and MCP](tools-and-mcp.md#tool-approval-is-required-but-no-approval-handler-is-configured) | [order-desk.test.ts](../../../../examples/docs/help/troubleshooting/hl1/tools-and-mcp/order-desk.test.ts) |
| `McpServerNotAllowedError` | [Tools and MCP](tools-and-mcp.md#mcpservernotallowederror-mcp-server-scratchpad-is-not-allowed) | [mcp-allowlist.test.ts](../../../../examples/docs/help/troubleshooting/hl1/tools-and-mcp/mcp-allowlist.test.ts) |
| An MCP server that does not load in chat | [Tools and MCP](tools-and-mcp.md#note-project-scope-servers-never-auto-load-safety-floor) | [cli.test.ts](../../../../examples/docs/help/troubleshooting/hl1/tools-and-mcp/cli.test.ts) |

An error that is not here may be a known defect: see [Known issues](../known-issues.md). To report a new one, [Get help](../get-help.md) says what to attach.
