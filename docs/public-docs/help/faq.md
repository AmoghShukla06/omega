# FAQ
<!-- page: type=meta status=ready -->

Short answers to the questions readers ask most. Each answer links the page that explains it in full, with a tested example.

## Can I install Omega from npm?

Omega's npm coordinates are `@future-agi/omega` for the CLI and 24 libraries under the `@future-agi` scope, each at <!-- n: version:@omega/cli -->1.8.2<!-- /n -->. [Installation](../get-started/installation.md) covers npm installation and source builds. [Versioning](versioning.md) explains the stability policy.

## What do I need installed?

Node.js <!-- n: node-tested -->22<!-- /n -->, release 22.18 or later, pnpm <!-- n: pnpm-version -->10.12.1<!-- /n --> and Git. Node.js releases from 25 on do not ship `corepack`, so install pnpm with npm. [Installation](../get-started/installation.md#before-you-start) has the details.

## Can I try it without an API key?

Yes. The quickstart agent runs on recorded model replies, and every cookbook recipe runs with a scripted model, with no key and no network:

<!-- verified-by: examples/docs/get-started/hello.test.ts -->
```bash
node --import tsx examples/docs/get-started/hello-no-key.ts
```

From the command line, the built-in `echo` model answers with no key. See the [Quickstart](../get-started/quickstart.md) and the [cookbook](../../../examples/cookbook/README.md).

## How do I run it on a real model?

Change the `model` string, for example to `anthropic:claude-sonnet-4-6`, and set that vendor's key variable, here `ANTHROPIC_API_KEY`. The agent code stays the same. [Your first real model](../get-started/first-real-model.md) walks through it, with a spend cap.

## Which model vendors can I name in a model string?

`openai`, `anthropic` (or `claude`), `google` (or `gemini`), `groq`, `openrouter`, `xai` (or `grok`), `deepseek`, `mistral`, `cohere`, `watsonx` and `sap-ai-core`, and the id of any provider in the models.dev catalog that Omega has a route for, such as `alibaba`, `togetherai` or `minimax` ([models.dev providers](../integrations/models/models-dev.md)). Each reads its own key variable. A prefix the catalog does not have fails with `Unknown model vendor`; for other endpoints, pass a provider object instead ([Choose a vendor with a model string](../components/models-and-providers.md#choose-a-vendor-with-a-model-string)). Gemini on Vertex AI has a provider of its own ([Vertex AI](../integrations/models/vertex-ai.md)). The CLI knows more vendors than the model string does; [Providers the CLI knows](../integrations/models/index.md#providers-the-cli-knows) lists them.

<details><summary>Source</summary>

The routes and their key variables: `packages/core/src/models.ts:6952-6962`; Anthropic and the fallthrough to the models.dev catalog: `packages/core/src/models.ts:7176-7204`; the catalog route and the refusal of any other prefix: `packages/core/src/models.ts:10038-10093`.

</details>

## Can I use a local or self-hosted model, such as Ollama or vLLM?

Yes, through its OpenAI-compatible endpoint: build a provider with `chatCompletionsModel({ baseUrl, model })`. From the CLI, use `--backend gateway` with `OMEGA_MODEL_BASE_URL` and `OMEGA_MODEL`. See [OpenAI-compatible endpoints](../integrations/models/openai-compatible.md).

## What is the difference between @omega/sdk and @omega/core?

`@omega/core` is the runtime, with every export. `@omega/sdk` is the smaller public surface: the names most applications need, such as `runAgent`, `agent`, `tool` and `createOmega`. The SDK's names are the ones its surface test holds in place ([Versioning](versioning.md#the-sdks-public-names)). Inside the checkout, `@omega/core` resolves by name; `@omega/sdk` does not ([Installation](../get-started/installation.md#clone-and-build)).

## How do I use the Future AGI platform SDK?

The Future AGI platform Python SDK is a separate product: `pip install futureagi`. See [Use Omega with the Future AGI platform](../deploy/managed-offering.md).

## I use LangChain or another framework. How do I move to Omega?

Port one working path at a time. Each guide maps the framework's concepts to Omega's and ports a working example: [LangChain](../get-started/migrate/from-langchain.md), [LangGraph](../get-started/migrate/from-langgraph.md), [OpenAI Agents SDK](../get-started/migrate/from-openai-agents-sdk.md), [Vercel AI SDK](../get-started/migrate/from-vercel-ai-sdk.md), [Mastra](../get-started/migrate/from-mastra.md), [CrewAI](../get-started/migrate/from-crewai.md) and [Genkit](../get-started/migrate/from-genkit.md). For memory, see [Mem0](../get-started/migrate/memory-from-mem0-and-others.md) and [Zep, Letta and others](../get-started/migrate/memory-from-zep-letta-and-others.md).

## Do I have to use the CLI?

No. The library and the `omega` command line run the same runtime. There are four ways to run an agent: `runAgent` for one run, `createOmega` with `app.run` or `app.session()` in an application, `omega run` from a shell, and `defineAgentProcess` on a harness handle for a governed long-running process. [Agents](../components/agents.md) starts with `runAgent`.

## Where do I define an agent?

In code with `agent({ ... })`, or in an agent spec file that the CLI and the SDK both read. [Agents](../components/agents.md) covers both, and [Project structure](../get-started/project-structure.md) shows the files `omega init` writes.

## Does it support MCP?

Yes. From code, connect a server and register its tools with `connectAndRegisterMcpServer`. From the CLI, `omega mcp add` configures servers that `omega chat` loads; it does not configure agents you run from code or with `omega run`. See [MCP](../integrations/tools/mcp.md).

## How does an agent remember things between runs?

Give the agent a memory policy. The runtime then recalls matching records into the system prompt before the first model call of a run, and stores the run's conversation afterwards. Start at [Memory](../memory/index.md), then [Memory in agents](../memory/in-agents.md), which says which scopes each side uses.

## Is the sandbox a security boundary?

It depends on the mode. In the local sandbox the file tools stay inside the root, and shell writes are kernel-confined on macOS (Seatbelt) and Linux 5.13+ (Landlock); reads are not confined to the workspace (on macOS Seatbelt denies known secret paths). Docker mode is the process boundary. `describeConfinement()` reports what the host enforces. See [Sandbox](../components/sandbox.md) and its Limits.

## Will an agent run a destructive command without asking?

A call goes to your approval handler when the tool's annotations or your host's `approvalRequired` rule ask for approval, and with no handler it is refused. `omega chat` also refuses a list of commands and protected paths. See [Approvals and human in the loop](../components/approvals-and-hitl.md#which-calls-need-approval) and [Sandbox](../components/sandbox.md#the-shell-line-guard).

## Can a tool read my environment variables?

Yes. Ordinary JavaScript tool callbacks run in the host process and can read its `process.env`. Sandbox environment filtering applies to subprocesses launched through that sandbox, not to those callbacks.

A library `LocalSandbox` gives a command a minimal environment (`PATH`, `HOME`, temp-directory and Windows system variables), plus configured `env`, host variables named in `secretEnv`, and per-command `env`. `inheritEnv: true` passes the whole environment except the provider credentials Omega knows. This is child-environment filtering, not complete credential isolation.

## Is the tool forge safe to leave on?

A forged tool is model-written code that runs in the agent's own process, outside any sandbox, unless you pass the toolkit a `forgeSandbox`: then its smoke test and every call run as a `node` script in that sandbox, and so do the calls of tools the toolkit attaches from its `forgedToolStore`. In `createFullAccessAgentToolkit()`, with its default `fullAccess: true`, `forge_tool` and `compose_tool` ask no approval. Pass `fullAccess: false` to require approval, or `enableForge: false` and `enableCompose: false` to leave them out. See [Known issues](known-issues.md#forge_tool-and-compose_tool-attach-code-without-approval). To make a forged tool callable in the same app, build the app with `tools: toolkit.registry`, not `toolkit.tools`, or pass the app's `ToolRegistry` as the toolkit's `attachTo` ([Built-in toolkit](../integrations/tools/built-in-toolkit.md)).

## Can several agents work together?

Yes, in several shapes: handoffs between agents, a fixed-order team with `defineTeam`, a society that splits a task among members with `runSociety`, and subagents that run as separate processes. [Orchestration](../orchestration/index.md) compares them.

## Does Omega improve itself on its own?

No process watches your traces and changes an agent by itself. Each step is a function or command you call, and a change is applied only after a person's approval or a promotion gate measured on held-out tasks. The previous spec is kept for rollback. See [Self-improvement](../production/self-improvement.md#what-runs-by-itself-and-what-needs-a-person-or-a-gate).

## Can I self-host it?

Yes, for everything in this repository: the CLI and its agents, durable runs drained by your own workers, schedules from cron, the local web console and the Telegram bot. The servers of the managed product are not in this repository. See [Self-hosting](../deploy/self-hosting.md).

## Where does Omega keep its state?

Per project, under `<workspace>/.omega/`: run stores, chat memory and sessions, releases. Per user, under `~/.omega/`: credentials in `connect.json` and configuration in `config.json`. `OMEGA_HOME` moves `~/.omega`. See [State and secrets](../deploy/self-hosting.md#state-and-secrets).

## Is omega web safe to expose on a network?

Not by default, and it has a login of one kind only: the one-time address `omega web` prints. The first visit trades its token for a session cookie, and every `/api/` request without that session gets `401`, from loopback too. It also binds to `127.0.0.1` and refuses requests whose `Host` or `Origin` header does not match, which stops other websites. Anyone who can read that address once can sign in, so it is not a user account system. See [Web console security](../deploy/web-gui.md#security).

## Can several people share one Telegram bot?

Yes, if you name each person. `omega gateway` answers every user id you pass with `--allow`, and keeps one conversation per sender: a DM by its chat, a group message by its chat and sender. With two or more ids, each user also gets their own chat sessions and memory, and slash commands are refused. The agent's tools act in one working directory for everyone. See [Telegram DM bot](../deploy/gateway-bot.md).

## How do I debug a run that misbehaves?

Run `omega doctor` first. Then set `OMEGA_TRACE_FILE` to record the run's events, and search [Troubleshooting](troubleshooting/index.md) for the exact error text. [Observability](../production/observability.md) covers traces, and [Get help](get-help.md) what to include in a report.

For automatic tracing, see [Automatic trace export policy](../production/observability.md#automatic-trace-export-policy).

## How is Omega versioned, and how do I upgrade?

The first public release is `1.0.0`. Update npm installations with npm, or pull and rebuild a source checkout; breaking changes are listed in the [changelog](../../../CHANGELOG.md). See [Upgrading](upgrading.md) and [Versioning](versioning.md) for the stability policy.

## Are these docs available in other languages?

No. The docs are in English only.

## What is the license?

Apache-2.0, in the repository's `LICENSE` file and in every package's manifest.

<details><summary>Source</summary>

`LICENSE:1-3`; for example `packages/core/package.json:358`.

</details>

## Is Omega open core?

Yes. This repository is the framework, and it builds and tests with nothing private. The managed product is developed separately, and pages here mark each feature that needs it. See [Open core](../concepts/open-core.md).

## How do I report a security problem?

Privately, not in a public issue: through GitHub's private vulnerability reporting, or by email to `security@futureagi.com`. [Security](../../../SECURITY.md) says what to include and when you will hear back.

<a id="something-in-these-docs-is-wrong-what-now"></a>
## Something in these docs is wrong. How do I report it?
Report it, with the page, the command you ran and what it printed ([Get help](get-help.md#report-a-problem-with-these-docs)). Code examples on these pages are included from files that CI runs, so a failing example is worth a report either way.

## Next steps

<!-- cards -->
- [Installation](../get-started/installation.md): clone, build and check your setup.
- [Quickstart](../get-started/quickstart.md): an agent with one tool, with no API key.
- [Get help](get-help.md): where to ask, and how to file a good bug report.
<!-- /cards -->
