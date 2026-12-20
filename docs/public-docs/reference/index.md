# Packages
<!-- page: type=landing status=stub -->

Omega Core has <!-- n: packages -->28<!-- /n --> packages under `packages/`: purposes, imports and further reading below.

## Before you import anything

- **Omega's npm coordinates.** The 25 packages use the `@future-agi` scope: the CLI `@future-agi/omega` and 24 libraries with the `omega-` prefix. This checkout has no publication receipt for them; see [Installation](../get-started/installation.md) for installation instructions. To build from source, run `pnpm install && pnpm build` at the repository root.
- **In a source checkout, the repository root links five workspace packages:** `packages/core`, `packages/memory`, `packages/cli`, `packages/workflow-local-provider` and `packages/workflow-graph-provider`. Load any other package from its built file, for example `packages/sdk/dist/index.js`. The cookbooks do exactly this.
- **All <!-- n: packages -->28<!-- /n --> are open source** under Apache-2.0 (the `license` field of every `package.json`). A few entry points only make sense against a server this repository does not ship. This page and the [CLI](cli.md) and [SDK](sdk-api.md) reference pages mark the entry points that need a managed server.

## At a glance

| Package | What it is for | Entry points | Bins | Cookbooks that use it |
| --- | --- | --- | --- | --- |
| [`@omega/core`](../../../packages/core/README.md) | The framework: agents, tools, models, runtime, workflows, evals, governance and the Harness OS kernels. | `.` plus <!-- n: core-subpaths -->78<!-- /n --> subpaths ([listed in the SDK reference](sdk-api.md#omegacore-subpath-exports)) | none | almost all of them, starting with [01](../../../examples/cookbook/01-first-agent/README.md) |
| [`@omega/memory`](../../../packages/memory/README.md) | Memory stores, the governed memory event log, recall and ranking, ingest and extract, backend drivers and their conformance kit. `@omega/core` re-exports it. | `.` plus 20 subpaths | none | [23](../../../examples/cookbook/23-session-memory-assistant/README.md) to [34](../../../examples/cookbook/34-portable-memory-and-byo-backend/README.md) |
| [`@omega/cli`](../../../packages/cli/README.md) | The `omega` command. | `.`, `./code-worker-command`, `./os-serve-provider` | `omega` | [03](../../../examples/cookbook/03-cli-spec-agent/README.md), [54](../../../examples/cookbook/54-ci-release-gate/README.md) and every other recipe that drives the CLI |
| [`@omega/sdk`](../../../packages/sdk/README.md) | A small curated facade of <!-- n: sdk-values -->18<!-- /n --> values: re-exports from `@omega/core`. | `.` | none | [31](../../../examples/cookbook/31-verified-claims/README.md) |
| [`@omega/agent-harness`](../../../packages/agent-harness/README.md) | One fully composed agent (every organ on) and a benchmark runner that ranks which components cause failures. | `.`, `./agent` | `agent-harness` | [60](../../../examples/cookbook/60-bench-your-agent/README.md) |
| [`@omega/bench`](../../../packages/bench/README.md) | Benchmark scoring and gates (scorecards, self-improvement, SIA and tau-bench reference gates) and the Terminal-Bench tooling the CLI's `bench` commands use. | `.` | `omega-terminal-bench-official-campaign`, `omega-tui-corpus`, `omega-memory-eval` | none directly; `@omega/agent-harness`, which [60](../../../examples/cookbook/60-bench-your-agent/README.md) drives, scores with it |
| [`@omega/browser-tools-provider`](../../../packages/browser-tools-provider/README.md) | Browser and computer-use tools driven by Playwright, with a navigation governance gate. Needs a Chromium, Chrome or Edge binary. | `.` | none | none (no keyless recipe; see its README) |
| [`@omega/computer-use-provider`](../../../packages/computer-use-provider/README.md) | Computer use: an agent operates a sandboxed Linux desktop in Docker by screenshots, mouse and keyboard, with per-action approvals, a session record and take-over; also each vendor's own computer-use tool. Needs Docker and the `docker/computer-use` image. | `.` | none | none (see [Operate a desktop app with an agent](../tutorials/computer-use.md)) |
| [`@omega/sandbox-hosted-provider`](../../../packages/sandbox-hosted-provider/README.md) | Managed sandboxes: Daytona and E2B machines behind Omega's `SandboxProvider` and `Sandbox` contracts, over each service's REST API, plus keyless stand-ins for tests. Needs a Daytona or E2B API key. | `.`, `./testing` | none | none (see [Managed sandboxes](../integrations/tools/hosted-sandboxes.md)) |
| [`@omega/gateway`](../../../packages/gateway/README.md) | The messaging gateway library: platform adapters (Telegram, Slack, WhatsApp), sessions, signed webhooks, pairing and the runner. `omega gateway` builds the local Telegram bot from its runner and poller; the Slack and WhatsApp adapters are library-only. | `.` | none | [62](../../../examples/cookbook/62-signed-webhook-agent/README.md), [63](../../../examples/cookbook/63-slack-and-whatsapp-handlers/README.md), [65](../../../examples/cookbook/65-pairing-gated-bot/README.md) |
| [`packages/hub`](../../../packages/hub/README.md) | The Omega Hub entry format (`omega-hub/v1`): its JSON Schema, the validator, the catalog builder, the pull request rules and the asciicast tools that `omega hub` and CI share. Plain ESM with no dependencies and no build step: load `packages/hub/src/index.mjs`. | `.`, `./schema/omega.hub.schema.json` | none | none (see [Use the Omega Hub](../how-to/tools/use-the-omega-hub.md)) |
| [`@omega/code-worker-adapter`](../../../packages/code-worker-adapter/README.md) | Manifests, lane policies and an admission kit for plugging an external coding worker into delegated work. | `.`, `./cli` | `omega-code-worker-adapter-kit` | [53](../../../examples/cookbook/53-delegated-worker-admission/README.md) |
| [`@omega/model-provider-adapter`](../../../packages/model-provider-adapter/README.md) | Wrap any model client as an Omega `ModelProvider`, and a conformance kit to prove it works. | `.`, `./cli` | `omega-model-provider-kit` | [11](../../../examples/cookbook/11-byo-provider-adapter/README.md) |
| [`@omega/model-chat-provider`](../../../packages/model-chat-provider/README.md) | A ready provider for OpenAI-compatible Chat Completions endpoints, built on the adapter above. | `.` | none | [04](../../../examples/cookbook/04-openai-compatible-endpoint/README.md) |
| [`@omega/model-response-provider`](../../../packages/model-response-provider/README.md) | A ready provider for OpenAI-style Responses endpoints, built on the adapter above. | `.` | none | none |
| [`@omega/realtime-adapter`](../../../packages/realtime-adapter/README.md) | Describe a realtime transport, bind it, and run a conformance kit over it. | `.`, `./cli` | `omega-realtime-provider-kit` | [67](../../../examples/cookbook/67-realtime-room-agent/README.md) |
| [`@omega/realtime-room-provider`](../../../packages/realtime-room-provider/README.md) | A room-style realtime provider (participants, tracks, data channel) on the adapter above. | `.` | none | [67](../../../examples/cookbook/67-realtime-room-agent/README.md) |
| [`@omega/realtime-soniox-provider`](../../../packages/realtime-soniox-provider/README.md) | Soniox Omnio interactions over its WebSocket API, with tools that let Omnio steer running Omega runs. | `.` | none | none |
| [`@omega/realtime-telephony-provider`](../../../packages/realtime-telephony-provider/README.md) | A telephony flavour of the room provider (calls, stats polling). | `.` | none | none |
| [`@omega/realtime-web-provider`](../../../packages/realtime-web-provider/README.md) | A browser and WebRTC flavour of the room provider (tracks, frames, interruption). | `.` | none | none |
| [`@omega/robotics-adapter`](../../../packages/robotics-adapter/README.md) | Describe a robot transport, bind sensor, service, action and emergency-stop probes, and run a conformance kit. The default smoke is read-only: it reads sensors and calls services, and sends no action goal and no e-stop unless you list them or pass `smoke: { motion: true }`. | `.`, `./cli` | `omega-robotics-provider-kit` | [68](../../../examples/cookbook/68-ros2-robot-safe-conformance/README.md) |
| [`@omega/robotics-ros2-provider`](../../../packages/robotics-ros2-provider/README.md) | A ROS2 flavour of the robotics adapter. You pass in your own ROS2 clients; it has no ROS2 dependency. | `.` | none | [68](../../../examples/cookbook/68-ros2-robot-safe-conformance/README.md) |
| [`@omega/workflow-runtime-adapter`](../../../packages/workflow-runtime-adapter/README.md) | Describe an external workflow runtime, bind its credentials, and run a conformance kit. | `.`, `./cli` | `omega-workflow-runtime-provider-kit` | through the graph provider in [70](../../../examples/cookbook/70-external-runtime-adapter/README.md) |
| [`@omega/workflow-local-provider`](../../../packages/workflow-local-provider/README.md) | A reference workflow runtime provider: a loopback HTTP server that speaks the runtime-adapter bridge protocol and answers each invocation with a handler you pass (the default one answers `succeeded` with `local workflow completed: <objective>`), plus its provider kit and smoke. | `.` | none | none directly |
| [`@omega/workflow-graph-provider`](../../../packages/workflow-graph-provider/README.md) | The local provider with a handler that runs your `AgentWorkflow` graph through `AgentWorkflowRunner`, including resume from a waiting checkpoint, plus resume and session-communication smokes. | `.` | none | [70](../../../examples/cookbook/70-external-runtime-adapter/README.md) |
| [`packages/studio`](../../../packages/studio/README.md) | The local, headless Omega Studio server that `omega dev` starts for a project's entries: their graphs, threads, runs and checkpoints. | `.` | none | none (see [`omega dev`](cli.md#omega-dev)) |
| [`@omega/studio-protocol`](../../../packages/studio-protocol/README.md) | The versioned Studio protocol: the project, graph, run and event types with their validation, and a browser-safe client. | `.`, `./client` | none | none |
| [`@omega/studio-ui`](../../../packages/studio-ui/README.md) | The Studio page `omega dev` serves: a React canvas bundled into static files. It depends on no other `@omega` package. | `.` | none | none |
| [`packages/agent-server`](../../../packages/agent-server/README.md) | The production server for a Studio project (`omega serve`) and the parts of `omega deploy`: a deterministic project bundle, a local Docker deployer, and a client for a control plane that speaks `omega-deploy/1`. **The control-plane client needs a server this repository does not ship.** | `.` | none | none (see [`omega deploy`](cli.md#omega-deploy)) |

Entry points and bins are each `packages/<name>/package.json`'s `exports` and `bin` entries. A kit bin runs a named module's exported conformance kit.

## `@omega/sdk` types, and going past the facade

`@omega/sdk` exports types as well as the <!-- n: sdk-values -->18<!-- /n --> values on the [SDK reference](sdk-api.md): agent authoring (`AgentSpec`, `OmegaAgent`, `DefineAgentOptions`), harnesses, agent processes, societies, tools, skills and memory views, the sandbox and realtime-room provider interfaces, and managed-agent spec data such as `ManagedAgentSpecInput`. The reference page lists values only. The exact type list is the `_PublicTypeSurface` interface in `packages/sdk/src/surface.ts`. That file is compiled with the package and imports every public value and type by name from the `@omega/core` subpaths the facade re-exports, so a rename upstream breaks the build; `packages/sdk/src/surface.test.ts` checks at run time that the facade exports exactly the listed values.

<details><summary>Source</summary>

- `packages/sdk/src/index.ts:37`; `packages/sdk/src/index.ts:74`: Type exports for agent authoring and managed-agent spec data.
- `packages/sdk/src/surface.ts:168`: The `_PublicTypeSurface` interface.

</details>

`@omega/core`'s <!-- n: core-subpaths -->78<!-- /n --> subpaths are the layer underneath. `@omega/agent-harness` and the CLI build on them, but no such check covers them. Prefer `@omega/sdk`; import from `@omega/core` when you need something the facade does not re-export, and pin your checkout when you do. Types such as `ManagedAgentSpecInput` describe data a managed server reads; they do not mean that server is in this repository.

## How they depend on each other

`@omega/core` depends on `@omega/memory`, and every other package except `@omega/memory`, `@omega/gateway`, `packages/hub` and `@omega/studio-ui` depends on `@omega/core`. The adapter families stack:

- `model-provider-adapter` → `model-chat-provider`, `model-response-provider`
- `realtime-adapter` → `realtime-room-provider` → `realtime-telephony-provider`, `realtime-web-provider`
- `realtime-adapter` → `realtime-soniox-provider`
- `robotics-adapter` → `robotics-ros2-provider`
- `workflow-runtime-adapter` → `workflow-local-provider` → `workflow-graph-provider`

`@omega/cli` pulls in `agent-harness`, `agent-server`, `bench`, `browser-tools-provider`, `code-worker-adapter`, `core`, `gateway`, `hub`, `model-provider-adapter`, `sandbox-hosted-provider` and `studio`.

## What needs a managed Omega server

These parts call a server that is not in this repository:

- `@omega/cli`: `omega os`, `omega realtime`, `omega runtime-session`, `omega account`, `omega personal start|supervise|service`, `omega permissions watch`, `omega gateway connect|approve|status|disconnect|unpair`, `omega worker --server` and `omega release --release-server` ([CLI reference](cli.md)).
- `packages/agent-server`: the control-plane client, behind `omega deploy --control-plane <url>`.

Everything else in the table runs locally.

## Related

- [SDK and core exports](sdk-api.md): every `@omega/sdk` value and every `@omega/core` subpath.
- [CLI reference](cli.md) and [exit codes](exit-codes.md).
- [Environment variables](env.md) that the package sources read.
- The [cookbook](../../../examples/cookbook/README.md): one runnable, tested recipe per use case.
