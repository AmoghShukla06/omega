# Cookbook
<!-- page: type=landing status=ready -->

Each recipe is a complete example in its own folder: a page, a runnable `index.mjs` and a test that asserts what it does. All <!-- n: cookbook-recipes -->78<!-- /n --> recipes run with no API key, and most can run live on a supported vendor, Vertex AI or a local server.

<!-- cards cols=3 -->
- [01 · Your first agent](01-first-agent/README.md): one agent, one tool, one run.
- [02 · Tool-calling agent](02-tool-calling-agent/README.md): input validation and token usage.
- [Quickstart](../../docs/public-docs/get-started/quickstart.md): your first agent from a clean checkout.
<!-- /cards -->

## Choose a recipe

| If you are building | Start with | Then read |
| --- | --- | --- |
| An agent on a local or self-hosted model | [04 · Any OpenAI-compatible endpoint](04-openai-compatible-endpoint/README.md) | [Use a local model](../../docs/public-docs/how-to/models/use-a-local-model.md) |
| An agent with a hard spending limit | [09 · Budget-capped agent](09-budget-capped-agent/README.md) | [Cap spend](../../docs/public-docs/how-to/models/cap-spend.md) |
| Tool calls a person must approve | [12 · Approval-gated ops agent](12-approval-gated-ops-agent/README.md) | [Require approval](../../docs/public-docs/how-to/tools/require-approval.md) |
| A coding agent that runs shell commands | [17 · Sandboxed coding helper](17-sandboxed-coding-helper/README.md) | [Run commands in a sandbox](../../docs/public-docs/how-to/tools/run-commands-in-a-sandbox.md) |
| A chat assistant that remembers earlier turns | [23 · Session memory assistant](23-session-memory-assistant/README.md) | [Remember a conversation](../../docs/public-docs/how-to/memory/remember-a-conversation.md) |
| Answers grounded in your documents | [26 · Document Q&A (RAG)](26-document-qa-rag/README.md) | [Answer questions over documents](../../docs/public-docs/how-to/memory/answer-questions-over-documents.md) |
| A workflow that survives a crash | [39 · Checkpointed workflow](39-crash-safe-workflow/README.md) | [Resume after a crash](../../docs/public-docs/how-to/workflows/resume-after-a-crash.md) |
| Requests passed between specialist agents | [45 · Triage desk with handoffs](45-triage-handoff-desk/README.md) | [Hand off between agents](../../docs/public-docs/how-to/multi-agent/hand-off-between-agents.md) |
| A CI job that blocks a bad release | [54 · CI release gate](54-ci-release-gate/README.md) | [Gate a release in CI](../../docs/public-docs/how-to/production/gate-a-release-in-ci.md) |
| An agent in Slack or WhatsApp | [63 · Slack and WhatsApp handlers](63-slack-and-whatsapp-handlers/README.md) | [Put an agent in Slack or WhatsApp](../../docs/public-docs/how-to/deploy/put-an-agent-in-slack-or-whatsapp.md) |

## All recipes

### A · First agents and models

| Recipe | What you build | Demonstrates |
| --- | --- | --- |
| [01 · Your first agent](01-first-agent/README.md) | A weather helper: one agent, one tool, one `runAgent` call | [Agents](../../docs/public-docs/components/agents.md) · [Tools](../../docs/public-docs/components/tools.md) |
| [02 · Tool-calling agent](02-tool-calling-agent/README.md) | A pricing calculator with two tools: the input schema rejects a bad argument before the tool runs, and the model fixes the call | [Tools](../../docs/public-docs/components/tools.md) · [Agents](../../docs/public-docs/components/agents.md) |
| [03 · A spec-file agent, gated in CI](03-cli-spec-agent/README.md) | An AgentSpec and an eval suite driven through `omega validate`, `run`, `eval` and `contract --policy release`, with the exit codes a CI job sees | [Agents as specs](../../docs/public-docs/concepts/agents-as-specs.md) · [Define an agent in files](../../docs/public-docs/how-to/agents/define-an-agent-in-files.md) |
| [04 · Any OpenAI-compatible endpoint](04-openai-compatible-endpoint/README.md) | One provider, `chatCompletionsModel({ baseUrl })`, for Ollama, LM Studio, vLLM, llama.cpp, LiteLLM or a hosted vendor | [OpenAI-compatible endpoints](../../docs/public-docs/integrations/models/openai-compatible.md) · [Models and providers](../../docs/public-docs/components/models-and-providers.md) |
| [05 · Run on Vertex AI](05-vertex-house-model/README.md) | Gemini on Vertex AI from a service-account key with `createVertexGeminiProvider`, with thought signatures replayed on tool turns | [Vertex AI](../../docs/public-docs/integrations/models/vertex-ai.md) · [Use Vertex AI](../../docs/public-docs/how-to/models/use-vertex-ai.md) |
| [06 · Streaming agent](06-streaming-agent/README.md) | An answer printed while the model writes it, through `onModelStreamEvent` | [Streaming](../../docs/public-docs/components/streaming.md) · [Stream tokens](../../docs/public-docs/how-to/models/stream-tokens.md) |
| [07 · Structured extraction](07-structured-extraction/README.md) | Invoice text to a schema-checked object with `app.runJson`, plus one repair attempt of your own | [Structured output](../../docs/public-docs/components/structured-output.md) · [Get typed JSON](../../docs/public-docs/how-to/models/get-typed-json.md) |
| [08 · Router and retry](08-router-and-retry/README.md) | A support agent that outlives a failing endpoint: a 429 retried with backoff, then a backup model behind `modelRouter` | [Retry failed model calls](../../docs/public-docs/how-to/models/retry-failed-model-calls.md) · [Fall back between models](../../docs/public-docs/how-to/models/fall-back-between-models.md) |
| [09 · Budget-capped agent](09-budget-capped-agent/README.md) | A research agent under a hard dollar cap with `spendBudget: { maxRunUsd }`, and one ledger shared by many runs | [Cap spend](../../docs/public-docs/how-to/models/cap-spend.md) · [Cost and budgets](../../docs/public-docs/production/cost-and-budgets.md) |
| [10 · Prompt-versioned agent](10-prompt-versioned-agent/README.md) | Instructions in a prompt registry file: publish, diff, pin and roll back, from code and with `omega prompt` | [Prompts](../../docs/public-docs/components/prompts.md) · [Version prompts](../../docs/public-docs/how-to/models/version-prompts.md) |
| [11 · Bring your own model provider](11-byo-provider-adapter/README.md) | An adapter for a model API Omega has no provider for, certified with the conformance kit and `omega model kit` | [Bring your own provider](../../docs/public-docs/integrations/models/bring-your-own-provider.md) · [Write a custom provider](../../docs/public-docs/how-to/models/write-a-custom-provider.md) |

