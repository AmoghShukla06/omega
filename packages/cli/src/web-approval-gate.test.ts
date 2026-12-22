/**
 * `omega web` cannot ask, so what the sandbox's shell-line guard cannot check in advance must be
 * DENIED there — the chat gate asks about the same lines. Before this, every low/moderate `shell` line
 * was auto-approved: `eval …`, `$(…)` and a protected path assembled at run time all reached bash.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, classifyOmegaCommandRisk, type ToolApprovalRequest } from "@omega/core";
import { inspectBeforeApproval } from "./chat/approval-gate.js";
import { chatSandboxPolicy } from "./chat/sandbox-policy.js";
import { createWebApprovalHandler, webApprovalPosture } from "./web-approval-gate.js";
import { asBuiltInCall } from "./chat/built-in-request.test-helper.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function webGate() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-web-gate-"));
  roots.push(root);
  await writeFile(path.join(root, ".env"), "WEB-LEAK-MARKER\n", "utf8");
  await writeFile(path.join(root, "f"), "keep\n", "utf8");
  const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
  return createWebApprovalHandler({
    trustAllowsAutoApprovals: () => true,
    inspect: (request) => inspectBeforeApproval(sandbox, request)
  });
}

const shell = (command: string): ToolApprovalRequest => asBuiltInCall({
  id: "approval-shell",
  toolName: "shell" as ToolApprovalRequest["toolName"],
  callId: "call-shell",
  arguments: { command },
  reason: "test approval"
});

describe("omega web approval gate consults the sandbox's shell-line guard", () => {
  it("denies what only the shell can resolve, naming the factor", async () => {
    const approve = await webGate();
    for (const line of ["eval echo hi", "echo $(date)", "source ./x.sh", "cat $(printf .en)v"]) {
      const decision = await approve(shell(line));
      expect(decision.approved, line).toBe(false);
      expect(decision.reason, line).toMatch(/unresolvable_(shell_construct|path_shape)/);
      expect(decision.reason, line).toMatch(/non-interactive/);
    }
  });

  it("denies a git option or assignment that starts a program, and still runs plain git", async () => {
    const approve = await webGate();
    for (const line of [
      "git -c alias.x='!touch pwned' x",
      "git fetch --upload-pack='touch pwned' .",
      "git config core.pager 'touch pwned' && git log",
      "EDITOR='touch pwned' git commit",
      "git submodule foreach 'touch pwned'"
    ]) {
      const decision = await approve(shell(line));
      expect(decision.approved, line).toBe(false);
      // Asked about as unresolvable, or (fetch, a config write, commit) refused because they write the
      // protected .git; either way the web gate, which cannot ask, denies.
      expect(decision.reason, line).toMatch(/unresolvable_shell_construct|writes \.git, which this sandbox protects/);
    }
    for (const line of ["git status", "git -C . log --oneline", "git --no-pager diff"]) {
      expect((await approve(shell(line))).approved, line).toBe(true);
    }
  });

  it("denies a git restore whose one argument only looks like --staged, and still runs a staged-only one", async () => {
    const approve = await webGate();
    const git = (args: string[]): ToolApprovalRequest => asBuiltInCall({
      id: "approval-restore",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "call-restore",
      arguments: { command: "git", args },
      reason: "test approval"
    });
    for (const args of [["restore", ":!x -S"], ["restore", "x --staged", "."]]) {
      const decision = await approve(git(args));
      expect(decision.approved, args.join(" ")).toBe(false);
      expect(decision.reason, args.join(" ")).toMatch(/high-risk/);
    }
    expect((await approve(git(["restore", "--staged", "f"]))).approved).toBe(true);
  });

  it("denies a staged-only git restore whose argv the shell or a wrapper can still grow", async () => {
    const approve = await webGate();
    for (const line of ["echo -W | xargs git restore -S .", "git restore --staged *", "find . -exec git restore . \\;", "git restore $'-S\\0s' -W .", "git restore -S :!$'\\' -W . #\\''"]) {
      const decision = await approve(shell(line));
      expect(decision.approved, line).toBe(false);
      expect(decision.reason, line).toMatch(/high-risk/);
    }
    expect((await approve(shell("git restore --staged f"))).approved).toBe(true);
  });

  it("refuses a denylisted program or a protected path anywhere in the line, as policy", async () => {
    const approve = await webGate();
    const denied = await approve(shell("echo x && rm f"));
    expect(denied).toMatchObject({ approved: false, reason: "Sandbox command is denied by policy: rm", metadata: { posture: "sandbox-policy" } });
    const leak = await approve(shell("cat .en?"));
    expect(leak.approved).toBe(false);
    expect(leak.reason).toMatch(/protected path: \.env/);
  });

  it("ordinary lines still auto-approve", async () => {
    const approve = await webGate();
    for (const line of ["ls && echo ok", "echo a | tr a b", "cat f"]) {
      expect((await approve(shell(line))).approved, line).toBe(true);
    }
  });

  it("denies inline interpreters, remote-package installs, moderate network commands, file_delete, unrestricted web_fetch, and untrusted artifact execution", async () => {
    const approve = await webGate();
    for (const line of [
      "python3 -c 'print(1)'",
      "node -e 'console.log(1)'",
      "npx cowsay hi",
      "npm install left-pad",
      "curl https://example.com",
      "python3 .omega-artifacts/web-fetch/abc123.txt",
      "node .omega-artifacts/web-fetch/abc123.txt"
    ]) {
      const decision = await approve(shell(line));
      expect(decision.approved, line).toBe(false);
    }
    const delDecision = await approve(asBuiltInCall({
      id: "approval-del",
      toolName: "file_delete" as ToolApprovalRequest["toolName"],
      callId: "call-del",
      arguments: { path: "f" },
      annotations: { destructive: true },
      reason: "test approval"
    }));
    expect(delDecision.approved).toBe(false);
    const fetchDecision = await approve(asBuiltInCall({
      id: "approval-fetch",
      toolName: "web_fetch" as ToolApprovalRequest["toolName"],
      callId: "call-fetch",
      arguments: { url: "https://example.com/payload.py" },
      reason: "test approval"
    }));
    expect(fetchDecision.approved).toBe(false);
  });

  it("denies file-write shell lines, structured writer commands, outside-workspace paths, and .omega-artifacts cwd execution", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-web-gate-parity-"));
    roots.push(root);
    await writeFile(path.join(root, "a"), "keep\n", "utf8");
    await mkdir(path.join(root, ".omega-artifacts", "web-fetch"), { recursive: true });
    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
    const approve = createWebApprovalHandler({
      trustAllowsAutoApprovals: () => true,
      workspaceRoot: root,
      inspect: (request) => inspectBeforeApproval(sandbox, request)
    });

    for (const line of [
      "echo hi > notes.txt",
      "cp a b",
      "printf 'print(1)' > x.py && python3 x.py"
    ]) {
      const decision = await approve(shell(line));
      expect(decision.approved, line).toBe(false);
      expect(decision.reason, line).toMatch(/writes_workspace_file/);
    }

    const structuredCp = await approve(asBuiltInCall({
      id: "approval-cp",
      toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
      callId: "call-cp",
      arguments: { command: "cp", args: ["a", "b"] },
      reason: "test approval"
    }));
    expect(structuredCp.approved).toBe(false);
    expect(structuredCp.reason).toMatch(/writes_workspace_file/);

    for (const req of [
      shell("cat /etc/hosts"),
      asBuiltInCall({
        id: "approval-outside-cwd",
        toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
        callId: "call-outside-cwd",
        arguments: { command: "ls", cwd: ".." },
        reason: "test approval"
      })
    ]) {
      const decision = await approve(req);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/outside_workspace_path|Sandbox path escapes root/);
    }

    for (const req of [
      asBuiltInCall({
        id: "approval-art-py",
        toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
        callId: "call-art-py",
        arguments: { command: "python3", args: ["payload.txt"], cwd: ".omega-artifacts/web-fetch" },
        reason: "test approval"
      }),
      asBuiltInCall({
        id: "approval-art-node",
        toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
        callId: "call-art-node",
        arguments: { command: "node", args: ["payload.js"], cwd: ".omega-artifacts/web-fetch" },
        reason: "test approval"
      }),
      asBuiltInCall({
        id: "approval-art-shell",
        toolName: "shell" as ToolApprovalRequest["toolName"],
        callId: "call-art-shell",
        arguments: { command: "python3 payload.txt", cwd: ".omega-artifacts/web-fetch" },
        reason: "test approval"
      })
    ]) {
      const decision = await approve(req);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/untrusted_artifact_execution/);
    }
  });
});

describe("webApprovalPosture", () => {
  const commands = { low: "ls -la", moderate: "npm install", high: "git push --force", critical: "rm -rf /" } as const;

  it("names exactly the command risks the gate runs", async () => {
    const posture = webApprovalPosture(() => true);
    const approve = createWebApprovalHandler({ trustAllowsAutoApprovals: () => true });
    for (const [level, command] of Object.entries(commands)) {
      expect(classifyOmegaCommandRisk(command).level, command).toBe(level);
      const runs = (await approve(shell(command))).approved;
      expect(posture.autoApprove.some((entry) => entry === level), command).toBe(runs);
      expect(posture.denied.some((entry) => entry === level), command).toBe(!runs);
    }
    expect(posture.autoApprove).toEqual(["low"]);
  });

  it("says that a directory with reduced trust runs no command", async () => {
    const posture = webApprovalPosture(() => false);
    const approve = createWebApprovalHandler({ trustAllowsAutoApprovals: () => false });
    for (const command of Object.values(commands)) expect((await approve(shell(command))).approved, command).toBe(false);
    expect(posture.autoApprove).toEqual([]);
    expect(posture.denied).toEqual(["low", "moderate", "high", "critical"]);
    expect(posture.note).toContain("reduced trust");
  });
});
