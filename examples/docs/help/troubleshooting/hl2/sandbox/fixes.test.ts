// Each fix on the Sandbox and shell page, run for real: the refusal is gone, and the fix does what
// the page says it does (and no more).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFullAccessAgentToolkit, createSandbox, defineHarness, LocalSandbox, resolveShell, runAgent, tool, type SandboxError } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../../../_shared/models.ts";
import { main as agentSandbox } from "./fix-agent-sandbox.ts";
import { main as approval } from "./fix-approval.ts";
import { main as confinement } from "./fix-confinement.ts";
import { main as lists } from "./fix-lists.ts";
import { main as network } from "./fix-network.ts";
import { main as mode, policies } from "./fix-mode.ts";
import { main as root } from "./fix-root.ts";
import { main as secretEnv } from "./fix-secret-env.ts";
import { main as shellLine } from "./fix-shell-line.ts";
import { main as timeout } from "./fix-timeout.ts";
import { main as workspaceBase } from "./fix-workspace-base.ts";
import { main as inspect } from "./inspect-command.ts";

function workspace(t: { after: (fn: () => void) => void }): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-hl2-sandbox-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("fix-root: paths relative to the root land inside it, and a path that leads out stays refused", async (t) => {
  const dir = workspace(t);
  assert.equal(await root(dir), "- ship the docs\n");
  assert.equal(readFileSync(join(dir, "notes/todo.md"), "utf8"), "- ship the docs\n");
  const sandbox = new LocalSandbox({ mode: "local", root: dir });
  await assert.rejects(sandbox.writeFile("../x.txt", "x"), { message: "Sandbox path escapes root: ../x.txt" });
});

test("inspect-command: reports the refusal without running, and runs a line the policy allows", async (t) => {
  const dir = workspace(t);
  assert.equal(await inspect(dir), "refused: Sandbox command is denied by policy: rm");
  assert.equal(await inspect(dir, "ls"), "ran: exit 0");
});

test("fix-lists: a denylist lets a shell line run and still refuses the programs it names", async (t) => {
  const dir = workspace(t);
  const result = await lists(dir);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^v\d+\./);
  const same = new LocalSandbox({ mode: "local", root: dir, commandDenylist: ["rm", "curl", "ssh"] });
  const { refusal } = await same.inspectCommand({ command: "bash", args: ["-lc", "curl https://example.com"] });
  assert.equal(refusal, "Sandbox command is denied by policy: curl");
});

test("fix-approval: autoApproveMaxRisk high runs rm -rf; an allow rule alone does not", async (t) => {
  const dir = workspace(t);
  mkdirSync(join(dir, "build"));
  assert.equal(await approval(dir), 0);
  assert.equal(existsSync(join(dir, "build")), false);
  const allowOnly = new LocalSandbox({ mode: "local", root: dir, commandApproval: { allow: ["rm -rf build"] } });
  const { refusal } = await allowOnly.inspectCommand({ command: "rm", args: ["-rf", "build"] });
  assert.match(refusal ?? "", /^Sandbox command-approval requires_approval \(risk high\): rm -rf build/);
});

test("fix-secret-env: the command gets the one variable, and the file stays refused", async (t) => {
  const dir = workspace(t);
  process.env.API_TOKEN = "placeholder";
  t.after(() => delete process.env.API_TOKEN);
  assert.equal(await secretEnv(dir), "API_TOKEN is set");
  const sandbox = new LocalSandbox({ mode: "local", root: dir, antiLeak: { forbiddenPaths: [".env"] } });
  await assert.rejects(sandbox.readFile(".env"), { message: "Sandbox anti-leak policy forbids read of protected path: .env" });
});

test("fix-shell-line: the model's shell line runs through terminal_exec with bash", async (t) => {
  const dir = workspace(t);
  mkdirSync(join(dir, "a"));
  mkdirSync(join(dir, "b"));
  const exchanges = [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "terminal_exec", arguments: { command: "ls | wc -l" } }]
    }),
    replyExchange(MODELS.openai, { id: "02", text: "2" }, { toolResultIncludes: ['"exitCode":0'] })
  ];
  const { result } = await withReplay({ exchanges }, () => shellLine(dir));
  const [call] = result.toolResults;
  assert.equal(call?.name, "terminal_exec");
  assert.equal(call?.ok, true, call?.error);
  const content = call?.content as { stdout: string; evidence: { commandLine: string[] } };
  // The resolved shell, spelled as it is spawned (`/bin/bash` where SHELL says so; `bash` with no SHELL).
  assert.deepEqual(content.evidence.commandLine, [resolveShell().executable, "-lc", "ls | wc -l"]);
  assert.equal(content.stdout.trim(), "2", "the shell ran the pipe");

  // Without an approval handler, the same call is refused before it runs.
  const { tools } = createFullAccessAgentToolkit({ fullAccess: false, terminalExecShellLines: "shell" });
  const { result: unapproved } = await withReplay({ exchanges: [exchanges[0]!, replyExchange(MODELS.openai, { id: "02", text: "?" })] }, () =>
    runAgent({ name: "Workspace helper", instructions: "Run it.", model: MODELS.openai, tools }, "Count the entries.", {
      sandboxFactory: () => new LocalSandbox({ mode: "local", root: dir })
    }));
  assert.equal(unapproved.toolResults[0]?.error, "Tool approval is required, but no approval handler is configured.");
});

test("fix-timeout: the command's own limit applies under a larger policy limit", async (t) => {
  assert.equal(await timeout(workspace(t)), "timedOut=false limit=300000");
});

