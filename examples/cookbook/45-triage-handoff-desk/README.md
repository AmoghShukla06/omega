# 45 · Triage desk with handoffs
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/45-triage-handoff-desk/index.test.mjs applies-to=sdk -->

Demonstrates: [Handoffs and teams](../../../docs/public-docs/orchestration/handoffs-and-teams.md) · [Hand off between agents](../../../docs/public-docs/how-to/multi-agent/hand-off-between-agents.md) · [Agents](../../../docs/public-docs/components/agents.md) · [Approvals](../../../docs/public-docs/components/approvals-and-hitl.md)

You build a support desk from three agents: a triage agent hands each conversation to a billing or a security specialist with the reserved `omega_handoff` tool, and `app.run` routes it. The security route requires approval, so `app.run` refuses to route it and says why, and the recipe runs the specialist itself only when an operator says yes.

## When to use

- **A model reads each conversation and picks the specialist.** See [1. Three agents, one with a handoff allowlist](#1-three-agents-one-with-a-handoff-allowlist).
- **The number of handoffs per run must be capped.** See [3. Route with `maxHandoffs`](#3-route-with-maxhandoffs).
- **Some routes need an operator's yes first.** See [4. An approval-gated route, and who approves it](#4-an-approval-gated-route-and-who-approves-it).

## When not to use

- **Fields such as priority decide the route.** Use workflow branches: [36 · Support-ticket router](../36-support-ticket-router/README.md).
- **Every agent runs, in a fixed order.** Use [46 · Planner, solver, verifier team](../46-planner-solver-verifier-team/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root. One scripted model plays all three agents.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/45-triage-handoff-desk/index.test.mjs -->
```bash
node examples/cookbook/45-triage-handoff-desk/index.mjs
```

<!-- output-of: node examples/cookbook/45-triage-handoff-desk/index.mjs -->
```text
refund: triage -> billing
  billing: A duplicate charge is refunded in full: you will see the money back within 5 business days.
escalation, operator says no: triage
  blocked: Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }.
  operator approved: false
  triage: Let me pass you to the right team.
escalation, operator says yes: triage -> security (routed by the recipe)
  blocked: Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }.
  operator approved: true
  security: Your account is locked. Reset your password from the email we just sent you.
```
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account. The live run allows up to six model calls so triage can hand off to billing (with headroom to consult peers via the multi-agent app's `ask_agent` tool first).

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/45-triage-handoff-desk/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/45-triage-handoff-desk/index.mjs
```

The live run stops after the refund conversation, because the two escalations would need two more calls. A live triage model may answer without handing off; the route line then reads `triage` alone.
<!-- /tabs -->

## How it works

### 1. Three agents, one with a handoff allowlist

<details><summary>Imports</summary>

<!-- include: examples/cookbook/45-triage-handoff-desk/index.mjs#L15-L17 -->
```js
import { agent, createOmega, OMEGA_HANDOFF_TOOL_NAME } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted } from "@omega/core/testing";
```

</details>

<!-- include: examples/cookbook/45-triage-handoff-desk/index.mjs#L32-L45 -->
```js
export function createDeskAgents(model) {
  return {
    triage: agent({
      id: "triage",
      name: "Triage desk",
      instructions: TRIAGE_INSTRUCTIONS,
      model: model.id,
      handoffs: ["billing", "security"],
      handoffPolicies: [{ toAgentId: "security", requireApproval: true, purpose: "account takeover" }]
    }),
    billing: agent({ id: "billing", name: "Billing", instructions: BILLING_INSTRUCTIONS, model: model.id }),
    security: agent({ id: "security", name: "Security", instructions: SECURITY_INSTRUCTIONS, model: model.id })
  };
}
```

An agent that declares `handoffs` gets one extra tool, `omega_handoff`, on every model call. Its schema takes `agent` and `reason`, and `agent` is an `enum` of exactly the listed ids. Billing and security declare no `handoffs`, so they never see the tool and cannot pass the conversation on.

The runtime never runs `omega_handoff` as a tool:

- A call to a listed agent becomes a handoff request. The model gets the tool result `{ ok: true, handoff: { toAgentId, reason } }`, and the run ends after that turn's other tool calls.
- A call to any other agent, or one whose optional `payload` is not a plain JSON object within 16 KiB and eight container levels, gets `{ ok: false, error: "Handoff target is missing or not in the agent's handoffs allowlist, or payload is not a plain JSON object within 16 KiB and eight container levels." }`, and the run goes on, so the model can answer.

`handoffPolicies` holds per-route settings. `app.run` acts on one of them, `requireApproval`.

<details><summary>Source</summary>

The tool is added only for agents with `handoffs`: `packages/core/src/runtime.ts:4831-4840`. Its schema: `packages/core/src/runtime.ts:11190-11231`. A call becomes a request, or an `ok: false` result: `packages/core/src/runtime.ts:7100-7137`, `packages/core/src/runtime.ts:11409-11429`. The run ends after the turn: `packages/core/src/runtime.ts:9126-9140`. The route policy: `packages/core/src/types.ts:1031-1085`.

</details>

### 2. One scripted model for three agents

<!-- include: examples/cookbook/45-triage-handoff-desk/index.mjs#L55-L71 -->
```js
export function deskTurn(request) {
  const { id } = request.agent;
  if (id === "triage") {
    const question = request.messages.find((message) => message.role === "user")?.content ?? "";
    const target = /hack|login|password/i.test(question) ? "security" : "billing";
    const reason = target === "security" ? "possible account takeover" : "customer reports a duplicate charge";
    const toolCalls = [{ id: "handoff_1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: target, reason } }];
    return { content: "Let me pass you to the right team.", toolCalls };
  }
  const reply = SPECIALIST_REPLIES[id];
  if (reply === undefined) throw new Error(`No scripted turn for agent ${id}`);
  return { content: reply };
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-desk", turns: [deskTurn, deskTurn] }, maxCalls: 6 });
}
```

The three agents name the same model, so every request goes to one provider. Each request carries the agent it is for as `request.agent`, and the scripted turn answers as that agent. A live model reads the same instructions and decides for itself.

<details><summary>Source</summary>

`request.agent`: `packages/core/src/types.ts:370-371`.

</details>

### 3. Route with `maxHandoffs`

<!-- include: examples/cookbook/45-triage-handoff-desk/index.mjs#L73-L78 -->
```js
// 3. Run the desk. maxHandoffs is how many hops app.run may route in one call (unset: one per
//    registered agent; 0 only reports a requested handoff on result.handoff). One hop is enough for a desk.
export async function runDesk({ question, model = createModel(), maxHandoffs = 1, approveEscalation, signal } = {}) {
  const agents = createDeskAgents(model);
  const app = createOmega({ providers: [model], agents: [agents.triage, agents.billing, agents.security] });
  const first = await app.run("triage", question, { maxHandoffs, ...(signal !== undefined ? { signal } : {}) });
```

Unset, `maxHandoffs` is the number of agents registered on the app. With 0, `app.run` returns triage's run with the request on `result.handoff`, and routes nothing. With 1 or more, `app.run` runs the target as a fresh run:

- The target builds its own system prompt.
- It gets triage's conversation as `history`, every message except the system prompt, then a new user message: `Continue this task. Handoff context: <reason>`, followed by a blank line and `Original request: <the user's input>`.
- It gets the caller's `signal`, `sessionId`, `userId`, `orgId`, `workspaceId`, `metadata` and stream callback.

Billing therefore sees five messages: its own instructions, the customer's question, triage's `omega_handoff` call, the tool result, and the continue message. The value `app.run` returns is the last hop's run, with `metadata.handoffChain`, for example `["triage", "billing"]`.

<details><summary>Source</summary>

The routing loop: `packages/core/src/framework.ts:1940-2055`. The carried input: `packages/core/src/framework.ts:2030-2041`. `handoffChain`: `packages/core/src/framework.ts:8735-8747`.

</details>

### 4. An approval-gated route, and who approves it

<!-- include: examples/cookbook/45-triage-handoff-desk/index.mjs#L80-L92 -->
```js
  // 4. This run passes no approveHandoff, so the requireApproval route is not routed: it returns
  //    triage's run with metadata.handoffBlocked, and your code owns the approval. On a yes, run the
  //    target yourself with the transcript so far, the way app.run builds a routed hop.
  const blocked = first.metadata?.handoffBlocked;
  if (blocked === undefined || approveEscalation === undefined) return { result: first, blocked };
  const approved = (await approveEscalation({ question, ...blocked })) === true;
  if (!approved) return { result: first, blocked, approved };
  const escalated = await app.run(blocked.toAgentId, `Continue this task. Approved handoff: ${first.handoff.reason}`, {
    history: first.messages.filter((message) => message.role !== "system"),
    ...(signal !== undefined ? { signal } : {})
  });
  return { result: escalated, blocked, approved, blockedRun: first };
}
```

Without an `approveHandoff` run option, `app.run` has no approval prompt. When the source agent's policy for a route sets `requireApproval: true`, the loop stops before running the target. It returns the source's run with `metadata.handoffBlocked = { toAgentId, reason }`. With `approveHandoff`, the loop asks that handler instead and routes the handoff on a yes ([Routes that need approval](../../../docs/public-docs/orchestration/handoffs-and-teams-protocols.md#routes-that-need-approval)).

The recipe's `approveEscalation` callback stands in for your approval step: a person in a queue, a chat button or a policy check. On a yes, the recipe calls `app.run` on the target with the same `history` a routed hop would carry. That call is your code, not a framework feature: it is not recorded in `handoffChain`, and nothing stops you from making it without asking anyone. Keep the approval decision and its record in your own system.

<details><summary>Source</summary>

The approval check: `packages/core/src/framework.ts:2007-2025` and `packages/core/src/framework.ts:8284-8335`.

</details>

## What the test proves

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- triage's model call offers exactly one tool, `omega_handoff`, whose `agent` enum is `["billing", "security"]`;
- the billing hop is a fresh run of billing with its own system prompt, no tools, and the five messages above;
- the result is billing's run with `metadata.handoffChain` `["triage", "billing"]`;
- with `maxHandoffs: 0`, the model is called once and the handoff is only reported on `result.handoff`;
- the security route is refused even with `maxHandoffs: 3`, with one model call and `metadata.handoffBlocked`;
- an operator's "no" keeps the conversation at triage, and a "yes" runs security with the carried transcript;
- a handoff to `admin`, which is not on the allowlist, comes back as an `ok: false` tool result, and nothing is routed;
- the caller's `AbortSignal` reaches both the triage call and the billing call;
- two agents that keep handing off to each other stop after `maxHandoffs: 2` hops;
- in this app of several agents, an agent with no `tools` key is offered only `omega_handoff`, and one with `tools: "all"` every tool in the app;
- an agent built with `tools: []` is offered only `omega_handoff`, and its forced call to another tool is refused;
- a handoff to an allowlisted agent the app does not have is reported on `metadata.handoffBlocked`.

## Limits

> [!WARNING]
> **Limits.**
> - An agent with `tools: "all"` is offered every tool registered in the app, including another agent's. In an app with more than one agent, an agent with no `tools` key is treated as `tools: []`: on `app.run` and in workflow agent steps that is a closed allowlist that keeps only `omega_handoff`.
> - Only the last hop comes back. The result is the final agent's run: tool results and usage from earlier hops are not merged in, and their turns survive only inside `messages`.
> - `app.run` and `app.runJson` route, and their session forms through them. `runAgent` registers one agent, so a handoff target is not found there.
> - `requireApproval` is the only `handoffPolicies` field the routing loop acts on. The others are carried on the spec.
> - An allowlisted agent that the app does not have is not routed: `metadata.handoffBlocked` says the target is not registered. Register every agent you list in `handoffs`.
> - The handoff is only as good as the model's choice. A live model can answer without handing off, or pick the wrong desk, so test your instructions on real conversations.

<details><summary>Source</summary>

Missing tool list means every tool: `packages/core/src/tools.ts:567-583`, unless the app has more than one agent: `packages/core/src/agent-tool-allowlist.ts:31-33`, `packages/core/src/framework.ts:1888`. `tools: []` is closed: `packages/core/src/framework.ts:5235-5256`, `packages/core/src/workflow.ts:2650-2658`. `runJson` routes through the same loop: `packages/core/src/framework.ts:2297`. `runAgent` registers one agent: `packages/core/src/framework.ts:3000-3005`. Unregistered targets: `packages/core/src/framework.ts:1999-2006`.

</details>

## Try this

- Set `requireApproval: false` on the security route. `app.run` routes the escalation itself, the line reads `triage -> security`, and the operator is never asked.
- Call `runDesk` with `maxHandoffs: 0`. The refund line reads `triage` alone, with triage's own reply, because the request is only reported on `result.handoff`.
- Register a tool on the app and give it to billing with `tools: ["issue_refund"]`. Triage, with no `tools` key, is offered only `omega_handoff`; give it `tools: "all"` and it is offered the refund tool too.

## Next

<!-- cards -->
- [46 · Planner, solver, verifier team](../46-planner-solver-verifier-team/README.md): agents in a fixed order, instead of a model picking the next one.
- [12 · Approval-gated ops agent](../12-approval-gated-ops-agent/README.md): approval on tool calls rather than on handoffs.
- [36 · Support-ticket router](../36-support-ticket-router/README.md): routing with workflow branches instead of a model-chosen handoff.
- [Handoffs and teams](../../../docs/public-docs/orchestration/handoffs-and-teams.md): the routing rules, every case where routing stops, and every `handoffPolicies` field.
<!-- /cards -->
