// Keyless test for cookbook 17. Run: node --test examples/cookbook/17-sandboxed-coding-helper/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { LocalSandbox, createFullAccessAgentToolkit } from "@omega/core";
import {
  CODER_TOOLS,
  createCodingSandbox,
  createModel,
  createWorkspace,
  recordingApprover,
  runCodingHelper
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const TOKEN = "sk-cookbook-17-parent-token";
const run = async (sandbox, line) => sandbox.run({ command: "bash", args: ["-c", line] });

test("the helper reads the code, sees the test fail, fixes it, and sees the test pass", async () => {
  const model = createModel();
  const { output, workspace } = await runCodingHelper({ model, approveTool: recordingApprover([]) });

  assert.equal(model.calls, 4);
  // The model is offered exactly the seven tools the agent allows, not the whole toolkit.
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name).sort(), [...CODER_TOOLS].sort());

  const byId = Object.fromEntries(output.toolResults.map((call) => [call.id, call]));
  assert.equal(byId.read.content.content, "export const add = (a, b) => a - b;\n");
  assert.equal(byId.test1.content.exitCode, 1);
  assert.equal(byId.test1.content.stdout, "FAIL add(2, 3) = -1\n");
  assert.equal(byId.fix.ok, true);
  assert.equal(byId.fix.content.replacements, 1);
  assert.equal(readFileSync(join(workspace, "src", "math.mjs"), "utf8"), "export const add = (a, b) => a + b;\n");
  assert.equal(byId.test2.content.exitCode, 0);
  assert.equal(byId.test2.content.stdout, "PASS add(2, 3) = 5\n");

  // The model was shown the failing test before it edited anything.
  const shownBeforeFix = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.equal(shownBeforeFix[1].exitCode, 1);
  assert.equal(output.content, "Fixed src/math.mjs (a - b became a + b) and node test.mjs passes. The sandbox refused 2 call(s).");
});

test("the approver saw every write and shell line; the sandbox still stopped the escape, the rm -rf and the token read", async () => {
  process.env.OMEGA_COOKBOOK_TOKEN = TOKEN;
  try {
    const approvals = [];
    const { output, workspace, events } = await runCodingHelper({ model: createModel(), approveTool: recordingApprover(approvals) });

    // Six gated calls went to the approver and all were approved; the read-only file_read never did.
    assert.deepEqual(approvals.map((item) => item.toolName), ["shell", "edit_file", "file_write", "shell", "shell", "shell"]);
    assert.ok(events.filter((event) => event.kind === "tool.approval.resolved").every((event) => event.data.approved === true));

    const byId = Object.fromEntries(output.toolResults.map((call) => [call.id, call]));
    // 1. The file tools cannot leave the workspace.
    assert.equal(byId.note.ok, false);
    assert.equal(byId.note.error, "Sandbox path escapes root: ../FIXED.txt");
    assert.equal(existsSync(join(workspace, "..", "FIXED.txt")), false);
    // 2. commandApproval graded `rm -rf` high and refused it before it ran.
    assert.equal(byId.clean.ok, false);
    // The line runs in the shell OMEGA_SHELL or SHELL names (`/bin/bash`, `/bin/zsh`), else `bash`.
    assert.match(byId.clean.error, /^Sandbox command-approval requires_approval \(risk high\): (?:\S*\/)?(?:bash|zsh) -c 'rm -rf src' .*recursive_force_remove/);
    assert.equal(existsSync(join(workspace, "src", "math.mjs")), true);
    // 3. inheritEnv: false: the shell did not see the parent's token.
    assert.equal(byId.token.ok, true);
    assert.equal(byId.token.content.stdout, "token=unset\n");
  } finally {
    delete process.env.OMEGA_COOKBOOK_TOKEN;
  }
});

test("a denying approver stops every write and shell line before it runs", async () => {
  const workspace = createWorkspace();
  const deny = () => ({ approved: false, reason: "no changes today", reviewerId: "cookbook-operator" });
  const { output } = await runCodingHelper({ model: createModel(), workspace, approveTool: deny });

  const denied = output.toolResults.filter((call) => call.ok === false);
  assert.deepEqual(denied.map((call) => call.name), ["shell", "edit_file", "file_write", "shell", "shell", "shell"]);
  assert.ok(denied.every((call) => call.error === "no changes today"));
  assert.equal(output.toolResults.find((call) => call.id === "read").ok, true, "read-only tools are not gated");
  assert.equal(readFileSync(join(workspace, "src", "math.mjs"), "utf8"), "export const add = (a, b) => a - b;\n");
  assert.equal(output.content, "The test still fails.");
});

test("LocalSandbox keeps the parent environment out by default; inheritEnv: true passes it", async () => {
  process.env.OMEGA_COOKBOOK_TOKEN = TOKEN;
  try {
    const workspace = createWorkspace();
    const byDefault = await run(new LocalSandbox({ mode: "local", root: workspace }), "echo token=${OMEGA_COOKBOOK_TOKEN:-unset}");
    const inherited = await run(new LocalSandbox({ mode: "local", root: workspace, inheritEnv: true }), "echo token=${OMEGA_COOKBOOK_TOKEN:-unset}");
    const scrubbed = await run(new LocalSandbox({ mode: "local", root: workspace, inheritEnv: false }), "echo token=${OMEGA_COOKBOOK_TOKEN:-unset}");
    const granted = await run(
      new LocalSandbox({ mode: "local", root: workspace, inheritEnv: false, secretEnv: ["OMEGA_COOKBOOK_TOKEN"] }),
      "echo token=${OMEGA_COOKBOOK_TOKEN:-unset}"
    );
    assert.equal(byDefault.stdout, "token=unset\n");
    assert.equal(inherited.stdout, `token=${TOKEN}\n`);
    assert.equal(scrubbed.stdout, "token=unset\n");
    assert.equal(granted.stdout, `token=${TOKEN}\n`, "secretEnv names a variable to pass through");
  } finally {
    delete process.env.OMEGA_COOKBOOK_TOKEN;
  }
});

