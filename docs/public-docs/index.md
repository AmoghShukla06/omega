# Omega
<!-- page: type=landing status=ready -->

TypeScript framework for agents that work together: simple enough for one tool loop, complete enough for everything else.

<!-- cards cols=3 icons=rocket,star,layers -->
- [Start with Omega](get-started/start.md): Folder work or custom loops.
- [Why Omega](get-started/why-omega.md): How it compares, and where it is behind.
- [What you can build](get-started/use-cases.md): Use cases, each with a tested example.
<!-- /cards -->

Omega's packages are `@future-agi/omega` for the CLI and libraries under the `@future-agi` scope. The source tree builds version <!-- n: version:@omega/cli -->1.9.0<!-- /n -->, which `omega --version` prints. See [Installation](get-started/installation.md).

## From one loop to a team

The agent for one tool loop can hand off, join a team or society, or solve part of a verified task tree, all through the same `runAgent` executor.

| You need | Use | Tested example |
| --- | --- | --- |
| One agent with tools | `runAgent` | [Your first agent](../../examples/cookbook/01-first-agent/README.md) |
| Agents that hand off, or run in a fixed order | `createOmega`, `defineTeam` | [Triage desk with handoffs](../../examples/cookbook/45-triage-handoff-desk/README.md) |
| A goal a model splits into subtasks with dependencies | `runSociety`, `createDelegateSocietyTool` | [Delegate to a society from an agent](../../examples/cookbook/48-delegate-to-society-tool/README.md) |
| Teams of teams, and crews sized to the work | `runSocietyTree`, `runElasticSociety` | [Society tree and elastic workers](../../examples/cookbook/49-society-tree-and-elastic-workers/README.md) |
| Every part accepted only when your check passes | `runVerifiedTaskTree` | [Verified task tree with a reviewer](../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md) |

## Your first agent

One tool, one agent, one run.

<!-- include: examples/docs/get-started/hello.ts#L3-L38 -->
```ts
import { runAgent, tool } from "@omega/core";
import { runExample } from "./run-example.ts";

const FORECASTS: Record<string, string> = {
  lisbon: "sunny, 24 degrees",
  oslo: "light rain, 9 degrees"
};

export const getWeather = tool({
  name: "get_weather", // (1)
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" }, // (2)
  execute: ({ city }: { city: string }) => ({
    city,
    forecast: FORECASTS[city.toLowerCase()] ?? "no forecast available"
  })
});

export async function main(model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model, // (3)
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?"
  );
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await runExample(main);
```

<!-- annotations -->
1. The model picks a tool by name and description.
2. The runtime checks every call against this schema before `execute` runs.
3. Any `vendor:model` string, such as `anthropic:claude-sonnet-4-6`.

With no key, `hello-no-key.ts` runs the same agent against recorded OpenAI replies:

<!-- output-of: node --import tsx examples/docs/get-started/hello-no-key.ts -->
```text
tool get_weather ok=true -> {"city":"Lisbon","forecast":"sunny, 24 degrees"}
answer: In Lisbon today it is sunny and 24 degrees.
```

## What Omega gives a team

<!-- cards cols=3 icons=users,receipt,shield,wrench,gear,database,plug,clock,terminal -->
- [Agents that work together](concepts/multi-agent-patterns.md): Plan subtasks, run parts in parallel, post results across teams.
- [Results on evidence](how-to/multi-agent/verify-a-task-tree.md): A part counts only when your check passes.
- [Governed across the tree](components/approvals-and-hitl.md): Approvals on tool calls, one team budget.
- [Tools an agent writes](components/tool-forge.md): The tool forge writes, tests and keeps a missing tool.
- [Built-in recovery](components/organs.md): Organs, off by default, restart a stuck run and check answers.
- [Memory on your database](integrations/memory/index.md): One interface over <!-- n: memory-backends -->30<!-- /n --> backends, one conformance kit.
- [Any model provider](integrations/models/index.md): Vendor services, local models, or your own.
- [Durable runs](orchestration/durable-runs.md): Run records, checkpoints and workers.
- [The terminal agent](chat/index.md): `omega chat`, built from the same parts.
<!-- /cards -->

Every TypeScript example here comes from a file CI runs with no API key. Try the [subagent model examples](components/subagent-model.md) or browse [Showcases](showcases/index.md).

## Guides

<!-- cards cols=3 icons=rocket,wrench,database,flow,users,cloud -->
- [Your first agent](get-started/quickstart.md): Build, run and trace.
- [Tools and approvals](components/tools.md): Typed tools.
- [Memory](memory/index.md): Conversations, users and documents.
- [Workflows](orchestration/workflows.md): Graphs that wait and resume.
- [Multi-agent](orchestration/index.md): Choose how agents work together.
- [Deploy](deploy/self-hosting.md): A service, Docker or a gateway.
<!-- /cards -->

## Popular recipes

<!-- cards cols=3 icons=users,flow,receipt,shield,database,eye -->
- [Delegate to a society](../../examples/cookbook/48-delegate-to-society-tool/README.md): A lead fans out.
- [Society tree and elastic crew](../../examples/cookbook/49-society-tree-and-elastic-workers/README.md): Teams of teams.
- [Verified task tree](../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md): Split, check, compose.
- [Approval-gated ops agent](../../examples/cookbook/12-approval-gated-ops-agent/README.md): Human approval of risky calls.
- [Your own memory backend](../../examples/cookbook/34-portable-memory-and-byo-backend/README.md): Your store, held to the kit.
- [Traces to OpenTelemetry](../../examples/cookbook/57-otlp-trace-export/README.md): Runs in your collector.
<!-- /cards -->

## For coding agents

Every page is served as Markdown, with `llms.txt`. [Use these docs from a coding agent](get-started/coding-agents.md) sets up Claude Code, Cursor and Codex.
