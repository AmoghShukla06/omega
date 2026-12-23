# Run a personal agent
<!-- page: type=how-to status=ready backed-by=examples/docs/gaps/gap-work/personal evidence=ci applies-to=sdk,cli -->

Give an agent the built-in personal tools, with a permission prompt before each risky call, and keep a record that `omega personal health` and `recover` can read.

## When to use

- **An agent works on your own files and terminal,** in a sandbox ([steps](#steps)).
- **Each risky call should ask you first** ([Give the agent the personal tools](#give-the-agent-the-personal-tools)).
- **A long-lived process you check and recover** with `omega personal health` ([Keep a record of the process](#keep-a-record-of-the-process)).

## When not to use

- **A coding agent in the terminal is what you want.** Use `omega chat` ([Terminal agent](../../chat/index.md)).
- **The agent serves other users.** Put it behind an endpoint ([Protect an agent endpoint](../deploy/protect-an-agent-endpoint.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Approvals and human in the loop](../../components/approvals-and-hitl.md) and [Sandbox](../../components/sandbox.md).
- Starting and supervising a personal agent as a background service is part of the managed Future AGI product: the public CLI refuses `omega personal start`, `supervise` and `service`. The library and the `health`, `recover`, `status` and `stop` commands below are public.

## Steps

<!-- steps -->
### Give the agent the personal tools

`createCorePersonalTools()` returns the file tools (`file_list`, `file_read`, `extract_pdf`, `extract_spreadsheet`, `file_write`, `file_delete`, `file_move`) and `terminal_exec`, all acting inside the agent's sandbox. `createToolPermissionPrompt` builds the prompt a person sees: the tool group, its risk and the reason it asks. Here the person allows the write and refuses the command.

<!-- include: examples/docs/gaps/gap-work/personal/tools.ts#L14-L42 -->
```ts
export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const workspace = mkdtempSync(join(tmpdir(), "personal-"));
  const result = await runAgent(
    {
      name: "Personal assistant",
      instructions: "Keep notes in the workspace. Ask before you change anything.",
      model,
      tools: createCorePersonalTools(),
      sandbox: { mode: "local", root: workspace }
    },
    "Save 'call the courier at 3pm' to notes.txt, then show me the disk usage.",
    {
      approveTool: (request) => {
        const prompt = createToolPermissionPrompt(request.toolName, request.arguments);
        const approved = request.toolName !== "terminal_exec";
        console.log(`asked: ${prompt.title} (${prompt.risk}): ${prompt.reason} -> ${approved}`);
        return { approved };
      }
    }
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "ran" : "refused"}`);
  }
  console.log(`notes.txt: ${readFileSync(join(workspace, "notes.txt"), "utf8")}`);

  const tools = builtInPersonalToolManifest().tools as { id: string; status: string }[];
  console.log(`built-in groups: ${tools.map((group) => `${group.id}=${group.status}`).join(", ")}`);
  return result;
}
```

### Keep a record of the process

`PersonalAgentProcessController` writes the agent's process record through a store: `FilePersonalAgentProcessStore` to a JSON file, `InMemoryPersonalAgentProcessStore` for tests. It records the start, each heartbeat, sessions, channel bindings, events and permission prompts. The commands then read the same file. The example binds `channel.webchat`, a `planned` connector: the record keeps the binding, and no package in this release delivers messages through it.

<!-- include: examples/docs/gaps/gap-work/personal/process.ts#L15-L49 -->
```ts
export async function main() {
  const state = join(mkdtempSync(join(tmpdir(), "personal-state-")), "personal-process.json");
  const store = new FilePersonalAgentProcessStore(state);
  const controller = new PersonalAgentProcessController(store);

  const agent = { id: "operator", name: "Personal Operator", instructions: "", model: "echo" };
  const started = await controller.start({ agent, pid: process.pid });
  await controller.heartbeat(started.id);
  const session = { kind: "local", title: "Inbox triage" } as const;
  const withSession = await controller.openSession(started.id, session);
  await controller.bindChannel(started.id, { connectorId: "channel.webchat", channelId: "web-1" });
  const record = await controller.appendEvent(started.id, {
    kind: "task.done", message: "Triaged 12 messages.", sessionId: withSession.sessions[0]!.id
  });
  console.log(`${record.status}: ${record.sessions.length} session, ` +
    `${record.channelBindings.length} channel, ${record.events.length} events`);

  const healthRun = omega("personal", "health", "--state", state, "--no-probe", "--json");
  const health = JSON.parse(healthRun.stdout);
  const checks = health.health.checks.map((check: { id: string; status: string }) =>
    `${check.id}=${check.status}`);
  console.log(`health: ${health.health.status} (${checks.join(", ")})`);

  await store.update(started.id, { heartbeatAt: "2026-01-01T00:00:00.000Z" }); // a missed heartbeat
  const stale = omega("personal", "health", "--state", state, "--no-probe", "--json");
  const staleStatus = JSON.parse(stale.stdout).health.status;
  console.log(`after a missed heartbeat: ${staleStatus}, exit ${stale.status}`);
  const recover = JSON.parse(omega("personal", "recover", "--state", state, "--json").stdout);
  for (const action of recover.recovery.actions) {
    console.log(`recover: ${action.mode} ${action.id}`);
  }
  const start = omega("personal", "start");
  console.log(`omega personal start: exit ${start.status}`);
  return { record, health, recover };
}
```
<!-- /steps -->

## Check that it works

<!-- verified-by: examples/docs/gaps/gap-work/personal/personal.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/personal/tools-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/personal/tools-output.ts -->
```text
asked: Files (high): Workspace writes can change local project state. -> true
asked: Terminal (high): Terminal commands can mutate files, access secrets, or contact networks. -> false
file_write: ran
terminal_exec: refused
notes.txt: call the courier at 3pm
built-in groups: personal.files=ready, personal.terminal=ready, personal.browser=ready, personal.desktop=adapter-required, personal.clipboard=planned, personal.notifications=planned, personal.productivity=planned, personal.shell-sessions=planned, personal.media-capture=planned, personal.devices=planned
```

A scripted model plays the assistant; the tools, the sandbox and the approval gate are real, and `notes.txt` is really written. The process record and the commands:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/personal/process.ts -->
```text
running: 1 session, 1 channel, 4 events
health: degraded (process.status=pass, process.heartbeat=pass, server.url=warn)
after a missed heartbeat: unhealthy, exit 1
recover: manual supervisor.run
omega personal start: exit 1
```

`health` is `degraded` because no server address is recorded, which is expected with no managed server. After a missed heartbeat it is `unhealthy` and exits 1. `recover` proposes running the supervisor, as a manual step that names the managed Future AGI product, because the public CLI cannot start or restart the process.

## Options

- **`createCorePersonalTools(options)`** takes output caps, a default command timeout, and the approval policy of the terminal, file writes and file deletes. It also takes a `permissionController` with `permissionEnforcement`, `enableViewImage`, and `terminalExecShellLines`, which is `refuse` by default: a whole shell line in `command` is refused, not run through a shell. [Built-in toolkit](../../integrations/tools/built-in-toolkit.md) documents every field.
- **`builtInPersonalToolManifest()`** lists ten tool groups with their permissions, evidence and approval rules. Files, terminal and browser are `ready`; desktop is `adapter-required`, its `computer_*` tools coming from `@omega/computer-use-provider`, which is not published in this release, and its connector, `tool.desktop-control`, is in `createPersonalAgentKit`'s default connectors; clipboard, notifications, productivity, shell sessions, media capture and devices are `planned`, with no tools behind them in this release. `listBuiltInPersonalTools({ status, surface, connectorId, tool })` filters the list.
- **`omega personal health`** reads `--state` (default `.omega/personal-process.json`) and `--id`, and takes `--stale-ms` (30000), `--no-probe` to skip the server check, `--service`, `--require-service` and `--json`. It exits 1 when unhealthy, and also when degraded with `--fail-on-degraded`.
- **`omega personal recover`** prints a recovery plan from the same checks; `--install-service` and `--activate-service` add the service steps to the plan. With `--apply`, `--activate-service` starts a service that is already installed. `--apply` does not install one, and does not start one that calls this CLI, because `omega personal supervise` needs the hosted product; it says so on stderr and exits 0.
- **`omega personal service uninstall`** removes a service artifact left by hosted personal-service use; add `--activate` to unload or disable it before removal.
- **`omega personal status`** prints the latest record, and **`omega personal stop`** asks it to stop, with `--reason`.

## The `/offload` handoff queue

In `omega chat`, `/offload <task>` (or a bare `/offload`, then `/offload confirm`) seals the current session into a signed handoff record in `.omega/handoff-runs.json`. `/cloud <task>`, or `/offload --target hosted <task>`, seals a hosted record: it also records the workspace's `origin` URL (`http` or `https` only, with any user name or password removed) and its `HEAD` commit, and `--provider e2b` or `--provider daytona` picks the sandbox (otherwise `OMEGA_OFFLOAD_PROVIDER`, then E2B). `/offload list` and `/offload review <id>` read it back. The record is signed with a key kept outside the workspace, so a queue copied into a repository cannot validate itself.

The schedule daemon has a runner for hosted records. It checks out the sealed commit in a new E2B or Daytona sandbox, runs `omega run --spec omega.agent.json` there with the task, and copies back only the git patch, to `.omega/handoff-artifacts/<id>.patch` (mode 0600), for you to review. It never changes your working tree and never merges. Records for the default `daemon` target wait for a runner the public build does not include. The public CLI does not start the schedule daemon (`omega personal start` is refused, below), so in this release an offloaded task, hosted or not, stays `pending`. [Slash commands](../../chat/slash-commands.md) lists the command.

<details><summary>Source</summary>

The personal tools and their approval policies (`packages/core/src/personal-tools.ts:153-362`, `:443-1418`); the process controller and stores (`packages/core/src/personal-process.ts:141-440`); the commands and the refusal (`packages/cli/src/cli-main.ts:5567-5596`) and the health flags and exit code (`:5707-5715`); the recovery plan and its note about the Future AGI cloud (`packages/cli/src/personal-recovery.ts:30-86`, `packages/cli/src/cli-main.ts:5754-5770`); `/offload`, its preview and confirm (`packages/cli/src/chat/session-lifecycle-surface.ts:565-634`) and the signed queue (`packages/cli/src/chat/session-handoff.ts:11-30`); `/cloud`, `--target` and `--provider` (`packages/cli/src/chat/session-lifecycle-surface.ts:647-680`) and the repository a hosted record seals (`packages/cli/src/chat/session-handoff.ts:253-274`); the hosted runner and its patch file (`packages/cli/src/chat/session-handoff-hosted.ts:165-276`, `:119-132`); the daemon's handoff drain, which no public command starts (`packages/cli/src/schedule-daemon.ts:262-299`).

</details>

## If something goes wrong

- `omega personal start` prints `omega personal start is not included in the public CLI. It needs a hosted Omega server (--server), which is part of the hosted Future AGI product, not included in the open-source packages.` and exits 1. [Self-hosting](../../deploy/self-hosting.md) lists the other commands the public CLI refuses.
- A tool call with no `approveTool` handler, when it needs approval, is refused, and the model reads why.
- An offloaded task stays `pending` in `/offload list` (marked `runner: none`): the public CLI does not start the schedule daemon that would run it (`omega worker --watch` drains `.omega/runs.json`, not the `/offload` queue). Run the task directly with `omega run --spec <file> --input "<task>"` or in a new session.
- [Running agents](../../help/troubleshooting/running-agents.md) for sandbox and tool errors.

## Related

<!-- cards -->
- [Built-in toolkit](../../integrations/tools/built-in-toolkit.md): every option of the personal tools.
- [Build an agent from a brief](build-an-agent-from-a-brief.md): `createPersonalAgentKit` builds a personal agent's spec from catalog connectors.
- [Browser](../../integrations/tools/browser.md): the governed browser tools in the personal browser group.
<!-- /cards -->
