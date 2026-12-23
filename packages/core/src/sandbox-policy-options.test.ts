import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import type { SandboxAntiLeakViolation } from "./sandbox.js";

/** LocalSandbox policy options against real processes: inspectCommand, commandApproval, antiLeak, confineShell. */
let root: string;
let outside: string;
// The system temp directory is a writable scratch root of a confined shell, so confinement checks need a directory outside it.
let homeOutside: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-sbx-policy-")));
  outside = await realpath(await mkdtemp(path.join(tmpdir(), "omega-sbx-outside-")));
  homeOutside = path.join(homedir(), `.omega-sbx-r2-${path.basename(root)}`);
  await mkdir(homeOutside, { recursive: true });
  await writeFile(path.join(root, "keep.txt"), "keep");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
  await rm(homeOutside, { recursive: true, force: true });
});
const make = (extra: Record<string, unknown> = {}): LocalSandbox => new LocalSandbox({ mode: "local", root, ...extra } as never);
const sh = (line: string) => ({ command: "sh", args: ["-c", line] });
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("ignored path protection", () => {
  it("protects Git-ignored files and directories when explicitly enabled", async () => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    await writeFile(path.join(root, ".gitignore"), "ignored-dir/\n*.log\n", "utf8");
    await mkdir(path.join(root, "ignored-dir"), { recursive: true });
    await writeFile(path.join(root, "ignored-dir", "existing.txt"), "before", "utf8");
    await writeFile(path.join(root, "existing.log"), "before", "utf8");
    const sandbox = make({ antiLeak: { protectIgnoredPaths: true } });

    await expect(sandbox.writeFile("ignored-dir/existing.txt", "changed")).rejects.toThrow("read-only path");
    await expect(sandbox.run(sh("printf changed > ignored-dir/existing.txt"))).rejects.toThrow("read-only path");
    await expect(sandbox.run(sh("printf changed > new.log"))).rejects.toThrow("read-only path");
    expect(await readFile(path.join(root, "ignored-dir", "existing.txt"), "utf8")).toBe("before");
  });

  it("does not protect ignored paths unless the option is enabled", async () => {
    execFileSync("git", ["init", "-q"], { cwd: root });
    await writeFile(path.join(root, ".gitignore"), "*.log\n", "utf8");
    const sandbox = make();
    await sandbox.writeFile("new.log", "changed");
    expect(await readFile(path.join(root, "new.log"), "utf8")).toBe("changed");
  });
});

