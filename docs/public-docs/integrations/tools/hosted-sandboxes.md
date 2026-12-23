# Managed sandboxes
<!-- page: type=integration status=ready evidence=fake-live vendor=daytona package=@omega/sandbox-hosted-provider import=@omega/sandbox-hosted-provider applies-to=sdk -->

> **Experimental package surface:** `@omega/sandbox-hosted-provider`. These entry points may change in a minor release without a deprecation period; pin the version and review the changelog.

Run an agent's commands and files on a machine that Daytona or E2B hosts ([Modal and Omega](../../reference/packages/sandbox-hosted-provider.md)), through the same `SandboxProvider` contract as the local and container providers. It makes the machine, runs commands in it, and deletes it on `close()`.

## When to use

- **The agent runs code you do not trust, and you have no Docker on the host.** The vendor's machine is the boundary, not your laptop or server ([Minimal example](#minimal-example)).
- **Many agents run at once and your host cannot hold them.** Each provider gets its own machine ([Cost and cleanup](#cost-and-cleanup)).
- **An agent's tools need a real Linux box with Python or Node.** Give the agent a `Sandbox` that is backed by one ([An agent on a managed machine](#an-agent-on-a-managed-machine)).
- **You want to prove a backend before you trust it.** The conformance kit runs unmodified against both services ([Check a service with the kit](#check-a-service-with-the-kit)).

## When not to use

- **You work offline, or the data must not leave your network.** Use the [container provider](sandboxes.md#run-commands-in-a-container) on your own Docker.
- **You need the cheapest, fastest loop while developing.** A [local sandbox](sandboxes.md) costs nothing.
- **You need a long-lived machine that outlives the process.** `close()` deletes the machine, and each factory sets a lifetime ceiling. Provision a machine yourself and attach with the [machine provider](sandboxes.md).
- **You need command-level policy.** Put an [approval gate](../../components/approvals-and-hitl.md) in front of the tools.

## At a glance

<!-- table: matrix -->
| | Daytona | E2B | Docker container |
| --- | --- | --- | --- |
| Factory | `createDaytonaSandboxProvider` | `createE2BSandboxProvider` | `createContainerSandboxProvider` |
| Key | `DAYTONA_API_KEY` | `E2B_API_KEY` | none |
| Where commands run | a Daytona sandbox | an E2B sandbox | a container on your host |
| Network cut off | `networkBlockAll: true` | `allowInternetAccess: false` | `network: "none"`, the default |
| Image | `snapshot` or `dockerfile` | `template` | `image` |
| Lifetime backstop | `ttlMinutes`, default 60 | `timeoutSec`, default 1800 | none |
| Passes the conformance kit | yes, 10 of 10 | yes, 10 of 10 | yes |
| Hosts a computer-use desktop | with a desktop template | with a desktop template | no: each command runs in a fresh container, so no display persists ([machine-exec provider](computer-use-options.md#a-desktop-over-the-machine-exec-provider) or `DockerDesktop` instead) |

- **Import:** `import { createDaytonaSandboxProvider, createE2BSandboxProvider } from "@omega/sandbox-hosted-provider"`.
- **At a checkout root** the package is not linked: run the script with `--import ./examples/docs/_shared/preload.ts`.
- **Agent tools:** `createDaytonaSandbox` and `createE2BSandbox` return the `Sandbox` that `sandboxFactory` gives every tool.
- **Tested:** CI runs every example against a fake Daytona or E2B server that executes commands for real. The live tests run only with a key and have passed on both services ([Source](#minimal-example)).

## Set up

<!-- steps -->
### Get a key

Create an API key in the Daytona or E2B dashboard.

### Set the key

The provider reads the key from the environment. Without it, the factory throws an error that names the variable before it sends anything.

<!-- verified-by: packages/sandbox-hosted-provider/src/daytona.live.test.ts -->
```bash
export DAYTONA_API_KEY="<your Daytona API key>"
```

<!-- verified-by: packages/sandbox-hosted-provider/src/e2b.live.test.ts -->
```bash
export E2B_API_KEY="<your E2B API key>"
```
<!-- /steps -->

## Minimal example

One provider is one machine. It is created on the first workspace, and `close()` deletes it.

<!-- include: examples/docs/integrations/tools/hosted-sandboxes/daytona.ts#L3-L30 -->
```ts
import { createDaytonaSandboxProvider, type DaytonaOptions } from "@omega/sandbox-hosted-provider";

export async function main(options: DaytonaOptions = {}) {
  const provider = createDaytonaSandboxProvider(options); // (1)
  const lines: string[] = [];
  try {
    const workspace = await provider.createWorkspace({
      files: { "hello.py": "print('hello from', 'the sandbox')\n" } // (2)
    });
    const hello = await provider.exec(workspace, { command: "python3", args: ["hello.py"] }); // (3)
    lines.push(`python3 hello.py -> ${hello.stdout.trim()} (exit ${hello.exitCode})`);

    const failing = await provider.exec(workspace, { command: "sh", args: ["-c", "echo oops >&2; exit 3"] });
    lines.push(`failing command -> exit ${failing.exitCode}, stderr "${failing.stderr.trim()}"`); // (4)

    try {
      await provider.exec(workspace, { command: "ls", cwd: "../.." });
    } catch (error) {
      lines.push(`outside the workspace -> ${(error as { code: string }).code}`); // (5)
    }
  } finally {
    await provider.close(); // (6)
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Reads `DAYTONA_API_KEY`. The first `createWorkspace` creates the machine.
2. Files are written into the new workspace before the call returns.
3. A program and its arguments, started directly. `stdout`, `stderr` and the exit code come back as a result.
4. A non-zero exit is a result, not an exception, and `stderr` is separate from `stdout`.
5. A working directory outside the workspace is refused with `path_escape` before any request is sent.
6. Deletes the machine. Do it in `finally`: this is what stops the billing.

<!-- verified-by: examples/docs/integrations/tools/hosted-sandboxes/hosted-sandboxes.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/hosted-sandboxes/daytona-no-key.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/hosted-sandboxes/daytona-no-key.ts -->
```text
python3 hello.py -> hello from the sandbox (exit 0)
failing command -> exit 3, stderr "oops"
outside the workspace -> path_escape
```

That command runs the code against a fake Daytona server on localhost, so it needs no key. With a key, `daytona.ts` prints the same three lines from a real machine.

<details><summary>Source</summary>

A live run of the example on Daytona, with a real key, printed the same three lines in 5.3 s, creating and deleting one sandbox. The key-gated test that runs the conformance kit on the real service is `packages/sandbox-hosted-provider/src/daytona.live.test.ts`; its last run passed 10 of 10 cases: the sandbox was ready 1.6 s after the create call, the ten cases took 10 s, and a list by label afterwards showed no sandbox left. Run it with `( set -a; . <your keys file>; set +a; pnpm --filter ./packages/sandbox-hosted-provider exec vitest run daytona.live )`.

The create call and its fields, `ttlMinutes` and the idle backstops (`packages/sandbox-hosted-provider/src/daytona.ts:136-154`); command execution through the toolbox URL (`packages/sandbox-hosted-provider/src/daytona.ts:180-198`); the script that restores stdin, separate streams, the timeout and the output cap (`packages/sandbox-hosted-provider/src/shell.ts:96-123`); one machine per provider and the delete in `close` (`packages/sandbox-hosted-provider/src/provider.ts:306-319`).

</details>

## An agent on a managed machine

An agent's tools do not call a provider; they read `context.sandbox`. `createDaytonaSandbox` opens one workspace on a new machine and returns it as that `Sandbox`; `dispose()` deletes the machine. Pass it through `sandboxFactory`:

<!-- include: examples/docs/integrations/tools/hosted-sandboxes/daytona-agent.ts#L3-L33 -->
```ts
import { runAgent, tool } from "@omega/core";
import type { ModelProvider } from "@omega/core";
import { createDaytonaSandbox, type DaytonaOptions } from "@omega/sandbox-hosted-provider";

export async function main(model: ModelProvider, options: DaytonaOptions = {}) {
  const sandbox = await createDaytonaSandbox(options); // (1)
  const runPython = tool({
    name: "run_python",
    description: "Save a Python program as main.py in the sandbox, run it, and return what it printed.",
    inputSchema: { source: "string" },
    execute: async ({ source }: { source: string }, context) => {
      await context.sandbox.writeFile("main.py", source); // (2)
      const run = await context.sandbox.run({ command: "python3", args: ["main.py"] });
      return { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr };
    }
  });
  try {
    const result = await runAgent(
      { name: "Python helper", instructions: "Run the user's program with run_python and report its output.", model: model.id, tools: [runPython] },
      "Print the squares of 1 to 5 on one line.",
      { providers: [model], sandboxFactory: () => sandbox } // (3)
    );
    const printed = result.toolResults.map((call) => (call.ok ? JSON.stringify(call.content) : `failed: ${call.error}`));
    console.log(`run_python -> ${printed.join(" ")}`);
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await sandbox.dispose?.(); // (4)
  }
}

```

<!-- annotations -->
1. Starts the machine and opens a workspace in it.
2. The tool writes through `context.sandbox`, so the file lands in the machine and not on your host.
3. Every tool in this run gets this sandbox.
4. Deletes the machine, whether the run succeeded or not.

<!-- verified-by: examples/docs/integrations/tools/hosted-sandboxes/hosted-sandboxes.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/hosted-sandboxes/daytona-agent-no-key.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/hosted-sandboxes/daytona-agent-no-key.ts -->
```text
run_python -> {"exitCode":0,"stdout":"1 4 9 16 25\n","stderr":""}
answer: The program printed 1 4 9 16 25.
```

That run uses a scripted model and a fake Daytona server. With `OPENAI_API_KEY` and `DAYTONA_API_KEY` set, `daytona-agent.ts` runs it on `openai:gpt-4o-mini` and a real machine.

<details><summary>Source</summary>

Live, on `openai:gpt-4o-mini` and a real Daytona machine, the agent called `run_python` once and the program printed `1 4 9 16 25`; the model's answer was "The squares of numbers from 1 to 5 are: **1 4 9 16 25**." The same task through the package's live test (`packages/sandbox-hosted-provider/src/agent.live.test.ts`) took 3 model calls per service, against a cap of 10: one `write_file`, one `run_command`, then the answer. The same test ran a scripted model on Daytona and on E2B and got the same output.

The adapter (`packages/sandbox-hosted-provider/src/sandbox.ts:30-114`).

</details>

## E2B

E2B has the same contract. Only the factory and the key change:

<!-- include: examples/docs/integrations/tools/hosted-sandboxes/e2b.ts#L2-L16 -->
```ts
import { createE2BSandboxProvider, type E2BOptions } from "@omega/sandbox-hosted-provider";

export async function main(options: E2BOptions = {}) {
  const provider = createE2BSandboxProvider(options); // (1)
  try {
    const workspace = await provider.createWorkspace();
    const result = await provider.exec(workspace, { command: "sh", args: ["-c", "echo $((6 * 7))"] });
    console.log(`6 * 7 in the sandbox -> ${result.stdout.trim()}`);
    return result.stdout.trim();
  } finally {
    await provider.close(); // (2)
  }
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Reads `E2B_API_KEY`.
2. Kills the sandbox.

<!-- verified-by: examples/docs/integrations/tools/hosted-sandboxes/hosted-sandboxes.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/hosted-sandboxes/e2b-no-key.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/hosted-sandboxes/e2b-no-key.ts -->
```text
6 * 7 in the sandbox -> 42
```

With a key, `e2b.ts` prints the same line from a real sandbox.

<details><summary>Source</summary>

On the real E2B service the example printed `6 * 7 in the sandbox -> 42`. The key-gated conformance test (`packages/sandbox-hosted-provider/src/e2b.live.test.ts`) passed 10 of 10 cases: the sandbox was ready in 0.2 s to 0.3 s, the ten cases took 5.5 s, and a list by metadata afterwards showed no sandbox left.

E2B's control plane is REST (`packages/sandbox-hosted-provider/src/e2b.ts:97-120`). A command is a Connect call on the sandbox's own agent, with `application/connect+json` envelopes (`packages/sandbox-hosted-provider/src/e2b.ts:122-150`, `packages/sandbox-hosted-provider/src/e2b-connect.ts:12-45`). E2B's sandbox lifetime defaults to 15 s, so the provider sets `timeout` (`packages/sandbox-hosted-provider/src/e2b.ts:100`).

</details>

## Check a service with the kit

`runSandboxConformance` takes the provider like any other. One machine serves all ten cases, so the check costs one sandbox for a few seconds:

<!-- include: examples/docs/integrations/tools/hosted-sandboxes/conformance.ts#L2-L16 -->
```ts
import { runSandboxConformance } from "@omega/core";
import { createDaytonaSandboxProvider, type DaytonaOptions } from "@omega/sandbox-hosted-provider";

export async function main(options: DaytonaOptions = {}) {
  const provider = createDaytonaSandboxProvider(options); // (1)
  try {
    const report = await runSandboxConformance(provider, { label: "daytona" });
    console.log(`${report.passed} passed, ${report.failed} failed`);
    return report;
  } finally {
    await provider.close(); // (2)
  }
}

if (process.argv[1] === import.meta.filename) await main();
```

<!-- annotations -->
1. Does not create a machine at this step.
2. Deletes the machine the kit used.

<!-- verified-by: examples/docs/integrations/tools/hosted-sandboxes/hosted-sandboxes.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/hosted-sandboxes/conformance-no-key.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/hosted-sandboxes/conformance-no-key.ts -->
```text
10 passed, 0 failed
```

## Use it from a spec

A spec with `sandbox.mode: "remote"` runs its tools here.

<details><summary>Source</summary>

The provider package’s `src/register.ts` maps the policy; `packages/core/src/sandbox-remote.ts` holds the registry and the lazy sandbox, which refuses the three fields (`packages/core/src/sandbox-remote.ts:205-224`); `packages/core/src/schema.ts:2384-2396` is the spec check. Live on both services (the provider package’s `src/remote-spec.live.test.ts`), an allow-listed host answered and another host did not, and `network: "none"` answered nothing.

</details>

## Network policy

Cut the machine off from the network when the code is not trusted: `networkBlockAll: true` on Daytona, `allowInternetAccess: false` on E2B. Daytona also takes `networkAllowList` (CIDR blocks) and `domainAllowList`; E2B takes `allowOut` (CIDR, IP or domain). The kit's `network-none-blocks-outbound` case passes on a blocked Daytona machine. E2B drops packets silently, so the case's `wget` outlives the command timeout and it reports an unfinished probe.

<details><summary>Source</summary>

The opt-in tests are `packages/sandbox-hosted-provider/src/network.live.test.ts` and `netcase.probe.live.test.ts` (`OMEGA_LIVE_NETWORK=1`, plus a key). Live on both services, an HTTPS fetch from Python printed `BLOCKED` with the policy on and `CONNECTED` with it off. Both default images ship `/usr/bin/wget`. A bare TCP connect does not show the policy, because both services accept the handshake at their edge and apply the policy to the request after it.

</details>

## How it behaves

- **One machine per provider.** Workspaces are directories in it. They are not isolated from each other; use one provider for each tenant.
- **`stderr` is separate.** Daytona's execute call returns one merged stream and has no stdin; the provider runs each command inside a small script that restores both, so the result is the same on both services.
- **Timeouts kill the command.** The script runs the program under `timeout`, with the service's own deadline a few seconds later. A killed command reports `timedOut` and a signal.
- **Output is capped inside the machine.** `maxOutputBytes` cuts each stream there and sets `truncated`.
- **Provider errors can echo credentials.** HTTP failure messages append service-provided detail.
- **Errors keep Omega's types.** Every failure is a `HostedSandboxError`, a `SandboxError` with a `code` such as `path_escape`, a `reason` such as `unauthorized` or `rate_limited`, and the HTTP `status`.

## Cost and cleanup

Both services bill for the time a machine exists. Three things end it:

1. `close()` on the provider, or `dispose()` on the `Sandbox`. Call it in `finally`.
2. A lifetime ceiling set at creation, so a crashed process cannot leave one running: `ttlMinutes` (Daytona, default 60) and `timeoutSec` (E2B, default 1800). Lower them for short jobs.
3. On Daytona, an idle stop after 30 minutes, then an immediate delete.

Every machine the package makes is labelled `omega.owner=omega-sandbox-hosted` (Daytona label, E2B metadata), so you can list and remove leftovers. Pass `labels` or `metadata` to add your own. Deletion is asynchronous on Daytona: the machine can show as started for a few seconds after `close()` returns.

## Options

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `apiKey` | `string` | `DAYTONA_API_KEY` or `E2B_API_KEY` | The key. |
| `snapshot` | `string` | Daytona's default | Daytona: the image to boot, by snapshot name. |
| `dockerfile` | `string` | none | Daytona: build the machine from this Dockerfile text. |
| `template` | `string` | `base` | E2B: the template id or alias. |
| `resources` | `{ cpu, memoryGiB, diskGiB }` | the service's | Daytona: size of the machine. |
| `env` | `Record<string, string>` | none | Variables set in the machine at creation. |
| `ttlMinutes` / `timeoutSec` | `number` | 60 / 1800 | The lifetime ceiling (Daytona / E2B). |
| `baseDir` | `string` | `$HOME/omega-workspaces` | Where workspaces live inside the machine. |
| `defaultTimeoutMs` | `number` | 30000 | Used when a command sets no `timeoutMs`. |
| `maxOutputBytes` | `number` | 1000000 | Used when a command sets no `maxOutputBytes`. |

A spec's `remote` policy picks the machine with `image`, `env`, `network`, `egressAllowlist` and `timeoutMs`. It may not set `inheritEnv`, `secretEnv` or `root`, which only the local and docker sandboxes apply: a managed machine does not get the host's environment, its variables or a host folder. A spec with one fails validation at `$.sandbox.<field>`, and a policy with one is refused, naming the field, at the first operation that would reach the machine ([env, inheritEnv and secretEnv](../../components/sandbox-options.md#env-inheritenv-and-secretenv)).

`collectArtifacts` takes `maxFiles` (default 1,000). For a `*` or `?` pattern it lists the first `maxFiles` files in the machine's file system order, sorts them by byte order (`LC_ALL=C sort`) and matches the pattern against them. So the files it stores come in the same order on every machine. In a workspace with more files than that, which files the walk takes follows the file system's order, and a file past it is left out without an error ([maxFiles](../../components/sandbox-options.md#artifacts-and-verification-copies)).

## Test your agent without an account

`@omega/sandbox-hosted-provider/testing` exports `startFakeDaytona()` and `startFakeE2B()`: local servers that speak the services' API and run commands for real in a throwaway directory. Pass `apiUrl: fake.url` (and, for E2B, `envdUrl`) to the factory and the same code runs in CI with no key.

## Limits

> [!WARNING]
> **Limits.**
> - Cancelling a command with `signal` stops the wait and reports `cancelled`; the program inside the machine keeps running up to its own timeout.
> - Command-level policy (allow and deny lists, the shell-line guard) is not applied to the managed `Sandbox`; the machine is the boundary.
> - Sensitive-environment injection is not offered: `env` values go to the service in the request body.
> - The machine needs `sh`, `base64`, `mktemp`, `mkdir`, `cp`, `rm`, `ls`, `wc`, `tr`, `head`, `readlink`, `find` and `sort`. Without `timeout`, only the service's own deadline applies.

## Related

<!-- cards -->
- [Sandboxes](sandboxes.md): the local, container and machine backends and the conformance kit.
- [Sandbox](../../components/sandbox.md): the `Sandbox` interface that agent tools use.
- [Built-in toolkit](built-in-toolkit.md): file and shell tools that act through the sandbox.
- [Approvals](../../components/approvals-and-hitl.md): gate the tools of an agent whose machine is managed by a provider.
<!-- /cards -->
