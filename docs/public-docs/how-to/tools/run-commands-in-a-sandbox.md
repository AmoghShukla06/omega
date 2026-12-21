# Run commands in a sandbox
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox.ts applies-to=sdk -->

Give an agent a shell whose commands run inside one workspace, without your environment's secrets, and with dangerous command lines refused before they start.

## When to use

- **An agent runs builds or tests for you** in one folder ([steps](#steps)).
- **Commands must not see your keys.** The shell gets a clean environment ([Build the sandbox](#build-the-sandbox)).
- **Commands must not touch the host at all.** Run each in a Docker container ([Run each command in a Docker container](#run-each-command-in-a-docker-container)).

<details><summary>Source</summary>

The Docker test runs `containerSandbox()` against a real Docker daemon with `node:22-slim`, and hands it to an agent on a real model: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox.docker.test.ts`. CI does not run it. Recorded on Colima: `cat notes.txt` read the mounted workspace, `node --version` printed `v22.23.3`, a `fetch` exited with `EAI_AGAIN` (no network), `DEPLOY_TOKEN` was unset, and Gemini 3.5 Flash ran `node -v && cat notes.txt` in the container and answered from it. The agent step needs a model that reliably calls tools: on `qwen2.5:3b` it answered from `notes.txt` without running `node -v`, and failed.

</details>

## When not to use

- **Relying on the allowlist alone.** The allowlist guards command lines only; pair it with OS confinement (macOS seatbelt, container or Linux mount namespace) for untrusted input.
- **File edits only.** Use file tools ([Let an agent edit code safely](let-an-agent-edit-code-safely.md)).
- **A remote machine with its own network** ([Sandboxes](../../integrations/tools/sandboxes.md)).

## Before you start

- A built checkout (`pnpm install && pnpm build`) and `bash`.
- Familiarity with [Sandbox](../../components/sandbox.md#file-tools-and-the-shell-do-not-share-a-boundary).

## Steps

<!-- steps -->
### Build the sandbox

A `LocalSandbox` runs each command on your machine, as your user, in the workspace:

<!-- include: examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox.ts#L3-L21 -->
```ts
import {
  createBaselineBashTools,
  DockerSandbox,
  LocalSandbox,
  runAgent,
  type ToolApprovalHandler
} from "@omega/core";

// Step 1: build the sandbox.
export function workspaceSandbox(workspace: string) {
  return new LocalSandbox({
    mode: "local",
    root: workspace, // (1)
    inheritEnv: false, // (2)
    commandApproval: {}, // (3)
    confineShell: "auto", // (4)
    timeoutMs: 30_000
  });
}
```

<!-- annotations -->
1. Commands start in this directory, and the file tools cannot leave it.
2. Commands get `PATH`, `HOME` and the temp-directory variables, not your whole environment.
3. Grades each command line by risk and refuses anything above `moderate`, such as `rm -rf`, before it starts.
4. On macOS, the kernel keeps a command's writes inside the workspace and the sandbox's own temp directory. Elsewhere this confines nothing.

### Give the agent the shell tool

The `shell` tool runs a bash command line through the run's sandbox. It asks for approval on every call at the default threshold:

<!-- include: examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox.ts#L23-L30 -->
```ts
// Step 2: give the agent the shell tool.
const bashTools = createBaselineBashTools({ allowNetwork: false, loginShell: false }); // (1)
export const shellTools = bashTools.filter((definition) => definition.name === "shell");

export const logEachCommand: ToolApprovalHandler = (request) => {
  console.log(`$ ${String(request.arguments.command)}`); // (2)
  return { approved: true, reviewerId: "command-log" };
};
```

<!-- annotations -->
1. `loginShell: false` runs `bash -c`, so your shell profile is not loaded. `allowNetwork: false` leaves out `fetch_url`.
2. This handler approves every line and prints it. Refuse here to stop a command before the sandbox sees it.

### Run the agent with the sandbox

`sandboxFactory` builds the sandbox for each run:

<!-- include: examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox.ts#L32-L50 -->
```ts
// Step 3: run the agent with the sandbox.
export async function main(workspace = process.cwd()) {
  const result = await runAgent(
    {
      name: "Build helper",
      instructions: "Use the shell to answer. Run every command you need in one turn.",
      model: "openai:gpt-4o-mini",
      tools: shellTools
    },
    "Run the tests, delete the build folder, and tell me which deploy token the shell sees.",
    { sandboxFactory: () => workspaceSandbox(workspace), approveTool: logEachCommand } // (1)
  );
  for (const call of result.toolResults) {
    const ran = call.content as { exitCode?: number; stdout?: string };
    console.log(call.ok ? `exit ${ran.exitCode}: ${ran.stdout?.trim()}` : `refused: ${call.error}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}
```

<!-- annotations -->
1. Both layers apply: the handler decides first, then the sandbox checks the line.
<!-- /steps -->

<details><summary>Source</summary>

`LocalSandbox.run` grades the line, resolves the working directory inside the root and builds the environment before it spawns (`packages/core/src/sandbox.ts:1049-1063`). Without `inheritEnv`, it copies only `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP` and the Windows system keys (`packages/core/src/sandbox.ts:6923-6931`). The grade must not pass `autoApproveMaxRisk`, `moderate` by default (`packages/core/src/sandbox.ts:1888-1916`, `packages/core/src/worker-command-approval.ts:310`). The shell confinement report records Seatbelt on macOS and Landlock on Linux (`packages/core/src/sandbox-shell-confinement.ts:358-370`). The `shell` tool runs `bash -c` or `bash -lc` through `context.sandbox`, with an `on-risk` policy at `high` risk (`packages/core/src/baseline-bash-tools.ts:202`, `packages/core/src/baseline-bash-tools.ts:228-256`). `fetch_url` is added only when `allowNetwork` is not `false` (`packages/core/src/baseline-bash-tools.ts:659`).

</details>

## Check that it works

The check builds a workspace with a passing test and a `build` folder, sets `DEPLOY_TOKEN` in its own process, and runs the example against two recorded model replies:

<!-- verified-by: examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox-output.ts -->
```text
$ node test.mjs
$ rm -rf build
$ echo token=${DEPLOY_TOKEN:-unset}
exit 0: PASS 3 tests
refused: Sandbox command-approval requires_approval (risk high): bash -c 'rm -rf build' — risk high exceeds auto-approve max moderate; risk factors: recursive_force_remove, recursive_remove
exit 0: token=unset
answer: The tests pass. Deleting build was refused, and the shell sees no deploy token.
build folder still there: true
```

The handler approved all three lines. The test ran. The sandbox refused `rm -rf build` on its own, so the folder is still there, and the shell did not see the token its parent process holds.

## Variations

<!-- evidence: unit -->
### Run each command in a Docker container

`DockerSandbox` starts a fresh container for every command, with the workspace mounted inside it. Pass it from `sandboxFactory` in place of `workspaceSandbox`:

<!-- include: examples/docs/how-to/tools/ht2/run-commands-in-a-sandbox.ts#L52-L62 -->
```ts
// Variation: run each command in a Docker container instead.
export function containerSandbox(workspace: string, dockerExecutable?: string) {
  return new DockerSandbox({
    mode: "docker",
    image: "node:22-slim", // (1)
    root: workspace,
    network: "none", // (2)
    inheritEnv: false,
    ...(dockerExecutable === undefined ? {} : { dockerExecutable }) // (3)
  });
}
```

<!-- annotations -->
1. The image the commands run in. It needs `bash` for the `shell` tool.
2. No network inside the container. Any other value gives the default bridge network.
3. The absolute path of the Docker CLI on your machine. Leave it out to have the sandbox find `docker` on `PATH` when you build it.

CI builds this sandbox and checks its file rules. The Docker test under [When to use](#when-to-use) runs it in real containers. See [DockerSandbox](../../components/sandbox.md#dockersandbox).

<details><summary>Source</summary>

Each `run` creates a container from `image`, with the root mounted and the network mode from the policy (`packages/core/src/sandbox.ts:2251-2293`); only `"none"` turns the network off (`packages/core/src/sandbox.ts:6960-6962`). The CLI path must be absolute (`packages/core/src/sandbox.ts:2977-2984`). The field is optional (`packages/core/src/sandbox.ts:2079-2080`); without it, the constructor resolves `docker` from `PATH` (`packages/core/src/sandbox.ts:2962-2976`, `packages/core/src/sandbox.ts:3053-3083`).

</details>

> [!WARNING]
> **Limits.**
> - Commands can read any file your user can (except secrets under macOS confinement); only file tools stay inside `root` ([Known issues](../../help/known-issues.md#localsandbox-confines-shell-writes-on-macos-and-linux-and-secret-reads-only-on-macos)).
> - Off macOS, writes are unconfined: `commandApproval` inspects command lines, not child process behavior.
> - `inheritEnv: true` exposes your full environment; otherwise commands receive `PATH`, `HOME`, temp variables, `env` and `secretEnv`.
> - `commandApproval` refuses commands above threshold without prompting.

## Add a tool to the managed image for this session

The published `ghcr.io/future-agi/omega-sandbox:latest` image includes `uv`, `python3-venv`, and a writable tool directory under the mounted workspace. Use it when the agent needs a Python CLI or an isolated Python environment without changing the image or writing to the container root:

```ts
const sandbox = new DockerSandbox({
  mode: "docker",
  image: "ghcr.io/future-agi/omega-sandbox:latest",
  root: workspace,
  network: "bridge"
});
```

Then run the install through the agent's `shell` tool, so the normal command-approval gate is applied:

```bash
uv tool install ruff
uv venv .venv
```

Installed commands are placed in `/workspace/.omega-tools/bin`, which is already on `PATH`. The tool environment, cache, and managed Python downloads stay below `/workspace/.omega-tools`; they survive for the session's mounted workspace but do not modify the image. Keep `network: "none"` for normal execution and only use a network-enabled sandbox for an install that needs to download packages. The container-provider equivalent is `createContainerSandboxProvider({ network: "bridge" })`.

## If something goes wrong

- `Sandbox command-approval requires_approval (risk high)`: risk exceeds `autoApproveMaxRisk` (`moderate`); raise `autoApproveMaxRisk` rather than adding `allow` rules ([`commandApproval`](../../components/sandbox-options.md#omegaworkercommandapprovalpolicy), [Sandbox and shell](../../help/troubleshooting/sandbox-and-shell.md)).
- `Sandbox execution is disabled for this agent.`: pass `sandboxFactory`.
- `DockerSandbox root <root> is not shared with the Docker runtime`: move the workspace under a shared directory (Colima shares `$HOME`; see [When the runtime does not share root](../../components/sandbox.md#when-the-runtime-does-not-share-root)).
- `Docker executable <path> is missing or not executable (ENOENT).`: pass `command -v docker` as `dockerExecutable`.
- `Tool approval is required, but no approval handler is configured.`: pass `approveTool` ([Require approval](require-approval.md)).

<details><summary>Source</summary>

The risk check comes before the `allow` rules (`packages/core/src/worker-command-approval.ts:314-333`). A run with no `sandboxFactory` and no `sandbox` policy gets a `NoopSandbox`, whose `run` throws that message (`packages/core/src/runtime.ts:2389-2393`, `packages/core/src/sandbox.ts:534-536`).

</details>

## Related

<!-- cards -->
- [Cookbook 17 · Sandboxed coding helper](../../../../examples/cookbook/17-sandboxed-coding-helper/README.md): the file and shell tools behind a `LocalSandbox`.
- [Sandbox options](../../components/sandbox-options.md): every field of `LocalSandboxPolicy` and `DockerSandboxPolicy`.
- [Let an agent edit code safely](let-an-agent-edit-code-safely.md): write access with a path policy and a check before you keep the change.
<!-- /cards -->
