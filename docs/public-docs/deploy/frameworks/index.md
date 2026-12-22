# Framework adapters
<!-- page: type=reference status=ready applies-to=cli -->

Use this page to check what each adapter runs. The LangGraph.js deploy path uses a root `langgraph.json` to select graphs. The table separates Docker startup from checks of a framework process outside a deployment.

## Frameworks

| Framework | Verification status | State tier | Deployment-verified (live) | Verified scope |
| --- | --- | --- | --- | --- |
| Google ADK | Runtime-child verified | `native` | Not yet | Entry readiness and health; session restoration after a runtime-child restart with a separate-thread control; streamed text and tool steps. |
| Claude Agent SDK | Runtime-child verified | `native` | Not yet | Readiness and streamed output, thread context kept after a runtime-child restart without injected bridge history, and thread isolation; checked with a model stand-in in a network-isolated, non-root container. |
| OpenAI Agents | Runtime-child verified | `native` | Not yet | Packaged-child readiness and health; SDK SQLite session restoration after a child restart without injected history; streamed text and updates followed by a final result. |
| CrewAI | Verified (local Docker + runtime-child) | `save` (Flow state) | Not yet | Discovers Crew/Flow projects, answers requests in local Docker with a live model, and restores saved Flow state across child restarts. Conversation memory is not covered. |
| Pydantic AI | Runtime-child verified | `save` (caller-mediated) | Not yet | Packaged-child discovery and final output; conversation restoration after a runtime-child restart when the caller returns the prior SDK message-history save. Final-only output; streaming was not checked. |
| AutoGen | Runtime-child verified | `save` (caller-mediated) | Not yet | Readiness and authenticated health, restoration after a child restart with the caller returning native saved state, and streamed text followed by a final result. AgentChat 0.7.5 quickstart definition tested with its invocation line omitted; subclass class-loss is rejected. |
| [LangGraph.js](langgraph-js.md) | Live Docker fixture; separate Node process and simulated HTTP tests | Checkpoints on configured threads; caller-supplied history for discovery | Not yet | Builds and reaches health; returns channel values for a stateless run and two thread runs; deploys staging and production. Checkpoint recovery after a child restart is tested outside Docker. |
| LangGraph Python | Runtime-child verified | `native` | Not yet | `AsyncSqliteSaver` checkpoint state restored after a runtime-child restart, with threads isolated. |
| Strands | Runtime-child verified | `native` | Not yet | Authenticated describe and a successful run, SDK snapshot restoration after a real child restart, and text frames followed by a final result. No separate health check was asserted; startup-call and disconnect caveats apply below. |
| Vercel AI SDK | Verified (local Docker) | stateless / caller-managed | Not yet | Discovers and deploys Node entrypoints using the Vercel AI SDK (`ai`) and serves concurrent requests in local Docker. |
| Mastra | Verified (local Docker) | stateless / caller-managed | Not yet | Discovers and deploys Node entrypoints using Mastra agents and serves concurrent requests in local Docker. |
| LlamaIndex | Custom bridge only (no built-in adapter) | caller-managed | Not yet | No dedicated SDK adapter is shipped yet; deploy via an explicit `bridge.command` in `omega.studio.json` (see [Any language](../any-language.md)). |

### Reading the verification levels

- **Runtime-child verified** describes checks of a separate process that runs the framework. Restarting it is distinct from deploying the project.
- **In progress** identifies an adapter without adapter-specific verification recorded on this page. **Not established** leaves its state tier unspecified; it is not a claim that the framework lacks state support.
- **Live Docker fixture** runs a real container with a deterministic LangGraph.js project, not a live model provider. The standalone Node tests and simulated HTTP tests are separate from this run.

## Runnable deploy starters

Twelve runnable starters live under `examples/deploy-matrix/`. Each starter ships a pinned dependency manifest (`package.json` or `requirements.txt`), invokes its framework API against an OpenAI-compatible `/v1/chat/completions` or Anthropic `/v1/messages` endpoint, declares `bridge.env` for provider credentials, accepts `--secret OPENAI_API_KEY` or `--secret ANTHROPIC_API_KEY` (with optional base URL and model env overrides), and answers `/studio/v1/runs` through `@omega/agent-server`.

The automated starter harness runs against a deterministic local mock HTTP provider and checks deploy preflight, `--secret` argument parsing, secret forwarding, `/studio/v1/entries`, `/studio/v1/runs`, multi-turn thread replay, and fail-closed errors when the required provider secret (`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`) is omitted. Because the harness uses a local mock HTTP provider rather than a live cloud provider over `--local-docker`, `Deployment-verified (live)` remains `Not yet` for every starter and framework until a live Docker provider run is recorded.