describe("inspectCommand", () => {
  const policy = {
    commandDenylist: ["rm"],
    antiLeak: { forbiddenPaths: [".env"], readOnlyPaths: ["ro.txt"], forbiddenCommandTokens: ["BADTOKEN"] },
    commandApproval: { requireApprovalFor: ["git push"] }
  };

  it("reports, for every refusal kind, exactly the message run() throws, and spawns nothing", async () => {
    const marker = path.join(root, "spawned.txt");
    const s = make(policy);
    const lines = [`rm keep.txt; echo x > ${marker}`, `cat .env; echo x > ${marker}`, `echo BADTOKEN > ${marker}`, `git push; echo x > ${marker}`];
    for (const line of lines) {
      const inspection = await s.inspectCommand(sh(line));
      expect(inspection.refusal, line).toBeTruthy();
      await expect(s.run(sh(line)), line).rejects.toThrow(inspection.refusal!);
    }
    expect(existsSync(marker)).toBe(false);
    expect(await readFile(path.join(root, "keep.txt"), "utf8")).toBe("keep");
  });

  it("refuses off-allowlist programs and a cwd outside the root, with run()'s message", async () => {
    const s = make({ commandAllowlist: ["echo"] });
    expect((await s.inspectCommand({ command: "ls" })).refusal).toMatch(/not allowed|allowlist/i);
    const cwd = await s.inspectCommand({ command: "echo", cwd: "../escape" });
    expect(cwd.refusal).toMatch(/escapes root/);
    await expect(s.run({ command: "echo", cwd: "../escape" })).rejects.toThrow(cwd.refusal!);
  });

  it("a runnable line has no refusal and an empty unresolved list; a line built at run time lists what could not be resolved", async () => {
    const s = make(policy);
    expect(await s.inspectCommand(sh("echo hi"))).toEqual({ unresolved: [] });
    const dynamic = await s.inspectCommand(sh('eval "$CMD"'));
    expect(dynamic.refusal).toBeUndefined();
    expect(dynamic.unresolved.map((u) => u.factor)).toContain("unresolvable_shell_construct");
    for (const u of dynamic.unresolved) expect(u.detail.length).toBeGreaterThan(0);
  });

  it("does not report to onViolation (nothing ran) while run() does", async () => {
    const violations: SandboxAntiLeakViolation[] = [];
    const s = make({ antiLeak: { forbiddenPaths: [".env"], onViolation: (v: SandboxAntiLeakViolation) => violations.push(v) } });
    await s.inspectCommand(sh("cat .env"));
    expect(violations).toEqual([]);
    await expect(s.run(sh("cat .env"))).rejects.toThrow();
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ operation: "exec", rule: "forbidden-path", matched: ".env" });
  });

  it("never asks the approver, and says a require-approval line is runnable only when an approver exists", async () => {
    let asked = 0;
    const withApprover = make({ ...policy, commandApprover: () => { asked += 1; return true; } });
    expect((await withApprover.inspectCommand(sh("git push"))).refusal).toBeUndefined();
    expect(asked).toBe(0);
    expect((await make(policy).inspectCommand(sh("git push"))).refusal).toMatch(/requires_approval/);
  });

  it("is fresh each call: a file planted between two inspections changes the verdict", async () => {
    const s = make({ antiLeak: { forbiddenPaths: ["secret.txt"] } });
    expect((await s.inspectCommand(sh("cat s*.txt"))).refusal).toBeUndefined();
    await writeFile(path.join(root, "secret.txt"), "s");
    expect((await s.inspectCommand(sh("cat s*.txt"))).refusal).toMatch(/protected path/);
  });
});

describe("commandApproval", () => {
  it("deny beats an approver that would say yes, and the approver is never asked", async () => {
    let asked = 0;
    const s = make({ commandApproval: { deny: ["rm"] }, commandApprover: () => { asked += 1; return true; } });
    await expect(s.run(sh("rm keep.txt"))).rejects.toThrow(/command-approval denied/);
    expect(asked).toBe(0);
    expect(existsSync(path.join(root, "keep.txt"))).toBe(true);
  });

  it("require-approval: no approver refuses, approver false refuses, approver true runs exactly once", async () => {
    const policy = { requireApprovalFor: ["touch"] };
    await expect(make({ commandApproval: policy }).run(sh("touch a.txt"))).rejects.toThrow(/requires_approval/);
    await expect(make({ commandApproval: policy, commandApprover: () => false }).run(sh("touch a.txt"))).rejects.toThrow(/not approved/);
    expect(existsSync(path.join(root, "a.txt"))).toBe(false);
    const seen: string[] = [];
    const yes = make({ commandApproval: policy, commandApprover: async (a: { command: string }) => { seen.push(a.command); return true; } });
    await yes.run(sh("touch a.txt"));
    expect(existsSync(path.join(root, "a.txt"))).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("touch");
  });

  it("an approver that throws or returns a non-true value refuses; nothing runs", async () => {
    const policy = { requireApprovalFor: ["touch"] };
    await expect(make({ commandApproval: policy, commandApprover: () => { throw new Error("approver down"); } }).run(sh("touch b.txt"))).rejects.toThrow();
    await expect(make({ commandApproval: policy, commandApprover: (() => "yes") as never }).run(sh("touch b.txt"))).rejects.toThrow(/not approved/);
    expect(existsSync(path.join(root, "b.txt"))).toBe(false);
  });

  it("an allow list with the default decision denies a line that matches nothing, and lets a matching line run", async () => {
    const s = make({ commandApproval: { allow: ["echo"] } });
    expect((await s.run(sh("echo ok"))).stdout.trim()).toBe("ok");
    await expect(s.run(sh("touch c.txt"))).rejects.toThrow(/command-approval/);
    expect(existsSync(path.join(root, "c.txt"))).toBe(false);
  });

  it("without a commandApproval policy nothing is graded: a line that others would gate runs", async () => {
    await make().run(sh("touch d.txt"));
    expect(existsSync(path.join(root, "d.txt"))).toBe(true);
  });

  it("20 concurrent gated runs each ask once and each get their own answer", async () => {
    let asked = 0;
    const s = make({ commandApproval: { requireApprovalFor: ["echo"] }, commandApprover: async () => { asked += 1; await new Promise((r) => setTimeout(r, 5)); return true; } });
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => s.run(sh(`echo job-${i}`))));
    out.forEach((r, i) => expect(r.stdout.trim()).toBe(`job-${i}`));
    expect(asked).toBe(20);
  });
});