### B · Tools and safety

| Recipe | What you build | Demonstrates |
| --- | --- | --- |
| [12 · Approval-gated ops agent](12-approval-gated-ops-agent/README.md) | Annotated tools behind an approval handler: the staging deploy is allowed, the prod deploy is refused, and with no handler gated calls are denied | [Approvals and human in the loop](../../docs/public-docs/components/approvals-and-hitl.md) · [Require approval](../../docs/public-docs/how-to/tools/require-approval.md) |
| [13 · Durable approval inbox](13-durable-approval-inbox/README.md) | Risky calls parked in a file-backed inbox, approved later from another process with `omega permissions approve` | [Approvals and human in the loop](../../docs/public-docs/components/approvals-and-hitl.md) · [Keep approvals across restarts](../../docs/public-docs/how-to/tools/keep-approvals-across-restarts.md) |
| [14 · Default-deny tool firewall](14-default-deny-tool-firewall/README.md) | A pre-action authorizer in front of every tool call that denies anything it has no rule for, with a per-refund and a per-run cap | [Approvals and human in the loop](../../docs/public-docs/components/approvals-and-hitl.md) · [Deny tools by default](../../docs/public-docs/how-to/tools/deny-tools-by-default.md) |
| [15 · REST API agent from OpenAPI](15-rest-api-agent-openapi/README.md) | Tools generated from an OpenAPI 3 document by `apiTools`; the API key is bound to the HTTP authentication header and every write needs approval | [OpenAPI tools](../../docs/public-docs/integrations/tools/openapi.md) · [Call a REST API](../../docs/public-docs/how-to/tools/call-a-rest-api.md) |
| [16 · MCP notes agent](16-mcp-notes-agent/README.md) | A local stdio MCP server's tools, mounted with `connectAndRegisterMcpServer`, behind approvals | [MCP servers](../../docs/public-docs/integrations/tools/mcp.md) · [Connect an MCP server](../../docs/public-docs/how-to/tools/connect-an-mcp-server.md) |
| [17 · Sandboxed coding helper](17-sandboxed-coding-helper/README.md) | The built-in file and shell tools inside a `LocalSandbox`, with every write and shell line sent to your approver | [Sandbox](../../docs/public-docs/components/sandbox.md) · [The built-in toolkit](../../docs/public-docs/integrations/tools/built-in-toolkit.md) |
| [18 · Governed coding agent](18-governed-coding-agent/README.md) | A coding agent inside `harness.defineAgentProcess`: a scratch workspace, a durable event log, a token budget, an approval policy and a verifier | [Governed processes](../../docs/public-docs/orchestration/governed-processes.md) · [Approvals and human in the loop](../../docs/public-docs/components/approvals-and-hitl.md) |
| [19 · Least-privilege audit trail](19-least-privilege-audit-trail/README.md) | Capability grants checked per tool call by a syscall table, with every allow and deny in a tamper-evident audit ledger | [Governance and audit](../../docs/public-docs/production/governance-and-audit.md) · [Audit every tool call](../../docs/public-docs/how-to/tools/audit-every-tool-call.md) |
| [20 · Measure a tool before you trust it](20-measure-before-trust-tools/README.md) | A tool the harness refuses until `admit()` has measured it: a correct counter is promoted, a buggy one is refused | [Trial a tool before trusting it](../../docs/public-docs/how-to/tools/trial-a-tool-before-trusting-it.md) · [Governance and audit](../../docs/public-docs/production/governance-and-audit.md) |
| [21 · Parallel read-only research agent](21-parallel-readonly-research/README.md) | `toolConcurrency`, `maxToolCalls`, `projectResultForModel` and `repeatPolicy` on one research agent | [Tools](../../docs/public-docs/components/tools.md) · [Run read-only tools in parallel](../../docs/public-docs/how-to/tools/run-read-only-tools-in-parallel.md) |
| [22 · Secret-safe memory writer](22-secret-safe-memory-writer/README.md) | A `remember` tool screened by `createMemoryWriteGate()`: the key is refused, the email masked, the preference stored | [Write guards](../../docs/public-docs/memory/write-guards.md) · [Keep secrets out of memory](../../docs/public-docs/how-to/memory/keep-secrets-out-of-memory.md) |

### C · Memory