const noteExchanges = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_1", name: "save_note", arguments: { path: "notes/shopping.txt", text: "buy milk" } }]
  }, { tools: ["save_note"] }),
  replyExchange(MODELS.openai, { id: "02", text: "Saved." })
];

test("fix-agent-sandbox: with a sandbox the tool writes the file; without one it gets the refusal", async (t) => {
  const dir = workspace(t);
  const { result } = await withReplay({ exchanges: noteExchanges }, () => agentSandbox(dir));
  assert.deepEqual(result, ["save_note ok"]);
  assert.equal(readFileSync(join(dir, "notes/shopping.txt"), "utf8"), "buy milk");

  const saveNote = tool({
    name: "save_note",
    description: "Save a note to a file in the workspace.",
    inputSchema: { path: "string", text: "string" },
    execute: async ({ path, text }: { path: string; text: string }, context) => {
      await context.sandbox.writeFile(path, text);
      return { saved: path };
    }
  });
  const { result: bare } = await withReplay({ exchanges: noteExchanges }, () =>
    runAgent({ name: "Note taker", instructions: "Save the note.", model: MODELS.openai, tools: [saveNote] }, "Save it."));
  assert.deepEqual(bare.toolResults.map((call) => call.error), ["Sandbox file writes are disabled for this agent."]);
});

test("fix-mode: the local policy builds and runs; the docker policy is no longer refused for a missing field", async (t) => {
  const dir = workspace(t);
  assert.deepEqual(await mode(dir), { mode: "local", exitCode: 0 });
  try {
    assert.equal(createSandbox(policies(dir).docker).mode, "docker");
  } catch (error) {
    // No Docker CLI on this host: construction fails later, for that reason, not for the policy.
    assert.doesNotMatch((error as Error).message, /requires image and root/);
  }
});

test("fix-confinement: auto confines where the host can, runs everywhere, and required refuses elsewhere", async (t) => {
  const dir = workspace(t);
  const result = await confinement(dir);
  assert.equal(result.exitCode, 0);
  const required = new LocalSandbox({ mode: "local", root: dir, confineShell: "required" });
  // On Linux, required also needs the mount namespace; where the host cannot make it, Landlock runs under auto alone.
  if (result.writeConfinement === "enforced" && (process.platform !== "linux" || result.mountNamespace === true)) {
    assert.equal((await required.run({ command: "node", args: ["--version"] })).exitCode, 0);
  } else if (result.writeConfinement === "enforced") {
    await assert.rejects(required.run({ command: "node", args: ["--version"] }), (error: Error) => {
      assert.match(
        error.message,
        /^Sandbox shell confinement is required but unavailable, so the command was refused: Landlock is active, but the Linux mount namespace it needs is unavailable \(.+\)\. A program that set confineShell: "required" itself can set confineShell: "auto" instead; .+ Recovery: enable unprivileged user namespaces /
      );
      return true;
    });
  } else {
    await assert.rejects(required.run({ command: "node", args: ["--version"] }), (error: Error) => {
      assert.match(error.message, /^Sandbox shell confinement is required but unavailable, so the command was refused: /);
      if (process.platform !== "darwin") {
        const expectedRecovery =
          process.platform === "linux"
            ? " Recovery: enable unprivileged user namespaces (e.g. `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`), run inside a container with CAP_SYS_ADMIN, or set OMEGA_SHELL_CONFINEMENT=auto to run with interactive approval prompts."
            : " Recovery: set OMEGA_SHELL_CONFINEMENT=auto to run with interactive approval prompts.";
        assert.equal(
          error.message,
          "Sandbox shell confinement is required but unavailable, so the command was refused: " +
            `No supported OS confinement mechanism on platform "${process.platform}". ` +
            "Omega only claims kernel-enforced shell confinement where it has one (currently macOS seatbelt)." +
            expectedRecovery
        );
      }
      return true;
    });
  }
});

test("fix-network: the report says whether none holds here; a command runs only where it does", async (t) => {
  const result = await network(workspace(t));
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    assert.deepEqual(result, { enforcement: "enforced", exitCode: 0 });
  } else if (result.enforcement === "refused") {
    assert.match(String(result.reason), /unprivileged network namespace could not be created|no network confinement mechanism/);
    // One line: the measured sysctl on Linux where one restricts user namespaces, Docker, and the opt-in to full network.
    assert.match(String(result.fix), /use a docker sandbox with network: "none" \(install Docker if it is missing\), or (?:allow unprivileged user namespaces host-wide with sudo sysctl -w [^\s,]+, or )?opt in to full network with network: "full"$/);
    assert.doesNotMatch(String(result.fix), /\n/);
  } else {
    assert.deepEqual(result, { enforcement: "enforced", exitCode: 0 });
  }
});

test("fix-workspace-base: a real directory works; a symlinked base is refused on the first process", async (t) => {
  const dir = workspace(t);
  assert.equal(await workspaceBase(join(dir, "state")), "stopped");

  mkdirSync(join(dir, "real"));
  symlinkSync(join(dir, "real"), join(dir, "link"));
  const harness = await defineHarness({ name: "desk", rootDir: join(dir, "state2"), sandboxOptions: { baseDir: join(dir, "link") }, sandbox: "local" }).start();
  t.after(() => harness.stop());
  const writer = harness.defineAgentProcess({ name: "writer", main: async () => "done" });
  await assert.rejects(writer.start(), (error: SandboxError) => {
    assert.equal(error.name, "SandboxError");
    assert.equal(error.code, "invalid_workspace");
    assert.equal(error.message, `Local workspace base must be a real non-symlink directory: ${join(dir, "link")}`);
    return true;
  });
});
