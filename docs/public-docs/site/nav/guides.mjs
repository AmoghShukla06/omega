/** @module nav/guides: the Guides tab (spec 2.4, owner amendment A2's Memory section, CR1, the positioning run's Terminal agent group).
 * Deploy follows Core components in the Guides index, llms-guides.txt (emit/llms.mjs). */
import { tab, under } from "./_lib.mjs";

export const GUIDES = tab("Guides", [
  {
    title: "Concepts",
    items: under("concepts/", [
      ["index", "Overview"],
      ...["agent-loop", "agents-as-specs", "governed-runtime", "agent-os", "tool-calls-and-approvals"],
      ["receipts-and-evidence", "Receipts and evidence"],
      ...["memory-model", "durability", "workflow-execution", "workflow-patterns", "multi-agent-patterns", "self-improvement"],
      ...["tenancy-and-identity", "open-core", "portability", "*"]
    ])
  },
  {
    title: "Core components",
    items: under("components/", [
      ["index", "Overview"],
      ["agents", "Agents"],
      ["agents-options", "Agent options"],
      ["omega-agents", "Omega Agents"],
      ["omega-agents-options", "Omega Agents options"],
      "models-and-providers",
      ["models-and-providers-options", "Model provider options"],
      ["subagent-model", "Choose a model for subagents"],
      ...["messages-and-multimodal", "prompts"],
      ["tools", "Tools"],
      ["tool-forge", "Tool forge and tool memory"],
      ["tool-forge-options", "Tool forge options"],
      ...["structured-output", "deliverables"],
      ["deliverables-options", "Deliverables options"],
      "work-agent",
      ...["streaming", "events-and-hooks"],
      ["events-and-hooks-options", "Managed agent spec options"],
      "runtime-and-context",
      ["runtime-and-context-options", "Runtime options"],
      ...["short-term-memory", "context-engineering"],
      ["context-engineering-options", "Context engineering options"],
      "organs",
      ["organs-options", "Organ options"],
      "verification",
      ["verification-options", "Verification options"],
      "persistent-mind",
      "middleware-and-wrappers",
      ["approvals-and-hitl", "Approvals and human-in-the-loop"],
      "sandbox",
      ["sandbox-options", "Sandbox options"],
      "harness-os-kernels",
      ["harness-os-kernels-options", "Runtime kernel options"],
      "*"
    ])
  },
  {
    title: "Deploy",
    items: under("deploy/", [
      ["index", "Overview"],
      "deployment-operations",
      "studio-deploy",
      "studio-thread",
      ["custom-routes-reference", "Custom routes reference"],
      ["approvals", "Approvals"],
      ...["self-hosting", "self-hosting-check-and-network", "encrypted-stores", "docker", "docker-image", "run-the-image", "web-gui", "gateway-bot", "multinode"],
      ["multinode-options", "Lease plane options"],
      ...["remote-control-and-github", "portable-artifacts-and-clients"],
      ...["kubernetes", "kubernetes-serve", "framework-bundles"],
      ...["embed-in-a-node-server", "memory-operations", "managed-offering", "frameworks/*", "*"]
    ])
  },
  {
    title: "Memory",
    items: under("memory/", [
      ["index", "Overview"],
      "concepts",
      ["in-agents", "Memory in agents"],
      ["in-agents-options", "Working memory options"],
      "stores",
      ["stores-options", "Store options"],
      ...["scopes-and-tenancy", "retrieval"],
      ["retrieval-options", "Retrieval options"],
      ...["explain-recall", "embeddings", "embedders/*", "write-guards", "truth-and-promotion"],
      ...["time-and-expiry", "erasure-and-retention"],
      ["erase-guard", "Erase guard rules"],
      ["erasure-known-limits", "Erase guard known limits"],
      ...["event-log", "ingestion"],
      ["ingestion-options", "Ingestion options"],
      ...["extraction-and-graph", "context-packs", "consolidation-and-snapshots"],
      ["consolidation-and-snapshots-options", "Consolidation and snapshot options"],
      ...["portability", "team-memory", "cli"],
      ["cli-options", "omega memory flags"],
      "evaluation",
      ["evaluation-options", "Evaluation options"],
      "benchmarks",
      "*"
    ])
  },
  {
    title: "Orchestration",
    items: under("orchestration/", [
      ["index", "Choose a primitive"],
      "society",
      ["society-options", "Society options"],
      ["subagents", "Subagents"],
      ["subagents-options", "Subagent options"],
      "workflows",
      ["workflows-options", "Workflow options"],
      ["durable-runs", "Run records"],
      ["durable-runs-options", "Run record options"],
      "scheduling-and-queues",
      ["scheduling-and-queues-options", "Scheduling and queue options"],
      "governed-processes",
      ["governed-processes-options", "Governed process options"],
      "handoffs-and-teams",
      ["handoffs-and-teams-options", "Handoff and team options"],
      ["crew", "Crews"],
      ["ledger-orchestrator", "Ledger orchestrator"],
      ["mixture-of-agents", "Mixture of agents"],
      ["malt-swarm", "MALT swarm"],
      ["majority-voting", "Majority voting"],
      ["swarm-router", "Swarm router"],
      ["round-robin-and-group-chat", "Round-robin and group chat"],
      ["auction-swarm", "Auction swarm"],
      "society-formation-and-evolution",
      "agent-rooms",
      ["agent-rooms-options", "Agent room options"],
      "shared-state",
      "wide-research",
      ["delegated-work", "Delegated work"],
      ["delegated-work-review-merge", "Review and merge commands"],
      ["delegated-work-options", "Delegated work options"],
      ["agent-mailbox-options", "Agent mailbox options"],
      "*"
    ])
  },
  {
    title: "Terminal agent",
    items: under("chat/", [
      ["index", "Overview"],
      ...["setup-and-login", "sessions-and-context", "compaction", "approvals-and-safety", "sandbox-and-safety", "slash-commands", "background-tasks"],
      ...["mcp-plugins-and-skills", "customize"],
      "orchestration-script-run-checks",
      "orchestration-script-runs",
      "orchestration-scripts",
      "*"
    ])
  },
  {
    title: "Production",
    items: under("production/", [
      ["index", "Overview"],
      ["testing", "Testing"],
      ["evals", "Evals"],
      ["evals-options", "Eval registry options"],
      "communication-evals",
      ...["release-gates", "release-operations", "realtime-readiness"],
      ["observability", "Observability"],
      ...["cost-and-budgets", "security", "governance-and-audit", "platform-guards", "self-improvement"],
      "learning-loop",
      ["learning-loop-options", "Replay, training and gate options"],
      "living-agents",
      "evolution-and-rsi",
      ["evolution-and-rsi-options", "Evolution options"],
      "benchmarking",
      ["benchmarking-options", "Benchmark task and module options"],
      ...["public-benchmarks", "checklist", "*"]
    ])
  }
]);
