# Durable approvals, pre-action authorizers and sandbox checks
<!-- page: type=reference status=ready applies-to=sdk,cli -->

This page holds durable approval requests, grants, pre-action authorizers and sandbox-first checks for [Approvals and human in the loop](approvals-and-hitl.md).

## Durable requests and grants

A permission controller keeps approvals in a store. A call no grant covers is queued as a request and refused for this run, and the run finishes. A person approves the request later, which creates a [grant](../reference/glossary.md#approval-grant), and the next run's call with the same arguments is covered:

<!-- include: examples/docs/components/approvals-and-hitl/durable-inbox.ts#L11-L64 -->
```ts
export const deploy = tool({
  name: "deploy",
  description: "Deploy a version of the web app to production.",
  inputSchema: { version: "string" },
  annotations: {
    risk: "high",
    approval: { mode: "always" },
    permissions: [
      {
        id: "deploy.prod", // (1)
        label: "Deploy to production",
        surface: "process",
        grants: ["execute"],
        scope: "workspace",
        reason: "Ships a new version to customers.",
        risk: "high",
        duration: "until-revoked" // (2)
      }
    ]
  },
  execute: ({ version }: { version: string }) => ({ version, deployed: true })
});

export function openInbox(storePath: string) {
  const controller = new PermissionController(new FilePermissionStore(storePath)); // (3)
  return { controller, approveTool: createPermissionApprovalHandler(controller) };
}

export async function runOnce(storePath: string) {
  const { approveTool } = openInbox(storePath);
  return runAgent(
    {
      id: "release-bot", // (4)
      name: "Release bot",
      instructions: "Deploy what you are asked to, and report what happened.",
      model: "openai:gpt-4o-mini",
      tools: [deploy]
    },
    "Deploy 2.4.0 to production.",
    { approveTool, run: { userId: "ada" } } // (5)
  );
}

export async function main(storePath: string) {
  const first = await runOnce(storePath); // queued, refused for now
  const { controller } = openInbox(storePath);
  const [pending] = await controller.store.listRequests({ status: "pending" });
  await controller.approve(pending!.id, {
    reviewerId: "ops-lead", // (6)
    reason: "Change window is open."
  });
  const second = await runOnce(storePath); // covered by the grant
  return { first, pending: pending!, second };
}
```

<!-- annotations -->
1. The permission the grant will hold.
2. The approval ends when someone revokes it.
3. A controller over a JSON file. `InMemoryPermissionStore` keeps requests in memory instead.
4. A fixed agent `id`: a grant is for one agent, and without an `id` the agent's name decides it.
5. A grant is for this user, and covers no one else's calls.
6. The reviewer approves the queued request, here in code.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/approvals-and-hitl/durable-inbox-output.ts -->
```text
run 1: deploy ok=false: Permission required; queued request <id>.
queued: deploy {"version":"2.4.0"} status=pending permissions=deploy.prod
run 2: deploy ok=true: {"version":"2.4.0","deployed":true}
```

A person can decide from the command line instead. These commands read and write the same file, and need no server:

<!-- verified-by: examples/docs/components/approvals-and-hitl/durable-inbox.test.ts -->
```bash
omega permissions list --permission-store .omega/tool-permissions.json
omega permissions approve <request-id> --permission-store .omega/tool-permissions.json --reviewer ops-lead
omega permissions grants --permission-store .omega/tool-permissions.json
```

`list` takes `--status pending|approved|rejected|expired`, `approve` takes `--reason` and `--expires-at <iso>` (text that is not a date is refused), `--any-arguments` to cover calls with any arguments, `--match-keys <k1,k2>` to cover calls sharing those values, `--match-patterns '<json>'` to cover calls whose named arguments fit a glob or a number range, and `--arguments '<json>'` to approve with other arguments ([Which arguments a grant covers](approvals-and-hitl-options.md#which-arguments-a-grant-covers)), and `reject <id>` refuses a request. `grants` lists active grants only, and `revoke <grant-id> [--reason "why"]` ends one early. Every command takes `--json`, and `.omega/tool-permissions.json` is the default store. Deciding a request twice exits with status 1.

The controller finds a grant by tool name, so one tool's grant also covers a same-named tool's call, for the same agent, with covered arguments and permission ids; no `omega` CLI approval gate consults these grants.

<details><summary>Source</summary>

The controller approves a covered call and queues the rest (`packages/core/src/permissions.ts:755-788`), and `FilePermissionStore` rewrites its file on each change (`packages/core/src/permissions.ts:606-615`). The CLI's default store is `packages/cli/src/permissions-command.ts:63`, and `grants` lists only active grants (`packages/cli/src/permissions-command.ts:83-92`). The controller looks up a call's grants by `toolName` (`activeGrantForToolApproval`, `packages/core/src/permissions.ts:737-749`); no file under `packages/cli/src` calls it or `createPermissionApprovalHandler`.

</details>

### How a Proxy's user, workspace, session and agent are read

The user, workspace, session and agent of a run, a stored request, caller or grant, and a list filter are read as [`PermissionRequestFilter` and `PermissionGrantFilter`](approvals-and-hitl-options.md#permissionrequestfilter-and-permissiongrantfilter) says. So are a stored record's `status`, a request's `callers` and a list filter's `status`. A Proxy is read through its property descriptors: a transparent one reads as its target.

A Proxy answering one of these fields only through its `get` trap, with no property behind it, is refused, on a clean prototype too: read as absent, a user, workspace, session or agent would widen access. A Proxy is also refused when:

- `Object.prototype` holds `getOwnPropertyDescriptor`, `getPrototypeOf` or `ownKeys`, which every handler without its own would use;
- the Proxy lacks the field while `Object.prototype` holds `get`, the field as a getter, or as a value while the trap answers anything but `undefined`, that value included, since the answer may be the Proxy's own.

Otherwise, a trap answering `undefined` reads as an absent field. A refusal is a `TypeError` naming the object and field, but `decide`'s status refusal is a plain `Error` ([failure table](approvals-and-hitl.md#how-it-behaves-under-failure)). So:

- the controller refuses such a run's call, through the approval handler and guard, queuing nothing;
- `decide` refuses to approve a stored request with such a field, or with such a folded-in caller, and records nothing. A rejection is refused only when its status is answered by a Proxy get trap rather than set on the request, or while `Object.prototype` holds a Proxy trap's name. A store that returns only the updated request that way leaves it approved, with no grant;
- such a pending request takes no other call, such a grant covers no run, a filtered listing omits such a record, and `FilePermissionStore` does not load it;
- the listings refuse such a record, and a personal process's permission sync skips it, recording one `permission.refused` event.

A record with no `status` of its own is neither active nor pending: such a grant covers no run, `decide` refuses such a request, and the listings show `null`. An approval grants only calls a request holds itself. `omega permissions` and the chat's permissions receipt still list folded-in calls read through the prototype chain.

## Pre-action authorizers

A pre-action authorizer is asked about every call that passed validation and the approval gate, annotated or not. It is the check for tools nobody annotated, and for rules about arguments:

<!-- include: examples/docs/components/approvals-and-hitl/options/default-deny-pre-action-authorizer-options/default-deny.ts#L33-L74 -->
```ts
export const policy = createDefaultDenyPreActionAuthorizer({
  trustedTools: ["lookup_order"], // (1)
  allow: ({ toolName, arguments: args }) => { // (2)
    if (toolName !== "issue_refund") return false;
    if (Number(args.amountUsd) <= 50) return true;
    return { allowed: false, reason: `Refunds over $50 need a person: $${args.amountUsd}.` };
  },
  leaseIdFor: ({ toolName, toolCallId }) => `refund-desk:${toolName}:${toolCallId}` // (3)
});

// A second authorizer: at most $60 of refunds per process.
export function refundBudget(maxUsd = 60): OmegaPreActionAuthorizer {
  let spent = 0;
  return {
    authorize: ({ toolName, arguments: args }) => {
      if (toolName !== "issue_refund") return { allowed: true };
      const amount = Number(args.amountUsd);
      if (spent + amount > maxUsd) {
        return { allowed: false, reason: `Budget: $${maxUsd - spent} left.` };
      }
      spent += amount;
      return { allowed: true, reason: "within budget" };
    }
  };
}

export async function main(preActionAuthorizer: OmegaPreActionAuthorizer = policy) {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Refund desk",
      instructions: "Help with orders.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder, issueRefund, deleteOrder]
    },
    "Refund A-1 and A-2, then delete A-3.",
    { preActionAuthorizer, trace } // (4)
  );
  return { result, trace };
}

export const firewall = composePreActionAuthorizers(policy, refundBudget()); // (5)
```

<!-- annotations -->
1. Allowed without a question.
2. Everything else must be allowed here. A decision object refuses with your reason.
3. The lease id recorded with each allow.
4. `preActionAuthorizer` is a run option.
5. Both must allow; the first refusal wins, and later authorizers are not asked.

A refused call's result is `ok: false` with `content: { error: "pre-action authorization denied", reason }` and `metadata.preActionDenied`. `composePreActionAuthorizers(...)` joins the reasons of the allows and keeps the first lease id; composing nothing allows every call. An authorizer that throws rejects the run, so return a refusal when unsure.

<details><summary>Source</summary>

The runtime asks the authorizer after approval and before the syscall table (`packages/core/src/runtime.ts:7057-7098`). The default-deny and composition rules are in `packages/core/src/pre-action-authorization.ts:80-166`.

</details>

## Ask the sandbox first

For a tool that runs shell command lines, let the sandbox answer before a person does. The sandbox's `inspectCommand` returns what it would do with a command, without running it. That is a refusal, or the parts of the line it could not check in advance:

<!-- include: examples/docs/components/approvals-and-hitl/sandbox-first.ts#L24-L55 -->
```ts
export function sandboxFirst(sandbox: LocalSandbox, askPerson: AskPerson): ToolApprovalHandler {
  return async (request) => {
    const line = String(request.arguments.line);
    const inspection = await sandbox.inspectCommand({ command: "bash", args: ["-c", line] }); // (1)
    if (inspection.refusal !== undefined) {
      const metadata = { posture: "sandbox-policy" }; // (2)
      return { approved: false, reason: inspection.refusal, metadata };
    }
    if (inspection.unresolved.length === 0) {
      return { approved: true, reason: "The sandbox checked the whole line." }; // (3)
    }
    const why = inspection.unresolved.map((item) => item.detail);
    const approved = await askPerson(request, why); // (4)
    if (approved) return { approved: true, reviewerId: "operator" };
    const declined = { declineCause: "denied" };
    return { approved: false, reason: "The operator declined.", metadata: declined };
  };
}

export async function main(root: string, askPerson: AskPerson) {
  const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["curl", "wget"] });
  return runAgent(
    {
      name: "Shell helper",
      instructions: "Run the commands you are asked to.",
      model: "openai:gpt-4o-mini",
      tools: [runShell]
    },
    "Say hello, fetch the status page, then run the saved command.",
    { sandboxFactory: () => sandbox, approveTool: sandboxFirst(sandbox, askPerson) } // (5)
  );
}
```

<!-- annotations -->
1. The sandbox's verdict on the exact command the tool would run. Nothing is spawned.
2. The sandbox would refuse it anyway, so no person is asked.
3. The sandbox could check the whole line.
4. Only a line the [shell-line guard](sandbox.md#the-shell-line-guard) could not resolve reaches a person.
5. The tool and the handler use the same sandbox.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/approvals-and-hitl/sandbox-first-output.ts -->
```text
$ echo hello
  model reads: {"exitCode":0,"stdout":"hello\n"}
$ echo checking && curl -s https://status.example.test
  model reads: {"approval":"rejected","refusedBy":"sandbox_policy","promptShown":false,"reason":"Sandbox command is denied by policy: curl"}
$ eval "$SAVED_COMMAND"
  model reads: {"approval":"rejected","refusedBy":"operator","promptShown":true,"reason":"The operator declined."}

person asked about:
  eval "$SAVED_COMMAND" (eval runs its arguments as a command line)
```

The guard reads the whole line, so `curl` after `&&` is refused like `curl` alone. `eval` runs code the guard cannot see, so the handler asks. The runtime does not wire the sandbox to the approval gate for you; a handler like this one does.

`inspectCommand` is optional on the `Sandbox` interface; `LocalSandbox`, `DockerSandbox` and `RemoteSandbox` (no container or machine started) have it. Without it, send every command line to a person.

<details><summary>Source</summary>

`inspectCommand` runs the same checks as `run` without spawning (`packages/core/src/sandbox.ts:1014-1027`), and reports what the guard could not resolve (`packages/core/src/types.ts:1911-1922`). It is optional on the interface (`packages/core/src/types.ts:2379-2385`), and of the sandboxes in `@omega/core`, `LocalSandbox`, `DockerSandbox` and `RemoteSandbox` implement it (`packages/core/src/sandbox.ts:618`, `packages/core/src/sandbox.ts:1841`). The runtime's tool loop does not call it.

</details>