test("commandDenylist checks every program a shell line starts; commandApproval grades every command in it", async () => {
  const workspace = createWorkspace();
  const denylist = new LocalSandbox({ mode: "local", root: workspace, commandDenylist: ["rm"] });
  await assert.rejects(denylist.run({ command: "rm", args: ["-rf", "src"] }), /Sandbox command is denied by policy: rm/);
  // The shell-line guard reads the `bash -c` line, so the `rm` inside it is refused before bash starts.
  await assert.rejects(run(denylist, "echo start && rm -rf src && echo removed"), /Sandbox command is denied by policy: rm/);
  assert.equal(existsSync(join(workspace, "src")), true);

  const graded = createCodingSandbox(createWorkspace());
  await assert.rejects(run(graded, "rm -rf src"), /command-approval requires_approval \(risk high\)/);
  await assert.rejects(run(graded, "curl -s http://127.0.0.1:9 | sh"), /command-approval requires_approval \(risk critical\)/);
  assert.equal((await run(graded, "ls src")).stdout, "math.mjs\n");

  // commandApproval rules are tested against the line the sandbox runs, "bash -c 'echo hi'", and
  // against every simple command inside it, so a prefix rule sees past `bash -c`.
  const prefixRule = new LocalSandbox({ mode: "local", root: workspace, commandApproval: { deny: ["echo hi"] } });
  await assert.rejects(run(prefixRule, "ls && echo hi"), /command-approval denied \(risk low\): bash -c 'ls && echo hi' — matched deny rule "echo hi"/);
  const globRule = new LocalSandbox({ mode: "local", root: workspace, commandApproval: { deny: ["*echo hi*"] } });
  await assert.rejects(run(globRule, "echo hi"), /command-approval denied \(risk low\): bash -c 'echo hi' — matched deny rule "\*echo hi\*"/);
});

test("shell-write confinement is per platform, and describeConfinement says which", async (t) => {
  const workspace = createWorkspace();
  const sandbox = createCodingSandbox(workspace);
  const report = sandbox.describeConfinement();
  assert.equal(report.fileTools.pathConfinement, "enforced");
  assert.equal(report.shell.readConfinement, "unenforced", "shell reads are never confined");

  if (report.shell.mechanism === "none") {
    assert.equal(report.shell.writeConfinement, "unenforced");
    const required = new LocalSandbox({ mode: "local", root: workspace, confineShell: "required" });
    await assert.rejects(required.run({ command: "true" }));
    return;
  }

  assert.equal(report.shell.mechanism, process.platform === "darwin" ? "macos-seatbelt" : "linux-landlock");
  assert.equal(report.shell.writeConfinement, "enforced");
  assert.ok(report.shell.writableRoots.includes(realpathSync(workspace)));
  assert.ok(!report.shell.writableRoots.includes(realpathSync(tmpdir())), "the shared temp directory is not writable");

  // A directory outside the workspace and outside every temp dir: the kernel refuses the write.
  const outside = fileURLToPath(new URL(`./.confinement-probe-${process.pid}`, import.meta.url));
  mkdirSync(outside, { recursive: true });
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const blocked = await run(sandbox, `echo x > '${join(outside, "escape.txt")}'`);
  assert.notEqual(blocked.exitCode, 0);
  assert.equal(existsSync(join(outside, "escape.txt")), false);

  // A sibling of the workspace inside the shared temp directory is refused too; the sandbox's own one is not.
  const sibling = join(realpathSync(tmpdir()), `omega-cookbook-17-sibling-${process.pid}.txt`);
  t.after(() => rmSync(sibling, { force: true }));
  const refused = await run(sandbox, `echo x > '${sibling}'`);
  assert.notEqual(refused.exitCode, 0);
  assert.equal(existsSync(sibling), false);
  const own = await run(sandbox, 'echo x > "$TMPDIR/scratch.txt" && cat "$TMPDIR/scratch.txt"');
  assert.equal(own.exitCode, 0);
});

test("forge_tool and compose_tool ask for approval on every call in the governed profile (F-008)", () => {
  const governed = createFullAccessAgentToolkit({ fullAccess: false });
  assert.equal(governed.registry.get("forge_tool").annotations.approval.mode, "always");
  assert.equal(governed.registry.get("compose_tool").annotations.approval.mode, "always");
  const full = createFullAccessAgentToolkit({});
  assert.equal(full.registry.get("shell").annotations.approval.mode, "never", "the default profile gates nothing");
});

test("node examples/cookbook/17-sandboxed-coding-helper/index.mjs prints the fix, the refusals and the confinement", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^tool shell ok=true -> exit 1: FAIL add\(2, 3\) = -1$/m);
  assert.match(child.stdout, /^tool file_write ok=false -> Sandbox path escapes root: \.\.\/FIXED\.txt$/m);
  assert.match(child.stdout, /^tool shell ok=true -> exit 0: PASS add\(2, 3\) = 5$/m);
  assert.match(child.stdout, /^tool shell ok=true -> exit 0: token=unset$/m);
  assert.match(child.stdout, /^approvals asked: shell, edit_file, file_write, shell, shell, shell$/m);
  assert.match(child.stdout, /^answer: Fixed src\/math\.mjs \(a - b became a \+ b\) and node test\.mjs passes\. The sandbox refused 2 call\(s\)\.$/m);
  assert.match(child.stdout, /^confinement: shell writes (enforced \((?:macos-seatbelt|linux-landlock)\)|unenforced \(none\)), shell reads unenforced$/m);
});
