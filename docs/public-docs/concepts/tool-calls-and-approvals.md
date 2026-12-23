# Tool calls and approvals
<!-- page: type=concept status=ready -->

Every tool call a model asks for passes a fixed series of checks before the tool runs, and an approval is one of them: a decision, made by your code or a person, on one call. This page gives the order of the checks, what the approval decision depends on, and what the model reads when a call is refused.

```mermaid title="The approval decision"
flowchart TD
  call[A call that passed<br/>the schema check] --> ann{Does the tool<br/>have annotations?}
  ann -->|no| extra{Does<br/>approvalRequired<br/>return a reason?}
  ann -->|yes| mode{approval.mode}
  mode -->|always| ask{Does<br/>approveTool<br/>approve?}
  mode -->|never| extra
  mode -->|on-risk| risk{Risk at or<br/>above the<br/>threshold?}
  mode -->|no policy| guard{Destructive,<br/>or risk at or<br/>above the<br/>threshold?}
  risk -->|yes| ask
  risk -->|no| extra
  guard -->|yes| ask
  guard -->|no| extra
  extra -->|yes| ask
  extra -->|no| run[The call goes on<br/>to the remaining<br/>checks and runs]
  ask -->|yes| run
  ask -->|no, or<br/>no handler| refuse[Refused: the model<br/>gets a failed result<br/>with the reason]
  class run ok
  class refuse warn
```

## When to use