| Recipe | What you build | Demonstrates |
| --- | --- | --- |
| [23 · Session memory assistant](23-session-memory-assistant/README.md) | A trip assistant that recalls what the traveller said earlier in the same session, from a JSON file that survives a restart | [Memory in agents](../../docs/public-docs/memory/in-agents.md) · [Remember a conversation](../../docs/public-docs/how-to/memory/remember-a-conversation.md) |
| [24 · Cross-session user profile](24-cross-session-user-profile/README.md) | User-scoped records that follow one traveller into new sessions and never reach another | [Remember a user](../../docs/public-docs/how-to/memory/remember-a-user.md) · [Memory in agents](../../docs/public-docs/memory/in-agents.md) |
| [25 · Multi-tenant memory](25-multi-tenant-memory/README.md) | Two companies on one store: isolation, why a record was withheld, and offboarding with a receipt per record | [Scopes and tenancy](../../docs/public-docs/memory/scopes-and-tenancy.md) · [Isolate tenants](../../docs/public-docs/how-to/memory/isolate-tenants.md) |
| [26 · Document Q&A (RAG)](26-document-qa-rag/README.md) | Markdown, CSV and HTML ingested into one tenant's memory; the answer cites the chunk it came from | [Ingestion](../../docs/public-docs/memory/ingestion.md) · [Answer questions over documents](../../docs/public-docs/how-to/memory/answer-questions-over-documents.md) |
| [27 · Website and database knowledge](27-website-and-database-knowledge/README.md) | A `robots.txt`-respecting crawl and a SQL-join sync into one tenant, answered with numbered links back to the sources | [Index a website or database](../../docs/public-docs/how-to/memory/index-a-website-or-database.md) · [Ingestion](../../docs/public-docs/memory/ingestion.md) |
| [28 · Knowledge-graph extraction](28-knowledge-graph-extraction/README.md) | Entities and relations typed by the extraction cascade: model entities must appear in the text; relations are type-checked against the ontology, not against the text | [Extraction and graph](../../docs/public-docs/memory/extraction-and-graph.md) · [Extract a knowledge graph](../../docs/public-docs/how-to/memory/extract-a-knowledge-graph.md) |
| [29 · Explainable recall](29-explainable-recall/README.md) | Why the agent was shown exactly those memories: every score term, the graph hop, and the gate that held back each other record | [Explaining recall](../../docs/public-docs/memory/explain-recall.md) · [Explain a recall](../../docs/public-docs/how-to/memory/explain-a-recall.md) |
| [30 · GDPR erasure](30-gdpr-erasure/README.md) | Every memory record and working-memory block one customer owns found and erased verifiably, with receipts in a log that holds none of her data | [Erasure and retention](../../docs/public-docs/memory/erasure-and-retention.md) · [Erase a user's data](../../docs/public-docs/how-to/memory/erase-a-users-data.md) |
| [31 · Verified claims](31-verified-claims/README.md) | Claims that stay hidden until a check against the real config file promotes them | [Truth and promotion](../../docs/public-docs/memory/truth-and-promotion.md) · [The memory event log](../../docs/public-docs/memory/event-log.md) |
| [32 · Time travel and expiring lessons](32-time-travel-and-expiring-lessons/README.md) | Policy history on two time axes, and operational lessons that expire | [Time and expiry](../../docs/public-docs/memory/time-and-expiry.md) · [Memory stores](../../docs/public-docs/memory/stores.md) |
| [33 · Team memory with review](33-team-memory-with-review/README.md) | A scope tree with grants, institutional rules only a person can approve, and a contradiction resolved by a person | [Team memory](../../docs/public-docs/memory/team-memory.md) · [Truth and promotion](../../docs/public-docs/memory/truth-and-promotion.md) |
| [34 · Portable memory and your own backend](34-portable-memory-and-byo-backend/README.md) | A sealed export moved into a backend you wrote, checked with the conformance kit, replayed recall probes and a retrieval eval | [Portable memory](../../docs/public-docs/memory/portability.md) · [Memory stores](../../docs/public-docs/memory/stores.md) |

### D · Workflows and durability

| Recipe | What you build | Demonstrates |
| --- | --- | --- |
| [35 · Human-approved release workflow](35-human-approved-release-workflow/README.md) | A workflow that stops at an approval gate; `omega workflow approve` resumes it in another process | [Workflows](../../docs/public-docs/orchestration/workflows.md) · [Approvals and human in the loop](../../docs/public-docs/components/approvals-and-hitl.md) |
| [36 · Support-ticket router](36-support-ticket-router/README.md) | A decision node with branch and fallback edges; the same graph runs from code and from the `omega` CLI | [Workflows](../../docs/public-docs/orchestration/workflows.md) · [Route tickets to specialist agents](../../docs/public-docs/how-to/multi-agent/route-to-specialists.md) |
| [37 · Parallel research fan-out](37-parallel-research-fanout/README.md) | Three branches at once and a join; a failed branch does not stop the others, and a resume re-runs only that branch | [Workflows](../../docs/public-docs/orchestration/workflows.md) · [Fan out research](../../docs/public-docs/how-to/multi-agent/fan-out-research.md) |
| [38 · Wait for a customer's reply](38-wait-for-customer-reply/README.md) | A wait node saved to a file store and resumed with the reply by a second process; `omega workflow resume --value` answers one too | [Workflows](../../docs/public-docs/orchestration/workflows.md) · [Wait for a reply](../../docs/public-docs/how-to/workflows/wait-for-a-reply.md) |
| [39 · Checkpointed workflow](39-crash-safe-workflow/README.md) | Every checkpoint saved, the process killed with `SIGKILL`, and the run resumed without charging the card again | [Workflows](../../docs/public-docs/orchestration/workflows.md) · [Resume after a crash](../../docs/public-docs/how-to/workflows/resume-after-a-crash.md) |
| [40 · Background job queue](40-background-job-queue/README.md) | `omega run --durable --queued` drained by three `omega worker` processes on one SQLite store, plus a dead-worker drill | [Durable runs](../../docs/public-docs/orchestration/durable-runs.md) · [Run background jobs](../../docs/public-docs/how-to/workflows/run-background-jobs.md) |
| [41 · Nightly scheduled agent](41-nightly-scheduled-agent/README.md) | cron plus `omega durable-task due-run` and `omega worker`, with `lastRunAt` kept in a schedule file | [Scheduling and queues](../../docs/public-docs/orchestration/scheduling-and-queues.md) · [Durable runs](../../docs/public-docs/orchestration/durable-runs.md) |
| [42 · Payment saga](42-payment-saga/README.md) | Journaled steps under idempotency keys: survive a `SIGKILL`, re-drive without charging twice, and refund a rejected shipment newest step first | [Durable runs](../../docs/public-docs/orchestration/durable-runs.md) · [Make side effects idempotent](../../docs/public-docs/how-to/workflows/make-side-effects-idempotent.md) |
| [43 · Fair work queue](43-fair-work-queue/README.md) | Leases, priority, weighted fairness between tenants, retries and a dead-letter list, across a killed worker | [Scheduling and queues](../../docs/public-docs/orchestration/scheduling-and-queues.md) · [Share a queue fairly](../../docs/public-docs/how-to/workflows/share-a-queue-fairly.md) |
| [44 · Crash-recovering governed process](44-crash-recovering-governed-process/README.md) | A governed process with a budget and durable memory, recovered after a hard kill without paying for the model twice | [Governed processes](../../docs/public-docs/orchestration/governed-processes.md) · [Recover a crashed process](../../docs/public-docs/how-to/workflows/recover-a-crashed-process.md) |

### E · Multi-agent

| Recipe | What you build | Demonstrates |
| --- | --- | --- |
| [45 · Triage desk with handoffs](45-triage-handoff-desk/README.md) | Three agents joined by `omega_handoff`; a route marked `requireApproval` is refused until an operator says yes | [Handoffs and teams](../../docs/public-docs/orchestration/handoffs-and-teams.md) · [Hand off between agents](../../docs/public-docs/how-to/multi-agent/hand-off-between-agents.md) |
| [46 · Planner, solver, verifier team](46-planner-solver-verifier-team/README.md) | A fixed-order team with `defineTeam`, and the two things a team does not do for you | [Handoffs and teams](../../docs/public-docs/orchestration/handoffs-and-teams.md) · [Plan, solve and verify](../../docs/public-docs/how-to/multi-agent/plan-solve-verify.md) |
| [47 · Research and review society](47-research-review-society/README.md) | A two-member `runSociety` with a dependent plan and a merged artifact | [Societies](../../docs/public-docs/orchestration/society.md) · [Review research with a society](../../docs/public-docs/how-to/multi-agent/review-research-with-a-society.md) |
| [48 · Delegate to a society from an agent](48-delegate-to-society-tool/README.md) | A `delegate_to_society` tool, and its stricter `fanOutAdmission` form where the model must name the lanes | [Societies](../../docs/public-docs/orchestration/society.md) · [Let a model delegate](../../docs/public-docs/how-to/multi-agent/let-a-model-delegate.md) |
| [49 · Society tree and elastic workers](49-society-tree-and-elastic-workers/README.md) | Teams of teams with `runSocietyTree`, and a crew that grows to fit the work with `runElasticSociety` | [Societies](../../docs/public-docs/orchestration/society.md) · [Scale workers elastically](../../docs/public-docs/how-to/multi-agent/scale-workers-elastically.md) |
| [50 · Verified task tree with a reviewer](50-verified-task-tree-with-reviewer/README.md) | `runVerifiedTaskTree`, which accepts an answer only when an executed check passes | [Societies](../../docs/public-docs/orchestration/society.md) · [Verify a task tree](../../docs/public-docs/how-to/multi-agent/verify-a-task-tree.md) |
| [51 · Governed crew roster](51-governed-crew-roster/README.md) | A crew declared with `harness.defineSociety`: assign, rebalance, audit on an append-only ledger, and reboot | [Societies](../../docs/public-docs/orchestration/society.md) · [The governed runtime](../../docs/public-docs/concepts/governed-runtime.md) |
| [52 · Supervise CLI subagents](52-supervise-cli-subagents/README.md) | Command-line workers run, cancelled, replayed and recovered with `CommandSubagentRunner`, `SubagentSupervisor` and `omega workers` | [Subagents and delegated workers](../../docs/public-docs/orchestration/subagents.md) · [Supervise CLI coding agents](../../docs/public-docs/how-to/multi-agent/supervise-cli-coding-agents.md) |
| [53 · Delegated worker admission](53-delegated-worker-admission/README.md) | An outside coding CLI admitted through seven gates, then taken through review, merge and rest | [Admit delegated workers](../../docs/public-docs/how-to/multi-agent/admit-delegated-workers.md) · [Subagents and delegated workers](../../docs/public-docs/orchestration/subagents.md) |

### F · Evals, tracing and gated changes

| Recipe | What you build | Demonstrates |
| --- | --- | --- |
| [54 · CI release gate](54-ci-release-gate/README.md) | Seven `omega` commands from the release contract to a promotion, then a rollback | [Gate a release in CI](../../docs/public-docs/how-to/production/gate-a-release-in-ci.md) · [Release gates](../../docs/public-docs/production/release-gates.md) |
| [55 · Trajectory evals and regression suites](55-regression-and-trajectory-evals/README.md) | Judges on which tools ran and in what order; failures become a regression suite and a good trace a golden one | [Evals](../../docs/public-docs/production/evals.md) · [Catch regressions](../../docs/public-docs/how-to/production/catch-regressions.md) |
| [56 · Workflow A/B gate](56-workflow-ab-gate/README.md) | Recorded eval runs of candidate workflows, compared with production; exit 1 on a critical regression | [A/B test a workflow](../../docs/public-docs/how-to/production/ab-test-a-workflow.md) · [Optimize a prompt or workflow](../../docs/public-docs/how-to/production/optimize-a-prompt-or-workflow.md) |
| [57 · Ship agent traces to an OpenTelemetry collector](57-otlp-trace-export/README.md) | OTLP export from the SDK and from `omega run` with the standard OpenTelemetry variables, and what reaches the collector | [Export traces to OTLP](../../docs/public-docs/how-to/production/export-traces-to-otlp.md) · [Observability and tracing](../../docs/public-docs/production/observability.md) |
| [58 · Gated change proposals: held-out evaluation before promotion](58-governed-self-improvement/README.md) | `omega learning` turns a failed trace into reviewed work; a proposed spec is applied only when its held-out gate returns `promote` | [Gated agent changes](../../docs/public-docs/production/self-improvement.md) · [Turn a trace into feedback](../../docs/public-docs/how-to/production/turn-a-trace-into-feedback.md) |
| [59 · Proof receipts and a promotion ledger](59-proof-receipts-and-promotion-ledger/README.md) | `omega proof validate` and `save`, and a promotion kernel that refuses self-graded evidence | [Release gates](../../docs/public-docs/production/release-gates.md) · [Receipts and evidence](../../docs/public-docs/concepts/receipts-and-evidence.md) |
| [60 · Bench your agent](60-bench-your-agent/README.md) | The agent-harness smoke bench, scored against adversarial agents that do no work | [Benchmarking](../../docs/public-docs/production/benchmarking.md) · [Benchmark your agent](../../docs/public-docs/how-to/production/benchmark-your-agent.md) |
| [61 · Simulation and optimization](61-simulation-and-optimization/README.md) | Instructions chosen by measurement with `omega simulate`, `omega optimize` and `omega experiment run` | [Evals](../../docs/public-docs/production/evals.md) · [Simulate conversations](../../docs/public-docs/how-to/production/simulate-conversations.md) |

### G · Channels, voice and robotics

| Recipe | What you build | Demonstrates |
| --- | --- | --- |
| [62 · Signed-webhook agent](62-signed-webhook-agent/README.md) | An agent behind an HMAC-checked, allowlisted, deduplicated `node:http` endpoint, with `@omega/gateway` | [Signed webhooks](../../docs/public-docs/integrations/channels/signed-webhooks.md) · [Messaging gateway](../../docs/public-docs/integrations/channels/gateway.md) |
| [63 · Slack and WhatsApp handlers](63-slack-and-whatsapp-handlers/README.md) | Library adapters for both platforms mounted on your own server, sharing one agent | [Slack](../../docs/public-docs/integrations/channels/slack.md) · [WhatsApp](../../docs/public-docs/integrations/channels/whatsapp.md) |
| [64 · Telegram DM bot](64-telegram-dm-bot/README.md) | `omega gateway --platform telegram` as a bot for the users you allow, one session per conversation; a fake Bot API stands in keyless, and a real bot needs a token from @BotFather | [Telegram](../../docs/public-docs/integrations/channels/telegram.md) · [Run a Telegram bot](../../docs/public-docs/how-to/deploy/run-a-telegram-bot.md) |
| [65 · Pairing-gated bot](65-pairing-gated-bot/README.md) | `createPairingGate`: a stranger gets a one-time code, and the owner approves it with `omega gateway approve` | [Messaging gateway](../../docs/public-docs/integrations/channels/gateway.md) · [Pair users with a bot](../../docs/public-docs/how-to/deploy/pair-users-with-a-bot.md) |
| [66 · Voice turn](66-voice-turn/README.md) | Speech-to-text, a tool-calling agent and text-to-speech in `runOmegaVoiceTurn`, timed against a latency budget; a real speech provider needs an OpenAI-compatible audio API and its key | [Voice](../../docs/public-docs/integrations/realtime/voice.md) · [Tools](../../docs/public-docs/components/tools.md) |
| [67 · Realtime room agent](67-realtime-room-agent/README.md) | An agent on a realtime room's data channel and microphone track, and a release blocked until the provider's conformance kit passes; a real room needs the vendor's API key | [Realtime rooms](../../docs/public-docs/integrations/realtime/realtime-rooms.md) · [Release gates](../../docs/public-docs/production/release-gates.md) |
| [68 · ROS2 robot, safe conformance](68-ros2-robot-safe-conformance/README.md) | A read-only conformance check that never moves the robot, and a full check that belongs on a simulator | [ROS 2](../../docs/public-docs/integrations/robotics/ros2.md) · [Release gates](../../docs/public-docs/production/release-gates.md) |

### H · Interop and deploy

| Recipe | What you build | Demonstrates |
| --- | --- | --- |
| [69 · A2A client](69-a2a-client/README.md) | Another team's agent called over A2A, from a tool and from `omega a2a` | [A2A](../../docs/public-docs/integrations/protocols/a2a.md) · [Tools](../../docs/public-docs/components/tools.md) |
| [70 · External runtime adapter](70-external-runtime-adapter/README.md) | Your own HTTP runtime governed through `omega runtime-adapter`, and a graph workflow whose approval survives a provider restart | [Runtime adapters](../../docs/public-docs/integrations/protocols/runtime-adapters.md) · [Workflow runtime providers](../../docs/public-docs/integrations/protocols/workflow-runtime-providers.md) |
| [72 · Local web GUI](72-local-web-gui/README.md) | `omega web --backend gateway` on a model endpoint you control, driven with a JSON turn and a streamed (SSE) turn | [Run the local web GUI](../../docs/public-docs/deploy/web-gui.md) · [OpenAI-compatible endpoints](../../docs/public-docs/integrations/models/openai-compatible.md) |
| [73 · Multi-node tenant lease](73-multinode-tenant-lease/README.md) | Two nodes sharing tenants through one SQLite lease file, a router, and a `SIGKILL` failover drill | [Run several nodes with tenant leases](../../docs/public-docs/deploy/multinode.md) · [Lease plane options](../../docs/public-docs/deploy/multinode-options.md) |
| [75 · Read Omega's docs with an agent](75-read-omega-docs-with-an-agent/README.md) | An agent that answers from the docs built from your checkout, through the local docs MCP server, with only its read-only tools approved | [MCP servers](../../docs/public-docs/integrations/tools/mcp.md) · [Approvals and human in the loop](../../docs/public-docs/components/approvals-and-hitl.md) |
| [76 · BAR-Mem multi-hop retrieval and causal credit](76-bar-mem-causal-credit/README.md) | Multi-hop bi-temporal fact reconstruction plus causal do-calculus credit scoring, poison quarantine, and ancestor rollback | [Memory concepts](../../docs/public-docs/memory/concepts.md) · [Explaining recall](../../docs/public-docs/memory/explain-recall.md) |
| [77 · Living memory dreaming and O(1) rollback](77-dreaming-rollback/README.md) | Governed 4-phase sleep consolidation (`DreamingEngine`) followed by byte-exact SHA-256 rollback from a dream receipt | [Memory concepts](../../docs/public-docs/memory/concepts.md) · [Time-travel and expiring lessons](32-time-travel-and-expiring-lessons/README.md) |
| [78 · Multi-provider OAuth setup and credential inspection](78-subscription-oauth-setup/README.md) | Offline-safe verification of headless OAuth terms gates, mode-`0600` credential storage, secret redaction, and logout | [Setup and login](../../docs/public-docs/chat/setup-and-login.md) |
| [79 · Python omega-client SDK loopback verification](79-python-omega-client/README.md) | Zero-dependency Python `omega-client` connecting to a loopback `/studio/v1` deployment with stateful threads and 401 token masking | [Connect from Python](../../docs/public-docs/deploy/connect-from-python.md) · [Python client reference](../../docs/public-docs/deploy/python-client-reference.md) |
| [80 · TrajectDB trajectory recording and counterfactual replay](80-trajectdb-replay/README.md) | Hash-chained trajectory capture, zero-prefix-replay step-`t` counterfactual forks, and PII-scrubbed regression eval compilation | [Regression and trajectory evals](55-regression-and-trajectory-evals/README.md) |

### Retired recipes

| Retired recipe (number not reused) | Where its content went; the old page redirects here |
| --- | --- |
| 71 · Python-authored agent | [How do I use the Future AGI platform SDK?](../../docs/public-docs/help/faq.md#how-do-i-use-the-future-agi-platform-sdk) |
| 74 · Offline client contract | [Managed offering](../../docs/public-docs/deploy/managed-offering.md) |

## Run the recipes

Build first with `pnpm install && pnpm build` ([Installation](../../docs/public-docs/get-started/installation.md)), then run commands from the repo root.

<!-- verified-by: examples/cookbook/run-all.mjs -->
```bash
node examples/cookbook/01-first-agent/index.mjs              # one recipe
node --test examples/cookbook/01-first-agent/index.test.mjs  # its test
node examples/cookbook/run-all.mjs --only 01-first-agent     # the test, through the runner
node examples/cookbook/run-all.mjs                           # every test; exits 1 on any failure
```

The runner runs the tests of `_shared/`, then each `<nn-slug>/index.test.mjs` in order, with `node --test` and a <!-- n: cookbook-timeout-seconds -->240<!-- /n -->-second limit per file. It removes `OMEGA_LIVE_VERTEX` and `OMEGA_LIVE_MODEL`, so a keyless run costs nothing. A folder with no test, a test file that runs no test, and a folder whose name is not `<nn>-<slug>` all count as failures.

<details><summary>Source</summary>

`examples/cookbook/run-all.mjs:20-21`, `examples/cookbook/run-all.mjs:64-88`, `examples/cookbook/run-all.mjs:113-119`.

</details>

## Keyless and live

Most recipes get their model from [`liveOrScripted()`](../../docs/public-docs/reference/core/testing.md#liveorscripted) in `@omega/core/testing`: the recipe's scripted model, or the real model `OMEGA_LIVE_MODEL` names, behind a cap on the number of model calls.

| Variable | Meaning | Default |
| --- | --- | --- |
| `OMEGA_LIVE_MODEL` | The model to run on, as `<vendor>:<model>`. The vendor is any prefix `createProviderFromModel` routes, such as `openai`, `anthropic`, `google`, `groq`, `openrouter`, `xai`, `deepseek`, `mistral`, `azure`, `bedrock`, `cohere` or a models.dev provider, or `vertex`, or `openai-compatible`. Ignored under `node --test`, so a recipe's test stays keyless whatever your shell exports | unset: keyless |
| The vendor's key variable | The variables `describeModelRoute` names for the prefix, such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `GROQ_API_KEY` (and `AZURE_OPENAI_ENDPOINT` for `azure`), checked before the first call | required for a vendor prefix |
| `OMEGA_LIVE_BASE_URL` | For `openai-compatible:<model>`: the server's OpenAI-style root, such as `http://localhost:11434/v1` for Ollama | required for `openai-compatible:` |
| `OMEGA_LIVE_API_KEY` | For `openai-compatible:`: sent as `Authorization: Bearer <key>` | unset: no header |
| `OMEGA_VERTEX_CREDS` | For `vertex:<model>`: path to a Vertex AI service-account key file (`OMEGA_VERTEX_SA` and `GOOGLE_APPLICATION_CREDENTIALS` are read when it is unset). The helper turns thinking off on Vertex AI; on the other vendors it sends no reasoning setting, so the vendor's default applies | required for `vertex:` |
| `OMEGA_VERTEX_PROJECT` | Google Cloud project to bill | the key file's `project_id` |
| `OMEGA_VERTEX_LOCATION` | Vertex AI location | `global` |
| `OMEGA_LIVE_VERTEX` | `1` is the same as `OMEGA_LIVE_MODEL=vertex:` plus `OMEGA_VERTEX_MODEL`; `OMEGA_LIVE_MODEL` wins when both are set | unset |
| `OMEGA_VERTEX_MODEL` | The Gemini model `OMEGA_LIVE_VERTEX=1` uses | `gemini-3.5-flash` |
| `OMEGA_LIVE_SPEND_LOG` | A JSONL file that gets one `{ at, label, model, calls, usage }` line per live call, where `label` is the recipe's folder | unset; `run-all.mjs --live` refuses to start without it |

> [!CAUTION]
> These commands call the model you name and bill that vendor's account.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/02-tool-calling-agent/index.mjs
OMEGA_LIVE_MODEL=openai-compatible:qwen2.5:7b-instruct OMEGA_LIVE_BASE_URL=http://localhost:11434/v1 node examples/cookbook/02-tool-calling-agent/index.mjs
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini OMEGA_LIVE_SPEND_LOG=live-spend.jsonl node examples/cookbook/run-all.mjs --live
OMEGA_VERTEX_CREDS=/path/to/key.json OMEGA_LIVE_SPEND_LOG=live-spend.jsonl node examples/cookbook/run-all.mjs --live
```

`--live` passes when each `index.mjs` exits 0 on the model `OMEGA_LIVE_MODEL` names, else on Gemini on Vertex AI with the key file in `OMEGA_VERTEX_CREDS`. [Run the cookbook on your provider](../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) covers each provider.

<details><summary>Source</summary>

The live model: `packages/core/src/testing/live-model.ts:180-190`. The prefixes and the other settings: `packages/core/src/testing/live-model.ts:23-166`, and each prefix's key variables: `packages/core/src/model-route-description.ts:77-125`. `OMEGA_LIVE_MODEL` ignored under `node --test`: `packages/core/src/testing/live-model.ts:192-197`. The call cap and the spend log: `packages/core/src/testing/call-budget.ts:50-141`. The `reasoningEffort` option sets the reasoning effort that a provider built from a `vendor:model` string sends on `openai:` and on the other prefixes its doc comment names (the rest ignore it): `packages/core/src/models.ts:6984-6993`. The helper does not pass it: `packages/core/src/testing/live-model.ts:165`. The `--live` checks: `examples/cookbook/run-all.mjs:53-63`. `--live` sets `OMEGA_LIVE_VERTEX=1`: `examples/cookbook/run-all.mjs:113-123`.

</details>

## Add a cookbook

| Step | What to do |
| --- | --- |
| 1. Folder | Create `examples/cookbook/<nn-slug>/` with the next free two-digit number. |
| 2. Recipe | Write `index.mjs`. Export what a test needs, such as the tools, `createModel()` and a `run…()` function, and print a short result under `if (isMain(import.meta.url))`. Import `@omega/core` and the other framework packages by name. `isMain`, `tempDir` and the JSONL helpers come from `_shared/fixtures.mjs`: cookbook plumbing, not part of Omega. |
| 3. Model | Take the model from `liveOrScripted({ scripted: { id, turns }, maxCalls })` in `@omega/core/testing`, with `maxCalls` set to the most calls a live run can make. A header comment that describes live mode names `OMEGA_LIVE_MODEL=<vendor>:<model>` before `OMEGA_LIVE_VERTEX=1`; `_shared/shared.test.mjs` checks it. For an OpenAI-compatible provider, point `chatCompletionsModel({ baseUrl })` at [`startFakeOpenAIServer()`](../../docs/public-docs/reference/core/testing.md#startfakeopenaiserver) from `@omega/core/testing`. |
| 4. Test | Write `index.test.mjs` with `node:test`. Delete `OMEGA_LIVE_VERTEX` first (`OMEGA_LIVE_MODEL` is already ignored under `node --test`), then assert behaviour: tool arguments and results, what the model was shown (`model.requests`) and the final content. Run `index.mjs` once as a child process. |
| 5. Page | Write `README.md` from the [recipe template](../../docs/public-docs/_templates/recipe.md). Show code only through include markers of the recipe's own files, and put `path:line` citations in Source blocks. The site renders it as `cookbook/<nn-slug>`. |
| 6. Gallery row | Add `\| [<nn> · <title>](<nn-slug>/README.md) \| … \|` to its group above. The title must start the page's `#` heading; `node --test docs/public-docs/site/build.test.mjs` fails until the row is there. |
| 7. Checks | Run `node examples/cookbook/run-all.mjs --only <nn-slug>`, then `node scripts/check-public-docs.mjs --paths examples/cookbook/<nn-slug>/README.md`, `node scripts/check-doc-outputs.mjs` on the same path, and the site build. |

[Writing docs](../../docs/public-docs/contributing/writing-docs.md) has the page rules and the checks CI runs.

## Examples outside the cookbook

The rest of `examples/` holds older, larger examples that the cookbook's runner does not run. Most need a model key, Docker or both, and [the examples README](../README.md) says how to run each one.

Where a recipe covers the same ground, start with the recipe: it runs with no key, and CI tests it.

| Example | What it is | Start with | Covered on |
| --- | --- | --- | --- |
| `harness-os-quickstart/` | A governed process that survives a hard kill | [44](44-crash-recovering-governed-process/README.md) | [Governed processes](../../docs/public-docs/orchestration/governed-processes.md) |
| `harness-os-tool-skill-memory/` | A measured tool, a signed skill and a memory view | [20](20-measure-before-trust-tools/README.md) | [Skills](../../docs/public-docs/integrations/tools/skills.md) |
| `harness-os-one-file-agent/` | A governed agent in one file | [18](18-governed-coding-agent/README.md) | [Governed processes](../../docs/public-docs/orchestration/governed-processes.md) |
| `minimal-agent-runagent.mjs` | One agent with a tool on OpenAI; needs a key | [02](02-tool-calling-agent/README.md) | [Quickstart](../../docs/public-docs/get-started/quickstart.md) |
| `quickstart.ts` | The earlier starter: a mock model and a framework-bundle check | [01](01-first-agent/README.md) | [Quickstart](../../docs/public-docs/get-started/quickstart.md) |
| `packages/sdk/examples/` | `@omega/sdk` examples; `llm-agent.mjs` needs a key | [04](04-openai-compatible-endpoint/README.md) | [Models and providers](../../docs/public-docs/components/models-and-providers.md) |
| `knowledge/` | Documents ingested into a file store, then recalled | [26](26-document-qa-rag/README.md) | [Ingestion](../../docs/public-docs/memory/ingestion.md) |
| `multinode/` | Lease-plane nodes, a router, and Docker and Kubernetes deployments | [73](73-multinode-tenant-lease/README.md) | [Multi-node](../../docs/public-docs/deploy/multinode.md) |
| `runtime-adapter/`, `workflow-local-provider/`, `workflow-graph-provider/` | A runtime adapter and the two workflow providers | [70](70-external-runtime-adapter/README.md) | [Workflow runtime providers](../../docs/public-docs/integrations/protocols/workflow-runtime-providers.md) |
| `omega.*.json` (seven files) | Eval, workflow, approval, simulation and optimization specs for the CLI | [03](03-cli-spec-agent/README.md), [61](61-simulation-and-optimization/README.md) | [Evals](../../docs/public-docs/production/evals.md), [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| `real-speech-smoke.mjs`, `real-voice-runtime.mjs`, `real-voice-turn.mjs` | Speech-to-text and text-to-speech against OpenAI; need a key | [66](66-voice-turn/README.md) | [Voice](../../docs/public-docs/integrations/realtime/voice.md) |
| `society/` | A live society run; needs a key | [47](47-research-review-society/README.md) | [Societies](../../docs/public-docs/orchestration/society.md) |
| `terminal-bench/`, `omega-tb-bridge*.mjs`, `self-improvement-benchmark/` | Benchmark harnesses; need Docker, Harbor and a key | [60](60-bench-your-agent/README.md) | [Benchmarking](../../docs/public-docs/production/benchmarking.md) |

Examples with no tested version, kept for reference:

| Example | What it is | Covered on |
| --- | --- | --- |
| `governed-browser-agent-demo.mjs` | A model limited to the governed browser tools; needs a key and Playwright | [Browser tools](../../docs/public-docs/integrations/tools/browser.md) |
| `head-to-head-langgraph/` | One task in Omega and in LangGraph; needs a key and Python | [From LangGraph](../../docs/public-docs/get-started/migrate/from-langgraph.md) |
| `rsi/`, `chat-evolve.mjs`, `fleet-evolve.mjs`, `voice-evolve.mjs` | Research tooling: the `rsi/` scripts change the checkout they run in, `fleet-evolve.mjs` needs your own machines, and the other two write a persistent mind under `~/.omega/mind` by default | [Self-improvement](../../docs/public-docs/production/self-improvement.md) |
| `load-env.sh`, `load-env.mjs` | Load model keys from the file `OMEGA_ENV_FILE` names | [The examples README](../README.md) |

## Next steps

<!-- cards -->
- [Quickstart](../../docs/public-docs/get-started/quickstart.md): an agent with a tool, then the same agent on a real model.
- [Build a support desk](../../docs/public-docs/tutorials/support-desk.md): triage, approved refunds and memory, in Slack.
- [How-to guides](../../docs/public-docs/how-to/index.md): one task per page, each with a tested example.
- [Test without an API key](../../docs/public-docs/production/testing.md): the scripted models and fakes these recipes use.
<!-- /cards -->