describe("antiLeak", () => {
  it("file tools: a forbidden path cannot be read or written; a read-only path reads but does not write", async () => {
    await writeFile(path.join(root, ".env"), "TOKEN=1");
    await writeFile(path.join(root, "ro.txt"), "readonly");
    const violations: SandboxAntiLeakViolation[] = [];
    const s = make({ antiLeak: { forbiddenPaths: [".env"], readOnlyPaths: ["ro.txt"], onViolation: (v: SandboxAntiLeakViolation) => violations.push(v) } });
    await expect(s.readFile(".env")).rejects.toThrow();
    await expect(s.writeFile(".env", "x")).rejects.toThrow();
    expect(await s.readFile("ro.txt")).toBe("readonly");
    await expect(s.writeFile("ro.txt", "changed")).rejects.toThrow();
    expect(await readFile(path.join(root, "ro.txt"), "utf8")).toBe("readonly");
    expect(await readFile(path.join(root, ".env"), "utf8")).toBe("TOKEN=1");
    expect(violations.map((v) => v.rule)).toEqual(expect.arrayContaining(["forbidden-path", "read-only-write"]));
  });

  it("a forbidden path is refused when reached through ../ , a ./ prefix, a symlink, or a glob in a shell line", async () => {
    await writeFile(path.join(root, ".env"), "TOKEN=1");
    const { symlink } = await import("node:fs/promises");
    await symlink(".env", path.join(root, "alias.txt"));
    const s = make({ antiLeak: { forbiddenPaths: [".env"] } });
    await expect(s.readFile("./sub/../.env")).rejects.toThrow();
    await expect(s.readFile("alias.txt")).rejects.toThrow();
    for (const line of ["cat ./.env", "cat alias.txt", "cat .e*", "cat sub/../.env"]) {
      await expect(s.run(sh(line)), line).rejects.toThrow(/protected|anti-leak/i);
    }
  });

  it("forbiddenCommandTokens deny a command that mentions the token anywhere, and an unrelated command runs", async () => {
    const s = make({ antiLeak: { forbiddenCommandTokens: ["ANTHROPIC_API_KEY"] } });
    await expect(s.run(sh("echo $ANTHROPIC_API_KEY"))).rejects.toThrow(/protected token/);
    await expect(s.run({ command: "echo", args: ["ANTHROPIC_API_KEY"] })).rejects.toThrow(/protected token/);
    expect((await s.run(sh("echo fine"))).stdout.trim()).toBe("fine");
  });

  it("a command that changes a read-only file is reported as having run, with the protected path named", async () => {
    await writeFile(path.join(root, "ro.txt"), "readonly");
    // confineShell "off": the put-back path. With a kernel rule (the Linux default) the write never lands; see sandbox-read-only-paths.test.ts.
    const s = make({ confineShell: "off", antiLeak: { readOnlyPaths: ["ro.txt"] } });
    await expect(s.run(sh("echo changed > ro.txt"))).rejects.toMatchObject({ name: "SandboxProtectedPathMutationError" });
  });

  it("with no antiLeak policy, the same reads are allowed (control)", async () => {
    await writeFile(path.join(root, ".env"), "TOKEN=1");
    expect(await make().readFile(".env")).toBe("TOKEN=1");
    expect((await make().run(sh("cat .env"))).stdout).toBe("TOKEN=1");
  });
});