- **A tool can do harm, such as a refund, a deploy or a deletion:** mark it `destructive`, and `approveTool` decides each call. See [How it works](#how-it-works) and the [Approval-gated ops agent](../../../examples/cookbook/12-approval-gated-ops-agent/README.md) recipe.
- **A person must approve some calls:** see [Approvals and human in the loop](../components/approvals-and-hitl.md) and the tutorial [Guard a support agent](../tutorials/guard-a-support-agent.md).
- **Only a list of tools may ever run:** see the [Default-deny tool firewall](../../../examples/cookbook/14-default-deny-tool-firewall/README.md) recipe.

## When not to use

- **The tool only reads:** mark it `readOnly`, and it runs without the round trip. See [Tools](../components/tools.md).
- **The rule is about argument shape, not judgement:** the input schema refuses a bad call before approval is asked, as [the example](#how-it-works) shows.
- **A whole run, not one call, needs sign-off:** put an [approval step](../orchestration/workflows-execution.md#humans-in-the-loop-approval-and-wait) in a workflow.

## Why it exists

A tool call is text the model wrote. It can name a tool the agent was not given, pass arguments of the wrong shape, or ask for an action nobody should take unasked. The checks turn that text into an action only when each one agrees, and a refused call does not reach your tool.

Approval covers what a schema cannot: whether this refund, this deploy or this deletion should happen at all. Omega puts that decision in one place, `approveTool`, and asks it only for tools whose annotations say they need it. Tools that only read run without the round trip.

## How it works

Each call in a model's reply goes through these checks, in this order. The first one that fails decides the result, and the tool does not run:

| # | Check | What a call that fails it gets |
| --- | --- | --- |
| 1 | The run's tool-call budget, when one is set (`maxToolCalls` or a shared `toolCallBudget`) | Skipped: `Tool call skipped: this run reached its maximum of N planned tool calls.`, or `Tool call skipped: the shared tool-call budget was exhausted.` |
| 2 | The agent was offered the tool: its `tools` list names it, or it has `toolAccess: "all"`, or it has no `tools` list and runs alone, which offers every registered tool (an app or workflow run with more than one agent offers an agent with no `tools` list none) | `tool '<name>' is not permitted for agent '<id>' (not in its runtime tool allowlist).` |
| 3 | The model provider accepts the media the tool's results carry, when the tool declares `resultMedia` | `tool '<name>' requires tool-result media unsupported by provider '<id>': …` |
| 4 | The tool is registered and the arguments match its input schema | `Unknown tool: <name>`, or `Invalid input for <name>: … Fix the arguments and call the tool again.` |
| 5 | The repeat guard, on a tool with `repeatPolicy: "reuse-until-mutation"` that is marked `readOnly` (and not `idempotent: false`), or whose input schema has an idempotency key property | For a read, a note that the same call already succeeded and nothing has changed since. For a write, `Not run: an identical call with this idempotency key already succeeded in this run; call again with a new idempotencyKey to run it.` The tool does not run again, and no approval is asked |
| 6 | The configured tool-call journal, when the run has one (`journal`) | A call that already succeeded under the run id is answered from the journal ([Durability](durability.md)) |
| 7 | Approval, decided as in the diagram above. An approval can carry edited arguments, which the later checks and the tool then get | `Tool approval is required, but no approval handler is configured.`, the reason your handler gave, or, for edited arguments that fail the input schema, the schema error |
| 8 | A `preActionAuthorizer`, when you set one | Blocked, with the authorizer's reason |
| 9 | Capability grants, when you set a `syscallTable` and `syscallPrincipal` | Blocked; the decision is written to the audit ledger |
| 10 | The tool runs, with the run's context and sandbox | A throw becomes `ok: false` with the error message |

The example gives a refund tool two checks to fail. The model first sends an amount as text, which the schema refuses; the handler is not asked. Then it sends a valid call, which goes to `approveTool`:

<!-- include: examples/docs/concepts/a/tool-approval.ts#L4-L39 -->
```ts
import { runAgent, tool } from "@omega/core";

export async function main() {
  const issued: string[] = [];
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order in full.",
    inputSchema: { orderId: "string", amount: "number" }, // (1)
    annotations: { destructive: true }, // (2)
    execute: ({ orderId, amount }: { orderId: string; amount: number }) => {
      issued.push(orderId);
      return { orderId, refunded: amount };
    }
  });

  const result = await runAgent(
    {
      name: "Refund desk",
      instructions: "Refund the order the customer names, then tell them what happened.",
      model: "openai:gpt-4o-mini",
      tools: [refundOrder]
    },
    "Please refund order 42. It cost 900 dollars.",
    {
      approveTool: (request) => { // (3)
        console.log(`approval asked: ${request.toolName} ${JSON.stringify(request.arguments)}`);
        return Number(request.arguments.amount) <= 100
          ? { approved: true }
          : { approved: false, reason: "Refunds over 100 dollars need a manager." };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name} ok=${call.ok}: ${call.error}`);
  console.log(`refunds issued: ${issued.length}`);
  return { result, issued };
}
```

<!-- annotations -->
1. The input schema. Argument checking is on by default, so a malformed call stops at check 4.
2. `destructive: true` with no `approval` policy means every call needs approval.
3. The handler sees the tool name, the arguments and the reason approval is needed, and returns a decision. It can be a person, a rule, or both.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/tool-approval-output.ts -->
```text
approval asked: refund_order {"orderId":"42","amount":900}
refund_order ok=false: Invalid input for refund_order: input.amount must be a number. Fix the arguments and call the tool again.
refund_order ok=false: Refunds over 100 dollars need a manager.
refunds issued: 0
```

Only the valid call reached the handler, and neither call ran the tool.

**What the model reads.** A result goes back to the model as a tool message on its next turn:

| Outcome | The tool message |
| --- | --- |
| The tool succeeded | Its content as JSON, after the tool's `projectResultForModel`, when it has one |
| The tool threw, or its arguments failed the schema check | `{"ok":false,"error":"…"}` |
| Another check refused the call | A JSON object that names the check and its reason, such as `{"error":"runtime tool allowlist denied","reason":"…"}` |
| Approval was refused | `{"approval":"rejected","reason":"…"}`, and a system note added to the conversation: do not retry the refused action through another tool |

The run goes on after a refusal. The model can fix its arguments, try something else, or answer and say what it could not do.

**Who asks whom.** `approveTool` and `approvalRiskThreshold` (default `"high"`) are options of `runAgent`, `createOmega` and the runtime, not of the tool. `approvalRequired` can add an approval step to any call but cannot remove one. While a handler waits for a person to answer, the run is paused; [Approvals and human in the loop](../components/approvals-and-hitl.md) covers approval requests and grants written to a configured store.

**Order within a turn.** Calls that need approval run one at a time, in the order the model wrote them, so two approval prompts cannot race. Read-only calls that need no approval may run together, up to `toolConcurrency`. A runtime with an `approvalRequired` callback defaults `toolConcurrency` to 1, so the callback is read once per call, in order; if you set it above 1, the runtime also reads the callback while it schedules the turn, so the callback must give the same answer for the same call.

<details><summary>Source</summary>

The checks run in this order inside the tool loop: the budget (`packages/core/src/runtime.ts:6938-6986`), the allowlist (`packages/core/src/runtime.ts:7006-7039`), the provider's result media (`packages/core/src/runtime.ts:7214-7254`), schema preflight (`packages/core/src/runtime.ts:7274-7317`, `packages/core/src/tools.ts:623-665`), the repeat guard (`packages/core/src/runtime.ts:7318-7365`), journal replay (`packages/core/src/runtime.ts:7366-7699`), approval (`packages/core/src/runtime.ts:7700-7743`), the pre-action authorizer (`packages/core/src/runtime.ts:7835-7892`) and the syscall table (`packages/core/src/runtime.ts:7880-7931`). A tool body that throws becomes `ok: false` (`packages/core/src/tools.ts:912-972`). The approval decision is `toolApprovalReason` then `approvalRequired` (`packages/core/src/runtime.ts:10898-10900`, `packages/core/src/runtime.ts:10910-10947`); with no handler the call is denied (`packages/core/src/runtime.ts:11016-11032`); the threshold defaults to `"high"` (`packages/core/src/runtime.ts:2460`). What the model reads: `packages/core/src/runtime.ts:7785-7799`, `packages/core/src/runtime.ts:11893-11914`, and the system note after a refusal (`packages/core/src/runtime.ts:8935`, `packages/core/src/tool-approval-rejection.ts:10-15`). Approval-bearing and non-read-only calls run serially (`packages/core/src/runtime.ts:8711-8760`).

</details>

<details><summary>Source</summary>

The example above replays recorded replies. `examples/docs/concepts/a/concepts.live.test.ts` runs the same refund on a real model. Run it with `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/concepts/a/concepts.live.test.ts`, or set `OMEGA_DOCS_LIVE_OLLAMA=<model>` to use a local Ollama model. On 6 October 2026 it passed on Gemini 3.5 Flash: the handler was asked for `refund_order {"amount":900,"orderId":"42"}`, refused it, no refund was issued, and the model told the customer that refunds over $100 need a manager.

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Only annotated tools can need approval by their own policy. A tool with side effects and no annotations runs unasked unless `approvalRequired`, the runtime's `unannotatedTools: "ask"` or a pre-action authorizer stops it.
> - A custom `approveTool` handler can return `approved: false` with a valid `response` or `result` to answer in the tool's place; the model receives reviewer-labelled content and the tool does not execute.
> - A successful result is screened for secrets before the model reads it, by field name and shape only; `redactToolResultSecrets: false` turns the screen off. [Details](../components/tools-runtime-controls.md#screen-tool-output-for-secrets)
> - A workflow's tool step calls its tool directly: only checks 4 and 10 apply, and `approveTool` is not asked, even for a destructive tool. Put an approval step before it ([Workflow execution](workflow-execution.md)).

<details><summary>Source</summary>

A tool with no annotations needs no approval unless the runtime sets `unannotatedTools: "ask"` (`packages/core/src/runtime.ts:11414-11419`). A workflow tool node calls `runtime.tools.execute` directly, which validates the schema and runs the body (`packages/core/src/workflow.ts:2743-2894`, `packages/core/src/tools.ts:674-682`).

</details>

## Where you meet it

- [Tools](../components/tools.md): annotations, `repeatPolicy`, `projectResultForModel` and the input schema shorthand.
- [Approvals and human in the loop](../components/approvals-and-hitl.md): handlers, requests and grants recorded in a permission store, pre-action authorizers.
- [Sandbox](../components/sandbox.md): what a file or shell tool can reach once it runs.
- [Require approval for a tool](../how-to/tools/require-approval.md) and [Deny tools by default](../how-to/tools/deny-tools-by-default.md).
- [Keep approvals across restarts](../how-to/tools/keep-approvals-across-restarts.md) and [Approve tool calls from a web UI](../how-to/deploy/approve-tool-calls-from-a-web-ui.md).
- [Cookbook 12](../../../examples/cookbook/12-approval-gated-ops-agent/README.md) and [cookbook 14](../../../examples/cookbook/14-default-deny-tool-firewall/README.md): approval-gated and default-deny agents, run keyless.

## Terms

- [Tool](../reference/glossary.md#tool) and [annotations](../reference/glossary.md#annotations)
- [Approval](../reference/glossary.md#approval) and [approval grant](../reference/glossary.md#approval-grant)
- [Sandbox](../reference/glossary.md#sandbox)

## Next steps

<!-- cards cols=3 -->
- [Approvals and human in the loop](../components/approvals-and-hitl.md): every way to decide a call, including across restarts.
- [The agent loop](agent-loop.md): where the checks sit in a run.
- [Durability](durability.md): make tool side effects safe to repeat after a crash.
- [Approvals](../deploy/approvals.md): decide a served run's pending calls over HTTP, from `omega approvals` or a channel.
<!-- /cards -->
