# Hand off between agents
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.ts applies-to=sdk -->

Build a triage desk whose model routes each conversation to the right specialist for an answer, with human approval on one route.

## When to use

- **A front desk routes each request to a specialist** ([steps](#steps)).
- **Some routes need a person's approval,** such as security ([Check that it works](#check-that-it-works)).
- **The specialist should see the conversation so far** ([Route the conversation](#route-the-conversation)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI, "I was charged twice for May." ended on `billing`; an account takeover was held with `Handoff from triage to security requires approval`, and once approved `security` answered that it locked the account. The workflow's agents name `openai:gpt-4o-mini`, so the test registers the real model under that id and runs the page's definitions unchanged. The OpenAI command below has a key-gated live test, `examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts`; it has not been run: no OpenAI key was available.

</details>

## When not to use

- **The route is a rule on a field,** such as a ticket's category. Route in a workflow ([Route to specialists](route-to-specialists.md)).
- **The lead should stay in charge** and collect results ([Let a model delegate](let-a-model-delegate.md)).

## Before you start

- A built checkout (`pnpm install && pnpm build`).
- Familiarity with [Handoffs and teams](../../orchestration/handoffs-and-teams.md) for [handoff](../../reference/glossary.md#handoff) routing.
- Keyless check below; live OpenAI runs require `OPENAI_API_KEY`.

## Steps

<!-- steps -->
### Define the specialists

Each specialist is an ordinary agent. Neither has a `handoffs` list, so neither can pass the conversation on.

<!-- include: examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.ts#L5-L20 -->
```ts
import { agent, createOmega, createProviderFromModel, type RunOutput } from "@omega/core";

export const billing = agent({
  id: "billing",
  name: "Billing",
  instructions: "Refund a duplicate charge in full. Answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [] // (1)
});
export const security = agent({
  id: "security",
  name: "Security",
  instructions: "Lock a taken-over account and say so in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: []
});
```

<!-- annotations -->
1. In this multi-agent app, `tools: []` or omitting `tools` excludes registered tools but keeps `ask_agent` and `ask_agent_result` to [ask peers](agents-asking-agents.md). `tools: "all"` includes all app tools, including other agents' tools.

### Give triage a handoff list

<!-- include: examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.ts#L23-L31 -->
```ts
export const triage = agent({
  id: "triage",
  name: "Triage desk",
  instructions: "Hand billing questions to billing and account takeovers to security.",
  model: "openai:gpt-4o-mini",
  tools: [],
  handoffs: ["billing", "security"], // (1)
  handoffPolicies: [{ toAgentId: "security", requireApproval: true }] // (2)
});
```

<!-- annotations -->
1. The agents triage may hand off to. The list adds one tool, `omega_handoff`, whose `agent` argument accepts only these ids.
2. The security route needs approval. `app.run` refuses to route it and reports why.

### Route the conversation

Register all three agents on one app:

<!-- include: examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.ts#L34-L47 -->
```ts
/** What app.run reports on `metadata.handoffBlocked` when it refuses a route. */
export interface BlockedHandoff {
  readonly toAgentId: string;
  readonly reason: string;
}
/** Your approval step: a person, a queue or a policy. Resolve true to let the handoff run. */
export type Approver = (blocked: BlockedHandoff) => boolean | Promise<boolean>;

export async function main(question: string, approve: Approver): Promise<RunOutput> {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [triage, billing, security] // (1)
  });
  const first = await app.run("triage", question, { maxHandoffs: 1 }); // (2)
```

<!-- annotations -->
1. Register every target on the same app. `runAgent` registers only the agent it runs, so it does not route.
2. Unset, `maxHandoffs` is the number of registered agents; at 0 a handoff is only reported on `result.handoff`.

When triage calls `omega_handoff`, its run ends, and billing runs next with its own instructions, the conversation so far, and the input `Continue this task. Handoff context: <reason>`, followed by a blank line and `Original request: <the user's input>`.

An input with images or files repeats only its text, plus a line saying the attachments are in the conversation above, so no attachment is sent twice. In a chain of hops, each earlier hop's turn is cut back to its handoff note, so the request does not pile up once per hop.

### Ask before the gated route

<!-- include: examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.ts#L50-L56 -->
```ts
  const blocked = first.metadata?.handoffBlocked as BlockedHandoff | undefined;
  if (blocked === undefined || !(await approve(blocked))) return first; // (1)
  const reason = first.handoff?.reason ?? "approved";
  return app.run(blocked.toAgentId, `Continue this task. Approved handoff: ${reason}`, {
    history: first.messages.filter((message) => message.role !== "system") // (2)
  });
}
```

<!-- annotations -->
1. `app.run` returned triage's run with `metadata.handoffBlocked`. Your approver, any function that returns true or false, decides. On a no, the customer keeps triage's answer.
2. On a yes, you run the target yourself, with the same history a routed hop carries.
<!-- /steps -->

<details><summary>Source</summary>

The handoff tool and its `agent` enum (`packages/core/src/runtime.ts:4831-4840`, `packages/core/src/runtime.ts:11188-11229`), and the run ending on a handoff request (`packages/core/src/runtime.ts:9124-9138`). The routing loop, its refusals, the carried history and the last hop's run as the result (`packages/core/src/framework.ts:1904-2063`). `tools: []` as a closed list on `app.run` (`packages/core/src/framework.ts:5235-5256`). `runAgent` registers one agent (`packages/core/src/framework.ts:3000-3005`).

</details>

## Check that it works

Run the desk on three customers against recorded OpenAI replies:

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/hand-off-between-agents-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/hand-off-between-agents-check.ts -->
```text
refund: triage -> billing
  billing: Your duplicate May charge is refunded in full.
takeover, not approved: triage
  blocked: Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }.
  triage: Passing you to the right team.
takeover, approved: triage, then security
  blocked: Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }.
  security: Your account is locked; reset your password from our email.
```

- The refund was routed: `metadata.handoffChain` lists the agents in the order they ran, and the result is billing's run.
- The takeover was refused before security ran. Its model was not called.
- After a yes, security answered from the carried conversation. That run is your code, so it is not in `handoffChain`.

The test checks that triage got the ask tools and `omega_handoff` limited to `billing` and `security`. Billing got only the ask tools, its own instructions and the handoff reason.

## Variations

- **More hops.** Unset, `maxHandoffs` allows one hop per registered agent; set a number when a chain needs more. It is the only bound on two agents that hand a conversation back and forth; see [When routing stops](../../orchestration/handoffs-and-teams.md#when-routing-stops).
- **A conversation over several turns.** `app.session().run` routes the same way as `app.run`, which it calls.
- **Let `app.run` ask.** Pass an `approveHandoff` handler instead of the step above: `app.run` asks it about the gated route, waits for the answer, and routes the handoff on a yes, so the target's run is in `handoffChain`. [Routes that need approval](../../orchestration/handoffs-and-teams-protocols.md#routes-that-need-approval) shows it.

To run the desk on OpenAI, set `OPENAI_API_KEY` and run the file with your question. Run this way, it declines every gated route.

> [!CAUTION]
> This calls the OpenAI API with your key, and OpenAI bills your account: usually two model calls, one for triage and one for the specialist it routes to.

<!-- verified-by: examples/docs/how-to/multi-agent/hma1/multi-agent-commands.live.test.ts -->
```text title="Needs OPENAI_API_KEY: run by the key-gated live test, not by CI"
node --import tsx examples/docs/how-to/multi-agent/hma1/hand-off-between-agents.ts "I was charged twice for May."
```

<details><summary>Source</summary>

A session's `run` calls `app.run` (`packages/core/src/framework.ts:2787-2793`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `expectedEvidence` and escalation are recorded only. [Known issue](../../help/known-issues.md#handoff-expected-evidence-escalation-and-lease-write-permissions-are-recorded-not-enforced).
> - Only the last agent's run comes back: earlier hops' tool results and usage are not merged into it.
> - A live model can answer without handing off, or pick the wrong desk.
> - CI sends a routed handoff over a recorded-shape wire (`packages/core/src/vertex-routed-handoff.test.ts`), not to Vertex AI itself; live runs are opt-in.

## If something goes wrong

- [Running agents](../../help/troubleshooting/running-agents.md): a run fails or ends early.
- [`tools`](../../components/agents.md#tools): triage calls a specialist's tool itself because its `tools` names it or is `"all"`.

## Related

<!-- cards -->
- [Handoffs and teams](../../orchestration/handoffs-and-teams.md): how routing works, and every case where it stops.
- [`handoffs` and `handoffPolicies`](../../components/agents.md#handoffs-and-handoffpolicies): every field of a route policy.
- [Cookbook 45](../../../../examples/cookbook/45-triage-handoff-desk/README.md): the same desk with a scripted model and more failure cases.
- [Plan, solve and verify](plan-solve-verify.md): agents in a fixed order instead of a model's choice.
<!-- /cards -->
