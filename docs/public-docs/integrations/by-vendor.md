# Integrations by vendor
<!-- page: type=landing status=ready -->

Every vendor Omega integrates with, A to Z, with the page that covers it and the tested example behind that page. [All integrations](index.md) groups the same pages by what they do.

## Vendors

The last column says how each integration was tested beyond CI. **Live** means a test ran it against the real server, package or browser, and the page's Run the test section gives the command. **Live, key** means a run against the vendor's managed service with a key. **Emulator** means the vendor's own local image.

**Experimental: unverified** means no live run is on record; the page gives the date. **Key pending** means a key-gated live test exists but has not run: only CI's stand-in or recorded responses have. **Not run** means no live test has run it. **CI; live test** means the named example runs only in CI, and the live run was the named test, which does not run the example. Every row also runs keyless in CI.

| Vendor | Read | Area | Tested example | How it is tested |
| --- | --- | --- | --- | --- |
| A2A protocol | [A2A](protocols/a2a.md) | Protocols | `examples/docs/integrations/ix2/a2a/sdk-interop.ts` | Live (official A2A SDK agents in Docker) |
| AI/ML API | [AI/ML API](models/models-dev.md#vendors-in-omegas-own-table): `aimlapi:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| AI21 Labs | [AI21 Labs (Jamba)](models/ai21.md) | Models | `examples/docs/integrations/models/live/ai21.ts` | Experimental: unverified (key pending) |
| Airtable | [Airtable](tools/airtable.md): `createAirtableTools` | Tools | `examples/docs/integrations/tools/airtable.ts` | Not run live; in CI (replayed model turns, stand-in for the Airtable API) |
| Alibaba | [Alibaba Qwen (DashScope)](models/alibaba-qwen.md) | Models | `examples/docs/integrations/models/live/alibaba-qwen.ts` | Experimental: unverified (key pending) |
| Amazon Web Services | [AWS Bedrock](models/aws-bedrock.md): `bedrock:` models and `createBedrockEmbedder` | Models | `examples/docs/integrations/models/im1/aws-bedrock.ts` | Live, key (Nova Lite) |
| Amazon Web Services | [DynamoDB](memory/dynamodb.md) | Memory | `examples/docs/integrations/memory/dynamodb-stores.ts` | Experimental: unverified (CI stand-in table only; no AWS account) |
| Amazon Web Services | [Amazon Neptune](memory/neptune.md) | Memory | `examples/docs/integrations/memory/m08/neptune.ts` | Experimental: unverified (key pending) |
| Amazon Web Services | [Neptune Analytics](memory/neptune-analytics.md) | Memory | `examples/docs/integrations/memory/m08/neptune-analytics.ts` | Experimental: unverified (key pending) |
| Amazon Web Services | [S3 Vectors](memory/s3-vectors.md) | Memory | `examples/docs/integrations/memory/m08/s3-vectors.ts` | Experimental: unverified (key pending) |
| Amazon Web Services | [Amazon Nova](models/amazon-nova.md) | Models | `examples/docs/integrations/models/live/amazon-nova.ts` | Experimental: unverified (key pending) |
| Anthropic | [Anthropic](models/anthropic.md) | Models | `examples/docs/integrations/models/im1/anthropic.ts` | Experimental: unverified (key pending) |
| Apache Cassandra | [Cassandra](memory/cassandra.md) | Memory | `examples/docs/integrations/memory/m06/cassandra.ts` | Live (Cassandra 5 in Docker) |
| Apertis | [Apertis](models/models-dev.md#vendors-in-omegas-own-table): `apertis:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| Arize AI | [Arize Phoenix, through the OpenTelemetry Collector](observability/otel-collector.md) | Observability | `examples/docs/integrations/ix2/otlp/collector/otel-collector-config.yaml` | Live (Phoenix 20.19 through Collector 0.161) |
| Asana | [Asana](tools/asana.md): `createAsanaTools` | Tools | `examples/docs/integrations/tools/asana.ts` | Not run live; in CI (replayed model turns, stand-in for the Asana API) |
| Attio | [Attio](tools/attio.md): `createAttioTools` | Tools | `examples/docs/integrations/tools/attio.ts` | Not run live; in CI (replayed model turns, stand-in for the Attio API) |
| Baidu | [Mochow (Baidu VectorDB)](memory/mochow.md) | Memory | `examples/docs/integrations/memory/m07/mochow.ts` | Experimental: unverified (key pending) |
| BambooHR | [BambooHR](tools/bamboohr.md): `createBambooHrTools` | Tools | `examples/docs/integrations/tools/bamboohr.ts` | Not run live; in CI (replayed model turns, stand-in for the BambooHR API) |
| Baseten | [Baseten Model APIs](models/baseten.md) | Models | `examples/docs/integrations/models/live/baseten.ts` | Experimental: unverified (key pending) |
| Bitbucket | [Bitbucket](tools/bitbucket.md): `createBitbucketTools` | Tools | `examples/docs/integrations/tools/bitbucket.ts` | Not run live; in CI (replayed model turns, stand-in for the Bitbucket API) |
| Box | [Box](tools/box.md): `createBoxTools` | Tools | `examples/docs/integrations/tools/box.ts` | Not run live; in CI (replayed model turns, stand-in for the Box API) |
| Calendly | [Calendly](tools/calendly.md): `createCalendlyTools` | Tools | `examples/docs/integrations/tools/calendly.ts` | Not run live; in CI (replayed model turns, stand-in for the Calendly API) |
| Cerebras | [Cerebras](models/cerebras.md) | Models | `examples/docs/integrations/models/live/cerebras.ts` | Experimental: unverified (key pending) |
| Chroma | [Chroma](memory/chroma.md) | Memory | `examples/docs/integrations/memory/m07/chroma.ts` | Live (Chroma 1.0 in Docker) |
| ClickUp | [ClickUp](tools/clickup.md): `createClickUpTools` | Tools | `examples/docs/integrations/tools/clickup.ts` | Not run live; in CI (replayed model turns, stand-in for the ClickUp API) |
| Cloudflare | [Workers AI embedder](../memory/embedders/cloudflare.md) | Memory | `examples/docs/memory/embedders/cloudflare.ts` | CI stand-in; live key pending |
| Cloudflare | [Cloudflare Workers AI](models/cloudflare-workers-ai.md) | Models | `examples/docs/integrations/models/live/cloudflare-workers-ai.ts` | Experimental: unverified (key pending) |
| Coda | [Coda](tools/coda.md): `createCodaTools` | Tools | `examples/docs/integrations/tools/coda.ts` | Not run live; in CI (replayed model turns, stand-in for the Coda API) |
| Cohere | [Cohere](models/cohere.md) | Models | `examples/docs/integrations/models/im3/cohere.ts` | Experimental: unverified (key pending) |
| Crusoe | [Crusoe Managed Inference](models/crusoe.md) | Models | `examples/docs/integrations/models/live/crusoe.ts` | Experimental: unverified (key pending) |
| Databricks | [Databricks Vector Search](memory/databricks-vector-search.md) | Memory | `examples/docs/integrations/memory/m07/databricks-vector-search.ts` | Experimental: unverified (key pending) |
| Databricks | [Databricks](models/databricks.md) | Models | `examples/docs/integrations/models/live/databricks.ts` | Experimental: unverified (key pending) |
| Datadog | [Datadog](tools/datadog.md): `createDatadogTools` | Tools | `examples/docs/integrations/tools/datadog.ts` | Not run live; in CI (replayed model turns, stand-in for the Datadog API) |
| Daytona | [Managed sandboxes](tools/hosted-sandboxes.md): `createDaytonaSandboxProvider` | Tools | `examples/docs/integrations/tools/hosted-sandboxes/daytona.ts` | Live, key (Daytona sandbox; conformance kit 10 of 10) |
| Deep Infra | [Deep Infra](models/models-dev.md#vendors-in-omegas-own-table): `deepinfra:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| DeepSeek | [DeepSeek](models/deepseek.md) | Models | `examples/docs/integrations/models/im2/deepseek.ts` | Experimental: unverified (key pending) |
| DigitalOcean | [DigitalOcean Gradient AI](models/digitalocean-gradient.md) | Models | `examples/docs/integrations/models/live/digitalocean-gradient.ts` | Experimental: unverified (key pending) |
| DigitalOcean | [DigitalOcean GenAI](models/index.md#providers-the-cli-knows) in the CLI: `digitalocean/api`, key in `DIGITALOCEAN_ACCESS_TOKEN`; choose the model with `--backend digitalocean --model <model>` or `OMEGA_DIGITALOCEAN_MODEL` | Models | `packages/core/src/model-registry/models-dev-routes.test.ts` | Not run live; in CI (the address, key and model of a `digitalocean:` request, against a stand-in `fetch`) |
| Discord | [Discord](tools/discord.md): `createDiscordTools` | Tools | `examples/docs/integrations/tools/discord.ts` | Not run live; in CI (replayed model turns, stand-in for the Discord API) |
| DocuSign | [DocuSign](tools/docusign.md): `createDocuSignTools` | Tools | `examples/docs/integrations/tools/docusign.ts` | Not run live; in CI (replayed model turns, stand-in for the DocuSign API) |
| Doubleword | [Doubleword](models/models-dev.md#vendors-in-omegas-own-table): `doubleword:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| Dropbox | [Dropbox](tools/dropbox.md): `createDropboxTools` | Tools | `examples/docs/integrations/tools/dropbox.ts` | Not run live; in CI (replayed model turns, stand-in for the Dropbox API) |
| E2B | [Managed sandboxes](tools/hosted-sandboxes.md#e2b): `createE2BSandboxProvider` | Tools | `examples/docs/integrations/tools/hosted-sandboxes/e2b.ts` | Live, key (E2B sandbox; conformance kit 10 of 10) |
| Elastic | [Elasticsearch](memory/elasticsearch.md) | Memory | `examples/docs/integrations/memory/m06/elasticsearch.ts` | Live (Elasticsearch 8 and 9 in Docker) |
| FAISS | [FAISS](memory/faiss.md) | Memory | `examples/docs/integrations/memory/m07/faiss.ts` | Live (faiss-napi package) |
| FalkorDB | [FalkorDB](memory/falkordb.md) | Memory | `examples/docs/integrations/memory/m08/falkordb.ts` | Live (FalkorDB 4.22 in Docker) |
| Featherless AI | [Featherless AI](models/models-dev.md#vendors-in-omegas-own-table): `featherless:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| Figma | [Figma](tools/figma.md): `createFigmaTools` | Tools | `examples/docs/integrations/tools/figma.ts` | Not run live; in CI (replayed model turns, stand-in for the Figma API) |
| Fireworks AI | [Fireworks AI](models/fireworks.md) | Models | `examples/docs/integrations/models/live/fireworks.ts` | Live, key |
| Freshdesk | [Freshdesk](tools/freshdesk.md): `createFreshdeskTools` | Tools | `examples/docs/integrations/tools/freshdesk.ts` | Not run live; in CI (replayed model turns, stand-in for the Freshdesk API) |
| Front | [Front](tools/front.md): `createFrontTools` | Tools | `examples/docs/integrations/tools/front.ts` | Not run live; in CI (replayed model turns, stand-in for the Front API) |
| Future AGI | [Future AGI tracing](observability/futureagi.md) | Observability | `examples/docs/integrations/ix2/futureagi/trace-every-run.ts` | Experimental: unverified (key pending) |
| Future AGI | [Future AGI AI Gateway](../deploy/gateway-routing.md): `futureagi:<catalogue-id>` (`AGENTCC_API_KEY`) for multi-provider routing, budgets and guardrails | Models | `packages/core/src/one-key-gateway.test.ts` | Key pending |
| GitHub | [GitHub](tools/github.md): `createGitHubTools` | Tools | `examples/docs/integrations/tools/github.ts` | Not run live; in CI (replayed model turns, local stand-in for the GitHub API) |
| GitHub | [GitHub Copilot](models/index.md#providers-the-cli-knows): `github-copilot/api` | Models | `packages/cli/src/connect/oauth-providers.test.ts` | In CI (unit tests against stubbed OAuth and token exchange) |
| GitLab | [GitLab](tools/gitlab.md): `createGitLabTools` | Tools | `examples/docs/integrations/tools/gitlab.ts` | Not run live; in CI (replayed model turns, stand-in for the GitLab API) |
| GitLab | [GitLab Duo / Agent Platform](models/index.md#providers-the-cli-knows) in the CLI: `gitlab/api`, token in `GITLAB_TOKEN`; choose the model with `--backend gitlab --model <model>` or `OMEGA_GITLAB_MODEL` | Models | `packages/cli/src/connect/gitlab-oauth.test.ts` | Not run live; in CI (sign-in only, against a stubbed token exchange) |
| Gong | [Gong](tools/gong.md): `createGongTools` | Tools | `examples/docs/integrations/tools/gong.ts` | Not run live; in CI (replayed model turns, stand-in for the Gong API) |
| Google | [Google Gemini](models/google-gemini.md) | Models | `examples/docs/integrations/models/im1/google-gemini.ts` | Experimental: unverified (key pending) |
| Google | [Gemini API embeddings](../memory/embedders/gemini.md) | Memory | `examples/docs/memory/embeddings/gemini.ts` | Key pending |
| Google | [Vertex AI](models/vertex-ai.md) | Models | `examples/docs/integrations/models/im1/vertex-ai.ts` | Live, key (Gemini 3.5 Flash) |
| Google | [Claude on Vertex AI](models/claude-on-vertex.md): `vertex-anthropic:` models | Models | `examples/docs/integrations/models/im3/claude-on-vertex.ts` | Experimental: unverified (key pending) |
| Google | [Open models on Vertex AI (MaaS)](models/vertex-maas.md): `vertex-maas:` models, such as GLM 5 | Models | `examples/docs/integrations/models/im3/vertex-maas.ts` | Experimental: unverified (key pending) |
| Google | [Media generation](models/media-generation.md): Imagen, Veo and Cloud Text-to-Speech on Vertex AI | Models | `examples/docs/gaps/gap-work/media/vertex.ts` | Experimental: unverified (key pending) |
| Google | [Vertex AI Vector Search](memory/vertex-vector-search.md) | Memory | `examples/docs/integrations/memory/m08/vertex-vector-search.ts` | Experimental: unverified (key pending) |
| Google | [Firestore](memory/firestore.md) | Memory | `examples/docs/integrations/memory/firestore-stores.ts` | Experimental: unverified (CI stand-in only; no Google Cloud project) |
| Google | [Google Workspace](tools/google-workspace.md): `createGoogleWorkspaceTools` for Gmail, Drive and Sheets | Tools | `examples/docs/integrations/tools/google-workspace.ts` | Not run live; in CI (replayed model turns, recorded stand-in for the Google APIs) |
| Google | [Google Calendar](tools/google-calendar.md): `createGoogleCalendarTools` for calendars and events | Tools | `examples/docs/integrations/tools/google-calendar.ts` | Not run live; in CI (replayed model turns, recorded stand-in for the Google Calendar API) |
| Google | [Google Cloud speech](realtime/google-speech.md): Cloud Text-to-Speech and Speech-to-Text | Voice and realtime | `examples/docs/integrations/realtime/google-speech.ts` | Not run live; in CI (stand-in for the Google APIs) |
| Google | [Gmail](channels/gmail.md) | Channels | `examples/docs/integrations/channels/gmail-channel.ts` | Experimental: unverified (key pending) |
| Google | [Google Docs and Google Tasks](tools/google-docs-tasks.md): `createGoogleDocsTools`, `createGoogleTasksTools` | Tools | `examples/docs/integrations/tools/google-docs-tasks.ts` | Not run live; in CI (replayed model turns, stand-in for the Google APIs) |
| Greenhouse | [Greenhouse](tools/greenhouse.md): `createGreenhouseTools` | Tools | `examples/docs/integrations/tools/greenhouse.ts` | Not run live; in CI (replayed model turns, stand-in for the Greenhouse API) |
| Groq | [Groq](models/groq.md) | Models | `examples/docs/integrations/models/im2/groq.ts` | Live, key (gpt-oss-120b) |
| Help Scout | [Help Scout](tools/help-scout.md): `createHelpScoutTools` | Tools | `examples/docs/integrations/tools/help-scout.ts` | Not run live; in CI (replayed model turns, stand-in for the Help Scout API) |
| HubSpot | [HubSpot](tools/hubspot.md): `createHubSpotTools` | Tools | `examples/docs/integrations/tools/hubspot.ts` | Not run live; in CI (replayed model turns, stand-in for the HubSpot API) |
| Hugging Face | [Hugging Face Inference Providers](models/hugging-face.md) | Models | `examples/docs/integrations/models/live/hugging-face.ts` | Experimental: unverified (key pending) |
| Hugging Face | [Hugging Face TGI](models/tgi.md) | Models | `examples/docs/integrations/models/live/tgi.ts` | Experimental: unverified (fake-server test only) |
| IBM | [IBM watsonx.ai](models/watsonx.md) | Models | `examples/docs/integrations/models/im3/watsonx.ts` | Experimental: unverified (key pending) |
| IBM | [watsonx embedder](../memory/embedders/watsonx.md) | Memory | `examples/docs/memory/embedders/watsonx.ts` | CI stand-in; live key pending |
| Intercom | [Intercom](tools/intercom.md): `createIntercomTools` | Tools | `examples/docs/integrations/tools/intercom.ts` | Not run live; in CI (replayed model turns, stand-in for the Intercom API) |
| Jaeger | [Send straight to Jaeger](observability/otlp.md#send-straight-to-jaeger) | Observability | `examples/docs/integrations/ix2/otlp/live/jaeger.docker.test.ts` | Live (Jaeger 2.11 in Docker) |
| Klaviyo | [Klaviyo](tools/klaviyo.md): `createKlaviyoTools` | Tools | `examples/docs/integrations/tools/klaviyo.ts` | Not run live; in CI (replayed model turns, stand-in for the Klaviyo API) |
| Kuzu | [Kuzu](memory/kuzu.md) | Memory | `examples/docs/integrations/memory/m08/kuzu.ts` | Live (Kuzu API server in Docker) |
| Kuzu | [Kuzu Local](memory/kuzu-local.md) | Memory | `examples/docs/integrations/memory/m08/kuzu-local.ts` | Live (kuzu package) |
| LanceDB | [LanceDB](memory/lancedb.md) | Memory | `examples/docs/integrations/memory/m07/lancedb.ts` | Live (LanceDB package) |
| LangChain | [LangSmith, through the OpenTelemetry Collector](observability/otel-collector.md) | Observability | `examples/docs/integrations/ix2/otlp/collector/otel-collector-config.yaml` | Live (Collector 0.161 in Docker); the LangSmith export not run |
| Langfuse | [Langfuse](observability/langfuse.md) | Observability | `examples/docs/integrations/ix2/otlp/langfuse.ts` | Live (self-hosted Langfuse 4.53); Cloud not run |
| LinkedIn | [LinkedIn](tools/linkedin.md): `createLinkedInTools` | Tools | `examples/docs/integrations/tools/linkedin.ts` | Not run live; in CI (replayed model turns, stand-in for the LinkedIn API) |
| LiteLLM | [Through a LiteLLM proxy](models/openai-compatible.md#through-a-litellm-proxy) | Models | `examples/docs/integrations/models/local/litellm.yaml` | Live (LiteLLM 1.103 in Docker) |
| LiveKit | [LiveKit](realtime/livekit.md) | Voice and realtime | `examples/docs/integrations/realtime/livekit/livekit-agent.ts` | Live (LiveKit server 1.13 in Docker) |
| LiveKit | [LiveKit voice](realtime/livekit-voice.md) | Voice and realtime | `examples/docs/integrations/realtime/livekit/livekit-voice.ts` | Live (LiveKit server 1.13 and speaches in Docker; recorded model reply) |
| llama.cpp | [llama.cpp server](models/llama-cpp.md) | Models | `examples/docs/integrations/models/live/llama-cpp.ts` | Live (llama.cpp server in Docker) |
| LM Studio | [LM Studio](models/lm-studio.md) | Models | `examples/docs/integrations/models/live/lm-studio.ts` | Experimental: unverified (fake-server test only) |
| LocalAI | [LocalAI](models/localai.md) | Models | `examples/docs/integrations/models/live/localai.ts` | Live (LocalAI in Docker, CPU) |
| Mailchimp | [Mailchimp](tools/mailchimp.md): `createMailchimpTools` | Tools | `examples/docs/integrations/tools/mailchimp.ts` | Not run live; in CI (replayed model turns, stand-in for the Mailchimp API) |
| Memgraph | [Memgraph](memory/memgraph.md) | Memory | `examples/docs/integrations/memory/m08/memgraph.ts` | Live (Memgraph 3.13 in Docker) |
| Meta | [WhatsApp](channels/whatsapp.md) | Channels | `examples/docs/integrations/channels/whatsapp.ts` | Experimental: unverified (key pending) |
| Microsoft | [Azure AI Search](memory/azure-ai-search.md) | Memory | `examples/docs/integrations/memory/m08/azure-ai-search.ts` | Experimental: unverified (key pending) |
| Microsoft | [Azure OpenAI](models/azure-openai.md) | Models | `examples/docs/integrations/models/im2/azure-openai.ts` | Experimental: unverified (key pending) |
| Microsoft | [Azure OpenAI / AI Services](models/index.md#providers-the-cli-knows) in the CLI: `azure/api`, key in `AZURE_OPENAI_API_KEY` and resource URL in `AZURE_OPENAI_ENDPOINT`; the model is your deployment's name, chosen with `--model azure/<deployment>`, `--backend azure --model <deployment>` or `AZURE_OPENAI_MODEL` | Models | `packages/cli/src/providers/configured-endpoint.test.ts` | Not run live; in CI (the address, key and deployment of a request, against a stand-in `fetch`) |
| Microsoft | [Azure AI Foundry](models/models-dev.md#vendors-in-omegas-own-table): `azure-foundry:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| Microsoft | [Microsoft 365](tools/microsoft-365.md): `createMicrosoft365Tools` for Outlook, calendar, OneDrive and Teams | Tools | `examples/docs/integrations/tools/microsoft-365.ts` | Not run live; in CI (replayed model turns, recorded stand-in for Microsoft Graph) |
| Microsoft | [Microsoft Teams](../deploy/teams-channel.md): Bot Framework channel adapter | Channels | `examples/docs/integrations/channels/teams-channels.json` | Key pending |
| Milvus | [Milvus](memory/milvus.md) | Memory | `examples/docs/integrations/memory/m07/milvus.ts` | Live (Milvus 2.5 in Docker) |
| MiniMax | [MiniMax](models/minimax.md) | Models | `examples/docs/integrations/models/live/minimax.ts` | Experimental: unverified (key pending) |
| Miro | [Miro](tools/miro.md): `createMiroTools` | Tools | `examples/docs/integrations/tools/miro.ts` | Not run live; in CI (replayed model turns, stand-in for the Miro API) |
| Mistral AI | [Mistral](models/mistral.md) | Models | `examples/docs/integrations/models/im2/mistral.ts` | Experimental: unverified (key pending) |
| Mixpanel | [Mixpanel](tools/mixpanel.md): `createMixpanelTools` | Tools | `examples/docs/integrations/tools/mixpanel.ts` | Not run live; in CI (replayed model turns, stand-in for the Mixpanel API) |
| Model Context Protocol | [MCP servers](tools/mcp.md) | Tools | `examples/docs/integrations/tools/it1/mcp/reference/playwright.ts` | Live (official MCP servers) |
| Model Context Protocol | [Serve tools over MCP](tools/mcp-server.md): your tools, or a whole agent, to any MCP client | Tools | `examples/docs/integrations/tools/it1/mcp/serve/orders.ts` | Live (official MCP SDK client and Inspector) |
| ModelScope | [ModelScope](models/modelscope.md) | Models | `examples/docs/integrations/models/live/modelscope.ts` | Experimental: unverified (key pending) |
| monday.com | [monday.com](tools/monday.md): `createMondayTools` | Tools | `examples/docs/integrations/tools/monday.ts` | Not run live; in CI (replayed model turns, stand-in for the monday.com API) |
| MongoDB | [MongoDB](memory/mongodb.md) | Memory | `examples/docs/integrations/memory/m06/mongodb.ts` | Live (MongoDB 8 in Docker) |
| Moonshot AI | [Moonshot AI (Kimi)](models/moonshot.md) | Models | `examples/docs/integrations/models/live/moonshot.ts` | Experimental: unverified (key pending) |
| MySQL | [MySQL](memory/mysql.md) | Memory | `examples/docs/integrations/memory/m06/mysql.ts` | Live (MySQL 8.4 and 9 in Docker) |
| Naver | [Naver CLOVA Studio](models/models-dev.md#vendors-in-omegas-own-table): `clova:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| Nebius | [Nebius Token Factory](models/nebius.md) | Models | `examples/docs/integrations/models/live/nebius.ts` | Experimental: unverified (key pending) |
| Neo4j | [Neo4j](memory/neo4j.md) | Memory | `examples/docs/integrations/memory/m08/neo4j.ts` | Live (Neo4j 5.26 in Docker) |
| Nomic | [Nomic embedder](../memory/embedders/nomic.md) | Memory | `examples/docs/memory/embedders/nomic.ts` | CI stand-in; live key pending |
| Notion | [Notion](tools/notion.md): `createNotionTools` | Tools | `examples/docs/integrations/tools/notion.ts` | Not run live; in CI (replayed model turns, fake Notion API) |
| NVIDIA | [NVIDIA NIM](models/nvidia-nim.md) | Models | `examples/docs/integrations/models/live/nvidia-nim.ts` | Experimental: unverified (key pending) |
| Okta | [Okta](tools/okta.md): `createOktaTools` | Tools | `examples/docs/integrations/tools/okta.ts` | Not run live; in CI (replayed model turns, stand-in for the Okta API) |
| Ollama | [Ollama (native API)](models/ollama.md) | Models | `examples/docs/integrations/models/im3/ollama.ts` | Live (Ollama 0.32) |
| OpenAI | [OpenAI](models/openai.md) | Models | `examples/docs/integrations/models/im1/openai.ts` | Experimental: unverified (key pending) |
| OpenAI-compatible servers (Ollama, vLLM, LM Studio, llama.cpp, LiteLLM) | [OpenAI-compatible endpoints](models/openai-compatible.md) | Models | `examples/docs/integrations/models/im1/openai-compatible.ts` | Live (Ollama /v1); vLLM, LM Studio and llama.cpp not run |
| OpenCode | [OpenCode](models/index.md#providers-the-cli-knows): `opencode/api` | Models | `packages/cli/src/connect/oauth-providers.test.ts` | In CI (unit tests against stubbed OAuth and token exchange) |
| OpenAPI | [OpenAPI tools](tools/openapi.md) | Tools | `examples/docs/integrations/tools/it1/openapi/petstore/petstore.ts` | CI (replays a recording of a live run); live test: `packages/core/src/openapi-petstore.docker.test.ts` (Swagger Petstore in Docker) |
| OpenRouter | [OpenRouter](models/openrouter.md) | Models | `examples/docs/integrations/models/im2/openrouter.ts` | Live, key (qwen3-coder) |
| OpenSearch | [OpenSearch](memory/opensearch.md) | Memory | `examples/docs/integrations/memory/m06/opensearch.ts` | Live (OpenSearch 2.19 and 3.9 in Docker) |
| OpenTelemetry | [OTLP](observability/otlp.md) | Observability | `examples/docs/integrations/ix2/otlp/connect-a-collector.ts` | Live (Jaeger 2.11, Collector 0.161) |
| OpenTelemetry | [OpenTelemetry Collector](observability/otel-collector.md) | Observability | `examples/docs/integrations/ix2/otlp/collector/otel-collector-config.yaml` | Live (Collector 0.161 in Docker) |
| Oracle | [OCI Generative AI](models/oci-generative-ai.md) | Models | `examples/docs/integrations/models/live/oci-generative-ai.ts` | Experimental: unverified (key pending) |
| PagerDuty | [PagerDuty](tools/pagerduty.md): `createPagerDutyTools` | Tools | `examples/docs/integrations/tools/pagerduty.ts` | Not run live; in CI (replayed model turns, stand-in for the PagerDuty API) |
| Perplexity | [Perplexity](models/perplexity.md) | Models | `examples/docs/integrations/models/live/perplexity.ts` | Experimental: unverified (key pending) |
| Pinecone | [Pinecone](memory/pinecone.md) | Memory | `examples/docs/integrations/memory/m07/pinecone.ts` | Live, key (a round trip and a verified erasure, not the kit); the kit on Pinecone Local |
| Pipedrive | [Pipedrive](tools/pipedrive.md): `createPipedriveTools` | Tools | `examples/docs/integrations/tools/pipedrive.ts` | Not run live; in CI (replayed model turns, stand-in for the Pipedrive API) |
| Playwright | [Browser](tools/browser.md) | Tools | `examples/docs/integrations/tools/it2/browser/governed-agent.ts` | Live (Chromium) |
| Poe | [Poe](models/index.md#providers-the-cli-knows): `poe/api` in the CLI and `poe:` in code, key in `POE_API_KEY`; choose the model with `--backend poe --model <model>` or `OMEGA_POE_MODEL`, or as `poe:<model>` in code | Models | `packages/core/src/model-registry/models-dev-routes.test.ts` | Not run live; in CI (the address, key and model of a `poe:` request, against a stand-in `fetch`) |
| PostgreSQL | [PostgreSQL + pgvector](memory/pgvector.md) | Memory | `examples/docs/integrations/memory/m06/pgvector.ts` | Live (PostgreSQL 16, pgvector 0.8 in Docker) |
| PostHog | [PostHog](tools/posthog.md): `createPostHogTools` | Tools | `examples/docs/integrations/tools/posthog.ts` | Not run live; in CI (replayed model turns, stand-in for the PostHog API) |
| Qdrant | [Qdrant](memory/qdrant.md) | Memory | `examples/docs/integrations/memory/m07/qdrant.ts` | Live (Qdrant 1.15 in Docker) |
| QuickBooks Online | [QuickBooks Online](tools/quickbooks.md): `createQuickBooksTools` | Tools | `examples/docs/integrations/tools/quickbooks.ts` | Not run live; in CI (replayed model turns, stand-in for the QuickBooks Online API) |
| Reddit | [Reddit](tools/reddit.md): `createRedditTools` | Tools | `examples/docs/integrations/tools/reddit.ts` | Not run live; in CI (replayed model turns, stand-in for the Reddit API) |
| Redis | [Redis](memory/redis.md) | Memory | `examples/docs/integrations/memory/m06/redis.ts` | Live (Redis 7 and 8, Valkey 8 in Docker) |
| ROS 2 | [ROS 2](robotics/ros2.md) | Robotics | `examples/docs/integrations/ix2/ros2/wrap-clients.ts` | CI; live test: `packages/robotics-ros2-provider/src/ros2-rosbridge.docker.test.ts` (ROS 2 Jazzy graph in Docker) |
| Runpod | [Runpod serverless vLLM](models/models-dev.md#vendors-in-omegas-own-table): `runpod:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| Salesforce | [Salesforce](tools/salesforce.md): `createSalesforceTools` | Tools | `examples/docs/integrations/tools/salesforce.ts` | Not run live; in CI (replayed model turns, stand-in for the Salesforce API) |
| SambaNova | [SambaNova](models/models-dev.md#vendors-in-omegas-own-table): `sambanova:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| SAP | [SAP AI Core](models/sap-ai-core.md) | Models | `examples/docs/integrations/models/im3/sap-ai-core.ts` | Experimental: unverified (key pending) |
| Sarvam AI | [Sarvam AI](models/sarvam.md) | Models | `examples/docs/integrations/models/live/sarvam.ts` | Experimental: unverified (key pending) |
| SendGrid | [SendGrid](tools/sendgrid.md): `createSendGridTools` | Tools | `examples/docs/integrations/tools/sendgrid.ts` | Not run live; in CI (replayed model turns, stand-in for the SendGrid API) |
| Sentry | [Sentry](tools/sentry.md): `createSentryTools` | Tools | `examples/docs/integrations/tools/sentry.ts` | Not run live; in CI (replayed model turns, stand-in for the Sentry API) |
| ServiceNow | [ServiceNow](tools/servicenow.md): `createServiceNowTools` | Tools | `examples/docs/integrations/tools/servicenow.ts` | Not run live; in CI (replayed model turns, stand-in for the ServiceNow API) |
| Shopify | [Shopify](tools/shopify.md): `createShopifyTools` | Tools | `examples/docs/integrations/tools/shopify.ts` | Not run live; in CI (replayed model turns, stand-in for the Shopify Admin API) |
| SiliconFlow | [SiliconFlow](models/siliconflow.md) | Models | `examples/docs/integrations/models/live/siliconflow.ts` | Experimental: unverified (key pending) |
| Slack | [Slack](channels/slack.md) | Channels | `examples/docs/integrations/channels/slack.ts` | Experimental: unverified (key pending) |
| Slack | [Slack tools](tools/slack.md): `createSlackTools` | Tools | `examples/docs/integrations/tools/slack.ts` | Not run live; in CI (recorded model and Slack responses) |
| Smartsheet | [Smartsheet](tools/smartsheet.md): `createSmartsheetTools` | Tools | `examples/docs/integrations/tools/smartsheet.ts` | Not run live; in CI (replayed model turns, stand-in for the Smartsheet API) |
| Snowflake | [Snowflake Cortex](models/snowflake-cortex.md) | Models | `examples/docs/integrations/models/live/snowflake-cortex.ts` | Experimental: unverified (key pending) |
| Soniox | [Soniox Omnio](realtime/soniox-omnio.md): talk to a running run or crew and steer it | Voice and realtime | `examples/docs/integrations/realtime/soniox-omnio.ts` | Key pending |
| speaches | [speaches](realtime/speaches.md): local speech-to-text and text-to-speech | Voice and realtime | `examples/docs/integrations/realtime/speaches/local-speech.ts` | Live (speaches 0.9 in Docker) |
| SQLite | [SQLite + vector](memory/sqlite-vector.md) | Memory | `examples/docs/integrations/memory/m06/sqlite-vector.ts` | Live, in CI (node:sqlite) |
| Stripe | [Stripe](tools/stripe.md): `createStripeTools` | Tools | `examples/docs/integrations/tools/stripe.ts` | Not run live; in CI (replayed model turns, stand-in for the Stripe API) |
| Supabase | [Supabase](memory/supabase.md) | Memory | `examples/docs/integrations/memory/m06/supabase.ts` | Live (supabase/postgres image); managed Supabase project key pending |
| Supabase | [Supabase tools](tools/supabase.md): `createSupabaseTools` | Tools | `examples/docs/integrations/tools/supabase.ts` | Not run live; in CI (replayed model turns, stand-in for the Supabase API) |
| Telegram | [Telegram](channels/telegram.md) | Channels | `examples/docs/integrations/channels/telegram.ts` | Experimental: unverified (key pending) |
| Telnyx | [Telnyx Inference](models/models-dev.md#vendors-in-omegas-own-table): `telnyx:` | Models | `packages/core/src/model-registry/registry-vendor-routes.test.ts` | Key pending |
| Todoist | [Todoist](tools/todoist.md): `createTodoistTools` | Tools | `examples/docs/integrations/tools/todoist.ts` | Not run live; in CI (replayed model turns, stand-in for the Todoist API) |
| Together AI | [Together AI](models/together.md) | Models | `examples/docs/integrations/models/live/together.ts` | Live, key |
| Trello | [Trello](tools/trello.md): `createTrelloTools` | Tools | `examples/docs/integrations/tools/trello.ts` | Not run live; in CI (replayed model turns, stand-in for the Trello API) |
| Turbopuffer | [Turbopuffer](memory/turbopuffer.md) | Memory | `examples/docs/integrations/memory/m07/turbopuffer.ts` | Experimental: unverified (key pending) |
| Twilio | [Twilio](tools/twilio.md): `createTwilioTools` | Tools | `examples/docs/integrations/tools/twilio.ts` | Not run live; in CI (replayed model turns, stand-in for the Twilio API) |
| Typeform | [Typeform](tools/typeform.md): `createTypeformTools` | Tools | `examples/docs/integrations/tools/typeform.ts` | Not run live; in CI (replayed model turns, stand-in for the Typeform API) |
| Upstage | [Upstage (Solar)](models/upstage.md) | Models | `examples/docs/integrations/models/live/upstage.ts` | Experimental: unverified (key pending) |
| Upstash | [Upstash Vector](memory/upstash-vector.md) | Memory | `examples/docs/integrations/memory/m07/upstash-vector.ts` | Experimental: unverified (key pending) |
| Vercel | [Vercel](tools/vercel.md): `createVercelTools` | Tools | `examples/docs/integrations/tools/vercel.ts` | Not run live; in CI (replayed model turns, stand-in for the Vercel API) |
| vLLM | [vLLM](models/vllm.md) | Models | `examples/docs/integrations/models/live/vllm.ts` | Experimental: unverified (fake-server test only) |
| Volcengine | [Volcengine Ark (Doubao)](models/volcengine-ark.md) | Models | `examples/docs/integrations/models/live/volcengine-ark.ts` | Experimental: unverified (key pending) |
| Voyage AI | [Voyage embedder](../memory/embedders/voyage.md) | Memory | `examples/docs/memory/embedders/voyage.ts` | CI stand-in; live key pending |
| Weaviate | [Weaviate](memory/weaviate.md) | Memory | `examples/docs/integrations/memory/m07/weaviate.ts` | Live (Weaviate 1.27 in Docker) |
| Webflow | [Webflow](tools/webflow.md): `createWebflowTools` | Tools | `examples/docs/integrations/tools/webflow.ts` | Not run live; in CI (replayed model turns, stand-in for the Webflow API) |
| WordPress | [WordPress](tools/wordpress.md): `createWordPressTools` | Tools | `examples/docs/integrations/tools/wordpress.ts` | Not run live; in CI (replayed model turns, stand-in for the WordPress API) |
| X (Twitter) | [X (Twitter)](tools/twitter.md): `createXTools` | Tools | `examples/docs/integrations/tools/twitter.ts` | Not run live; in CI (replayed model turns, stand-in for the X API) |
| xAI | [xAI](models/xai.md) | Models | `examples/docs/integrations/models/im2/xai.ts` | Experimental: unverified (key pending) |
| Xero | [Xero](tools/xero.md): `createXeroTools` | Tools | `examples/docs/integrations/tools/xero.ts` | Not run live; in CI (replayed model turns, stand-in for the Xero API) |
| Xinference | [Xinference](models/xinference.md) | Models | `examples/docs/integrations/models/live/xinference.ts` | Experimental: unverified (fake-server test only) |
| Z.AI | [Z.AI (GLM)](models/z-ai.md) | Models | `examples/docs/integrations/models/live/z-ai.ts` | Experimental: unverified (key pending) |
| Zendesk | [Zendesk](tools/zendesk.md): `createZendeskTools` | Tools | `examples/docs/integrations/tools/zendesk.ts` | Not run live; in CI (replayed model turns, stand-in for the Zendesk API) |
| Zoho CRM | [Zoho CRM](tools/zoho-crm.md): `createZohoCrmTools` | Tools | `examples/docs/integrations/tools/zoho-crm.ts` | Not run live; in CI (replayed model turns, stand-in for the Zoho CRM API) |
| Zoom | [Zoom](tools/zoom.md): `createZoomTools` | Tools | `examples/docs/integrations/tools/zoom.ts` | Not run live; in CI (replayed model turns, stand-in for the Zoom API) |

## Vendors covered inside a page

Some vendors are one option among several on a shared page:

- **Web search:** Brave, DuckDuckGo, Exa, Firecrawl, Google Programmable Search, Parallel, Perplexity, SearXNG, SerpApi, Serper, Tavily and You.com are the providers of the [default web search tool](tools/web-search.md#the-providers). DuckDuckGo and a self-hosted SearXNG ran live; the keyed providers are key pending. Set one key and the tool uses that provider; Google Programmable Search, which Google has closed to new customers and ends for everyone on 2027-01-01, and SearXNG are used only when named, by `OMEGA_SEARCH_PROVIDER` or the tool's `preferred` option.
- **Model catalog:** each provider in the [models.dev Routes table](models/models-dev.md#routes) without a row above takes a `<provider id>:<model>` string with the endpoint and key listed there, such as NovitaAI (`novita-ai:`), Friendli (`friendli:`), 302.AI (`302ai:`), Chutes (`chutes:`), Requesty (`requesty:`) and OVHcloud AI Endpoints (`ovhcloud:`).
- **MCP server catalog:** GitHub, Brave Search, Stripe, Airtable and others ship MCP servers that the [server catalog](tools/mcp.md#the-server-catalog) lists by id.
- **Embeddings:** the built-in memory embedders are [Vertex AI](../memory/embedders/vertex.md) (`createVertexEmbedder`), [OpenAI-compatible](../memory/embedders/openai-compatible.md) servers such as OpenAI, Ollama, LM Studio and vLLM (`createOpenAIEmbedder`), [Azure OpenAI](models/azure-openai.md#embeddings) (`createAzureOpenAIEmbedder`), the [Gemini API](../memory/embedders/gemini.md) on an API key (`createGeminiEmbedder`), [Cohere](models/cohere.md#embeddings) (`createCohereEmbedder`) Amazon Titan and Cohere Embed on [AWS Bedrock](models/aws-bedrock.md#embeddings) (`createBedrockEmbedder`), [Voyage AI](../memory/embedders/voyage.md), [Nomic](../memory/embedders/nomic.md), [watsonx](../memory/embedders/watsonx.md) and [Cloudflare Workers AI](../memory/embedders/cloudflare.md). Any other vendor fits behind the [`MemoryEmbedder` interface](../memory/embeddings.md#the-memoryembedder-interface).

## Omega's own integrations

These pages cover Omega pieces with no outside vendor: bridges, gateways, test models and extension points.

| Area | Read | Tested example | How it is tested |
| --- | --- | --- | --- |
| Channels | [Messaging gateway](channels/gateway.md) | `examples/docs/integrations/channels/support-desk.ts` | Live (channel servers as separate processes; vendor APIs stood in) |
| Channels | [Signed webhooks](channels/signed-webhooks.md) | `examples/docs/integrations/channels/signed-webhook.ts` | Live (vendor-published signature vectors) |
| Languages and extensions | [Plugins and capability packs](plugins-and-packs.md) | `examples/docs/integrations/ix2/plugins/install-a-plugin.ts` | Live (official filesystem MCP server as a plugin) |
| Memory | [Custom memory backends](memory/custom-backend.md) | `examples/docs/integrations/memory/m06/custom-backend.ts` | Live, in CI (node:sqlite) |
| Models | [Bring your own provider](models/bring-your-own-provider.md) | `examples/docs/integrations/models/im2/byop/in-house.ts` | Live (conformance kit against Ollama) |
| Models | [Scripted and echo models](models/scripted-and-echo.md) | `examples/docs/integrations/models/im1/echo.ts` | In CI (no outside service) |
| Protocols | [Runtime adapters](protocols/runtime-adapters.md) | `examples/cookbook/70-external-runtime-adapter/index.mjs` | Live (separate processes) |
| Protocols | [Workflow runtime providers](protocols/workflow-runtime-providers.md) | `examples/docs/integrations/ix2/workflow-providers/provider-process.ts` | Live (provider killed and resumed) |
| Tools | [Browser sessions](tools/browser-sessions.md) | `examples/docs/gaps/gap-work/browser/session.ts` | Live (Chromium) |
| Tools | [Code workers](tools/code-workers.md) | `examples/docs/integrations/tools/it2/code-workers/run-a-worker.ts` | Stand-in CLI only; real coding CLIs not run |
| Tools | [Computer use](tools/computer-use.md) | `examples/docs/tutorials/computer-use/02-operate-an-app.ts` | Live (desktop container in Docker, scripted model; Gemini 3.5 Flash on Vertex AI) |
| Tools | [Confluence](tools/confluence.md) | `examples/docs/integrations/tools/confluence.ts` | Not run live; in CI (replayed model turns, local stand-in in the Confluence wire format) |
| Tools | [Jira and Linear](tools/jira-linear.md) | `examples/docs/integrations/tools/jira-linear.ts` | Not run live; in CI (replayed model turns, local stand-in in the Jira and Linear wire formats) |
| Tools | [Sandboxes](tools/sandboxes.md) | `examples/docs/integrations/tools/it2/sandboxes/docker.ts` | Live (Docker container, local subprocesses) |
| Tools | [SerpAPI and Serper](tools/serpapi-and-serper.md) | `examples/docs/integrations/tools/serpapi-and-serper/google-results.ts` | Not run live; in CI (stand-in fetch in each vendor's format) |
| Tools | [Skills](tools/skills.md) | `examples/docs/integrations/tools/it1/skills/minimal.ts` | Live, key (Gemini 3.5 Flash) |
| Tools | [SQL databases](tools/sql.md) | `examples/docs/integrations/tools/sql.ts` | In CI (in-memory node:sqlite, replayed model turns); Postgres requests tested with a recording client, no server |
| Tools | [The built-in toolkit](tools/built-in-toolkit.md) | `examples/docs/integrations/tools/it1/toolkit/minimal.ts` | Live (real curl and shell); Live, key (Gemini 3.5 Flash) |
| Tools | [YouTube](tools/youtube.md) | `examples/docs/integrations/tools/youtube.ts` | Not run live; in CI (replayed model turns, local stand-in in the YouTube Data API wire format) |
| Tools | [Web fetch](tools/read-web-pages.md#read-web-pages): `web_fetch` and `web_fetch_many` | `examples/docs/tutorials/research-assistant/01-researcher.ts` | Live (example.com) |
| Tools | [Web search](tools/web-search.md) | `examples/docs/integrations/tools/it2/web-search/agent.ts` | Live (DuckDuckGo, SearXNG); keyed providers key pending |
| Tools | [Wikipedia and arXiv](tools/wikipedia-arxiv.md) | `examples/docs/integrations/tools/wikipedia-arxiv.ts` | Not run live; in CI (recorded Wikipedia and arXiv bodies, replayed model turns) |
| Voice and realtime | [Realtime rooms](realtime/realtime-rooms.md) | `examples/docs/integrations/realtime/livekit/livekit-agent.ts` | Live (LiveKit server in Docker; recorded model reply) |
| Voice and realtime | [Voice](realtime/voice.md) | `examples/docs/integrations/realtime/voice-turn.ts` | CI; live test: `packages/core/src/speech-openai-compatible.docker.test.ts` (speaches in Docker); OpenAI audio not run |
