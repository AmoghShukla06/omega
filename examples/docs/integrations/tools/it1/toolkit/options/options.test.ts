// FullAccessToolkitOptions: each test checks what an option changes in the tool list, a tool's
// approval policy, or what a tool returns in a LocalSandbox.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveShell, type ToolExecutionContext } from "@omega/core";
import { main as approvals } from "./approvals.ts";
import { main as fetchUrl } from "./fetch-url.ts";
import { main as outputLimits } from "./output-limits.ts";
import { main as permissions } from "./permissions.ts";
import { main as profile } from "./profile.ts";
import { main as shell } from "./shell.ts";

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "omega-toolkit-opts-"));
  await mkdir(join(root, "notes"));
  for (const name of ["a", "b", "c", "d", "e"]) await writeFile(join(root, "notes", `${name}.md`), "x".repeat(50));
  return root;
}

test("enableForge, enableCompose, extraTools, forgedToolStore and enableToolSearch change the tool list", async () => {
  const { lean, found, team } = await profile();
  assert.equal(lean.includes("forge_tool") || lean.includes("compose_tool"), false);
  assert.ok(lean.includes("lookup_customer") && lean.includes("tool_search"));
  assert.deepEqual((found as { results: { name: string }[] }).results.map((r) => r.name), ["lookup_customer"]);
  assert.ok(team.includes("sync_tools"), "a forged-tool store adds sync_tools");
  assert.equal(team.includes("tool_search"), false);
  assert.ok(team.includes("forge_tool") && team.includes("compose_tool"));
});

test("the approval options apply with fullAccess: false and are overridden with full access", (t) => {
  const log = t.mock.method(console, "log", () => {});
  approvals();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "terminal_exec  governed: always, full access: never",
    "shell          governed: always, full access: never",
    "file_move      governed: always, full access: never",
    "file_delete    governed: always, full access: never",
    "edit_file      governed: always, full access: never",
    "fetch_url      governed: never, full access: never"
  ]);
});

// An over-budget stream comes back as a notice naming the saved copy, then its head (60% of the cap) and its tail.
async function assertCut(root: string, text: unknown, omitted: string, head: string, tail: string, whole: string) {
  const shown = String(text);
  const saved = /^\[Output too long to show whole: (\d+ chars omitted \(line 1 of 1\))\. Full output saved to (\.tool-output\/[^ ]+\.txt)\./u.exec(shown);
  assert.ok(saved, `a notice leads the cut output: ${shown.slice(0, 120)}`);
  assert.equal(saved[1], omitted);
  assert.ok(shown.endsWith(`]\n${head}\n[… ${omitted} …]\n${tail}`), "the head and tail follow the notice");
  assert.equal(await readFile(join(root, saved[2]!), "utf8"), whole, "the whole output is saved for the model to read");
}

test("the output limits cut stdout, stderr, file reads and listings; the timeouts stop slow commands", async () => {
  const root = await workspace();
  try {
    const { exec, shell: sh, read, list, slow, find } = await outputLimits(root);
    await assertCut(root, exec.stdout, "961 chars omitted (line 1 of 1)", "y".repeat(24), `${"y".repeat(15)}\n`, `${"y".repeat(1000)}\n`);
    // maxStderrChars caps stderr separately.
    await assertCut(root, exec.stderr, "976 chars omitted (line 1 of 1)", "e".repeat(15), `${"e".repeat(9)}\n`, `${"e".repeat(1000)}\n`);
    await assertCut(root, sh.stdout, "970 chars omitted (line 1 of 1)", "z".repeat(18), "z".repeat(12), "z".repeat(1000));
    assert.equal(read.content, "x".repeat(20));
    assert.equal(read.truncated, true);
    assert.deepEqual(list.entries, ["a.md", "b.md"]);
    assert.equal(list.truncated, true);
    assert.equal(list.totalEntries, 5);
    assert.equal(slow.timedOut, true);
    // findFilesTimeoutMs bounds find_files alone: it stops at 1 ms while the shell call above,
    // under defaultTimeoutMs, ran to the end.
    assert.equal(find.timedOut, true);
    assert.equal(find.stopReason, "time_limit");
    assert.equal(sh.timedOut, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cwd, loginShell, allowNetwork and terminalExecShellLines", async () => {
  const root = await workspace();
  try {
    const result = await shell(root);
    assert.equal(result.hasFetchUrl, false);
    assert.equal(String(result.shell.stdout).trim(), "5", "the shell ran in notes/");
    // The shell is the one Omega resolves (OMEGA_SHELL, a bash or zsh SHELL, else bash), spelled as it is spawned: `/bin/bash` where SHELL says so.
    assert.deepEqual((result.shell.evidence as { commandLine: string[] }).commandLine, [resolveShell().executable, "-c", "ls | wc -l"]);
    assert.equal(String(result.exec.stdout).trim(), "5", "terminal_exec ran the whole shell line");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("permissionController queues a request instead of writing; enableViewImage adds view_image", async () => {
  const root = await workspace();
  const context = { runId: "run-1", traceId: "trace-1", sessionId: "s-1", agent: { id: "helper", name: "Helper" } };
  try {
    const { write, pending, hasViewImage } = await permissions(root, context as unknown as Omit<ToolExecutionContext, "sandbox">);
    assert.match(write, /^Tool permission grant required; queued request perm_req_/);
    assert.deepEqual(pending.map((request) => [request.toolName, request.status]), [["file_write", "pending"]]);
    assert.equal(hasViewImage, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the permission guard covers edit_file and every shell line that may write, and asks nothing under full access", async () => {
  const { createFullAccessAgentToolkit, InMemoryPermissionStore, LocalSandbox, PermissionController } = await import("@omega/core");
  const root = await workspace();
  const base = { runId: "run-1", traceId: "trace-1", sessionId: "s-1", agent: { id: "helper", name: "Helper" } };
  const context = { ...base, sandbox: new LocalSandbox({ mode: "local", root }) } as unknown as ToolExecutionContext;
  try {
    const governed = createFullAccessAgentToolkit({ fullAccess: false, permissionController: new PermissionController(new InMemoryPermissionStore()) });
    const shellRun = (await governed.registry.get("shell")!.execute({ command: "true" }, context)) as { exitCode: number };
    assert.equal(shellRun.exitCode, 0, "a shell line that provably writes nothing needs no grant");
    const refused = { name: "ToolPermissionRequiredError" };
    await assert.rejects(Promise.resolve(governed.registry.get("shell")!.execute({ command: "printf x > notes/a.md" }, context)), refused);
    await assert.rejects(Promise.resolve(governed.registry.get("edit_file")!.execute({ path: "notes/a.md", oldString: "x", newString: "y", replaceAll: true }, context)), refused);
    const full = createFullAccessAgentToolkit({ permissionController: new PermissionController(new InMemoryPermissionStore()) });
    const wrote = await full.registry.get("file_write")!.execute({ path: "free.md", content: "x" }, context);
    assert.equal((wrote as { path: string }).path, "free.md", "under full access the default mode asks for no grant");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fetchUrlAllow: fetch_url refuses a loopback address until the app names the host", async (t) => {
  t.mock.method(console, "log", () => {});
  const root = await workspace();
  try {
    const { refused, body } = await fetchUrl(root);
    assert.equal(refused, "FetchUrlRefusedError (loopback)");
    assert.equal(body, "hello from 127.0.0.1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
