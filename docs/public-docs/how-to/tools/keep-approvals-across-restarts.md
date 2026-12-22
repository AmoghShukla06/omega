# Keep approvals across restarts
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht1/keep-approvals-across-restarts.ts applies-to=sdk,cli -->

Queue a risky tool call in a file, approve it later from the command line, and let the next run, even in a new process, go through.

## When to use

- **Nobody watches the agent run** ([steps](#steps)).
- **An approval must outlast one call** ([Say what an approval grants, and for how long](#say-what-an-approval-grants-and-for-how-long)).
- **Approvals come from the command line** in a new process ([Approve from the command line](#approve-from-the-command-line)).

## When not to use

- **A person answers at once** ([Require approval](require-approval.md)).
- **A long workflow must pause and resume** ([Pause for human approval](../workflows/pause-for-human-approval.md)).
- **An Omega Agents handle** ([`durableApprovals`](../../components/omega-agents-operations.md#durable-approvals)).

## Before you start

- A built checkout (`pnpm install && pnpm build`); here `omega` is `node packages/cli/dist/index.js`.
- No API key needed; the check replays recorded turns.
- One store key per store ([run the check by hand](../../reference/cli/permissions.md#run-the-check-by-hand)) and familiarity with [Durable requests and grants](../../components/approvals-and-hitl-durable.md#durable-requests-and-grants).

## Steps

<!-- steps -->
### Say what an approval grants, and for how long

<!-- include: examples/docs/how-to/tools/ht1/keep-approvals-across-restarts.ts#L4-L34 -->
```ts
import {
  FilePermissionStore,
  PermissionController,
  createPermissionApprovalHandler,
  createPermissionGuardedTool,
  runAgent,
  tool
} from "@omega/core";

// Step 1: say what an approval grants, and for how long.
export const deploy = tool({
  name: "deploy",
  description: "Deploy a version of the web app to production.",
  inputSchema: { version: "string" },
  annotations: {
    approval: { mode: "always", reason: "Deploys change what customers run." }, // (1)
    permissions: [
      {
        id: "deploy.prod", // (2)
        label: "Deploy to production",
        surface: "process",
        grants: ["execute"],
        scope: "workspace",
        reason: "Ships a new version to customers.",
        risk: "high",
        duration: "until-revoked" // (3)
      }
    ]
  },
  execute: ({ version }: { version: string }) => ({ version, deployed: true })
});
```

<!-- annotations -->
1. Every call goes to the approval handler. The reason is what the reviewer reads.
2. The permission an approval turns into a grant.
3. How long the grant covers later calls: `per-call`, `workflow` (the same run), `session` or `until-revoked`. Only `until-revoked`, or `session` with the same `sessionId` passed to every run, outlives a restart.

### Keep requests and grants in a file

<!-- include: examples/docs/how-to/tools/ht1/keep-approvals-across-restarts.ts#L37-L40 -->
```ts
export function approvalsIn(file: string) {
  const controller = new PermissionController(new FilePermissionStore(file)); // (1)
  return createPermissionApprovalHandler(controller);
}
```

<!-- annotations -->
1. `FilePermissionStore` reads the file on every call and rewrites it on every change, so a separate process sees what another wrote.

### Run the agent

The handler does not wait. A call no grant covers is queued in the file and refused with `Permission required; queued request <id>.`, and the run finishes:

<!-- include: examples/docs/how-to/tools/ht1/keep-approvals-across-restarts.ts#L43-L59 -->
```ts
export async function main(file = ".omega/tool-permissions.json") {
  const result = await runAgent(
    {
      id: "release-bot", // (1)
      name: "Release bot",
      instructions: "Deploy what you are asked to, and report what happened.",
      model: "openai:gpt-4o-mini",
      tools: [deploy]
    },
    "Deploy 2.4.0 to production.",
    { approveTool: approvalsIn(file), run: { userId: "ada" } } // (2)
  );
  for (const call of result.toolResults) {
    console.log(`deploy ok=${call.ok}: ${call.ok ? JSON.stringify(call.content) : call.error}`);
  }
  return result;
}
```

<!-- annotations -->
1. A grant belongs to one agent. Give the agent a fixed `id`, or a renamed agent loses its grants.
2. And to one user, and one workspace when the run has one. Another user's call is queued as a new request.

### Approve from the command line

A reviewer lists what is waiting and approves it, in any terminal that can reach the file:

<!-- verified-by: examples/docs/how-to/tools/ht1/keep-approvals-across-restarts.test.ts -->
```bash
omega permissions list --status pending
omega permissions approve <request-id> --reviewer ops-lead --reason "Change window is open."
omega permissions grants
```

The commands use `.omega/tool-permissions.json`; `--permission-store <file>` names another. `approve --expires-at <ISO time>` ends the grant then. `approve --any-arguments` covers any arguments, `--match-keys <names>` covers calls sharing their values, `--match-patterns` covers a glob or range, and `--arguments '<json>'` approves others. `reject <request-id>` refuses a request; `revoke <grant-id>` ends a grant early (`grants` lists them).
<!-- /steps -->

<details><summary>Source</summary>

The file store re-reads the file on every call and rewrites it on every change (`packages/core/src/permissions.ts:435-454`). The approval handler asks the controller, which approves a covered call and otherwise queues a request and refuses the call (`packages/core/src/permissions.ts:826-832`, `packages/core/src/permissions.ts:762-799`); a grant is looked up by tool, agent, user and workspace (`packages/core/src/permissions.ts:744-760`), and its arguments and duration decide which later calls it covers (`packages/core/src/permissions.ts:1166-1196`). The CLI's default store and its approve and reject commands, with `--expires-at`, are in `packages/cli/src/permissions-command.ts:93-95` and `packages/cli/src/permissions-command.ts:214-249`; the grant keeps the time, and a grant past it covers nothing (`packages/core/src/permissions.ts:1068`, `packages/core/src/permissions.ts:1170-1172`).

</details>

## Check that it works

The check runs the agent in one process, approves the request with the CLI, and runs the agent again in a second process. Ids are random, so they print as `<request-id>` and similar:

<!-- verified-by: examples/docs/how-to/tools/ht1/keep-approvals-across-restarts.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/keep-approvals-across-restarts-check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/keep-approvals-across-restarts-check.ts timeout=60 -->
```text
run 1, in a new process:
deploy ok=false: Permission required; queued request <request-id>.
$ omega permissions list --status pending
Tool permission queue: .omega/tool-permissions.json
Requests: 1
- <request-id> status=pending tool=deploy run=<run-id> session=<session-id>
  Deploys change what customers run.
  permissions=deploy.prod
$ omega permissions approve <request-id> --reviewer ops-lead --reason "Change window is open."
Permission: <request-id>
Status: approved
Tool: deploy
Reason: Change window is open.
Grants: 1
Store: .omega/tool-permissions.json
$ omega permissions grants
Tool permission grants: .omega/tool-permissions.json
Grants: 1
- <grant-id> status=active tool=deploy duration=until-revoked session=<session-id> request=<request-id>
run 2, in another new process:
deploy ok=true: {"version":"2.4.0","deployed":true}
```

The second process shares nothing with the first but the file. Its call was covered by the grant, so `execute` ran. The test also checks the traps below: a tool with no `permissions` entry, another user, a rejected request, `--expires-at` with a past time and with text that is not a date, and a revoked grant.

## Variations

<!-- tabs -->
<!-- tab: Check inside the tool -->
`createPermissionGuardedTool` puts the same check inside the tool. It holds even in an app whose approval handler approves everything, such as one that asks a person who clicks yes every time:

<!-- include: examples/docs/how-to/tools/ht1/keep-approvals-across-restarts.ts#L62-L65 -->
```ts
export function guardedDeploy(file: string) {
  const controller = new PermissionController(new FilePermissionStore(file));
  return createPermissionGuardedTool(deploy, controller);
}
```

With no covering grant, the call queues a request and fails with `Tool permission grant required; queued request <id>.` A grant from `--arguments` also covers the edited call, so the guard runs the edit `approvalsIn(file)` applied.
<!-- tab: In code -->
A reviewing service can decide without the CLI: `controller.store.listRequests({ status: "pending" })`, then `controller.approve(id, { reviewerId, reason })` or `controller.reject(id)`. Every option of these calls is in [PermissionDecisionInput](../../components/approvals-and-hitl-options.md#permissiondecisioninput).
<!-- /tabs -->

<details><summary>Source</summary>

The guard queues a request and throws when no grant covers the call (`packages/core/src/permissions.ts:879-911`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `omega permissions list` shows a request's tool, reason and permissions, not its argument values. The file keeps them in full: read a request with `controller.store.getRequest(id)` before you approve it.
> - A grant covers calls with exactly the arguments it was approved for: approving `deploy` for 2.4.0 does not cover 2.4.1. `--any-arguments` covers every version; `--match-keys environment`, one environment; `--match-patterns`, a glob or range. See [Grants](../../components/approvals-and-hitl-options.md#which-arguments-a-grant-covers).
> - Queued requests expire after seven days, or `requestTtlMs` (`Infinity`: no expiry; CLI `--request-ttl-ms never`). A run that asks for a call with the same arguments as a pending request joins that request, and its approval covers that run too.

<details><summary>Source</summary>

The CLI prints argument keys only (`packages/core/src/permissions.ts:948-979`), while the stored request keeps the arguments (`packages/core/src/permissions.ts:1006-1035`). Coverage compares a grant's arguments with the call's (`packages/core/src/permissions.ts:1182-1184`, `packages/core/src/permissions.ts:1521-1524`), and the CLI reads `--arguments` and `--any-arguments` before it decides anything (`packages/cli/src/permissions-command.ts:361-377`). The CLI refuses an `--expires-at` that does not parse before it decides anything (`packages/cli/src/permissions-command.ts:220-223`), and so does the controller (`packages/core/src/permissions.ts:1507-1511`). `omega permissions revoke` calls the controller's `revokeGrant` (`packages/cli/src/permissions-command.ts:251-266`, `packages/core/src/permissions.ts:737-742`).

</details>

## If something goes wrong

- **The restarted run is refused again after an approval.** Either the tool declares no `permissions`, so its grant is `per-call` and covers one call, or the new run's agent `id`, `userId` or `workspaceId` differs from the request's, or the new call's arguments do, and the grant was not approved with `--any-arguments`.
- **`Permission request is already resolved: <id>`, exit status 1.** Someone already approved or rejected that request.
- **`Tool approval is required, but no approval handler is configured.`** The run has no `approveTool`, so the call is refused without being queued.
- [Tools and MCP troubleshooting](../../help/troubleshooting/tools-and-mcp.md) lists the other tool errors.

<details><summary>Source</summary>

A tool with no permissions gets the `per-call` duration (`packages/core/src/permissions.ts:1232-1237`). Deciding a resolved request throws (`packages/core/src/permissions.ts:681-685`). With no handler the runtime refuses the call (`packages/core/src/runtime.ts:10965-10981`).

</details>

## Related

<!-- cards -->
- [Approvals and human in the loop](../../components/approvals-and-hitl-durable.md#durable-requests-and-grants): requests, grants and every option of the controller.
- [Deny tools by default](deny-tools-by-default.md): refuse calls with no person involved.
- [Cookbook 13 · Durable approval inbox](../../../../examples/cookbook/13-durable-approval-inbox/README.md): the same loop with the real CLI.
<!-- /cards -->
