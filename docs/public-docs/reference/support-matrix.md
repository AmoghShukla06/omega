# Support matrix
<!-- page: type=reference status=ready applies-to=sdk,cli -->

Omega has two different integration layers. **Native surfaces** have an Omega-owned lifecycle and status model. **Generic adapters** can launch a command you describe, but they do not turn that command into a provider-specific session, question, resume or usage integration.

This page is the support boundary for the integrations most often used to delegate coding work. `yes` means the complete lifecycle in the column is supported; `partial` means the row is useful but one or more lifecycle operations are not available; `generic` means the command can be described and run, not that Omega has a vendor adapter.

## Coding-agent CLIs

| Agent or CLI | Launch | Status and readiness | Questions | Resume | Usage | Support level |
| --- | --- | --- | --- | --- | --- | --- |
| Omega code worker | yes | yes | yes, through the supervisor/mailbox flow | yes, with `code-worker continue` and saved interactive sessions | yes, in run receipts and session records | **native** |
| Claude Code | yes, with `omega code-worker chat --provider claude-code` | partial, from the one-shot JSON result | no interactive passthrough | no provider-session resume; the result includes Claude Code's session id | yes, when Claude Code reports it | **partial** |
| Codex provider | yes, with `--provider codex` | yes, through the Omega worker | yes, through the worker's supervisor/mailbox flow | yes, through the worker's saved session | yes, in run receipts and session records | **native provider route** |
| Codex CLI | no external CLI adapter | no | no | no | no | **not supported as a CLI adapter** |
| Gemini CLI | generic command adapter only | no provider-specific status | no | no | no | **generic** |
| OpenCode | generic command adapter only | no provider-specific status | no | no | no | **generic** |
| Aider | generic command adapter only | no provider-specific status | no | no | no | **generic** |

The generic route is the experimental `@omega/code-worker-adapter` package. It accepts a command, arguments, working directory, timeout and task delivery (`stdin`, command arguments or none), and can run a single command or a terminal-worker profile. It is an execution contract, not a registry of Gemini CLI, OpenCode or Aider behavior. Admission is evidence, not a lock that prevents an unadmitted command from running.

The Claude Code route deliberately runs the user's installed `claude` binary and its own agent loop. It accepts a task and returns one JSON result; Omega does not present itself as Claude Code or route subscription credentials. Its route refuses Omega-only flags such as mailboxes, interactive sessions and patch capture rather than pretending to support them.

| Source | What it establishes |
| --- | --- |
| [`omega code-worker`](cli/code-worker.md) | Native worker commands, `continue`, `status`, supervisor questions and session receipts |
| [`Code workers`](../integrations/tools/code-workers.md) | Generic command adapter, task delivery, admission and terminal-worker limitations |
| [`@omega/code-worker-adapter`](packages/code-worker-adapter.md) | Manifest fields and the generic adapter contract |
| [`Claude Code route`](https://github.com/future-agi/omega/blob/main/packages/cli/src/code-worker-claude-code-route.ts) | The one-shot provider route and its refused flags |

## Repository hosts

| Repository host | Reads | Writes | Support level |
| --- | --- | --- | --- |
| GitHub and GitHub Enterprise Server | repositories, files, issues, pull requests, comments and code search | issues, comments, branch files and pull requests, behind approval | **native tools** |
| GitLab | projects, files, issues, merge requests and notes | issues, comments, close and delete operations, behind approval | **native tools** |
| Any other host | through a user-supplied CLI or MCP server | depends on that CLI or server | **generic extension** |

These are model tools, not code-agent process adapters. They let an Omega agent work with a host during its own run; they do not make the host a resumable external coding worker.

- [GitHub tools](../integrations/tools/github.md)
- [GitLab tools](../integrations/tools/gitlab.md)

## Issue trackers

| Tracker | Search and read | Create, comment and status changes | Support level |
| --- | --- | --- | --- |
| Linear | yes | yes, behind approval | **native tools** |
| Jira Cloud | yes | yes, behind approval | **native tools** |
| Other trackers | through MCP or a user-supplied tool | depends on that tool | **generic extension** |

- [Jira and Linear tools](../integrations/tools/jira-linear.md)
- [MCP servers](../integrations/tools/mcp.md)

## Agent protocols and editor clients

| Surface | Omega's role | Lifecycle supported | Support level |
| --- | --- | --- | --- |
| ACP | Omega is an ACP **server**. Editors such as Zed, Neovim, JetBrains and Emacs can drive Omega over stdio. | initialize, create/load session, prompt streaming, permission requests, cancel and shutdown | **server** |
| ACP client | Omega does not currently provide a client or registry for discovering and driving arbitrary ACP agents. | none | **not supported** |
| A2A | Omega provides an A2A client and can serve an agent over A2A. | card discovery, send, task get/cancel/resubscribe and push subscriptions | **native** |
| MCP | Omega can connect model runs to MCP servers and exposes MCP tools; an MCP server is not a coding-agent adapter. | tool calls follow the server's contract | **protocol extension** |

- [`omega acp`](cli.md#omega-acp)
- [A2A client](cli/a2a.md)
- [MCP tools](../integrations/tools/mcp.md)

## What is not promised

- A generic adapter does not infer a vendor's session id, health endpoint, question protocol, resume syntax or usage schema.
- A provider name such as `codex` selects an OpenAI route; it is not an adapter for a locally installed Codex CLI.
- `/import agents`, `/import claude` and `/import codex` import local context or configuration. They do not start or resume a remote agent process.
- ACP server support does not imply ACP client support.

When a first-class adapter is added, update this page with its launch command, readiness signal, question delivery, resume key and usage source, and add a regression test for every claimed lifecycle operation.
