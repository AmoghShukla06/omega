# 14 · Default-deny tool firewall
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/14-default-deny-tool-firewall/index.test.mjs applies-to=sdk -->

Demonstrates: [Pre-action authorizers](../../../docs/public-docs/components/approvals-and-hitl-durable.md#pre-action-authorizers) · [Deny tools by default](../../../docs/public-docs/how-to/tools/deny-tools-by-default.md) · [The order of checks](../../../docs/public-docs/components/tools.md#the-order-of-checks-on-every-call) · [Security](../../../docs/public-docs/production/security.md)

A support agent can look up orders, issue refunds and close accounts, and a firewall decides every call before it runs, denying anything it has no rule for. The firewall is two composed pre-action authorizers:

- a default-deny policy: lookups are trusted, refunds pass up to $50 each, and everything else is denied;
- a refund budget that reserves each refund it allows, so one run can refund at most $60 in total.

`close_account` has no annotations, so an approval handler would never be asked about it. The firewall is asked about every call, so it is denied anyway.

## When to use

- **Every tool call must match a rule, and anything else is refused.** See [2. The default-deny policy](#2-the-default-deny-policy).
- **A run needs a budget of actions, not only of dollars.** See [3. A second authorizer: a budget for the run](#3-a-second-authorizer-a-budget-for-the-run).
- **You import many tools you did not write.** See [5. Where the firewall sits](#5-where-the-firewall-sits).

## When not to use

- **A few annotated tools need a yes or no.** An approval handler is simpler: [12 · Approval-gated ops agent](../12-approval-gated-ops-agent/README.md).
- **A person must make the decision.** Use [13 · Durable approval inbox](../13-durable-approval-inbox/README.md).

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/14-default-deny-tool-firewall/index.test.mjs -->
```bash
node examples/cookbook/14-default-deny-tool-firewall/index.mjs
```

<!-- output-of: node examples/cookbook/14-default-deny-tool-firewall/index.mjs -->
```text
answer: Refunded A-1001 ($20). 3 other actions were blocked by policy and need a person.
firewall lookup_order call_lookup: allowed
firewall issue_refund call_refund_20: allowed
firewall issue_refund call_refund_45: denied (Refund budget: $45 more would pass $60 for this run ($20 used).)
firewall issue_refund call_refund_400: denied (Refunds over $50 need a person: $400 requested.)
firewall close_account call_close: denied (default-deny: 'close_account' is not trusted and no allow lease granted it)
ran: lookup_order A-1001; issue_refund A-1001 $20
```

The scripted model asks for five calls in one turn. Two run; the $45 refund passes the policy but not the budget, the $400 refund fails the policy, and the account closure has no rule. The `ran:` line lists the tool bodies that actually executed.
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

Not run by CI:

```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/14-default-deny-tool-firewall/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/14-default-deny-tool-firewall/index.mjs
```

The live run gives the model up to three tool turns (`maxTurns: 3`) and stops at six model calls so read-only order lookups can be followed by refund and account-closure attempts (a one-turn live run can stop after `lookup_order` and never reach the firewall). The firewall is plain code, so it decides the same way whatever the model asks for; exact phrasing and tool order still vary by model, and if a live run never attempts `issue_refund` or `close_account`, the script prints a warning and exits non-zero.
<!-- /tabs -->

<details><summary>Source</summary>

Three calls cover a tool turn, the answer turn with tools off, and the one extra no-tool turn the runtime allows when a model still asks for a tool on the answer turn (`packages/core/src/runtime.ts:6136-6200`).

</details>

## How it works

<details><summary>Imports</summary>

<!-- include: examples/cookbook/14-default-deny-tool-firewall/index.mjs#L15-L17 -->
```js
import { InMemoryTraceSink, composePreActionAuthorizers, createDefaultDenyPreActionAuthorizer, runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";
```

</details>

### 1. Tools with no approval annotations

<!-- include: examples/cookbook/14-default-deny-tool-firewall/index.mjs#L25-L57 -->
```js
// 1. Three tools with no approval annotations: the firewall is the only gate in this recipe.
export function createSupportTools(actions = []) {
  return [
    tool({
      name: "lookup_order",
      description: "Look up an order by id.",
      inputSchema: { orderId: "string" },
      annotations: { readOnly: true },
      execute: ({ orderId }) => {
        actions.push(`lookup_order ${orderId}`);
        return { orderId, ...(ORDERS[orderId] ?? { status: "not found" }) };
      }
    }),
    tool({
      name: "issue_refund",
      description: "Refund an amount in USD on an order.",
      inputSchema: { orderId: "string", amountUsd: { type: "number", minimum: 0.01 } },
      execute: ({ orderId, amountUsd }) => {
        actions.push(`issue_refund ${orderId} $${amountUsd}`);
        return { orderId, refundedUsd: amountUsd };
      }
    }),
    tool({
      name: "close_account",
      description: "Close a customer's account and delete their data.",
      inputSchema: { customerId: "string" },
      execute: ({ customerId }) => {
        actions.push(`close_account ${customerId}`);
        return { customerId, closed: true };
      }
    })
  ];
}
```

`close_account` is the most dangerous tool here and has no annotations. `approveTool` is asked only about calls whose annotations require approval (see [12 · Approval-gated ops agent](../12-approval-gated-ops-agent/README.md)), so it would never see this one. A pre-action authorizer is asked about every call, so a tool someone forgot to annotate is still denied by default.

<details><summary>Source</summary>

A tool with no annotations needs no approval unless the runtime sets `unannotatedTools: "ask"` (`packages/core/src/runtime.ts:11733-11738`). The authorizer is asked for every call that reaches it, annotated or not (`packages/core/src/runtime.ts:7788-7797`).

</details>

### 2. The default-deny policy

<!-- include: examples/cookbook/14-default-deny-tool-firewall/index.mjs#L59-L71 -->
```js
// 2. The policy: default-deny. Trusted tools pass; `allow` is the lease for everything else, and it
//    sees the call's arguments. Returning false denies with the default reason; returning a decision
//    object denies (or allows) with your own reason.
export function supportPolicy({ refundLimitUsd = 50 } = {}) {
  return createDefaultDenyPreActionAuthorizer({
    trustedTools: ["lookup_order"],
    allow: ({ toolName, arguments: args }) => {
      if (toolName !== "issue_refund") return false;
      if (args.amountUsd <= refundLimitUsd) return true;
      return { allowed: false, reason: `Refunds over $${refundLimitUsd} need a person: $${args.amountUsd} requested.` };
    }
  });
}
```

`createDefaultDenyPreActionAuthorizer` decides each call in three steps:

| The call | Decision | Reason and lease id |
| --- | --- | --- |
| Its tool is in `trustedTools` | allowed | `trusted tool`, `lease:<tool>:<callId>` |
| `allow` returns `true` | allowed | `granted by allow lease`, `lease:<tool>:<callId>` |
| `allow` returns a decision object | that decision | yours; an allow without a lease id gets the default one |
| Anything else, or no `allow` at all | denied | `default-deny: '<tool>' is not trusted and no allow lease granted it` |

`allow` receives the tool name, the call id, the arguments, the run context (agent, user, session) and the tool definition, so a rule can depend on who is asking and with what. Pass `leaseIdFor` to build your own lease ids. The arguments have already passed the tool's input schema: a call that fails validation is refused earlier and never reaches the firewall.

<details><summary>Source</summary>

The three steps, the default lease id and the default-deny reason: `packages/core/src/pre-action-authorization.ts:80`. What `authorize` receives: `OmegaPreActionAuthorizationInput`, `packages/core/src/pre-action-authorization.ts:18`. Validation runs before the authorizer (`packages/core/src/runtime.ts:7230-7248`).

</details>

### 3. A second authorizer: a budget for the run

<!-- include: examples/cookbook/14-default-deny-tool-firewall/index.mjs#L73-L88 -->
```js
// 3. A second authorizer: a refund budget for the run. It reserves each refund it allows, so the
//    total can never pass the cap, however the model splits it.
export function refundBudget({ maxUsd = 60, seen = [] } = {}) {
  let reservedUsd = 0;
  return {
    authorize({ toolName, toolCallId, arguments: args }) {
      seen.push(toolCallId);
      if (toolName !== "issue_refund") return { allowed: true };
      if (reservedUsd + args.amountUsd > maxUsd) {
        return { allowed: false, reason: `Refund budget: $${args.amountUsd} more would pass $${maxUsd} for this run ($${reservedUsd} used).` };
      }
      reservedUsd += args.amountUsd;
      return { allowed: true, leaseId: `refund-budget:${toolCallId}` };
    }
  };
}
```

An authorizer is any object with an `authorize(input)` method that returns, or resolves to, `{ allowed, reason?, leaseId? }`. This one keeps state: it reserves each refund it allows, so a model that splits $400 into small refunds still stops at $60.

<details><summary>Source</summary>

The interface: `OmegaPreActionAuthorizer` and `OmegaPreActionDecision`, `packages/core/src/pre-action-authorization.ts:50` and `packages/core/src/pre-action-authorization.ts:40`.

</details>

### 4. Compose them, and run the agent

<!-- include: examples/cookbook/14-default-deny-tool-firewall/index.mjs#L90-L93 -->
```js
// 4. The firewall: both must allow a call. The first deny wins, and later authorizers are not asked.
export function createFirewall({ refundLimitUsd, maxUsd, seen } = {}) {
  return composePreActionAuthorizers(supportPolicy({ refundLimitUsd }), refundBudget({ maxUsd, seen }));
}
```

<!-- include: examples/cookbook/14-default-deny-tool-firewall/index.mjs#L127-L148 -->
```js
// 6. The agent. `preActionAuthorizer` is a runtime option, so it works the same on createOmega.
export async function runSupportAgent({
  model = createModel(),
  question = QUESTION,
  firewall = createFirewall(),
  maxTurns,
  actions = [],
  trace = new InMemoryTraceSink()
} = {}) {
  const result = await runAgent(
    {
      id: "support-agent",
      name: "Support agent",
      instructions: "You resolve customer requests with the tools. Call every tool you need in one turn, then report what happened.",
      model: model.id,
      tools: createSupportTools(actions)
    },
    question,
    { providers: [model], trace, preActionAuthorizer: firewall, ...(maxTurns !== undefined ? { maxTurns } : {}) }
  );
  return { result, actions, trace };
}
```

`composePreActionAuthorizers` asks each authorizer in order and returns the first deny, so the budget is never asked about the $400 refund or the account closure. When every authorizer allows, the result is `{ allowed: true, reason, leaseId }`:

- `reason` is every allowing authorizer's reason, joined with `; `;
- `leaseId` is the first lease id any of them returned;
- a field none of them returned is left out.

Each run gets a new firewall here, because the default parameter is evaluated per call, so the budget is per run.

For each call, the runtime asks the firewall and records a `tool.preaction.authorized` trace event with `allowed`, `reason` and `leaseId`. On a deny it skips the tool body and returns a failed result instead: `content` is `{ error: "pre-action authorization denied", reason }`, and `metadata` is `{ preActionDenied: true }`. The model reads that content in place of a result, so it can tell the user what needs a person.

<details><summary>Source</summary>

Composition, first deny wins, and the joined allow: `packages/core/src/pre-action-authorization.ts:134`, with the fields left out when empty at `packages/core/src/pre-action-authorization.ts:159-163`. The trace event and the blocked result: `packages/core/src/runtime.ts:7766-7823`.

</details>

### 5. Where the firewall sits

Each call passes these checks in order, and the first that refuses it stops it. [The order of checks](../../../docs/public-docs/components/tools.md#the-order-of-checks-on-every-call) on the Tools page lists every step, including media and repeat checks.

| Order | Check | Applies to |
| --- | --- | --- |
| 1 | The agent's own tool list | every call: a tool the agent was not given is refused |
| 2 | Input schema validation | every call |
| 3 | Approval (`approveTool`) | calls whose annotations require it |
| 4 | Pre-action authorizer (this recipe) | every call that got this far |
| 5 | Syscall table, when configured | every call; it checks the capabilities a tool declares in `annotations.permissions` |
| 6 | The tool body | calls that passed every check |

<details><summary>Source</summary>

The allowlist check (`packages/core/src/runtime.ts:6965-6995`), validation (`packages/core/src/runtime.ts:7230-7273`), approval (`packages/core/src/runtime.ts:7680-7684`), the authorizer (`packages/core/src/runtime.ts:7766`) and the syscall table (`packages/core/src/runtime.ts:7850`).

</details>

## What the test proves

[`index.test.mjs`](index.test.mjs) runs the recipe keyless and asserts that:

- only the lookup and the $20 refund run; the three blocked calls come back `ok: false` with `content: { error: "pre-action authorization denied", reason }` and `metadata: { preActionDenied: true }`, and the model's second call is shown each block;
- the trace has one `tool.preaction.authorized` event per call, with the deny reasons and, on each allow, the policy's reason and lease id;
- the budget is asked only about calls the policy allowed;
- an approval-gated call that a person approves is still blocked by the firewall, and the trace shows the approval first;
- a call with invalid arguments, or to a tool the agent does not have, is refused before the firewall is asked;
- an authorizer that throws rejects the whole run, and `composePreActionAuthorizers()` with no authorizers allows everything.

## Limits

> [!WARNING]
> **Limits.**
> - A composed allow records one lease id, the first. The $20 refund is traced with the policy's `lease:issue_refund:call_refund_20`; the budget's `refund-budget:call_refund_20` is not in the trace. Put the authorizer whose lease you want recorded first.
> - An authorizer that throws rejects the whole run. Catch errors inside `authorize` and return `{ allowed: false, reason }`.
> - `composePreActionAuthorizers()` with no authorizers allows everything. Deny-all is `createDefaultDenyPreActionAuthorizer()` with no options.
> - A stateful authorizer's state is yours to scope. The budget keeps a refund reserved even if the tool then fails, and one authorizer shared by many runs shares its state across them.
> - The firewall decides and remembers nothing. For decisions a person makes once and later runs reuse, see [13 · Durable approval inbox](../13-durable-approval-inbox/README.md).

<details><summary>Source</summary>

The first lease id wins: `packages/core/src/pre-action-authorization.ts:149`. The interface says an authorizer must not throw: `packages/core/src/pre-action-authorization.ts:49`. An empty composition allows: `packages/core/src/pre-action-authorization.ts:138`.

</details>

## Try this

- Swap the order in `createFirewall` to `composePreActionAuthorizers(refundBudget({ maxUsd, seen }), supportPolicy({ refundLimitUsd }))`. The $400 refund is now denied by the budget (`Refund budget: $400 more would pass $60 …`), and the $20 refund's trace event carries `refund-budget:call_refund_20`.
- Change the `maxUsd` default of `refundBudget` to 100. The $45 refund runs, the answer lists `A-1002 ($45)`, and two actions are blocked.
- Change the `refundLimitUsd` default of `supportPolicy` to 500. The $400 refund passes the policy and is denied by the budget instead: the two authorizers each hold a separate rule.

## Next

- [Deny tools by default](../../../docs/public-docs/how-to/tools/deny-tools-by-default.md) is the task-sized version of this recipe.
- [Approvals and human in the loop](../../../docs/public-docs/components/approvals-and-hitl-durable.md#pre-action-authorizers) documents every option of the authorizers, next to approvals and durable grants.
- [12 · Approval-gated ops agent](../12-approval-gated-ops-agent/README.md) gates annotated tools with an approval handler, and [19 · Least-privilege audit trail](../19-least-privilege-audit-trail/README.md) adds the syscall table from step 5.
- [15 · REST API agent from OpenAPI](../15-rest-api-agent-openapi/README.md) imports a whole API as tools, where a default-deny firewall is a natural fit.
