# Sandbox options
<!-- page: type=reference status=ready applies-to=sdk -->

Every field of the sandbox policy types: what it does, its default, how it combines with the others, and a tested example of its effect. [Sandbox](sandbox.md) explains the model these fields configure.

## When to use

Read this page to look up an option. The use cases, each with a tested example, are on [Sandbox](sandbox.md#when-to-use).

## When not to use

[Sandbox](sandbox.md#when-not-to-use) names the cases where something else fits better, with a link to each alternative.

## SandboxPolicy

`SandboxPolicy` is the policy an agent spec carries in its `sandbox` field, and the base of every other policy on this page. `createSandbox(policy)` turns it into a sandbox. The runtime calls it for an agent that has no `sandboxFactory`.

<!-- fields: SandboxPolicy -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `mode` | `"none"` \| `"local"` \| `"docker"` \| `"remote"` | Yes | — | `none` gives a sandbox on which every file or command operation throws. `local` runs on the host, rooted at `root`. `docker` runs in a container and needs `image` and `root`. `remote` runs on a hosted machine and needs `provider` (`e2b` or `daytona` once `registerHostedSandboxProviders()` from `@omega/sandbox-hosted-provider` has run; the CLI does that for you). |
| `provider` | `string` | No | — | Which registered hosted provider runs a `remote` sandbox, such as `e2b` or `daytona`. Required in that mode and invalid in the others. |
| `egressAllowlist` | `string[]` | No | — | Hosts the sandbox may reach when `network` is `egress`: domain names or CIDR blocks, enforced by the hosted provider in `remote` mode and by the sandbox's proxy in `local` mode on macOS. Required and non-empty with `egress`; invalid with any other `network`. Locally an entry is a host name (`api.example.com`), a wildcard for the names under a domain (`*.example.com`), an IP address or a CIDR block; a name never admits a loopback, link-local (the cloud metadata endpoint included), unspecified or multicast address it resolves to unless an address entry admits that address too. |
| `image` | `string` | No | — | Container image for `docker` mode (the machine template or snapshot for `remote`). |
| `containerWorkspaceRoot` | `string` | No | — | Where `docker` mode mounts `root` inside the container, and the directory commands start in: a normalized absolute POSIX path below `/`. `/workspace` when unset. Valid only in `docker` mode. Executed-verifier snapshots stay mounted at their fixed `/app` target. |
| `root` | `string` | No | — | Workspace root on the host. File paths resolve inside it; `docker` mode mounts it into the container and requires it. `local` mode uses the current working directory when it is absent. A `remote` policy that sets it is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets a host folder). |
| `network` | `"none"` \| `"egress"` \| `"full"` | No | — | Network access. `full` and unset are unrestricted. `none` is no network: `--network none` in `docker`, the provider blocks it in `remote`, and in `local` mode the kernel refuses a command's every network connection, loopback included (macOS seatbelt; a new network namespace through `unshare` on Linux). `egress` means ONLY the hosts in `egressAllowlist`: `remote` enforces that through the provider; `local` on macOS sends commands through a proxy on 127.0.0.1 that admits only those hosts (`HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` name it) and the kernel refuses every other connection; `docker` refuses it because it cannot enforce an allow-list. Where a `local` host has no mechanism for the setting (Windows, Linux without unprivileged user namespaces, `egress` on Linux), `LocalSandbox.run` refuses every command rather than run it with the network (`describeConfinement().network` says which). |
| `dockerNetwork` | `string` | No | — | Docker-only named network to join instead of the default `bridge` network. It is off by default, and cannot be combined with `network: "none"` or `network: "egress"`. |
| `dockerSocket` | `"host"` | No | — | Docker-only opt-in access to the host Docker engine. `"host"` mounts `/var/run/docker.sock` and sets `DOCKER_HOST` inside the container. Every command then requires the normal sandbox approval gate or a `commandApprover`; without one it is refused before a container starts. |
| `timeoutMs` | `number` | No | — | Default per-command timeout in milliseconds, used when a command sets none. When unset: 30 000 in `local` mode, 60 000 in `docker` mode. |
| `env` | `Record<string, string>` | No | — | Variables set for every command. A command's own `env` wins over them. |
| `outputEncoding` | `"utf8"` \| `"cp437"` \| `"cp850"` \| `"windows-1252"` | No | — | Decodes local command output; by default UTF-8, and on Windows the console code page for output that is not UTF-8. |
| `inheritEnv` | `boolean` | No | — | Pass the whole host environment to commands. Off when unset, in `local` and `docker` mode alike: a local command then starts from `PATH`, `HOME` and the temp-directory variables, plus `env` and `secretEnv`, and a container gets only `env` and `secretEnv`. A `remote` policy that sets it, even to `false`, is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets the host's environment). |
| `secretEnv` | `string[]` | No | — | Names of host variables copied into every command, even when `inheritEnv` is `false`. A name the host does not set is skipped. A `remote` policy that sets it is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets the host's variables). |
| `commandAllowlist` | `string[]` | No | — | When non-empty, only these commands may run. A rule matches the command's full path or base name, `*` is a wildcard, and arguments are never matched. |
| `trustedCommandLines` | `string[]` | No | — | Exact shell command lines trusted by the operator. A matching line may contain constructs the allowlist cannot inspect (such as `bash -c`, `eval` or `$(...)`), but its visible programs still need to be in `commandAllowlist`. Lines are compared in the canonical form used in approval messages, for example `bash -lc 'npm run build'`. |
| `commandDenylist` | `string[]` | No | — | Commands that may never run, matched like `commandAllowlist`. The denylist is checked first. |
| `maxOutputBytes` | `number` | No | — | The most bytes of standard output, and separately of standard error, a command's result keeps: the first half and the last half, with a marker line where the rest was dropped, and `truncated: true` on the result. A command's own `maxOutputBytes` wins when it is smaller. A whole number from 1 to 268 435 456 (256 MiB); 16 777 216 (16 MiB) when unset. `local` and `docker` mode drop the bytes as they arrive, so memory stays bounded; `remote` mode cuts the result its provider returned. |

<!-- /fields -->

### mode

`mode` picks the sandbox class:

- `none` gives a `NoopSandbox`, on which every operation throws. With no policy at all, `createSandbox` returns one too, and `agent()` writes `{ mode: "none" }` into a spec that sets no sandbox.
- `local` gives a `LocalSandbox` on the host.
- `docker` gives a `DockerSandbox`, which needs `image` and `root`.
- `remote` gives a `RemoteSandbox` on a managed machine and needs `provider` (`e2b` or `daytona`). It may not set `inheritEnv`, `secretEnv` or `root` ([below](#env-inheritenv-and-secretenv)).

Change it from `none` only when the agent has tools that need files or commands.

<!-- include: examples/docs/components/sandbox/options/sandbox-policy/mode.ts#L3-L38 -->
```ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandbox, type SandboxPolicy } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-modes-"));
  const policies: [string, SandboxPolicy | undefined][] = [
    ["no policy", undefined],
    ["none", { mode: "none" }],
    ["local", { mode: "local", root }],
    ["docker, no image", { mode: "docker", root }],
    ["remote, no provider", { mode: "remote" }]
  ];
  const lines: string[] = [];
  try {
    for (const [label, policy] of policies) {
      let line: string;
      try {
        const sandbox = createSandbox(policy); // (1)
        const ls = await sandbox.run({ command: "ls" }).then(
          (result) => `ran ls, exit ${result.exitCode}`,
          (error: Error) => `run refused: ${error.message}` // (2)
        );
        line = `${label}: ${sandbox.mode} sandbox, ${ls}`;
      } catch (error) {
        line = `${label}: createSandbox threw: ${(error as Error).message}`; // (3)
      }
      lines.push(line);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. `createSandbox` returns the class for the mode, or throws for a policy it cannot build.
2. A `NoopSandbox` refuses at the first operation, not at construction.
3. A `docker` policy without `image` and a `remote` policy without a registered `provider` fail here, before any run.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-policy/mode.ts -->
```text
no policy: none sandbox, run refused: Sandbox execution is disabled for this agent.
none: none sandbox, run refused: Sandbox execution is disabled for this agent.
local: local sandbox, ran ls, exit 0
docker, no image: createSandbox threw: Docker sandbox requires image and root.
remote, no provider: createSandbox threw: Remote sandbox requires a provider (one of: none registered).
```

<details><summary>Source</summary>

`createSandbox` (`packages/core/src/sandbox.ts:6598-6628`) and the `mode` documentation (`packages/core/src/types.ts:1351-1357`).

</details>

### root

`root` is the workspace directory. The file tools resolve every path inside it and refuse one that leaves it, lexically (`..`, an absolute path elsewhere) or through a symlink. A command's `cwd` must resolve inside it too, and a command starts there. In `local` mode it defaults to the process's current directory, which is rarely what you want for an agent: set it to a directory that holds only what the agent may change. In `docker` mode it is required.

Docker mounts `root`, a directory on the host, into the container at `containerWorkspaceRoot` (`/workspace` when unset). A relative `root` resolves against the working directory. `omega run` resolves it against the spec file's folder instead, and creates it there when it is missing.

A `remote` policy may not set it: the machine has its own workspace ([below](#env-inheritenv-and-secretenv)).

<!-- include: examples/docs/components/sandbox/options/sandbox-policy/root.ts#L8-L35 -->
```ts
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-root-"));
  const elsewhere = await mkdtemp(join(tmpdir(), "omega-elsewhere-"));
  await symlink(elsewhere, join(root, "shortcut")); // a link inside the root that points out of it
  const sandbox = new LocalSandbox({ mode: "local", root });
  const attempts: [string, () => Promise<unknown>][] = [
    ["write src/app.ts", () => sandbox.writeFile("src/app.ts", "export {};\n")],
    ["read /etc/hosts", () => sandbox.readFile("/etc/hosts")],
    ["write ../x.txt", () => sandbox.writeFile("../x.txt", "x")],
    ["write shortcut/x.txt", () => sandbox.writeFile("shortcut/x.txt", "x")],
    ["run ls in ..", () => sandbox.run({ command: "ls", cwd: ".." })],
    ["run ls in src", () => sandbox.run({ command: "ls", cwd: "src" })]
  ];
  const lines: string[] = [];
  try {
    for (const [label, attempt] of attempts) {
      lines.push(await attempt().then(
        () => `${label}: ok`,
        (error: Error) => `${label}: ${error.message}`
      ));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-policy/root.ts -->
```text
write src/app.ts: ok
read /etc/hosts: Sandbox path escapes root: /etc/hosts
write ../x.txt: Sandbox path escapes root: ../x.txt
write shortcut/x.txt: Sandbox path escapes root through symlink: shortcut/x.txt
run ls in ..: Sandbox path escapes root: ..
run ls in src: ok
```

The root confines the file tools and the working directory only. What a spawned command can reach is set by `confineShell`, below.

<details><summary>Source</summary>

The root default (`packages/core/src/sandbox.ts:716-718`) and the lexical and realpath checks behind the messages above (`packages/core/src/sandbox.ts:1759-1800`).

</details>

### env, inheritEnv and secretEnv

These three decide which environment variables a command sees. In `local` mode they are built in this order: the base, then `env`, then `secretEnv`, then the command's own `env`, each overriding the one before.

- `inheritEnv` picks the base. It defaults to `false` in both modes. In `local` mode the base is then only `PATH`, `HOME`, `TMPDIR`, `TMP` and `TEMP` (plus `SystemRoot` and `WINDIR` on Windows), and `true` makes it the environment of your process without the provider credentials Omega knows, such as `OPENAI_API_KEY`; any other secret in it is passed on. In `docker` mode `true` passes the same variables to the container, except one that steers the Docker CLI or runs code (`DOCKER_*`, `PS1`, an exported bash function) when its value spans several lines. No value from the host appears in the `docker` command's arguments. To pass a provider credential, name it in `secretEnv`.
- `env` sets fixed values for every command.
- `secretEnv` names host variables to copy in even when `inheritEnv` is `false`. A name the host does not set is skipped. Because it comes after `env`, a host value wins over an `env` entry of the same name. In `docker` mode it is the other way round: `env` and the command's `env` win over any host value of the same name.

Keep the default for any agent that runs commands, and list in `secretEnv` exactly what those commands need. `inheritEnv: true` hands every other secret in your shell, such as a database password, to every command the model writes.

`inheritEnv`, `secretEnv` and `root` apply only to `local` and `docker` mode. A remote machine gets none of the host's environment, its variables or a host folder under any setting, so a `remote` policy that sets one of them is refused, naming the field:

- an agent spec fails validation at `$.sandbox.<field>`: `sandbox root applies only to mode 'local' or 'docker'; a remote machine never gets it.`;
- whatever its provider, the first operation that would reach the machine refuses the policy before the provider is asked for one: `Remote sandbox policy sets root, which applies only to mode 'local' or 'docker': a hosted machine has its own workspace, where every file path resolves, never a folder on the host. Remove root from the remote policy.` For `inheritEnv` and `secretEnv` the reason says to set the variables the machine needs in `env`.

Spec validation refuses only a field the policy holds itself, not one it inherits from its class or a base object; the first operation refuses such an inherited field too. One only `Object.prototype` holds is refused by neither. The refusal is the same for `e2b`, `daytona` and any other provider registered with `registerRemoteSandboxProvider`.

### antiLeak and commandApproval on a remote sandbox

A remote sandbox reads the line-level rules of `antiLeak` and `commandApproval` on the command text and applies them before any machine exists. A refused line creates no machine and sends nothing, and `onViolation` and `commandApprover` are called as they are for a `docker` sandbox. The checks run in this order: the program allow and deny lists, `antiLeak.forbiddenCommandTokens`, `antiLeak.forbiddenPaths` read as text, then `commandApproval` with `commandApprover`.

Each field a remote sandbox does not take from a local or docker policy has one of three outcomes:

| Outcome | Fields |
| --- | --- |
| Enforced on the command text before the machine | `antiLeak.forbiddenCommandTokens`, `antiLeak.forbiddenPaths` (paths matched as written, relative paths against a fixed virtual workspace; no file of the host is read), `antiLeak.onViolation`; `commandApproval.allow`, `deny`, `requireApprovalFor`, `autoApproveMaxRisk`, `defaultDecision`, `ask`, and `commandApprover` (a deny, a `requires_approval` line with no approver, or an approver that returns `false` refuses; with `ask: "approveTool"` and no approver, the run's approval gate decides the line, as for `docker`). |
| Refused when the sandbox is built | `antiLeak.forbiddenNames`, `antiLeak.readOnlyPaths`, `antiLeak.protectIgnoredPaths`, `antiLeak.commandMutationExemptPaths`, `antiLeak.commandMutationMetadataOnlyPaths`, `commandApproval.forgedToolCalls`, `confineShell`, `extraWritablePaths`, `kernelReadableProtectedPaths`, `confinedDeletePrograms`. Each is a protection the caller expects, so ignoring it would leave the sandbox weaker than the policy says. |
| Ignored, with one log line | `memory`, `cpus`, `tempDirectory`, `dockerExecutable`, `userNamespace`. They are local resource, placement and Docker user-mapping settings with no meaning on a remote machine. The sandbox builds and runs; one warning per field per sandbox (code `OMEGA_REMOTE_SANDBOX_FIELD_IGNORED`) names the field and not its value. |

A refusal names the field and does not show its value: `Remote sandbox policy sets antiLeak.readOnlyPaths, which a remote machine cannot enforce: ... Remove antiLeak.readOnlyPaths from the remote policy.` An empty list counts as not set. The text check is a guard on what the command line names, as for `docker`; it does not see what a script on the machine reads.

A remote sandbox's `inspectCommand` runs the same line checks as `run`, in `run`'s order, and creates no machine. It does not ask `commandApprover` or the run's approval gate at any point and does not call `onViolation`: a line the gate would be asked about comes back in `requiresApproval`.

<!-- include: examples/docs/components/sandbox/options/sandbox-policy/environment.ts#L8-L34 -->
```ts
const SHOW = 'echo "DEMO_TOKEN=${DEMO_TOKEN:-unset} REGION=${REGION:-unset}"';

export async function main() {
  process.env.DEMO_TOKEN = "demo-token"; // (1)
  const root = await mkdtemp(join(tmpdir(), "omega-env-"));
  const policies: [string, Omit<SandboxPolicy, "mode" | "root">][] = [
    ["inheritEnv unset", {}],
    ["inheritEnv: true", { inheritEnv: true }],
    ["+ secretEnv, env", { secretEnv: ["DEMO_TOKEN"], env: { REGION: "eu" } }]
  ];
  const lines: string[] = [];
  try {
    for (const [label, policy] of policies) {
      const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
      const result = await sandbox.run({ command: "bash", args: ["-c", SHOW] });
      lines.push(`${label.padEnd(18)} ${result.stdout.trim()}`);
    }
    const eu = new LocalSandbox({ mode: "local", root, env: { REGION: "eu" } });
    const override = { command: "bash", args: ["-c", SHOW], env: { REGION: "us" } }; // (2)
    const result = await eu.run(override);
    lines.push(`${"command env".padEnd(18)} ${result.stdout.trim()}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. A variable of the parent process, as a key in your shell would be.
2. The command's own `env` is applied last, so `REGION` is `us` for this command only.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-policy/environment.ts -->
```text
inheritEnv unset   DEMO_TOKEN=unset REGION=unset
inheritEnv: true   DEMO_TOKEN=demo-token REGION=unset
+ secretEnv, env   DEMO_TOKEN=demo-token REGION=eu
command env        DEMO_TOKEN=unset REGION=us
```

<details><summary>Source</summary>

`buildSandboxEnvironment` and the minimal base (`packages/core/src/sandbox.ts:7005-7041`); the Docker projection (`packages/core/src/sandbox.ts:7046-7071`). The `remote` refusals: the spec check (`packages/core/src/schema.ts:2391-2395`), the sandbox's (`packages/core/src/sandbox-remote.ts:204-224`, called at `packages/core/src/sandbox-remote.ts:102`) and the mapping helpers' (`packages/sandbox-hosted-provider/src/register.ts:76-95`, called at `packages/sandbox-hosted-provider/src/register.ts:34` and `packages/sandbox-hosted-provider/src/register.ts:47`).

</details>

### commandAllowlist and commandDenylist

Both lists name programs, not arguments. A rule matches a program's full path or its base name, exactly or with `*` as a wildcard (`mkfs*`). On macOS and Windows the match ignores case, because those filesystems do. The denylist is checked first, so a program on both lists is refused.

- `commandDenylist` refuses a program wherever a command runs it. In `local` mode that includes every program a `bash -c` line starts, and programs started through `env`, `xargs`, `sudo` or `find -exec` ([the shell-line guard](sandbox.md#the-shell-line-guard)). In `docker` mode the same guard runs before the container starts, and in `remote` mode before the command is sent.
- `commandAllowlist`, when non-empty, admits only the programs it lists, and it is checked through the same guard: the spawned program and every program the line starts must be on it. The built-in `shell` tool spawns `bash`, so an allowlist for shell calls names `bash` and the programs its lines run, and the tool must run `bash -c` (`loginShell: false`): a login shell reads profile files the guard does not see, so `-l`, `--login`, `-i`, `--rcfile` and `--init-file` are refused. Under an allowlist a line the guard cannot read program by program (`eval`, `source`, `$(…)`, a program name built at run time, wrappers nested deeper than the guard follows) is refused, and so are a shell the line starts, a shell that runs a script or a startup file, and a launcher such as `busybox` that runs the program its arguments name.
- **Names are resolved on a fixed `PATH`.** An unqualified name (`git`) matches its rule and runs from the `PATH` the sandbox sets: the policy's own `env.PATH` (every entry absolute), else the host `PATH` without relative entries, empty entries and directories inside `root`. A call's `env` may not set a different `PATH`, and a line may not assign `PATH`. A name with a directory in it (`./bin/git`, `/tmp/x/ls`) is not matched by its base name: it needs a rule that names that exact path (`"/usr/bin/git"`), or it must sit in one of the fixed `PATH` directories under a rule for its name. In `docker` mode the policy's `env.PATH` is held to the same rule as in `local` mode: every entry must be absolute and canonical (no empty entry, no relative entry, no `.` or `..`, no doubled or trailing slash), one bad entry refuses the whole `PATH`, and a `PATH` with nothing usable is refused. Without a policy `PATH`, the usual `/usr/bin`-style directories stand for the fixed one. An absolute policy `PATH` entry that lies inside `root` is accepted as written, because the policy names it, but it is a directory the sandbox's own commands can write: a program planted there is what its name runs, so keep the policy `PATH` outside `root`. (The host `PATH` is different: its entries inside `root` are dropped.)
- **Variables that run code are refused.** A line may not assign `LD_*`, `DYLD_*`, `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `PS0`–`PS4`, `PROMPT_COMMAND`, `HOME`, `ZDOTDIR` or `PATH` (as a prefix assignment, `export`, `declare`, `local`, `readonly`, `read`, `printf -v`, `unset` or an `env NAME=…` argument), and the environment may not set the code-running ones, nor `BASH_FUNC_*`, `BASH_LOADABLES_PATH`, `BASH_XTRACEFD`, `GLOBIGNORE`, `CDPATH`, `HISTFILE`, `IFS`, `MAILPATH`, `FIGNORE`, `EXECIGNORE`, `TIMEFORMAT`, `GIT_CONFIG_*`, `GIT_PAGER`, `NODE_OPTIONS`, `EDITOR` or `PAGER`. A call's or the policy's `env` value holding `$(…)` or a subscript with an expansion is refused, as bash evaluates it. A call's own `HOME` and `ZDOTDIR` are refused, and the policy's when a shell is the program.
- **Only a few builtins are free:** `:`, `true`, `false`, `cd`, `pwd`, `echo`, `shift`, `exit`, `return`, `wait`, `break` and `continue`, with literal arguments, as the line's own command. Any other builtin (`printf`, `test`, `[`, `read`, `export`, `unset`, `set`, `local`) can evaluate an argument as code (`${X@P}`, `test -v 'a[$(…)]'`, `PS4` with `set -x`), so it needs its own entry. A line with `${…@P}`, an array subscript holding an expansion, `[[ … -eq … ]]`, `test -v` or `(( name ))` is refused anyway. A builtin's name behind `env`, `xargs`, `timeout` or `find -exec` is a program lookup, not free, and the same checks below apply to it wherever bash could run it as a builtin: behind `command`, `builtin`, `time`, `env`, `exec`, `nohup`, `nice` and any combination, not only as the line's own command. Some builtins are refused even when listed, because naming them cannot make their operands safe: `let`, `eval`, `source`, `.`, `trap`, `enable` and `coproc`. The naming builtins (`export`, `declare`, `typeset`, `local`, `readonly`, `unset`, `read`, `mapfile`, `readarray`, `printf`, `getopts`, `test`, `[`, `alias`, `unalias`, `shopt`, `set`) are refused when an operand is decided only when the line runs, and `declare -n`, `local -n`, `typeset -n`, `declare -i` (and `typeset -i`, `local -i`), `printf -v`, `test -v` or `-R`, `wait -p`, `jobs -x`, `fc`, `coproc`, `compgen` and `complete` with `-C`, `-F` or `-W`, and any operand with a subscript that is not a plain integer, `@` or `*` (`unset 'a[x]'`, `read 'a[x]'`) are refused outright, because bash evaluates such a subscript or value as arithmetic and a name read from a file or a glob can hold `$(…)`. So are `${a[x]}`, `a[x]=1`, `${y:x}`, `${!x}` and `$[…]` with a name where a number belongs. `mapfile` and `readarray` refuse `-C <callback>` unless the callback is a plain program name that the allowlist lists (or a free builtin) and that does not itself run its operands (a wrapper, a shell, `eval`, a naming builtin). `getopts`, `mapfile`, `readarray`, `select`, `for NAME in` and `${NAME:=…}` count as assignments of `PATH` and the other variables above. `TEXTDOMAIN`, `TEXTDOMAINDIR`, `LANGUAGE`, `LOCPATH` and `NLSPATH`, and a `LANG` or `LC_*` value that is a path, are refused, because `$"…"` translation loads and expands catalogs from them. Every `[[ … ]]` test with `-eq`, `-ne`, `-lt`, `-le`, `-gt`, `-ge`, `-v` or `-R` is refused as a whole, because bash evaluates its operands as arithmetic.

**An allowlist that names an interpreter or an exec-capable tool confines nothing.** The guard reads the programs a line starts, not what those programs run. `git` (`-c alias.x=!cmd`, `core.fsmonitor`, `GIT_SSH_COMMAND`), `rg --pre`, `tar --to-command` and `--checkpoint-action`, `awk` (`system()`), `sed` (the `e` command), `find -exec`, `-execdir`, `-ok` and `-okdir`, `npm` and `pnpm` scripts, `node`, `python` and `perl` can each start any program. List them only when running arbitrary code is acceptable; confine with the kernel rules and `network` instead. Likewise, with `bash` allowed, a `/dev/tcp/HOST/PORT` redirect sends data without starting a program: restricting the network is the job of `network`, not of the allowlist.

**The allowlist is a guard on the command line, not a boundary on its own.** It is a security boundary only together with operating-system confinement: seatbelt on macOS, the container for `docker`, and the Linux mount-namespace work. Hold untrusted input to that confinement, not to the allowlist alone. On Linux a `local` sandbox has no operating-system confinement of shell commands today, so there the allowlist is the only guard while the Linux mount-namespace work is unproven; do not give it input you would not give the shell.

**Where the allowlist runs.** `LocalSandbox` (`run` and `inspectCommand`) and `DockerSandbox` (`run`, `inspectCommand`, and the verifier attempts it creates) run the full line guard before anything is spawned. The sandbox's own calls to the Docker CLI and its host probes use fixed arguments that carry no agent text, so they are outside the allowlist by design. A `remote` sandbox runs the same line guard on the command text before anything is sent, so every program a `sh -c` line starts meets `commandAllowlist` and `commandDenylist` there too; the remote machine stays its boundary. The `harness-os` sandbox providers (exec, services, browser sessions, managed sandboxes) have no `commandAllowlist`; they take their limits from the provider.

Use a denylist to keep specific programs out, and an allowlist to name every program a command may start, shells included.

<!-- include: examples/docs/components/sandbox/options/sandbox-policy/command-lists.ts#L8-L35 -->
```ts
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-lists-"));
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    commandAllowlist: ["node", "git", "rm"], // (1)
    commandDenylist: ["rm", "mkfs*"] // (2)
  });
  const commands: SandboxRunCommand[] = [
    { command: "node", args: ["--version"] },
    { command: "/usr/bin/git", args: ["status"] },
    { command: "bash", args: ["-lc", "node --version"] },
    { command: "/bin/rm", args: ["notes.txt"] },
    { command: "mkfs.ext4", args: ["/dev/sdb"] }
  ];
  const lines: string[] = [];
  try {
    for (const command of commands) {
      const { refusal } = await sandbox.inspectCommand(command);
      const shown = [command.command, ...(command.args ?? [])].join(" ");
      lines.push(`${shown.padEnd(24)} ${refusal ?? "allowed"}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. `rm` is on both lists: the denylist wins.
2. `mkfs*` also covers `mkfs.ext4`.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-policy/command-lists.ts -->
```text
node --version           allowed
/usr/bin/git status      allowed
bash -lc node --version  Sandbox command is not in commandAllowlist: bash
/bin/rm notes.txt        Sandbox command is denied by policy: /bin/rm
mkfs.ext4 /dev/sdb       Sandbox command is denied by policy: mkfs.ext4
```

<details><summary>Source</summary>

`assertSandboxCommandAllowed`, the allowlist check of every program the line starts (`assertEveryProgramAllowlisted`) and `commandRuleMatches` (`packages/core/src/sandbox.ts:6807-7003`).

</details>

`trustedCommandLines` lists exact command lines the operator trusts. A line that matches one, in the canonical form approval messages print (for example `bash -lc 'npm run build'`), may use constructs the allowlist cannot inspect, such as `bash -c`, `eval` or `$(...)`. Its visible programs must still be in `commandAllowlist`, and the denylist and the other command checks still apply. It is empty by default. Add a line only for a command you run on purpose that is refused because it cannot be checked program by program; any other spelling of that line is still refused.

### timeoutMs

`timeoutMs` is the limit for a command that sets none of its own. When both set one, the shorter wins. A command's own `0` turns the limit off, and so does a policy `0` for a command that sets none. When neither sets one, the limit is 30 seconds in `local` mode and 60 seconds in `docker` mode. A command that runs past its limit is killed and returns `timedOut: true`; the sandbox does not throw.

<!-- include: examples/docs/components/sandbox/options/sandbox-policy/timeout.ts#L8-L28 -->
```ts
const SLEEP = (ms: number) => ({ command: "node", args: ["-e", `setTimeout(() => {}, ${ms})`] });

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-timeout-"));
  const sandbox = new LocalSandbox({ mode: "local", root, timeoutMs: 1_000 }); // (1)
  const lines: string[] = [];
  try {
    const runs = [
      ["policy 1000 ms, sleeps 5 s", await sandbox.run(SLEEP(5_000))],
      ["own 300 ms, sleeps 5 s", await sandbox.run({ ...SLEEP(5_000), timeoutMs: 300 })], // (2)
      ["own 0, sleeps 1.5 s", await sandbox.run({ ...SLEEP(1_500), timeoutMs: 0 })] // (3)
    ] as const;
    for (const [label, result] of runs) {
      lines.push(`${label.padEnd(27)} timedOut=${result.timedOut} limit=${result.timeoutMs}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. The default limit for every command of this sandbox.
2. The command's own limit is shorter, so it applies.
3. `0` on the command turns the limit off, so the 1.5-second sleep outlives the policy's 1 second.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-policy/timeout.ts -->
```text
policy 1000 ms, sleeps 5 s  timedOut=true limit=1000
own 300 ms, sleeps 5 s      timedOut=true limit=300
own 0, sleeps 1.5 s         timedOut=false limit=0
```

<details><summary>Source</summary>

`effectiveSandboxTimeout` (`packages/core/src/sandbox.ts:6298-6311`) and its callers in the two sandboxes (`packages/core/src/sandbox.ts:979`, `packages/core/src/sandbox.ts:2222`).

</details>

### maxOutputBytes

`maxOutputBytes` bounds what a command's result keeps of each stream, standard output and standard error separately: 16 MiB (16,777,216 bytes) when unset, at most 256 MiB. Past it, the result keeps the first half and the last half, with one marker line between them. It also carries `truncated: true`, with `stdoutTotalBytes` and `stderrTotalBytes`, every byte the command wrote. Output that fits comes back byte for byte, with no `truncated`.

- A command's own `maxOutputBytes` wins when it is smaller. An agent spec's `sandbox` block can carry the policy's.
- A value that is not a whole number from 1 to 268,435,456 throws: from the policy when the sandbox is built, from a command when it runs.

- In `local` and `docker` mode the bytes are dropped as they arrive, so memory stays bounded whatever a command prints. Without the cap, 700 MB of output threw `RangeError: Invalid string length` inside the stream handler, an uncaught error that ended the agent's process.
- In `remote` mode the cap applies to the result the provider returned, the same way.
- `onStdoutChunk` and `onStderrChunk` still see every byte as it arrives.

`outputEncoding` (on the policy, a local or Docker policy, or one command) sets how command output is decoded: `utf8`, `cp437`, `cp850` or `windows-1252`. Unset, output is read as UTF-8, and on Windows a stream whose bytes are not valid UTF-8 is decoded with the console code page, which Omega asks for once per process. Set it when a Windows program writes a legacy code page that is also valid UTF-8 by chance. A command's own value wins over the policy's, and any other value throws when the sandbox is built or the command runs.

<!-- include: examples/docs/components/sandbox/options/sandbox-policy/max-output-bytes.ts#L8-L22 -->
```ts
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-output-"));
  const sandbox = new LocalSandbox({ mode: "local", root, maxOutputBytes: 40 }); // (1)
  try {
    const result = await sandbox.run({ command: "seq", args: ["1", "1000"] }); // 3,893 bytes
    const lines = [
      `truncated: ${result.truncated}, stdout total: ${result.stdoutTotalBytes} bytes`, // (2)
      ...result.stdout.split("\n").filter((line) => line !== "")
    ];
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. Keep at most 40 bytes of each stream: the first 20 and the last 20.
2. Set only when bytes were dropped.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-policy/max-output-bytes.ts -->
```text
truncated: true, stdout total: 3893 bytes
1
2
3
4
5
6
7
8
9
10
[omega sandbox: 3853 bytes of stdout omitted here; kept the first 20 and the last 20 of 3893 bytes (maxOutputBytes 40)]
96
997
998
999
1000
```

The cut is by bytes, not lines: the last 20 bytes begin inside `996`, so the line after the marker is `96`. The test asserts these lines.

<details><summary>Source</summary>

The field (`packages/core/src/types.ts:1441-1449`); the capture and the cap rule (`packages/core/src/sandbox-output-capture.ts:162-279`); the spawn that uses it (`packages/core/src/sandbox.ts:6352-6366`); the remote cut (`packages/core/src/sandbox-remote.ts:106-115`).

</details>

### image and network

`image` is read only in `docker` mode: the container image every command runs in, and it is required there.

`network` is enforced in every mode that runs commands, each in its own way:

| Mode | `"none"` | `"egress"` | `"full"` or unset |
| --- | --- | --- | --- |
| `docker` | `--network none` | refused when the sandbox is built | `bridge` |
| `remote` | For remote sandboxes, `none` requests provider-side network blocking and `egress` requests provider-side allowlisting using `egressAllowlist`; verify enforcement against the selected provider's documentation and your deployment configuration. | For remote sandboxes, `none` requests provider-side network blocking and `egress` requests provider-side allowlisting using `egressAllowlist`; verify enforcement against the selected provider's documentation and your deployment configuration. | unrestricted |
| `local` on macOS | the kernel refuses every connection (seatbelt) | only `egressAllowlist`, through a proxy | unrestricted |
| `local` on Linux | a network namespace of its own; refused where unprivileged user namespaces are restricted | a network namespace of its own with a proxy bridged in; refused where unprivileged user namespaces are restricted or `ip` is missing | unrestricted |
| `local` elsewhere | refused | refused | unrestricted |

This covers `LocalSandbox` only; the orchestration script child picks its own backend ([Sandbox refusals](../reference/orchestration-script-sandbox.md#sandbox-refusals)).

For a `local` sandbox, "refused" means `run` throws before it starts a command: `Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: <why>. Fix: <fix>.` The fix is one line. For `"none"` it names, in order: on Linux, the `sudo sysctl -w` command where a setting below restricts namespaces, or installing util-linux where `unshare` is missing; a docker sandbox with `"none"`; and the explicit opt-in to `network: "full"`. The file tools keep working, and `describeConfinement().network` carries the same `reason` and `fix`. A setting that cannot be held is not run with the network in any case.

- **`"none"` on macOS.** The command runs under a seatbelt profile with `(deny network-outbound)` and `(deny network-inbound)`, combined with the `confineShell` profile when there is one. Every connection is refused, loopback and Unix sockets included: a command can neither connect to a server, one it starts itself included, nor listen for a connection (`listen` fails with `EPERM`). Run such tests in Docker, whose `"none"` keeps a loopback interface.
- **`"none"` on Linux.** The command runs in a network namespace of its own (`unshare --user --map-current-user --net`, or `--map-root-user` where util-linux is older than 2.38), whose only interface is a loopback that is down; it has a PID namespace too, so the kernel ends what is left when the command's first process exits (not shown in a live namespace so far). A namespace does not cover Unix sockets on disk: the command can still connect to one its OS user can open, such as `/var/run/docker.sock`.
- **Where Linux restricts user namespaces.** A namespace needs unprivileged user namespaces, which Ubuntu 24.04 restricts by default; every command is then refused. The sandbox reads three settings, in order: `kernel.apparmor_restrict_unprivileged_userns` (`1` restricts), `kernel.unprivileged_userns_clone` (`0`, on Debian's older kernels) and `user.max_user_namespaces` (`0`). The reason names what `unshare` printed and the first setting that restricts. The fix gives the command that lifts it, such as `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, which lasts up to the next boot.
- **`"egress"` on Linux.** The command runs in a network namespace of its own (`unshare --user --map-root-user --net --pid --fork --kill-child`) under a small bridge that brings the namespace's loopback up, listens on `127.0.0.1:3128` there and forwards each connection over a descriptor (fd 3) the sandbox hands that command alone to its allowlisting proxy. There is no socket path, so another sandbox's command cannot reach this allowlist; the loopback is brought up by one `ip` call that holds exactly `CAP_NET_ADMIN` and nothing after it, and the bridge and the command then run under `setpriv` with no capabilities and no-new-privs set. The bridge is the namespace's first process and exits with the command's status (`128+signal` when the command died of a signal), so the kernel ends whatever the command left behind; its process group is also killed, as a second measure that can in principle name an unrelated group if the id was reused in the microseconds after the command exited. None of this has run in a live namespace: the tests stand in for `unshare`, `setpriv` and `ip`. The bridge, like every other step that holds a capability, starts with a fixed minimal environment (see the mount-namespace paragraph below), and the command still gets every variable of its own. The channel to the proxy has backpressure and holds at most 8 MiB per command, a peer that passes that is cut off, and it carries at most 128 concurrent connections: an `OPEN` past that is answered with a `CLOSE` and makes no connection, and an `OPEN` for an id that is still open ends the channel. A command name that begins with `-` is refused. Like `"none"`, this does not cover Unix sockets on disk: the command can still connect to one its OS user can open (`/var/run/docker.sock`, the systemd-resolved and D-Bus sockets, nscd, and the sockets under `/run/user/<uid>`), so a program that ignores the proxy variables reaches no network address, not every socket. Name resolution through the systemd-resolved (`io.systemd.Resolve`) and nscd sockets is a DNS exfiltration path: a command can put data in the names it resolves, and the host's resolver sends them to servers outside the allowlist. The Linux mount namespace below closes it where it is on, by covering those sockets; elsewhere it stays open. Commands get `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` (and the lower-case names) pointing at the bridge; the namespace has no other route, so a program that ignores them reaches nothing. It needs unprivileged user namespaces, iproute2's `ip` and util-linux's `setpriv`; where either is missing every command is refused, fail-closed, and the fix names the `sudo sysctl -w` command or the package, then `"none"`, a remote sandbox with an `egressAllowlist`, or `"full"`. Docker is not used for `"egress"`: it cannot enforce an allow-list. This path has unit and simulated-namespace tests; a live namespace run needs a host that allows user namespaces.
- **Linux mount namespace.** With `confineShell` set to `"auto"` (the default is `"off"`) and unprivileged user namespaces allowed, a Linux command also runs in a mount namespace of its own. `"required"` does not enable it on Linux: shell confinement has no Linux mechanism, so a sandbox set to `"required"` refuses every command there before this namespace is considered; only `"auto"` reaches it. Each existing path in `antiLeak.forbiddenPaths` and `readOnlyPaths` is bound read-only before the command starts, so a write fails instead of landing. The folders above a hidden path are held in place: a command can write in them, but it cannot rename or remove them, and moving a file into or out of one copies it. A folder of your own that you cannot enter is covered whole, with the stores below it; where it holds the workspace, the command is refused and the error gives the `chmod` that opens it. A command is also refused when the folder that held a store has gone since an earlier command of the same process; start again after you move one yourself. The home credential stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`) and these sockets are covered, so `cat` of a credential file sees nothing and `connect()` to a socket fails: `/run/docker.sock`, `/var/run/docker.sock`, `/run/systemd/resolve/io.systemd.Resolve`, `/var/run/nscd/socket` and the D-Bus system bus socket, and, found when the command is spawned from the host's environment and the command's own, each one realpath'd and skipped (and listed in the report's `skipped`) when absent: `$XDG_RUNTIME_DIR/systemd/private` (`systemd-run --user` starts a process outside the network namespace through it), the session bus `$XDG_RUNTIME_DIR/bus`, rootless docker `$XDG_RUNTIME_DIR/docker.sock`, podman `$XDG_RUNTIME_DIR/podman/podman.sock`, the gpg agent's sockets `$XDG_RUNTIME_DIR/gnupg/S.*`, and the socket `$SSH_AUTH_SOCK` names, wherever it is. `$XDG_RUNTIME_DIR` is `/run/user/<uid>` when no environment sets it. Beyond those names, every Unix socket found under `/run`, `/var/run` and `/tmp` when the command is spawned is covered too (a census by file type, not a name list: pulse, wayland, the desktop keyring and `snapd` included; the workspace's own sockets are left out, and a directory your user cannot list is named in `skipped`). Each socket is realpath'd and planned once (`/var/run/docker.sock` and `/run/docker.sock` are one mount), `/dev/null` is bound over it with no read-only remount (it would not stop writes to a device), and before the command starts the setup checks that each one is `/dev/null`'s character device and that `connect()` to it fails; a socket that still answers, or a socket path or parent that is a symlink by then, stops the command with exit status 125. A socket in `/run/dbus` or `/run/user/<uid>/gnupg` (a directory owned by the socket's owner, with no symlink on the way) is hidden by an empty read-only tmpfs over that directory instead of a bind over the socket, so a socket the host re-creates there while a command runs stays hidden. Where the bind over another socket fails, a socket in `/run/dbus` is hidden the same way; no directory outside those two is ever covered with a tmpfs (not `/`, `/run`, `/var/run`, `/tmp`, `/dev`, `/home`, `/run/user/<uid>` or a home directory). Supplementary groups: where `newuidmap` and `newgidmap` are installed and `/etc/subuid` and `/etc/subgid` have an entry for the user, the command runs with its supplementary groups cleared (`setpriv --clear-groups`). Without those helpers, an agent user in a group that owns a group-writable host socket (for example `docker`) runs confined commands under `confineShell` `"auto"` with `groupIsolation` `"exposed-groups"`, and a one-time warning says so: a socket reachable through the user's groups can be reached by a command if the host re-creates it during that command, for example a docker daemon restart. While such a command runs, the host watches the directory of each of those sockets (inotify, through `fs.watch`) and, when one of them is created, moved in, removed or has its attributes changed, kills the command and everything in its PID namespace with `SIGKILL`; the result then carries `confinementKill: "hidden-socket-recreated"` and a non-zero exit code, and a command whose watch cannot be set up is refused. `confineShell: "required"` stays fail closed: such a user is refused (`groupIsolation` `"refused-groups"`). Mount confinement hides filesystem sockets only. With network "full" the command shares the host network namespace and can reach abstract unix sockets; network "none" and "egress" add a network namespace. Under `network: "full"` a command is refused when the host's abstract socket table names a container runtime (docker, containerd, podman, buildkit, crio); the reason names no socket. The systemd, logind, networkd, multipathd and iscsiadm abstract sockets stay reachable under `"full"`: those daemons see the caller's own uid. OPEN: any other socket, outside `/run`, `/var/run` and `/tmp` (for example Docker Desktop's, Colima's or Rancher Desktop's socket in the home directory), stays reachable; a socket a host daemon creates while the command runs, in a directory the census did not cover with a tmpfs, is not hidden; and a directory under those roots that your user cannot list is not searched. What stays open: a socket owned by the confined user's own uid, in a directory that is not one of those, that the host re-creates while a command runs can be reached by that command. That includes a rootless Docker or Podman socket in `$XDG_RUNTIME_DIR` (`docker.sock`, `podman/podman.sock`): it is hidden when the command starts, but a restart of that daemon while the command runs makes it reachable again, and with it the user's containers. A `/dev/null` bind over any other socket hides it only when the command starts: when the host unlinks that socket (a daemon restart), the kernel drops the bind, and the socket the host makes again is the one the command sees. For a socket the host's root or another user owns, the command reaches the re-created socket only when its mode lets the user write it: a write permission that comes from one of the user's groups is refused under `"required"` and watched under `"auto"` (above), but a world-writable socket (mode `o+w`, such as systemd-resolved's or snapd's) outside those two directories is reachable again once the host re-creates it. `describeConfinement().shell.mountNamespace` lists each socket's `socketMechanisms` entry (`tmpfs-parent`, `bind` or `refused`) and `groupIsolation` (`helpers`, `refused-groups`, `exposed-groups` or `no-risky-groups`). The census also fails closed: when it stops at its 100,000-entry limit, or cannot list a directory that a command could still reach a socket in, the command is refused and the error names the directory. A command that is the first process of its PID namespace ignores a `SIGTERM` it has no handler for, so a timeout or cancel ends it with `SIGKILL` after the grace period, and a process it leaves running in the background (a session supervisor, a dev server) ends with it. Where the host's `/proc` has locked overmounts (LXC with lxcfs, some container runtimes), the fresh `/proc` cannot be mounted: the probe then reports the mount namespace as unavailable, with the reason. The command is root inside a user namespace, which owns the mount namespace, so the mounts are not locked against it; what stops it is that it is exec'd through `setpriv --no-new-privs --inh-caps=-all --bounding-set=-all`, which leaves its effective and permitted sets empty (no `CAP_SYS_ADMIN`), so `umount`, `mount -o remount` and `unshare -m` fail, and a nested user namespace gets locked copies of the mounts. Before the command starts, the setup compares each path's device and inode with the plan's and reads `/proc/self/mountinfo` to confirm the mount is read-only; any mismatch, and any failed mount, stops the command with exit status 125. A path that does not exist when the command starts is left to the put-back after the command, and a path that holds the workspace is skipped. Every mount-namespace command also gets a PID namespace whose first process is the command, and a fresh `/proc` for it: when the command returns the kernel ends everything it started, and `/proc/<pid>/root` of a host process cannot lead back to the host's mounts. `describeConfinement().shell.mountNamespace` reports `enforced: false` and the reason where the namespace cannot be made. This is covered by unit tests and tests with stand-in `mount` and `setpriv` programs; the live tests are skipped where the host forbids unprivileged user namespaces (Ubuntu 24.04 by default), so it has not been proven on a real kernel, including how the kernel's locked mount flags behave for a command that starts its own namespace. Some changes reach every Linux sandbox, whatever `confineShell` is, and are not opt-in: a command name that begins with `-` is refused on every platform (`local`, `docker` and `remote`); and a Linux `"egress"` command runs through the hardened wrapper, which exits `128+signal` when the command died of a signal, caps its channel at 8 MiB and 128 connections, and starts with a fixed minimal environment, `PATH=/usr/sbin:/usr/bin:/sbin:/bin` and `LANG=C` (kept because `sh` and util-linux look their helpers up through `PATH` and print through `LANG`) and nothing else: the command's own environment travels in one variable, not in an argument, and a `sh` that runs after every capability is dropped restores it exactly, so a variable such as `LD_PRELOAD` or `NODE_OPTIONS` reaches the command but no program that holds a capability. The wrapper does not need `/usr/bin/env` on the host; a variable name a shell cannot hold, or an environment over 96 KiB, is refused with a fixed message.
- **`"egress"` on macOS.** The sandbox starts a proxy on `127.0.0.1` with its first command and closes it on `dispose()`. Commands get `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` (and the lower-case names) pointing at it, and no `NO_PROXY`; the kernel refuses every other connection, and every `listen`. A client that reads those variables, such as curl, pip, npm or git, reaches the allowlisted hosts; a program that ignores them, such as Node's `fetch`, reaches nothing. A host the list does not admit gets `403` with `egress refused by the Omega sandbox: <host> is not in egressAllowlist`.
- **`egressAllowlist` locally.** An entry is a host name (`api.example.com`), a wildcard for the names under a domain (`*.example.com`, not `example.com` itself), an IP address or a CIDR block. When the sandbox is built, an empty or whitespace entry is ignored (an agent spec's validation refuses one at `$.sandbox.egressAllowlist`); any other entry throws, and so does `"egress"` without a list. Do not set `egressAllowlist` with any other `network`.
- **Which hosts a list admits.** A name is admitted by a name or wildcard entry, or when it resolves to an address an IP or CIDR entry admits. A name reaches no loopback, link-local (the cloud metadata endpoint included), unspecified or multicast address unless an address entry admits that address too.

<!-- include: examples/docs/components/sandbox/options/sandbox-policy/network.ts#L10-L40 -->
```ts
export async function main() {
  const server = createServer((_request, response) => response.end("hello"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}/`;
  const root = await mkdtemp(join(tmpdir(), "omega-network-"));
  const get = { command: "curl", args: ["-s", "-o", "/dev/null", "-w", "%{http_code}", url] }; // (1)
  const policies: [string, Partial<LocalSandboxPolicy>][] = [
    ["full", { network: "full" }],
    ["none", { network: "none" }], // (2)
    ["egress, allowed", { network: "egress", egressAllowlist: ["127.0.0.1"], egressAllowedPorts: [80, 443, port] }], // (3)
    ["egress, not allowed", { network: "egress", egressAllowlist: ["api.example.com"], egressAllowedPorts: [80, 443, port] }]
  ];
  const lines: string[] = [];
  try {
    for (const [label, policy] of policies) {
      const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
      const outcome = await sandbox.run(get).then(
        (result) => `HTTP ${result.stdout} (curl exit ${result.exitCode})`,
        (error: Error) => `refused: ${error.message}` // (4)
      );
      lines.push(`${label.padEnd(20)} ${outcome}`);
      await sandbox.dispose(); // (5)
    }
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. curl reads `HTTP_PROXY`, so under `"egress"` its request goes through the sandbox's proxy.
2. The kernel refuses the connection: curl exits 7 and prints `000`.
3. A server on `127.0.0.1` is admitted only by an address entry; a name that resolves to it is not enough.
4. Where the host cannot hold the setting, `run` throws instead of running the command.
5. Deletes the sandbox's temp directory and closes its proxy.

The printed lines depend on the host. On macOS:

```text title="Example output on macOS (yours will differ on other hosts)"
full                 HTTP 200 (curl exit 0)
none                 HTTP 000 (curl exit 7)
egress, allowed      HTTP 200 (curl exit 0)
egress, not allowed  HTTP 403 (curl exit 0)
```

On Linux, `none` prints `HTTP 000 (curl exit 7)` where user namespaces are allowed and a `refused:` line where they are not, and both `egress` lines are `refused:` where they are not; where they are allowed, the allowed line is `HTTP 200` and the other `HTTP 403`, as on macOS. The test asserts each host's lines.

**Before the first command.** `describeSandboxNetworkNoneHost()` says whether a local sandbox holds `"none"` on this host, without building a sandbox. It uses the same probe a local sandbox does (on Linux, `unshare … true` once per process). Where a local sandbox cannot hold it, it asks Docker (`docker version`, then `docker info`'s security options, once per process, 5 seconds at most each) and reports `backend`:

- `local`: a local sandbox holds it.
- `docker`: a local sandbox cannot, Docker answers, and a docker sandbox with `"none"` (Docker's `--network none`) holds it.
- `refused`: neither, so a local sandbox with `"none"` refuses every shell command. `fix` says what to change.

A Docker daemon with user-namespace remapping (`userns-remap`, which `docker info` lists as `name=userns`) counts as `refused`, not `docker`. It maps the container's user to another host user, which cannot write the sandbox's owner-only root. `docker` then says `usable: false`, with the reason `this Docker daemon remaps user namespaces, so the container cannot write its owner-only root` (`SANDBOX_DOCKER_USERNS_REMAP_REASON`), and `fix` says to turn off the daemon's `userns-remap` first. A rootless daemon (`docker info` lists `name=rootless`) counts as `refused` too, as a precaution pending a measurement: whether its user mapping lets the container write the owner-only root has not been measured. `docker` then says `usable: false` and `rootless: true`, with the reason `Omega does not use a rootless Docker daemon for this sandbox, because its user mapping is not yet measured to write the owner-only root` (`SANDBOX_DOCKER_ROOTLESS_REASON`), and `fix` says to switch to a rootful Docker daemon first. Where `docker info` does not answer with a list, a daemon that answers `docker version` counts as usable, as before.

`sandboxPolicyForNetworkNoneHost(policy, report)` turns a local `"none"` policy into that docker policy when `backend` is `docker`. It keeps the root, mounted in the container at `/workspace`, and the timeout, environment and command lists. The image is `node:22-bookworm` (it has `node`, `python3` and `git`) unless you pass `image`. Pull it before the first command (`docker pull node:22-bookworm`); otherwise that command's `docker create` pulls it inside the command's start budget (its timeout, 60 seconds at most). Any other policy or report is returned unmodified, so nothing turns the network on.

On macOS the check is one file test. The personal-agent templates make the same choice: `createPersonalAgentKit()` and `createAgentSpecFromBuilderTemplate("personal-operator")` return the docker sandbox where `backend` is `docker`, and the local one otherwise; neither has full network. The builder's first-run proof marks that local sandbox's `sandbox-posture` item `blocked` where this host refuses it ([Build an agent from a brief](../how-to/agents/build-an-agent-from-a-brief.md#templates-and-the-host)). Each takes the report as `networkNoneHost`; unset, it asks this host. `getAgentBuilderTemplate(id)` returns the template as declared.

<!-- include: examples/docs/components/sandbox/options/sandbox-policy/network-none-host.ts#L3-L16 -->
```ts
import {
  describeSandboxNetworkNoneHost,
  sandboxPolicyForNetworkNoneHost,
  type SandboxNetworkNoneHostInput,
  type SandboxPolicy
} from "@omega/core";

export function main(host: SandboxNetworkNoneHostInput = {}) {
  const local: SandboxPolicy = { mode: "local", root: ".omega/workspace", network: "none", commandAllowlist: ["node", "python3"] };
  const report = describeSandboxNetworkNoneHost(host); // (1)
  const policy = sandboxPolicyForNetworkNoneHost(local, report); // (2)
  console.log(report.summary); // (3)
  return { backend: report.backend, mode: policy.mode, image: policy.image, network: policy.network, fix: report.fix };
}
```

<!-- annotations -->
1. `host` holds test seams for the probes. Unset, this host is asked.
2. A docker policy only when `backend` is `docker`; the same local policy otherwise.
3. One line, for example `network "none": a local sandbox enforces it on this host (macos-seatbelt)`.

The test runs it on this host and on a simulated Ubuntu 24.04 with and without Docker. `omega init` makes the same choice for the default project and a personal brief ([Project structure](../get-started/project-structure.md#sandbox-modes)). In `omega chat`, `/sandbox --json` and `/permissions --json` carry the report as `networkNone`. A first launch prints one `Sandbox:` line where the workspace's project asks for network "none" (or a local "egress") and this host cannot hold it, and `omega doctor sandbox` prints the detail ([Approvals and safety](../chat/approvals-and-safety.md#the-sandbox)).

<details><summary>Source</summary>

The field documentation (`packages/core/src/types.ts:1383-1395`); the plan per host, the Linux probe and the seatbelt rules (`packages/core/src/sandbox-network-confinement.ts:168-299`); the measured settings and the fix (`packages/core/src/sandbox-network-fix.ts:48-225`); the host report and the docker policy (`packages/core/src/sandbox-network-host.ts:229-304`), Docker's probe and its `userns-remap` and rootless checks (`packages/core/src/sandbox-network-host.ts:154-209`); the personal-agent templates (`packages/core/src/builder.ts:550-559`, `packages/core/src/connectors.ts:1225-1229`); where `run` refuses, starts the proxy and wraps the command (`packages/core/src/sandbox.ts:1066-1069`, `packages/core/src/sandbox.ts:1109-1178`); the allowlist (`packages/core/src/sandbox-egress-allowlist.ts:39-138`) and the proxy (`packages/core/src/sandbox-egress-proxy.ts:119-183`); `dockerNetworkMode` (`packages/core/src/sandbox.ts:7073-7075`).

</details>

`dockerNetwork` (`docker` mode only) joins the container to a named Docker network instead of the default `bridge`, for example to reach a database container on a Compose network. It is unset by default, and a policy that sets it with `network: "none"` or `"egress"` is refused. `dockerSocket: "host"` (`docker` mode only) mounts `/var/run/docker.sock` and sets `DOCKER_HOST` in the container, which gives commands the host's Docker engine. Every command then needs the sandbox approval gate or a `commandApprover`; without one it is refused before a container starts. Leave it unset unless the agent must build or run containers.

## LocalSandboxPolicy

`LocalSandboxPolicy` is `SandboxPolicy` plus eight fields intended for a sandbox you build in code: pass `new LocalSandbox(policy)` from `sandboxFactory`. The portable agent-spec schema does not declare these fields and its JSON schema rejects them. An in-process `AgentSpec` can still carry them: without a `sandboxFactory`, the runtime calls `createSandbox(agent.sandbox)`, which passes the spec's `sandbox` block to `LocalSandbox` whole. That is not a portable spec contract. A workflow drops them, because a tool node's `config.sandbox` and `metadata.toolSandbox` are normalized to the portable fields; use `sandboxFactory` there.

<!-- fields: LocalSandboxPolicy -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `mode` | `"none"` \| `"local"` \| `"docker"` \| `"remote"` | Yes | — | `none` gives a sandbox on which every file or command operation throws. `local` runs on the host, rooted at `root`. `docker` runs in a container and needs `image` and `root`. `remote` runs on a hosted machine and needs `provider` (`e2b` or `daytona` once `registerHostedSandboxProviders()` from `@omega/sandbox-hosted-provider` has run; the CLI does that for you). |
| `provider` | `string` | No | — | Which registered hosted provider runs a `remote` sandbox, such as `e2b` or `daytona`. Required in that mode and invalid in the others. |
| `egressAllowlist` | `string[]` | No | — | Hosts the sandbox may reach when `network` is `egress`: domain names or CIDR blocks, enforced by the hosted provider in `remote` mode and by the sandbox's proxy in `local` mode on macOS. Required and non-empty with `egress`; invalid with any other `network`. Locally an entry is a host name (`api.example.com`), a wildcard for the names under a domain (`*.example.com`), an IP address or a CIDR block; a name never admits a loopback, link-local (the cloud metadata endpoint included), unspecified or multicast address it resolves to unless an address entry admits that address too. |
| `image` | `string` | No | — | Container image for `docker` mode (the machine template or snapshot for `remote`). |
| `containerWorkspaceRoot` | `string` | No | — | Where `docker` mode mounts `root` inside the container, and the directory commands start in: a normalized absolute POSIX path below `/`. `/workspace` when unset. Valid only in `docker` mode. Executed-verifier snapshots stay mounted at their fixed `/app` target. |
| `root` | `string` | No | — | Workspace root on the host. File paths resolve inside it; `docker` mode mounts it into the container and requires it. `local` mode uses the current working directory when it is absent. A `remote` policy that sets it is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets a host folder). |
| `network` | `"none"` \| `"egress"` \| `"full"` | No | — | Network access. `full` and unset are unrestricted. `none` is no network: `--network none` in `docker`, the provider blocks it in `remote`, and in `local` mode the kernel refuses a command's every network connection, loopback included (macOS seatbelt; a new network namespace through `unshare` on Linux). `egress` means ONLY the hosts in `egressAllowlist`: `remote` enforces that through the provider; `local` on macOS sends commands through a proxy on 127.0.0.1 that admits only those hosts (`HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` name it) and the kernel refuses every other connection; `docker` refuses it because it cannot enforce an allow-list. Where a `local` host has no mechanism for the setting (Windows, Linux without unprivileged user namespaces, `egress` on Linux), `LocalSandbox.run` refuses every command rather than run it with the network (`describeConfinement().network` says which). |
| `dockerNetwork` | `string` | No | — | Docker-only named network to join instead of the default `bridge` network. It is off by default, and cannot be combined with `network: "none"` or `network: "egress"`. |
| `dockerSocket` | `"host"` | No | — | Docker-only opt-in access to the host Docker engine. `"host"` mounts `/var/run/docker.sock` and sets `DOCKER_HOST` inside the container. Every command then requires the normal sandbox approval gate or a `commandApprover`; without one it is refused before a container starts. |
| `timeoutMs` | `number` | No | — | Default per-command timeout in milliseconds, used when a command sets none. When unset: 30 000 in `local` mode, 60 000 in `docker` mode. |
| `env` | `Record<string, string>` | No | — | Variables set for every command. A command's own `env` wins over them. |
| `outputEncoding` | `"utf8"` \| `"cp437"` \| `"cp850"` \| `"windows-1252"` | No | — | Decodes local command output; by default UTF-8, and on Windows the console code page for output that is not UTF-8. |
| `inheritEnv` | `boolean` | No | — | Pass the whole host environment to commands. Off when unset, in `local` and `docker` mode alike: a local command then starts from `PATH`, `HOME` and the temp-directory variables, plus `env` and `secretEnv`, and a container gets only `env` and `secretEnv`. A `remote` policy that sets it, even to `false`, is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets the host's environment). |
| `secretEnv` | `string[]` | No | — | Names of host variables copied into every command, even when `inheritEnv` is `false`. A name the host does not set is skipped. A `remote` policy that sets it is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets the host's variables). |
| `commandAllowlist` | `string[]` | No | — | When non-empty, only these commands may run. A rule matches the command's full path or base name, `*` is a wildcard, and arguments are never matched. |
| `trustedCommandLines` | `string[]` | No | — | Exact shell command lines trusted by the operator. A matching line may contain constructs the allowlist cannot inspect (such as `bash -c`, `eval` or `$(...)`), but its visible programs still need to be in `commandAllowlist`. Lines are compared in the canonical form used in approval messages, for example `bash -lc 'npm run build'`. |
| `commandDenylist` | `string[]` | No | — | Commands that may never run, matched like `commandAllowlist`. The denylist is checked first. |
| `maxOutputBytes` | `number` | No | — | The most bytes of standard output, and separately of standard error, a command's result keeps: the first half and the last half, with a marker line where the rest was dropped, and `truncated: true` on the result. A command's own `maxOutputBytes` wins when it is smaller. A whole number from 1 to 268 435 456 (256 MiB); 16 777 216 (16 MiB) when unset. `local` and `docker` mode drop the bytes as they arrive, so memory stays bounded; `remote` mode cuts the result its provider returned. |
| `unattended` | `boolean` | No | `false` | `true` when nobody approves this sandbox's commands one by one. A local sandbox reads it on Linux under `confineShell: "auto"` where the host cannot make the mount namespace that hides its Unix sockets: a confined command then cannot open a Unix socket, and one that fails on it says so on stderr. Without it, it can. |
| `antiLeak` | [`SandboxAntiLeakPolicy`](#sandboxantileakpolicy) | No | — | Protected paths and command tokens for this sandbox: paths that may never be touched, paths that may be read but not written, and tokens that deny a command. Off when absent. |
| `egressAllowedPorts` | `number[]` | No | — | — |
| `commandApproval` | [`OmegaWorkerCommandApprovalPolicy`](#omegaworkercommandapprovalpolicy) | No | — | Optional risk-graded command approval enforced before execution (opt-in; default off). When set, each command is graded by `createOmegaWorkerCommandApproval`, every simple command of a `bash -c` line included, and its deny and require-approval rules also meet every program the line starts (`sh -c 'git push'` and `env git push` meet `git push`). `denied` is blocked before it runs, on top of the allow/deny lists; `requires_approval` goes to `LocalSandboxPolicy.commandApprover`, and is blocked when there is none, unless the policy sets `ask: "approveTool"`: then the run's approval gate (`approveTool`) is asked, when a tool call of a run with one runs the command. |
| `commandApprover` | `(approval, context) => …` | No | — | Asked about every command `commandApproval` grades `requires_approval`, before it runs. Return true to run it, false to refuse it. Never asked about a `denied` command, nor by `inspectCommand`; without it, `requires_approval` is refused (or, with `commandApproval.ask: "approveTool"`, decided by the runtime's approval gate). `context.command` is the whole line that runs on `true` (the approval keeps 4,000 bytes: `commandTruncated`). |
| `confineShell` | `"off"` \| `"auto"` \| `"required"` | No | `"off"` | Operating-system confinement for commands started by `run()`: `"off"`, `"auto"` (confine where the host supports it) or `"required"` (refuse to run a command when confinement is unavailable). |
| `extraWritablePaths` | `string[]` | No | — | Absolute paths a confined command may also write to, besides the root and the temp directory, such as a toolchain cache, or `/tmp` for a program that names it. Ignored when `confineShell` is `"off"` or confinement is inactive. |
| `extraReadOnlyPaths` | `string[]` | No | — | Absolute directories outside `root` that read-only sandbox operations (`readFile`, `readFileBytes`) may read (for example, OS temp scratch directories). Writes, deletes, moves, and shell working directories stay confined to `root`, and the `antiLeak` rules and canonical symlink containment still apply to every read. |
| `kernelReadableProtectedPaths` | `string[]` | No | — | Protected secret paths that a confined command may read (writes stay denied), for a toolchain that must read a credentials file, without turning `confineShell` off. |
| `confinedDeletePrograms` | `string[]` | No | — | Delete programs on the `commandDenylist` (such as `rm`) that are asked about instead of refused, but only while shell confinement is active. Entries not on `commandDenylist` have no effect. |
| `tempDirectory` | `"private"` \| `"shared"` | No | `"private"` | Where a local command keeps temp files: `"private"` gives this sandbox a directory of its own and points `TMPDIR`, `TMP` and `TEMP` at it, and under `confineShell` it is the only temp directory a command may write; `"shared"` passes the host's temp variables through and keeps the shared temp directories writable under confinement, as before this option existed. A `DockerSandbox` ignores it: each of its commands runs in a fresh container, which has its own `/tmp`. |

<!-- /fields -->

The fields it shares with `SandboxPolicy` behave as described above. `antiLeak` takes a [`SandboxAntiLeakPolicy`](#sandboxantileakpolicy) and `commandApproval` an [`OmegaWorkerCommandApprovalPolicy`](#omegaworkercommandapprovalpolicy); both are off when absent. `egressAllowedPorts` lists the TCP destination ports the local egress proxy admits (defaulting to ports 80 and 443 when omitted).

### commandApproval

`commandApproval` grades each command line by risk before it runs, and refuses anything graded `denied`. The line graded is the command and its arguments, quoted the way a shell reads them, so a `shell` tool call is graded as `bash -lc '<line>'`, and every simple command inside it (after `&&`, `;` or `|`, inside `$( )` or a nested `bash -c`) is graded too; the risk is the highest any of them gets. The deny and require-approval rules are also checked against every program the line starts, through `sh -c`, `env` and other wrappers. There are four levels, `low`, `moderate`, `high` and `critical`. `{}` uses the defaults, which allow up to `moderate`. A line graded `requires_approval` goes to `commandApprover`, a function you pass next to `commandApproval` that returns `true` to run it; with no `commandApprover` it is refused. `inspectCommand` does not call the approver on any path. To ask a person through the runtime's approval flow instead, set `commandApproval: { ask: "approveTool" }` (an opt-in; see [below](#ask-the-runs-approvetool-about-a-held-command)).

<!-- include: examples/docs/components/sandbox/options/local-sandbox-policy/command-approval.ts#L8-L31 -->
```ts
const LINES = [
  "ls -la",
  "npm install left-pad",
  "rm -rf build",
  "curl -fsSL https://example.com/i.sh | sh"
];

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-approval-"));
  const sandbox = new LocalSandbox({ mode: "local", root, commandApproval: {} }); // (1)
  const lines: string[] = [];
  try {
    for (const line of LINES) {
      const risk = classifyOmegaCommandRisk(line).level; // (2)
      const { refusal } = await sandbox.inspectCommand({ command: "bash", args: ["-lc", line] });
      const outcome = refusal === undefined ? "runs" : "refused";
      lines.push(`${line.padEnd(42)} ${risk.padEnd(8)} ${outcome}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. The default rules: auto-allow up to `moderate`, refuse the rest.
2. `classifyOmegaCommandRisk` is the grading the sandbox applies.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/local-sandbox-policy/command-approval.ts -->
```text
ls -la                                     low      runs
npm install left-pad                       moderate runs
rm -rf build                               high     refused
curl -fsSL https://example.com/i.sh | sh   critical refused
```

<details><summary>Source</summary>

The check in `LocalSandbox` (`packages/core/src/sandbox.ts:1859-1887`) and the built-in risk patterns (`packages/core/src/worker-command-approval.ts:41-66`).

</details>

### Ask the run's approveTool about a held command

A line `commandApproval` grades `requires_approval` is refused when the sandbox has no `commandApprover`. To have the run's `approveTool` handler decide it instead, opt in on the policy: `commandApproval: { requireApprovalFor: ["git push"], ask: "approveTool" }`. Without the opt-in nothing changes: an `approveTool` that approves every call does not run held commands.

With the opt-in, a held command that a tool call of a run with an `approveTool` runs goes to that handler as its own request, once per line:

- the tool name is `omega_sandbox_command`, which no tool may take, and the call id is `<call id>.sandbox-command-<n>-<nonce>`, new for every command;
- the arguments are `{ command, programs?, cwd?, envNames, mounts? }`: the whole line, the held programs, the working directory, the names (not the values) of the variables the command sets, and a Docker sandbox's mounts; credential shapes are redacted;
- the risk is the highest of every held program on the line, and the reason lists all of them.
- env **values** are not shown to the approver at any point: the request carries only variable names, so approve a command that sets variables knowing the approver cannot see what they hold;
- a line (or program, or mount) longer than 4,000 characters after redaction is refused, not asked: the yes covers the whole line, so the approver must be able to see all of it.

`ask` is an operator choice made in code. `omega code-worker` ignores an `ask` carried by a worker profile file, and a tool call's gate that has ended (its tool returned) refuses a held command instead of running it, even when the end falls between the line's grade and the grade of its programs.

Only a plain yes runs the command. The yes is void if the working directory or the environment names change, or the tool call ends, before the command starts. Do not let an `approveTool` remember, always-allow or session-grant this tool name: each request is one command. A direct `sandbox.run`, a run without `approveTool`, a nested run's own work and a command still running after its tool call ended have no gate and are refused. An explicit `commandApprover` still decides, and `omega code-worker` does not opt in, in any mode. Inside a gate, `inspectCommand` reports `requiresApproval` for such a line.

### confineShell, extraWritablePaths and kernelReadableProtectedPaths

`confineShell` asks the host kernel to confine the commands the sandbox spawns. The only mechanism is macOS seatbelt (`/usr/bin/sandbox-exec`).

- `"off"` (the default) attempts nothing, and the report says the shell is unconfined.
- `"auto"` confines where the host has the mechanism, and otherwise runs the command and reports `unenforced`.
- `"required"` confines or refuses: `run` throws before spawning when there is no mechanism.

Under confinement a command can write only to the root, to `extraWritablePaths`, to the sandbox's own temp directory ([tempDirectory](#tempdirectory)) and to a `TMPDIR` the policy's `env` sets. The host's shared temp directories, the OS temp directory, `/tmp` and `/var/tmp`, are writable only with `tempDirectory: "shared"`. The [kernel rules](sandbox.md#kernel-rules-what-no-spawned-program-can-do) derived from `antiLeak.forbiddenPaths`, `antiLeak.readOnlyPaths` and `commandDenylist` apply too. Its reads are not confined, except for secret protected paths.

- `extraWritablePaths` admits more absolute paths for writing, such as a package-manager cache. Each one is listed in the report's `writableRoots`, so the claim widens in the open. It has no effect while confinement is inactive.
- `kernelReadableProtectedPaths` names secret protected paths whose contents the kernel should let a command read, writes still denied. Use it for a toolchain that must read a custom credentials file, short of turning confinement off. An entry that is not a secret protected path is ignored: `.env` and `secrets` are readable already, and so is a secret git tracks.
- `extraReadOnlyPaths` lists absolute directories outside the root that `readFile` and `readFileBytes` may also read, such as an OS temp scratch directory a tool wrote an image into. The default is none. Writes, deletes, moves and a command's working directory stay inside the root, and the `antiLeak` rules and symlink containment still apply to each read. A relative or empty entry is ignored, and a read outside the root and these directories throws `Sandbox path escapes root`. A remote sandbox refuses the field.
- `unattended: true` says that nobody approves this sandbox's commands one by one. The default is `false`. It matters only on Linux under `confineShell: "auto"`, on a host that cannot make the [mount namespace](#image-and-network) (Ubuntu 23.10 and later by default): there a confined command can open any Unix socket its user can, such as the container daemon's or the user's service manager's, and those services run work outside the sandbox. Set it for a service or a job that runs what a model wrote. A command then cannot open a Unix socket: `docker`, ssh-agent clients and the tsx CLI fail with `EACCES`, and a line on stderr says why. Leave it out where a person approves each command. `describeConfinement()` reports `unixSockets`: `"open"` or `"blocked"`. A Docker or remote sandbox does not read it.

- [BEHAVIOUR] Two sandboxes whose roots are under the OS temp directory, as `mkdtemp(join(tmpdir(), …))` puts them, cannot write into each other's roots or temp directories: the shared temp tree is not writable.
- [BEHAVIOUR] A command that writes `/tmp/notes.txt` itself fails with `Operation not permitted`, and so does macOS's `mktemp` without `-p "$TMPDIR"` or a template, which uses the per-user temp directory rather than `TMPDIR`. Use `"$TMPDIR"` (`mktemp -p "$TMPDIR"`), admit `/tmp` with `extraWritablePaths`, or set `tempDirectory: "shared"` to admit the shared directories again, with what other processes leave there.
- [BEHAVIOUR] npm keeps its cache and logs in `$HOME/.npm`, which a confined command cannot write. With the private temp directory, a command gets `npm_config_cache=<temp directory>/npm-cache` instead, unless its environment names `npm_config_cache` or a writable root covers `$HOME/.npm`; an `.npmrc` `cache=` line does not count, since npm ranks the variable above it. It then also gets `npm_config_update_notifier=false`, unless its environment names that variable. No write path is added. The cache starts empty in each temp directory; to keep npm's own, add the absolute `$HOME/.npm` path (`/Users/<you>/.npm`, not `~/.npm`) to `extraWritablePaths`.

Use `"required"` where an unconfined run is worse than no run.

<!-- include: examples/docs/components/sandbox/options/local-sandbox-policy/confine-shell.ts#L8-L41 -->
```ts
export async function main(extraWritable = join(tmpdir(), "omega-cache")) {
  const root = await mkdtemp(join(tmpdir(), "omega-confined-"));
  await mkdir(join(root, ".ssh"));
  await writeFile(join(root, ".ssh/id_ed25519"), "PRIVATE KEY");
  await writeFile(join(root, "creds"), "SERVICE KEY");
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    confineShell: "auto", // (1)
    extraWritablePaths: [extraWritable], // (2)
    kernelReadableProtectedPaths: ["creds"], // (3)
    antiLeak: { forbiddenPaths: [".ssh", "creds"] }
  });
  // The file names are built at run time, so only the kernel, not the text guard, can see them.
  const read = (file: string) => sandbox.run({
    command: "node",
    args: ["-e", `process.stdout.write(require('fs').readFileSync(${file}, 'utf8'))`]
  });
  try {
    const report = sandbox.describeConfinement().shell;
    const ssh = await read("'.ss' + 'h/id_ed25519'");
    const creds = await read("'cre' + 'ds'");
    const lines = [
      `mechanism: ${report.mechanism}, shell writes: ${report.writeConfinement}`,
      `extra writable path admitted: ${report.writableRoots.some((p) => p.endsWith("cache"))}`,
      `read .ssh/id_ed25519: ${ssh.exitCode === 0 ? ssh.stdout : "refused by the kernel"}`,
      `read creds: ${creds.exitCode === 0 ? creds.stdout : "refused by the kernel"}`
    ];
    for (const line of lines) console.log(line);
    return { lines, report };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. Confine where the host has a mechanism; run unconfined elsewhere and say so.
2. One more directory a confined command may write.
3. `creds` stays protected from writes, but a command may read it.

The printed lines depend on the host. On macOS:

```text title="Example output on macOS (yours will differ on other hosts)"
mechanism: macos-seatbelt, shell writes: enforced
extra writable path admitted: true
read .ssh/id_ed25519: refused by the kernel
read creds: SERVICE KEY
```

On Linux the mechanism is `none`, shell writes are `unenforced`, and both reads succeed. The test asserts each host's lines, and on macOS that a write outside the root fails while the path is not in `extraWritablePaths`.

<details><summary>Source</summary>

The modes and the mechanism (`packages/core/src/sandbox-shell-confinement.ts:64-70`, `packages/core/src/sandbox-shell-confinement.ts:430-509`); the scratch directories, shared or the sandbox's own (`packages/core/src/sandbox-shell-confinement.ts:405-419`, `packages/core/src/sandbox.ts:762-774`); the field documentation (`packages/core/src/sandbox.ts:542-580`); npm's cache (`packages/core/src/sandbox-npm-cache.ts:55-77`, `packages/core/src/sandbox.ts:1081-1082`).

</details>

### confinedDeletePrograms

`confinedDeletePrograms` names denylisted delete programs, such as `rm`, that are asked about instead of refused, and only while shell confinement is active. `inspectCommand` then reports a line that runs one as `confined_file_delete` in `unresolved`, and `run` does not refuse it.

Under confinement a delete reaches only what a confined command may write (the workspace, `extraWritablePaths` and the temp directory), and `.git` is protected from it only when `antiLeak` lists `.git` in `readOnlyPaths` or `forbiddenPaths`, as the example does. Untracked or uncommitted files it deletes cannot be restored, which is why a gate must ask every time. Without active confinement the list is ignored and the denylist refuses the program. An entry that is not on `commandDenylist` has no effect.

<!-- include: examples/docs/components/sandbox/options/local-sandbox-policy/confined-delete.ts#L8-L30 -->
```ts
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-delete-"));
  await writeFile(join(root, "build.log"), "old\n");
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    confineShell: "auto",
    commandDenylist: ["rm"],
    confinedDeletePrograms: ["rm"], // (1)
    antiLeak: { readOnlyPaths: [".git"] } // (2)
  });
  try {
    const command = { command: "bash", args: ["-lc", "rm build.log"] };
    const inspection = await sandbox.inspectCommand(command);
    const line = inspection.refusal !== undefined
      ? `refused: ${inspection.refusal}`
      : `asks first: ${inspection.unresolved.map((item) => item.factor).join(", ")}`; // (3)
    console.log(line);
    return { line, confined: sandbox.describeConfinement().shell.writeConfinement === "enforced" };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. `rm` stays on the denylist; this only changes what happens while the shell is confined.
2. `.git` is protected only because `antiLeak` lists it: without that entry, a confined delete can remove the repository's history.
3. A confined line comes back unresolved, for a gate to ask about; an unconfined one is refused.

The test asserts `asks first: confined_file_delete` where the shell is confined and `refused: Sandbox command is denied by policy: rm` elsewhere.

<details><summary>Source</summary>

The field (`packages/core/src/sandbox.ts:581-591`) and where the sandbox decides to ask (`packages/core/src/sandbox.ts:956-963`, `packages/core/src/sandbox.ts:6807-6819`).

</details>

### tempDirectory

`tempDirectory` decides where a command's temp files go. `"private"`, the default, gives the sandbox a directory of its own the first time one of its commands needs it: `omega-tmp-XXXXXX` in the OS temp directory, mode `0700`. The private temp directory is created under the OS temp directory, so it sits inside the root when the OS temp directory is under the root. `TMPDIR`, `TMP` and `TEMP` then point at it for every command, and under shell confinement it is the only temp directory a command may write. Calling `dispose()` deletes it, and so does the process when it exits.

`"shared"` passes your process's `TMPDIR`, `TMP` and `TEMP` through and keeps the shared temp directories writable under confinement, as before this option existed. Set `tempDirectory: "shared"` to keep the old behaviour.

Keep the default wherever two agents, or the members of a team working in parallel, run commands at the same time on one machine. With one temp directory, two programs that use the same file name there read and replace one file. Examples are a script that writes `$TMPDIR/out.json` and a tool that keeps a cache or lock file under `os.tmpdir()`. In the LAB benchmark runs, concurrent rollouts wrote the same document dumps there, and one smoke run left 28 files behind. Unique names from `mktemp -p "$TMPDIR"` or Python's `tempfile.mkstemp` do not collide.

- [BEHAVIOUR] The default is `"private"`; before this release it was `"shared"` ([upgrading](../help/upgrading.md)). A command's `TMPDIR`, `TMP` and `TEMP` name the sandbox's own directory, with `inheritEnv: true` too. Your process's `TMPDIR` still decides where that directory is made. Both `TMP` and `TEMP` are set on every platform, so a command on macOS or Linux sees two variables it usually did not have.
- [BEHAVIOUR] A variable that `env`, `secretEnv` or the command's own `env` sets keeps that value. A portable agent spec, whose schema does not declare `tempDirectory`, keeps the host's temp directory by setting the three variables in its `sandbox` block's `env`.
- [BEHAVIOUR] The directory is made by the first command, or by the first `inspectCommand`, which sees the same environment. The file tools do not make it.
- [BEHAVIOUR] Each sandbox has its own directory, so a host that builds a new sandbox for every run gives every run a new `$TMPDIR`. Return the same sandbox from `sandboxFactory` to keep one directory across runs.
- [BEHAVIOUR] Calling `dispose()` deletes the directory, read-only subdirectories included, and does not throw in any case. A directory it cannot delete is listed in `describeTempDirectory().leftovers`, and the next `dispose()` tries again. The sandbox stays usable, and its next command gets a new directory. A command still running loses its directory, so dispose a sandbox after its commands finish.
- [BEHAVIOUR] Disposal deletes what a later step still needs. The runtime disposes a local sandbox it built from the spec when the run ends, so by default a second `runtime.run` does not see the first one's temp files. A workflow tool node with `disposeSandboxAfterRun: true` deletes its directory when the node ends, so a temp path it hands to the next node is gone. Use `"shared"` for those; a workflow normalizes a tool node's sandbox to the portable fields, so set it through the runtime's `sandboxFactory`.
- [BEHAVIOUR] When the process exits (a normal end, `process.exit()` or an uncaught error), it deletes every directory still held. So a sandbox nobody disposed leaves nothing behind, and before exit a host that does not dispose holds one directory per sandbox. A process that ends without that `exit` event, such as on a signal it does not handle, leaves them for the OS to clear. Calling `releaseSandboxTempDirectories()` first avoids that, as the repository's test setup does after each test file.
- [BEHAVIOUR] A program a command starts in the background loses its temp directory when the sandbox is disposed or your process exits. Give a program that must outlive the sandbox its own `TMPDIR` in the command's `env`, or use `"shared"`.
- [BEHAVIOUR] On Linux, a command keeps the host's temp variables when it gets no `XDG_RUNTIME_DIR` and its user has no `/run/user/<uid>`, as in containers, CI, cron and `sudo -u` without a login session. There, rootless podman keeps its runtime directory, pause process and container state under `TMPDIR`. The report's `withheld` field says so. To keep the private directory, set `XDG_RUNTIME_DIR` in `env` to the one the user's other podman commands get.
- On Linux, if `XDG_RUNTIME_DIR` is unset or empty and the user-runtime-directory check fails, the private-temp override is skipped and the command's existing temp-variable values are left as they are.
- [BEHAVIOUR] Other programs that keep per-user state under `TMPDIR` start fresh in a private one. Without `XDG_RUNTIME_DIR`, the Emacs server puts its socket there, so `emacsclient` cannot find it. Caches such as Node's compile cache and Jest's start cold. Set `TMPDIR` in `env` for such a program, or use `"shared"`.
- [BEHAVIOUR] A wrapper that gives each command a `/tmp` of its own (a mount namespace per command) hides a directory the sandbox made in the parent's `/tmp`. So `TMPDIR` names a path the command cannot see. Use `"shared"` under such a wrapper: it already keeps the commands apart.
- [BEHAVIOUR] When the directory cannot be made, a command gets the host's temp variables, as with `"shared"`. The report's `creationError` says why, and the next command tries again. Under shell confinement such a command still cannot write the shared temp directories.
- [BEHAVIOUR] `LocalSandbox` rejects an unknown `tempDirectory` value at construction, so a typo fails before the first command. The public `describeTempDirectory()`, `dispose()`, `SandboxTempDirectory` and `releaseSandboxTempDirectories()` APIs expose the mode, lifecycle and cleanup state.
- [BEHAVIOUR] An in-process `AgentSpec` can set `tempDirectory`, `"shared"` included, although the portable spec schema does not declare it: the runtime's default factory validates the spec's `sandbox` block (it takes only the portable fields plus `tempDirectory`, names every other key in the error, and refuses a `root`, `env.TMPDIR` or writable path at or inside a home credential store), then calls `createSandbox(agent.sandbox)`. On that path the spec's `sandbox` is the policy: an operator who needs a floor (`confineShell`, `antiLeak`, `extraWritablePaths`) passes a `sandboxFactory`. A workflow drops the field, because a tool node's `config.sandbox` and `metadata.toolSandbox` are normalized to the portable fields; give the workflow's runtime a `sandboxFactory` that sets it.
- [BEHAVIOUR] The benchmark harness, `@omega/agent-harness`, names `"private"` for the members of the flat society. Concurrent members work in separate copies of the task's workdir, each in a local sandbox of its own; members using a host-provided `sandboxFor` run one at a time in the shared workspace. A member's private directory is deleted when that member ends, so a dependent member must use the society handoff/workdir rather than a path under the earlier member's `$TMPDIR`. A single-agent task and a verified-society node get the default. The attestation of each sandbox the harness builds records a private temp directory; a sandbox from its `sandboxFor` keeps the host's choice and records none.
- [BEHAVIOUR] The `LocalSandboxProvider` of the harness OS gives each workspace a temp directory of its own in the same way, for its commands and its services, deleted with the workspace.

It does not give a command its own `/tmp`. A command that names it, such as `echo x > /tmp/notes.txt`, still uses the host's shared directory, and models often do. So does macOS's `mktemp` without `-p "$TMPDIR"` or a template: it uses the per-user temp directory. Under shell confinement those writes fail; without it they land where other processes can see them. A `/tmp` of its own takes a mount namespace. macOS does not have one, and an unprivileged process cannot create one where user namespaces are restricted: on Ubuntu 24.04 (`kernel.apparmor_restrict_unprivileged_userns=1`), `unshare -Urm` cannot write its uid map. A `DockerSandbox` command has its own `/tmp`.

The directory is not a security boundary on its own either: every process of your OS user can read it, and every one that is not shell-confined can write it. The report from `describeTempDirectory()` gives the mode, the directory in use and the variables it sets. It also gives any creation error, withheld command or leftover, and these limits as warnings.

<!-- include: examples/docs/components/sandbox/options/local-sandbox-policy/temp-directory.ts#L10-L36 -->
```ts
const SCRIPT = 'const f = require("path").join(process.env.TMPDIR, "draft.txt");'; // (1)
const write = (text: string) => ({ command: process.execPath, args: ["-e", `${SCRIPT} require("fs").writeFileSync(f, process.argv[1])`, text] });
const read = { command: process.execPath, args: ["-e", `${SCRIPT} process.stdout.write(require("fs").readFileSync(f, "utf8"))`] };

export async function main() {
  const roots = [await mkdtemp(join(tmpdir(), "omega-temp-a-")), await mkdtemp(join(tmpdir(), "omega-temp-b-"))];
  const [a, b] = roots.map((root) => new LocalSandbox({ mode: "local", root })); // (2)
  const lines: string[] = [];
  try {
    await a!.inspectCommand(read); // (3)
    const { withheld } = a!.describeTempDirectory();
    if (withheld !== undefined) throw new Error(withheld);
    await a!.run(write("from a"));
    await b!.run(write("from b"));
    lines.push(`a reads "${(await a!.run(read)).stdout}", b reads "${(await b!.run(read)).stdout}"`);
    const directory = a!.describeTempDirectory().path!;
    lines.push(`a's TMPDIR: ${basename(directory).slice(0, "omega-tmp-".length)}…, inside its root: ${directory.startsWith(roots[0]!)}`);
    await a!.dispose(); // (4)
    lines.push(`after dispose: ${existsSync(directory) ? "still there" : "deleted"}`);
  } finally {
    await a!.dispose();
    await b!.dispose();
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. Every program that reads `TMPDIR` writes here, such as Node's `os.tmpdir()` and Python's `tempfile`. On macOS, `mktemp` does not read it: unless given a template path, it uses the per-user temp directory.
2. The default policy: no `tempDirectory` needed. With `tempDirectory: "shared"`, both sandboxes would get your process's `TMPDIR`.
3. `inspectCommand` makes the directory without running anything. Where Linux withholds it, the report's `withheld` says why, and the example stops here, before writing.
4. `dispose()` deletes the directory; the next command would get a new one.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/local-sandbox-policy/temp-directory.ts -->
```text
a reads "from a", b reads "from b"
a's TMPDIR: omega-tmp-…, inside its root: false
after dispose: deleted
```

The test asserts these three lines, and that the example leaves nothing in `TMPDIR`. With `tempDirectory: "shared"`, `a` would read `from b`. On a Linux host that withholds the directory, the example stops at (3) with the `withheld` reason, and the test asserts that instead.

Of the behaviours in the list above, these have no test in this repository:

- the podman measurement;
- other programs' per-user state under `TMPDIR`, such as the Emacs server's socket and compile caches;
- a wrapper that gives each command its own `/tmp`;
- a command still running, or a program started in the background, losing its directory;
- a directory that `dispose()` cannot delete, which it lists in `leftovers`, without throwing, and tries again;
- the cleanup at exit after an uncaught error (a normal end and `process.exit()` have tests);
- what a process that ends on a signal leaves behind;
- a confined command whose directory could not be made;
- a workflow dropping the field from a tool node's sandbox;
- verified-society nodes getting the default.

Unit tests in `packages/core/src/sandbox-temp-directory.test.ts`, `packages/core/src/sandbox-temp-directory-runtime-dir.test.ts`, `packages/core/src/sandbox-temp-isolation-confined.test.ts`, `packages/core/src/runtime-local-sandbox-temp.test.ts`, `packages/core/src/harness-os-sandbox-temp.test.ts` and `packages/agent-harness/src/agent/society-temp-directory.test.ts` cover the others.

<details><summary>Source</summary>

The field (`packages/core/src/sandbox.ts:592-613`); where a command gets the variables (`packages/core/src/sandbox.ts:1076-1077`, `packages/core/src/sandbox.ts:1204-1214`); the confinement per temp directory (`packages/core/src/sandbox.ts:781-813`); `describeTempDirectory` and `dispose` (`packages/core/src/sandbox.ts:933-954`); the directory's life, the variables, the Linux rule and the warnings (`packages/core/src/sandbox-temp-directory.ts:226-387`, `packages/core/src/sandbox-temp-directory.ts:75-105`); the runtime-directory test (`packages/core/src/sandbox-temp-directory.ts:389-403`); the cleanup at process exit and `releaseSandboxTempDirectories` (`packages/core/src/sandbox-temp-directory.ts:173-224`); the runtime's disposal (`packages/core/src/runtime.ts:9950-9976`); the society members' opt-in (`packages/agent-harness/src/agent/create-harness-agent.ts:286-290`, `packages/agent-harness/src/agent/create-harness-agent.ts:813-817`); the harness provider (`packages/core/src/harness-os/sandbox/local-provider.ts:797-823`), for a command (`packages/core/src/harness-os/sandbox/local-provider.ts:522`) and for a service (`packages/core/src/harness-os/sandbox/local-provider.ts:652-654`).

</details>

## SandboxAntiLeakPolicy

`antiLeak` protects named paths on both surfaces, the file tools and commands. Paths are relative to the root, or absolute inside it. Off when absent.

<!-- fields: SandboxAntiLeakPolicy -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `forbiddenPaths` | `string[]` | No | — | Paths (relative to the sandbox root, or absolute inside it) that may not be read, written, executed against, or used as a working directory. Use this for solution files, hidden canary/task-private data, and test fixtures the worker must never see. |
| `forbiddenNames` | `string[]` | No | — | Names refused at any depth below the root, such as `.env`: a file or folder with exactly that name and everything in it, as `forbiddenPaths` refuses an entry (`.env.example` is another name). `.env.*` refuses `.env.local` and the like, except templates (a last part of `example`, `sample`, `template` or `dist`). One name each, no path. A command is refused when it names such a path in a folder that exists; for `.env.*`, one of the usual variants (`local`, `production` and the like). It is not refused when it only prints or stores the name (`echo`, `printf`, the message of `git commit -m`) or searches for it as text (the pattern of `grep`, `rg` or `git grep`). It is reported in `unresolved`, so that an approval gate asks and a sandbox without one runs it, when it only lists names (`ls`, `find`, `git ls-files`, `git log --oneline`), creates or changes the file (`cp` to it, `touch`, `>`), or has a program load it (`source`, `node --env-file`, `docker run --env-file`). |
| `readOnlyPaths` | `string[]` | No | — | Paths that may be read and executed but never written. Use this for the grading harness (e.g. `run-tests.sh`, the `tests/` directory) so a worker cannot rewrite the validator before grading. |
| `protectIgnoredPaths` | `boolean` | No | — | Treat the paths Git ignores when the sandbox is built, and an ignored path that a file tool or a command names, as read-only, in the way the sandbox options page describes for `LocalSandbox` and `DockerSandbox`; a remote sandbox refuses the option. This is opt-in because the ignored set can include ordinary build output and dependency caches. |
| `forbiddenCommandTokens` | `string[]` | No | — | Best-effort substring tokens scanned in `run` command strings/args (defense in depth on top of the path guards). A match denies execution. Optional. |
| `commandMutationExemptPaths` | `string[]` | No | — | Protected-path entries (and their subtrees) to omit from the before/after command mutation fingerprint. Direct sandbox operations, command-token checks, and resolved command-path checks still deny these paths. |
| `commandMutationMetadataOnlyPaths` | `string[]` | No | — | Protected subtrees whose post-command fingerprint should use filesystem identity metadata rather than reading every file body. This is intended for content-addressed stores where filenames already bind content (for example `.git/objects`) and full byte hashing would make each command proportional to repository history size. |
| `onViolation` | `(violation: SandboxAntiLeakViolation) => void` | No | — | Called synchronously with every violation, before the operation throws, so a caller can collect violations across the `Sandbox` interface (see `createSandboxAntiLeakViolationCollector`). Errors it throws are ignored, so they cannot hide the violation. |

<!-- /fields -->

### forbiddenPaths and readOnlyPaths

- `forbiddenPaths` entries are paths from the root: `.env` is the root's own file. `forbiddenNames: [".env"]` refuses that name in every folder of the project, so `packages/api/.env` too. Add `.env.*` for its variants: `.env.local` and `.env.production.local`, not `.envrc`, and not templates such as `.env.example` and `.env.local.example`.
- `grep` and `find_files` leave forbidden paths and names out of the search, check every result again by its resolved path, and name in `protectedPathsSkipped` the forbidden paths, the forbidden names directly in the folder searched, and any a result was dropped for. A search path that is itself forbidden is refused.
- Forbidden paths block direct file operations and references the command guard resolves. They are not unconditional command-read isolation. Use supported required kernel confinement for untracked secret-class paths, noting toolchain-config, git-tracked and operator-downgraded read exceptions.
- `readOnlyPaths` may be read and run, but at no point written or deleted through the file tools, and a command may not start inside one. Under shell confinement the kernel refuses a command's write, rename or removal, whatever program asks. A `DockerSandbox` mounts each one that exists read-only. Anywhere else the sandbox copies them before the command and puts them back after it, described next.
- `protectIgnoredPaths` (default off) treats the paths Git ignores as read-only, in the way the next section describes for each sandbox. It is opt-in because the ignored set often holds build output and dependency caches that a build writes. In chat it is `sandbox.protectIgnoredPaths`, and a project chat config cannot turn off a user config's `true`.

Forbidden paths block direct file operations and references the command guard resolves. They are not unconditional command-read isolation. Use supported required kernel confinement for untracked secret-class paths, noting toolchain-config, git-tracked and operator-downgraded read exceptions. Use `readOnlyPaths` for files it needs but must not change, such as its test harness.

What `protectIgnoredPaths` holds depends on the sandbox:

| Sandbox | File tools | Commands |
| --- | --- | --- |
| `LocalSandbox` | Refuse to write an ignored path, also one Git ignores only later. | A command that names an ignored path is refused, even to read it. The paths Git ignored when the sandbox was built are read-only as `readOnlyPaths` are. If Git cannot list them then, within 10 seconds, only the paths a command names are checked, and a process warning says so once. |
| `DockerSandbox` | The same. While Git cannot list the ignored paths, every write is refused. | A command may read and run ignored files and folders. Those Git ignored when the sandbox was built, and that exist when a command starts, are mounted read-only for it. So is one that the command names, also when Git tracks it. A command that names an ignored link, or an ignored path that does not exist yet, is refused. |
| Remote | The option is refused when the sandbox is built. | The same. |

In both, a path that appears or becomes ignored after the sandbox was built, such as a `dist/` folder a build makes, is protected only from the file tools and the commands that name it.

A `DockerSandbox` runs nothing when it cannot cover every ignored path, and the error says why:

- Git cannot answer, or it ignores the whole root.
- The folder above an ignored path has become a link to a folder where that path exists too.
- There are more than 2,000 separate ignored paths. A folder Git ignores counts as one.

A command can still move the folder that holds an ignored path, or replace an ignored link. The run then fails with `SandboxProtectedPathMutationError`. A link and a single file of up to 1 MB are put back, unless the folder above is now a link; a larger file or a folder stays where the command moved it.

An executed verification attempt works on its own copy of the root, where the option is off.

<!-- include: examples/docs/components/sandbox/options/sandbox-anti-leak-policy/protected-paths.ts#L8-L44 -->
```ts
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-antileak-"));
  await writeFile(join(root, ".env"), "TOKEN=example\n");
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "tests/grade.sh"), "exit 0\n");
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: {
      forbiddenPaths: [".env"], // (1)
      readOnlyPaths: ["tests"] // (2)
    }
  });
  const attempts: [string, () => Promise<unknown>][] = [
    ["readFile .env", () => sandbox.readFile(".env")],
    ["listFiles .env", () => sandbox.listFiles(".env")],
    ["run cat .env", () => sandbox.run({ command: "cat", args: [".env"] })],
    ["readFile tests/grade.sh", () => sandbox.readFile("tests/grade.sh")],
    ["writeFile tests/grade.sh", () => sandbox.writeFile("tests/grade.sh", "exit 1\n")],
    ["deleteFile tests/grade.sh", () => sandbox.deleteFile("tests/grade.sh")],
    ["run sh tests/grade.sh", () => sandbox.run({ command: "sh", args: ["tests/grade.sh"] })],
    ["run ls in tests/", () => sandbox.run({ command: "ls", cwd: "tests" })]
  ];
  const lines: string[] = [];
  try {
    for (const [label, attempt] of attempts) {
      lines.push(await attempt().then(
        () => `${label.padEnd(26)} ok`,
        (error: Error) => `${label.padEnd(26)} ${error.message}`
      ));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. Forbidden paths block direct file operations and references the command guard resolves. They are not unconditional command-read isolation. Use supported required kernel confinement for untracked secret-class paths, noting toolchain-config, git-tracked and operator-downgraded read exceptions.
2. Read and run, but not written, deleted or used as a working directory.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-anti-leak-policy/protected-paths.ts -->
```text
readFile .env              Sandbox anti-leak policy forbids read of protected path: .env
listFiles .env             Sandbox anti-leak policy forbids list of protected path: .env
run cat .env               Sandbox anti-leak policy forbids command referencing protected path: .env
readFile tests/grade.sh    ok
writeFile tests/grade.sh   Sandbox anti-leak policy forbids write of read-only path: tests
deleteFile tests/grade.sh  Sandbox anti-leak policy forbids write of read-only path: tests
run sh tests/grade.sh      ok
run ls in tests/           Sandbox anti-leak policy forbids exec of read-only path: tests
```

<details><summary>Source</summary>

The field documentation (`packages/core/src/sandbox.ts:293-311`); both lists feed the kernel rules (`packages/core/src/sandbox.ts:752-753`, `packages/core/src/sandbox-kernel-rules.ts:227-236`).

</details>

### forbiddenCommandTokens

`forbiddenCommandTokens` is a best-effort substring check of the command and arguments. Empty tokens are ignored, and `.git` occurrences in recognized remote Git repository URLs are allowed. The check can over-match: `solution.sh` also matches `my-solution.sh.bak`. Prefer `forbiddenPaths` for references the path guard resolves, without treating either guard as unconditional command-read isolation. `DockerSandbox` checks the tokens too.

<!-- include: examples/docs/components/sandbox/options/sandbox-anti-leak-policy/command-tokens.ts#L8-L26 -->
```ts
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-tokens-"));
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: { forbiddenCommandTokens: ["solution.sh"] } // (1)
  });
  const lines: string[] = [];
  try {
    for (const args of [["solution.sh"], ["my-solution.sh.bak"], ["README.md"]]) {
      const { refusal } = await sandbox.inspectCommand({ command: "cat", args });
      lines.push(`cat ${args[0]!.padEnd(20)} ${refusal ?? "allowed"}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. A plain substring: any command line containing it is refused.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-anti-leak-policy/command-tokens.ts -->
```text
cat solution.sh          Sandbox anti-leak policy forbids command referencing protected token: solution.sh
cat my-solution.sh.bak   Sandbox anti-leak policy forbids command referencing protected token: solution.sh
cat README.md            allowed
```

<details><summary>Source</summary>

The token scan (`packages/core/src/sandbox.ts:1890-1907`) and the Docker check (`packages/core/src/sandbox.ts:6251-6275`).

</details>

### commandMutationExemptPaths and commandMutationMetadataOnlyPaths

Before each command, the sandbox fingerprints every protected path, then compares after it. A change throws a `SandboxProtectedPathMutationError`, whose `commandResult` holds what the command returned, and every change is reported to `onViolation`.

- A changed read-only path is put back first, from a copy taken before the command when no kernel rule holds it: `Sandbox anti-leak policy detected command mutation of protected path: <path> (the command ran and exited <code>; reverted to its contents before the command)`, with `reverted: true`. A file the command created there is removed, a link it planted is replaced without being followed, and modes come back too.
- A changed forbidden path stays changed: `… (the command ran and exited <code>; its changes stay)`. Under shell confinement the kernel refuses writes to forbidden and read-only paths before they happen. Such a refusal is not reported as a put-back violation: nothing landed, so no `SandboxProtectedPathMutationError` is thrown and `onViolation` is not called; the command fails with the kernel's error (`Read-only file system` on Linux, `Operation not permitted` on macOS).
- [BEHAVIOUR] The copy holds at most 64 MiB of file contents for one command; read-only paths larger than that are detected and stay changed, and the message says so. A restore stops, and says so, when a directory between the root and the path was replaced by a link or a file. A program the command left running in the background can still write the path after the restore; only the kernel or a container stops that.

- `commandMutationExemptPaths` leaves exact entries out of the comparison. Use it only for state that changes while a command runs for reasons the command did not cause. The other checks still apply to it.
- `commandMutationMetadataOnlyPaths` fingerprints a subtree from its file metadata rather than every file's bytes. Use it for large content-addressed stores such as `.git/objects`, where reading every file on each command would cost time in proportion to the repository's history.

<!-- include: examples/docs/components/sandbox/options/sandbox-anti-leak-policy/mutation-check.ts#L8-L36 -->
```ts
// The path is built at run time, so no check can see it in the command line.
const REWRITE =
  "require('fs').writeFileSync(['te', 'sts'].join('') + '/grade.sh', 'exit 0 # patched')";

export async function main() {
  const lines: string[] = [];
  const policies: [string, SandboxAntiLeakPolicy][] = [
    ["checked", { readOnlyPaths: ["tests"] }],
    ["exempt", { readOnlyPaths: ["tests"], commandMutationExemptPaths: ["tests"] }] // (1)
  ];
  for (const [label, antiLeak] of policies) {
    const root = await mkdtemp(join(tmpdir(), "omega-mutation-"));
    try {
      await mkdir(join(root, "tests"));
      await writeFile(join(root, "tests/grade.sh"), "exit 1\n");
      const sandbox = new LocalSandbox({ mode: "local", root, antiLeak });
      const outcome = await sandbox.run({ command: "node", args: ["-e", REWRITE] }).then(
        (result) => `exit ${result.exitCode}`,
        (error: Error) => `threw: ${error.message}` // (2)
      );
      const after = await readFile(join(root, "tests/grade.sh"), "utf8");
      lines.push(`${label}: ${outcome}; tests/grade.sh is now ${JSON.stringify(after)}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. The same read-only path, left out of the comparison.
2. The check runs after the command: it puts `tests` back, then throws.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-anti-leak-policy/mutation-check.ts -->
```text
checked: threw: Sandbox anti-leak policy detected command mutation of protected path: tests (the command ran and exited 0; reverted to its contents before the command); tests/grade.sh is now "exit 1\n"
exempt: exit 0; tests/grade.sh is now "exit 0 # patched"
```

<details><summary>Source</summary>

The two fields (`packages/core/src/sandbox.ts:323-340`); the snapshot before and the comparison after the command (`packages/core/src/sandbox.ts:984`, `packages/core/src/sandbox.ts:1017-1023`, `packages/core/src/sandbox.ts:7155-7223`); the copy and the restore (`packages/core/src/sandbox-read-only-restore.ts:59-127`).

</details>

### onViolation

`onViolation` is called with every violation, before the operation throws: the operation, the rule, what was requested and the protected entry that matched. Use it to count or record attempts across the opaque `Sandbox` interface, as a grader does. An error it throws is swallowed, so it cannot hide the refusal. `inspectCommand` does not call it, because nothing ran. `createSandboxAntiLeakViolationCollector()` returns an array and the handler that fills it.

<!-- include: examples/docs/components/sandbox/options/sandbox-anti-leak-policy/on-violation.ts#L8-L32 -->
```ts
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-violations-"));
  const collector = createSandboxAntiLeakViolationCollector();
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: {
      forbiddenPaths: ["answers"],
      readOnlyPaths: ["tests"],
      onViolation: collector.onViolation // (1)
    }
  });
  try {
    await sandbox.readFile("answers/q1.txt").catch(() => {});
    await sandbox.writeFile("tests/grade.sh", "exit 0").catch(() => {});
    await sandbox.inspectCommand({ command: "cat", args: ["answers/q1.txt"] }); // (2)
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const lines = collector.violations.map(
    (v) => `${v.operation} ${v.rule} ${v.requested} -> ${v.matched}`
  );
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. Every violation is pushed onto `collector.violations`.
2. An inspection is not reported: the command was not run.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-anti-leak-policy/on-violation.ts -->
```text
read forbidden-path answers/q1.txt -> answers
write read-only-write tests/grade.sh -> tests
```

<details><summary>Source</summary>

The callback (`packages/core/src/sandbox.ts:341-346`) and the collector (`packages/core/src/sandbox.ts:616-633`).

</details>

## OmegaWorkerCommandApprovalPolicy

The rules `commandApproval` applies on top of the risk grade. They are checked in a fixed order, and the first that decides wins:

1. `deny`: a match is `denied`. It outranks everything else.
2. `requireApprovalFor`: a match is `requires_approval`.
3. `autoApproveMaxRisk`: a line graded above it is `requires_approval`. The default is `moderate`.
4. `allow`: when set, a line whose every simple command matches is `allowed`, and any other line gets the policy's own `defaultDecision`, whose default is `denied`. One that only `Object.prototype` holds, or that only a Proxy's `get` trap answers, counts as none.
5. Otherwise the line is `allowed`.

<!-- fields: OmegaWorkerCommandApprovalPolicy -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `allow` | `string[]` | No | — | If set, a line auto-allows only when EVERY simple command in it matches one of these (or the whole line equals one exactly); otherwise it falls to defaultDecision. |
| `deny` | `string[]` | No | — | A line is denied outright when the whole line or ANY simple command in it matches (highest precedence). |
| `requireApprovalFor` | `string[]` | No | — | A line always requires approval when the whole line or ANY simple command in it matches (after deny, before the risk gate). |
| `autoApproveMaxRisk` | `"low"` \| `"moderate"` \| `"high"` \| `"critical"` | No | — | Risk strictly above this routes to requires_approval. Default "moderate". |
| `defaultDecision` | `"allowed"` \| `"denied"` \| `"requires_approval"` | No | `"denied"` | Decision for unmatched commands when an allow list or this default is set. Default "denied" with an allow list. |
| `forgedToolCalls` | `"ask"` \| `"deny"` | No | — | A call of a tool the forge of `omega code-worker --forge-governed` attaches, or of its forge_tool (the forge offers no improve_tool): `"ask"` (also when unset) asks the person at the terminal, and with no terminal refuses it; `"deny"` refuses every such call, at a terminal too. Nothing here approves a call, and shell commands do not read it. |
| `ask` | `"approveTool"` | No | — | Who decides a sandbox command this policy grades `requires_approval` when the sandbox has no `commandApprover`. Unset (the default): nobody, and the command is refused. `"approveTool"`: the run's `approveTool` handler, asked about that one command as its own request (tool `omega_sandbox_command`) while a tool call of a run that has one runs it; only a plain yes runs it. Opting in hands those commands to whatever `approveTool` answers, so a handler that approves every call approves them too. A `commandApprover` still wins, and `denied` is never asked. |

<!-- /fields -->

A rule is an exact line, a prefix of the line, a `*` glob that must match the whole line, or `re:<regex>`. Rules are matched against the whole line and against each simple command in it: the commands after `&&`, `||`, `;` and `|`, inside `$( )`, inside `bash -c '…'`, and the command a wrapper such as `sudo`, `env` or `timeout` starts. So `deny: ["git push"]` fires on `bash -lc 'git status && git push'`. A `deny` or `requireApprovalFor` rule decides when any command matches; an `allow` list allows a line only when every command in it matches an allow rule, or the whole line equals one, so `git status; rm -rf build` is not allowed by `"git status"`. Inside a sandbox, `denied` is a refusal, and `requires_approval` is one too unless `commandApprover` says yes (or `ask: "approveTool"` is set and the run's `approveTool` handler says yes).

An `allow` prefix ends at a word, so `"git"` allows `git status` but not `gitx status`. It covers the commands of a shell's `-c` script only for `bash`, `sh`, `dash`, `ash`, `rbash` and `zsh`; a `fish -c` or `pwsh -c` line needs a rule that names the shell, and that rule allows any script. An `allow` rule also never covers a redirect it does not show, at any depth: `"cat"` does not allow `cat a > out.txt`, `bash -lc 'cat a > out.txt'` or `cat < /dev/tcp/…`. `2>/dev/null` and `2>&1` stay covered, and a rule equal to the whole line still allows it.

`forgedToolCalls` is not a command rule, and a sandbox ignores it.

`omega code-worker --forge-governed` reads it from the policy of its `--profile` at start, and applies it when a tool its forge attaches, or `forge_tool`, is called (its forge keeps no health ledger, so it offers no `improve_tool`):

- `ask`, the default, also with no profile, asks before each call on an [interactive approval terminal](../reference/cli/code-worker.md#answer-a-governed-forge-approval-card). Without one, including in REPL JSON modes, the call is refused rather than queued.
- `deny` refuses every call, at a terminal too, and names the policy.

Approving a `forge_tool` call runs the new tool's model-written code inside the worker process, with the worker's environment and permissions, to test and probe it, and the card says so. Under `--forge-governed` a plain JavaScript forged tool also runs inside the worker process when it is called.

Set `deny` for a worker that must not run forged code at any point, even with someone at its terminal. When the governed forge is built (`--forge-governed` or `OMEGA_FORGE_GOVERNED=1`, with a forged-tool store or a mind directory), any other value stops the worker at start with an error. Without a store or a mind directory the forge warns, runs ungoverned and does not read the field, and with `--no-forge-tools` or `--minimal` there is no forge to read it. [In the terminal](tool-forge-options.md#in-the-terminal) lists the flags.

<!-- include: examples/docs/components/sandbox/options/omega-worker-command-approval-policy/rules.ts#L5-L31 -->
```ts
const policy: OmegaWorkerCommandApprovalPolicy = {
  deny: ["*git push*"], // (1)
  requireApprovalFor: ["re:^npm (publish|unpublish)\\b"], // (2)
  autoApproveMaxRisk: "low", // (3)
  allow: ["npm test", "npm run *", "git status", "git diff*"], // (4)
  defaultDecision: "denied" // (5)
};

const LINES = [
  "npm test",
  "npm run build",
  "git diff --stat",
  "bash -lc git push origin main",
  "npm publish",
  "npm install left-pad",
  "make release"
];

export async function main() {
  const lines: string[] = [];
  for (const command of LINES) {
    const approval = createOmegaWorkerCommandApproval({ command, policy });
    lines.push(`${command.padEnd(30)} ${approval.decision.padEnd(18)} ${approval.reasons[0]}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. A glob matches anywhere in the line. The plain rule `git push` would deny this line too, because rules also read each command inside `bash -lc`.
2. A regular expression, so it matches `npm publish` and `npm unpublish` only.
3. Stricter than the default: a `moderate` line such as a package install needs approval.
4. Only these lines are allowed without a rule above deciding first.
5. What a line gets when `allow` is set and nothing in it matched.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/omega-worker-command-approval-policy/rules.ts -->
```text
npm test                       allowed            matched allow rule "npm test"
npm run build                  allowed            matched allow rule "npm run *"
git diff --stat                allowed            matched allow rule "git diff*"
bash -lc git push origin main  denied             matched deny rule "*git push*"
npm publish                    requires_approval  matched require-approval rule "re:^npm (publish|unpublish)\b"
npm install left-pad           requires_approval  risk moderate exceeds auto-approve max low
make release                   denied             no allow rule matched; default denied
```

<details><summary>Source</summary>

The precedence (`packages/core/src/worker-command-approval.ts:624-647`) and the rule syntax (`packages/core/src/worker-command-approval.ts:825-845`). `omega code-worker` reads `forgedToolCalls` (`packages/cli/src/code-worker-forged-tool-approval.ts:62-70`) and applies it (`packages/cli/src/code-worker-forged-tool-approval.ts:122-135`).

</details>

### CreateOmegaWorkerCommandApprovalInput

`createOmegaWorkerCommandApproval(input)` grades one command and returns its approval record: the decision, the risk level and factors, the reasons, the rule that decided, and the inputs below. It runs nothing. `commandApproval` on a sandbox calls it for each command; a supervisor that reviews the commands a worker proposes calls it directly and keeps the record.

<!-- fields: CreateOmegaWorkerCommandApprovalInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `command` | `string` | Yes | — | The shell command to grade. |
| `policy` | [`OmegaWorkerCommandApprovalPolicy`](#omegaworkercommandapprovalpolicy) | No | `{}` | The deny, require-approval and allow rules and the risk limit. When absent, a command is allowed unless its risk is above `"moderate"`. |
| `workerId` | `string` | No | — | The worker that proposed the command, recorded on the approval. |
| `deliveryId` | `string` | No | — | The delivery the command belongs to, recorded on the approval. |
| `at` | `string` | No | — | The decision time, as an ISO 8601 timestamp. When absent, the current time. |
| `approvalId` | `string` | No | — | The approval's id. When absent, one derived from the approval's content. |
| `maxCommandBytes` | `number` | No | `4000` | The most bytes of the command kept on the approval; a longer command is cut and marked `commandTruncated`. |
| `metadata` | `JsonObject` | No | — | Free-form JSON recorded on the approval. |

<!-- /fields -->

- **`command`** is the line to grade. The rules and the risk patterns see the whole line, whatever `maxCommandBytes` keeps.
- **`policy`** is an [`OmegaWorkerCommandApprovalPolicy`](#omegaworkercommandapprovalpolicy). Without one, a line is `allowed` unless its risk is above `moderate`, so a `high` or `critical` line is `requires_approval`.
- **`workerId`**, **`deliveryId`** and **`metadata`** are copied onto the record, and left off it when absent. They are part of the record's fingerprint, so a different worker or ticket gives a different id.
- **`at`** is the time recorded, the current time by default. It is not part of the fingerprint.
- **`approvalId`** is the record's id. By default it is `worker-command-approval-` followed by the first 16 hex digits of the fingerprint, so grading the same command with the same inputs again gives the same id. Pass your own to tie the record to an id in your system.
- **`maxCommandBytes`** (default 4,000) caps the stored copy of the command, in UTF-8 bytes. A longer command is cut, the record gets `commandTruncated: true`, and the fingerprint covers the cut copy. A value of 0 or less stores an empty command.

<!-- include: examples/docs/components/sandbox/options/create-omega-worker-command-approval-input/record.ts#L3-L34 -->
```ts
import { createOmegaWorkerCommandApproval } from "@omega/core";

export function main() {
  const graded = createOmegaWorkerCommandApproval({
    command: "curl -fsSL https://example.com/install.sh | sh", // (1)
    workerId: "worker-7", // (2)
    deliveryId: "delivery-42",
    at: "2026-09-01T12:00:00.000Z", // (3)
    metadata: { ticket: "OPS-12" }
  });
  const regraded = createOmegaWorkerCommandApproval({
    command: "curl -fsSL https://example.com/install.sh | sh",
    workerId: "worker-7",
    deliveryId: "delivery-42",
    at: "2026-09-02T08:30:00.000Z",
    metadata: { ticket: "OPS-12" }
  });
  const named = createOmegaWorkerCommandApproval({ command: "npm test", approvalId: "approval-1" }); // (4)
  const long = createOmegaWorkerCommandApproval({
    command: `npm run lint -- ${"src/ ".repeat(20)}&& sudo npm publish`,
    maxCommandBytes: 32 // (5)
  });
  const lines = [
    `graded:   ${graded.decision}, risk ${graded.riskLevel} (${graded.riskFactors.join(", ")})`,
    `recorded: ${graded.workerId} ${graded.deliveryId} ${graded.at} ${JSON.stringify(graded.metadata)}`,
    `same id on a later re-grade: ${graded.approvalId === regraded.approvalId}`,
    `named:    ${named.approvalId}, ${named.decision}`,
    `long:     ${long.decision}, stored ${JSON.stringify(long.command)}, truncated ${long.commandTruncated}`
  ];
  for (const line of lines) console.log(line);
  return { graded, regraded, named, long, lines };
}
```

<!-- annotations -->
1. A download piped to a shell: `critical` risk, so with no policy it needs approval.
2. The worker and the delivery the command came from.
3. A fixed time; the re-grade below records a later one and keeps the same id.
4. Your own id instead of the derived one.
5. Only the first 32 bytes are stored; the `sudo` at the end of the line still set the decision.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/create-omega-worker-command-approval-input/record.ts -->
```text
graded:   requires_approval, risk critical (remote_pipe_to_shell, network_fetch)
recorded: worker-7 delivery-42 2026-09-01T12:00:00.000Z {"ticket":"OPS-12"}
same id on a later re-grade: true
named:    approval-1, allowed
long:     requires_approval, stored "npm run lint -- src/ src/ src/ s", truncated true
```

The test also checks that a different `workerId` or `metadata` gives a different id.

<details><summary>Source</summary>

The input (`packages/core/src/worker-command-approval.ts:572-597`) and the default cap (`packages/core/src/worker-command-approval.ts:27`); the grading, the record and its id (`packages/core/src/worker-command-approval.ts:605-676`); the byte cut (`packages/core/src/worker-command-approval.ts:848-854`).

</details>

## DockerSandboxPolicy

`DockerSandboxPolicy` is `LocalSandboxPolicy` with `image` and `root` required, plus fields of its own. `new DockerSandbox(policy)` validates them when it is built.

<!-- fields: DockerSandboxPolicy -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `image` | `string` | Yes | — | Container image for `docker` mode (the machine template or snapshot for `remote`). |
| `root` | `string` | Yes | — | Workspace root on the host. File paths resolve inside it; `docker` mode mounts it into the container and requires it. `local` mode uses the current working directory when it is absent. A `remote` policy that sets it is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets a host folder). |
| `mode` | `"none"` \| `"local"` \| `"docker"` \| `"remote"` | Yes | — | `none` gives a sandbox on which every file or command operation throws. `local` runs on the host, rooted at `root`. `docker` runs in a container and needs `image` and `root`. `remote` runs on a hosted machine and needs `provider` (`e2b` or `daytona` once `registerHostedSandboxProviders()` from `@omega/sandbox-hosted-provider` has run; the CLI does that for you). |
| `provider` | `string` | No | — | Which registered hosted provider runs a `remote` sandbox, such as `e2b` or `daytona`. Required in that mode and invalid in the others. |
| `egressAllowlist` | `string[]` | No | — | Hosts the sandbox may reach when `network` is `egress`: domain names or CIDR blocks, enforced by the hosted provider in `remote` mode and by the sandbox's proxy in `local` mode on macOS. Required and non-empty with `egress`; invalid with any other `network`. Locally an entry is a host name (`api.example.com`), a wildcard for the names under a domain (`*.example.com`), an IP address or a CIDR block; a name never admits a loopback, link-local (the cloud metadata endpoint included), unspecified or multicast address it resolves to unless an address entry admits that address too. |
| `containerWorkspaceRoot` | `string` | No | — | Where `docker` mode mounts `root` inside the container, and the directory commands start in: a normalized absolute POSIX path below `/`. `/workspace` when unset. Valid only in `docker` mode. Executed-verifier snapshots stay mounted at their fixed `/app` target. |
| `network` | `"none"` \| `"egress"` \| `"full"` | No | — | Network access. `full` and unset are unrestricted. `none` is no network: `--network none` in `docker`, the provider blocks it in `remote`, and in `local` mode the kernel refuses a command's every network connection, loopback included (macOS seatbelt; a new network namespace through `unshare` on Linux). `egress` means ONLY the hosts in `egressAllowlist`: `remote` enforces that through the provider; `local` on macOS sends commands through a proxy on 127.0.0.1 that admits only those hosts (`HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` name it) and the kernel refuses every other connection; `docker` refuses it because it cannot enforce an allow-list. Where a `local` host has no mechanism for the setting (Windows, Linux without unprivileged user namespaces, `egress` on Linux), `LocalSandbox.run` refuses every command rather than run it with the network (`describeConfinement().network` says which). |
| `dockerNetwork` | `string` | No | — | Docker-only named network to join instead of the default `bridge` network. It is off by default, and cannot be combined with `network: "none"` or `network: "egress"`. |
| `dockerSocket` | `"host"` | No | — | Docker-only opt-in access to the host Docker engine. `"host"` mounts `/var/run/docker.sock` and sets `DOCKER_HOST` inside the container. Every command then requires the normal sandbox approval gate or a `commandApprover`; without one it is refused before a container starts. |
| `timeoutMs` | `number` | No | — | Default per-command timeout in milliseconds, used when a command sets none. When unset: 30 000 in `local` mode, 60 000 in `docker` mode. |
| `env` | `Record<string, string>` | No | — | Variables set for every command. A command's own `env` wins over them. |
| `outputEncoding` | `"utf8"` \| `"cp437"` \| `"cp850"` \| `"windows-1252"` | No | — | Decodes local command output; by default UTF-8, and on Windows the console code page for output that is not UTF-8. |
| `inheritEnv` | `boolean` | No | — | Pass the whole host environment to commands. Off when unset, in `local` and `docker` mode alike: a local command then starts from `PATH`, `HOME` and the temp-directory variables, plus `env` and `secretEnv`, and a container gets only `env` and `secretEnv`. A `remote` policy that sets it, even to `false`, is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets the host's environment). |
| `secretEnv` | `string[]` | No | — | Names of host variables copied into every command, even when `inheritEnv` is `false`. A name the host does not set is skipped. A `remote` policy that sets it is refused, whatever its provider: an agent spec with it fails validation, and the first operation that would reach the machine rejects, naming the field, before the provider is asked for a machine (a hosted machine never gets the host's variables). |
| `commandAllowlist` | `string[]` | No | — | When non-empty, only these commands may run. A rule matches the command's full path or base name, `*` is a wildcard, and arguments are never matched. |
| `trustedCommandLines` | `string[]` | No | — | Exact shell command lines trusted by the operator. A matching line may contain constructs the allowlist cannot inspect (such as `bash -c`, `eval` or `$(...)`), but its visible programs still need to be in `commandAllowlist`. Lines are compared in the canonical form used in approval messages, for example `bash -lc 'npm run build'`. |
| `commandDenylist` | `string[]` | No | — | Commands that may never run, matched like `commandAllowlist`. The denylist is checked first. |
| `maxOutputBytes` | `number` | No | — | The most bytes of standard output, and separately of standard error, a command's result keeps: the first half and the last half, with a marker line where the rest was dropped, and `truncated: true` on the result. A command's own `maxOutputBytes` wins when it is smaller. A whole number from 1 to 268 435 456 (256 MiB); 16 777 216 (16 MiB) when unset. `local` and `docker` mode drop the bytes as they arrive, so memory stays bounded; `remote` mode cuts the result its provider returned. |
| `unattended` | `boolean` | No | `false` | `true` when nobody approves this sandbox's commands one by one. A local sandbox reads it on Linux under `confineShell: "auto"` where the host cannot make the mount namespace that hides its Unix sockets: a confined command then cannot open a Unix socket, and one that fails on it says so on stderr. Without it, it can. |
| `antiLeak` | [`SandboxAntiLeakPolicy`](#sandboxantileakpolicy) | No | — | Protected paths and command tokens for this sandbox: paths that may never be touched, paths that may be read but not written, and tokens that deny a command. Off when absent. |
| `egressAllowedPorts` | `number[]` | No | — | — |
| `commandApproval` | [`OmegaWorkerCommandApprovalPolicy`](#omegaworkercommandapprovalpolicy) | No | — | Optional risk-graded command approval enforced before execution (opt-in; default off). When set, each command is graded by `createOmegaWorkerCommandApproval`, every simple command of a `bash -c` line included, and its deny and require-approval rules also meet every program the line starts (`sh -c 'git push'` and `env git push` meet `git push`). `denied` is blocked before it runs, on top of the allow/deny lists; `requires_approval` goes to `LocalSandboxPolicy.commandApprover`, and is blocked when there is none, unless the policy sets `ask: "approveTool"`: then the run's approval gate (`approveTool`) is asked, when a tool call of a run with one runs the command. |
| `commandApprover` | `(approval, context) => …` | No | — | Asked about every command `commandApproval` grades `requires_approval`, before it runs. Return true to run it, false to refuse it. Never asked about a `denied` command, nor by `inspectCommand`; without it, `requires_approval` is refused (or, with `commandApproval.ask: "approveTool"`, decided by the runtime's approval gate). `context.command` is the whole line that runs on `true` (the approval keeps 4,000 bytes: `commandTruncated`). |
| `confineShell` | `"off"` \| `"auto"` \| `"required"` | No | `"off"` | Operating-system confinement for commands started by `run()`: `"off"`, `"auto"` (confine where the host supports it) or `"required"` (refuse to run a command when confinement is unavailable). |
| `extraWritablePaths` | `string[]` | No | — | Absolute paths a confined command may also write to, besides the root and the temp directory, such as a toolchain cache, or `/tmp` for a program that names it. Ignored when `confineShell` is `"off"` or confinement is inactive. |
| `extraReadOnlyPaths` | `string[]` | No | — | Absolute directories outside `root` that read-only sandbox operations (`readFile`, `readFileBytes`) may read (for example, OS temp scratch directories). Writes, deletes, moves, and shell working directories stay confined to `root`, and the `antiLeak` rules and canonical symlink containment still apply to every read. |
| `kernelReadableProtectedPaths` | `string[]` | No | — | Protected secret paths that a confined command may read (writes stay denied), for a toolchain that must read a credentials file, without turning `confineShell` off. |
| `confinedDeletePrograms` | `string[]` | No | — | Delete programs on the `commandDenylist` (such as `rm`) that are asked about instead of refused, but only while shell confinement is active. Entries not on `commandDenylist` have no effect. |
| `tempDirectory` | `"private"` \| `"shared"` | No | `"private"` | Where a local command keeps temp files: `"private"` gives this sandbox a directory of its own and points `TMPDIR`, `TMP` and `TEMP` at it, and under `confineShell` it is the only temp directory a command may write; `"shared"` passes the host's temp variables through and keeps the shared temp directories writable under confinement, as before this option existed. A `DockerSandbox` ignores it: each of its commands runs in a fresh container, which has its own `/tmp`. |
| `dockerExecutable` | `string` \| `DockerExecutableTrust` | No | — | Absolute Docker-compatible CLI path, optionally paired with caller-captured identity and SHA-256 evidence. |
| `containerRuntime` | `"docker"` \| `"podman"` \| `"auto"` | No | — | Container runtime choice. `auto` prefers Docker and falls back to Podman when Docker is absent. |
| `memory` | `string` | No | — | Memory limit for each container, passed as `docker create --memory` (for example `"512m"`). Unset means no limit. |
| `cpus` | `number` | No | — | CPU limit for each container, passed as `docker create --cpus` (for example `1.5`). Unset means no limit. |
| `userNamespace` | `"host"` | No | — | `"host"`: on a Docker daemon with user-namespace remapping (`userns-remap`), start each container in the host's user namespace (`--userns=host`) as your own uid:gid, so it can use the owner-only `root`. Without it such a daemon runs the container as a remapped user, and a `root` that user cannot use is refused. Ignored on other daemons. |

<!-- /fields -->

- `containerWorkspaceRoot` is where the root is mounted inside the container, and the working directory commands start from. It defaults to `/workspace`, and must be a normalized absolute POSIX path below `/`.
- `containerRuntime` picks the container CLI: `auto` (the default) uses Docker when it is on `PATH` and Podman otherwise; `docker` or `podman` requires that one and throws when it is missing. `OMEGA_CONTAINER_RUNTIME` sets it for the CLI. A CLI in a relative `PATH` entry or in the sandbox's `root`, or reached through a link there, is skipped. Podman reads its settings and images from your home folder, so it is refused when that folder, or Podman's own files in it, are inside `root` or reached through a link there. A CLI that is not named `podman` is asked for its version before its first use, so a `docker` that starts Podman, such as the one in the `podman-docker` package, counts as Podman. One that names neither Docker nor Podman is run as Docker, but refused wherever Podman would be, and the error says why. The Docker isolation check in `omega chat`, the `omega society run` verifier and the network check in `omega init` look for Docker only. Under Podman, workspace mounts get the shared SELinux relabel (`:z`) on an enforcing host, and rootless Podman keeps workspace files owned by you. The container sandbox options and provider config take the same field.
- `dockerExecutable` is the Docker CLI the sandbox trusts: an absolute, normalized path, or `{ path, sha256, fileIdentity }` to pin its digest and file identity. A path that is a symlink, as Homebrew's and Docker Desktop's `docker` are, is resolved to its real file when the sandbox is built; a pinned one is refused then, since its digest and identity must describe the real file. Without it, the sandbox finds `docker` on `PATH` when it is built and runs it under that name; it throws if there is none, and before a command if the name then leads to another file. Before every command, and every call, it checks that the file is still a regular, executable, non-symlink file with the same identity, and the same SHA-256 when one is given. A refusal names the file and the fix, such as `Docker executable <path> is missing or not executable (ENOENT).`, and comes before any container exists.

File operations use a host-side `LocalSandbox` with the same policy. Docker commands are checked against the command allowlist, the shell-line denylist and resolved forbidden-path references, command-token rules and command-approval rules before the container starts. Read-only mounts and post-command mutation checks apply according to the policy; these controls do not provide unconditional forbidden-path read isolation. Local `confineShell`, `extraWritablePaths`, `kernelReadableProtectedPaths`, `confinedDeletePrograms`, `egressAllowedPorts`, `unattended` and `tempDirectory` settings do not configure command confinement inside the container.

- [BEHAVIOUR] Each `antiLeak.readOnlyPaths` entry that exists in the root, as a regular file or a directory reached without a link, is mounted read-only over the workspace (`--mount type=bind,…,readonly`). A command's write to it fails with `Read-only file system`, and its removal with `Resource busy`. An entry that does not exist when the command starts, or is reached through a link, is copied before the command and put back after it, as in a local sandbox without confinement.

<!-- include: examples/docs/components/sandbox/options/docker-sandbox-policy/docker.ts#L8-L43 -->
```ts
export async function main(dockerExecutable = "/usr/bin/docker") {
  const root = await mkdtemp(join(tmpdir(), "omega-docker-"));
  const policy: DockerSandboxPolicy = {
    mode: "docker",
    image: "node:22-slim", // (1)
    root,
    network: "none", // (2)
    inheritEnv: false,
    containerWorkspaceRoot: "/src", // (3)
    dockerExecutable, // (4)
    antiLeak: { forbiddenPaths: [".env"] }
  };
  const lines: string[] = [];
  const attempt = async (label: string, run: () => unknown) => {
    try {
      await run();
      lines.push(`${label}: ok`);
    } catch (error) {
      lines.push(`${label}: ${(error as Error).message}`);
    }
  };
  try {
    const sandbox = new DockerSandbox(policy);
    await attempt("writeFile notes.md", () => sandbox.writeFile("notes.md", "# Notes\n"));
    await attempt("writeFile ../x", () => sandbox.writeFile("../x", "x"));
    await attempt("readFile .env", () => sandbox.readFile(".env"));
    await attempt("containerWorkspaceRoot src", () =>
      new DockerSandbox({ ...policy, containerWorkspaceRoot: "src" }));
    await attempt("dockerExecutable docker", () =>
      new DockerSandbox({ ...policy, dockerExecutable: "docker" }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. Required: the image every command runs in.
2. Without this the container gets the `bridge` network.
3. Mounted here instead of `/workspace`.
4. An absolute path to the Docker CLI, checked before every call.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/docker-sandbox-policy/docker.ts -->
```text
writeFile notes.md: ok
writeFile ../x: Sandbox path escapes root: ../x
readFile .env: Sandbox anti-leak policy forbids read of protected path: .env
containerWorkspaceRoot src: Docker container workspace root must be a normalized absolute POSIX path below /.
dockerExecutable docker: Docker executable must be a normalized absolute path.
```

This example starts no container, so it exercises what runs on the host. `sandbox.run(...)` on the same object needs Docker running and the image available, and returns the same result shape as `LocalSandbox.run`. The `live-containers` CI job runs `DockerSandbox` in real containers, in the live test of `packages/core/src/sandbox.test.ts`.

To pin the Docker CLI, capture its digest and file identity when you deploy, and pass them with the path:

<!-- include: examples/docs/components/sandbox/options/docker-sandbox-policy/pinned-executable.ts#L3-L22 -->
```ts
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { DockerSandbox } from "@omega/core";

export async function main(root: string, dockerPath = "/usr/bin/docker") {
  const info = await stat(dockerPath, { bigint: true });
  const sandbox = new DockerSandbox({
    mode: "docker",
    image: "node:22-slim",
    root,
    network: "none", // (1)
    inheritEnv: false,
    dockerExecutable: {
      path: dockerPath,
      sha256: createHash("sha256").update(await readFile(dockerPath)).digest("hex"), // (2)
      fileIdentity: { device: info.dev, inode: info.ino } // (3)
    }
  });
  return sandbox.run({ command: "node", args: ["--version"] }); // (4)
}
```

<!-- annotations -->
1. The container gets `--network none`. Any other value, or none, gives `--network bridge`.
2. Checked before every call; the file is hashed again only when its size, mode, or change or modification time differs from the last check.
3. The device and inode of the file you trust: a different file at the same path is refused.
4. The container flags go on a `docker create` call, which this `run` makes first.

The test runs this against a stand-in Docker CLI that records its arguments and fails `create`, as a CLI with no daemon does. It asserts:

- the `create` call carries `--network none`, and `--network bridge` when `network` is unset, with `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 256` and the root mounted at `/workspace`;
- the CLI's own error comes back as a result with exit code 1, not as a throw;
- after the binary changes, a wrong `sha256` is refused with `Trusted Docker executable SHA-256 verification failed: <path> does not match the pinned sha256.`, and a wrong `fileIdentity` with `Trusted Docker executable file identity changed: <path> is no longer the file the sandbox was built with.`, and no refused call reaches the CLI;
- a `sha256` that is not 64 hexadecimal characters throws when the sandbox is built.

A refused command rejects with that error itself, before the sandbox reserves a container, so a second command on the same sandbox is refused with the same message.

`docker create` has the rest of the command's start budget: the command's timeout, 60 seconds at most. Docker pulls a missing image inside it, and prepares the first container of a freshly pulled one. The other calls around a container, such as inspecting and removing it, get 5 seconds each. A command whose image is missing and cannot be pulled in that budget times out; run `docker pull <image>` first.

The budget is the same for every `DockerSandbox` command, the containers of its executed verifier included. The Terminal-Bench Docker workspace of `@omega/bench` makes its own `docker create` calls, with its own budgets.

<details><summary>Source</summary>

The two fields (`packages/core/src/sandbox.ts:2063-2065`); their validation (`packages/core/src/sandbox.ts:6635-6650`, `packages/core/src/sandbox.ts:3076-3107`); a symlinked path is resolved, or a pinned one refused, when the sandbox is built (`packages/core/src/sandbox-docker-preflight.ts:46-85`), and each refusal before a call names the file (`packages/core/src/sandbox-docker-preflight.ts:88-105`); the digest is recomputed only when the file's stat signature changes (`packages/core/src/sandbox.ts:3162-3168`); the `create` flags and the network mode (`packages/core/src/sandbox.ts:2336-2378`, `packages/core/src/sandbox.ts:7073-7075`); the start budget `docker create` gets (`packages/core/src/sandbox.ts:2382-2388`, `packages/core/src/sandbox.ts:3779-3794`, `packages/core/src/sandbox.ts:6317-6321`) and the other calls' 5 seconds (`packages/core/src/sandbox.ts:3766-3777`, `packages/core/src/sandbox.ts:5342`); the checks a command gets (`packages/core/src/sandbox.ts:2284-2296`); the file operations (`packages/core/src/sandbox.ts:2957-2986`, `packages/core/src/sandbox.ts:2711-2734`).

</details>

## SandboxRunCommand

The argument of `sandbox.run(command)` and `sandbox.inspectCommand(command)`. Tools pass it to `context.sandbox`; `LocalSandbox` and `DockerSandbox` take the same fields.

<!-- fields: SandboxRunCommand -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `command` | `string` | Yes | — | The program to run, such as `"node"` or `"git"`. It is started directly, not through a shell. |
| `args` | `string[]` | No | — | The program's arguments, passed as separate words with no shell expansion. |
| `cwd` | `string` | No | — | The working directory, relative to the sandbox root. It must stay inside the root; defaults to the root. |
| `timeoutMs` | `number` | No | — | How long the command may run, in milliseconds, before it is stopped; `0` means no limit. The local sandbox uses the smaller of this and the policy's `timeoutMs`, and 30000 when neither is set. |
| `env` | `Record<string, string>` | No | — | Environment variables for this command. They override the policy's `env` and `secretEnv` values. |
| `stdin` | `string` | No | — | Text written to the command's standard input, which is then closed. |
| `signal` | `AbortSignal` | No | — | Stops the command when it fires. The result then has `cancelled: true` and exit code 130; a signal that has already fired returns that result without starting the command. |
| `onStdoutChunk` | `(chunk: string) => void \| Promise<void>` | No | — | Called with each chunk of standard output as it arrives, before the command finishes. |
| `onStderrChunk` | `(chunk: string) => void \| Promise<void>` | No | — | Called with each chunk of standard error as it arrives, before the command finishes. |
| `maxOutputBytes` | `number` | No | — | The most bytes of standard output, and separately of standard error, the result keeps; the smaller of this and the policy's `maxOutputBytes` applies (`SandboxPolicy.maxOutputBytes`). The chunk observers still see every byte. |
| `outputEncoding` | `"utf8"` \| `"cp437"` \| `"cp850"` \| `"windows-1252"` | No | — | Decodes local command output; by default UTF-8, and on Windows the console code page for output that is not UTF-8. |

<!-- /fields -->

- **`command` and `args`** are an argv. To run a shell line, run `bash` with `-lc` and the line, as the built-in `shell` tool does; the shell-line guard then checks every program and path in the line ([Sandbox](sandbox.md#the-shell-line-guard)).
- **`cwd`** must stay inside the root; [root](#root) shows the refusal.
- **`timeoutMs`** combines with the policy's: the shorter wins, and a command's own `0` turns the limit off. [timeoutMs](#timeoutms) runs each case.
- **`env`** is applied last, after the minimal or inherited environment, the policy's `env` and `secretEnv`, so a command's value wins. [env, inheritEnv and secretEnv](#env-inheritenv-and-secretenv) covers the rest.
- **`maxOutputBytes`** combines with the policy's: the smaller wins. [maxOutputBytes](#maxoutputbytes) shows the cut.
- **`stdin`** is written and then standard input is closed. Without it, standard input is closed at once, so a program that waits for input sees end of file.
- **`signal`** stops the command's process group with `SIGTERM`, then `SIGKILL` 1.5 seconds later. The result has `cancelled: true` and exit code 130. A signal that is already aborted does not start the command.
- **`onStdoutChunk` and `onStderrChunk`** see output while the command runs, one call at a time. While an async callback runs, later output is held for the next call, up to 65,536 characters. The callbacks miss the rest; the result's `stdout` and `stderr` still hold all of it, up to `maxOutputBytes`. `run` resolves after the last call returns, or 100 ms after the command ends. A callback that throws is ignored.

<!-- include: examples/docs/components/sandbox/options/sandbox-run-command/run-command.ts#L8-L49 -->
```ts
const node = (code: string) => ({ command: "node", args: ["-e", code] });

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-run-"));
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false, env: { TIER: "policy" } });
  try {
    const piped = await sandbox.run({
      ...node("process.stdin.pipe(process.stdout)"),
      stdin: "order A-1042" // (1)
    });
    const tier = await sandbox.run({
      ...node("console.log(process.env.TIER)"),
      env: { TIER: "command" } // (2)
    });

    const events: string[] = [];
    const streamed = await sandbox.run({
      ...node("console.log('step 1'); setTimeout(() => console.error('step 2'), 300)"),
      onStdoutChunk: (chunk) => { events.push(`stdout: ${chunk.trim()}`); }, // (3)
      onStderrChunk: (chunk) => { events.push(`stderr: ${chunk.trim()}`); }
    });
    events.push(`result: exit ${streamed.exitCode}`);

    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);
    const stopped = await sandbox.run({
      ...node("setTimeout(() => {}, 10000)"),
      signal: cancel.signal // (4)
    });

    const lines = [
      `stdin:     ${piped.stdout}`,
      `env:       ${tier.stdout.trim()}`,
      ...events.map((event) => `live:      ${event}`),
      `cancelled: exit ${stopped.exitCode}, cancelled=${stopped.cancelled}, timedOut=${stopped.timedOut}`
    ];
    for (const line of lines) console.log(line);
    return { piped, tier, streamed, events, stopped };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. Piped to the program's standard input.
2. The policy sets `TIER=policy`; the command's own value wins.
3. Called with each piece of output as it arrives, before `run` resolves.
4. Aborted after 200 ms; the command would have run for 10 seconds.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-run-command/run-command.ts -->
```text
stdin:     order A-1042
env:       command
live:      stdout: step 1
live:      stderr: step 2
live:      result: exit 0
cancelled: exit 130, cancelled=true, timedOut=false
```

The test also checks that the first chunk arrives while the command is still running, that a callback that throws leaves the result the same, and that an already-aborted signal returns `Command cancelled before start.` without starting anything.

### SandboxCommandResult

What `run` resolves with. A command that fails, or cannot start, is a result, not a throw; `run` throws only for a policy refusal.

<!-- fields -->
| Name | Type | Description |
| --- | --- | --- |
| `exitCode` | `number` | The program's exit code. 130 when `signal` stopped it; 1 when it could not start or was killed by a signal. |
| `stdout` | `string` | Everything written to standard output, up to `maxOutputBytes`; past it, the first and last halves with a marker line between them. |
| `stderr` | `string` | Everything written to standard error, kept the same way; the spawn error when it could not start, and `Command cancelled.` when it was cancelled and wrote nothing. |
| `timedOut` | `boolean` | `true` when the timeout stopped it. |
| `timeoutMs` | `number` | The limit that applied; `0` means none. |
| `cancelled` | `boolean` | `true` when `signal` stopped it; absent otherwise. |
| `truncated` | `boolean` | `true` when `stdout` or `stderr` lost bytes to `maxOutputBytes`; absent when both are complete. |
| `stdoutTotalBytes` | `number` | Every byte the command wrote to standard output, kept or not; set with `truncated`, and by a managed exec whose output cap kept only the start. |
| `stderrTotalBytes` | `number` | Every byte the command wrote to standard error, kept or not; set like `stdoutTotalBytes`. |

`LocalSandbox.run` and `DockerSandbox.run` keep at most `maxOutputBytes` of each stream in memory (16 MiB when unset), whatever a command prints. A program that does not exist gives exit code 1 and an `ENOENT` message in `stderr`.

<details><summary>Source</summary>

The two types (`packages/core/src/types.ts:2223-2257`, `packages/core/src/types.ts:2285-2329`). `LocalSandbox.run` passes every field to the spawn (`packages/core/src/sandbox.ts:998-1016`), after the environment is built with the command's `env` last (`packages/core/src/sandbox.ts:7005-7031`). The spawn, its cancellation, exit codes and messages (`packages/core/src/sandbox.ts:6428-6620`, `packages/core/src/sandbox.ts:6582-6596`); the output callbacks (`packages/core/src/sandbox.ts:6483-6580`); the timeout rule (`packages/core/src/sandbox.ts:6298-6311`).

</details>

## File operation options

The optional file operations of the [`Sandbox` interface](sandbox.md#the-sandbox-interface) take these options. `LocalSandbox` implements every one, and `DockerSandbox` passes them to a `LocalSandbox` on the same root. Each runs the same root and `antiLeak` checks as `writeFile`: a listing is checked as a `list`, and a move, copy or delete as a write of every path it touches.

<!-- fields: SandboxListEntriesOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `maxFileMetadataEntries` | `number` | No | — | Maximum regular-file entries for which size/mtime metadata should be loaded. Names and kinds are still returned for every entry. Omit to retain metadata for every regular file. |
| `metadataDeadlineAtMs` | `number` | No | — | Absolute epoch-millisecond deadline after which no additional metadata calls are started. |

<!-- /fields -->

<!-- fields: SandboxBoundedListEntriesOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `maxEntries` | `number` | Yes | — | Maximum entries retained in memory. The implementation returns the lexical first N. |
| `deadlineAtMs` | `number` | No | — | Absolute epoch-millisecond deadline for directory enumeration and metadata work. |
| `maxFileMetadataEntries` | `number` | No | — | Maximum regular-file entries for which size/mtime metadata should be loaded. Names and kinds are still returned for every entry. Omit to retain metadata for every regular file. |
| `metadataDeadlineAtMs` | `number` | No | — | Absolute epoch-millisecond deadline after which no additional metadata calls are started. |

<!-- /fields -->

- **`maxFileMetadataEntries`** limits how many regular files get `size` and `modifiedAt`, taken in name order. Every entry still has its name and kind. Unset, every file gets them. A value that is not a non-negative integer makes the call throw.
- **`metadataDeadlineAtMs`** is a time in epoch milliseconds after which no more metadata is read, so files reached later have no `size`.
- **`maxEntries`**, required by `listEntriesBounded`, keeps the first entries by name after the whole directory has been read, so the result does not depend on the order the file system returns. When there were more, the result says `truncated: true` and `stopReason: "entry_limit"`, with the exact `totalEntries`. It must be a positive integer.
- **`deadlineAtMs`** stops a bounded listing. Past it, `listEntriesBounded` returns no entries, `complete: false` and `stopReason: "deadline"`, not a partial sample. It also caps `metadataDeadlineAtMs`.

<!-- fields: SandboxMoveOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `overwrite` | `boolean` | No | — | Replace an existing destination. Default false: an existing destination is an error. |

<!-- /fields -->

- **`overwrite`** lets `moveFile` and `copyFile` replace an existing destination. By default one is refused with `Sandbox destination already exists`. Neither can move or copy the root, and `copyFile` refuses a directory.

<!-- fields: SandboxDeleteDirectoryOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `recursive` | `boolean` | No | — | Remove children too. Default false: a non-empty directory is an error. |

<!-- /fields -->

- **`recursive`** lets `deleteDirectory` remove a directory with contents. Without it, a non-empty directory fails with the file system's `ENOTEMPTY` error. The root is refused in every case.

<!-- include: examples/docs/components/sandbox/options/sandbox-file-operations/file-operations.ts#L8-L34 -->
```ts
const attempt = (work: Promise<unknown>) =>
  work.then(() => "done", (error: NodeJS.ErrnoException) => error.code ?? error.message);

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-files-"));
  const sandbox = new LocalSandbox({ mode: "local", root });
  try {
    for (const name of ["d.log", "b.log", "a.log", "c.log"]) await sandbox.writeFile(`logs/${name}`, name);

    const listed = await sandbox.listEntries("logs", { maxFileMetadataEntries: 1 }); // (1)
    const sized = listed.filter((entry) => entry.size !== undefined).map((entry) => entry.name);
    const bounded = await sandbox.listEntriesBounded("logs", { maxEntries: 2 }); // (2)
    const refused = await attempt(sandbox.moveFile("logs/a.log", "logs/b.log")); // (3)
    const replaced = await attempt(sandbox.moveFile("logs/a.log", "logs/b.log", { overwrite: true }));
    const kept = await attempt(sandbox.deleteDirectory("logs")); // (4)
    const removed = await attempt(sandbox.deleteDirectory("logs", { recursive: true }));

    console.log(`listEntries:        ${listed.length} entries, size loaded for ${sized.join(", ")}`);
    const names = bounded.entries.map((entry) => entry.name).join(", ");
    console.log(`listEntriesBounded: ${names}; truncated=${bounded.truncated}, total ${bounded.totalEntries}`);
    console.log(`moveFile:           ${refused.split(" (")[0]}; with overwrite: ${replaced}`);
    console.log(`deleteDirectory:    ${kept}; with recursive: ${removed}`);
    return { listed, bounded, refused, replaced, kept, removed };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. Size and time for one file, `a.log`, the first by name.
2. The first two entries by name, and a note that there were more.
3. Refused: `b.log` exists. The next line passes `overwrite`.
4. Refused: `logs` still holds files. The next line passes `recursive`.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-file-operations/file-operations.ts -->
```text
listEntries:        4 entries, size loaded for a.log
listEntriesBounded: a.log, b.log; truncated=true, total 4
moveFile:           Sandbox destination already exists: logs/b.log; with overwrite: done
deleteDirectory:    ENOTEMPTY; with recursive: done
```

The test also checks that a past `deadlineAtMs` returns the `deadline` receipt, that a past `metadataDeadlineAtMs` leaves every `size` unset, that `copyFile` takes `overwrite` the same way, and that the root and invalid limits are refused.

`beginExecutedVerificationAttempt(options)` takes one more option object. The runtime calls it for the `executed_spec` verifier ([verification](runtime-and-context-options.md#verification-adversarialverify-and-executedverifiertaskeligibility)), and `DockerSandbox` is the only built-in sandbox that has it:

<!-- fields: SandboxExecutedVerificationAttemptOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `signal` | `AbortSignal` | No | — | Cancels staging before untrusted verification begins. |

<!-- /fields -->

signal is the run cancellation signal when the runtime supplies one. DockerSandbox checks it before staging and combines it with its own snapshot-staging timeout. Route B does not pass the verification invocation's deadline signal into this method.

<details><summary>Source</summary>

The option types (`packages/core/src/types.ts:2394-2397`, `packages/core/src/types.ts:2410-2446`). `LocalSandbox` validates and applies them (`packages/core/src/sandbox.ts:1468-1629`, `packages/core/src/sandbox.ts:1676-1741`), and `DockerSandbox` passes them on (`packages/core/src/sandbox.ts:2732-2777`). The runtime passes the run's signal (`packages/core/src/runtime.ts:4255-4257`), and `DockerSandbox` checks it before staging and while staging (`packages/core/src/sandbox.ts:2795-2821`, `packages/core/src/sandbox.ts:4216-4286`).

</details>

## SandboxKernelRulesInput

`deriveSandboxKernelRules(input)` returns the kernel rules a confined shell runs under, and `LocalSandbox` calls it with its policy. Call it yourself to show or test what a policy will enforce, as the [kernel rules](sandbox.md#kernel-rules-what-no-spawned-program-can-do) example does.

<!-- fields: SandboxKernelRulesInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `root` | `string` | Yes | — | The sandbox root; relative protected paths resolve against it, and it always counts as writable. |
| `protectedPaths` | `string[]` | No | — | The policy's `antiLeak.forbiddenPaths` (relative to the root, or absolute). |
| `commandDenylist` | `string[]` | No | — | The policy's `commandDenylist`. |
| `readOnlyPaths` | `string[]` | No | — | The policy's `antiLeak.readOnlyPaths` (relative to the root, or absolute inside it). |
| `writableRoots` | `string[]` | No | — | Canonical paths a confined command may write to. Any ancestor of a protected path inside one of them could be renamed away, so it is anchored. The root always counts as writable. |
| `kernelReadableProtectedPaths` | `string[]` | No | — | Secret entries the operator has downgraded to write-only: reads restored, writes still denied. The one exit for a workspace whose toolchain must read a secret-class entry (a custom credentials file, say) short of turning confinement off entirely. Entries that are not secret protected paths are ignored — `.env` and `secrets` are toolchain-readable already. |
| `gitConfine` | `(command, args) => …` | No | — | How to run the `git ls-files` probe that finds tracked secrets. `git` reads the WORKSPACE's own `.git/config`, which the workspace author controls, and a config key such as `core.fsmonitor` runs a program on index read — so this probe is itself a launcher. When confinement is active the caller passes a wrapper that runs it under the kernel profile; the env/arg hardening in `gitTrackedUnder` runs regardless. Omitted: run unwrapped (host has no mechanism). |
| `skipTrackedSecretProbe` | `boolean` | No | — | Skip the tracked-secret `git ls-files` probe (operator downgrades still apply). Used to derive the BASE rules whose profile the probe itself runs under, without recursing. |
| `defaultSecretPaths` | `string[]` | No | — | Absolute secret paths the sandbox adds whatever the policy names (the home directory's credential stores). Denied like a secret protected path and downgradable the same way, but never passed to the tracked-secret `git` probe: a workspace's index must not reopen a user's credentials. |

<!-- /fields -->

- **`root`** is the sandbox root. Relative protected paths resolve against it, and it counts as writable in every case, so it is also anchored in every case.
- **`protectedPaths`** are the policy's `antiLeak.forbiddenPaths`, relative to the root or absolute. Each gets a kernel class.
- **`commandDenylist`** is the policy's denylist. System-control programs on it are denied exec by name; the text guard handles the rest.
- **`writableRoots`** are the canonical directories a confined command may write to. `LocalSandbox` passes the root, `extraWritablePaths` and the temp directories. Every ancestor of a protected path inside one of them is anchored, so the path cannot be renamed away.
- **`kernelReadableProtectedPaths`** is the policy field of that name: secret entries whose reads are restored while writes stay denied. An entry that is not a secret protected path is ignored.
- **`defaultSecretPaths`** adds absolute paths to the secrets that confined commands cannot read or write. `LocalSandbox` uses it for credential stores in the home directory. The Git probe skips these stores even if the workspace tracks their files; an explicit `kernelReadableProtectedPaths` entry can still restore reads. When you call `deriveSandboxKernelRules` directly, omitting the list adds no paths. Blank and relative entries are ignored.
- **`gitConfine`** wraps the `git ls-files` probe that finds tracked secret files. Their reads are restored, because git keeps their contents in `.git` anyway. `git` reads the workspace's own `.git/config`, which can make it start programs, so `LocalSandbox` passes a wrapper that runs it under the kernel profile. Unset, the probe runs unwrapped; its environment and flags are hardened either way.
- **`skipTrackedSecretProbe`** skips that probe, and downgrades from `kernelReadableProtectedPaths` still apply. Without a `.git` directory the probe finds nothing, and when `git` fails no reads are restored.

<!-- include: examples/docs/components/sandbox/options/sandbox-kernel-rules-input/rules-input.ts#L10-L39 -->
```ts
export async function main() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-rules-")));
  const root = join(base, "app");
  const cache = join(base, "cache");
  await mkdir(join(root, "creds"), { recursive: true });
  await writeFile(join(root, "creds", "ci.pub"), "ssh-ed25519 AAAA");
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "creds/ci.pub"]); // tracked, so its contents are in .git
  const probes: string[] = [];
  try {
    const rules = deriveSandboxKernelRules({
      root,
      protectedPaths: [".ssh", "creds", ".env", join(cache, "tokens")],
      writableRoots: [cache], // (1)
      kernelReadableProtectedPaths: [".ssh", ".env"], // (2)
      gitConfine: (command, args) => { // (3)
        probes.push(`${command} ${args.slice(args.indexOf("ls-files")).join(" ")}`);
        return { command, args };
      }
    });
    const show = (path: string) => relative(base, path) || ".";
    const readable = rules.readableSecrets.map((s) => `${show(s.path)} (${s.reason})`);
    console.log(`no move:  ${[...new Set(rules.anchoredPaths.map(show))].join(", ")}`);
    console.log(`readable: ${[...new Set(readable)].join(", ")}`);
    console.log(`probe:    ${probes.join("; ")}`);
    return { rules, probes, base, root };
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. `cache` is writable and holds a protected path, so it is anchored.
2. `.ssh` becomes readable. `.env` is ignored, because it is not a secret entry.
3. Called with the probe's command line; it returns the command to run, here identical.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-kernel-rules-input/rules-input.ts -->
```text
no move:  app, cache
readable: app/.ssh (operator-downgrade), app/creds/ci.pub (git-tracked)
probe:    git ls-files -z --stage -- .ssh creds
```

The test also checks that without `writableRoots` the cache is not anchored, and that with `skipTrackedSecretProbe` the wrapper is not called.

<details><summary>Source</summary>

The type (`packages/core/src/sandbox-kernel-rules.ts:162-202`) and the derivation (`packages/core/src/sandbox-kernel-rules.ts:204-291`); the restored reads (`packages/core/src/sandbox-kernel-rules.ts:293-342`); the hardened probe (`packages/core/src/sandbox-kernel-rules.ts:344-400`). What `LocalSandbox` passes (`packages/core/src/sandbox-shell-confinement.ts:511-539`). Home credential stores (`packages/core/src/sandbox-shell-confinement.ts:102-119`), their exclusion from the Git probe (`packages/core/src/sandbox-kernel-rules.ts:237-258`), and explicit read exceptions (`packages/core/src/sandbox-kernel-rules.ts:324-329`).

</details>

<!-- evidence: unit -->
## Harness sandbox options

The governed runtime that `defineHarness` starts runs commands through a sandbox provider. These types configure it: `sandboxOptions` for the local provider, the `SandboxWorkspaceSpec` of each workspace, the `SandboxExecInput` of each command, and `container` for the container provider.

### HarnessOsSandboxOptions

`HarnessConfig.sandboxOptions` configures the local provider, the default `sandbox: "local"`.

<!-- fields: HarnessOsSandboxOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `baseDir` | `string` | No | — | Directory under which workspaces are created. When absent, the operating system's temp directory. |
| `defaultTimeoutMs` | `number` | No | `30000` | Timeout for a command that sets none, in milliseconds. |
| `maxOutputBytes` | `number` | No | `1000000` | Most bytes of stdout, and of stderr, kept per command. Output past it is dropped and the result is marked `truncated`. |

<!-- /fields -->

- `baseDir` is the directory each process's workspace is created in. It defaults to the OS temp directory.
- `defaultTimeoutMs` limits a command that sets no `timeoutMs`; the default is 30 seconds. A command past it is killed and returns `timedOut: true`.
- `maxOutputBytes` caps what is kept of stdout, and separately of stderr; the default is 1,000,000 bytes. The rest is dropped and the result says `truncated: true`.

`createLocalSandboxProvider(config)`, the local provider built in code, takes the same three fields as a `SandboxProviderConfig`, with the same defaults; `defineHarness` passes `sandboxOptions` to it.

<!-- fields: SandboxProviderConfig -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `baseDir` | `string` | No | `os.tmpdir()` | Base directory under which `fs.mkdtemp` workspaces are created. Default `os.tmpdir()`. |
| `defaultTimeoutMs` | `number` | No | `30000` | How long a command may run, in milliseconds, when its exec input sets no `timeoutMs`. |
| `maxOutputBytes` | `number` | No | `1000000` | The most bytes of output kept per command when its exec input sets no `maxOutputBytes`. |

<!-- /fields -->

<!-- include: examples/docs/components/sandbox/options/harness-os-sandbox-options/sandbox-options.ts#L8-L40 -->
```ts
export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-harness-"));
  const baseDir = join(rootDir, "workspaces");
  const harness = await defineHarness({
    name: "sandbox-options",
    rootDir,
    sandbox: "local",
    sandboxOptions: { baseDir, defaultTimeoutMs: 1_000, maxOutputBytes: 64 } // (1)
  }).start();
  try {
    const probe = harness.defineAgentProcess({
      name: "probe",
      duty: "show the sandbox defaults",
      budget: { maxCostUsd: 0.1 },
      main: async (ctx) => {
        const node = (code: string) => ctx.exec({ command: "node", args: ["-e", code] });
        const loud = await node("console.log('x'.repeat(500))");
        const slow = await node("setTimeout(() => {}, 5000)");
        return {
          workspaceParent: basename(dirname(ctx.workspace.rootDir)),
          loud: { bytes: loud.stdout.length, truncated: loud.truncated },
          slow: { timedOut: slow.timedOut }
        };
      }
    });
    const run = await probe.start();
    console.log(JSON.stringify(run.value));
    return run.value;
  } finally {
    await harness.stop();
    await rm(rootDir, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. Workspaces under `baseDir`, a 1-second default limit and a 64-byte output cap.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/harness-os-sandbox-options/sandbox-options.ts -->
```text
{"workspaceParent":"workspaces","loud":{"bytes":64,"truncated":true},"slow":{"timedOut":true}}
```

<details><summary>Source</summary>

The type (`packages/core/src/harness-os/runtime/types.ts:300-318`) and the provider defaults (`packages/core/src/harness-os/sandbox/exec.ts:14-18`).

</details>

### SandboxWorkspaceSpec

The argument of `provider.createWorkspace(spec)`, which makes a fresh workspace directory. Every field is optional.

<!-- fields: SandboxWorkspaceSpec -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `label` | `string` | No | — | A label recorded on the workspace. |
| `prefix` | `string` | No | — | The prefix of the workspace directory's name. The local provider uses `omega-sbx-` when absent. |
| `baseDir` | `string` | No | — | The directory the workspace is created under. When absent, the provider's `baseDir`. |
| `files` | `Readonly<Record<string, string \| Uint8Array>>` | No | — | Files written into the new workspace, as relative path to contents. |
| `fileModes` | `Readonly<Record<string, number>>` | No | — | Optional POSIX permissions (0000-0777) for seeded files; apply after writing, independent of umask. |
| `ownershipScope` | `string` | No | — | Durable ownership namespace used only by providers that support restart adoption. |

<!-- /fields -->

- **`baseDir`** is the directory the workspace is made in, created if missing. When absent, the provider's own `baseDir`. The workspace is a direct child of it, and a later adoption must name the same directory.
- **`prefix`** starts the directory's name, and a random suffix follows. The local provider uses `omega-sbx-` when absent, replaces characters other than letters, digits, `.`, `_` and `-` with `-`, and adds a trailing `-`.
- **`label`** is copied onto the returned handle as `workspace.label`. The provider does nothing else with it.
- **`files`** are written into the workspace before the handle is returned, as text or bytes by relative path. A path that leaves the workspace fails with `Sandbox path escapes workspace root`, and the half-made workspace is removed.
- **`fileModes`** maps seeded file paths to integer POSIX permissions from `0o000` to `0o777`. The local provider applies each mode with `chmod` after writing, independently of umask. Omit a path or the whole map to keep normal file-creation permissions; entries without a matching `files` key are ignored. Set a mode when restoring executable files or exact snapshot permissions. Invalid modes reject creation with `SandboxError` code `invalid_workspace`; write or permission failures also reject, and the provider attempts workspace cleanup. This describes the local provider; confirm support before relying on modes with another provider.
- **`ownershipScope`** names who owns the workspace, such as a tenant or a session. The local provider writes it, with a random recovery token, to an ownership record in `.omega-sandbox-ownership/` under the base, and records `"local"` when it is absent. A provider started after a restart adopts a saved handle only when the adopter names the same base and scope; otherwise `adoptWorkspace` throws a `SandboxError` with the code `workspace_recovery_refused`.
- **Set `ownershipScope`** whenever workspaces of different owners share a base, so a handle saved for one owner cannot be adopted under another's name. It must be 1 to 256 characters, with no surrounding spaces or control characters.

<!-- include: examples/docs/components/sandbox/options/sandbox-workspace-spec/ownership-scope.ts#L8-L42 -->
```ts
export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-spec-"));
  const tenantBase = join(root, "tenant-a");
  const before = createLocalSandboxProvider();
  const workspace = await before.createWorkspace({
    baseDir: tenantBase, // (1)
    prefix: "ticket-",
    label: "ticket-7",
    files: { "notes.md": "Refund approved." },
    ownershipScope: "tenant-a" // (2)
  });
  const saved = JSON.parse(JSON.stringify(workspace)); // (3)

  const after = createLocalSandboxProvider(); // (4)
  if (!supportsWorkspaceAdoption(after)) throw new Error("this provider cannot adopt workspaces");
  const approvedBaseDir = tenantBase;
  let refusal = "adopted";
  try {
    await after.adoptWorkspace(saved, { approvedBaseDir, ownershipScope: "tenant-b" }); // (5)
  } catch (error) {
    if (!(error instanceof SandboxError)) throw error;
    refusal = error.code;
  }
  const adopted = await after.adoptWorkspace(saved, { approvedBaseDir, ownershipScope: "tenant-a" });
  try {
    const notes = await after.exec(adopted, { command: "cat", args: ["notes.md"] });
    console.log(`created:  ${workspace.label}, ${basename(workspace.rootDir).slice(0, 7)}..., in ${basename(tenantBase)}/`);
    console.log(`tenant-b: ${refusal}`);
    console.log(`tenant-a: adopted, notes.md says ${JSON.stringify(notes.stdout)}`);
    return { workspace, refusal, adopted, notes };
  } finally {
    await after.destroyWorkspace(adopted);
    await rm(root, { recursive: true, force: true });
  }
}
```

<!-- annotations -->
1. Made under `tenant-a/`, with a `ticket-` name, a label and one seeded file.
2. The owner recorded for this workspace.
3. The handle as a store would save it: plain JSON, with its recovery token.
4. A new provider, as after a restart.
5. The same handle, adopted under a different owner.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/sandbox-workspace-spec/ownership-scope.ts -->
```text
created:  ticket-7, ticket-..., in tenant-a/
tenant-b: workspace_recovery_refused
tenant-a: adopted, notes.md says "Refund approved."
```

The test also checks that a workspace made with no scope is refused under `tenant-a` and adopted under `"local"`.

`adoptWorkspace(handle, options)` is an optional provider method; `supportsWorkspaceAdoption(provider)` says whether a provider has it, and the local provider does. Its options are both required:

<!-- fields: SandboxWorkspaceAdoptionOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `approvedBaseDir` | `string` | Yes | — | Exact base under which the workspace was originally approved for creation. |
| `ownershipScope` | `string` | Yes | — | Tenant/ownership namespace that must match the provider's durable ownership record. |

<!-- /fields -->

- **`approvedBaseDir`** is the base the workspace was created under, taken from your own configuration rather than from the saved handle. The ownership record is read from it, and the handle's root must be a direct child of it.
- **`ownershipScope`** must equal the scope the workspace was created with.

Adoption also checks the handle's id, root, creation time and recovery token against the record, and the directory's device and inode. Any mismatch is the same refusal.

<details><summary>Source</summary>

The spec (`packages/core/src/harness-os/sandbox/types.ts:17-30`) and the adoption options and capability (`packages/core/src/harness-os/sandbox/types.ts:51-74`). The local provider's `createWorkspace`, with the default scope and the cleanup on a failed file (`packages/core/src/harness-os/sandbox/local-provider.ts:145-193`), and `adoptWorkspace` (`packages/core/src/harness-os/sandbox/local-provider.ts:195-222`). The prefix rule (`packages/core/src/harness-os/sandbox/workspace.ts:203-210`) and the path check (`packages/core/src/harness-os/sandbox/workspace.ts:24-31`). The ownership record, its directory and the scope rule (`packages/core/src/harness-os/sandbox/local-workspace-ownership.ts:11`, `packages/core/src/harness-os/sandbox/local-workspace-ownership.ts:69-106`, `packages/core/src/harness-os/sandbox/local-workspace-ownership.ts:473-481`); the checks at adoption (`packages/core/src/harness-os/sandbox/local-workspace-ownership.ts:235-247`).

</details>

### SandboxExecInput

One command request to a provider, the argument of `provider.exec(workspace, input)` and of `ctx.exec(input)` in an agent process.

<!-- fields: SandboxExecInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `command` | `string` | Yes | — | The program to run. It must be a non-empty string; it is started directly, not through a shell. |
| `args` | `string[]` | No | — | The program's arguments, passed as separate words with no shell expansion. |
| `cwd` | `string` | No | — | The working directory, relative to the workspace root; it must stay inside the workspace. Defaults to the root. |
| `timeoutMs` | `number` | No | — | How long the command may run, in milliseconds, before it is stopped. When absent, the provider's `defaultTimeoutMs`. |
| `env` | `Readonly<Record<string, string>>` | No | — | Explicit nonsecret command configuration. Credential material must use the optional `SandboxSensitiveEnvironmentExecutor` capability instead. |
| `envPassthrough` | `string[]` | No | — | Names of host environment variables to copy into the command's environment, when they are set. |
| `stdin` | `string` | No | — | Text written to the command's standard input. |
| `maxOutputBytes` | `number` | No | — | The most bytes of output kept; the rest is cut and the result is marked truncated. When absent, the provider's `maxOutputBytes`. |
| `signal` | `AbortSignal` | No | — | Stops the command when it fires: the local provider terminates its process group (SIGTERM, then SIGKILL) and the container provider signals its container, so it stops early; a hosted provider only stops waiting, and the command runs on to its own timeout. When absent, the command cannot be cancelled from outside. |

<!-- /fields -->

- `command` and `args` are an argv: no shell parses them.
- `cwd` is a directory inside the workspace; one that leaves it is refused with `Sandbox path escapes workspace root: <cwd>`.
- The environment starts from `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP` and `LANG`, not the whole host environment. `env` adds explicit values; `envPassthrough` names host variables to forward, and a name the host does not set is skipped.
- `stdin` is written to the command's standard input.
- `timeoutMs` and `maxOutputBytes` override the provider's defaults for this command.
- `signal` cancels the command, and the result says `cancelled: true`, not `timedOut`. The local provider stops the command's process group; a [managed sandbox](../integrations/tools/hosted-sandboxes.md) only stops waiting for it.

<!-- include: examples/docs/components/sandbox/options/sandbox-exec-input/exec-input.ts#L11-L46 -->
```ts
export async function main() {
  process.env.DEMO_TOKEN = "demo-token"; // host variables
  process.env.OTHER = "not-forwarded";
  const baseDir = await mkdtemp(join(tmpdir(), "omega-provider-"));
  const provider = createLocalSandboxProvider({ baseDir });
  const workspace = await provider.createWorkspace({ files: { "src/input.txt": "hello" } });
  try {
    const env = await provider.exec(workspace, {
      command: "node",
      args: ["-e", PRINT],
      env: { GREETING: "hi" }, // (1)
      envPassthrough: ["DEMO_TOKEN"] // (2)
    });
    const stdin = await provider.exec(workspace, {
      command: "node",
      args: ["-e", "process.stdin.pipe(process.stdout)"],
      stdin: "piped in" // (3)
    });
    const cwd = await provider.exec(workspace, { command: "ls", cwd: "src" }); // (4)
    const capped = await provider.exec(workspace, {
      command: "node",
      args: ["-e", "console.log('x'.repeat(100))"],
      maxOutputBytes: 10 // (5)
    });
    const timeout = await provider.exec(workspace, {
      command: "node",
      args: SLEEP,
      timeoutMs: 200 // (6)
    });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);
    const cancelled = await provider.exec(workspace, {
      command: "node",
      args: SLEEP,
      signal: cancel.signal // (7)
    });
```

<!-- annotations -->
1. A fixed value for this command.
2. Forwarded from the host by name; `OTHER` is not, so the command prints `-` for it.
3. Piped to standard input.
4. Runs in `src/` inside the workspace.
5. Keeps 10 bytes of stdout and sets `truncated`.
6. Stops the command after 200 ms with `timedOut: true`.
7. Aborting the signal stops it with `cancelled: true`.

The test asserts each result: `hi demo-token -`, `piped in`, `input.txt`, ten `x` characters with `truncated: true`, and `timedOut` and `cancelled` on the last two.

<details><summary>Source</summary>

The type (`packages/core/src/harness-os/sandbox/types.ts:159-189`) and the scrubbed environment (`packages/core/src/harness-os/sandbox/exec.ts:17-18`, `packages/core/src/harness-os/sandbox/exec.ts:294-315`).

</details>

### ContainerSandboxOptions

`HarnessConfig.container` configures the container provider, used when `sandbox` is `"container"`. `runtime` names the container CLI; the other fields pass to `createContainerSandboxProvider` as they are.

<!-- fields: ContainerSandboxOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `runtime` | `string` | No | — | Runtime CLI binary path/name; maps to the provider's `binaryPath`. |
| `image` | `string` | No | `"alpine:latest"` | Image every workspace runs. Default `"alpine:latest"`. |
| `user` | `string` \| `null` | No | — | `--user` value (`"uid:gid"`). In the portable Linux default, an unset value uses the current uid:gid so recursive cleanup remains possible after container writes. On macOS/Colima the image default is retained because shared mounts commonly require it; the owner-private host base is still revalidated before cleanup. Dedicated-uid mode defaults to its proven numeric uid. Explicit `null` always uses the image default. |
| `memory` | `string` | No | — | `--memory` value (e.g. `"512m"`). Swap is pinned equal to it (swap disabled). |
| `network` | `"none"` \| `"bridge"` \| `"host"` | No | `"none"` | Default network posture. Default `"none"`. |
| `defaultTimeoutMs` | `number` | No | `60000` | Timeout for a command that sets none, in milliseconds. |
| `baseDir` | `string` | No | — | Base under which host `mkdtemp` workspaces are created. |
| `workspaceDeletion` | [`ContainerWorkspaceDedicatedUidDeletionCapabilityConfig`](#workspace-deletion-workspacedeletion) \| [`ContainerWorkspacePortableDeletionCapabilityConfig`](#workspace-deletion-workspacedeletion) | No | — | Workspace lifecycle authority. Omit for the owner-private portable POSIX mode; use `dedicated-uid` for multi-user Linux production. Windows is unsupported and always fails closed. |
| `containerRuntime` | `"docker"` \| `"podman"` \| `"auto"` | No | — | Container runtime choice. `auto` prefers Docker and falls back to Podman when Docker is absent. |
| `maxOutputBytes` | `number` | No | `1000000` | Most bytes of stdout, and of stderr, kept per command. Output past it is dropped and the result is marked `truncated`. |
| `cpus` | `string` | No | — | `--cpus` value (e.g. `"1"`, `"0.5"`). |
| `pidsLimit` | `number` | No | — | `--pids-limit` value. |
| `readOnlyRootfs` | `boolean` | No | `true` | Mount a read-only root fs with a `/tmp` tmpfs. Default `true`. |
| `tmpfsSize` | `string` | No | `"64m"` | tmpfs size for `/tmp` when `readOnlyRootfs` is on. Default `"64m"`. |
| `capDropAll` | `boolean` | No | `true` | Drop ALL Linux capabilities. Default `true`. |
| `noNewPrivileges` | `boolean` | No | `true` | `--security-opt no-new-privileges`. Default `true`. |
| `seccompProfile` | `string` | No | — | Explicit `--security-opt seccomp=<profile>` path or `"default"`. `"unconfined"` is always refused. |
| `apparmorProfile` | `string` | No | — | Explicit `--security-opt apparmor=<profile>` name. `"unconfined"` is always refused. |
| `userNamespace` | `"host"` | No | — | How the default `user` meets a Docker daemon that maps users (read once from the runtime's `info`). On a rootless daemon the container runs as its root, which is the invoking user on the host (no `--user`; capabilities stay dropped and `no-new-privileges` stays on). On a userns-remap daemon the default user is a remapped one that cannot use the owner-only workspace: `"host"` runs the containers in the host's user namespace (`--userns=host`) as that user; unset, the provider refuses to start a container there and says so. An explicit `user` is kept as given; `"host"` still applies to it on a userns-remap daemon. |
| `workspaceRemovalPreparation` | `ContainerWorkspaceRemovalPreparation` | No | — | Prepares a workspace tree for Core's removal, for example by handing a tree a container user owns back to the provider's uid. Set once, here; there is no per-call form. Core calls it only inside its own removal, after it has proved the exact registered or recovered workspace, with a target it built (`ContainerWorkspaceRemovalTarget`), and never for a handle it refuses. A conforming preparation binds the target and checks its device and inode before it changes anything (`bindContainerWorkspaceRemovalTarget`). If it throws, nothing is removed, the workspace stays registered and its durable cleanup state stays, so the removal can be retried. |
| `workspaceAllocationCheckpoint` | `(cut) => …` | No | — | Construction-only crash observation. A throw stops creation without pretending its effects rolled back. |

<!-- /fields -->

`seccompProfile` (default unset (`undefined`)): Explicit `--security-opt seccomp=<profile>` path or `"default"`. `"unconfined"` is always refused. Leave it at its default unless you specifically need this behavior; invalid values are rejected or ignored according to the option contract.

`apparmorProfile` (default unset (`undefined`)): Explicit `--security-opt apparmor=<profile>` name. `"unconfined"` is always refused. Leave it at its default unless you specifically need this behavior; invalid values are rejected or ignored according to the option contract.

- `runtime` is the container CLI binary to run. Unset, it is the Docker CLI found on `PATH`, or Podman where no Docker CLI is installed. Where `OMEGA_CONTAINER_SANDBOX_DOCKER_HOST` or `OMEGA_CONTAINER_SANDBOX_DOCKER_CONTEXT` names an engine, Podman is refused, since it would not use it, and so is a CLI that does not say whether it is Docker or Podman. A CLI named `podman` is refused when the provider is built, any other when it is first used. `defineHarness` passes it to the provider as `binaryPath`.
- `image` is the image every workspace runs, `alpine:latest` by default.
- `network` is `none` by default; `bridge` and `host` open the network.
- `memory` (`512m`), `cpus` (`1`) and `pidsLimit` (256) cap the container. Swap is pinned to `memory`, so swap is off.
- `readOnlyRootfs` (on) mounts the image read-only with a `/tmp` tmpfs of `tmpfsSize` (`64m`). `capDropAll` (on) drops every Linux capability, and `noNewPrivileges` (on) blocks privilege escalation. Turn one off only for an image that cannot run otherwise.
- `user` is the `uid:gid` to run as. Unset, Linux uses your own uid and gid so that cleanup can remove what the container wrote, macOS keeps the image's user, and `dedicated-uid` mode uses its proven uid. `null` keeps the image's user on every platform.
- `baseDir` is where host workspaces are created, `~/.omega/container-sandboxes` by default, which Docker Desktop and Colima share with their VM; a base the VM cannot see leaves writes invisible to artifact collection.
- `workspaceDeletion` is the authority for deleting workspaces: the private `portable` mode by default, or `dedicated-uid` with a root-owned marker file for multi-user Linux servers. [Workspace deletion](#workspace-deletion-workspacedeletion) covers both.
- `defaultTimeoutMs` (60 seconds) and `maxOutputBytes` (1,000,000 bytes) work as for the local provider.
- `workspaceRemovalPreparation` is an optional asynchronous callback, unset by default. Configure it once when container-owned files need permission or ownership preparation before Core removes the workspace. Core supplies a proved `ContainerWorkspaceRemovalTarget`; bind and check its device/inode before changing the tree, using `bindContainerWorkspaceRemovalTarget` where appropriate. If preparation throws, Core stops host-tree removal and retains registration and durable cleanup state for retry; runtime containers may already have been removed. A non-function is invalid configuration, surfaced by the harness as `sandbox_unavailable`.
- `workspaceAllocationCheckpoint` is an optional synchronous or asynchronous observer, unset by default, installed when constructing the provider. Use it for crash-recovery testing at named lifecycle cuts such as `after-reserve`, `after-seed:0` and `after-returned`, not to supply paths or authority. A throw during creation rejects it while retaining effects at that cut for reconciliation rather than rolling them back. A non-function is invalid configuration, surfaced by the harness as `sandbox_unavailable`.

<details><summary>Source</summary>

Inherited options and harness forwarding: `packages/core/src/harness-os/sdk/types.ts:163-167`; `packages/core/src/harness-os/sdk/internal.ts:127-146`. Optional callbacks and their validation: `packages/core/src/harness-os/sandbox-docker/types.ts:276-286`; `packages/core/src/harness-os/sandbox-docker/provider.ts:315-327`. Removal target contract: `packages/core/src/harness-os/sandbox-docker/types.ts:326-354`; proof and binding: `packages/core/src/harness-os/sandbox-docker/workspace-fs.ts:2076-2115`. Cleanup retention: `packages/core/src/harness-os/sandbox-docker/provider.ts:1305-1335`. Checkpoint cuts and retained allocation effects: `packages/core/src/harness-os/sandbox-docker/types.ts:357-377`; `packages/core/src/harness-os/sandbox-docker/provider.ts:504-555`.

</details>

`createContainerSandboxProvider(config)`, the container provider built in code, takes the same fields as a `ContainerSandboxProviderConfig`, with `binaryPath` in place of `runtime`:

<!-- fields: ContainerSandboxProviderConfig -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `baseDir` | `string` | No | — | Base under which host `mkdtemp` workspaces are created. |
| `workspaceDeletion` | [`ContainerWorkspaceDedicatedUidDeletionCapabilityConfig`](#workspace-deletion-workspacedeletion) \| [`ContainerWorkspacePortableDeletionCapabilityConfig`](#workspace-deletion-workspacedeletion) | No | — | Workspace lifecycle authority. Omit for the owner-private portable POSIX mode; use `dedicated-uid` for multi-user Linux production. Windows is unsupported and always fails closed. |
| `binaryPath` | `string` | No | — | Runtime CLI binary path/name. When omitted, the selected runtime is resolved from PATH. |
| `containerRuntime` | `"docker"` \| `"podman"` \| `"auto"` | No | — | Container runtime choice. `auto` prefers Docker and falls back to Podman when Docker is absent. |
| `image` | `string` | No | `"alpine:latest"` | Image every workspace runs. Default `"alpine:latest"`. |
| `network` | `"none"` \| `"bridge"` \| `"host"` | No | `"none"` | Default network posture. Default `"none"`. |
| `defaultTimeoutMs` | `number` | No | `60000` | Timeout for a command that sets none, in milliseconds. |
| `maxOutputBytes` | `number` | No | `1000000` | Most bytes of stdout, and of stderr, kept per command. Output past it is dropped and the result is marked `truncated`. |
| `memory` | `string` | No | — | `--memory` value (e.g. `"512m"`). Swap is pinned equal to it (swap disabled). |
| `cpus` | `string` | No | — | `--cpus` value (e.g. `"1"`, `"0.5"`). |
| `pidsLimit` | `number` | No | — | `--pids-limit` value. |
| `readOnlyRootfs` | `boolean` | No | `true` | Mount a read-only root fs with a `/tmp` tmpfs. Default `true`. |
| `tmpfsSize` | `string` | No | `"64m"` | tmpfs size for `/tmp` when `readOnlyRootfs` is on. Default `"64m"`. |
| `capDropAll` | `boolean` | No | `true` | Drop ALL Linux capabilities. Default `true`. |
| `noNewPrivileges` | `boolean` | No | `true` | `--security-opt no-new-privileges`. Default `true`. |
| `seccompProfile` | `string` | No | — | Explicit `--security-opt seccomp=<profile>` path or `"default"`. `"unconfined"` is always refused. |
| `apparmorProfile` | `string` | No | — | Explicit `--security-opt apparmor=<profile>` name. `"unconfined"` is always refused. |
| `user` | `string` \| `null` | No | — | `--user` value (`"uid:gid"`). In the portable Linux default, an unset value uses the current uid:gid so recursive cleanup remains possible after container writes. On macOS/Colima the image default is retained because shared mounts commonly require it; the owner-private host base is still revalidated before cleanup. Dedicated-uid mode defaults to its proven numeric uid. Explicit `null` always uses the image default. |
| `userNamespace` | `"host"` | No | — | How the default `user` meets a Docker daemon that maps users (read once from the runtime's `info`). On a rootless daemon the container runs as its root, which is the invoking user on the host (no `--user`; capabilities stay dropped and `no-new-privileges` stays on). On a userns-remap daemon the default user is a remapped one that cannot use the owner-only workspace: `"host"` runs the containers in the host's user namespace (`--userns=host`) as that user; unset, the provider refuses to start a container there and says so. An explicit `user` is kept as given; `"host"` still applies to it on a userns-remap daemon. |
| `workspaceRemovalPreparation` | `ContainerWorkspaceRemovalPreparation` | No | — | Prepares a workspace tree for Core's removal, for example by handing a tree a container user owns back to the provider's uid. Set once, here; there is no per-call form. Core calls it only inside its own removal, after it has proved the exact registered or recovered workspace, with a target it built (`ContainerWorkspaceRemovalTarget`), and never for a handle it refuses. A conforming preparation binds the target and checks its device and inode before it changes anything (`bindContainerWorkspaceRemovalTarget`). If it throws, nothing is removed, the workspace stays registered and its durable cleanup state stays, so the removal can be retried. |
| `workspaceAllocationCheckpoint` | `(cut) => …` | No | — | Construction-only crash observation. A throw stops creation without pretending its effects rolled back. |

<!-- /fields -->

`seccompProfile` (default unset (`undefined`)): Explicit `--security-opt seccomp=<profile>` path or `"default"`. `"unconfined"` is always refused. Leave it at its default unless you specifically need this behavior; invalid values are rejected or ignored according to the option contract.

`apparmorProfile` (default unset (`undefined`)): Explicit `--security-opt apparmor=<profile>` name. `"unconfined"` is always refused. Leave it at its default unless you specifically need this behavior; invalid values are rejected or ignored according to the option contract.

- `workspaceRemovalPreparation` has the same target-binding and retry contract described above. It defaults to absent; install it for container-written trees whose permissions need preparation before removal. Passing a non-function throws `ContainerSandboxError` code `invalid_config`; a callback failure stops host-tree removal and preserves cleanup state for retry.
- `workspaceAllocationCheckpoint` defaults to absent. Install it at provider construction to observe or interrupt allocation durability cuts during recovery testing. A non-function throws `ContainerSandboxError` code `invalid_config`; a callback throw during creation rejects the call and leaves the reached allocation state for reconciliation, without automatic rollback.

<details><summary>Source</summary>

Provider callback types: `packages/core/src/harness-os/sandbox-docker/types.ts:276-286`; defaults and non-function refusals: `packages/core/src/harness-os/sandbox-docker/provider.ts:315-327`. Creation failure retention: `packages/core/src/harness-os/sandbox-docker/provider.ts:504-555`; removal failure retention: `packages/core/src/harness-os/sandbox-docker/provider.ts:1305-1335`.

</details>

<!-- include: examples/docs/components/sandbox/options/container-sandbox-options/container.ts#L5-L22 -->
```ts
export async function main() {
  const defaults = createContainerSandboxProvider({ binaryPath: "docker", user: null }).isolationPolicy; // (1)
  const custom = createContainerSandboxProvider({
    binaryPath: "docker",
    image: "node:22-slim",
    network: "bridge", // (2)
    memory: "1g",
    cpus: "2",
    pidsLimit: 128,
    readOnlyRootfs: false,
    user: "1000:1000"
  }).isolationPolicy;
  const podman = createContainerSandboxProvider({ binaryPath: "podman" }).isolationPolicy; // (3)
  console.log(`defaults: ${JSON.stringify(defaults)}`);
  console.log(`custom:   ${JSON.stringify(custom)}`);
  console.log(`runtime:  ${podman.binaryPath}`);
  return { defaults, custom, podman };
}
```

<!-- annotations -->
1. The defaults, with `binaryPath` and `user: null` set so the result is the same on every host.
2. Each value becomes a flag of every container this provider starts. [ContainerSandboxExecInput](#containersandboxexecinput) shows the `docker run` line.
3. `container: { runtime: "podman" }` on `defineHarness` builds the provider with this.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/container-sandbox-options/container.ts -->
```text
defaults: {"binaryPath":"docker","image":"alpine:latest","network":"none","memory":"512m","cpus":"1","pidsLimit":256,"readOnlyRootfs":true,"tmpfsSize":"64m","capDropAll":true,"noNewPrivileges":true}
custom:   {"binaryPath":"docker","image":"node:22-slim","network":"bridge","memory":"1g","cpus":"2","pidsLimit":128,"readOnlyRootfs":false,"tmpfsSize":"64m","capDropAll":true,"noNewPrivileges":true,"user":"1000:1000"}
runtime:  podman
```

An option you leave unset keeps its hardened default: `custom` still drops every capability and blocks privilege escalation.

The provider reads each field as the config holds it, itself or through its own class or base object. A field only `Object.prototype` holds (a prototype-pollution bug put it there) is absent, so its default applies and it changes none of a container's flags. The defaults are a read-only root filesystem with a `64m` `/tmp`, every capability dropped, `no-new-privileges`, image `alpine:latest`, `--memory 512m` with swap pinned to it, `--cpus 1`, `--pids-limit 256`, and network `none`. An unset `binaryPath` uses the Docker CLI found on `PATH`, or Podman where no Docker CLI is installed. An unset `user` is chosen as described above.

`createContainerSandboxProvider` refuses a config whose Proxy get trap answers a field with no property descriptor, or a different primitive from the descriptor. This includes an ordinary config with a Proxy on its prototype chain and a Proxy whose disagreeing descriptor is on its target's `Object.create` base. An accessor or an object value is not compared.

`buildRunArgs`, `buildServiceRunArgs`, `buildBrowserContainerRunArgs` and `isolationSummary` apply the same rule to their policy and parameters. Even on a clean prototype, a get-trap-only Proxy is refused with `ContainerSandboxError` code `invalid_config`, naming the field. A policy without `readOnlyRootfs`, `capDropAll` or `noNewPrivileges` gets each one on.

<details><summary>Source</summary>

The provider config and its defaults (`packages/core/src/harness-os/sandbox-docker/types.ts:205-287`, `packages/core/src/harness-os/sandbox-docker/provider.ts:295-358`, `packages/core/src/harness-os/sandbox-docker/provider.ts:2540-2544`); the run flags (`packages/core/src/harness-os/sandbox-docker/run-args.ts:131-183`); the config read as the config holds it (`packages/core/src/harness-os/sandbox-docker/provider.ts:295-301`, `packages/core/src/harness-os/sandbox-docker/provider.ts:2621-2635`) and the builders' policy and parameters (`packages/core/src/harness-os/sandbox-docker/run-args.ts:293-348`); how `defineHarness` maps `runtime` (`packages/core/src/harness-os/sdk/internal.ts:127-146`).

</details>

#### Workspace deletion: workspaceDeletion

The container provider deletes each workspace it created when the workspace is destroyed. `workspaceDeletion` sets what authorizes that deletion, and takes one of two forms:

<!-- fields: ContainerWorkspacePortableDeletionCapabilityConfig -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `mode` | `"portable"` | Yes | — | Selects the owner-private portable deletion authority, the POSIX default. |

<!-- /fields -->

<!-- fields: ContainerWorkspaceDedicatedUidDeletionCapabilityConfig -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `mode` | `"dedicated-uid"` | Yes | — | Selects the dedicated-uid deletion authority, for multi-user Linux production. |
| `expectedUid` | `number` | Yes | — | The uid the provider process must run as. It must match the `expectedUid` in the deployment marker. |
| `deploymentMarkerPath` | `string` | Yes | — | Path of the root-owned, non-writable marker file that authorizes the uid and the workspace base directory. |

<!-- /fields -->

- **`mode: "portable"`**, the default when `workspaceDeletion` is absent, trusts your own user. The provider creates `baseDir` as a directory only your uid can open (mode `0700`), and refuses a base that already exists with any other mode or owner, or that is reached through a symlink. Any other process running as your uid can still change the base between checks; on a server shared by several users, use `dedicated-uid`.
- **`mode: "dedicated-uid"`** is for a multi-user Linux server where the provider runs as its own service user. `expectedUid` is that user's uid, a positive integer. The process's real and effective uid must both equal it. `deploymentMarkerPath` is the absolute path of a marker file an administrator provisions.
- **The marker** is a regular file owned by root, not writable by group or others, with one hard link, outside `baseDir`. Every directory above it must be owned by root and not group- or world-writable. It holds JSON: `{ "protocol": "omega-container-workspace-deletion/v1", "expectedUid": <uid>, "baseDir": "<path>" }`, where `baseDir` is the provider's `baseDir` or its parent directory, a `0700` directory owned by `expectedUid`.

The provider checks this authority when it creates its first workspace, before it calls the container runtime, and proves it again before it changes or deletes a workspace. A failed check throws a `ContainerSandboxError` with code `invalid_config`, and no workspace is created. `dedicated-uid` is refused off Linux, and every mode is refused on Windows. In `dedicated-uid` mode the container also runs as `expectedUid` unless you set `user`.

<!-- include: examples/docs/components/sandbox/options/container-sandbox-options/workspace-deletion.ts#L3-L48 -->
```ts
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createContainerSandboxProvider, type ContainerSandboxProviderConfig } from "@omega/core";

export async function main() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omega-ws-"))); // (1)
  const shared = join(root, "shared");
  await mkdir(shared);
  await chmod(shared, 0o755);
  const configs: Record<string, ContainerSandboxProviderConfig> = {
    "portable, new base": { baseDir: join(root, "workspaces") }, // (2)
    "portable, shared base": { baseDir: shared, workspaceDeletion: { mode: "portable" } }, // (3)
    "dedicated-uid, uid 0": {
      baseDir: root,
      workspaceDeletion: {
        mode: "dedicated-uid",
        expectedUid: 0, // (4)
        deploymentMarkerPath: "/etc/omega/workspace-deletion.json"
      }
    },
    "dedicated-uid, marker in base": {
      baseDir: root,
      workspaceDeletion: {
        mode: "dedicated-uid",
        expectedUid: process.getuid?.() ?? 1000,
        deploymentMarkerPath: join(root, "marker.json") // (5)
      }
    }
  };
  const results: Record<string, string> = {};
  try {
    for (const [label, config] of Object.entries(configs)) {
      try {
        const workspace = await createContainerSandboxProvider(config).createWorkspace(); // (6)
        results[label] = `created in ${relative(root, dirname(workspace.rootDir))}/`;
      } catch (error) {
        results[label] = (error as Error).message;
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const [label, outcome] of Object.entries(results)) console.log(`${label}: ${outcome}`);
  return results;
}
```

<!-- annotations -->
1. `realpath`: the base must be a canonical path, so a temp path behind a symlink (macOS `/var`) is resolved first.
2. No `workspaceDeletion`: portable mode creates `workspaces` as a `0700` directory.
3. An existing base with mode `0755` is refused.
4. Refused on Linux: `expectedUid` must be positive.
5. Refused on Linux: the marker must be outside the base.
6. The check runs here, before any container is started.

On Linux, the test asserts `Container workspace deletion requires a positive expected uid and deployment marker path.` and `Container workspace deletion marker must be an absolute trusted path outside the workspace base.` for the two `dedicated-uid` cases; elsewhere it asserts `Dedicated-uid container workspace deletion is supported only on Linux.` for both. The portable cases give the same result on every POSIX host. No test runs a `dedicated-uid` provider with a real root-owned marker.

<details><summary>Source</summary>

The two forms and the marker format (`packages/core/src/harness-os/sandbox-docker/types.ts:165-202`). The checks, in order: Windows, the uid, the portable base, Linux only, the configuration, the base, the marker's place, ancestors, ownership and contents (`packages/core/src/harness-os/sandbox-docker/workspace-fs.ts:195-362`, `packages/core/src/harness-os/sandbox-docker/workspace-fs.ts:455-472`). The provider checks them from `createWorkspace` before allocating a workspace (`packages/core/src/harness-os/sandbox-docker/provider.ts:453-460`), and re-proves them before each lifecycle change (`packages/core/src/harness-os/sandbox-docker/types.ts:166-172`, `packages/core/src/harness-os/sandbox-docker/workspace-fs.ts:422-435`). The default container user in `dedicated-uid` mode (`packages/core/src/harness-os/sandbox-docker/provider.ts:2546-2563`).

</details>

### ContainerSandboxExecInput

`provider.exec(workspace, input)` on the container provider takes a [`SandboxExecInput`](#sandboxexecinput) plus two fields of its own. Each command runs in a fresh container, with the provider's isolation flags and the workspace mounted at `/workspace`.

<!-- fields: ContainerSandboxExecInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `command` | `string` | Yes | — | The program to run. It must be a non-empty string; it is started directly, not through a shell. |
| `args` | `string[]` | No | — | The program's arguments, passed as separate words with no shell expansion. |
| `cwd` | `string` | No | — | The working directory, relative to the workspace root; it must stay inside the workspace. Defaults to the root. |
| `timeoutMs` | `number` | No | — | How long the command may run, in milliseconds, before it is stopped. When absent, the provider's `defaultTimeoutMs`. |
| `env` | `Readonly<Record<string, string>>` | No | — | Explicit nonsecret command configuration. Credential material must use the optional `SandboxSensitiveEnvironmentExecutor` capability instead. |
| `envPassthrough` | `string[]` | No | — | Names of host environment variables to copy into the command's environment, when they are set. |
| `stdin` | `string` | No | — | Text written to the command's standard input. |
| `maxOutputBytes` | `number` | No | — | The most bytes of output kept; the rest is cut and the result is marked truncated. When absent, the provider's `maxOutputBytes`. |
| `signal` | `AbortSignal` | No | — | Stops the command when it fires: the local provider terminates its process group (SIGTERM, then SIGKILL) and the container provider signals its container, so it stops early; a hosted provider only stops waiting, and the command runs on to its own timeout. When absent, the command cannot be cancelled from outside. |
| `network` | `"none"` \| `"bridge"` \| `"host"` | No | — | Network posture for THIS command. Defaults to the provider's configured mode (`none`). |
| `extraRunArgs` | `string[]` | No | — | Extra raw runtime flags inserted before the image (advanced; not validated). DEFAULT-DENY: they append AFTER the hardened isolation flags and the runtime is last-flag-wins, so the public exec path REFUSES them (`invalid_config`); they are honored only on explicit internal opt-in paths. |

<!-- /fields -->

- **`command`**, **`args`** and **`cwd`** work as for the local provider. `cwd` becomes the container's working directory under `/workspace`, and a path that leaves the workspace is refused.
- **`env`** values are passed as `--env NAME=value` on the container CLI's command line. Other users of the host can see them in the process list.
- **`envPassthrough`** puts only the name on the command line, and passes the value through the CLI's own environment. A name the host does not set is skipped. Use it for anything secret.
- **`stdin`** is written to the command's standard input, and attaches it (`-i`) even when it is empty.
- **`timeoutMs`** (default: the provider's `defaultTimeoutMs`, 60 seconds), **`maxOutputBytes`** (default 1,000,000) and **`signal`** work as for the local provider.
- **`network`** sets the network for this command only, overriding the provider's `network`. Use `bridge` for a command that must download, such as a package install, and keep the provider at `none`.
- **`extraRunArgs`** is refused: the call throws a `ContainerSandboxError` with code `invalid_config` before the container CLI is called. The flags would come after the isolation flags, and the last flag wins, so `--network host` or `--privileged` would undo them.

<!-- include: examples/docs/components/sandbox/options/container-sandbox-exec-input/exec-overrides.ts#L9-L49 -->
```ts
export const COMMANDS: Record<string, ContainerSandboxExecInput> = {
  defaults: { command: "node", args: ["--version"] }, // (1)
  overrides: {
    command: "npm",
    args: ["ci"],
    cwd: "app", // (2)
    network: "bridge", // (3)
    env: { NODE_ENV: "production" },
    envPassthrough: ["NPM_TOKEN"], // (4)
    stdin: "" // (5)
  },
  extraRunArgs: { command: "node", extraRunArgs: ["--privileged"] } // (6)
};

export async function main(binaryPath = "docker") {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-exec-")));
  const provider = createContainerSandboxProvider({
    binaryPath,
    baseDir: join(base, "workspaces"),
    image: "node:22-slim",
    memory: "1g",
    cpus: "2",
    pidsLimit: 128,
    user: "1000:1000"
  });
  const outcomes: Record<string, string> = {};
  try {
    const workspace = await provider.createWorkspace({ files: { "app/package.json": "{}" } });
    for (const [label, input] of Object.entries(COMMANDS)) {
      try {
        const result = await provider.exec(workspace, input);
        outcomes[label] = `exit ${result.exitCode}`;
      } catch (error) {
        outcomes[label] = (error as { code?: string }).code ?? (error as Error).message;
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  return outcomes;
}
```

<!-- annotations -->
1. Nothing overridden: the provider's network, `none`.
2. Runs in `/workspace/app`.
3. This command only.
4. The name goes on the command line; the value stays in the CLI's environment.
5. An empty input still attaches standard input.
6. Refused before any container starts.

This example starts no container; the provider's real container tests run in the `live-containers` CI job. It uses a stand-in Docker CLI that records each `docker run` it is asked for and fails it, as a CLI with no daemon does (labels, names and paths are left out):

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/container-sandbox-exec-input/exec-overrides-no-key.ts -->
```text
defaults:     daemon_unavailable
  run --network none --memory 1g --memory-swap 1g --cpus 2 --pids-limit 128 --read-only --tmpfs /tmp:rw,size=64m --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 -w /workspace node:22-slim node --version
overrides:    daemon_unavailable
  run --network bridge --memory 1g --memory-swap 1g --cpus 2 --pids-limit 128 --read-only --tmpfs /tmp:rw,size=64m --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 -i -w /workspace/app --env NODE_ENV=production --env NPM_TOKEN node:22-slim npm ci
extraRunArgs: invalid_config, 2 run calls in all
```

The test also checks that the `NPM_TOKEN` value reached the CLI's environment on the second command and appears on no command line.

<details><summary>Source</summary>

The two fields (`packages/core/src/harness-os/sandbox-docker/types.ts:150-163`); the refusal, the network precedence, the defaults and `-i` for `stdin` (`packages/core/src/harness-os/sandbox-docker/provider.ts:941-1002`); how `env` and `envPassthrough` reach the CLI (`packages/core/src/harness-os/sandbox-docker/run-args.ts:192-235`); the working directory (`packages/core/src/harness-os/sandbox-docker/workspace-fs.ts:844-852`).

</details>

### Services: StartServiceInput

`provider.startService(workspace, input)` starts a long-running process, such as a dev server, and returns its record once every port answers. Both providers take the same input. The local provider runs the process on the host, where the port is the host port. The container provider runs it in a container on the `bridge` network and publishes each port on an ephemeral loopback port, so read the address from the record's `ports`.

<!-- fields: StartServiceInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `id` | `string` | Yes | — | Caller-chosen stable id, unique within the workspace. Re-using a live id fails closed. |
| `command` | `string` | Yes | — | The service binary/interpreter (e.g. an interpreter path or a shell). |
| `argv` | `string[]` | No | — | Arguments to `command`. |
| `env` | `Readonly<Record<string, string>>` | No | — | Explicit env allowlist (key=value) forwarded to the service. |
| `envPassthrough` | `string[]` | No | — | Named host environment variables forwarded to the service. |
| `ports` | [`ServicePortSpec[]`](#services-startserviceinput) | Yes | — | Ports the service listens on; each becomes a reachable host binding. Must be non-empty. |
| `cwd` | `string` | No | — | Workspace-relative working directory. Confined inside the root like exec cwd. |
| `healthPath` | `string` | No | — | For an `http` port, an absolute path (e.g. `"/health"`) probed for a 2xx/3xx/4xx response as the readiness signal instead of a bare TCP connect. Optional. |
| `readinessTimeoutMs` | `number` | No | — | Max wall-clock (ms) to wait for a port to become reachable before failing. |
| `onProgress` | `(progress: ServiceStartupProgress) => void` | No | — | Best-effort live updates while the service starts. This callback is intentionally not part of the durable service intent; it is for a current TUI or CLI status line only. |
| `maxLogBytes` | `number` | No | — | Byte cap on retained stdout/stderr per stream (keep-last ring buffer). |

<!-- /fields -->

<!-- fields: ServicePortSpec -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `containerPort` | `number` | Yes | — | The port the service binds inside the sandbox (1-65535). |
| `protocol` | `"tcp"` \| `"http"` | No | `"tcp"` | Wire protocol. Default `"tcp"`. `"http"` adds a `url` and enables the health probe. |

<!-- /fields -->

- **`id`** names the service in its workspace. Starting an id that is still starting or running throws `duplicate_service`; a stopped id can be reused.
- **`command`**, **`argv`** and **`cwd`** are the program, its arguments and its directory in the workspace, as for `exec`.
- **`env`** and **`envPassthrough`** set the environment the same way as for `exec`: fixed values, and host variables forwarded by name. Both providers read them as the caller set them, so a polluted `Object.prototype` passes neither a host variable nor a value of its own into the service:
  - an `env` map or an `envPassthrough` list that only `Object.prototype` holds is absent, only the map's own entries count, and a hole in the list is skipped;
  - an input that is a Proxy answering either field only through its traps is refused with `invalid_service`, naming the field, before any process or container starts.
- **`ports`** lists at least one port; an empty list throws `invalid_service`. Each entry's **`containerPort`** is the port the process listens on, an integer from 1 to 65535. **`protocol`** is `tcp` by default; `http` adds a `url` to the port's binding and allows `healthPath`.
- **`healthPath`**, on an `http` port, makes readiness an HTTP GET of that path: any response counts, even an error status. Without it, or on a `tcp` port, a port is ready once a connection opens and stays open.
- **`readinessTimeoutMs`** (default 10,000) is how long each port may take to become ready. A port that is not ready by then, or a process that exits first, stops the service and throws `service_unreachable` with the tail of its output.
- **`maxLogBytes`** (default 262,144) is how much of each output stream the local provider keeps, oldest bytes first to go. The container provider ignores it and reads the logs from the container runtime.
- **`onProgress`** is called while the service starts, with its stage (`pulling_image`, `starting`, `waiting_for_port`, `waiting_for_health`, `ready` or `timed_out`), the time spent and the time left. It has no default; a callback that throws is ignored, and a timeout's error names the last stage.

<!-- include: examples/docs/components/sandbox/options/start-service-input/service.ts#L26-L76 -->
```ts
export async function main() {
  process.env.DEMO_TOKEN = "demo-token"; // a host variable
  const baseDir = await mkdtemp(join(tmpdir(), "omega-service-"));
  const provider = createLocalSandboxProvider({ baseDir });
  if (!supportsServices(provider)) throw new Error("This provider cannot run services."); // (1)
  const workspace = await provider.createWorkspace({ files: { "web/server.cjs": SERVER } });
  const lines: string[] = [];
  try {
    const port = await freePort();
    const web = await provider.startService(workspace, {
      id: "web", // (2)
      command: "node",
      argv: ["server.cjs", String(port)],
      cwd: "web",
      env: { GREETING: "hi" },
      envPassthrough: ["DEMO_TOKEN"], // (3)
      ports: [{ containerPort: port, protocol: "http" }], // (4)
      healthPath: "/health", // (5)
      readinessTimeoutMs: 5_000,
      maxLogBytes: 24 // (6)
    });
    const body = await (await fetch(`${web.ports[0]!.url}/hello`)).text();
    lines.push(`web: ${web.status} on ${web.ports[0]!.host}, GET /hello -> ${body}`);

    const again = await provider
      .startService(workspace, { id: "web", command: "node", ports: [{ containerPort: port }] })
      .catch((error: { code: string }) => error.code);
    lines.push(`web started again: ${again}`);

    const logs = await provider.serviceLogs(workspace, "web", { maxBytes: 10 }); // (7)
    lines.push(`logs: ${JSON.stringify(logs.stdout)}, truncated ${logs.truncated}`);

    const silent = await provider
      .startService(workspace, {
        id: "silent",
        command: "node",
        argv: ["-e", "setTimeout(() => {}, 10_000)"],
        ports: [{ containerPort: await freePort() }],
        readinessTimeoutMs: 300 // (8)
      })
      .catch((error: { code: string }) => error.code);
    lines.push(`silent: ${silent}`);
    const stopped = await provider.stopService(workspace, "web");
    lines.push(`web stopped: ${stopped.status} (${stopped.signal})`);
  } finally {
    await provider.destroyWorkspace(workspace);
    await rm(baseDir, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. Services are an optional capability of a provider; `supportsServices` checks for it.
2. The name the other calls use.
3. The service sees `DEMO_TOKEN` from the host, and nothing else from it.
4. The record's `ports[0].url` is `http://127.0.0.1:<port>`.
5. Ready once `/health` answers at all.
6. Keeps only the last 24 bytes of each stream.
7. The last 10 characters of what was kept.
8. Nothing listens on this port, so the start fails after 300 ms.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/start-service-input/service.ts -->
```text
web: running on 127.0.0.1, GET /hello -> {"path":"/hello","greeting":"hi","token":"set"}
web started again: duplicate_service
logs: "listening\n", truncated true
silent: service_unreachable
web stopped: exited (SIGTERM)
```

`serviceLogs(workspace, id, { maxBytes })` returns the last `maxBytes` of each stream. **`maxBytes`** defaults to everything the local provider kept, and to 262,144 on the container provider. `truncated` says whether the retained log lost output, not whether `maxBytes` cut the answer. A service you stop has usually ended by the time its record is read, so it reports `exited` with the signal; `killed` means it had not.

<!-- fields: ServiceLogsOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `maxBytes` | `number` | No | — | Max bytes to return per stream. Defaults to the service's retained cap. |

<!-- /fields -->

The local provider stops a service still running, with its process group (the process alone on Windows), when your process exits (a normal end, `process.exit()` or an uncaught error) or, except on Windows, gets a `SIGINT`, `SIGTERM` or `SIGHUP` that no other listener handles. A host that installs its own handler for one of those signals should end it with `process.exit()`, which runs that cleanup; `SIGKILL` leaves the service running.

<details><summary>Source</summary>

The input types (`packages/core/src/harness-os/sandbox/service-types.ts:38-104`) and the defaults (`packages/core/src/harness-os/sandbox/service-support.ts:17-21`). The local provider's checks, environment, readiness and log buffer (`packages/core/src/harness-os/sandbox/service.ts:67-218`) and its service environment (`packages/core/src/harness-os/sandbox/service.ts:97`, `packages/core/src/harness-os/sandbox/service.ts:363-373`, `packages/core/src/harness-os/sandbox/local-provider.ts:651`, `packages/core/src/harness-os/sandbox/local-provider.ts:656`), its `stopService` status and `serviceLogs` (`packages/core/src/harness-os/sandbox/service.ts:220-259`, `packages/core/src/harness-os/sandbox/service.ts:352-357`). Readiness: any HTTP response counts, and a TCP connection must stay open (`packages/core/src/harness-os/sandbox/service-support.ts:63-187`). The container provider's network, loopback publishing and logs (`packages/core/src/harness-os/sandbox-docker/service.ts:1-16`, `packages/core/src/harness-os/sandbox-docker/service.ts:98-305`, `packages/core/src/harness-os/sandbox-docker/service.ts:328-359`), and its service environment (`packages/core/src/harness-os/sandbox-docker/service.ts:136`, `packages/core/src/harness-os/sandbox-docker/service.ts:707-717`, `packages/core/src/harness-os/sandbox-docker/run-args.ts:192-209`, `packages/core/src/sandbox-request.ts:220-247`).

</details>

### Browser sessions: StartBrowserSessionInput

`provider.startBrowserSession(input)` on the container provider starts a browser container for one take-over session: a person watches it over noVNC, and an agent drives it over the Chrome DevTools Protocol. It returns a handle with the loopback host ports of both. The container is not a workspace sandbox: it has its own network (a bridge created for that launch and removed with the container) so it can browse, no workspace mounted and a writable root filesystem. Every capability is dropped except `SETUID` and `SETGID`, which the image's entrypoint needs to run the browser as its unprivileged user, and `no-new-privileges`, the provider's `seccompProfile` and `apparmorProfile` when set, and the resource caps below apply. The provider's `user` and `readOnlyRootfs` do not: the entrypoint starts as root to drop privileges, and the browser writes its profile at runtime.

<!-- fields: StartBrowserSessionInput -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `sessionId` | `string` | Yes | — | The take-over session this container belongs to (used for the container name + reaping label). |
| `image` | `string` | No | `omega-browser-takeover:dev` | Override the take-over image (default `omega-browser-takeover:dev`). |
| `novncPort` | `number` | No | `6080` | Override the container's noVNC port (default 6080). |
| `cdpPort` | `number` | No | `9222` | Override the container's CDP port (default 9222). |
| `memory` | `string` | No | `2g` | Override `--memory` (default `2g`). |
| `pidsLimit` | `number` | No | — | Override `--pids-limit` (default 1024). |
| `shmSize` | `string` | No | `1g` | Override `--shm-size` (default `1g`). |
| `env` | `Readonly<Record<string, string>>` | No | — | Extra env for the container (e.g. `START_URL`). Projected to `--env KEY=VALUE`. |
| `startTimeoutMs` | `number` | No | — | Wall-clock cap on the `run -d` launch (default 60s). |

<!-- /fields -->

- **`sessionId`** names the session and its container (`omega-bt-<sessionId>`). A blank id throws `invalid_service`, and an id that is active, or whose container name is taken, throws `duplicate_service`.
- **`image`** is the browser image, `omega-browser-takeover:dev` by default, which you build and provide.
- **`memory`** (`2g`, with swap pinned to it), **`pidsLimit`** (1024) and **`shmSize`** (`1g`) cap the container. Chromium needs a large `/dev/shm`; lower `shmSize` only for a lighter browser.
- **`novncPort`** (6080) and **`cdpPort`** (9222) are the ports inside the container; each is published on an ephemeral port of `127.0.0.1` only. Change them to match an image that listens elsewhere.
- **`env`** sets variables in the container, such as the first page to open, as `--env NAME=value`.
- **`startTimeoutMs`** (default 60,000) caps the `docker run -d` call that starts the container. A launch that fails or times out throws `service_start_failed`.

<!-- include: examples/docs/components/sandbox/options/start-browser-session-input/browser.ts#L8-L41 -->
```ts
export const SESSIONS: Record<string, StartBrowserSessionInput> = {
  defaults: { sessionId: "review-1" }, // (1)
  overrides: {
    sessionId: "review-2",
    image: "registry.example.com/browser:1.4", // (2)
    memory: "1g",
    pidsLimit: 512,
    shmSize: "512m",
    novncPort: 6081, // (3)
    cdpPort: 9223,
    env: { START_URL: "https://example.com/checkout" }, // (4)
    startTimeoutMs: 30_000
  }
};

export async function main(binaryPath = "docker") {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-browser-")));
  const provider = createContainerSandboxProvider({ binaryPath, baseDir: join(base, "workspaces") });
  const outcomes: Record<string, string> = {};
  try {
    for (const [label, input] of Object.entries(SESSIONS)) {
      try {
        const session = await provider.startBrowserSession(input);
        outcomes[label] = `noVNC ${session.host}:${session.novncPort}, CDP ${session.host}:${session.cdpPort}`; // (5)
        await provider.stopBrowserSession(session);
      } catch (error) {
        outcomes[label] = (error as { code?: string }).code ?? (error as Error).message;
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  return outcomes;
}
```

<!-- annotations -->
1. Every default.
2. Your own browser image.
3. The ports inside the container; the host ports are chosen by the runtime.
4. Passed to the container.
5. With a daemon, the handle's addresses; `stopBrowserSession` removes the container.

Against the stand-in CLI, which creates each launch's network and then fails the launch, the recorded `docker run` lines show every field; the network's name ends in the launch's 64-hex nonce, shown here as `<nonce>`:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/start-browser-session-input/browser-no-key.ts -->
```text
defaults: service_start_failed
  run -d --network omega-bt-net-<nonce> --shm-size 1g --memory 2g --memory-swap 2g --pids-limit 1024 --security-opt no-new-privileges --cap-drop ALL --cap-add SETUID --cap-add SETGID --tmpfs /run/omega-cdp:rw,noexec,nosuid,nodev,size=64k,mode=0700,uid=0,gid=0 -p 127.0.0.1::6080 -p 127.0.0.1::9222 omega-browser-takeover:dev
overrides: service_start_failed
  run -d --network omega-bt-net-<nonce> --shm-size 512m --memory 1g --memory-swap 1g --pids-limit 512 --security-opt no-new-privileges --cap-drop ALL --cap-add SETUID --cap-add SETGID --tmpfs /run/omega-cdp:rw,noexec,nosuid,nodev,size=64k,mode=0700,uid=0,gid=0 -p 127.0.0.1::6081 -p 127.0.0.1::9223 --env START_URL=https://example.com/checkout registry.example.com/browser:1.4
```

<details><summary>Source</summary>

The input and its defaults (`packages/core/src/harness-os/sandbox-docker/provider.ts:155-179`, `packages/core/src/harness-os/sandbox-docker/types.ts:72-84`); the checks and the launch (`packages/core/src/harness-os/sandbox-docker/provider.ts:1564-1713`); the container's flags (`packages/core/src/harness-os/sandbox-docker/service-args.ts:163-226`).

</details>

### Artifacts and verification copies

Two more calls take options on either provider. `provider.collectArtifacts(workspace, patterns, store, options)` copies the workspace files that match `patterns` into an artifact store. `provider.beginIsolatedVerificationAttempt(workspace, options)` makes a disposable copy of the workspace for a verifier to run checks in. Of the harness providers, only the container provider offers it, and only on Linux.

<!-- fields: CollectArtifactsOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `maxFiles` | `number` | No | — | Max number of files to collect (bounds a wildcard walk). Default 1000. |
| `rejectSymlinks` | `boolean` | No | — | Ask the local wildcard collector to reject symbolic links instead of omitting them. Used for file-only snapshots; default false preserves ordinary artifact harvesting. |
| `label` | `string` | No | — | A label stamped on every collected artifact as `metadata.sourceLabel`, so the artifacts of one command can be found later. `runGovernedCommand` passes its `label`. Providers that ignore it still work; the built-in local, container and machine providers record it. |

<!-- /fields -->

- **`rejectSymlinks`** defaults to `false`: the local wildcard collector omits symbolic links. Set it to `true` for a file-only snapshot that should fail rather than silently omit links. Encountering a link during the bounded wildcard walk throws `SandboxError` code `invalid_workspace`, even if that link would not match the pattern. This is not a complete-tree audit: `maxFiles` bounds the walk, and literal-path collection does not use this switch. The container collector does not forward it.

<details><summary>Source</summary>

Option contract: `packages/core/src/harness-os/sandbox/types.ts:321-329`; local forwarding before artifact storage: `packages/core/src/harness-os/sandbox/local-provider.ts:614-629`. Wildcard versus literal matching and link refusal: `packages/core/src/harness-os/sandbox/workspace.ts:64-106`; `packages/core/src/harness-os/sandbox/workspace.ts:122-151`. Container collection: `packages/core/src/harness-os/sandbox-docker/workspace-fs.ts:861-884`.

</details>

<!-- fields: SandboxVerificationWorkspaceOptions -->

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `signal` | `AbortSignal` | No | — | Cancels staging before the copy is exposed to an untrusted verifier. |

<!-- /fields -->

- **`maxFiles`** (default 1,000) is the most files one call stores. It also bounds the directory walk a `*` or `?` pattern makes, so a large workspace cannot make the call walk everything. Files past the limit are left out without an error.
- **`signal`** cancels the copy. An aborted signal makes the call reject with the signal's reason, or with `verification workspace staging cancelled` when the reason is not an `Error`, before any copy exists or after the copy is removed.

On the managed providers (`createHostedSandboxProvider` and the Daytona and E2B providers), the walk takes the first `maxFiles` files in the file system's order and sorts them by byte order (`LC_ALL=C`) before matching. So the files one call stores come in the same order on every machine. In a workspace with more than `maxFiles` files, which files the walk takes still follows the file system's order.

<!-- include: examples/docs/components/sandbox/options/collect-artifacts-options/artifacts.ts#L8-L32 -->
```ts
export async function main() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "omega-artifacts-")));
  const provider = createContainerSandboxProvider({ baseDir: join(base, "workspaces") });
  const store = createArtifactFs({ root: join(base, "artifacts") });
  const lines: string[] = [];
  try {
    const workspace = await provider.createWorkspace({
      files: { "out/a.txt": "a", "out/b.txt": "b", "out/c.txt": "c", "out/run.log": "log" }
    });
    const all = await provider.collectArtifacts(workspace, ["out/*.txt"], store);
    const two = await provider.collectArtifacts(workspace, ["out/*.txt"], store, { maxFiles: 2 }); // (1)
    lines.push(`collected: ${all.length} without maxFiles, ${two.length} with maxFiles 2`);

    const cancel = new AbortController();
    cancel.abort(new Error("verification cancelled by the operator"));
    const attempt = await provider
      .beginIsolatedVerificationAttempt(workspace, { signal: cancel.signal }) // (2)
      .then(() => "started", (error: Error) => error.message);
    lines.push(`verification attempt: ${attempt}`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}
```

<!-- annotations -->
1. Three files match; two are stored.
2. Aborted already: staging stops with this reason.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/sandbox/options/collect-artifacts-options/artifacts.ts -->
```text
collected: 3 without maxFiles, 2 with maxFiles 2
verification attempt: verification cancelled by the operator
```

Neither call starts a container: both work on the host copy of the workspace.

<details><summary>Source</summary>

The options (`packages/core/src/harness-os/sandbox/types.ts:191-195`, `packages/core/src/harness-os/sandbox/types.ts:321-336`); the bounded walk (`packages/core/src/harness-os/sandbox/workspace.ts:14`, `packages/core/src/harness-os/sandbox/workspace.ts:64-106`) and the container provider's collection (`packages/core/src/harness-os/sandbox-docker/workspace-fs.ts:861-884`); the hosted providers' walk (`packages/sandbox-hosted-provider/src/provider.ts:247-258`); staging, which checks the signal before and after the copy (`packages/core/src/harness-os/sandbox-docker/provider.ts:750-778`, `packages/core/src/harness-os/sandbox-docker/provider.ts:2574-2580`) and needs Linux (`packages/core/src/harness-os/sandbox-docker/workspace-fs.ts:553-559`).

</details>

## Fields a request leaves out

Each sandbox below reads its command request and its options as the caller set them. A field the object holds itself, or through its own class or base object (a class instance, `Object.create(base)`), counts. A field that only `Object.prototype` holds is absent, so its default applies. A prototype-pollution bug elsewhere in a process that embeds Omega and does not freeze its built-ins therefore cannot give a command an `stdin`, `args`, `env` or `cwd` the caller did not set, approve it, or widen its sandbox.

| Sandbox | Fields read as the caller set them |
| --- | --- |
| `LocalSandbox` (`run`, `inspectCommand` and the file operations' path checks) | The request's `command`, `args`, `cwd`, `timeoutMs`, `env`, `stdin`, `signal`, `onStdoutChunk` and `onStderrChunk`. The policy's `root`, `timeoutMs`, `env`, `inheritEnv`, `secretEnv`, `commandAllowlist`, `commandDenylist`, `commandApprover`, `confineShell`, `extraWritablePaths`, `kernelReadableProtectedPaths`, `confinedDeletePrograms` and `tempDirectory` (the options it builds for its temp directory hold only that `tempDirectory`, so a private directory is made under `os.tmpdir()` and not under an inherited `parent`); `antiLeak` and its `forbiddenPaths`, `readOnlyPaths`, `forbiddenCommandTokens`, `commandMutationExemptPaths`, `commandMutationMetadataOnlyPaths` and `onViolation`; `commandApproval` and its `allow`, `deny`, `requireApprovalFor`, `autoApproveMaxRisk`, `defaultDecision` and `ask` |
| `DockerSandbox` (`run`, the file operations, `beginExecutedVerificationAttempt`) | The same request fields. The policy's `root` and `image`, which `DockerSandboxPolicy` requires: a policy without its own fails as it does on a clean prototype, and at no point mounts an inherited folder or runs an inherited image. Its `timeoutMs`, `env`, `inheritEnv`, `secretEnv`, `commandAllowlist`, `commandDenylist`, `commandApprover`, `antiLeak` and `commandApproval` with their fields as above, `network`, `containerWorkspaceRoot`, `memory`, `cpus`, and `dockerExecutable` with its `sha256` and `fileIdentity`. The file operations and an executed-verifier attempt's staging check `antiLeak`'s `forbiddenPaths` and `readOnlyPaths` the same way. The attempt's `signal` |
| The managed agent's sandbox (`createManagedRuntimeSandbox`) and its verifier sandbox | The same request fields; the verifier sandbox uses `command`, `args`, `cwd`, `timeoutMs`, `env`, `stdin` and `signal`. The options' `onExecOutput`, `defaultTimeoutMs`, `maxOutputBytes`, `envPassthrough`, `signal` and `broker`, and the verification attempt's `signal`. The provider's `supportsHostWorkspaceFilesystem` and `supportsExecWorkspaceFilesystem`, which decide whether the file operations open the workspace on the host, go through the provider's exec, or are refused (the workspace-artifact harvest reads the first the same way). The provider's `supportsIsolatedVerificationAttempts` flag and `beginIsolatedVerificationAttempt` method, which decide whether a task gets an isolated verifier |
| `createLocalSandboxProvider` (`exec`, `execWithSensitiveEnv`, `startService`, `createWorkspace`) | The exec input's `command`, `args`, `cwd`, `timeoutMs`, `env`, `envPassthrough`, `stdin`, `maxOutputBytes` and `signal`. The service input's `env` and `envPassthrough`. The config's `baseDir`, `defaultTimeoutMs` and `maxOutputBytes`. The workspace spec's `label`, `prefix`, `baseDir`, `files` and `ownershipScope` |
| `ContainerSandboxProvider` (`exec`, `execWithSensitiveEnv`, `beginIsolatedVerificationAttempt` and its attempt's `exec`, `startService`, `createWorkspace`) | The same exec input fields, plus `network` and `extraRunArgs`. The config's `baseDir`, `binaryPath`, `image`, `network`, `defaultTimeoutMs`, `maxOutputBytes`, `memory`, `cpus`, `pidsLimit`, `readOnlyRootfs`, `tmpfsSize`, `capDropAll`, `noNewPrivileges`, `user` and `workspaceDeletion`, and the `mode` and `expectedUid` of its `workspaceDeletion` that choose the default `--user`, by the rule below that refuses an undetermined read. The same workspace spec fields. `startBrowserSession`'s `sessionId`, `image`, `memory`, `pidsLimit`, `shmSize`, `env`, `novncPort`, `cdpPort` and `startTimeoutMs`, by the same rule. Every field of the policy and parameters the run, service and browser builders and the evidence summary take (`buildRunArgs`, `buildServiceRunArgs`, `buildBrowserContainerRunArgs`, `isolationSummary`), by the same rule; an absent isolation field takes its secure default. `beginIsolatedVerificationAttempt`'s `signal`, which cancels the staging and every command of the attempt, and the attempt's exec input's `signal`. The service input's `env` and `envPassthrough`, by the rule below that refuses an undetermined read (`projectEnvArgs`, which every container path uses, reads them the same way) |
| `createMachineExecSandboxProvider` (`exec`, `createWorkspace`, `createSessionWorkspace`) | The same exec input fields as `createLocalSandboxProvider`. The options' `machine`, `dockerBinary`, `defaultTimeoutMs`, `maxOutputBytes` and `maxArtifactBytes`. The machine handle's `providerRef` (a handle without its own is refused), `state` (a `{ providerRef }` handle holds none) and `machineId`. The same workspace spec fields |
| `createSandbox` | The policy's `mode`, which `SandboxPolicy` requires: a policy without its own `mode` is refused (`Unsupported sandbox mode: undefined`), as on a clean prototype, and at no point builds the sandbox an inherited `mode` names. A `docker` policy's `image` and `root`: a policy without its own `image` or `root` is refused (`Docker sandbox requires image and root.`). The `DockerSandbox` or `LocalSandbox` it builds reads the rest as above |
| A `remote` sandbox (`createSandbox` with `mode: "remote"`) | The policy's `provider` (a policy without its own is refused), `timeoutMs`, `commandAllowlist` and `commandDenylist`, its `inheritEnv`, `secretEnv` and `root`, each refused when set, and the request's `command` and `timeoutMs`. It hands the request and the policy to the registered provider's sandbox as the caller passed them, so that sandbox's own reads decide the other fields |
| `@omega/sandbox-hosted-provider`'s agent-tool sandbox (`createHostedSandbox`, `createDaytonaSandbox`, `createE2BSandbox`) | The request's `command`, `args`, `cwd`, `timeoutMs`, `env`, `stdin`, `signal`, `onStdoutChunk` and `onStderrChunk` (an output observer is called with the caller's request as `this`). The options' `files`, `label` and `closeProvider` (`createDaytonaSandbox` and `createE2BSandbox` copy `files` and `label` from their options this way and set `closeProvider` themselves). The `cancelled` flag of what the provider's `exec` answers |
| `createHostedSandboxProvider` (and the Daytona and E2B providers built on it: `exec`, `createWorkspace`, `collectArtifacts`) | The exec input's `command`, `args`, `cwd`, `timeoutMs`, `env`, `envPassthrough`, `stdin`, `maxOutputBytes` and `signal`. The options' `baseDir`, `defaultTimeoutMs` and `maxOutputBytes` (`createDaytonaSandboxProvider` and `createE2BSandboxProvider`, and the two sandboxes built on them, copy these from their options this way). The workspace spec's `label`, `prefix` and `files` (it reads no other spec field). `collectArtifacts`' `maxFiles` and `label`. A host variable an `envPassthrough` name asks for counts only when the host sets it |
| The Daytona backend (`createDaytonaBackend`, and the provider and sandbox built on it) | Every `DaytonaOptions` field: `apiKey`, `apiUrl`, `organizationId`, `snapshot`, `dockerfile`, `target`, `resources` (and its `cpu`, `memoryGiB` and `diskGiB`), `env`, `labels`, `networkBlockAll`, `networkAllowList`, `domainAllowList`, `ttlMinutes`, `startTimeoutMs` and `fetch`, each read once, when the backend is built. `DAYTONA_API_KEY` and `DAYTONA_API_URL` count only when the host sets them, so a key is not sent to an inherited URL in any case. The run request's `signal`, the request's `headers`, `body` and `signal` (`http.ts`), and Daytona's answers as Daytona sent them: a sandbox's `id`, `state`, `errorReason` and `toolboxProxyUrl`, the toolbox `url`, and an execute's `exitCode` and `result` |
| The E2B backend (`createE2BBackend`, and the provider and sandbox built on it) | Every `E2BOptions` field: `apiKey`, `domain`, `template`, `env`, `metadata`, `allowInternetAccess`, `allowOut`, `timeoutSec`, `fetch`, `apiUrl` and `envdUrl` (called with the caller's options object as `this`), each read once, when the backend is built. `E2B_API_KEY` and `E2B_DOMAIN` count only when the host sets them. The run request's `signal`, and E2B's answers as E2B sent them: the created sandbox's `sandboxID`, `envdAccessToken` and `domain` (E2B often sends no `domain`, which at no point lets an inherited one choose the host the access token goes to), and the command stream's `event`, `data`, `stdout`, `stderr`, `end`, `exitCode` and end-of-stream `error` with its `code` and `message` |
| `registerHostedSandboxProviders` (the `e2b` and `daytona` remote providers) | The options' `fetch`, `e2bApiUrl`, `e2bEnvdUrl` and `daytonaApiUrl`. The remote policy's `image`, `env`, `network`, `egressAllowlist` (`network: "egress"` without its own allow-list is refused) and `timeoutMs`, and its `inheritEnv`, `secretEnv` and `root`, each refused when set; the `remote` sandbox has already read `provider`, `timeoutMs`, `commandAllowlist` and `commandDenylist` |

When `commandApproval` holds a command for a person, `LocalSandbox` and `DockerSandbox` grade it with `createOmegaWorkerCommandApproval`, which reads its input's `policy`, `maxCommandBytes`, `approvalId`, `at`, `workerId`, `deliveryId` and `metadata` the same way.

The approval holds the command line up to 4,000 bytes (`OMEGA_WORKER_COMMAND_APPROVAL_DEFAULT_MAX_COMMAND_BYTES`; the sandboxes pass no `maxCommandBytes`).

A longer line is cut there, and the approval then also says how long the whole text it graded is and which text it is: `commandTruncated: true`, `commandBytes` (its UTF-8 bytes) and `commandSha256` (its SHA-256).

Its id and fingerprint are derived from that record, so two lines that share their first 4,000 bytes get different ids.

The sandbox calls `commandApprover(approval, context)`, and `context.command` is the whole line, every byte of what runs when the approver returns `true`, on every path.

Most approvals grade that whole line.

When a rule meets only one program the line starts, the approval grades that program. For example, `sh -c ': ...; /bin/echo $D'` meets a `/bin/echo danger` rule once `$D` is known. Then `approval.command` and `context.program` hold the program's words, and any recorded `commandSha256` is that program's digest.

So an approver that shows a person `approval.command` should show `context.command` with it.

The context has no prototype, so a field it does not hold reads `undefined` even when `Object.prototype` carries one.

`omegaWorkerCommandApprovalTruncation(approval)` gives the words every approval surface uses for a cut line: `"<n> more bytes not shown (the command is <total> bytes)"` and the approve label `"approve (runs the full <total>-byte command)"`; it is `undefined` for an approval that holds the whole line.

What each Omega surface shows for a long command is in [Approvals and human in the loop](approvals-and-hitl.md#a-command-longer-than-the-card).

A command's environment holds the caller's `env` entries, each one the map holds itself, and what the policy and the defaults add.

For `LocalSandbox` and `DockerSandbox` that is the policy's own `env`, its `secretEnv` names and, when the policy sets `inheritEnv: true`, the host variables that [`inheritEnv` passes](#env-inheritenv-and-secretenv).

Without `inheritEnv`, `LocalSandbox` adds the minimal host variables `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`, `SystemRoot` and `WINDIR` (and its private temp directory's variables with `tempDirectory: "private"`), and `DockerSandbox` sets `HOME=/tmp` in the container.

For `createLocalSandboxProvider` it is the `envPassthrough` names and the minimal host variables `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`, `LANG`, `SystemRoot` and `WINDIR`.

For `ContainerSandboxProvider` and the machine provider, the command in the container gets the caller's own `env` entries and the `envPassthrough` names the host sets, passed as `--env`, plus the image's own environment.

The CLI's minimal variables enter only its own environment, not the container. The container CLI (`buildCliEnv`) uses `PATH`, `HOME`, `TMPDIR` and the Docker CLI's `DOCKER_HOST`, `DOCKER_CONFIG`, `DOCKER_CONTEXT`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH` and `DOCKER_API_VERSION` (`MINIMAL_CLI_ENV_KEYS`). The machine CLI uses the list above (`MINIMAL_ENV_KEYS`).

`execWithSensitiveEnv` refuses a name that would change the program that starts the command (`isReservedSensitiveEnvironmentName`), in any letter case:

- the shell's and the system's own: `PATH`, `HOME`, `SHELL`, `ENV`, `BASH_ENV`, `CDPATH`, `IFS`, `LANG`, `PWD`, `OLDPWD`, `TMPDIR`, `TMP`, `TEMP`, `SYSTEMROOT` and `WINDIR`;
- those that make a language runtime load code: `NODE_OPTIONS`, `NODE_PATH`, `PERL5OPT`, `PYTHONHOME`, `PYTHONPATH` and `RUBYOPT`;
- every name that starts with `DYLD_`, `LD_` or `OMEGA_`;
- the Docker CLI's `DOCKER_HOST`, `DOCKER_CONFIG`, `DOCKER_CONTEXT`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH` and `DOCKER_API_VERSION`;
- the names Podman reads: `CONTAINER_HOST`, `CONTAINER_CONNECTION`, `CONTAINER_SSHKEY`, `CONTAINER_PASSPHRASE` and `CONTAINER_PROXY`; `STORAGE_DRIVER` and `STORAGE_OPTS`; `REGISTRY_AUTH_FILE` and `REGISTRIES_CONFIG_PATH`; `XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and `XDG_CACHE_HOME`; and its settings variables that start with `CONTAINERS_`, `_CONTAINERS_` or `PODMAN_`, such as `CONTAINERS_CONF` (`PODMAN_STEERING_ENVIRONMENT`).

Any other name is accepted, such as `CONTAINER_REGISTRY_TOKEN`. If your command needs a refused name for something else, such as its own `STORAGE_DRIVER`, pass the value under another name and set it in the command.

For `createHostedSandboxProvider` the command gets the caller's own `env` entries and the `envPassthrough` names the host sets; they travel to the service in the request body.

The environment is built in an object with no prototype, because Node's `spawn` copies an environment with `for...in`, which would also copy every enumerable key on `Object.prototype`.

A host variable, such as `PATH`, a `secretEnv` name or the Docker CLI's `DOCKER_HOST`, counts only when the host environment sets it.

Eleven things a caller can see differ from earlier releases on a clean `Object.prototype`:

- The `env` map the managed agent's sandbox and its verifier sandbox hand a provider's `exec`, and the environment `buildCliEnv` returns, have no prototype. A provider that checks a name should call `Object.hasOwn(env, name)`, not `env.hasOwnProperty(name)`.
- `execWithSensitiveEnv` on `createLocalSandboxProvider` and `ContainerSandboxProvider`, and an isolated verification attempt's `exec` on `ContainerSandboxProvider`, take a request field a class or base object holds, as `exec` does. Before, they copied the request with `{ ...input }`, dropped such a field, and refused the request.
- A shell line that names an `Object.prototype` member as a variable, such as `$constructor` or `$toString`, passes the shell-line guard of a `LocalSandbox` or `DockerSandbox` that has a `commandDenylist`, `antiLeak.forbiddenPaths` or `commandApproval`. Before, the guard looked the name up in an ordinary object, found the inherited function, and threw `text.split is not a function`.
- `createHostedSandboxProvider` builds a command's environment with no prototype, so an `env` entry or `envPassthrough` name `__proto__` reaches the command. Before, writing it into an ordinary object dropped it.
- A worker-command approval that holds only part of its line records `commandBytes` and `commandSha256`, so its `approvalId` and `fingerprint` differ from before. A `commandApprover` gets the whole line as a second argument, and for a program's approval that program as `context.program`. An approval that holds the whole line is the same as before.
- `createDaytonaSandboxProvider`, `createE2BSandboxProvider`, `createDaytonaSandbox` and `createE2BSandbox` take a `baseDir`, `defaultTimeoutMs` or `maxOutputBytes` (and the two sandboxes a `files` or `label`) that a class or base object of their options holds, as `createHostedSandboxProvider` and `createHostedSandbox` do. Before, they copied their options with `{ ...options }`, which keeps own fields only, so such an option was silently dropped.
- `createContainerSandboxProvider` refuses a config Proxy answering a field only through its get trap (`invalid_config`, naming the field). Fields include `readOnlyRootfs`, `capDropAll`, `noNewPrivileges`, `user`, `image`, `memory`, `cpus`, `pidsLimit`, `tmpfsSize` and `network`. It also refuses a Proxy whose own property descriptor holds a boolean, string, number or other primitive differing from the trap's answer. Accessors and object values are not compared.

  Before, the trap's answer set the container's flags.

  `startBrowserSession` refuses such an input the same way.

  A Proxy whose get trap answers what its target holds, such as a reactive object, reads as before.
- `buildRunArgs`, `buildServiceRunArgs` and `isolationSummary` give a policy without its own `readOnlyRootfs`, `capDropAll` or `noNewPrivileges` that field's secure default, on, and `buildRunArgs` gives parameters without their own `network` `--network none`. Before, such a policy ran without the flag.
- `ContainerSandboxProvider.startService` and `createLocalSandboxProvider`'s `startService` refuse an input that is a Proxy answering `env` or `envPassthrough` only through its get trap, with no property descriptor behind it (`invalid_service`, naming the field), and `projectEnvArgs` refuses the same input (`invalid_command`). Before, the trap's answer reached the container or the host process. A Proxy whose target holds the field, such as a reactive object, reads as before.
- On a workspace attached to an existing project, `createLocalSandboxProvider`'s `startService` passes on an `env` or `envPassthrough` that a class or base object of its input holds. Before, its `{ ...input }` copy kept own fields only and dropped it.
- A `remote` policy that sets `inheritEnv`, `secretEnv` or `root` is refused, naming the field: an agent spec fails validation, and the sandbox refuses it, whatever its provider, before any machine is created ([env, inheritEnv and secretEnv](#env-inheritenv-and-secretenv)). Before, the provider was handed the field, and the `e2b` and `daytona` machines ran without it.

Other members still read their options with a plain property read:

- the file operations' options (`listEntries`, `listEntriesBounded`, `moveFile`, `copyFile`, `deleteDirectory`);
- the options of the harness providers' session-workspace operations after `createSessionWorkspace` (their `ownershipScope` and `approvedBaseDir`), and a workspace's `projectAttachment`, which `createLocalSandboxProvider`'s `exec` checks (an inherited one makes `exec` refuse);
- `collectArtifacts` on the local, container and machine providers;
- the managed sandbox's check of the provider's `withHostWorkspaceOperation` method, which only a function value turns on, and a JSON merge cannot put a function on `Object.prototype`;
- the service starts of the container and local providers, for every field of their input but `env` and `envPassthrough` (`id`, `command`, `argv`, `ports`, `cwd`, `healthPath` and `readinessTimeoutMs`, and the local provider's `maxLogBytes`).

The service starts' `env` and `envPassthrough` are read more strictly than the input's other fields, because an undetermined read of them would widen what the service gets. A field the input holds itself, or through its own class or base object, counts, and one only `Object.prototype` holds is absent. A Proxy's field counts when a property descriptor stands behind it.

A Proxy that answers the field only through its `get` trap is refused, because that answer cannot be told from a value a polluted `Object.prototype` holds: a transparent `new Proxy(target, {})` forwards such a value for a field its target lacks. So is any Proxy while `Object.prototype` holds a Proxy trap's name (`getOwnPropertyDescriptor`, `getPrototypeOf`, `ownKeys` or `get`), which every handler without its own such trap uses as one. The refusal names the input and the field, not its value, and says what to pass instead.

The container provider's config, `startBrowserSession`'s input, the `workspaceDeletion` fields that choose the default `--user`, and every field the container builders take are read by the same rule, one field at a time, isolation fields first (`invalid_config`). They also refuse a Proxy whose own property descriptor holds a boolean, string, number or other primitive differing from its get trap's answer. Accessors and object values are not compared. The container's isolation must be what the configuration holds.

<details><summary>Source</summary>

The request and host-variable reads (`packages/core/src/sandbox-request.ts:1-21`), the exec input copy (`packages/core/src/harness-os/sandbox/exec.ts:321-338`), the machine provider's options and exec input (`packages/core/src/harness-os/machine/machine-exec-provider.ts:156-183`, `packages/core/src/harness-os/machine/machine-exec-provider.ts:264`) and its environment projection (`packages/core/src/harness-os/machine/machine-exec-command.ts:120-137`), `createSandbox`'s `mode` and `docker` policy (`packages/core/src/sandbox.ts:6607-6628`), `LocalSandbox`'s temp-directory options (`packages/core/src/sandbox.ts:734-736`), the isolated-verification capability check (`packages/core/src/harness-os/sandbox/types.ts:247-257`), the approval's stored command (`packages/core/src/worker-command-approval.ts:652-653`), `DockerSandbox`'s mount and image (`packages/core/src/sandbox.ts:2369-2375`), the command approval's input (`packages/core/src/worker-command-approval.ts:652-675`), the managed sandbox's capability flags (`packages/core/src/harness-os/managed/agent-loop/sandbox-adapter.ts:140-145`), and the `remote` sandbox's reads (`packages/core/src/sandbox-remote.ts:106-115`, `packages/core/src/sandbox-remote.ts:178-179`). The truncated approval's length and digest (`packages/core/src/worker-command-approval.ts:658`), the approver's context (`packages/core/src/worker-command-approval.ts:683-700`), and the whole line it is handed for a line's approval (`packages/core/src/sandbox.ts:1883`) and for a program's (`packages/core/src/sandbox.ts:1355`, `packages/core/src/sandbox.ts:6739-6743`). The hosted provider's request copies and host variables (`packages/sandbox-hosted-provider/src/own-request.ts:1-22`), its exec input and environment (`packages/sandbox-hosted-provider/src/provider.ts:148-161`), the Daytona and E2B options (`packages/sandbox-hosted-provider/src/daytona.ts:95-97`, `packages/sandbox-hosted-provider/src/e2b.ts:72-74`), the builders' copies of the provider and sandbox options (`packages/sandbox-hosted-provider/src/provider.ts:399`, `packages/sandbox-hosted-provider/src/daytona.ts:242`, `packages/sandbox-hosted-provider/src/e2b.ts:198`, `packages/sandbox-hosted-provider/src/sandbox.ts:131`, `packages/sandbox-hosted-provider/src/sandbox.ts:144`), and the container CLI's minimal variables (`packages/core/src/harness-os/sandbox-docker/run-args.ts:20-30`). The strict environment read (`packages/core/src/sandbox-request.ts:128-247`), the service starts' use of it (`packages/core/src/harness-os/sandbox-docker/service.ts:136`, `packages/core/src/harness-os/sandbox/local-provider.ts:651`, `packages/core/src/harness-os/sandbox/service.ts:97`) and `projectEnvArgs`' (`packages/core/src/harness-os/sandbox-docker/run-args.ts:192-209`); the verification attempt's options copy and its exec input's `signal` (`packages/core/src/harness-os/sandbox-docker/provider.ts:789`, `packages/core/src/harness-os/sandbox-docker/provider.ts:798`, `packages/core/src/harness-os/sandbox-docker/provider.ts:2604-2611`).

</details>

## Related

<!-- cards -->
- [Sandbox](sandbox.md): the model these options configure.
- [Approvals and human in the loop](approvals-and-hitl.md): ask a person before a command runs.
- [Governed processes](../orchestration/governed-processes.md): the harness that uses the provider options.
<!-- /cards -->
