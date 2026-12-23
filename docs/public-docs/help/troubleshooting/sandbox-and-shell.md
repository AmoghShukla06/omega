# Sandbox and shell
<!-- page: type=troubleshooting status=ready applies-to=sdk,cli -->

Errors from a sandbox and the shell tools, keyed by the message you see. Inside an agent run, each refusal below is not an exception: it is the `error` of a failed tool result, which the model reads and can act on.

## `Sandbox execution is disabled for this agent.`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts disabled -->
```text
Sandbox execution is disabled for this agent.
```

**Why.** The agent has no sandbox policy, so its tools run against a sandbox that refuses everything. File operations fail the same way, with `Sandbox file reads are disabled for this agent.` and its siblings for writes, listing and deletes.

**Fix.** Give the agent a `sandbox` policy, or pass `sandboxFactory` to the run:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-agent-sandbox.ts#L3-L28 -->
```ts
import { runAgent, tool } from "@omega/core";

export async function main(root: string) {
  const saveNote = tool({
    name: "save_note",
    description: "Save a note to a file in the workspace.",
    inputSchema: { path: "string", text: "string" },
    execute: async ({ path, text }: { path: string; text: string }, context) => {
      await context.sandbox.writeFile(path, text);
      return { saved: path };
    }
  });
  const result = await runAgent(
    {
      name: "Note taker",
      instructions: "Save the note the user gives you.",
      model: "openai:gpt-4o-mini",
      tools: [saveNote],
      sandbox: { mode: "local", root, inheritEnv: false } // (1)
    },
    "Save 'buy milk' to notes/shopping.txt."
  );
  return result.toolResults.map((call) =>
    call.ok ? `${call.name} ok` : `${call.name}: ${call.error}`
  );
}
```

<!-- annotations -->
1. Each tool resolves file paths and commands inside `root`.