| Starter | Framework | Directory | Secret forwarded | Starter harness | Deployment-verified (live) |
| --- | --- | --- | --- | --- | --- |
| `omega-ts` | Omega TypeScript | `examples/deploy-matrix/omega-ts` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `langgraph-python` | LangGraph Python | `examples/deploy-matrix/langgraph-python` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `mastra-ts` | Mastra | `examples/deploy-matrix/mastra-ts` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `crewai-python` | CrewAI | `examples/deploy-matrix/crewai-python` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `openai-agents-python` | OpenAI Agents | `examples/deploy-matrix/openai-agents-python` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `adk-python` | Google ADK | `examples/deploy-matrix/adk-python` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `claude-agent-sdk` | Claude Agent SDK | `examples/deploy-matrix/claude-agent-sdk` | `--secret ANTHROPIC_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `pydantic-ai` | Pydantic AI | `examples/deploy-matrix/pydantic-ai` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `autogen` | AutoGen | `examples/deploy-matrix/autogen` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `langgraph-js` | LangGraph.js | `examples/deploy-matrix/langgraph-js` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `strands` | Strands | `examples/deploy-matrix/strands` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |
| `vercel-ai` | Vercel AI SDK | `examples/deploy-matrix/vercel-ai` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |

From a built checkout, run the starter harness:

<!-- verified-by: scripts/deploy/starter-harness.test.mjs -->
```sh
node --test scripts/deploy/starter-harness.test.mjs
```

## LangGraph.js: local Docker verification

From a built checkout with a running Docker engine, run the opt-in test:

<!-- verified-by: packages/agent-server/src/deploy/local-langgraph-js.live.test.ts -->
```sh
OMEGA_LIVE_DOCKER=1 pnpm --filter @omega/agent-server exec vitest run src/deploy/local-langgraph-js.live.test.ts
```

The test builds and deploys the two-node fixture, checks health, and makes a stateless run and two runs on one thread. It also deploys staging and production and checks grouped status. A recorded run at `e9fde248d` passed both cases. If the test fails, check the build or deployment output first; after startup, check the failing route or status assertion.

<details><summary>Source</summary>

- Docker gate, fixture and build: `packages/agent-server/src/deploy/local-langgraph-js.live.test.ts:19-28`; `packages/agent-server/src/deploy/local-langgraph-js.live.test.ts:72-77`.
- Health, runs and environments: `packages/agent-server/src/deploy/local-langgraph-js.live.test.ts:88-118`.
- Separate child restart and simulated HTTP checks: `packages/bridge-runtime-node/tests/langgraph-js-native.test.mjs:90-110`; `packages/agent-server/src/serve/langgraph-wire-js-values.test.ts:57-69`.

</details>

## Google ADK: runtime-child scope

The recorded checks used a Gemini model stand-in, not the real Gemini service:

- **Readiness and health:** the agent appeared as a ready entry and the health check returned HTTP 200.
- **Native session state:** after the runtime child was stopped and started again, a second turn used the first turn's ADK session. No prior history was injected. A separate control thread carried only its own turn.
- **Text and tool steps:** the stream contained message frames, tool-call updates and tool-result updates, followed by a final result.

These checks do not establish deployment or redeployment behavior, cancellation, queueing, background runs or joining them, or failed-import handling. This bounded verification is not a claim that the complete adapter suite passed.

Discovery lists module-level root ADK agents. It imports project modules that import any `google.*` package for inspection, not just modules importing `google.adk`.

See [Google ADK agents](google-adk.md) for the adapter guide, with the runtime-child verification boundary above.

## OpenAI Agents: runtime-child scope

The recorded checks used the MIT-licensed quickstart as published with the real SDK `Agent`, `Runner` and `SQLiteSession`. Only the model-provider seam was replaced with a stand-in; no live provider call was made.

- **Readiness and health:** the built Python runtime child discovered the quickstart agent as ready and answered its health check.
- **Native session state:** `SQLiteSession` stored history under the runtime's data directory. After the child exited, a new child using that directory restored the conversation. A separate thread remained isolated, without injecting bridge `previous` or `history`.
- **Streaming:** SDK streaming produced text message frames and an update, followed by one final result; the concatenated text matched the final output.

These checks do not establish deployment-level behavior, cancellation, native thread deletion, approval/resume durability, queueing, background join or redeployment. See [OpenAI Agents](openai-agents.md) for the adapter contract.

## Pydantic AI: runtime-child scope

The recorded checks used a verbatim copy of the official `production_testing.py` example from Pydantic AI v2.63.0 with a `FunctionModel` stand-in, not a live model provider:

- **Discovery and final output:** the packaged Python child discovered the native agent and returned one final frame with output and the SDK's message-history save.
- **Caller-mediated save:** after the child was terminated and restarted, returning the prior save as `previous` restored the conversation. A separate thread was isolated. Reusing the same data directory without `previous` did not restore history; the adapter writes no state files there.
- **Final-only output:** the adapter advertises no incremental message streams. Streaming was not run as part of this verification.

The caller must return the correct thread's save and protect its conversation contents. These checks do not establish deployment-level behavior, cancellation, interrupt/resume, queueing, background/join, redeployment or failed-import handling. They are separate from the explicit Pydantic AI bridge sample.

See [Pydantic AI agents](pydantic-ai.md) for the adapter's caller-mediated save contract.

## AutoGen: runtime-child scope

The recorded checks used the AgentChat 0.7.5 quickstart agent definition. Its definition lines were copied verbatim; the final notebook-only invocation line was omitted. This is not a verbatim copy of the executable notebook or a notebook loader. Only the model-client seam was replaced; the SDK, weather tool, serialization, state APIs and runtime child remained real.

- **Readiness and health:** the installed Python child discovered the native quickstart agent as ready and answered authenticated transport health.
- **Caller-mediated save:** native `save_state` produced the save returned to the caller. After a different child restarted with the same data root, returning that exact state as `previous` restored it through native `load_state`, without injecting bridge history. The same data directory with null `previous` did not restore recall; no native disk state store is written by the adapter.
- **Streaming:** two message chunks arrived before model completion and concatenated to the native final text, followed by one terminal result.

Requests reconstruct a fresh native agent and model client. A subclass whose component serialization would reconstruct a different concrete class is rejected rather than silently losing its overrides. This check does not establish general semantic preservation for arbitrary subclasses or connected resources.

The bounded support is serializable native `AssistantAgent` text tasks, not Teams or AG2. Deployment-level acceptance, early-disconnect cleanup, provider cancellation, native thread deletion, queueing, background/join and redeployment are outside this verification. See [AutoGen AgentChat](autogen.md) for the caller-mediated save contract and limits.

## Strands: runtime-child scope

The recorded checks used the real Strands SDK and the official quickstart as published, with only the model replaced by a stand-in. They did not call a live provider.

- **Describe and run:** authenticated discovery found the agent and a run succeeded. This check did not assert a separate health request.
- **Native session state:** SDK snapshots restored conversation state after the first child exited and a different child started with the same data directory. Separate threads retained their own histories; injected bridge history was not used for restoration.
- **Streaming:** the SDK produced two text message frames and one final result.

Two usage caveats remain:

- The published quickstart has a top-level `agent(...)` call, which runs on every child startup, including after restart. For an application that should not call its agent during import, put that call under `if __name__ == "__main__":`.
- Closing a client mid-stream can log OpenTelemetry `Failed to detach context` ValueErrors. The bounded no-save, baseline-reset and lock-release assertions passed despite those log messages; the checks do not establish complete cleanup or provider cancellation after disconnect.

Deployment-level behavior, queueing, background join, redeployment and native deletion are outside this verification. See [Strands agents](strands.md) for the adapter contract and caveats.

## LangGraph Python: runtime-child scope

The recorded native checks ran 12 cases with LangGraph's `AsyncSqliteSaver`: checkpoint state was restored after a runtime-child restart, and separate threads stayed isolated.

Deployment-level behavior, cancellation, queueing, background/join and redeployment are outside this verification. See [LangGraph Python](langgraph.md).

## Claude Agent SDK: runtime-child scope

The recorded checks used SDK version 0.2.182 with a model stand-in reached only through local requests, in a container with no network, a non-root user and a read-only filesystem.

- **Readiness and streaming:** the runtime child passed its readiness, run and streamed-output checks.
- **Native continuation:** after the child restarted with the same data root, a thread kept its context across three turns without injected bridge history or `previous`; a second thread stayed isolated.
- **Project and cleanup:** the project files matched their original bytes and cleanup passed.

Deployment-level behavior, cancellation, queueing, background/join and redeployment are outside this verification. See [Claude Agent SDK for Python](claude-agent-sdk.md).

## Related paths

The [explicit bridge-process path](../any-language.md) and [Python synchronous callable path](../any-language.md#python-synchronous-callable) are separate from framework adapters. Evidence for an explicit Pydantic AI bridge example or a Python callable does not establish the Pydantic AI adapter's tier or verify another adapter in this table.

Return to the [deployment overview](../overview.md) for deployment paths and their qualifications.

<details><summary>Source</summary>

LangGraph Python restart and isolation checks:
`sdks/python/omega_bridge/fixtures/langgraph-python/tests/test_langgraph.py:646-671`.
Claude Agent SDK native readiness, continuation, streaming and isolation checks:
`sdks/python/omega_bridge/fixtures/claude-agent-sdk-python/runtime_child_check.py:480-496`.
Local model requests, cleanup and unchanged-project checks:
`sdks/python/omega_bridge/fixtures/claude-agent-sdk-python/runtime_child_check.py:503-531`.
Pinned SDK dependency:
`sdks/python/omega_bridge/fixtures/claude-agent-sdk-python/project/requirements.txt:1`.
Isolated runtime command contract:
`sdks/python/omega_bridge/fixtures/claude-agent-sdk-python/README.md:75-82`.
The recorded checks are separate from this documentation-only change; these
source references define their bounded checks, not a new execution or deployment.

</details>
