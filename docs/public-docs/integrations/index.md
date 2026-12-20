# Integrations
<!-- page: type=landing status=ready -->

Connect Omega to model vendors, tool sources, memory databases, chat platforms, other agent runtimes and trace collectors. Each integration page carries a badge that says how its examples are tested.

<!-- generated: integrations-hub -->
<!-- cards cols=3 -->
- [Model providers](models/index.md): OpenAI, Anthropic, Gemini, Vertex AI, Azure OpenAI, Amazon Bedrock, Cohere, IBM watsonx.ai, SAP AI Core, Groq, OpenRouter, xAI, DeepSeek, Mistral, any OpenAI-compatible endpoint, and providers from the [models.dev catalog](models/models-dev.md), such as Together AI, Fireworks, Qwen and MiniMax.
- [Tools and MCP](tools/index.md): MCP servers, your tools served over MCP, OpenAPI documents, the built-in toolkit, web search and page fetching, a browser, computer use on a desktop, skills and coding agents.
- [Memory backends](memory/index.md): Postgres, SQLite, vector and graph databases, search engines and managed vector services.
- [Channels](channels/gateway.md): Slack, WhatsApp, Telegram and signed webhooks through the messaging gateway, and [Gmail](channels/gmail.md) mailboxes on a deployed server. See the [channel capability matrix](channels/capabilities.md) for text, files and voice notes.
- [Voice and realtime](realtime/voice.md): speech providers, voice turns and realtime rooms.
- [Protocols and runtimes](protocols/a2a.md): A2A agents, runtime adapters and workflow runtime providers.
- [Observability](observability/otlp.md): OTLP export to any collector, Langfuse and Future AGI; LangSmith and Arize Phoenix through the OpenTelemetry Collector.
- [Robotics](robotics/ros2.md): check a ROS 2 robot before an agent relies on it.
- [Plugins and capability packs](plugins-and-packs.md): third-party MCP servers as plugins, and reviewed skill packs.
- [By vendor](by-vendor.md): every vendor, A to Z.
<!-- /cards -->
<!-- /generated: integrations-hub -->

## Choose an integration

The last column says how the integration was tested beyond CI; [By vendor](by-vendor.md#vendors) defines the terms and covers every vendor.

| If you want | Read | Tested example | How it is tested |
| --- | --- | --- | --- |
| A model served by its vendor, such as GPT, Claude or Gemini | [Model providers](models/index.md) | `examples/docs/integrations/models/im1/openai.ts` | Experimental: unverified (OpenAI, key pending); Live, key on Vertex AI |
| A model you run yourself, with Ollama, vLLM or LM Studio | [OpenAI-compatible endpoints](models/openai-compatible.md) | `examples/docs/integrations/models/im1/openai-compatible.ts` | Live (Ollama, LiteLLM) |
| Tools a vendor already ships as an MCP server | [MCP servers](tools/mcp.md) | `examples/docs/integrations/tools/it1/mcp/reference/playwright.ts` | Live (official MCP servers) |
| An agent that operates a desktop app by screenshots, mouse and keyboard | [Computer use](tools/computer-use.md) | `examples/docs/tutorials/computer-use/02-operate-an-app.ts` | Live (desktop container in Docker, scripted model; Gemini 3.5 Flash on Vertex AI) |
| Memory that lives in a database file on disk | [SQLite + vector](memory/sqlite-vector.md) | `examples/docs/integrations/memory/m06/sqlite-vector.ts` | Live, in CI |
| An agent that answers people in a chat app | [Messaging gateway](channels/gateway.md) | `examples/docs/integrations/channels/support-desk.ts` | Live (vendor APIs stood in); Slack, Telegram, WhatsApp experimental: unverified (key pending) |
| An agent that answers mail sent to a Gmail mailbox | [Gmail](channels/gmail.md) | `examples/docs/integrations/channels/gmail-channel.ts` | Experimental: unverified (key pending) |
| An agent people talk to by voice | [Voice](realtime/voice.md) | `examples/docs/integrations/realtime/voice-turn.ts` | CI; live test: `packages/core/src/speech-openai-compatible.docker.test.ts` (speaches) |
| Callers who speak to an agent in a LiveKit room | [LiveKit voice](realtime/livekit-voice.md) | `examples/docs/integrations/realtime/livekit/livekit-voice.ts` | Live (LiveKit server 1.13 and speaches in Docker; recorded model reply) |
| To talk to a running run or crew and steer it | [Soniox Omnio](realtime/soniox-omnio.md) | `examples/docs/integrations/realtime/soniox-omnio.ts` | Key pending |
| To call another team's agent that speaks A2A | [A2A](protocols/a2a.md) | `examples/docs/integrations/ix2/a2a/sdk-interop.ts` | Live (official A2A SDK agents) |
| To govern calls into a runtime you operate | [Runtime adapters](protocols/runtime-adapters.md) | `examples/docs/integrations/ix2/runtime-adapters/call-a-runtime.ts` | Live (separate processes) |
| To serve an Omega workflow to other runtimes | [Workflow runtime providers](protocols/workflow-runtime-providers.md) | `examples/docs/integrations/ix2/workflow-providers/provider-process.ts` | Live (provider killed and resumed) |
| Traces in your own collector | [OTLP](observability/otlp.md) | `examples/docs/integrations/ix2/otlp/connect-a-collector.ts` | Live (Jaeger, Collector) |
| Traces in Langfuse | [Langfuse](observability/langfuse.md) | `examples/docs/integrations/ix2/otlp/langfuse.ts` | Live (self-hosted); Cloud not run |
| Traces in LangSmith, Arize Phoenix or an APM backend | [OpenTelemetry Collector](observability/otel-collector.md) | `examples/docs/integrations/ix2/otlp/collector/otel-collector-config.yaml` | Live (Phoenix); LangSmith not run |
| To check a robot's wiring before an agent uses it | [ROS 2](robotics/ros2.md) | `examples/docs/integrations/ix2/ros2/check-a-robot.ts` | CI; live test: `packages/robotics-ros2-provider/src/ros2-rosbridge.docker.test.ts` (ROS 2 graph in Docker) |
| A third-party MCP server installed as a plugin | [Plugins and capability packs](plugins-and-packs.md) | `examples/docs/integrations/ix2/plugins/install-a-plugin.ts` | Live (official filesystem MCP server) |

A tool, model or store you write yourself needs no integration page: see [Tools](../components/tools.md), [Bring your own provider](models/bring-your-own-provider.md) and [Custom memory backends](memory/custom-backend.md).
