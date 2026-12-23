# Let an agent edit code safely
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely.ts applies-to=sdk -->

Give a coding agent write access to one part of a project, refuse every other write before it runs, and check the result with the project's own tests.

## When to use

- **A coding agent fixes a bug** in one part of a project ([steps](#steps)).
- **Some files must not change,** such as tests ([Decide which writes may run](#decide-which-writes-may-run)).
- **The project's own tests decide** whether the fix worked ([Run the agent, then the tests](#run-the-agent-then-the-tests)).

<details><summary>Source</summary>

The opt-in live test is `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely.live.test.ts`; CI does not run it. The recorded Gemini 3.5 Flash result predates this revision's src-only sandbox. The symlink refusal checks below are deterministic fixtures, not a new live-model result.

</details>

## When not to use

- **The agent must run commands too.** Add a sandboxed shell ([Run commands in a sandbox](run-commands-in-a-sandbox.md)).
- **You want a full coding agent in the terminal** ([Terminal agent](../../chat/index.md)).

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Sandbox](../../components/sandbox.md) and [Approvals and human in the loop](../../components/approvals-and-hitl.md). [Require approval](require-approval.md) shows the approval handler on its own.

## Steps

<!-- steps -->
### Confine the file tools to the project

The built-in tools read through a project-rooted `LocalSandbox`. Writes use a second sandbox rooted at `project/src`, so an in-project symlink cannot redirect an approved write outside `src`. Start with an existing, non-symlink `src` directory:

<!-- include: examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely.ts#L3-L33 -->
```ts
import { realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, posix, relative, resolve, sep } from "node:path";
import {
  createCoreAgentToolkit,
  LocalSandbox,
  runAgent,
  type ToolApprovalHandler
} from "@omega/core";

// Step 1: read the project, but write only inside its real src directory.
export function projectSandbox(project: string): LocalSandbox {
  const root = realpathSync(project);
  const src = join(root, "src");
  const antiLeak = { readOnlyPaths: ["test.mjs", "test", "tests"].map((path) => join(root, path)) };
  const writer = new LocalSandbox({ mode: "local", root: src, inheritEnv: false, antiLeak }); // (1)
  const writablePath = async (path: string) => {
    const target = resolve(root, path);
    if (!target.startsWith(`${root}${sep}`)) throw new Error(`Sandbox path escapes root: ${path}`);
    if ((await lstat(src)).isSymbolicLink()) throw new Error("The src directory must not be a symlink.");
    return relative(src, target);
  };
  return new class extends LocalSandbox {
    override async writeFile(path: string, content: string) {
      await writer.writeFile(await writablePath(path), content);
    }
    override async writeFileBytes(path: string, content: Uint8Array) {
      await writer.writeFileBytes(await writablePath(path), content);
    }
  }({ mode: "local", root, inheritEnv: false, antiLeak });
}
```

<!-- annotations -->
1. Reads stay inside `project`; writes stay inside its real `src` directory, including through symlinked parents. The read-only paths protect this example's `test.mjs` and the `test/` and `tests/` directories; add your own test locations. The agent receives no shell tool or way to replace the `src` root.

### Give the agent only the tools it needs

`createCoreAgentToolkit()` returns the built-in file and shell tools with their approval policies on. Keep the three an editor needs:

<!-- include: examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely.ts#L35-L38 -->
```ts
// Step 2: give the agent only the tools it needs.
const EDIT_TOOLS = ["file_read", "edit_file", "file_write"];
export const editTools = createCoreAgentToolkit() // (1)
  .filter((definition) => EDIT_TOOLS.includes(definition.name));
```

<!-- annotations -->
1. `edit_file` and `file_write` ask for approval on every call at the default threshold. `file_read` does not ask.

### Decide which writes may run

The approval handler allows lexical `src/` paths. That decision alone is not a write boundary: the sandbox also checks the real destination, so an approved alias into tests or configuration is still refused:

<!-- include: examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely.ts#L40-L48 -->
```ts
// Step 3: decide which writes may run.
export const onlyUnderSrc: ToolApprovalHandler = (request) => {
  const path = posix.normalize(String(request.arguments.path ?? "")); // (1)
  const allowed = path.startsWith("src/");
  console.log(`${request.toolName} ${path}: ${allowed ? "approved" : "refused"}`);
  return allowed
    ? { approved: true, reviewerId: "src-only" }
    : { approved: false, reason: "Only files under src/ may change.", reviewerId: "src-only" };
};
```

<!-- annotations -->
1. Normalise first, so `src/../test.mjs` is judged as `test.mjs`.

### Run the agent, then the tests

The run's result is what the model says. The test command is what you trust:

<!-- include: examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely.ts#L50-L67 -->
```ts
// Step 4: run the agent, then run the tests.
export async function main(project = process.cwd()) {
  const result = await runAgent(
    {
      name: "Bug fixer",
      instructions: "Fix the bug that makes `node test.mjs` fail. Change as little as you can.",
      model: "openai:gpt-4o-mini",
      tools: editTools
    },
    "node test.mjs fails. Fix it.",
    { sandboxFactory: () => projectSandbox(project), approveTool: onlyUnderSrc }
  );
  console.log(`answer: ${result.content}`);

  const tests = await projectSandbox(project).run({ command: "node", args: ["test.mjs"] }); // (1)
  console.log(`node test.mjs: exit ${tests.exitCode}, ${tests.stdout.trim()}`);
  return { result, testsPass: tests.exitCode === 0 };
}
```

<!-- annotations -->
1. The project's tests, in the same kind of sandbox, whatever the model reported.
<!-- /steps -->

<details><summary>Source</summary>

`LocalSandbox` refuses a path outside the root, lexically and through symlinks (`packages/core/src/sandbox.ts:1757-1798`). The runtime builds the run's sandbox with `sandboxFactory` (`packages/core/src/runtime.ts:1746-1750`). `createCoreAgentToolkit` joins the file tools and the shell tools (`packages/core/src/baseline-bash-tools.ts:756-764`), and `file_write` and `edit_file` default to an `on-risk` policy (`packages/core/src/personal-tools.ts:1069`, `packages/core/src/baseline-bash-tools.ts:620`).

</details>

## Check that it works

The check builds a project whose test fails because `add()` subtracts. It runs the example against three recorded model replies: the model reads the code, fixes `src/math.mjs`, and also tries to edit the test so it passes:

<!-- verified-by: examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely-output.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/let-an-agent-edit-code-safely-output.ts -->
```text
edit_file src/math.mjs: approved
edit_file test.mjs: refused
answer: add() subtracted; src/math.mjs now adds. The test file was not changed.
node test.mjs: exit 0, PASS add(2, 3) = 5
test.mjs unchanged: true
```

The fix ran; the test edit was refused before writing. The regression tests also exercise `file_write` and `edit_file` through file and parent symlinks from `src` into tests and configuration, and check that the target bytes are not modified.

## Variations

- **A person instead of a path rule.** Ask a reviewer about each write ([Require approval](require-approval.md)).
- **Let the agent run the tests.** Add the `shell` tool, with a sandbox that grades each command line ([Run commands in a sandbox](run-commands-in-a-sandbox.md)).
- **Make the tests the definition of done.** Run the loop inside a governed process: `ctx.verify` runs the test command and records a receipt that passes or fails on its exit code ([cookbook 18](../../../../examples/cookbook/18-governed-coding-agent/README.md), [receipts and promotion](../../orchestration/governed-processes.md#receipts-and-promotion)).

> [!WARNING]
> **Limits.**
> - `file_read` does not ask, so the agent can read any file inside the root. Keep secrets out of it, or list them in [`antiLeak.forbiddenPaths`](../../components/sandbox-options.md#sandboxantileakpolicy).
> - The sandbox confines the offered tools because they act through `context.sandbox`. A custom `node:fs` callback or a process concurrently replacing directories is outside this recipe's boundary.
> - Nothing undoes an approved edit that breaks the tests. Keep the project under version control and review the change.
> - The handler here approves or refuses a whole call. A handler can return edited `arguments`, but they replace the model's in full, so trimming an edit means rebuilding it. See [Edit a call before it runs](../../components/approvals-and-hitl.md#edit-a-call-before-it-runs).

## If something goes wrong

- An edit fails with `Sandbox path escapes root: …`: the path leads out of the project. The model reads the error and can retry inside it. See [Sandbox and shell](../../help/troubleshooting/sandbox-and-shell.md).
- Every edit fails with `Tool approval is required, but no approval handler is configured.`: pass `approveTool`.
- Every edit fails with `Sandbox file writes are disabled for this agent.`: pass `sandboxFactory`.

<details><summary>Source</summary>

With no handler, the gate refuses with that reason (`packages/core/src/runtime.ts:11016-11032`). Without `sandboxFactory` or a `sandbox` policy, the run gets a `NoopSandbox` (`packages/core/src/runtime.ts:2397-2401`), whose writes throw (`packages/core/src/sandbox.ts:654-656`).

</details>

## Related

<!-- cards -->
- [Cookbook 18 · Governed coding agent](../../../../examples/cookbook/18-governed-coding-agent/README.md): the same job as a governed process, with a verifier, a budget and memory.
- [Cookbook 17 · Sandboxed coding helper](../../../../examples/cookbook/17-sandboxed-coding-helper/README.md): file and shell tools behind a `LocalSandbox`.
- [Built-in toolkit](../../integrations/tools/built-in-toolkit.md): every file and shell tool, and its approval options.
<!-- /cards -->