**Related:** [Give an agent a sandbox](../../components/sandbox.md#give-an-agent-a-sandbox) · [`mode`](../../components/sandbox-options.md#mode)

<details><summary>Source</summary>

`NoopSandbox` throws on every call (`packages/core/src/sandbox.ts:639-667`), and it is what `createSandbox` builds for no policy (`packages/core/src/sandbox.ts:6603-6606`), the runtime's default sandbox factory (`packages/core/src/runtime.ts:2397-2401`).

</details>

## `Sandbox path escapes root: <path>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts escapes-root -->
```text
Sandbox path escapes root: ../outside.txt
```

**Why.** A file path, or a command's working directory, resolves outside the sandbox's `root`. The check runs before anything touches the disk.

**Fix.** Root the sandbox at the directory the agent works in, and use paths relative to it:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-root.ts#L3-L13 -->
```ts
import { LocalSandbox } from "@omega/core";

export async function main(projectDir: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root: projectDir, // (1)
    inheritEnv: false
  });
  await sandbox.writeFile("notes/todo.md", "- ship the docs\n"); // (2)
  return sandbox.readFile("notes/todo.md");
}
```

<!-- annotations -->
1. Every relative path resolves against this directory.
2. Lands at `<projectDir>/notes/todo.md`. `../outside.txt` is still refused.

**Related:** [`root`](../../components/sandbox-options.md#root) · [File tools and the shell do not share a boundary](../../components/sandbox.md#file-tools-and-the-shell-do-not-share-a-boundary)

<details><summary>Source</summary>

`resolveInsideRoot` (`packages/core/src/sandbox.ts:1759-1765`).

</details>

## `Sandbox path escapes root through symlink: <path>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts through-symlink -->
```text
Sandbox path escapes root through symlink: shared/notes.txt
```

**Why.** The path is inside the root as written, but a symlink on the way leads out of it. The sandbox compares the real paths of the root and the target, so a link cannot widen what a tool reaches.

**Fix.** Copy what the agent needs into the root, or choose a root that contains the link's target. Then check the path the way the sandbox will:

```text title="Not run by CI: it reads your file system"
realpath shared/notes.txt
```

**Related:** [`root`](../../components/sandbox-options.md#root) · [Sandbox failures](../../components/sandbox.md#how-it-behaves-under-failure)

<details><summary>Source</summary>

`assertCanonicalPathInsideRoot` (`packages/core/src/sandbox.ts:1782-1800`).

</details>

## `Sandbox command is denied by policy: <program>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts denied -->
```text
Sandbox command is denied by policy: rm
```

**Why.** A program on `commandDenylist` appears somewhere in the command. In `local` mode the shell-line guard reads every program a `bash -c` line starts, so `ls && rm notes.txt` is refused for its `rm`.

**Fix.** Ask the sandbox what it would refuse before you run a line, then change the line or the list:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/inspect-command.ts#L3-L12 -->
```ts
import { LocalSandbox, type SandboxRunCommand } from "@omega/core";

export async function main(root: string, line = "ls && rm notes.txt") {
  const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["rm"] });
  const command: SandboxRunCommand = { command: "bash", args: ["-lc", line] };
  const { refusal } = await sandbox.inspectCommand(command); // (1)
  if (refusal !== undefined) return `refused: ${refusal}`;
  const result = await sandbox.run(command);
  return `ran: exit ${result.exitCode}`;
}
```

<!-- annotations -->
1. Runs every check `run` makes and spawns nothing: here `refused: Sandbox command is denied by policy: rm`.

**Related:** [`commandDenylist`](../../components/sandbox-options.md#commandallowlist-and-commanddenylist) · [The shell-line guard](../../components/sandbox.md#the-shell-line-guard)

<details><summary>Source</summary>

The list check (`packages/core/src/sandbox.ts:6807-6829`) and the guard's refusal (`packages/core/src/sandbox.ts:1086-1090`).

</details>

## `Sandbox command is not in commandAllowlist: <program>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts not-in-allowlist -->
```text
Sandbox command is not in commandAllowlist: bash
```

**Why.** A non-empty allowlist admits only the programs it names: the program a tool spawns and every program its line starts. The `shell` tool spawns `bash`, so an allowlist without `bash` refuses every shell call, and one with `bash` must also name the programs the line runs. A line the guard cannot read program by program is refused under an allowlist; the message says why. A login shell (`bash -lc`, which the `shell` tool runs unless `loginShell: false`), a path-qualified program such as `./bin/git`, and a line that assigns `PATH`, `HOME` or `LD_PRELOAD` are refused too.

**Fix.** Keep specific programs out with a denylist instead:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-lists.ts#L3-L14 -->
```ts
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    commandDenylist: ["rm", "curl", "ssh"] // (1)
  });
  const result = await sandbox.run({ command: "bash", args: ["-lc", "node --version"] }); // (2)
  return { exitCode: result.exitCode, stdout: result.stdout.trim() };
}
```

<!-- annotations -->
1. Checked against every program the line starts.
2. Runs; `bash -lc "curl …"` is refused.

**Related:** [`commandAllowlist`](../../components/sandbox-options.md#commandallowlist-and-commanddenylist)

<details><summary>Source</summary>

`packages/core/src/sandbox.ts:6821-6828`.

</details>

## `Sandbox command-approval requires_approval (risk <level>): <line> — <reasons>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts requires-approval -->
```text
Sandbox command-approval requires_approval (risk high): rm -rf build — risk high exceeds auto-approve max moderate; risk factors: recursive_force_remove, recursive_remove
```

**Why.** `commandApproval` grades each line by risk, and every simple command inside it, and runs only what it grades `allowed`. The default runs up to `moderate`. A line graded `requires_approval` is refused unless the policy has a `commandApprover` that says yes.

**Fix.** Raise `autoApproveMaxRisk`. An `allow` rule does not lift a line past the risk check:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-approval.ts#L3-L13 -->
```ts
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    commandApproval: { autoApproveMaxRisk: "high" } // (1)
  });
  const result = await sandbox.run({ command: "rm", args: ["-rf", "build"] });
  return result.exitCode;
}
```

<!-- annotations -->
1. Runs `high` lines; `critical` ones stay refused.

For a line a person should decide, pass a `commandApprover` next to `commandApproval` ([`commandApproval`](../../components/sandbox-options.md#commandapproval)).

**Related:** [`commandApproval`](../../components/sandbox-options.md#commandapproval) · [Approvals](../../components/approvals-and-hitl.md)

<details><summary>Source</summary>

`createOmegaWorkerCommandApproval` (`packages/core/src/worker-command-approval.ts:605-650`) and the refusal (`packages/core/src/sandbox.ts:1861-1879`).

</details>

## `Sandbox anti-leak policy forbids <operation> of protected path: <path>`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts protected-path -->
```text
Sandbox anti-leak policy forbids read of protected path: .env
```

**Why.** The path is in `antiLeak.forbiddenPaths`, which refuses every operation on it. A `grep` or `find_files` over a folder that holds it still runs, leaves it out and names it in `protectedPathsSkipped`. A path in `readOnlyPaths` gives `… forbids write of read-only path: <path>` instead. When the message ends in `unknown, because the line names more paths or directories than can be checked`, part of the line was never checked: split it into shorter commands.

**Fix.** Keep the file protected, and pass the one value a command needs through `secretEnv`:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-secret-env.ts#L3-L16 -->
```ts
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    secretEnv: ["API_TOKEN"], // (1)
    antiLeak: { forbiddenPaths: [".env"] } // (2)
  });
  const check = 'test -n "$API_TOKEN" && echo "API_TOKEN is set"';
  const result = await sandbox.run({ command: "bash", args: ["-c", check] });
  return result.stdout.trim();
}
```

<!-- annotations -->
1. Copied from your environment even with `inheritEnv: false`.
2. `.env` stays refused to the file tools.

**Related:** [`forbiddenPaths`](../../components/sandbox-options.md#forbiddenpaths-and-readonlypaths) · [`secretEnv`](../../components/sandbox-options.md#env-inheritenv-and-secretenv)

<details><summary>Source</summary>

`assertPathAntiLeakAllowed` (`packages/core/src/sandbox.ts:1809-1845`).

</details>

## `terminal_exec runs one program with an argument list and does not evaluate shell syntax`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts shell-line -->
```text
terminal_exec runs one program with an argument list and does not evaluate shell syntax (this command uses a shell operator): "ls | wc -l". Put the program in `command` and each argument in `args`, or run the line with a shell tool.
```

**Why.** The model sent a whole shell line to `terminal_exec`, which runs one program with an argument list. By default it refuses a line that needs a shell, and tells the model how to recover.

**Fix.** Let `terminal_exec` run such lines with `bash -lc`, as the `shell` tool does. The call's `evidence.commandLine` is then `["bash", "-lc", "ls | wc -l"]`. To use zsh, or another bash, set `OMEGA_SHELL` to it, such as `OMEGA_SHELL=/bin/zsh`; your login shell (`SHELL`) is not read:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-shell-line.ts#L3-L18 -->
```ts
import { createFullAccessAgentToolkit, LocalSandbox, runAgent } from "@omega/core";

export async function main(root: string) {
  const { tools } = createFullAccessAgentToolkit({
    fullAccess: false,
    terminalExecShellLines: "shell" // (1)
  });
  return runAgent(
    { name: "Workspace helper", instructions: "Answer with the command's output.", model: "openai:gpt-4o-mini", tools },
    "How many entries does the workspace have? Use one shell line.",
    {
      sandboxFactory: () => new LocalSandbox({ mode: "local", root }),
      approveTool: (request) => ({ approved: request.toolName === "terminal_exec" }) // (2)
    }
  );
}
```

<!-- annotations -->
1. The line runs; approval gates grade it as the shell line it is.
2. `terminal_exec` asks for approval before it runs; this handler approves it and no other tool.

**Related:** [`terminalExecShellLines`](../../integrations/tools/built-in-toolkit.md#cwd-loginshell-allownetwork-and-terminalexecshelllines)

<details><summary>Source</summary>

`packages/core/src/personal-tools.ts:1333-1336` and the message (`packages/core/src/terminal-exec-command.ts:264-270`).

</details>

## A command comes back with `timedOut: true`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts timed-out -->
```text
timedOut: true
```

**Why.** The command ran past its limit and was killed; the sandbox does not throw. The limit is the shorter of the command's `timeoutMs` and the policy's, and 30 seconds in `local` mode when neither sets one.

**Fix.** Raise the policy's limit, then the command's:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-timeout.ts#L3-L13 -->
```ts
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({ mode: "local", root, timeoutMs: 10 * 60_000 }); // (1)
  const result = await sandbox.run({
    command: "node",
    args: ["-e", "setTimeout(() => {}, 500)"],
    timeoutMs: 5 * 60_000 // (2)
  });
  return `timedOut=${result.timedOut} limit=${result.timeoutMs}`;
}
```

<!-- annotations -->
1. The upper bound for every command of this sandbox.
2. The shorter limit wins, so this command gets 5 minutes.

**Related:** [`timeoutMs`](../../components/sandbox-options.md#timeoutms) · [Toolkit time limits](../../integrations/tools/built-in-toolkit.md#output-and-time-limits)

<details><summary>Source</summary>

`effectiveSandboxTimeout` (`packages/core/src/sandbox.ts:6298-6311`), called with the 30-second fallback in `local` mode (`packages/core/src/sandbox.ts:979`).

</details>

## `Sandbox shell confinement is required but unavailable, so the command was refused: <reason>`

**What you see** on a host without Landlock or Seatbelt, such as Windows or Linux with Landlock disabled (not re-run by CI: the reason depends on the host):

```text
Sandbox shell confinement is required but unavailable, so the command was refused: No supported OS confinement mechanism on platform "win32". Omega enforces kernel-level shell write confinement on macOS (seatbelt) and Linux (Landlock). Fix: use a Docker sandbox (`--sandbox docker`) or set `OMEGA_SHELL_CONFINEMENT=off` to allow unconfined execution.
```

**Why.** `confineShell: "required"` means "confine the command or do not run it", and the host lacks macOS Seatbelt or Linux 5.13+ Landlock, or (on Linux) the mount namespace Landlock needs beside it. The reason names what is missing.

**Fix.** Use `"auto"`, and read what is enforced before you rely on it; for isolation elsewhere, use a `docker` sandbox:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-confinement.ts#L3-L15 -->
```ts
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    confineShell: "auto" // (1)
  });
  const { shell } = sandbox.describeConfinement(); // (2)
  const result = await sandbox.run({ command: "node", args: ["--version"] });
  return { writeConfinement: shell.writeConfinement, mountNamespace: shell.mountNamespace?.enforced, exitCode: result.exitCode };
}
```

<!-- annotations -->
1. Confines what the host can hold: on Linux without the mount namespace, Landlock alone, which `"required"` refuses.
2. `shell.writeConfinement` says whether writes are enforced; on Linux, `shell.mountNamespace.enforced` whether the mount namespace is there too.

**Related:** [`confineShell`](../../components/sandbox-options.md#confineshell-extrawritablepaths-and-kernelreadableprotectedpaths) · [Kernel rules](../../components/sandbox.md#kernel-rules-what-no-spawned-program-can-do)

<details><summary>Source</summary>

`packages/core/src/sandbox-shell-confinement.ts:358-370`, `packages/core/src/sandbox-shell-confinement.ts:487-499`, and the check before spawning (`packages/core/src/sandbox.ts:1062-1065`).

</details>

## `listen EACCES` or `socket: permission denied` from a confined command on Linux

**What you see** under `confineShell: "auto"` on Linux where unprivileged user namespaces are restricted (Ubuntu 23.10+ by default), from a command that opens a Unix socket (not re-run by CI: it depends on the host):

```text
Error: listen EACCES: permission denied /tmp/omega-tmp-<id>/tsx-1000/12345.pipe
```

The tsx CLI prints that. `multiprocessing.Manager()`, `logger`, `docker`, the ssh-agent, tmux and git credential-cache clients, and a Unix socket server the command starts fail too.

**Why.** Without the mount namespace nothing hides the host's Unix sockets, and a host service behind one (the user's service manager, a container daemon) runs work outside the sandbox. So a confined command gets no Unix socket: `socket(AF_UNIX)` fails with EACCES. Stream socket pairs, `child_process.fork` and worker threads still work.

**Fix.** Run tsx as `node --import tsx <file>`. For the rest, allow unprivileged user namespaces (`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`) or use a `docker` sandbox.

<details><summary>Source</summary>

The filter (`packages/core/src/sandbox-linux-landlock.ts:58-92`) and where the sandbox asks for it (`packages/core/src/sandbox.ts:1156`).

</details>

## `npm ERR! code EPERM` for `<HOME>/.npm`, even after the tests passed

**What you see** from npm 9 in a confined command: `npm ERR! code EPERM`, `npm ERR! path <HOME>/.npm`, advice to run `sudo chown -R` on it, and exit status 255 (not re-run by CI; newer npm drops its log silently).

**Why.** Under `confineShell` a command may write only the root, `extraWritablePaths` and the sandbox's temp directory, and npm keeps its cache and logs in `$HOME/.npm`. Do not run that `sudo chown`: the kernel refuses the directory on purpose.

**Fix.** A `LocalSandbox` gives such a command `npm_config_cache=<temp directory>/npm-cache`, unless its environment names `npm_config_cache` or a writable root covers `$HOME/.npm`, and then `npm_config_update_notifier=false` unless its environment names it. Where you still see this, as with `tempDirectory: "shared"`, set `npm_config_cache` in `env` to a writable directory, or add the absolute `$HOME/.npm` path (`/Users/<you>/.npm`, not `~/.npm`) to `extraWritablePaths`.

**Related:** [`confineShell`](../../components/sandbox-options.md#confineshell-extrawritablepaths-and-kernelreadableprotectedpaths) · [`tempDirectory`](../../components/sandbox-options.md#tempdirectory)

<details><summary>Source</summary>

Where npm's cache goes (`packages/core/src/sandbox-npm-cache.ts:55-77`), and the call before spawning (`packages/core/src/sandbox.ts:1081-1082`).

</details>

## `Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: <reason>`

**What you see** on Ubuntu 24.04, which restricts unprivileged user namespaces by default (not re-run by CI; host-dependent):

```text
Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed /proc/self/uid_map: Operation not permitted; …); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces. Fix: use a docker sandbox with network: "none" (install Docker if it is missing), or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, or opt in to full network with network: "full".
```

**Why.** A `local` sandbox with `network: "none"` or `"egress"` refuses every command on a host that cannot hold the setting. Linux holds `"none"` only where unprivileged user namespaces are allowed, and does not enforce `"egress"`. File tools keep working.

**Fix.** Use a `docker` sandbox with `network: "none"`, or `network: "full"`. This is the `local` sandbox; for orchestration scripts see [Sandbox refusals](../../reference/orchestration-script-sandbox.md#sandbox-refusals). [`describeSandboxNetworkNoneHost()`](../../components/sandbox-options.md#image-and-network) answers before the first command, and `describeConfinement().network` carries the `reason` and `fix`:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-network.ts#L3-L13 -->
```ts
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({ mode: "local", root, network: "none" });
  const { network } = sandbox.describeConfinement(); // (1)
  if (network?.enforcement !== "enforced") {
    return { enforcement: network?.enforcement, reason: network?.reason, fix: network?.fix }; // (2)
  }
  const result = await sandbox.run({ command: "node", args: ["--version"] });
  return { enforcement: network.enforcement, exitCode: result.exitCode };
}
```

<!-- annotations -->
1. `enforced`, `refused` or `unrestricted`, with the mechanism and, when refused, the reason and the fix.
2. Every command would be refused; `fix` says what to change.

**Related:** [`image` and `network`](../../components/sandbox-options.md#image-and-network) · [Known issues](../known-issues.md#a-local-sandbox-cannot-hold-every-network-setting-on-every-host)

<details><summary>Source</summary>

The plan per host and the Linux probe (`packages/core/src/sandbox-network-confinement.ts:168-283`), the message (`packages/core/src/sandbox-network-confinement.ts:327-330`), the measured settings and the fix (`packages/core/src/sandbox-network-fix.ts:48-225`), and the check before spawning (`packages/core/src/sandbox.ts:1066-1069`).

</details>

## `Sandbox anti-leak policy detected command mutation of protected path: <path> (… reverted to its contents before the command)`

**What you see** when a command rewrites a read-only path that no kernel rule or read-only mount held, as on Linux:

```text
SandboxProtectedPathMutationError: Sandbox anti-leak policy detected command mutation of protected path: tests (the command ran and exited 0; reverted to its contents before the command)
```

**Why.** `antiLeak.readOnlyPaths` may be read and run but not written. Without shell confinement the sandbox cannot stop the write, so it copies the paths before each command and puts them back after it, once everything the command started has ended, then throws so the change cannot pass unnoticed. The error's `commandResult` holds what the command returned, and `reverted` is `true`.

**Fix.** Write somewhere else: the command's output, a file outside the read-only paths, or `$TMPDIR`. If the path must change, take it out of `readOnlyPaths`. To refuse the write before it happens, set `confineShell: "auto"` on macOS or use a `docker` sandbox. [commandMutationExemptPaths and commandMutationMetadataOnlyPaths](../../components/sandbox-options.md#commandmutationexemptpaths-and-commandmutationmetadataonlypaths) runs the case.

<details><summary>Source</summary>

The comparison and the restore (`packages/core/src/sandbox.ts:7155-7223`, `packages/core/src/sandbox-read-only-restore.ts:101-127`).

</details>

## `Sandbox anti-leak policy cannot confirm that every process the command started has ended, …`

**What you see** on Linux, from a command whose read-only paths are put back after it:

```text
SandboxProtectedPathMutationError: Sandbox anti-leak policy cannot confirm that every process the command started has ended, so one may still write protected path tests after its restore (the command ran and exited 0)
```

**Why.** Before the restore, a supervisor ends everything the command started. A process that kept forking outran it, or something killed the supervisor, so a process the command started may still write the path later. `reverted` is `false`.

**Fix.** Do not leave processes running past the command. Use `confineShell: "auto"` on Linux 6.12 or later (Landlock ABI 6), where the supervisor kills everything the command started at once, or a `docker` sandbox.

<details><summary>Source</summary>

The supervisor (`packages/core/src/sandbox-orphan-reap.ts:590-672`) and the check after the command (`packages/core/src/sandbox.ts:8158-8177`).

</details>

## A command's output has an `[omega sandbox: … omitted here …]` line

**What you see** in `stdout` or `stderr` of a command that printed more than `maxOutputBytes` (16 MiB unless set):

```text
[omega sandbox: 3853 bytes of stdout omitted here; kept the first 20 and the last 20 of 3893 bytes (maxOutputBytes 40)]
```

**Why.** A result keeps at most `maxOutputBytes` of each stream, the first half and the last half, so a command that prints without end cannot exhaust the agent's memory. The result has `truncated: true`, and `stdoutTotalBytes` and `stderrTotalBytes` say how much the command wrote.

**Fix.** Have the command write large output to a file and read the part you need, or raise `maxOutputBytes` on the policy or the command, up to 268,435,456. [maxOutputBytes](../../components/sandbox-options.md#maxoutputbytes) runs the case.

<details><summary>Source</summary>

The capture (`packages/core/src/sandbox-output-capture.ts:202-279`).

</details>

## `No remote sandbox provider "e2b" is registered`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts remote-mode -->
```text
No remote sandbox provider "e2b" is registered. Hosted providers come from @omega/sandbox-hosted-provider (registerHostedSandboxProviders()); registered now: none.
```

**Why.** A `remote` sandbox runs on a machine E2B or Daytona hosts, and core knows no vendor: the provider has to be registered first. `omega` does that at start-up. In your own code, nothing has registered `e2b` or `daytona`.

**Fix.** Call `registerHostedSandboxProviders()` from `@omega/sandbox-hosted-provider` once before the run, or use `local` or `docker`, or pass your own `Sandbox` through `sandboxFactory`:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-mode.ts#L3-L10 -->
```ts
import { createSandbox, type SandboxPolicy } from "@omega/core";

export function policies(root: string): Record<"local" | "docker", SandboxPolicy> {
  return {
    local: { mode: "local", root, inheritEnv: false }, // (1)
    docker: { mode: "docker", image: "node:22-bookworm-slim", root, network: "none" } // (2)
  };
}
```

<!-- annotations -->
1. Runs on this host, inside `root`.
2. Runs each command in a container of `image`, with `root` mounted.

**Related:** [Modes](../../components/sandbox.md#modes)

<details><summary>Source</summary>

`createSandbox` (`packages/core/src/sandbox.ts:6607-6628`).

</details>

## `Docker sandbox requires image and root.`

**What you see**

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/help/troubleshooting/hl2/sandbox/what-you-see.ts docker-policy -->
```text
Docker sandbox requires image and root.
```

**Why.** A `docker` policy lacks the image to run or the host directory to mount.

**Fix.** Set both, as the `docker` policy in the previous entry does. Then check that the Docker CLI answers on the host:

```text title="Not run by CI: it needs Docker on the host"
docker version
```

**Related:** [`image` and `network`](../../components/sandbox-options.md#image-and-network) · [DockerSandbox](../../components/sandbox.md#dockersandbox)

<details><summary>Source</summary>

`packages/core/src/sandbox.ts:6616-6619`.

</details>

## `SandboxError: Local workspace base must be a real non-symlink directory: /tmp`

**What you see** on macOS when `TMPDIR` is unset, for example under cron (not re-run by CI: the path depends on the host):

```text
SandboxError: Local workspace base must be a real non-symlink directory: /tmp
```

**Why.** The governed runtime creates each agent process's workspace under a base directory, `os.tmpdir()` by default, and refuses a base that is a symlink. On macOS `/tmp` is one. The first `start()` of an agent process rejects with code `invalid_workspace`.

**Fix.** Give the runtime a base resolved with `realpathSync`, or set `TMPDIR` to a real directory:

<!-- include: examples/docs/help/troubleshooting/hl2/sandbox/fix-workspace-base.ts#L3-L22 -->
```ts
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHarness } from "@omega/core";

export async function main(stateDir: string) {
  const workspaces = realpathSync(mkdtempSync(join(tmpdir(), "omega-workspaces-"))); // (1)
  const harness = await defineHarness({
    name: "desk",
    rootDir: stateDir,
    sandboxOptions: { baseDir: workspaces },
    sandbox: "local" // (2)
  }).start();
  try {
    const writer = harness.defineAgentProcess({ name: "writer", main: async () => "done" });
    const result = await writer.start();
    return result.record.status;
  } finally {
    await harness.stop();
  }
```

<!-- annotations -->
1. The real path, with every symlink resolved.
2. Each agent process gets a workspace under this directory.

**Related:** [`SandboxError`](../../reference/sdk/SandboxError.md) · [`HarnessOsSandboxOptions`](../../components/sandbox-options.md#harnessossandboxoptions)

<details><summary>Source</summary>

`resolveLocalWorkspaceBase` (`packages/core/src/harness-os/sandbox/local-workspace-ownership.ts:48-66`) and the default base (`packages/core/src/harness-os/sandbox/local-provider.ts:140`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - `LocalSandbox` confines shell writes on macOS (Seatbelt) and Linux 5.13+ (Landlock), and confines shell reads of secrets only on macOS Seatbelt or an active Linux mount namespace. [Details](../known-issues.md#localsandbox-confines-shell-writes-on-macos-and-linux-and-secret-reads-only-on-macos)
> - `LocalSandbox` gives a command only `PATH`, `HOME`, the temp-directory variables, `env` and `secretEnv`, so a tool that needs another variable fails unless you name it in `secretEnv` (or set `inheritEnv: true`).
> - Unless `tempDirectory` is `"shared"`, a command's `TMPDIR`, `TMP` and `TEMP` name a directory of the sandbox's own, which `dispose()` and process exit delete; under shell confinement it is the only temp directory a command may write. A program that keeps state under the host's `TMPDIR` needs `"shared"`. [Details](../../components/sandbox-options.md#tempdirectory)
> - A local sandbox holds `network: "egress"` on macOS only, and `"none"` on Linux only with unprivileged user namespaces; elsewhere it refuses its commands. [Details](../known-issues.md#a-local-sandbox-cannot-hold-every-network-setting-on-every-host)

## Related

<!-- cards -->
- [Sandbox](../../components/sandbox.md): modes, the shell-line guard and what each check covers.
- [Sandbox options](../../components/sandbox-options.md): every policy field, with its default and a tested example.
- [Built-in toolkit](../../integrations/tools/built-in-toolkit.md): the `shell` and `terminal_exec` tools and their limits.
- [Run commands in a sandbox](../../how-to/tools/run-commands-in-a-sandbox.md): a sandbox for an agent, step by step.
<!-- /cards -->
