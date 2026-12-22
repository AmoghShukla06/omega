// "Run commands in a sandbox": the test runs, the sandbox refuses the `rm -rf` even though the
// approval handler said yes, the token in the parent process does not reach the shell, and the
// Docker variation is built (no container is started: CI has no Docker daemon).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DockerSandbox, LocalSandbox, resolveShell } from "@omega/core";
import { COMMANDS, createWorkspace, main as output } from "./run-commands-in-a-sandbox-output.ts";
import { containerSandbox, logEachCommand, main, shellTools, workspaceSandbox } from "./run-commands-in-a-sandbox.ts";

test("the check prints each command, the test passing, the refusal, no token, and the build kept", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, buildKept } = await output();
  // The refused line names the shell as the `shell` tool spawned it: `bash` with no SHELL, as the page's check
  // runs, and the SHELL path (`/bin/bash`, say) where it names bash or zsh.
  const shell = resolveShell().executable;
  assert.match(shell, /^[\w./-]+$/, "a shell path the refusal shows unquoted");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "$ node test.mjs",
    "$ rm -rf build",
    "$ echo token=${DEPLOY_TOKEN:-unset}",
    "exit 0: PASS 3 tests",
    `refused: Sandbox command-approval requires_approval (risk high): ${shell} -c 'rm -rf build' — risk high exceeds auto-approve max moderate; risk factors: recursive_force_remove, recursive_remove`,
    "exit 0: token=unset",
    "answer: The tests pass. Deleting build was refused, and the shell sees no deploy token.",
    "build folder still there: true"
  ]);
  assert.equal(buildKept, true);
  assert.deepEqual(requests[0]!.view.tools, ["shell"], "the model is offered the shell tool only");
  assert.equal(result.toolResults[1]!.ok, false);
  assert.equal(process.env.DEPLOY_TOKEN !== undefined, true, "the parent process had the token");
});

test("with inheritEnv: true the shell sees the parent's token", async () => {
  process.env.DEPLOY_TOKEN ??= "demo-token-in-the-parent-process";
  const workspace = await createWorkspace();
  try {
    const leaky = new LocalSandbox({ mode: "local", root: workspace, inheritEnv: true });
    const tight = workspaceSandbox(workspace);
    const echo = { command: "bash", args: ["-c", COMMANDS[2]!] };
    assert.equal((await leaky.run(echo)).stdout.trim(), `token=${process.env.DEPLOY_TOKEN}`);
    assert.equal((await tight.run(echo)).stdout.trim(), "token=unset");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("the sandbox refuses the rm -rf on its own; the handler approved every line", async (t) => {
  const approved: string[] = [];
  t.mock.method(console, "log", (line: string) => {
    if (line.startsWith("$ ")) approved.push(line);
  });
  const decision = await logEachCommand(
    { id: "a1", toolName: "shell", callId: "c1", arguments: { command: "rm -rf build" }, reason: "r" },
    {} as never
  );
  assert.equal(decision.approved, true);
  assert.deepEqual(approved, ["$ rm -rf build"]);
  assert.equal(shellTools.length, 1);
  assert.equal(shellTools[0]!.annotations?.approval?.mode, "on-risk");
  assert.equal(typeof main, "function");
});

test("the Docker variation builds a DockerSandbox whose file tools keep the host rules", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "omega-howto-docker-"));
  try {
    const sandbox = containerSandbox(workspace, "/opt/omega-docs/no-docker-here");
    assert.ok(sandbox instanceof DockerSandbox);
    assert.equal(sandbox.mode, "docker");
    await assert.rejects(sandbox.writeFile("../escape.txt", "x"), /Sandbox path escapes root/);
    assert.throws(() => containerSandbox(workspace, "docker"), /Docker executable must be a normalized absolute path/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
