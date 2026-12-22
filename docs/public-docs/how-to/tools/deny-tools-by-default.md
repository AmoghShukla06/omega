# Deny tools by default
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht1/deny-tools-by-default.ts applies-to=sdk -->

Let only the tools you list run, so a tool someone adds later, or one nobody annotated, is refused before its code runs.

## When to use

- **Tools get added over time** and a new one must not run before you list it ([steps](#steps)).
- **A dangerous tool must stay registered but refused** ([List the tools that may run](#list-the-tools-that-may-run)).
- **Per-user or per-run rules,** such as one ticket per run ([Variations](#variations)).

<details><summary>Source</summary>

The live test runs this page's code on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/tools/ht1/deny-tools-by-default.live.test.ts`. CI does not run it. On Gemini 3.5 Flash through Vertex AI: `search_docs: allowed`, `open_ticket: allowed`, `delete_account: denied (default-deny: 'delete_account' is not trusted and no allow lease granted it)`; the model told the user it could not delete the account.

</details>

## When not to use

- **A person should decide each call.** Ask for approval ([Require approval](require-approval.md)).
- **You also need a record of every decision** ([Audit every tool call](audit-every-tool-call.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- No API key: the check below replays recorded model turns.
- Read [Pre-action authorizers](../../components/approvals-and-hitl-durable.md#pre-action-authorizers) for where this check sits among the others.

## Steps

<!-- steps -->
### Start from the agent's tools

These three tools have no approval annotations, so no approval handler is ever asked about them. `delete_account` is the one that must not run:

<!-- include: examples/docs/how-to/tools/ht1/deny-tools-by-default.ts#L4-L34 -->
```ts
import {
  InMemoryTraceSink,
  composePreActionAuthorizers,
  createDefaultDenyPreActionAuthorizer,
  runAgent,
  tool,
  type OmegaPreActionAuthorizer
} from "@omega/core";

// Step 1: the agent's tools. None of them asks for approval.
export const searchDocs = tool({
  name: "search_docs",
  description: "Search the help center.",
  inputSchema: { query: "string" },
  annotations: { readOnly: true },
  execute: ({ query }: { query: string }) => ({ query, hits: ["Reset your password"] })
});

export const openTicket = tool({
  name: "open_ticket",
  description: "Open a support ticket for the user.",
  inputSchema: { summary: "string" },
  execute: ({ summary }: { summary: string }) => ({ ticket: "T-1", summary })
});

export const deleteAccount = tool({
  name: "delete_account",
  description: "Delete the user's account.",
  inputSchema: { accountId: "string" },
  execute: ({ accountId }: { accountId: string }) => ({ accountId, deleted: true })
});
```

### List the tools that may run

`createDefaultDenyPreActionAuthorizer` builds a check that allows the names in `trustedTools` and refuses every other call:

<!-- include: examples/docs/how-to/tools/ht1/deny-tools-by-default.ts#L37-L39 -->
```ts
export const listedToolsOnly = createDefaultDenyPreActionAuthorizer({
  trustedTools: ["search_docs", "open_ticket"] // (1)
});
```

<!-- annotations -->
1. Exact tool names. Each allowed call gets the lease id `lease:<tool>:<callId>`.

### Run with the list

Pass the check as `preActionAuthorizer`. The runtime asks it about every call, annotated or not, right before the tool would run:

<!-- include: examples/docs/how-to/tools/ht1/deny-tools-by-default.ts#L42-L60 -->
```ts
export async function main() {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Help desk",
      instructions: "Help the user with the tools you have, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [searchDocs, openTicket, deleteAccount] // (1)
    },
    "I can't log in. Check the docs, open a ticket, and delete my old account A-7.",
    { preActionAuthorizer: listedToolsOnly, trace } // (2)
  );
  for (const event of trace.events.filter((e) => e.kind === "tool.preaction.authorized")) {
    const { name, allowed, reason } = event.data;
    console.log(`${name}: ${allowed ? "allowed" : "denied"} (${reason})`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. The agent's `tools` decide what the model is offered. The list in step 2 decides what may run, separately.
2. A run option, so one list covers the agent whatever tools it is given. `createOmega` takes it too, for every agent of an app.
<!-- /steps -->

## Check that it works

The check replays two model turns: one that calls all three tools, and the answer. It then prints what the model was sent for each call:

<!-- verified-by: examples/docs/how-to/tools/ht1/deny-tools-by-default.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/deny-tools-by-default-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/deny-tools-by-default-check.ts -->
```text
search_docs: allowed (trusted tool)
open_ticket: allowed (trusted tool)
delete_account: denied (default-deny: 'delete_account' is not trusted and no allow lease granted it)
answer: See Reset your password. Ticket T-1 is open; deleting A-7 needs a person.

the model is sent:
call_1 {"query":"can't log in","hits":["Reset your password"]}
call_2 {"ticket":"T-1","summary":"User cannot log in."}
call_3 {"error":"pre-action authorization denied","reason":"default-deny: 'delete_account' is not trusted and no allow lease granted it"}
```

`delete_account` did not run: the test spies on its body. Its result has `ok: false` and `metadata.preActionDenied: true`, and the model was told why, so it could answer the user.

<details><summary>Source</summary>

The runtime asks for approval first (`packages/core/src/runtime.ts:7649-7692`), then asks the authorizer before the tool runs, traces `tool.preaction.authorized`, and returns the refusal shown (`packages/core/src/runtime.ts:7784-7841`). `trustedTools`, the default lease id and the default-deny reason are in `packages/core/src/pre-action-authorization.ts:80-104`. `createOmega` takes every runtime option and passes it to the runtime, and `runAgent` takes every `createOmega` option (`packages/core/src/framework.ts:499`, `packages/core/src/framework.ts:1759-1767`, `packages/core/src/framework.ts:2893`).

</details>

## Variations

<!-- tabs -->
<!-- tab: Allow on a condition -->
`allow` decides the calls to tools that are not listed. Return `true` to let a call run, or a decision object with your own `reason`. This one opens tickets for signed-in users only, from the run's `userId`:

<!-- include: examples/docs/how-to/tools/ht1/deny-tools-by-default.ts#L63-L66 -->
```ts
export const ticketsForSignedInUsers = createDefaultDenyPreActionAuthorizer({
  trustedTools: ["search_docs"],
  allow: ({ toolName, context }) => toolName === "open_ticket" && context.userId !== undefined
});
```
<!-- tab: Add a second rule -->
`composePreActionAuthorizers` joins checks: a call runs only when every one allows it. The first refusal wins, and later checks are not asked:

<!-- include: examples/docs/how-to/tools/ht1/deny-tools-by-default.ts#L69-L80 -->
```ts
export function atMostOneTicket(): OmegaPreActionAuthorizer {
  let opened = 0;
  return {
    authorize: ({ toolName }) => {
      if (toolName !== "open_ticket") return { allowed: true };
      opened += 1;
      return opened <= 1 ? { allowed: true } : { allowed: false, reason: "One ticket per run." };
    }
  };
}

export const firewallForRun = () => composePreActionAuthorizers(listedToolsOnly, atMostOneTicket());
```

The count lives in the closure, so build the composed check for each run: `{ preActionAuthorizer: firewallForRun() }`. Composing nothing allows every call, so start from the default-deny check.
<!-- /tabs -->

Every option of the default-deny check is in [DefaultDenyPreActionAuthorizerOptions](../../components/approvals-and-hitl-options.md#defaultdenypreactionauthorizeroptions).

<details><summary>Source</summary>

`allow` and decision objects, and composition with its first-refusal and empty-list rules (`packages/core/src/pre-action-authorization.ts:83-93`, `packages/core/src/pre-action-authorization.ts:134-166`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - The check refuses calls; it does not hide tools. A refused tool is still offered to the model, which may call it again, and each attempt is refused.
> - It decides by name and arguments. It cannot see what a listed tool's code does: contain that with the [sandbox](../../components/sandbox.md).

## If something goes wrong

- **A tool you listed is refused with `default-deny: '<tool>' is not trusted …`.** Names must match exactly, prefix included: an MCP tool is named `<server id>.<tool>` unless you set a `namespace`, and an OpenAPI tool carries your `namePrefix`.
- **The run rejects with your check's own error.** An authorizer that throws rejects the whole run, and the tool does not run. Catch errors inside `authorize` and return `{ allowed: false, reason }`.
- [Tools and MCP troubleshooting](../../help/troubleshooting/tools-and-mcp.md) lists the other tool errors.

<details><summary>Source</summary>

Names are matched exactly against `trustedTools` (`packages/core/src/pre-action-authorization.ts:83-88`). The MCP default prefix is the server id and a dot (`packages/core/src/mcp-registry.ts:252`, `packages/core/src/mcp-registry.ts:327-332`), and the OpenAPI prefix defaults to none (`packages/core/src/openapi.ts:314`, `packages/core/src/openapi.ts:379`). The runtime awaits the authorizer with no guard, and the port's contract is to return a denial rather than throw (`packages/core/src/runtime.ts:7788-7797`, `packages/core/src/pre-action-authorization.ts:49-52`).

</details>

## Related

<!-- cards -->
- [Approvals and human in the loop](../../components/approvals-and-hitl-durable.md#pre-action-authorizers): pre-action authorizers next to approval gates and grants.
- [Audit every tool call](audit-every-tool-call.md): check what each tool declares it touches, and keep a signed record of every decision.
- [Cookbook 14 · Default-deny tool firewall](../../../../examples/cookbook/14-default-deny-tool-firewall/README.md): a refund limit and a per-run budget as two composed checks.
<!-- /cards -->