describe("confineShell", () => {
  it("off: the report says shell writes are unenforced and a command can write outside the root", async () => {
    const report = make({ confineShell: "off" }).describeConfinement();
    expect(report.shell).toMatchObject({ requested: "off", writeConfinement: "unenforced", mechanism: "none" });
    expect(report.shell.readConfinement).toBe("unenforced");
    const target = path.join(outside, "off.txt");
    await make({ confineShell: "off" }).run(sh(`echo x > ${target}`));
    expect(existsSync(target)).toBe(true);
  });

  it("the default is off", async () => {
    expect(make().describeConfinement().shell.requested).toBe("off");
  });

  it("required either confines or refuses: never runs a command unconfined", async () => {
    const s = make({ confineShell: "required" });
    const report = s.describeConfinement();
    const target = path.join(homeOutside, "req.txt");
    // On Linux, writes confined by Landlock alone are not enough for "required": without the mount namespace it refuses.
    const mountUnavailable = report.shell.mountNamespace !== undefined && !report.shell.mountNamespace.enforced;
    if (report.shell.writeConfinement === "enforced" && !mountUnavailable) {
      const r = await s.run(sh(`echo x > ${target}; echo status=$?`));
      expect(existsSync(target)).toBe(false);
      expect(r.stdout + r.stderr).toMatch(/status=[1-9]|denied|not permitted|Operation not permitted/i);
    } else {
      await expect(s.run(sh(`echo x > ${target}`))).rejects.toThrow(/confine/i);
      expect(existsSync(target)).toBe(false);
      expect((await s.inspectCommand(sh("echo x"))).refusal).toMatch(/confine/i);
    }
  });

  it("auto confines where it can: writes inside the root still work, writes outside it do not", async () => {
    const s = make({ confineShell: "auto" });
    if (s.describeConfinement().shell.writeConfinement !== "enforced") return; // nothing to confine with on this host: required covers the refusal
    await s.run(sh("echo inside > in.txt"));
    expect(await readFile(path.join(root, "in.txt"), "utf8")).toContain("inside");
    const target = path.join(homeOutside, "escape.txt");
    await s.run(sh(`echo x > ${target}`)).catch(() => undefined);
    expect(existsSync(target)).toBe(false);
  });

  it("extraWritablePaths widen the writable set, are listed in the report, and nothing else widens", async () => {
    const s = make({ confineShell: "auto", extraWritablePaths: [homeOutside] });
    const report = s.describeConfinement();
    if (report.shell.writeConfinement !== "enforced") return;
    expect(report.shell.writableRoots).toContain(await realpath(homeOutside));
    await s.run(sh(`echo ok > ${path.join(homeOutside, "w.txt")}`));
    expect(await readFile(path.join(homeOutside, "w.txt"), "utf8")).toContain("ok");
    expect(make({ confineShell: "auto" }).describeConfinement().shell.writableRoots).not.toContain(await realpath(homeOutside));
  });
});

describe("timeout and abort kill detached children", () => {
  it("a timed-out command's background grandchild is killed even when the shell ignores SIGTERM", async () => {
    const s = make({ timeoutMs: 500 });
    const t0 = Date.now();
    const r = await s.run(sh("trap '' TERM; sleep 60 & echo $!; wait"));
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(8000);
    const pid = Number(r.stdout.trim());
    expect(pid).toBeGreaterThan(1);
    await new Promise((x) => setTimeout(x, 300));
    expect(alive(pid)).toBe(false);
  });

  it("an abort kills the whole group, reports cancelled, and a later command is unaffected", async () => {
    const s = make({ timeoutMs: 30_000 });
    const controller = new AbortController();
    const pidFile = path.join(root, "child.pid");
    const pending = s.run({ ...sh(`sleep 60 & echo $! > ${pidFile}; wait`), signal: controller.signal } as never);
    await new Promise<void>((resolve) => { const t = setInterval(() => { if (existsSync(pidFile)) { clearInterval(t); resolve(); } }, 20); });
    controller.abort();
    const r = await pending.then((x) => x, (e: unknown) => ({ error: String(e) }));
    if ("cancelled" in r) expect(r.cancelled).toBe(true);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    await new Promise((x) => setTimeout(x, 400));
    expect(alive(pid)).toBe(false);
    expect((await s.run(sh("echo after"))).stdout.trim()).toBe("after");
  });

  it("output is bounded by what the child writes, not truncated silently for a normal command", async () => {
    const r = await make().run(sh("yes x | head -c 200000"));
    expect(r.stdout.length).toBeGreaterThanOrEqual(190_000);
  });
});
