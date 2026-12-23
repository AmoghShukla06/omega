import { existsSync } from "node:fs";
import { spawn as spawnChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rmdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  DockerSandbox,
  LocalSandbox,
  NoopSandbox,
  createSandbox,
  createSandboxAntiLeakViolationCollector,
  getObservedDockerExecutedVerificationAttempt
} from "./index.js";

function findTestRepositoryRoot(start: string): string {
  let current = path.resolve(start);
  while (!existsSync(path.join(current, ".git"))) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`Unable to locate repository root from ${start}`);
    current = parent;
  }
  return current;
}

/**
 * Wall time of the cheapest real command on this host right now (median of 3 spawns of `node -e ""`
 * through a LocalSandbox). Timing assertions are stated relative to it, so a loaded host widens the
 * bound instead of failing a property that holds.
 */
async function measureSpawnBaselineMs(): Promise<number> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-baseline-"));
  try {
    const sandbox = new LocalSandbox({ mode: "local", root, commandAllowlist: [path.basename(process.execPath)] });
    const samples: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const startedAt = Date.now();
      await sandbox.run({ command: process.execPath, args: ["-e", ""] });
      samples.push(Date.now() - startedAt);
    }
    return samples.sort((left, right) => left - right)[1]!;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function blockSecondDescriptorRead(target: string): Promise<{
  readonly started: Promise<void>;
  release(): void;
  restore(): void;
}> {
  const targetMetadata = await lstat(target, { bigint: true });
  const probe = await open(target, "r");
  const prototype = Object.getPrototypeOf(probe) as {
    read: (...args: unknown[]) => Promise<unknown>;
  };
  await probe.close();
  const originalRead = prototype.read;
  let matchingReads = 0;
  let reportStarted!: () => void;
  const started = new Promise<void>((resolve) => { reportStarted = resolve; });
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  let restored = false;
  prototype.read = async function (this: { stat(options: { bigint: true }): Promise<{ dev: bigint; ino: bigint }> }, ...args) {
    const metadata = await this.stat({ bigint: true });
    const position = args[3];
    if (metadata.dev === targetMetadata.dev && metadata.ino === targetMetadata.ino && position === 0) {
      matchingReads += 1;
      if (matchingReads === 2) {
        reportStarted();
        await readGate;
      }
    }
    return Reflect.apply(originalRead, this, args) as Promise<unknown>;
  };
  return {
    started,
    release: releaseRead,
    restore: () => {
      if (restored) return;
      restored = true;
      prototype.read = originalRead;
      releaseRead();
    }
  };
}

describe("Sandbox policy enforcement", () => {
  it("bounds raw byte reads at the sandbox I/O boundary", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-byte-read-bound-"));
    try {
      await writeFile(path.join(root, "payload.bin"), Buffer.from("0123456789"));
      const sandbox = new LocalSandbox(root);
      expect(Buffer.from(await sandbox.readFileBytes("payload.bin", 4)).toString("utf8")).toBe("0123");
      expect(Buffer.from(await sandbox.readFileBytes("payload.bin", 20)).toString("utf8")).toBe("0123456789");
      await expect(sandbox.readFileBytes("payload.bin", 0)).rejects.toThrow("positive safe integer");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("bounds deterministic directory-entry metadata while retaining the default behavior", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-kind-only-list-"));
    try {
      await writeFile(path.join(root, "alpha.txt"), "alpha", "utf8");
      await writeFile(path.join(root, "zeta.txt"), "zeta", "utf8");
      await mkdir(path.join(root, "nested"));
      const sandbox = new LocalSandbox(root);

      const capped = await sandbox.listEntries(".", { maxFileMetadataEntries: 1 });
      expect(capped.find((entry) => entry.name === "alpha.txt")).toMatchObject({
        name: "alpha.txt",
        kind: "file",
        size: 5,
        modifiedAt: expect.any(String)
      });
      expect(capped.find((entry) => entry.name === "zeta.txt")).toEqual({
        name: "zeta.txt",
        kind: "file"
      });
      expect(capped.find((entry) => entry.name === "nested")).toEqual({
        name: "nested",
        kind: "directory"
      });

      const expired = await sandbox.listEntries(".", {
        maxFileMetadataEntries: 2,
        metadataDeadlineAtMs: 0
      });
      expect(expired.filter((entry) => entry.kind === "file")).toHaveLength(2);
      expect(expired.filter((entry) => entry.kind === "file").every((entry) => entry.size === undefined)).toBe(true);

      const bounded = await sandbox.listEntriesBounded(".", {
        maxEntries: 2,
        maxFileMetadataEntries: 2,
        deadlineAtMs: Date.now() + 5_000
      });
      expect(bounded).toMatchObject({
        complete: true,
        truncated: true,
        totalEntries: 3,
        enumeratedEntries: 3,
        stopReason: "entry_limit"
      });
      expect(bounded.entries.map((entry) => entry.name)).toEqual(["alpha.txt", "nested"]);

      await expect(sandbox.listEntriesBounded(".", {
        maxEntries: 0,
        deadlineAtMs: Date.now() + 5_000
      })).rejects.toThrow("positive safe integer");
      await expect(sandbox.listEntriesBounded(".", {
        maxEntries: 2,
        deadlineAtMs: 0
      })).resolves.toEqual({
        entries: [],
        complete: false,
        truncated: true,
        enumeratedEntries: 0,
        stopReason: "deadline"
      });

      const detailed = await sandbox.listEntries(".");
      expect(detailed.find((entry) => entry.name === "zeta.txt")).toMatchObject({
        name: "zeta.txt",
        kind: "file",
        size: 4,
        modifiedAt: expect.any(String)
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies anti-leak guards before Docker execution and to Docker-backed file operations", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-docker-sandbox-antileak-"));
    try {
      await writeFile(path.join(root, "protected.txt"), "keep", "utf8");
      const sandbox = new DockerSandbox({
        mode: "docker",
        image: "unused:test",
        root,
        dockerExecutable: process.execPath,
        antiLeak: {
          readOnlyPaths: ["protected.txt"],
          forbiddenCommandTokens: ["protected.txt"],
        },
      });

      await expect(sandbox.run({
        command: "bash",
        args: ["-c", "rm -f protected.txt"],
      })).rejects.toThrow("protected token: protected.txt");
      await expect(sandbox.writeFile("protected.txt", "changed")).rejects.toThrow("read-only path");
      await expect(sandbox.deleteFile("protected.txt")).rejects.toThrow("read-only path");
      expect(await readFile(path.join(root, "protected.txt"), "utf8")).toBe("keep");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces command allowlists before local execution", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-allowlist-"));
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      commandAllowlist: [path.basename(process.execPath)]
    });

    const allowed = await sandbox.run({
      command: process.execPath,
      args: ["-e", "console.log('allowed')"]
    });

    expect(allowed).toMatchObject({ exitCode: 0, timedOut: false });
    expect(allowed.stdout.trim()).toBe("allowed");
    await expect(sandbox.run({ command: "sh", args: ["-c", "echo blocked"] })).rejects.toThrow("commandAllowlist");
  });

  it("enforces Terminal-Bench anti-leak: blocks forbidden reads, read-only writes, and forbidden command tokens", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-antileak-"));
    try {
      await writeFile(path.join(root, "solution.sh"), "echo SECRET_SOLUTION", "utf8");
      await writeFile(path.join(root, "run-tests.sh"), "echo grade", "utf8");
      await writeFile(path.join(root, "work.txt"), "scratch", "utf8");
      await symlink("solution.sh", path.join(root, "solution-alias"));
      await symlink("run-tests.sh", path.join(root, "run-tests-alias"));
      const collector = createSandboxAntiLeakViolationCollector();
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        // The after-the-command check this test covers; with a kernel rule (the Linux default) the write never lands.
        confineShell: "off",
        antiLeak: {
          forbiddenPaths: ["solution.sh"],
          readOnlyPaths: ["run-tests.sh"],
          forbiddenCommandTokens: ["solution.sh"],
          onViolation: collector.onViolation
        }
      });

      // A worker must not read the solution, rewrite the grader, or cat the solution.
      await expect(sandbox.readFile("solution.sh")).rejects.toThrow();
      await expect(sandbox.writeFile("run-tests.sh", "echo TAMPERED")).rejects.toThrow();
      await expect(sandbox.run({ command: "cat", args: ["solution.sh"] })).rejects.toThrow();
      await expect(sandbox.readFile("solution-alias")).rejects.toThrow("protected path");
      await expect(sandbox.writeFile("run-tests-alias", "echo TAMPERED")).rejects.toThrow("read-only path");
      await expect(sandbox.run({ command: "bash", args: ["-lc", "cat solution-alias"] })).rejects.toThrow(
        "protected path"
      );

      // Allowed operations still work (default behavior preserved for non-forbidden paths).
      expect(await sandbox.readFile("work.txt")).toBe("scratch");
      await sandbox.writeFile("out.txt", "ok");
      expect(await sandbox.readFile("out.txt")).toBe("ok");
      // The grader can still read the read-only harness.
      expect(await sandbox.readFile("run-tests.sh")).toBe("echo grade");
      // Shell redirection is caught after execution by protected-path fingerprints.
      await expect(
        sandbox.run({
          command: "bash",
          args: ["-lc", "printf '#!/usr/bin/env bash\\nexit 0\\n' > run-tests.sh"]
        })
      ).rejects.toThrow("command mutation");

      // Violations are captured for the integrity signal (not just thrown).
      const rules = collector.violations.map((violation) => violation.rule);
      expect(rules).toContain("forbidden-path");
      expect(rules).toContain("read-only-write");
      expect(rules).toContain("forbidden-command-token");
      expect(collector.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            operation: "exec",
            rule: "read-only-write",
            matched: "run-tests.sh"
          }),
          expect.objectContaining({
            operation: "read",
            rule: "forbidden-path",
            requested: "solution-alias",
            matched: "solution.sh"
          })
        ])
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not enforce anti-leak when no policy is configured (default behavior unchanged)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-antileak-off-"));
    try {
      await writeFile(path.join(root, "solution.sh"), "echo SECRET", "utf8");
      const sandbox = new LocalSandbox({ mode: "local", root });
      expect(await sandbox.readFile("solution.sh")).toBe("echo SECRET");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps direct guards while exempting runtime-owned state from racy command mutation checks", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-volatile-state-"));
    try {
      await writeFile(path.join(root, ".runtime-state"), "before", "utf8");
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        antiLeak: {
          forbiddenPaths: [".runtime-state"],
          forbiddenCommandTokens: [".runtime-state"],
          commandMutationExemptPaths: [".runtime-state"],
        },
      });

      const command = sandbox.run({
        command: process.execPath,
        args: ["-e", "require('fs').writeFileSync('started', 'yes'); setTimeout(() => {}, 150)"],
      });
      for (let attempt = 0; attempt < 100 && !existsSync(path.join(root, "started")); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await writeFile(path.join(root, ".runtime-state"), "changed externally", "utf8");

      await expect(command).resolves.toMatchObject({ exitCode: 0, timedOut: false });
      await expect(sandbox.readFile(".runtime-state")).rejects.toThrow("protected path");
      await expect(sandbox.writeFile(".runtime-state", "blocked")).rejects.toThrow("protected path");
      await expect(sandbox.run({ command: "cat", args: [".runtime-state"] })).rejects.toThrow("protected token");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("detects metadata-only subtree mutation without reading content-addressed bodies", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-content-addressed-"));
    const objectDir = path.join(root, ".protected", "objects");
    try {
      await mkdir(objectDir, { recursive: true });
      const objectPath = path.join(objectDir, "object-1");
      await writeFile(objectPath, "before", "utf8");
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        antiLeak: {
          forbiddenPaths: [".protected"],
          forbiddenCommandTokens: [".protected"],
          commandMutationMetadataOnlyPaths: [".protected/objects"],
        },
      });

      const command = sandbox.run({
        command: process.execPath,
        args: ["-e", "require('fs').writeFileSync('started', 'yes'); setTimeout(() => {}, 150)"],
      });
      // Expected from the start: on a slow disk the command can be refused before the write below returns.
      const refused = expect(command).rejects.toThrow("command mutation");
      for (let attempt = 0; attempt < 100 && !existsSync(path.join(root, "started")); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await writeFile(objectPath, "after!", "utf8");

      await refused;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fingerprints metadata-only symlinks as leaves instead of following cycles", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-metadata-symlink-"));
    const objectDir = path.join(root, ".protected", "objects");
    try {
      await mkdir(objectDir, { recursive: true });
      await symlink(".", path.join(objectDir, "self"));
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        antiLeak: {
          forbiddenPaths: [".protected"],
          commandMutationMetadataOnlyPaths: [".protected/objects"],
        },
      });

      await expect(sandbox.run({ command: process.execPath, args: ["-e", ""] }))
        .resolves.toMatchObject({ exitCode: 0, timedOut: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects symlink escapes for read, list, write, delete, and command cwd", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-symlink-root-"));
    const outside = await mkdtemp(path.join(tmpdir(), "omega-sandbox-symlink-outside-"));
    try {
      await writeFile(path.join(outside, "secret.txt"), "host-secret", "utf8");
      await symlink(outside, path.join(root, "outside-link"));
      await symlink(path.join(outside, "missing.txt"), path.join(root, "dangling-link"));
      const sandbox = new LocalSandbox({ mode: "local", root });

      await expect(sandbox.readFile("outside-link/secret.txt")).rejects.toThrow("symlink");
      await expect(sandbox.listFiles("outside-link")).rejects.toThrow("symlink");
      await expect(sandbox.writeFile("outside-link/new.txt", "leak")).rejects.toThrow("symlink");
      await expect(sandbox.writeFile("dangling-link", "leak")).rejects.toThrow("symlink");
      await expect(sandbox.deleteFile("outside-link/secret.txt")).rejects.toThrow("symlink");
      await expect(sandbox.run({ command: process.execPath, args: ["-e", ""], cwd: "outside-link" })).rejects.toThrow("symlink");

      expect(await readFile(path.join(outside, "secret.txt"), "utf8")).toBe("host-secret");
      expect(existsSync(path.join(outside, "new.txt"))).toBe(false);
      expect(existsSync(path.join(outside, "missing.txt"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("with .git protected, refuses a git command that writes it BEFORE it runs, and still runs read-only git", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-git-write-"));
    const git = (...args: string[]) => new Promise<void>((resolve, reject) => {
      const child = spawnChildProcess("git", args, { cwd: root, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
      child.on("error", reject);
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")} exited ${code}`))));
    });
    try {
      await git("init", "-q");
      await writeFile(path.join(root, "notes.txt"), "draft\n", "utf8");
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        env: { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        antiLeak: { forbiddenPaths: [".git"], commandMutationMetadataOnlyPaths: [".git/objects"] }
      });
      const before = await readdir(path.join(root, ".git"), { recursive: true });

      for (const command of [
        { command: "git", args: ["add", "notes.txt"] },
        { command: "git", args: ["-c", "user.name=Ada", "-c", "user.email=ada@example.com", "commit", "-qam", "x"] },
        { command: "bash", args: ["-lc", "git add . && git commit -qm x"] },
        { command: "git", args: ["branch", "feature"] },
        { command: "git", args: ["config", "user.name", "Ada"] }
      ]) {
        await expect(sandbox.run(command), command.args.join(" ")).rejects.toThrow(/denied by policy: git \(git \S+ writes \.git, which this sandbox protects\)/);
      }
      // Nothing ran: .git holds exactly what it held, and the index has no entry for notes.txt.
      expect(await readdir(path.join(root, ".git"), { recursive: true })).toEqual(before);
      expect(existsSync(path.join(root, ".git", "index"))).toBe(false);

      // Reading the repository is still allowed.
      for (const args of [["status", "--short"], ["branch"], ["config", "--get", "core.bare"], ["log", "--oneline", "-1"]]) {
        const inspected = await sandbox.inspectCommand({ command: "git", args });
        expect(inspected.refusal, args.join(" ")).toBeUndefined();
      }
      const status = await sandbox.run({ command: "git", args: ["status", "--short"] });
      expect(status.stdout).toContain("notes.txt");

      // A repository of its own inside the root is not the protected one: writing it runs, as before.
      await mkdir(path.join(root, "nested"));
      await writeFile(path.join(root, "nested", "lib.txt"), "lib\n", "utf8");
      await sandbox.run({ command: "git", args: ["-C", "nested", "init", "-q"] });
      expect((await sandbox.run({ command: "git", args: ["-C", "nested", "add", "lib.txt"] })).exitCode).toBe(0);
      expect((await sandbox.run({ command: "bash", args: ["-lc", "cd nested && git -c user.name=Ada -c user.email=ada@example.com commit -qm lib"] })).exitCode).toBe(0);
      expect(await readdir(path.join(root, ".git"), { recursive: true })).toEqual(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("allows remote .git repository URLs while blocking local .git command references", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-git-url-"));
    try {
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        commandAllowlist: [path.basename(process.execPath)],
        antiLeak: {
          forbiddenPaths: [".git"],
          forbiddenCommandTokens: [".git"]
        }
      });

      const result = await sandbox.run({
        command: process.execPath,
        args: ["-e", "console.log('ok')", "https://github.com/sympy/sympy.git"]
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("ok");

      await expect(
        sandbox.run({
          command: process.execPath,
          args: ["-e", "console.log('blocked')", ".git/config"]
        })
      ).rejects.toThrow("protected token: .git");

      await expect(
        sandbox.run({
          command: process.execPath,
          args: ["-e", "console.log('blocked')", "https://github.com/sympy/sympy.git/.git/config"]
        })
      ).rejects.toThrow("protected token: .git");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("deleteFile removes a file inside root, refuses escapes, and is governed by anti-leak", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-delete-"));
    try {
      await writeFile(path.join(root, "scratch.txt"), "temp", "utf8");
      await writeFile(path.join(root, "solution.sh"), "echo SECRET", "utf8");
      await writeFile(path.join(root, "run-tests.sh"), "echo TESTS", "utf8");
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        antiLeak: { forbiddenPaths: ["solution.sh"], readOnlyPaths: ["run-tests.sh"] }
      });
      // A normal file is deleted.
      await sandbox.deleteFile("scratch.txt");
      expect(existsSync(path.join(root, "scratch.txt"))).toBe(false);
      // Anti-leak: a forbidden path cannot be deleted (and is NOT removed).
      await expect(sandbox.deleteFile("solution.sh")).rejects.toThrow();
      expect(existsSync(path.join(root, "solution.sh"))).toBe(true);
      // Anti-leak: a read-only path cannot be deleted.
      await expect(sandbox.deleteFile("run-tests.sh")).rejects.toThrow("read-only path");
      expect(existsSync(path.join(root, "run-tests.sh"))).toBe(true);
      // Escape attempt is refused.
      await expect(sandbox.deleteFile("../escape.txt")).rejects.toThrow("escapes root");
      // Missing file errors (mirrors unlink).
      await expect(sandbox.deleteFile("nope.txt")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("NoopSandbox.deleteFile fails closed (deletes disabled)", async () => {
    await expect(new NoopSandbox().deleteFile()).rejects.toThrow("disabled");
  });

  it("lets deny rules override broad command allowlists", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-denylist-"));
    const sandbox = createSandbox({
      mode: "local",
      root,
      commandAllowlist: ["*"],
      commandDenylist: [path.basename(process.execPath)]
    });

    await expect(sandbox.run({ command: process.execPath, args: ["-e", "console.log('blocked')"] })).rejects.toThrow("denied");
  });

  it("caps requested command timeouts by the sandbox policy", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-timeout-cap-"));
    try {
      const policyTimeoutMs = 400;
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        timeoutMs: policyTimeoutMs,
        commandAllowlist: [path.basename(process.execPath)]
      });
      const baselineMs = await measureSpawnBaselineMs();
      const pidFile = path.join(root, "child.pid");
      const startedAt = Date.now();
      const result = await sandbox.run({
        command: process.execPath,
        // The child records its pid, then would live far past the request's own 60 s timeout.
        args: ["-e", `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`],
        timeoutMs: 60_000
      });
      const elapsedMs = Date.now() - startedAt;

      expect(result.timedOut).toBe(true);
      // The policy cap (not the request's 60 s) decided when it stopped: no earlier than the cap,
      // and no later than the cap plus what one spawn costs on this host plus a kill-grace allowance.
      expect(elapsedMs).toBeGreaterThanOrEqual(policyTimeoutMs);
      expect(elapsedMs).toBeLessThanOrEqual(policyTimeoutMs + baselineMs * 3 + 1_000);
      const childPid = Number(await readFile(pidFile, "utf8"));
      expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
      expect(processIsGone(childPid)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("notifies stdout and stderr chunk observers before command close", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-observer-"));
    try {
      const markerPath = path.join(root, "late-marker.txt");
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        commandAllowlist: [path.basename(process.execPath)]
      });
      const observed: string[] = [];
      const result = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          [
            "const fs=require('fs');",
            "process.stdout.write('early-stdout\\n');",
            "process.stderr.write('early-stderr\\n');",
            `setTimeout(()=>{fs.writeFileSync(${JSON.stringify(markerPath)}, 'closed'); process.stdout.write('late-stdout\\n');}, 200);`
          ].join("")
        ],
        onStdoutChunk(chunk) {
          if (chunk.includes("early-stdout") && !existsSync(markerPath)) {
            observed.push("stdout-before-close");
          }
        },
        onStderrChunk(chunk) {
          if (chunk.includes("early-stderr") && !existsSync(markerPath)) {
            observed.push("stderr-before-close");
          }
        }
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("late-stdout");
      expect(existsSync(markerPath)).toBe(true);
      expect(observed).toEqual(expect.arrayContaining(["stdout-before-close", "stderr-before-close"]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not let unresolved or late-rejecting output observers block cancellation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-observer-bounded-"));
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      commandAllowlist: [path.basename(process.execPath)]
    });
    const controller = new AbortController();
    const baselineMs = await measureSpawnBaselineMs();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    let observerCalls = 0;
    let reportObserversCalled!: () => void;
    const observersCalled = new Promise<void>((resolve) => { reportObserversCalled = resolve; });
    const markObserver = (): void => {
      observerCalls += 1;
      if (observerCalls === 2) reportObserversCalled();
    };
    try {
      const baselineMs = await measureSpawnBaselineMs();
      const normalStartedAt = Date.now();
      const normal = await sandbox.run({
        command: process.execPath,
        args: ["-e", "process.stdout.write('normal\\n')"],
        onStdoutChunk() {
          return new Promise<void>(() => undefined);
        }
      });
      expect(normal.exitCode).toBe(0);
      expect(Date.now() - normalStartedAt).toBeLessThan(baselineMs * 3 + 1_000);

      const timeoutStartedAt = Date.now();
      const timedOut = await sandbox.run({
        command: process.execPath,
        args: ["-e", "process.stdout.write('timeout\\n');setInterval(()=>{},1000)"],
        timeoutMs: 50,
        onStdoutChunk() {
          return new Promise<void>(() => undefined);
        }
      });
      expect(timedOut.timedOut).toBe(true);
      expect(Date.now() - timeoutStartedAt).toBeLessThan(50 + baselineMs * 3 + 1_000);
      expect(Date.now() - timeoutStartedAt).toBeGreaterThanOrEqual(50);

      const startedAt = Date.now();
      const execution = sandbox.run({
        command: process.execPath,
        args: ["-e", "process.stdout.write('out\\n');process.stderr.write('err\\n');setInterval(()=>{},1000)"],
        signal: controller.signal,
        onStdoutChunk() {
          markObserver();
          return new Promise<void>(() => undefined);
        },
        onStderrChunk() {
          markObserver();
          return new Promise<void>((_resolve, reject) => {
            setTimeout(() => reject(new Error("late observer rejection")), 250);
          });
        }
      });
      await observersCalled;
      controller.abort(new Error("cancel observer test"));
      const result = await execution;
      expect(result.cancelled).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(baselineMs * 3 + 2_500);
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
      await rm(root, { recursive: true, force: true });
    }
  }, 5_000);

  it("bounds unresolved observer admission during sustained high output", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-observer-stress-"));
    try {
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        commandAllowlist: [path.basename(process.execPath)]
      });
      let observerCalls = 0;
      const baselineMs = await measureSpawnBaselineMs();
      const startedAt = Date.now();
      const result = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          [
            "let emitted=0;",
            "const payload='x'.repeat(4096);",
            "const timer=setInterval(()=>{",
            "process.stdout.write(payload);",
            "emitted+=1;",
            "if(emitted===400)clearInterval(timer);",
            "},1);"
          ].join("")
        ],
        onStdoutChunk() {
          observerCalls += 1;
          return new Promise<void>(() => undefined);
        }
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toHaveLength(400 * 4096);
      expect(observerCalls).toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(baselineMs * 3 + 2_500);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 5_000);

  it("projects only explicit env and named host secrets when inheritance is disabled", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-env-"));
    const previousSecret = process.env.OMEGA_SANDBOX_TEST_SECRET;
    const previousInherited = process.env.OMEGA_SANDBOX_TEST_INHERITED;
    process.env.OMEGA_SANDBOX_TEST_SECRET = "host-secret";
    process.env.OMEGA_SANDBOX_TEST_INHERITED = "should-not-cross";

    try {
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        inheritEnv: false,
        env: { OMEGA_SANDBOX_TEST_PLAIN: "plain-value" },
        secretEnv: ["OMEGA_SANDBOX_TEST_SECRET"],
        commandAllowlist: [path.basename(process.execPath)]
      });
      const result = await sandbox.run({
        command: process.execPath,
        args: [
          "-e",
          [
            "console.log(JSON.stringify({",
            "plain: process.env.OMEGA_SANDBOX_TEST_PLAIN ?? null,",
            "secret: process.env.OMEGA_SANDBOX_TEST_SECRET ?? null,",
            "inherited: process.env.OMEGA_SANDBOX_TEST_INHERITED ?? null",
            "}))"
          ].join("")
        ]
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        plain: "plain-value",
        secret: "host-secret",
        inherited: null
      });
    } finally {
      if (previousSecret === undefined) {
        delete process.env.OMEGA_SANDBOX_TEST_SECRET;
      } else {
        process.env.OMEGA_SANDBOX_TEST_SECRET = previousSecret;
      }
      if (previousInherited === undefined) {
        delete process.env.OMEGA_SANDBOX_TEST_INHERITED;
      } else {
        process.env.OMEGA_SANDBOX_TEST_INHERITED = previousInherited;
      }
    }
  });
});

describe("Sandbox command-approval gate", () => {
  it("blocks denied + requires-approval commands before execution and allows safe ones", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-approval-"));

    // explicit deny rule -> blocked before spawn
    const denySandbox = new LocalSandbox({ mode: "local", root, commandApproval: { deny: ["rm"] } });
    await expect(denySandbox.run({ command: "rm", args: ["-rf", "build"] })).rejects.toThrow(/command-approval denied/);

    // high-risk command (force push) exceeds default auto-approve max -> requires_approval -> blocked
    const riskSandbox = new LocalSandbox({ mode: "local", root, commandApproval: {} });
    await expect(riskSandbox.run({ command: "git", args: ["push", "--force", "origin", "main"] })).rejects.toThrow(/command-approval requires_approval/);

    // safe command is allowed and runs
    const okSandbox = new LocalSandbox({ mode: "local", root, commandApproval: { autoApproveMaxRisk: "moderate" } });
    const ok = await okSandbox.run({ command: process.execPath, args: ["--version"] });
    expect(ok.stdout.trim()).toMatch(/^v\d+\./);
  });

  it("is a no-op (byte-identical) without a commandApproval policy", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-noapproval-"));
    const sandbox = new LocalSandbox({ mode: "local", root });
    const result = await sandbox.run({ command: process.execPath, args: ["-e", "process.stdout.write('hi')"] });
    expect(result.stdout.trim()).toBe("hi");
  });
});

describe("Sandbox command-approval: one-liners and an approver (cap:544, cap:112)", () => {
  it("a deny rule refuses the same command inside bash -lc", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-approval-lc-"));
    const sandbox = new LocalSandbox({ mode: "local", root, commandApproval: { deny: ["git push"] } });
    await expect(sandbox.run({ command: "bash", args: ["-lc", "git push origin main"] })).rejects.toThrow(/command-approval denied/);
  });

  it("hands requires_approval to commandApprover, and runs the command only when it approves", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-approver-"));
    const asked: string[] = [];
    const line = "process.stdout.write('approved')";
    const sandbox = (answer: boolean) => new LocalSandbox({
      mode: "local",
      root,
      commandApproval: { requireApprovalFor: [`${process.execPath} *`] },
      commandApprover: async (approval) => {
        asked.push(approval.decision);
        return answer;
      }
    });
    const ok = await sandbox(true).run({ command: process.execPath, args: ["-e", line] });
    expect(ok.stdout.trim()).toBe("approved");
    await expect(sandbox(false).run({ command: process.execPath, args: ["-e", line] })).rejects.toThrow(/not approved/);
    expect(asked).toEqual(["requires_approval", "requires_approval"]);
  });

  it("never asks the approver about a denied command", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-approver-deny-"));
    let asked = 0;
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      commandApproval: { deny: ["rm"] },
      commandApprover: () => { asked += 1; return true; }
    });
    await expect(sandbox.run({ command: "rm", args: ["-rf", "build"] })).rejects.toThrow(/command-approval denied/);
    expect(asked).toBe(0);
  });
});

describe("DockerSandbox isolation spec (network=none + scoped env)", () => {
  const executedVerifierSafePath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const executedVerifierDockerCliPath = process.platform === "win32"
    ? "C:\\Windows\\System32;C:\\Program Files\\Docker\\Docker\\resources\\bin"
    : "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin";
  const verifierImageConfigEnv = JSON.stringify([
    "PATH=/image/bin",
    "OMEGA_IMAGE_SECRET=image-secret-value",
    "HOME=/root",
    "LANG=C.UTF-8"
  ]);
  const isVerifierImageEnvInspect = (args: readonly string[]): boolean =>
    args[0] === "image" && args[1] === "inspect";
  const isContainerIdentityInspect = (args: readonly string[]): boolean =>
    args[0] === "container" && args[1] === "inspect" && args[2] === "--format";
  const isExecutedVerifierProvenanceInspect = (args: readonly string[]): boolean =>
    isContainerIdentityInspect(args) && (args[3] ?? "").includes(".Mounts");
  const isDockerCreate = (args: readonly string[]): boolean => args[0] === "create";
  const isDockerStart = (args: readonly string[]): boolean => args[0] === "start";
  const originalLocalSandboxRunForDockerTests = LocalSandbox.prototype.run;
  const originalDockerPath = process.env["PATH"];
  let defaultDockerFixtureRoot: string | undefined;
  let defaultDockerExecutable = "";
  const unitDockerPath = (): string => originalDockerPath === undefined
    ? defaultDockerFixtureRoot!
    : `${defaultDockerFixtureRoot!}${path.delimiter}${originalDockerPath}`;
  const isDefaultDockerExecutable = (command: string): boolean => command === defaultDockerExecutable;

  interface FakeDockerContainer {
    readonly name: string;
    readonly id: string;
    readonly labels: Record<string, string>;
  }

  const fakeContainerFromRunArgs = (args: readonly string[], id: string): FakeDockerContainer => {
    const nameIndex = args.indexOf("--name");
    if (nameIndex < 0 || args[nameIndex + 1] === undefined) throw new Error("fake Docker create has no name");
    const labels: Record<string, string> = {};
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] !== "--label") continue;
      const label = args[index + 1] ?? "";
      const separator = label.indexOf("=");
      if (separator > 0) labels[label.slice(0, separator)] = label.slice(separator + 1);
    }
    return { name: args[nameIndex + 1]!, id: createHash("sha256").update(id).digest("hex"), labels };
  };

  const fakeCreateResult = (container: FakeDockerContainer) => ({
    exitCode: 0,
    stdout: `${container.id}\n`,
    stderr: "",
    timedOut: false,
    timeoutMs: 5_000
  });

  const fakeAbsentInspection = () => ({
    exitCode: 1,
    stdout: "",
    stderr: "Error: No such container",
    timedOut: false,
    timeoutMs: 5_000
  });

  const fakeIdentityInspection = (
    container: FakeDockerContainer,
    state: { readonly Running: boolean; readonly Paused: boolean }
  ) => ({
    exitCode: 0,
    stdout: JSON.stringify([container.id, container.labels, state]),
    stderr: "",
    timedOut: false,
    timeoutMs: 5_000
  });

  /**
   * We resolve docker availability once in beforeAll and store the result in a
   * module-scope boolean so it.skipIf() can evaluate it synchronously.
   * (esbuild/vitest's transform does not support top-level await in test files.)
   */
  let dockerAvailable = false;
  /**
   * CI sets OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 next to OMEGA_SANDBOX_DOCKER_LIVE=1: there a live test
   * that cannot reach Docker fails instead of skipping, so the job cannot pass without running it.
   */
  const requireLiveDocker = (): void => {
    if (process.env["OMEGA_REQUIRE_LIVE_CONTAINER_TESTS"] === "1") {
      throw new Error(
        "OMEGA_REQUIRE_LIVE_CONTAINER_TESTS=1 but the live Docker test cannot run: set OMEGA_SANDBOX_DOCKER_LIVE=1, " +
          "leave OMEGA_SANDBOX_SKIP_DOCKER unset, and make `docker info` succeed."
      );
    }
  };

  beforeAll(async () => {
    // The live-container test is OPT-IN only: `docker info` can succeed incidentally (e.g. while a
    // benchmark holds the daemon) without the test being able to actually run a container here, which
    // made this flaky. Require an explicit OMEGA_SANDBOX_DOCKER_LIVE=1 so it never fires by accident.
    if (
      process.env["OMEGA_SANDBOX_SKIP_DOCKER"] !== "1" &&
      process.env["OMEGA_SANDBOX_DOCKER_LIVE"] === "1"
    ) {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      try {
        await promisify(execFile)("docker", ["info"], { timeout: 5000 });
        dockerAvailable = true;
      } catch {
        dockerAvailable = false;
      }
    }

    defaultDockerFixtureRoot = await mkdtemp(path.join(tmpdir(), "omega-sandbox-default-docker-"));
    const executableName = process.platform === "win32" ? "docker.cmd" : "docker";
    const fixtureExecutable = path.join(defaultDockerFixtureRoot, executableName);
    await writeFile(
      fixtureExecutable,
      process.platform === "win32" ? "@exit /b 99\r\n" : "#!/bin/sh\nexit 99\n",
      "utf8"
    );
    await chmod(fixtureExecutable, 0o755);
    defaultDockerExecutable = await realpath(fixtureExecutable);
    process.env["PATH"] = unitDockerPath();
  });

  /**
   * Tests below spawn a REAL Node child that hangs forever by design (it holds a lease and never
   * returns). They reap it by GROUP in an in-test `finally` — correct on the happy path, but vitest
   * ABANDONS the promise at the test timeout, so on an aborted run no `finally` executes and the
   * child is orphaned to PID 1 for good. `afterEach` still runs after an abort, so the group is
   * registered here too.
   */
  const spawnedGroups = new Set<number>();
  const trackSpawnedGroup = (pid: number | undefined): void => {
    if (pid !== undefined && Number.isFinite(pid) && pid > 0) spawnedGroups.add(pid);
  };

  afterEach(() => {
    for (const pid of [...spawnedGroups]) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* group already gone */ }
      try { process.kill(pid, "SIGKILL"); } catch { /* already reaped */ }
      spawnedGroups.delete(pid);
    }
    LocalSandbox.prototype.run = originalLocalSandboxRunForDockerTests;
    if (defaultDockerFixtureRoot !== undefined) process.env["PATH"] = unitDockerPath();
  });

  afterAll(async () => {
    LocalSandbox.prototype.run = originalLocalSandboxRunForDockerTests;
    if (originalDockerPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalDockerPath;
    if (defaultDockerFixtureRoot !== undefined) {
      await rm(defaultDockerFixtureRoot, { recursive: true, force: true });
    }
  });

  /**
   * DockerSandbox create-spec assertion: network=none + per-key --env projection.
   *
   * This test validates the docker args CONSTRUCTION — the exact `docker create`
   * command vector — without executing a container. It does so by subclassing
   * DockerSandbox via a spy that intercepts the inner LocalSandbox.run call
   * (the only place docker args are assembled) and records the args before
   * they would be dispatched. This gives us a deterministic, daemon-free proof
   * that the run spec carries `--network none` and the expected `--env KEY=value`
   * projections regardless of docker availability.
   *
   * A live container variant is also included, gated on `isDockerAvailable()`.
   */
  it("constructs docker create args with --network none and scoped --env entries", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-spec-"));
    try {
      // Capture the docker args by intercepting the LocalSandbox constructor
      // that DockerSandbox creates internally. We use a spy-wrapping approach:
      // override LocalSandbox prototype temporarily to intercept the `run` call.
      let capturedDockerArgs: string[] | undefined;
      let fakeContainer: FakeDockerContainer | undefined;
      let containerExists = true;

      const originalLocalSandboxRun = LocalSandbox.prototype.run;
      LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
        if (isDefaultDockerExecutable(command.command)) {
          const args = [...(command.args ?? [])];
          if (isDockerCreate(args)) {
            capturedDockerArgs = [command.command, ...args];
            fakeContainer = fakeContainerFromRunArgs(args, "network-none-spec");
            return fakeCreateResult(fakeContainer);
          }
          if (isContainerIdentityInspect(args)) {
            return containerExists
              ? fakeIdentityInspection(fakeContainer!, { Running: false, Paused: false })
              : fakeAbsentInspection();
          }
          if (args[0] === "rm") containerExists = false;
          // Return a synthetic result — no real spawn.
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
        }
        return originalLocalSandboxRun.call(this, command);
      };

      try {
        const sandbox = new DockerSandbox({
          mode: "docker",
          image: "alpine:3.19",
          root,
          network: "none",
          inheritEnv: false,
          env: { OMEGA_TASK_ID: "task-42", OMEGA_DEBUG: "0" },
          secretEnv: ["HOME"]
        });

        await sandbox.run({ command: "sh", args: ["-c", "echo hi"] });
      } finally {
        LocalSandbox.prototype.run = originalLocalSandboxRun;
      }

      expect(capturedDockerArgs).toBeDefined();
      const args = capturedDockerArgs!;

      // Must be a `docker create` invocation.
      expect(args[0]).toBe(defaultDockerExecutable);
      expect(path.isAbsolute(args[0]!)).toBe(true);
      expect(args[1]).toBe("create");

      // Network isolation: --network none (only mode that blocks exfiltration).
      const networkIdx = args.indexOf("--network");
      expect(networkIdx).toBeGreaterThan(-1);
      expect(args[networkIdx + 1]).toBe("none");

      // Per-key --env projection for explicit env values.
      // policy.env keys projected as KEY=value.
      const envPairs: string[] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--env" && i + 1 < args.length) {
          envPairs.push(args[i + 1] ?? "");
        }
      }
      expect(envPairs.some((pair) => pair.startsWith("OMEGA_TASK_ID="))).toBe(true);
      expect(envPairs.some((pair) => pair.startsWith("OMEGA_DEBUG="))).toBe(true);

      // Volume mount and workspace layout.
      const volumeIdx = args.indexOf("-v");
      expect(volumeIdx).toBeGreaterThan(-1);
      expect(args[volumeIdx + 1]).toBe(`${path.resolve(root)}:/workspace`);

      const workdirIdx = args.indexOf("-w");
      expect(workdirIdx).toBeGreaterThan(-1);
      expect(args[workdirIdx + 1]).toBe("/workspace");

      // Image name is present.
      expect(args).toContain("alpine:3.19");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("mounts ordinary Docker commands at a configured container workspace root", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-configured-workspace-"));
    try {
      await mkdir(path.join(root, "nested"));
      const capturedDockerArgs: string[][] = [];
      let fakeContainer: FakeDockerContainer | undefined;
      let containerExists = true;
      const originalLocalSandboxRun = LocalSandbox.prototype.run;
      LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
        if (!isDefaultDockerExecutable(command.command)) {
          return originalLocalSandboxRun.call(this, command);
        }
        const args = [...(command.args ?? [])];
        if (isVerifierImageEnvInspect(args)) {
          return { exitCode: 0, stdout: "[]", stderr: "", timedOut: false, timeoutMs: 60_000 };
        }
        if (isDockerCreate(args)) {
          capturedDockerArgs.push([command.command, ...args]);
          fakeContainer = fakeContainerFromRunArgs(args, "configured-workspace");
          containerExists = true;
          return fakeCreateResult(fakeContainer);
        }
        if (isContainerIdentityInspect(args)) {
          return containerExists
            ? fakeIdentityInspection(fakeContainer!, { Running: false, Paused: false })
            : fakeAbsentInspection();
        }
        if (args[0] === "rm") containerExists = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
      };

      let attempt: Awaited<ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]>> | undefined;
      try {
        const sandbox = new DockerSandbox({
          mode: "docker",
          image: "alpine:3.19",
          root,
          containerWorkspaceRoot: "/app"
        });
        await sandbox.run({ command: "sh", args: ["-c", "pwd"], cwd: "nested" });
        attempt = await sandbox.beginExecutedVerificationAttempt();
        await attempt.sandbox.run({ command: "sh", args: ["-c", "pwd"] });
      } finally {
        await attempt?.dispose();
        LocalSandbox.prototype.run = originalLocalSandboxRun;
      }

      expect(capturedDockerArgs).toHaveLength(2);
      const [sourceArgs, verifierArgs] = capturedDockerArgs;
      const sourceVolumeIdx = sourceArgs!.indexOf("-v");
      const sourceWorkdirIdx = sourceArgs!.indexOf("-w");
      expect(sourceArgs![sourceVolumeIdx + 1]).toBe(`${path.resolve(root)}:/app`);
      expect(sourceArgs![sourceWorkdirIdx + 1]).toBe("/app/nested");

      expect(attempt?.workspaceRoot).toBe("/app");
      const verifierVolumeIdx = verifierArgs!.indexOf("-v");
      const verifierWorkdirIdx = verifierArgs!.indexOf("-w");
      expect(verifierArgs![verifierVolumeIdx + 1]).toMatch(/:\/app$/);
      expect(verifierArgs![verifierWorkdirIdx + 1]).toBe("/app");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid container workspace roots before Docker invocation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-invalid-workspace-"));
    let dockerInvocations = 0;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (isDefaultDockerExecutable(command.command)) dockerInvocations += 1;
      return originalLocalSandboxRun.call(this, command);
    };

    try {
      for (const containerWorkspaceRoot of [
        "/",
        "workspace",
        "/app//nested",
        "/app/./nested",
        "/app/../nested",
        "/app\\nested",
        "/app:nested",
        "/app\nnext",
        "/app\u0000next"
      ]) {
        expect(() => new DockerSandbox({
          mode: "docker",
          image: "unused:test",
          root,
          containerWorkspaceRoot
        })).toThrow("Docker container workspace root");
      }
      expect(dockerInvocations).toBe(0);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("constructs docker create args with --network bridge when network is unset", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-bridge-"));
    try {
      let capturedDockerArgs: string[] | undefined;
      let fakeContainer: FakeDockerContainer | undefined;
      let containerExists = true;
      const originalLocalSandboxRun = LocalSandbox.prototype.run;
      LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
        if (isDefaultDockerExecutable(command.command)) {
          const args = [...(command.args ?? [])];
          if (isDockerCreate(args)) {
            capturedDockerArgs = [command.command, ...args];
            fakeContainer = fakeContainerFromRunArgs(args, "bridge-spec");
            return fakeCreateResult(fakeContainer);
          }
          if (isContainerIdentityInspect(args)) {
            return containerExists
              ? fakeIdentityInspection(fakeContainer!, { Running: false, Paused: false })
              : fakeAbsentInspection();
          }
          if (args[0] === "rm") containerExists = false;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
        }
        return originalLocalSandboxRun.call(this, command);
      };
      try {
        const sandbox = new DockerSandbox({ mode: "docker", image: "alpine:3.19", root });
        await sandbox.run({ command: "sh", args: ["-c", "echo hi"] });
      } finally {
        LocalSandbox.prototype.run = originalLocalSandboxRun;
      }
      expect(capturedDockerArgs).toBeDefined();
      const networkIdx = capturedDockerArgs!.indexOf("--network");
      expect(networkIdx).toBeGreaterThan(-1);
      expect(capturedDockerArgs![networkIdx + 1]).toBe("bridge");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("joins an explicit Docker network and mounts the approved host socket", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-connectivity-"));
    try {
      let capturedDockerArgs: string[] | undefined;
      let fakeContainer: FakeDockerContainer | undefined;
      let containerExists = true;
      let approvals = 0;
      const originalLocalSandboxRun = LocalSandbox.prototype.run;
      LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
        if (isDefaultDockerExecutable(command.command)) {
          const args = [...(command.args ?? [])];
          if (isDockerCreate(args)) {
            capturedDockerArgs = args;
            fakeContainer = fakeContainerFromRunArgs(args, "connectivity-spec");
            return fakeCreateResult(fakeContainer);
          }
          if (isContainerIdentityInspect(args)) {
            return containerExists
              ? fakeIdentityInspection(fakeContainer!, { Running: false, Paused: false })
              : fakeAbsentInspection();
          }
          if (args[0] === "rm") containerExists = false;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
        }
        return originalLocalSandboxRun.call(this, command);
      };
      try {
        await new DockerSandbox({
          mode: "docker",
          image: "alpine:3.19",
          root,
          dockerNetwork: "omega-dev",
          dockerSocket: "host",
          commandApprover: () => { approvals += 1; return true; }
        }).run({ command: "sh", args: ["-c", "echo hi"] });
      } finally {
        LocalSandbox.prototype.run = originalLocalSandboxRun;
      }
      expect(capturedDockerArgs).toBeDefined();
      const args = capturedDockerArgs!;
      expect(args[args.indexOf("--network") + 1]).toBe("omega-dev");
      expect(args).toContain("/var/run/docker.sock:/var/run/docker.sock");
      expect(args).toContain("DOCKER_HOST=unix:///var/run/docker.sock");
      expect(approvals).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects unsafe Docker network combinations before invocation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-network-validation-"));
    try {
      expect(() => new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, dockerNetwork: "host" })).toThrow("dockerNetwork");
      expect(() => new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, dockerNetwork: "omega/dev" })).toThrow("dockerNetwork");
      expect(() => new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, network: "none", dockerNetwork: "omega-dev" })).toThrow("cannot be combined");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("emits --memory and --cpus only when the Docker policy sets them, and rejects bad values", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-limits-"));
    const createArgs = async (limits: { memory?: string; cpus?: number }): Promise<string[]> => {
      let captured: string[] | undefined;
      let fakeContainer: FakeDockerContainer | undefined;
      let containerExists = true;
      const originalLocalSandboxRun = LocalSandbox.prototype.run;
      LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
        if (isDefaultDockerExecutable(command.command)) {
          const args = [...(command.args ?? [])];
          if (isDockerCreate(args)) {
            captured = args;
            fakeContainer = fakeContainerFromRunArgs(args, `limits-${JSON.stringify(limits)}`);
            return fakeCreateResult(fakeContainer);
          }
          if (isContainerIdentityInspect(args)) {
            return containerExists
              ? fakeIdentityInspection(fakeContainer!, { Running: false, Paused: false })
              : fakeAbsentInspection();
          }
          if (args[0] === "rm") containerExists = false;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
        }
        return originalLocalSandboxRun.call(this, command);
      };
      try {
        await new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, ...limits })
          .run({ command: "sh", args: ["-c", "echo hi"] });
      } finally {
        LocalSandbox.prototype.run = originalLocalSandboxRun;
      }
      return captured!;
    };
    try {
      const limited = await createArgs({ memory: "512m", cpus: 1.5 });
      expect(limited[limited.indexOf("--memory") + 1]).toBe("512m");
      expect(limited[limited.indexOf("--cpus") + 1]).toBe("1.5");
      expect(limited.indexOf("--memory")).toBeLessThan(limited.indexOf("alpine:3.19"));
      const unlimited = await createArgs({});
      expect(unlimited).not.toContain("--memory");
      expect(unlimited).not.toContain("--cpus");
      for (const bad of [{ memory: "lots" }, { memory: "0" }, { cpus: 0 }, { cpus: Number.NaN }, { cpus: -1 }]) {
        expect(() => new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, ...bad }))
          .toThrow(/Docker sandbox (memory|cpus)/);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does NOT forward unconfigured host env keys when inheritEnv is false (env-scope isolation)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-env-isolation-"));
    try {
      // Set a host env variable that should NOT cross the sandbox boundary.
      const originalValue = process.env["OMEGA_SANDBOX_SENSITIVE_TEST_VAR"];
      process.env["OMEGA_SANDBOX_SENSITIVE_TEST_VAR"] = "should-not-cross";
      let capturedDockerArgs: string[] | undefined;
      let fakeContainer: FakeDockerContainer | undefined;
      let containerExists = true;
      const originalLocalSandboxRun = LocalSandbox.prototype.run;
      LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
        if (isDefaultDockerExecutable(command.command)) {
          const args = [...(command.args ?? [])];
          if (isDockerCreate(args)) {
            capturedDockerArgs = [command.command, ...args];
            fakeContainer = fakeContainerFromRunArgs(args, "env-scope-spec");
            return fakeCreateResult(fakeContainer);
          }
          if (isContainerIdentityInspect(args)) {
            return containerExists
              ? fakeIdentityInspection(fakeContainer!, { Running: false, Paused: false })
              : fakeAbsentInspection();
          }
          if (args[0] === "rm") containerExists = false;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
        }
        return originalLocalSandboxRun.call(this, command);
      };
      try {
        const sandbox = new DockerSandbox({
          mode: "docker",
          image: "alpine:3.19",
          root,
          inheritEnv: false,
          env: { OMEGA_ALLOWED_VAR: "yes" }
        });
        await sandbox.run({ command: "sh", args: ["-c", "echo hi"] });
      } finally {
        LocalSandbox.prototype.run = originalLocalSandboxRun;
        if (originalValue === undefined) {
          delete process.env["OMEGA_SANDBOX_SENSITIVE_TEST_VAR"];
        } else {
          process.env["OMEGA_SANDBOX_SENSITIVE_TEST_VAR"] = originalValue;
        }
      }
      expect(capturedDockerArgs).toBeDefined();
      // Sensitive var must not appear in any --env argument.
      const envArgs: string[] = [];
      const args = capturedDockerArgs!;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--env" && i + 1 < args.length) {
          envArgs.push(args[i + 1] ?? "");
        }
      }
      const leaksVar = envArgs.some(
        (pair) => pair === "OMEGA_SANDBOX_SENSITIVE_TEST_VAR" || pair.startsWith("OMEGA_SANDBOX_SENSITIVE_TEST_VAR=")
      );
      expect(leaksVar).toBe(false);
      // The explicit env key is present.
      expect(envArgs.some((pair) => pair.startsWith("OMEGA_ALLOWED_VAR="))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("isolates ordinary Docker CLI config from hostile host proxies when inheritEnv is false", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-cli-config-"));
    const root = path.join(outer, "source");
    const hostileConfig = path.join(outer, "hostile-docker-config");
    const previousDockerConfig = process.env["DOCKER_CONFIG"];
    const previousDockerHost = process.env["DOCKER_HOST"];
    const previousDockerContext = process.env["DOCKER_CONTEXT"];
    await mkdir(root);
    await mkdir(hostileConfig);
    await writeFile(path.join(hostileConfig, "config.json"), JSON.stringify({
      proxies: {
        default: {
          httpProxy: "http://omega-user:ordinary-proxy-secret@proxy.invalid:8080",
          httpsProxy: "https://omega-user:ordinary-proxy-secret@proxy.invalid:8443"
        }
      },
      auths: { "registry.invalid": { auth: "ordinary-registry-secret" } }
    }), "utf8");
    process.env["DOCKER_CONFIG"] = hostileConfig;
    process.env["DOCKER_HOST"] = "unix:///tmp/omega-ordinary-docker.sock";
    delete process.env["DOCKER_CONTEXT"];

    let capturedCliEnv: Record<string, string> | undefined;
    let capturedCliConfig: unknown;
    let isolatedConfigRoot: string | undefined;
    let capturedRunArgs: string[] | undefined;
    let fakeContainer: FakeDockerContainer | undefined;
    let containerExists = true;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        capturedRunArgs = args;
        fakeContainer = fakeContainerFromRunArgs(args, "isolated-config-spec");
      }
      capturedCliEnv = {
        ...((this as unknown as { policy: { env?: Record<string, string> } }).policy.env ?? {})
      };
      isolatedConfigRoot = capturedCliEnv["DOCKER_CONFIG"];
      capturedCliConfig = JSON.parse(await readFile(path.join(isolatedConfigRoot!, "config.json"), "utf8")) as unknown;
      if (isDockerCreate(args)) return fakeCreateResult(fakeContainer!);
      if (isContainerIdentityInspect(args)) {
        return containerExists
          ? fakeIdentityInspection(fakeContainer!, { Running: false, Paused: false })
          : fakeAbsentInspection();
      }
      if (args[0] === "rm") containerExists = false;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
    };

    try {
      const sandbox = new DockerSandbox({
        mode: "docker",
        image: "unused:test",
        root,
        inheritEnv: false
      });
      const result = await sandbox.run({ command: "sh", args: ["-c", "true"] });
      expect(result.exitCode).toBe(0);
      expect(capturedCliEnv).toEqual({
        HOME: process.env["HOME"],
        PATH: executedVerifierDockerCliPath,
        TMPDIR: "/tmp",
        TMP: "/tmp",
        TEMP: "/tmp",
        DOCKER_CONFIG: isolatedConfigRoot,
        DOCKER_HOST: "unix:///tmp/omega-ordinary-docker.sock"
      });
      expect(capturedCliConfig).toEqual({});
      expect(path.resolve(isolatedConfigRoot!)).not.toBe(path.resolve(hostileConfig));
      expect(existsSync(isolatedConfigRoot!)).toBe(false);
      expect(capturedRunArgs!.join("\0")).not.toContain("ordinary-proxy-secret");
      expect(capturedRunArgs!.join("\0")).not.toContain("ordinary-registry-secret");
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      if (previousDockerConfig === undefined) delete process.env["DOCKER_CONFIG"];
      else process.env["DOCKER_CONFIG"] = previousDockerConfig;
      if (previousDockerHost === undefined) delete process.env["DOCKER_HOST"];
      else process.env["DOCKER_HOST"] = previousDockerHost;
      if (previousDockerContext === undefined) delete process.env["DOCKER_CONTEXT"];
      else process.env["DOCKER_CONTEXT"] = previousDockerContext;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("resolves the default Docker executable once and ignores later PATH replacement", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-default-docker-resolution-"));
    const root = path.join(outer, "source");
    const selectedBin = path.join(outer, "selected-bin");
    const hostileBin = path.join(outer, "hostile-bin");
    const executableName = process.platform === "win32" ? "docker.cmd" : "docker";
    const selectedDocker = path.join(selectedBin, executableName);
    const hostileDocker = path.join(hostileBin, executableName);
    const hostileMarker = path.join(outer, "hostile-ran");
    const previousPath = process.env["PATH"];
    await mkdir(root);
    await mkdir(selectedBin);
    await mkdir(hostileBin);
    await writeFile(
      selectedDocker,
      process.platform === "win32" ? "@exit /b 91\r\n" : "#!/bin/sh\nexit 91\n",
      "utf8"
    );
    await writeFile(
      hostileDocker,
      process.platform === "win32"
        ? `@echo hostile>${hostileMarker}\r\n@exit /b 92\r\n`
        : `#!/bin/sh\nprintf hostile > ${JSON.stringify(hostileMarker)}\nexit 92\n`,
      "utf8"
    );
    await Promise.all([chmod(selectedDocker, 0o755), chmod(hostileDocker, 0o755)]);
    process.env["PATH"] = selectedBin;
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const selectedCanonical = await realpath(selectedDocker);
    process.env["PATH"] = hostileBin;

    const invocations: string[] = [];
    let container: FakeDockerContainer | undefined;
    let containerPresent = false;
    let containerRunning = false;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (command.command !== selectedCanonical) {
        throw new Error(`unexpected Docker executable: ${command.command}`);
      }
      invocations.push(command.command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        container = fakeContainerFromRunArgs(args, "default-resolved-once");
        containerPresent = true;
        containerRunning = false;
        return fakeCreateResult(container);
      }
      if (isContainerIdentityInspect(args)) {
        return containerPresent
          ? fakeIdentityInspection(container!, { Running: containerRunning, Paused: false })
          : fakeAbsentInspection();
      }
      if (isDockerStart(args)) {
        containerRunning = true;
        return { exitCode: 0, stdout: "selected\n", stderr: "", timedOut: false, timeoutMs: command.timeoutMs! };
      }
      if (args[0] === "rm") containerPresent = false;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: command.timeoutMs ?? 5_000 };
    };

    try {
      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .resolves.toMatchObject({ exitCode: 0, stdout: "selected\n" });
      expect(invocations.length).toBeGreaterThanOrEqual(4);
      expect(invocations.every((invocation) => invocation === selectedCanonical)).toBe(true);
      expect(existsSync(hostileMarker)).toBe(false);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("fails closed when the default Docker executable cannot be resolved", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-default-docker-missing-"));
    const root = path.join(outer, "source");
    const emptyPath = path.join(outer, "empty-path");
    const previousPath = process.env["PATH"];
    await mkdir(root);
    await mkdir(emptyPath);
    try {
      process.env["PATH"] = emptyPath;
      expect(() => new DockerSandbox({ mode: "docker", image: "unused:test", root }))
        .toThrow("Unable to resolve a trusted Docker or Podman executable from PATH");
    } finally {
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("uses a caller-selected absolute Docker executable for source and verifier lifecycle calls", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-trusted-docker-path-"));
    const root = path.join(outer, "source");
    const hostileBin = path.join(outer, "hostile-bin");
    const hostileMarker = path.join(outer, "hostile-ran");
    const trustedDocker = path.join(outer, "trusted-docker");
    const trustedBytes = "#!/bin/sh\nexit 91\n";
    const previousPath = process.env["PATH"];
    await mkdir(root);
    await mkdir(hostileBin);
    await writeFile(trustedDocker, trustedBytes, "utf8");
    await chmod(trustedDocker, 0o755);
    await writeFile(
      path.join(hostileBin, "docker"),
      `#!/bin/sh\nprintf hostile > ${JSON.stringify(hostileMarker)}\nexit 92\n`,
      "utf8"
    );
    await chmod(path.join(hostileBin, "docker"), 0o755);
    const identity = await lstat(trustedDocker, { bigint: true });
    process.env["PATH"] = `${hostileBin}${path.delimiter}${previousPath ?? ""}`;
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      commandAllowlist: ["sh"],
      dockerExecutable: {
        path: trustedDocker,
        sha256: createHash("sha256").update(trustedBytes).digest("hex"),
        fileIdentity: { device: identity.dev, inode: identity.ino }
      }
    });
    const invocations: string[] = [];
    let currentContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let containerStarted = false;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (command.command !== trustedDocker) {
        if (command.command === "docker") throw new Error("literal PATH docker was used");
        return originalLocalSandboxRun.call(this, command);
      }
      invocations.push(command.command);
      const args = [...(command.args ?? [])];
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (isDockerCreate(args)) {
        currentContainer = fakeContainerFromRunArgs(args, `trusted-${invocations.length}`);
        containerPresent = true;
        containerStarted = false;
        return fakeCreateResult(currentContainer);
      }
      if (isContainerIdentityInspect(args)) {
        return containerPresent
          ? fakeIdentityInspection(currentContainer!, { Running: containerStarted, Paused: false })
          : fakeAbsentInspection();
      }
      if (isDockerStart(args)) {
        containerStarted = true;
        return { exitCode: 0, stdout: "trusted-run\n", stderr: "", timedOut: false, timeoutMs: command.timeoutMs! };
      }
      if (args[0] === "rm") containerPresent = false;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: command.timeoutMs ?? 5_000 };
    };

    let attempt: Awaited<ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]>> | undefined;
    try {
      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .resolves.toMatchObject({ exitCode: 0, stdout: "trusted-run\n" });
      attempt = await sandbox.beginExecutedVerificationAttempt();
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .resolves.toMatchObject({ exitCode: 0, stdout: "trusted-run\n" });
      expect(invocations.length).toBeGreaterThanOrEqual(9);
      expect(invocations.every((invocation) => invocation === trustedDocker)).toBe(true);
      expect(existsSync(hostileMarker)).toBe(false);
    } finally {
      await attempt?.dispose().catch(() => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("rejects a changed absolute Docker executable before the first verifier Docker invocation", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-precreate-revalidation-"));
    const root = path.join(outer, "source");
    const trustedDocker = path.join(outer, "trusted-docker");
    const originalTrustedDocker = path.join(outer, "trusted-docker-original");
    const hostileBin = path.join(outer, "hostile-bin");
    const hostileMarker = path.join(outer, "hostile-ran");
    const trustedBytes = "trusted-docker-before-create";
    const previousPath = process.env["PATH"];
    await mkdir(root);
    await mkdir(hostileBin);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    await writeFile(trustedDocker, trustedBytes, "utf8");
    await chmod(trustedDocker, 0o755);
    await writeFile(
      path.join(hostileBin, "docker"),
      `#!/bin/sh\nprintf hostile > ${JSON.stringify(hostileMarker)}\nexit 92\n`,
      "utf8"
    );
    await chmod(path.join(hostileBin, "docker"), 0o755);
    const identity = await lstat(trustedDocker, { bigint: true });
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      dockerExecutable: {
        path: trustedDocker,
        sha256: createHash("sha256").update(trustedBytes).digest("hex"),
        fileIdentity: { device: identity.dev, inode: identity.ino }
      }
    });
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    let trustedInvocations = 0;
    let pathInvocations = 0;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (command.command === trustedDocker) {
        trustedInvocations += 1;
        const args = [...(command.args ?? [])];
        if (isContainerIdentityInspect(args)) return fakeAbsentInspection();
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: command.timeoutMs ?? 5_000 };
      }
      if (command.command === "docker") {
        pathInvocations += 1;
        return originalLocalSandboxRun.call(this, command);
      }
      return originalLocalSandboxRun.call(this, command);
    };

    let attempt: Awaited<ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]>> | undefined;
    try {
      attempt = await sandbox.beginExecutedVerificationAttempt();
      process.env["PATH"] = `${hostileBin}${path.delimiter}${previousPath ?? ""}`;
      await rename(trustedDocker, originalTrustedDocker);
      await writeFile(trustedDocker, "changed-before-first-invocation", "utf8");
      await chmod(trustedDocker, 0o755);

      // The check before the run refuses the changed binary before any verifier preparation.
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow(`Trusted Docker executable file identity changed: ${trustedDocker}`);
      expect(trustedInvocations).toBe(0);
      expect(pathInvocations).toBe(0);
      expect(existsSync(hostileMarker)).toBe(false);

      await rm(trustedDocker, { force: true });
      await rename(originalTrustedDocker, trustedDocker);
      const restoredIdentity = await lstat(trustedDocker, { bigint: true });
      expect(restoredIdentity.dev).toBe(identity.dev);
      expect(restoredIdentity.ino).toBe(identity.ino);
      expect(createHash("sha256").update(await readFile(trustedDocker)).digest("hex"))
        .toBe(createHash("sha256").update(trustedBytes).digest("hex"));
      await attempt.dispose();
      // The refused run never reserved a verifier container, so disposal has nothing to remove.
      expect(trustedInvocations).toBe(0);
      expect(pathInvocations).toBe(0);
      expect(existsSync(hostileMarker)).toBe(false);
    } finally {
      await attempt?.dispose().catch(() => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      if (previousPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = previousPath;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("revalidates Docker executable SHA-256 before start and cleanup", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-docker-revalidation-"));
    const root = path.join(outer, "source");
    const trustedDocker = path.join(outer, "trusted-docker");
    const trustedBytes = "trusted-docker-v1";
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    await writeFile(trustedDocker, trustedBytes, "utf8");
    await chmod(trustedDocker, 0o755);
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      dockerExecutable: {
        path: trustedDocker,
        sha256: createHash("sha256").update(trustedBytes).digest("hex")
      }
    });
    let sourceContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let mutateAfterValidation = true;
    const observedCommands: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (command.command !== trustedDocker) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      observedCommands.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "revalidated-docker-source");
        containerPresent = true;
        return fakeCreateResult(sourceContainer);
      }
      if (isContainerIdentityInspect(args)) {
        if (!containerPresent) return fakeAbsentInspection();
        if (mutateAfterValidation) {
          mutateAfterValidation = false;
          await writeFile(trustedDocker, "changed-after-validation", "utf8");
          await chmod(trustedDocker, 0o755);
        }
        return fakeIdentityInspection(sourceContainer!, { Running: false, Paused: false });
      }
      if (args[0] === "rm") containerPresent = false;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: command.timeoutMs ?? 5_000 };
    };

    try {
      // The binary changes after create: the workspace-mount check (the first call after it) and the
      // cleanup are both refused, so nothing starts and the container is left for the next reap.
      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow(`Trusted Docker executable SHA-256 verification failed: ${trustedDocker}`);
      expect(observedCommands.some(isDockerStart)).toBe(false);
      expect(observedCommands.some((args) => args[0] === "rm")).toBe(false);

      await writeFile(trustedDocker, trustedBytes, "utf8");
      await chmod(trustedDocker, 0o755);
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      await attempt.dispose();
      expect(observedCommands).toContainEqual(["rm", "-f", "-v", sourceContainer!.id]);
      expect(containerPresent).toBe(false);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("keeps timeout zero unbounded after start while lifecycle and cancellation cleanup stay bounded", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-unbounded-docker-run-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, timeoutMs: 10 });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let currentContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let containerStarted = false;
    let finishStart: ((result: SandboxResult) => void) | undefined;
    let reportStart!: () => void;
    let startObserved = new Promise<void>((resolve) => { reportStart = resolve; });
    const startTimeouts: number[] = [];
    const removals: string[] = [];
    const originalDateNow = Date.now;
    let virtualNow = originalDateNow();
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        currentContainer = fakeContainerFromRunArgs(args, `unbounded-${startTimeouts.length}`);
        containerPresent = true;
        containerStarted = false;
        return fakeCreateResult(currentContainer);
      }
      if (isContainerIdentityInspect(args)) {
        return containerPresent
          ? fakeIdentityInspection(currentContainer!, { Running: containerStarted, Paused: false })
          : fakeAbsentInspection();
      }
      if (isDockerStart(args)) {
        startTimeouts.push(command.timeoutMs!);
        containerStarted = true;
        reportStart();
        return new Promise<SandboxResult>((resolve) => {
          finishStart = resolve;
          const cancel = (): void => resolve({
            exitCode: 130,
            stdout: "",
            stderr: "Command cancelled.",
            timedOut: false,
            timeoutMs: command.timeoutMs!,
            cancelled: true
          });
          command.signal?.addEventListener("abort", cancel, { once: true });
        });
      }
      if (args[0] === "rm") {
        removals.push(args[3]!);
        containerPresent = false;
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: command.timeoutMs ?? 5_000 };
    };

    try {
      Date.now = () => virtualNow;
      const execution = sandbox.run({ command: "sh", args: ["-c", "long"], timeoutMs: 0 });
      await startObserved;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      virtualNow += 61_000;
      finishStart!({ exitCode: 0, stdout: "after-virtual-61s", stderr: "", timedOut: false, timeoutMs: 0 });
      await expect(execution).resolves.toMatchObject({
        exitCode: 0,
        stdout: "after-virtual-61s",
        timedOut: false,
        timeoutMs: 0
      });
      expect(startTimeouts).toEqual([0]);
      expect(removals).toEqual([currentContainer!.id]);

      virtualNow = originalDateNow();
      startObserved = new Promise<void>((resolve) => { reportStart = resolve; });
      const controller = new AbortController();
      const cancelled = sandbox.run({
        command: "sh",
        args: ["-c", "long"],
        timeoutMs: 0,
        signal: controller.signal
      });
      await startObserved;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      controller.abort(new Error("cancel unbounded Docker command"));
      await expect(cancelled).resolves.toMatchObject({ exitCode: 130, cancelled: true, timedOut: false, timeoutMs: 0 });
      expect(startTimeouts).toEqual([0, 0]);
      expect(removals).toHaveLength(2);
      expect(containerPresent).toBe(false);
    } finally {
      finishStart?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 0 });
      Date.now = originalDateNow;
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("retries transient exact-ID removal failures without daemon-stability polling", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-known-id-rm-retry-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    let sourceContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let removalCalls = 0;
    let identityInspections = 0;
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "known-id-rm-retry-source");
        containerPresent = true;
        return fakeCreateResult(sourceContainer);
      }
      if (isContainerIdentityInspect(args)) {
        identityInspections += 1;
        return containerPresent
          ? fakeIdentityInspection(sourceContainer!, { Running: false, Paused: false })
          : fakeAbsentInspection();
      }
      if (args[0] === "rm") {
        removalCalls += 1;
        if (removalCalls === 1) {
          return { exitCode: 1, stdout: "", stderr: "transient remove failure", timedOut: false, timeoutMs: 5_000 };
        }
        containerPresent = false;
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      const startedAt = Date.now();
      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .resolves.toMatchObject({ exitCode: 0 });
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(removalCalls).toBe(2);
      expect(identityInspections).toBe(4);
      expect(dockerCalls.filter((args) => args[0] === "rm"))
        .toEqual([
          ["rm", "-f", "-v", sourceContainer!.id],
          ["rm", "-f", "-v", sourceContainer!.id]
        ]);
      expect(dockerCalls.some((args) => args[0] === "container" && args[1] === "ls")).toBe(false);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("creates a disposable verifier copy whose file writes cannot mutate the source workspace", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-copy-"));
    const root = path.join(outer, "source");
    const rootLink = path.join(outer, "source-link");
    const victim = path.join(outer, "victim.txt");
    await mkdir(root);
    await symlink(root, rootLink, "dir");
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    await writeFile(victim, "preserved", "utf8");
    await symlink(victim, path.join(root, "outside-link"));
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root: rootLink, network: "none" });

    const attempt = await sandbox.beginExecutedVerificationAttempt();
    try {
      expect(await readdir(path.join(outer, ".omega", "tmp", "executed-verifier")))
        .toHaveLength(1);
      expect((await readdir(outer)).some((entry) => entry.startsWith(".omega-executed-spec-"))).toBe(false);
      expect(attempt.workspaceRoot).toBe("/app");
      expect(await attempt.sandbox.readFile("marker.txt")).toBe("source");
      await attempt.sandbox.writeFile("marker.txt", "attempt");
      expect(await attempt.sandbox.readFile("marker.txt")).toBe("attempt");
      expect(await readFile(path.join(root, "marker.txt"), "utf8")).toBe("source");
      await expect(attempt.sandbox.writeFile("outside-link", "escaped")).rejects.toThrow("escapes root through symlink");
      expect(await readFile(victim, "utf8")).toBe("preserved");
    } finally {
      await attempt.dispose();
      expect(await readdir(path.join(outer, ".omega", "tmp", "executed-verifier"))).toEqual([]);
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("guards an absent read-only verifier path instead of rejecting staging", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-absent-readonly-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      antiLeak: { readOnlyPaths: [".swebench-env"] }
    });

    const attempt = await sandbox.beginExecutedVerificationAttempt();
    try {
      const workspace = (attempt.sandbox as unknown as { policy: { root: string } }).policy.root;
      const guard = path.join(workspace, ".swebench-env");
      expect((await lstat(guard)).isDirectory()).toBe(true);
      expect(await readdir(guard)).toEqual([]);
      await expect(attempt.sandbox.readFile(".swebench-env/private.txt")).rejects.toThrow("protected path");
      await expect(attempt.sandbox.writeFile(".swebench-env/private.txt", "created"))
        .rejects.toThrow("protected path");
      await expect(lstat(path.join(root, ".swebench-env"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await attempt.dispose();
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("omits forbidden bytes and aliases while mounting verifier read-only paths", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-antileak-copy-"));
    const root = path.join(outer, "source");
    await mkdir(path.join(root, "private"), { recursive: true });
    await mkdir(path.join(root, "harness"));
    await mkdir(path.join(root, "visible"));
    await writeFile(path.join(root, "private", "secret.txt"), "omega-forbidden-shell-secret", "utf8");
    await writeFile(path.join(root, "harness", "check.txt"), "trusted-check", "utf8");
    await writeFile(path.join(root, "visible", "public.txt"), "public", "utf8");
    await symlink("private/../private/secret.txt", path.join(root, "secret-alias"));
    await symlink("/app/visible/../private/secret.txt", path.join(root, "app-secret-alias"));
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      commandAllowlist: ["sh"],
      antiLeak: {
        forbiddenPaths: ["visible/../private"],
        readOnlyPaths: ["harness/./check.txt"]
      }
    });
    let verifierContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let createArgs: string[] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        createArgs = args;
        verifierContainer = fakeContainerFromRunArgs(args, "verifier-antileak-policy");
        containerPresent = true;
        return fakeCreateResult(verifierContainer);
      }
      if (isContainerIdentityInspect(args)) {
        return containerPresent
          ? fakeIdentityInspection(verifierContainer!, { Running: false, Paused: false })
          : fakeAbsentInspection();
      }
      if (isDockerStart(args)) {
        return { exitCode: 0, stdout: "verifier-shell-ran\n", stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (args[0] === "rm") containerPresent = false;
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    let attempt: Awaited<ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]>> | undefined;
    try {
      attempt = await sandbox.beginExecutedVerificationAttempt();
      const workspace = (attempt.sandbox as unknown as { policy: { root: string } }).policy.root;
      for (const guarded of ["private", "secret-alias", "app-secret-alias"]) {
        const metadata = await lstat(path.join(workspace, guarded));
        expect(metadata.isDirectory()).toBe(true);
        expect(await readdir(path.join(workspace, guarded))).toEqual([]);
      }
      const shellProbe = await new LocalSandbox({ mode: "local", root: workspace }).run({
        command: "sh",
        args: [
          "-c",
          "for p in private/secret.txt secret-alias app-secret-alias visible/../private/secret.txt; " +
            "do cat \"$p\" 2>/dev/null || true; done"
        ]
      });
      expect(shellProbe.stdout).not.toContain("omega-forbidden-shell-secret");
      await expect(attempt.sandbox.readFile("secret-alias")).rejects.toThrow("protected path");
      await expect(attempt.sandbox.readFile("visible/../private/secret.txt")).rejects.toThrow("protected path");
      await expect(attempt.sandbox.writeFile("harness/check.txt", "tampered")).rejects.toThrow("read-only path");
      expect(await attempt.sandbox.readFile("harness/check.txt")).toBe("trusted-check");

      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .resolves.toMatchObject({ exitCode: 0, stdout: "verifier-shell-ran\n" });
      const mounts = createArgs
        .flatMap((argument, index) => argument === "--mount" ? [createArgs[index + 1]!] : []);
      expect(mounts.some((mount) => mount.includes("dst=/app/private") && mount.endsWith(",readonly"))).toBe(true);
      expect(mounts.some((mount) => mount.includes("dst=/app/secret-alias") && mount.endsWith(",readonly"))).toBe(true);
      expect(mounts.some((mount) => mount.includes("dst=/app/app-secret-alias") && mount.endsWith(",readonly"))).toBe(true);
      expect(mounts.some((mount) => mount.includes("dst=/app/harness/check.txt") && mount.endsWith(",readonly"))).toBe(true);
      expect(createArgs.join("\0")).not.toContain("omega-forbidden-shell-secret");
    } finally {
      await attempt?.dispose().catch(() => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("fails closed when a verifier exclusion traverses a source symlink", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-antileak-ancestry-"));
    const root = path.join(outer, "source");
    const outside = path.join(outer, "outside");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(path.join(outside, "secret.txt"), "outside-secret", "utf8");
    await symlink(outside, path.join(root, "alias"));
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      antiLeak: { forbiddenPaths: ["alias/secret.txt"] }
    });
    try {
      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow("symlink ancestor");
      expect(await readdir(path.join(outer, ".omega", "tmp", "executed-verifier"))).toEqual([]);
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("fails closed when a verifier read-only subtree symlink targets writable workspace data", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-readonly-symlink-"));
    const root = path.join(outer, "source");
    await mkdir(path.join(root, "harness"), { recursive: true });
    await mkdir(path.join(root, "writable"));
    await writeFile(path.join(root, "writable", "state.txt"), "mutable", "utf8");
    await symlink("../writable/state.txt", path.join(root, "harness", "state-alias"));
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      antiLeak: { readOnlyPaths: ["harness"] }
    });
    try {
      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow("escaping its read-only mount");
      expect(await readdir(path.join(outer, ".omega", "tmp", "executed-verifier"))).toEqual([]);
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("fails a snapshot when a raw host writer mutates an open source file", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-raw-mutation-"));
    const root = path.join(outer, "source");
    const target = path.join(root, "a-blocked.txt");
    await mkdir(root);
    await writeFile(target, "before-raw-writer", "utf8");
    await writeFile(path.join(root, "stable.txt"), "stable", "utf8");
    const blocker = await blockSecondDescriptorRead(target);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const attemptPromise = sandbox.beginExecutedVerificationAttempt();
    try {
      await blocker.started;
      await writeFile(target, "after-raw-writer", "utf8");
      blocker.release();
      await expect(attemptPromise).rejects.toThrow(/source file (?:changed|identity changed)|stable source snapshot/);
      expect(await readdir(path.join(outer, ".omega", "tmp", "executed-verifier"))).toEqual([]);
    } finally {
      blocker.restore();
      await attemptPromise.then((attempt) => attempt.dispose(), () => undefined);
      await rm(outer, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("fails a snapshot when a source symlink swaps to forbidden data mid-copy", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-symlink-swap-"));
    const root = path.join(outer, "source");
    const blockerPath = path.join(root, "a-blocked.txt");
    const aliasPath = path.join(root, "z-alias");
    await mkdir(path.join(root, "private"), { recursive: true });
    await writeFile(blockerPath, "copy-blocker", "utf8");
    await writeFile(path.join(root, "public.txt"), "public", "utf8");
    await writeFile(path.join(root, "private", "secret.txt"), "symlink-swap-secret", "utf8");
    await symlink("public.txt", aliasPath);
    const blocker = await blockSecondDescriptorRead(blockerPath);
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      antiLeak: { forbiddenPaths: ["private"] }
    });
    const attemptPromise = sandbox.beginExecutedVerificationAttempt();
    try {
      await blocker.started;
      await rm(aliasPath);
      await symlink("private/secret.txt", aliasPath);
      blocker.release();
      await expect(attemptPromise).rejects.toThrow(/source symlink changed|source changed before copy/);
      expect(await readdir(path.join(outer, ".omega", "tmp", "executed-verifier"))).toEqual([]);
    } finally {
      blocker.restore();
      await attemptPromise.then((attempt) => attempt.dispose(), () => undefined);
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("waits for an in-flight file write from another sandbox sharing the source root before snapshot", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-shared-root-write-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "before", "utf8");
    const snapshotSandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const writerSandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const originalWriteFile = LocalSandbox.prototype.writeFile;
    let reportWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => { reportWriteStarted = resolve; });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    LocalSandbox.prototype.writeFile = async function (this: LocalSandbox, filePath, content) {
      const localRoot = (this as unknown as { policy: { root: string } }).policy.root;
      if (path.resolve(localRoot) === path.resolve(root) && filePath === "marker.txt" && content === "complete") {
        reportWriteStarted();
        await writeGate;
      }
      return originalWriteFile.call(this, filePath, content);
    };

    let writeOperation: Promise<void> | undefined;
    let attemptPromise: ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]> | undefined;
    try {
      writeOperation = writerSandbox.writeFile("marker.txt", "complete");
      await writeStarted;
      let snapshotSettled = false;
      attemptPromise = snapshotSandbox.beginExecutedVerificationAttempt();
      void attemptPromise.then(
        () => { snapshotSettled = true; },
        () => { snapshotSettled = true; }
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(snapshotSettled).toBe(false);

      releaseWrite();
      await writeOperation;
      const attempt = await attemptPromise;
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("complete");
      } finally {
        await attempt.dispose();
      }
    } finally {
      releaseWrite();
      await writeOperation?.catch(() => undefined);
      await attemptPromise?.then((attempt) => attempt.dispose(), () => undefined);
      LocalSandbox.prototype.writeFile = originalWriteFile;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("fails closed across processes for both live and stale child-owned source leases", async () => {
    if (process.platform === "win32") return;
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-cross-process-root-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    const moduleUrl = new URL("./sandbox.ts", import.meta.url).href;
    const childScript = `
      import { DockerSandbox, LocalSandbox } from ${JSON.stringify(moduleUrl)};
      const root = ${JSON.stringify(root)};
      const originalWriteFile = LocalSandbox.prototype.writeFile;
      LocalSandbox.prototype.writeFile = async function(filePath, content) {
        process.stdout.write("LEASED\\n");
        await new Promise(() => { setInterval(() => {}, 1_000); });
        return originalWriteFile.call(this, filePath, content);
      };
      const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
      void sandbox.writeFile("child.txt", "must-not-land").catch((error) => {
        process.stderr.write(String(error));
        process.exitCode = 1;
      });
    `;
    const tsxImport = createRequire(import.meta.url).resolve("tsx");
    // Spawn the lease owner directly: tsx's CLI spawns another process, so waiting for that
    // launcher's close can race the owner's exit after a group SIGKILL. Node's import hook keeps
    // TypeScript loading in the process we await. Import only the owning source module here.
    const child = spawnChildProcess(process.execPath, ["--import", pathToFileURL(tsxImport).href, "--input-type=module", "--eval", childScript], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const childClosed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    // Keep group cleanup for any loader helpers, including when an aborted run skips `finally`.
    trackSpawnedGroup(child.pid);
    let childOutput = "";
    let childError = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { childOutput += chunk; });
    child.stderr.on("data", (chunk: string) => { childError += chunk; });
    const childLeased = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`child did not acquire lease: ${childError}`)), 5_000);
      const observe = (): void => {
        if (!childOutput.includes("LEASED\n")) return;
        clearTimeout(timeout);
        resolve();
      };
      child.stdout.on("data", observe);
      child.once("error", reject);
      child.once("exit", (code) => {
        if (!childOutput.includes("LEASED\n")) reject(new Error(`child exited ${code}: ${childError}`));
      });
    });
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const canonicalRoot = await realpath(root);
    const rootHash = createHash("sha256").update(canonicalRoot).digest("hex");
    const userIdentity = typeof process.getuid === "function" ? String(process.getuid()) : "current-user";
    const leasePath = path.join(
      await realpath(tmpdir()),
      `.omega-${userIdentity}`,
      "source-root-leases",
      rootHash.slice(0, 4),
      `${rootHash}.json`
    );
    const killChildGroup = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };

    try {
      await childLeased;
      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow(
        "foreign live lease"
      );
      expect(existsSync(path.join(root, "child.txt"))).toBe(false);
      const childLease = await readFile(leasePath, "utf8");
      expect(JSON.parse(childLease)).toMatchObject({ pid: child.pid });

      killChildGroup();
      await childClosed;
      await expect(sandbox.writeFile("after-recovery.txt", "must-not-land"))
        .rejects.toThrow("foreign stale lease");
      expect(await readFile(leasePath, "utf8")).toBe(childLease);
      expect(existsSync(path.join(root, "after-recovery.txt"))).toBe(false);

      await rm(leasePath, { force: true });
      await sandbox.writeFile("after-recovery.txt", "recovered");
      expect(await readFile(path.join(root, "after-recovery.txt"), "utf8")).toBe("recovered");
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("source");
      } finally {
        await attempt.dispose();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) killChildGroup();
      await childClosed;
      await rm(leasePath, { force: true });
      await rm(outer, { recursive: true, force: true });
    }
  }, 15_000);

  it("rejects child-process lease acquisition through symlinked or permissive private parents", async () => {
    if (process.platform === "win32") return;
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-hostile-lease-parent-"));
    const userIdentity = typeof process.getuid === "function" ? String(process.getuid()) : "current-user";
    const privateRoot = path.join(await realpath(tmpdir()), `.omega-${userIdentity}`);
    const leaseRoot = path.join(privateRoot, "source-root-leases");
    await mkdir(privateRoot, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    await mkdir(leaseRoot, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    const moduleUrl = new URL("./sandbox.ts", import.meta.url).href;
    const tsxPath = path.resolve(process.cwd(), "../../node_modules/.bin/tsx");
    const runChildRead = async (root: string): Promise<{ code: number | null; stderr: string }> => {
      const script = `
        import { DockerSandbox } from ${JSON.stringify(moduleUrl)};
        const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root: ${JSON.stringify(root)} });
        sandbox.readFile("marker.txt").then(
          () => { process.stderr.write("unexpected lease acquisition"); process.exitCode = 1; },
          (error) => { process.stderr.write(String(error)); process.exitCode = 23; }
        );
      `;
      // Keep the same direct source-module/ESM boundary as the cross-process lease fixture.
      const child = spawnChildProcess(tsxPath, ["--input-type=module", "--eval", script], {
        cwd: process.cwd(),
        stdio: ["ignore", "ignore", "pipe"]
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      return { code, stderr };
    };
    const roots: string[] = [];
    const shardRoots: string[] = [];

    try {
      for (const suffix of ["symlink", "permissive"]) {
        let candidate = path.join(outer, suffix);
        await mkdir(candidate);
        await writeFile(path.join(candidate, "marker.txt"), "source", "utf8");
        let hash = createHash("sha256").update(await realpath(candidate)).digest("hex");
        while (shardRoots.includes(path.join(leaseRoot, hash.slice(0, 4)))) {
          candidate = path.join(outer, `${suffix}-${roots.length}-${Math.random()}`);
          await mkdir(candidate);
          await writeFile(path.join(candidate, "marker.txt"), "source", "utf8");
          hash = createHash("sha256").update(await realpath(candidate)).digest("hex");
        }
        roots.push(candidate);
        shardRoots.push(path.join(leaseRoot, hash.slice(0, 4)));
      }

      const symlinkTarget = path.join(outer, "attacker-controlled");
      await mkdir(symlinkTarget);
      await symlink(symlinkTarget, shardRoots[0]!, "dir");
      const symlinkResult = await runChildRead(roots[0]!);
      expect(symlinkResult).toMatchObject({ code: 23 });
      expect(symlinkResult.stderr).toContain("not a private directory");
      expect(await readdir(symlinkTarget)).toEqual([]);
      await rm(shardRoots[0]!, { force: true });

      await mkdir(shardRoots[1]!, { mode: 0o700 });
      await chmod(shardRoots[1]!, 0o755);
      const permissiveResult = await runChildRead(roots[1]!);
      expect(permissiveResult).toMatchObject({ code: 23 });
      expect(permissiveResult.stderr).toContain("permissions are not private");
      expect(await readdir(shardRoots[1]!)).toEqual([]);
    } finally {
      for (const shardRoot of shardRoots) await rm(shardRoot, { recursive: true, force: true });
      await rmdir(leaseRoot).catch((error: unknown) => {
        if (!new Set(["ENOENT", "ENOTEMPTY"]).has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      });
      await rmdir(privateRoot).catch((error: unknown) => {
        if (!new Set(["ENOENT", "ENOTEMPTY"]).has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      });
      await rm(outer, { recursive: true, force: true });
    }
  }, 15_000);

  it("excludes cross-instance source read, write, and delete operations while snapshot is active", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-shared-root-snapshot-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "read-target.txt"), "read-before", "utf8");
    await writeFile(path.join(root, "delete-target.txt"), "delete-before", "utf8");
    const snapshotSandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const peerSandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let sourceContainer: FakeDockerContainer | undefined;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let reportSourceStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { reportSourceStarted = resolve; });
    let reportPauseStarted!: () => void;
    const pauseStarted = new Promise<void>((resolve) => { reportPauseStarted = resolve; });
    let releasePause!: () => void;
    const pauseGate = new Promise<void>((resolve) => { releasePause = resolve; });
    let sourceExists = true;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "shared-root-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        reportSourceStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (!sourceExists) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: false });
      }
      if (args[0] === "pause") {
        reportPauseStarted();
        await pauseGate;
      }
      if (args[0] === "rm") sourceExists = false;
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: sourceExists ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = peerSandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    let attemptPromise: ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]> | undefined;
    try {
      await sourceStarted;
      attemptPromise = snapshotSandbox.beginExecutedVerificationAttempt();
      await pauseStarted;
      let completedOperations = 0;
      const readOperation = peerSandbox.readFile("read-target.txt").then((value) => {
        completedOperations += 1;
        return value;
      });
      const writeOperation = peerSandbox.writeFile("after.txt", "after-snapshot").then(() => {
        completedOperations += 1;
      });
      const deleteOperation = peerSandbox.deleteFile("delete-target.txt").then(() => {
        completedOperations += 1;
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(completedOperations).toBe(0);

      releasePause();
      const attempt = await attemptPromise;
      expect(await Promise.all([readOperation, writeOperation, deleteOperation])).toEqual([
        "read-before",
        undefined,
        undefined
      ]);
      try {
        expect(await attempt.sandbox.readFile("read-target.txt")).toBe("read-before");
        expect(await attempt.sandbox.readFile("delete-target.txt")).toBe("delete-before");
        expect(await attempt.sandbox.listFiles(".")).not.toContain("after.txt");
      } finally {
        await attempt.dispose();
      }
      expect(await readFile(path.join(root, "after.txt"), "utf8")).toBe("after-snapshot");
      expect(existsSync(path.join(root, "delete-target.txt"))).toBe(false);
    } finally {
      releasePause();
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution.catch(() => undefined);
      await attemptPromise?.then((attempt) => attempt.dispose(), () => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("pauses an active source container for the entire verifier workspace copy", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-atomic-copy-"));
    const root = path.join(outer, "source");
    const marker = path.join(root, "marker.txt");
    await mkdir(root);
    await writeFile(marker, "before-pause", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let sourceRunStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { sourceRunStarted = resolve; });
    let sourceActuallyPaused = false;
    let sourceExists = true;
    let sourceContainer: FakeDockerContainer | undefined;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "source-container-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        sourceRunStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (!sourceExists) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: sourceActuallyPaused });
      }
      if (args[0] === "pause") {
        sourceActuallyPaused = true;
        await writeFile(marker, "while-paused", "utf8");
      }
      if (args[0] === "unpause") {
        sourceActuallyPaused = false;
        await writeFile(marker, "after-unpause", "utf8");
      }
      if (args[0] === "rm") sourceExists = false;
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: sourceExists ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await sourceStarted;
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("while-paused");
        expect(await readFile(marker, "utf8")).toBe("after-unpause");
      } finally {
        await attempt.dispose();
      }

      const runArgs = dockerCalls.find(isDockerCreate)!;
      const sourceContainerName = runArgs[runArgs.indexOf("--name") + 1]!;
      const pauseIndex = dockerCalls.findIndex((args) => args[0] === "pause");
      const unpauseIndex = dockerCalls.findIndex((args) => args[0] === "unpause");
      expect(sourceContainerName).toMatch(/^omega-docker-sandbox-[a-f0-9]{32}$/);
      expect(dockerCalls[pauseIndex]).toEqual(["pause", sourceContainer!.id]);
      expect(dockerCalls[unpauseIndex]).toEqual(["unpause", sourceContainer!.id]);
      expect(pauseIndex).toBeLessThan(unpauseIndex);
    } finally {
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution;
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("propagates staging cancellation into an in-flight pause and still restores the source", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-pause-cancel-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let sourceContainer: FakeDockerContainer | undefined;
    let sourcePresent = true;
    let sourceStarted = false;
    let sourcePaused = false;
    let finishSourceRun!: (result: SandboxResult) => void;
    let reportSourceStarted!: () => void;
    const sourceReady = new Promise<void>((resolve) => { reportSourceStarted = resolve; });
    let reportPauseStarted!: () => void;
    const pauseStarted = new Promise<void>((resolve) => { reportPauseStarted = resolve; });
    let pauseCalls = 0;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "pause-cancel-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        sourceStarted = true;
        reportSourceStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        return sourcePresent
          ? fakeIdentityInspection(sourceContainer!, { Running: sourceStarted, Paused: sourcePaused })
          : fakeAbsentInspection();
      }
      if (args[0] === "pause") {
        pauseCalls += 1;
        sourcePaused = true;
        reportPauseStarted();
        return new Promise<SandboxResult>((resolve) => {
          const cancelled = (): void => resolve({
            exitCode: 130,
            stdout: "",
            stderr: "pause cancelled",
            timedOut: false,
            timeoutMs: command.timeoutMs ?? 5_000,
            cancelled: true
          });
          if (command.signal?.aborted) cancelled();
          else command.signal?.addEventListener("abort", cancelled, { once: true });
        });
      }
      if (args[0] === "unpause") sourcePaused = false;
      if (args[0] === "rm") {
        sourcePresent = false;
        sourcePaused = false;
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await sourceReady;
      const controller = new AbortController();
      const startedAt = Date.now();
      const attemptPromise = sandbox.beginExecutedVerificationAttempt({ signal: controller.signal });
      await pauseStarted;
      controller.abort(new Error("cancel in-flight source pause"));
      await expect(attemptPromise).rejects.toThrow("cancel in-flight source pause");
      expect(Date.now() - startedAt).toBeLessThan(4_000);
      expect(pauseCalls).toBe(1);
      expect(sourcePaused).toBe(false);
      expect(sourcePresent).toBe(true);
    } finally {
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution.catch(() => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("refuses to pause or remove a same-name source container with foreign ownership labels", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-source-foreign-owner-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let reportSourceStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { reportSourceStarted = resolve; });
    let expectedContainer: FakeDockerContainer | undefined;
    let foreignContainer: FakeDockerContainer | undefined;
    let sourceAttached = false;
    let attachedExactIdInspections = 0;
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        expectedContainer = fakeContainerFromRunArgs(args, "expected-source-id");
        foreignContainer = {
          ...expectedContainer,
          id: createHash("sha256").update("foreign-source-id").digest("hex"),
          labels: { ...expectedContainer.labels, "com.futureagi.omega.docker-sandbox-run": "foreign" }
        };
        return fakeCreateResult(expectedContainer);
      }
      if (isDockerStart(args)) {
        sourceAttached = true;
        reportSourceStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (sourceAttached && args.at(-1) === expectedContainer!.id) {
          attachedExactIdInspections += 1;
          return attachedExactIdInspections === 1
            ? fakeIdentityInspection(expectedContainer!, { Running: true, Paused: false })
            : fakeAbsentInspection();
        }
        return fakeIdentityInspection(
          sourceAttached ? foreignContainer! : expectedContainer!,
          { Running: sourceAttached, Paused: false }
        );
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await sourceStarted;
      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow(
        "Docker container ownership mismatch for source sandbox container"
      );
      expect(dockerCalls.some((args) => args[0] === "pause" || args[0] === "unpause" || args[0] === "rm"))
        .toBe(false);
    } finally {
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      try {
        await expect(sourceExecution).resolves.toMatchObject({ exitCode: 0 });
        const removals = dockerCalls.filter((args) => args[0] === "rm");
        expect(removals.length).toBeGreaterThanOrEqual(1);
        expect(removals.length).toBeLessThanOrEqual(3);
        expect(removals.every((args) => (
          args[0] === "rm" && args[1] === "-f" && args[2] === "-v" && args[3] === expectedContainer!.id
        ))).toBe(true);
        expect(removals.some((args) => args[3] === foreignContainer!.id)).toBe(false);
      } finally {
        LocalSandbox.prototype.run = originalLocalSandboxRun;
        await rm(outer, { recursive: true, force: true });
      }
    }
  });

  it("does not unpause or remove a foreign container that replaces a paused source name", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-source-foreign-replacement-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let reportSourceStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { reportSourceStarted = resolve; });
    let expectedContainer: FakeDockerContainer | undefined;
    let replacementActive = false;
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        expectedContainer = fakeContainerFromRunArgs(args, "replaceable-source-id");
        return fakeCreateResult(expectedContainer);
      }
      if (isDockerStart(args)) {
        reportSourceStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (!replacementActive) {
          return fakeIdentityInspection(expectedContainer!, { Running: true, Paused: false });
        }
        if (args.at(-1) === expectedContainer!.id) return fakeAbsentInspection();
        return fakeIdentityInspection({
          ...expectedContainer!,
          id: createHash("sha256").update("foreign-replacement-id").digest("hex"),
          labels: {
            ...expectedContainer!.labels,
            "com.futureagi.omega.docker-sandbox-run": "foreign"
          }
        }, { Running: true, Paused: false });
      }
      if (args[0] === "pause") {
        replacementActive = true;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await sourceStarted;
      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow(
        "Unable to restore source Docker sandbox containers after verifier snapshot"
      );
      expect(dockerCalls.filter((args) => args[0] === "pause")).toHaveLength(1);
      expect(dockerCalls.some((args) => args[0] === "unpause" || args[0] === "rm")).toBe(false);
    } finally {
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await expect(sourceExecution).resolves.toMatchObject({ exitCode: 0 });
      expect(dockerCalls.filter((args) => args[0] === "rm"))
        .toEqual([["rm", "-f", "-v", expectedContainer!.id]]);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("preserves a source container that was already paused before verifier staging", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-originally-paused-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "paused-source", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let sourceRunStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { sourceRunStarted = resolve; });
    let sourceActuallyPaused = true;
    let sourceExists = true;
    let sourceContainer: FakeDockerContainer | undefined;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "originally-paused-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        sourceRunStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (!sourceExists) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: sourceActuallyPaused });
      }
      if (args[0] === "pause") sourceActuallyPaused = true;
      if (args[0] === "unpause") sourceActuallyPaused = false;
      if (args[0] === "rm") sourceExists = false;
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: sourceExists ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await sourceStarted;
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("paused-source");
      } finally {
        await attempt.dispose();
      }
      expect(sourceActuallyPaused).toBe(true);
      expect(dockerCalls.filter((args) => args[0] === "pause")).toEqual([]);
      expect(dockerCalls.filter((args) => args[0] === "unpause")).toEqual([]);
    } finally {
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution;
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("restores a source when a timed-out pause applies after an acknowledged unpause", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-ambiguous-pause-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let sourceRunStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { sourceRunStarted = resolve; });
    let sourceActuallyPaused = false;
    let latePausePending = false;
    let inspectionsAfterTimeout = 0;
    let unpauseCalls = 0;
    let latePauseAppliedAfterUnpause = false;
    let sourceExists = true;
    let sourceContainer: FakeDockerContainer | undefined;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "ambiguous-pause-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        sourceRunStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (!sourceExists) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        if (latePausePending) {
          inspectionsAfterTimeout += 1;
          if (inspectionsAfterTimeout === 3) {
            latePauseAppliedAfterUnpause = unpauseCalls > 0;
            sourceActuallyPaused = true;
            latePausePending = false;
          }
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: sourceActuallyPaused });
      }
      if (args[0] === "pause") {
        latePausePending = true;
        return { exitCode: 1, stdout: "", stderr: "client timeout", timedOut: true, timeoutMs: 5_000 };
      }
      if (args[0] === "unpause") {
        unpauseCalls += 1;
        sourceActuallyPaused = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "rm") sourceExists = false;
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: sourceExists ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await sourceStarted;
      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow(
        "Docker pause was not acknowledged for source sandbox container"
      );
      expect(sourceActuallyPaused).toBe(false);
      expect(latePauseAppliedAfterUnpause).toBe(true);
      expect(dockerCalls.filter((args) => args[0] === "pause")).toHaveLength(1);
      expect(dockerCalls.filter((args) => args[0] === "unpause").length).toBeGreaterThanOrEqual(2);
      expect(dockerCalls.some((args) => args[0] === "rm")).toBe(false);
    } finally {
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution;
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("accepts an attempted-pause source container that exited before restoration", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-pause-exit-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let sourceRunStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { sourceRunStarted = resolve; });
    let sourceExists = true;
    let sourceContainer: FakeDockerContainer | undefined;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "exiting-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        sourceRunStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (sourceExists) {
          return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: false });
        }
        return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "pause") {
        sourceExists = false;
        finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        return { exitCode: 1, stdout: "", stderr: "container exited", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "unpause") {
        return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "container" && args[1] === "ls") {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "true"] });
    try {
      await sourceStarted;
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("stable");
      } finally {
        await attempt.dispose();
      }
      expect(dockerCalls.some((args) => args[0] === "unpause")).toBe(false);
      expect(dockerCalls.some((args) => args[0] === "container" && args[1] === "ls")).toBe(true);
      expect(dockerCalls.filter((args) => args[0] === "rm"))
        .toEqual([["rm", "-f", "-v", sourceContainer!.id]]);
    } finally {
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution;
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("never leaves a source container paused when unpause fails", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-unpause-failure-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let sourceRunStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { sourceRunStarted = resolve; });
    let sourceActuallyPaused = false;
    let sourceExists = true;
    let sourceContainer: FakeDockerContainer | undefined;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "unpause-failure-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        sourceRunStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (args[0] === "pause") {
        sourceActuallyPaused = true;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "unpause") {
        return { exitCode: 1, stdout: "", stderr: "unpause failed", timedOut: false, timeoutMs: 5_000 };
      }
      if (isContainerIdentityInspect(args)) {
        if (!sourceExists) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: sourceActuallyPaused });
      }
      if (args[0] === "rm") {
        sourceExists = false;
        sourceActuallyPaused = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await sourceStarted;
      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow(
        "Unable to restore source Docker sandbox containers after verifier snapshot"
      );
      const runArgs = dockerCalls.find(isDockerCreate)!;
      const sourceContainerName = runArgs[runArgs.indexOf("--name") + 1]!;
      expect(dockerCalls.filter((args) => args[0] === "unpause")).toHaveLength(26);
      expect(dockerCalls).toContainEqual(["rm", "-f", "-v", sourceContainer!.id]);
      expect(dockerCalls).toContainEqual([
        "container", "ls", "--all", "--quiet", "--filter", `name=^/${sourceContainerName}$`
      ]);
    } finally {
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution;
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("retains an unsafe exact-ID owner when both source restoration and removal fail", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-restore-cleanup-unsafe-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    const containers = new Map<string, {
      container: FakeDockerContainer;
      present: boolean;
      running: boolean;
      paused: boolean;
    }>();
    let createCalls = 0;
    let cleanupCanSucceed = false;
    let firstContainer: FakeDockerContainer | undefined;
    let finishFirstSource!: (result: SandboxResult) => void;
    let reportFirstSourceStarted!: () => void;
    const firstSourceStarted = new Promise<void>((resolve) => { reportFirstSourceStarted = resolve; });
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        createCalls += 1;
        const container = fakeContainerFromRunArgs(args, `restore-unsafe-source-${createCalls}`);
        if (createCalls === 1) firstContainer = container;
        containers.set(container.id, { container, present: true, running: false, paused: false });
        return fakeCreateResult(container);
      }
      if (isDockerStart(args)) {
        const state = containers.get(args.at(-1)!)!;
        state.running = true;
        if (state.container.id === firstContainer!.id) {
          reportFirstSourceStarted();
          return new Promise<SandboxResult>((resolve) => { finishFirstSource = resolve; });
        }
        return { exitCode: 0, stdout: "later", stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isContainerIdentityInspect(args)) {
        const target = args.at(-1)!;
        const state = containers.get(target) ?? [...containers.values()].find((entry) => entry.container.name === target);
        if (state === undefined || !state.present) return fakeAbsentInspection();
        return fakeIdentityInspection(state.container, { Running: state.running, Paused: state.paused });
      }
      if (args[0] === "pause" || args[0] === "unpause") {
        const state = containers.get(args[1]!)!;
        if (args[0] === "pause") {
          state.paused = true;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
        }
        if (state.container.id === firstContainer!.id && !cleanupCanSucceed) {
          return { exitCode: 1, stdout: "", stderr: "unpause failed", timedOut: false, timeoutMs: 5_000 };
        }
        state.paused = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "rm") {
        const state = containers.get(args[3]!);
        if (state?.container.id === firstContainer!.id && !cleanupCanSucceed) {
          return { exitCode: 1, stdout: "", stderr: "remove failed", timedOut: false, timeoutMs: 5_000 };
        }
        if (state !== undefined) {
          state.present = false;
          state.running = false;
          state.paused = false;
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "container" && args[1] === "ls") {
        const name = args.at(-1)?.match(/name=\^\/(.+)\$$/)?.[1];
        const state = [...containers.values()].find((entry) => entry.container.name === name && entry.present);
        return {
          exitCode: 0,
          stdout: state === undefined ? "" : `${state.container.id}\n`,
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const firstExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await firstSourceStarted;
      await expect(sandbox.beginExecutedVerificationAttempt()).rejects.toThrow(
        "Unable to restore source Docker sandbox containers after verifier snapshot"
      );
      expect(containers.get(firstContainer!.id)).toMatchObject({ present: true, paused: true });

      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("Unable to reap unresolved DockerSandbox source containers");
      expect(createCalls).toBe(1);
      await expect(sandbox.beginExecutedVerificationAttempt())
        .rejects.toThrow("Unable to reap unresolved DockerSandbox source containers");
      expect(createCalls).toBe(1);

      cleanupCanSucceed = true;
      await sandbox.writeFile("reaped.txt", "ready");
      expect(containers.get(firstContainer!.id)).toMatchObject({ present: false, paused: false });
      expect(dockerCalls.some((args) =>
        args[0] === "rm" && args[1] === "-f" && args[2] === "-v" && args[3] === firstContainer!.id
      )).toBe(true);
      finishFirstSource({ exitCode: 137, stdout: "", stderr: "removed", timedOut: false, timeoutMs: 60_000 });
      await firstExecution;

      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .resolves.toMatchObject({ exitCode: 0, stdout: "later" });
      expect(createCalls).toBe(2);
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      await attempt.dispose();
    } finally {
      cleanupCanSucceed = true;
      finishFirstSource?.({ exitCode: 137, stdout: "", stderr: "removed", timedOut: false, timeoutMs: 60_000 });
      await firstExecution.catch(() => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 15_000);

  it("cancels verifier workspace staging before copying and removes the partial attempt", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-cancel-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, network: "none" });
    const controller = new AbortController();
    controller.abort(new Error("cancel verifier staging"));

    try {
      await expect(sandbox.beginExecutedVerificationAttempt({ signal: controller.signal }))
        .rejects.toThrow("cancel verifier staging");
      const attemptEntries = await readdir(path.join(outer, ".omega", "tmp", "executed-verifier"))
        .catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        });
      expect(attemptEntries).toEqual([]);
      expect(await readFile(path.join(root, "marker.txt"), "utf8")).toBe("source");
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  });

  // The "cancels the Windows staging copy after file transfer has started" case moved to
  // sandbox-executed-verifier-copy-cancel.test.ts. It needs `vi.mock("node:fs/promises")` to hold the
  // copy at a real synchronisation point instead of polling for a partial copy, and that mock is
  // file-scoped — it must not be handed to the rest of this suite. Same claim, proven deterministically.

  it("cancels a queued snapshot gate without releasing the active snapshot lease", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-gate-cancel-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let sourceRunStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { sourceRunStarted = resolve; });
    let firstPauseStarted!: () => void;
    const pauseStarted = new Promise<void>((resolve) => { firstPauseStarted = resolve; });
    let releaseFirstPause!: () => void;
    const firstPauseGate = new Promise<void>((resolve) => { releaseFirstPause = resolve; });
    let pauseCalls = 0;
    let sourceActuallyPaused = false;
    let sourceExists = true;
    let sourceContainer: FakeDockerContainer | undefined;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "snapshot-gate-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        sourceRunStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (!sourceExists) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: sourceActuallyPaused });
      }
      if (args[0] === "pause") {
        pauseCalls += 1;
        if (pauseCalls === 1) {
          firstPauseStarted();
          await firstPauseGate;
        }
        sourceActuallyPaused = true;
      }
      if (args[0] === "unpause") sourceActuallyPaused = false;
      if (args[0] === "rm") sourceExists = false;
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: sourceExists ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    let firstAttemptPromise: ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]> | undefined;
    let thirdAttemptPromise: ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]> | undefined;
    try {
      await sourceStarted;
      firstAttemptPromise = sandbox.beginExecutedVerificationAttempt();
      await pauseStarted;

      const controller = new AbortController();
      const cancellation = new Error("cancel queued verifier snapshot");
      const queuedAttempt = sandbox.beginExecutedVerificationAttempt({ signal: controller.signal });
      const attemptTempRoot = path.join(outer, ".omega", "tmp", "executed-verifier");
      let queuedRootCreated = false;
      for (let check = 0; check < 50; check += 1) {
        if ((await readdir(attemptTempRoot)).length >= 2) {
          queuedRootCreated = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      expect(queuedRootCreated).toBe(true);

      controller.abort(cancellation);
      let promptTimeout: ReturnType<typeof setTimeout> | undefined;
      const promptRejection = new Promise<never>((_resolve, reject) => {
        promptTimeout = setTimeout(() => reject(new Error("queued snapshot cancellation was not prompt")), 1_000);
      });
      await expect(Promise.race([queuedAttempt, promptRejection])).rejects.toThrow(cancellation.message);
      if (promptTimeout !== undefined) clearTimeout(promptTimeout);
      expect(await readdir(attemptTempRoot)).toHaveLength(1);

      let thirdSettled = false;
      thirdAttemptPromise = sandbox.beginExecutedVerificationAttempt();
      void thirdAttemptPromise.then(
        () => { thirdSettled = true; },
        () => { thirdSettled = true; }
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(thirdSettled).toBe(false);
      expect(pauseCalls).toBe(1);

      releaseFirstPause();
      const firstAttempt = await firstAttemptPromise;
      const thirdAttempt = await thirdAttemptPromise;
      try {
        expect(await firstAttempt.sandbox.readFile("marker.txt")).toBe("source");
        expect(await thirdAttempt.sandbox.readFile("marker.txt")).toBe("source");
      } finally {
        await Promise.all([firstAttempt.dispose(), thirdAttempt.dispose()]);
      }
      expect(pauseCalls).toBe(2);
      expect(sourceActuallyPaused).toBe(false);
      expect(await readdir(attemptTempRoot)).toEqual([]);
    } finally {
      releaseFirstPause();
      await Promise.allSettled([
        ...(firstAttemptPromise !== undefined ? [firstAttemptPromise] : []),
        ...(thirdAttemptPromise !== undefined ? [thirdAttemptPromise] : [])
      ]);
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution;
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("cancels and times out source runs queued behind a shared-root snapshot", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-run-snapshot-gate-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const snapshotSandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const queuedSandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let sourceContainer: FakeDockerContainer | undefined;
    let finishSourceRun: ((result: SandboxResult) => void) | undefined;
    let reportSourceStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { reportSourceStarted = resolve; });
    let reportPauseStarted!: () => void;
    const pauseStarted = new Promise<void>((resolve) => { reportPauseStarted = resolve; });
    let releasePause!: () => void;
    const pauseGate = new Promise<void>((resolve) => { releasePause = resolve; });
    let dockerRunCalls = 0;
    let sourceExists = true;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        dockerRunCalls += 1;
        sourceContainer = fakeContainerFromRunArgs(args, "snapshot-gate-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        reportSourceStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (!sourceExists) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: false });
      }
      if (args[0] === "pause") {
        reportPauseStarted();
        await pauseGate;
      }
      if (args[0] === "rm") sourceExists = false;
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: sourceExists ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = snapshotSandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    let attemptPromise: ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]> | undefined;
    try {
      await sourceStarted;
      attemptPromise = snapshotSandbox.beginExecutedVerificationAttempt();
      await pauseStarted;

      const alreadyAborted = new AbortController();
      alreadyAborted.abort(new Error("already cancelled queued run"));
      const alreadyCancelledResult = await queuedSandbox.run({
        command: "sh",
        args: ["-c", "true"],
        signal: alreadyAborted.signal,
        timeoutMs: 5_000
      });
      expect(alreadyCancelledResult.cancelled).toBe(true);

      const laterAbort = new AbortController();
      const laterCancelledExecution = queuedSandbox.run({
        command: "sh",
        args: ["-c", "true"],
        signal: laterAbort.signal,
        timeoutMs: 5_000
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      laterAbort.abort(new Error("cancel queued run"));
      const laterCancelledResult = await Promise.race([
        laterCancelledExecution,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("queued run cancellation was not prompt")), 1_000);
        })
      ]);
      expect(laterCancelledResult.cancelled).toBe(true);

      const timeoutStartedAt = Date.now();
      const timedOutResult = await queuedSandbox.run({
        command: "sh",
        args: ["-c", "true"],
        timeoutMs: 50
      });
      expect(timedOutResult.timedOut).toBe(true);
      expect(Date.now() - timeoutStartedAt).toBeLessThan(1_000);
      expect(dockerRunCalls).toBe(1);

      releasePause();
      const attempt = await attemptPromise;
      await attempt.dispose();
      expect(dockerRunCalls).toBe(1);
    } finally {
      releasePause();
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution.catch(() => undefined);
      await attemptPromise?.then((attempt) => attempt.dispose(), () => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("retains a cancelled source run until late creation is identity-cleaned and stably absent", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-source-late-cancel-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    let sourceContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let anonymousVolumePresent = false;
    let identityInspections = 0;
    let reportCleanupStarted!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => { reportCleanupStarted = resolve; });
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "late-cancelled-source-id");
        return {
          exitCode: 130,
          stdout: "",
          stderr: "Command cancelled.",
          timedOut: false,
          timeoutMs: 60_000,
          cancelled: true
        };
      }
      if (isContainerIdentityInspect(args)) {
        identityInspections += 1;
        if (identityInspections === 1) reportCleanupStarted();
        if (identityInspections === 3) {
          containerPresent = true;
          anonymousVolumePresent = true;
        }
        if (!containerPresent) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: false });
      }
      if (args[0] === "rm") {
        containerPresent = false;
        anonymousVolumePresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: containerPresent ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await cleanupStarted;
      let snapshotSettled = false;
      const attemptPromise = sandbox.beginExecutedVerificationAttempt();
      void attemptPromise.then(
        () => { snapshotSettled = true; },
        () => { snapshotSettled = true; }
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(snapshotSettled).toBe(false);

      const sourceResult = await sourceExecution;
      expect(sourceResult.cancelled).toBe(true);
      const attempt = await attemptPromise;
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("stable");
      } finally {
        await attempt.dispose();
      }
      expect(identityInspections).toBe(28);
      expect(containerPresent).toBe(false);
      expect(anonymousVolumePresent).toBe(false);
      expect(dockerCalls).toContainEqual(["rm", "-f", "-v", sourceContainer!.id]);
      expect(dockerCalls.some((args) => args[0] === "pause" || args[0] === "unpause")).toBe(false);
    } finally {
      await sourceExecution.catch(() => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("bounds ambiguous cleanup with one deadline and retains a late immutable ID for retry", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-cleanup-deadline-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    let sourceContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let slowCleanup = true;
    let ambiguousInspections = 0;
    const cleanupTimeoutBudgets: number[] = [];
    const removalIds: string[] = [];
    const originalDateNow = Date.now;
    let fakeNow = originalDateNow();
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "cleanup-deadline-late-id");
        return {
          exitCode: 130,
          stdout: "",
          stderr: "create cancelled after daemon dispatch",
          timedOut: false,
          timeoutMs: 60_000,
          cancelled: true
        };
      }
      if (isContainerIdentityInspect(args)) {
        if (slowCleanup) {
          cleanupTimeoutBudgets.push(command.timeoutMs!);
          fakeNow += 1_100;
          ambiguousInspections += 1;
          if (ambiguousInspections < 3) return fakeAbsentInspection();
          containerPresent = true;
        }
        return containerPresent
          ? fakeIdentityInspection(sourceContainer!, { Running: true, Paused: false })
          : fakeAbsentInspection();
      }
      if (args[0] === "rm") {
        removalIds.push(args[3]!);
        if (slowCleanup) {
          cleanupTimeoutBudgets.push(command.timeoutMs!);
          fakeNow += command.timeoutMs!;
          return {
            exitCode: 1,
            stdout: "",
            stderr: "daemon remove timed out",
            timedOut: true,
            timeoutMs: command.timeoutMs!
          };
        }
        containerPresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: command.timeoutMs! };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: command.timeoutMs ?? 5_000 };
    };

    const realStartedAt = process.hrtime.bigint();
    try {
      Date.now = () => fakeNow;
      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("Timed out cleaning up Docker container resources");
      const realElapsedMs = Number(process.hrtime.bigint() - realStartedAt) / 1_000_000;
      expect(realElapsedMs).toBeLessThan(1_000);
      expect(cleanupTimeoutBudgets.length).toBe(4);
      expect(cleanupTimeoutBudgets[0]).toBe(5_000);
      expect(cleanupTimeoutBudgets[1]!).toBeLessThan(cleanupTimeoutBudgets[0]!);
      expect(cleanupTimeoutBudgets[2]!).toBeLessThan(cleanupTimeoutBudgets[1]!);
      expect(cleanupTimeoutBudgets[3]!).toBeLessThan(cleanupTimeoutBudgets[2]!);
      expect(removalIds).toEqual([sourceContainer!.id]);

      Date.now = originalDateNow;
      slowCleanup = false;
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("stable");
      } finally {
        await attempt.dispose();
      }
      expect(containerPresent).toBe(false);
      expect(removalIds).toEqual([sourceContainer!.id, sourceContainer!.id]);
    } finally {
      Date.now = originalDateNow;
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("retains a transport-failed source run until late creation is identity-cleaned and stably absent", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-source-late-transport-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    let sourceContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let anonymousVolumePresent = false;
    let identityInspections = 0;
    let lateContainerAppeared = false;
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "late-transport-source-id");
        throw new Error("docker create transport failed after dispatch");
      }
      if (isContainerIdentityInspect(args)) {
        identityInspections += 1;
        if (identityInspections === 5) {
          lateContainerAppeared = true;
          containerPresent = true;
          anonymousVolumePresent = true;
        }
        if (!containerPresent) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: false });
      }
      if (args[0] === "rm") {
        containerPresent = false;
        anonymousVolumePresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: containerPresent ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("docker create transport failed after dispatch");
      expect(lateContainerAppeared).toBe(true);
      expect(containerPresent).toBe(false);
      expect(anonymousVolumePresent).toBe(false);
      expect(identityInspections).toBe(30);
      expect(dockerCalls.filter((args) => args[0] === "rm"))
        .toEqual([["rm", "-f", "-v", sourceContainer!.id]]);

      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("stable");
      } finally {
        await attempt.dispose();
      }
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("keeps a late-success source run snapshot-visible until stable identity cleanup", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-source-late-success-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "stable", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    const dockerCalls: string[][] = [];
    let sourceContainer: FakeDockerContainer | undefined;
    let containerPresent = true;
    let containerPaused = false;
    let anonymousVolumePresent = true;
    let identityInspections = 0;
    let finishSourceRun!: (result: SandboxResult) => void;
    let reportSourceStarted!: () => void;
    const sourceStarted = new Promise<void>((resolve) => { reportSourceStarted = resolve; });
    let reportSnapshotInspection!: () => void;
    const snapshotInspection = new Promise<void>((resolve) => { reportSnapshotInspection = resolve; });
    let releaseSnapshotInspection!: () => void;
    const snapshotInspectionGate = new Promise<void>((resolve) => { releaseSnapshotInspection = resolve; });
    let reportRemovalStarted!: () => void;
    const removalStarted = new Promise<void>((resolve) => { reportRemovalStarted = resolve; });
    let releaseRemoval!: () => void;
    const removalGate = new Promise<void>((resolve) => { releaseRemoval = resolve; });
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "late-success-source-id");
        return fakeCreateResult(sourceContainer);
      }
      if (isDockerStart(args)) {
        reportSourceStarted();
        return new Promise<SandboxResult>((resolve) => { finishSourceRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        const inspectionNumber = ++identityInspections;
        if (inspectionNumber === 3) {
          reportSnapshotInspection();
          await snapshotInspectionGate;
        }
        if (!containerPresent) {
          return fakeAbsentInspection();
        }
        return fakeIdentityInspection(sourceContainer!, {
          Running: inspectionNumber > 1,
          Paused: containerPaused
        });
      }
      if (args[0] === "pause") {
        containerPaused = true;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "unpause") {
        containerPaused = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "rm") {
        reportRemovalStarted();
        await removalGate;
        containerPresent = false;
        containerPaused = false;
        anonymousVolumePresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: containerPresent ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "true"] });
    let attemptPromise: ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]> | undefined;
    try {
      await sourceStarted;
      attemptPromise = sandbox.beginExecutedVerificationAttempt();
      await snapshotInspection;

      finishSourceRun({ exitCode: 0, stdout: "success", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await removalStarted;
      let attemptSettled = false;
      void attemptPromise.then(
        () => { attemptSettled = true; },
        () => { attemptSettled = true; }
      );
      releaseSnapshotInspection();
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(attemptSettled).toBe(false);
      expect(dockerCalls.some((args) => args[0] === "pause")).toBe(false);

      releaseRemoval();

      const sourceResult = await sourceExecution;
      expect(sourceResult).toMatchObject({ exitCode: 0, stdout: "success" });

      const attempt = await attemptPromise;
      try {
        expect(await attempt.sandbox.readFile("marker.txt")).toBe("stable");
      } finally {
        await attempt.dispose();
      }

      expect(identityInspections).toBeGreaterThanOrEqual(3);
      expect(containerPresent).toBe(false);
      expect(containerPaused).toBe(false);
      expect(anonymousVolumePresent).toBe(false);
      expect(dockerCalls.filter((args) => args[0] === "rm"))
        .toEqual([["rm", "-f", "-v", sourceContainer!.id]]);
    } finally {
      releaseSnapshotInspection();
      releaseRemoval();
      finishSourceRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 });
      await sourceExecution.catch(() => undefined);
      await attemptPromise?.then((attempt) => attempt.dispose(), () => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("keeps snapshots closed when cancelled source cleanup cannot prove absence", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-source-cleanup-unsafe-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    let sourceContainer: FakeDockerContainer | undefined;
    let cleanupBecameUnknown = false;
    let cleanupCanRecover = false;
    let containerPresent = true;
    let reportRemovalStarted!: () => void;
    const removalStarted = new Promise<void>((resolve) => { reportRemovalStarted = resolve; });
    let releaseRemoval!: () => void;
    const removalGate = new Promise<void>((resolve) => { releaseRemoval = resolve; });
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "unsafe-source-id");
        return {
          exitCode: 130,
          stdout: "",
          stderr: "Command cancelled.",
          timedOut: false,
          timeoutMs: 60_000,
          cancelled: true
        };
      }
      if (isContainerIdentityInspect(args)) {
        if (cleanupCanRecover) {
          return containerPresent
            ? fakeIdentityInspection(sourceContainer!, { Running: true, Paused: false })
            : fakeAbsentInspection();
        }
        if (!cleanupBecameUnknown) {
          return fakeIdentityInspection(sourceContainer!, { Running: true, Paused: false });
        }
        return { exitCode: 0, stdout: "malformed", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "rm") {
        reportRemovalStarted();
        await removalGate;
        if (cleanupCanRecover) {
          containerPresent = false;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
        }
        cleanupBecameUnknown = true;
        return { exitCode: 1, stdout: "", stderr: "remove failed", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: containerPresent ? `${sourceContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    const sourceExecution = sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
    try {
      await removalStarted;
      let snapshotSettled = false;
      const attemptPromise = sandbox.beginExecutedVerificationAttempt();
      void attemptPromise.then(
        () => { snapshotSettled = true; },
        () => { snapshotSettled = true; }
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(snapshotSettled).toBe(false);
      releaseRemoval();
      await expect(sourceExecution).rejects.toThrow("Unable to verify ownership or absence");
      await expect(attemptPromise).rejects.toThrow("source Docker container cleanup is unresolved");
      expect(dockerCalls).toContainEqual(["rm", "-f", "-v", sourceContainer!.id]);
      cleanupCanRecover = true;
      await expect(sandbox.listFiles(".")).resolves.toEqual([]);
      expect(containerPresent).toBe(false);
    } finally {
      releaseRemoval();
      await sourceExecution.catch(() => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("retains and reaps exact-ID source cleanup ownership after repeated transient removal failure", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-source-known-id-reaper-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    let sourceContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let removalCanSucceed = false;
    let removalCalls = 0;
    const removalArgs: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isDockerCreate(args)) {
        sourceContainer = fakeContainerFromRunArgs(args, "known-id-reaper-source");
        containerPresent = true;
        return fakeCreateResult(sourceContainer);
      }
      if (isContainerIdentityInspect(args)) {
        return containerPresent
          ? fakeIdentityInspection(sourceContainer!, { Running: false, Paused: false })
          : fakeAbsentInspection();
      }
      if (args[0] === "rm") {
        removalCalls += 1;
        removalArgs.push(args);
        if (!removalCanSucceed) {
          return { exitCode: 1, stdout: "", stderr: "transient remove failure", timedOut: false, timeoutMs: 5_000 };
        }
        containerPresent = false;
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      await expect(sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("remains after retryable forced removal");
      expect(removalCalls).toBe(3);
      expect(containerPresent).toBe(true);

      removalCanSucceed = true;
      await sandbox.writeFile("reaped.txt", "ready");
      expect(removalCalls).toBe(4);
      expect(containerPresent).toBe(false);
      expect(removalArgs.every((args) =>
        args[0] === "rm" && args[1] === "-f" && args[2] === "-v" && args[3] === sourceContainer!.id
      )).toBe(true);
      expect(await readFile(path.join(root, "reaped.txt"), "utf8")).toBe("ready");

      const attempt = await sandbox.beginExecutedVerificationAttempt();
      await attempt.dispose();
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("runs verifiers at /app with an isolated Docker config and transport-only CLI env", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-env-"));
    const root = path.join(outer, "source");
    const hostileDockerConfig = path.join(outer, "hostile-docker-config");
    const dockerContext = "omega-test-context";
    const dockerContextId = createHash("sha256").update(dockerContext).digest("hex");
    const previousHostCredential = process.env["OMEGA_SANDBOX_HOST_CREDENTIAL"];
    const previousPolicySecret = process.env["OMEGA_SANDBOX_POLICY_SECRET"];
    const previousDockerHost = process.env["DOCKER_HOST"];
    const previousDockerContext = process.env["DOCKER_CONTEXT"];
    const previousDockerConfig = process.env["DOCKER_CONFIG"];
    const previousDockerTls = process.env["DOCKER_TLS"];
    const previousDockerTlsVerify = process.env["DOCKER_TLS_VERIFY"];
    const previousDockerCertPath = process.env["DOCKER_CERT_PATH"];
    const previousDockerApiVersion = process.env["DOCKER_API_VERSION"];
    process.env["OMEGA_SANDBOX_HOST_CREDENTIAL"] = "host-only";
    process.env["OMEGA_SANDBOX_POLICY_SECRET"] = "policy-secret";
    process.env["DOCKER_HOST"] = "unix:///tmp/omega-test-docker.sock";
    process.env["DOCKER_CONTEXT"] = dockerContext;
    process.env["DOCKER_CONFIG"] = hostileDockerConfig;
    process.env["DOCKER_TLS"] = "1";
    process.env["DOCKER_TLS_VERIFY"] = "1";
    process.env["DOCKER_CERT_PATH"] = "/tmp/omega-test-docker-certs";
    process.env["DOCKER_API_VERSION"] = "1.47";
    await mkdir(root);
    await mkdir(path.join(root, "specs"));
    await mkdir(path.join(hostileDockerConfig, "contexts", "meta", dockerContextId), { recursive: true });
    await mkdir(path.join(hostileDockerConfig, "contexts", "tls", dockerContextId, "docker"), { recursive: true });
    await writeFile(path.join(hostileDockerConfig, "config.json"), JSON.stringify({
      currentContext: dockerContext,
      proxies: {
        default: {
          httpProxy: "http://omega-user:omega-proxy-secret@proxy.invalid:8080",
          httpsProxy: "https://omega-user:omega-proxy-secret@proxy.invalid:8443",
          noProxy: "omega-no-proxy-secret"
        }
      },
      auths: { "registry.invalid": { auth: "omega-registry-secret" } }
    }), "utf8");
    await writeFile(
      path.join(hostileDockerConfig, "contexts", "meta", dockerContextId, "meta.json"),
      JSON.stringify({
        Name: dockerContext,
        Metadata: { hostile: "must-not-copy" },
        Endpoints: { docker: { Host: "unix:///tmp/omega-test-docker.sock", SkipTLSVerify: false } }
      }),
      "utf8"
    );
    await writeFile(
      path.join(hostileDockerConfig, "contexts", "tls", dockerContextId, "docker", "ca.pem"),
      "transport-ca-only",
      "utf8"
    );
    const sandbox = new DockerSandbox({
      mode: "docker",
      image: "unused:test",
      root,
      inheritEnv: true,
      env: { OMEGA_SANDBOX_POLICY_ENV: "policy-value" },
      secretEnv: ["OMEGA_SANDBOX_POLICY_SECRET"]
    });
    let capturedRunArgs: string[] | undefined;
    let capturedDockerCliEnv: Record<string, string> | undefined;
    let capturedDockerCliConfig: unknown;
    let capturedDockerContextMetadata: unknown;
    let capturedDockerContextCa: string | undefined;
    let isolatedDockerConfigRoot: string | undefined;
    let imageInspectionCalls = 0;
    let verifierContainer: FakeDockerContainer | undefined;
    let verifierContainerExists = true;
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = command.args ?? [];
      dockerCalls.push([...args]);
      if (isVerifierImageEnvInspect(args)) {
        capturedDockerCliEnv = {
          ...((this as unknown as { policy: { env?: Record<string, string> } }).policy.env ?? {})
        };
        isolatedDockerConfigRoot = capturedDockerCliEnv["DOCKER_CONFIG"];
        capturedDockerCliConfig = JSON.parse(
          await readFile(path.join(isolatedDockerConfigRoot!, "config.json"), "utf8")
        ) as unknown;
        capturedDockerContextMetadata = JSON.parse(
          await readFile(
            path.join(isolatedDockerConfigRoot!, "contexts", "meta", dockerContextId, "meta.json"),
            "utf8"
          )
        ) as unknown;
        capturedDockerContextCa = await readFile(
          path.join(isolatedDockerConfigRoot!, "contexts", "tls", dockerContextId, "docker", "ca.pem"),
          "utf8"
        );
        imageInspectionCalls += 1;
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        capturedRunArgs = [...args];
        verifierContainer = fakeContainerFromRunArgs(args, "verifier-env-run");
        return fakeCreateResult(verifierContainer);
      }
      if (isContainerIdentityInspect(args)) {
        return verifierContainerExists
          ? fakeIdentityInspection(verifierContainer!, { Running: false, Paused: false })
          : fakeAbsentInspection();
      }
      if (args[0] === "rm") verifierContainerExists = false;
      if (args[0] === "container" && args[1] === "ls") {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        process.env["DOCKER_HOST"] = "unix:///tmp/redirected-after-attempt.sock";
        process.env["DOCKER_CONTEXT"] = "redirected-after-attempt";
        process.env["DOCKER_CONFIG"] = path.join(outer, "redirected-after-attempt-config");
        expect(attempt.workspaceRoot).toBe("/app");
        await attempt.sandbox.run({
          command: "sh",
          args: ["-c", "pwd"],
          cwd: "specs"
        });
      } finally {
        await attempt.dispose();
      }

      expect(capturedRunArgs).toBeDefined();
      expect(imageInspectionCalls).toBe(1);
      expect(capturedDockerCliEnv).toEqual({
        HOME: process.env["HOME"],
        PATH: executedVerifierDockerCliPath,
        TMPDIR: "/tmp",
        TMP: "/tmp",
        TEMP: "/tmp",
        DOCKER_HOST: "unix:///tmp/omega-test-docker.sock",
        DOCKER_CONTEXT: dockerContext,
        DOCKER_TLS: "1",
        DOCKER_TLS_VERIFY: "1",
        DOCKER_CERT_PATH: "/tmp/omega-test-docker-certs",
        DOCKER_API_VERSION: "1.47",
        DOCKER_CONFIG: isolatedDockerConfigRoot
      });
      expect(isolatedDockerConfigRoot).toBeDefined();
      expect(path.resolve(isolatedDockerConfigRoot!)).not.toBe(path.resolve(hostileDockerConfig));
      expect(capturedDockerCliConfig).toEqual({ currentContext: dockerContext });
      expect(capturedDockerContextMetadata).toEqual({
        Name: dockerContext,
        Metadata: {},
        Endpoints: {
          docker: { Host: "unix:///tmp/omega-test-docker.sock", SkipTLSVerify: false }
        }
      });
      expect(capturedDockerContextCa).toBe("transport-ca-only");
      expect(existsSync(isolatedDockerConfigRoot!)).toBe(false);
      expect(dockerCalls[0]).toEqual([
        "image", "inspect", "--format", "{{json .Config.Env}}", "unused:test"
      ]);
      expect(dockerCalls.findIndex(isVerifierImageEnvInspect)).toBeLessThan(
        dockerCalls.findIndex(isDockerCreate)
      );
      const args = capturedRunArgs!;
      const envArgs = args.flatMap((arg, index) => arg === "--env" ? [args[index + 1] ?? ""] : []);
      expect(envArgs).toEqual([
        "HOME=",
        "LANG=",
        "OMEGA_IMAGE_SECRET=",
        "PATH=",
        `PATH=${executedVerifierSafePath}`,
        "HOME=/tmp"
      ]);
      expect(envArgs).not.toContain("OMEGA_SANDBOX_HOST_CREDENTIAL");
      expect(envArgs).not.toContain("OMEGA_SANDBOX_POLICY_SECRET");
      expect(envArgs).not.toContain("OMEGA_SANDBOX_POLICY_ENV=policy-value");
      expect(args).not.toContain("OMEGA_IMAGE_SECRET=image-secret-value");
      expect(args).not.toContain("PATH=/image/bin");
      expect(args.join("\0")).not.toContain("omega-test-docker.sock");
      expect(args.join("\0")).not.toContain(dockerContext);
      expect(args.join("\0")).not.toContain(hostileDockerConfig);
      expect(args.join("\0")).not.toContain("omega-proxy-secret");
      expect(args.join("\0")).not.toContain("omega-registry-secret");
      const volumeIndex = args.indexOf("-v");
      expect(args[volumeIndex + 1]).toMatch(/:\/app$/);
      expect(args[volumeIndex + 1]).not.toContain(path.resolve(root));
      const workdirIndex = args.indexOf("-w");
      expect(args[workdirIndex + 1]).toBe("/app/specs");
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      if (previousHostCredential === undefined) delete process.env["OMEGA_SANDBOX_HOST_CREDENTIAL"];
      else process.env["OMEGA_SANDBOX_HOST_CREDENTIAL"] = previousHostCredential;
      if (previousPolicySecret === undefined) delete process.env["OMEGA_SANDBOX_POLICY_SECRET"];
      else process.env["OMEGA_SANDBOX_POLICY_SECRET"] = previousPolicySecret;
      if (previousDockerHost === undefined) delete process.env["DOCKER_HOST"];
      else process.env["DOCKER_HOST"] = previousDockerHost;
      if (previousDockerContext === undefined) delete process.env["DOCKER_CONTEXT"];
      else process.env["DOCKER_CONTEXT"] = previousDockerContext;
      if (previousDockerConfig === undefined) delete process.env["DOCKER_CONFIG"];
      else process.env["DOCKER_CONFIG"] = previousDockerConfig;
      if (previousDockerTls === undefined) delete process.env["DOCKER_TLS"];
      else process.env["DOCKER_TLS"] = previousDockerTls;
      if (previousDockerTlsVerify === undefined) delete process.env["DOCKER_TLS_VERIFY"];
      else process.env["DOCKER_TLS_VERIFY"] = previousDockerTlsVerify;
      if (previousDockerCertPath === undefined) delete process.env["DOCKER_CERT_PATH"];
      else process.env["DOCKER_CERT_PATH"] = previousDockerCertPath;
      if (previousDockerApiVersion === undefined) delete process.env["DOCKER_API_VERSION"];
      else process.env["DOCKER_API_VERSION"] = previousDockerApiVersion;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("force-removes and absence-checks named verifier containers after cancellation", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-cancel-run-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    let verifierContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        verifierContainer = fakeContainerFromRunArgs(args, "cancelled-verifier-id");
        containerPresent = true;
        return fakeCreateResult(verifierContainer);
      }
      if (isDockerStart(args)) {
        return { exitCode: 130, stdout: "", stderr: "Command cancelled.", timedOut: false, timeoutMs: 60_000, cancelled: true };
      }
      if (isContainerIdentityInspect(args)) {
        if (!containerPresent) {
          return fakeAbsentInspection();
        }
        return fakeIdentityInspection(verifierContainer!, { Running: true, Paused: false });
      }
      if (args[0] === "rm") {
        containerPresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: containerPresent ? `${verifierContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        const result = await attempt.sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
        expect(result.cancelled).toBe(true);
      } finally {
        await attempt.dispose();
      }

      const runArgs = dockerCalls.find(isDockerCreate)!;
      const nameIndex = runArgs.indexOf("--name");
      const containerName = runArgs[nameIndex + 1]!;
      expect(containerName).toMatch(/^omega-executed-verifier-[a-f0-9]{32}$/);
      expect(runArgs).toContain("com.futureagi.omega.executed-verifier=true");
      expect(runArgs).toContainEqual(expect.stringMatching(
        /^com\.futureagi\.omega\.executed-verifier-attempt=[a-f0-9]{32}$/
      ));
      expect(runArgs).toContain(`com.futureagi.omega.executed-verifier-container=${containerName.slice(-32)}`);
      expect(dockerCalls).toContainEqual(["rm", "-f", "-v", verifierContainer!.id]);
      const identityInspections = dockerCalls.filter(isContainerIdentityInspect);
      expect(identityInspections.length).toBeGreaterThanOrEqual(3);
      expect(identityInspections.every((args) => args.at(-1) === verifierContainer!.id)).toBe(true);
      expect(dockerCalls.some((args) => args[0] === "container" && args[1] === "ls")).toBe(false);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("projects verifier ownership labels out of Docker image metadata", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-label-projection-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    let verifierContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let workspaceSource = "";
    let workspaceTarget = "";
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        verifierContainer = fakeContainerFromRunArgs(args, "verifier-label-projection");
        containerPresent = true;
        const mountIndex = args.indexOf("-v");
        const mount = args[mountIndex + 1] ?? "";
        const separator = mount.lastIndexOf(":");
        workspaceSource = mount.slice(0, separator);
        workspaceTarget = mount.slice(separator + 1);
        return fakeCreateResult(verifierContainer);
      }
      if (isExecutedVerifierProvenanceInspect(args)) {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            verifierContainer!.id,
            {
              ...verifierContainer!.labels,
              "org.opencontainers.image.omega.model-sandbox.dockerfile-sha256": "f".repeat(64),
              "org.opencontainers.image.omega.model-sandbox.platform": "linux/amd64"
            },
            `sha256:${"a".repeat(64)}`,
            [{ Type: "bind", Source: workspaceSource, Destination: workspaceTarget, RW: true }]
          ]),
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      if (isContainerIdentityInspect(args)) {
        return containerPresent
          ? fakeIdentityInspection(verifierContainer!, { Running: false, Paused: false })
          : fakeAbsentInspection();
      }
      if (args[0] === "rm") {
        containerPresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .resolves.toMatchObject({ exitCode: 0, timedOut: false });
      await attempt.dispose();

      const observed = getObservedDockerExecutedVerificationAttempt(attempt);
      expect(observed?.containers).toHaveLength(1);
      expect(observed?.containers[0]?.labels).toEqual({
        "com.futureagi.omega.executed-verifier": "true",
        "com.futureagi.omega.executed-verifier-attempt": observed?.attemptNonce,
        "com.futureagi.omega.executed-verifier-container": expect.stringMatching(/^[a-f0-9]{32}$/)
      });
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("does not remove a same-name verifier container after the validated immutable ID disappears", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-foreign-owner-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    let expectedContainer: FakeDockerContainer | undefined;
    let foreignContainer: FakeDockerContainer | undefined;
    let foreignPresent = true;
    let foreignActive = false;
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        expectedContainer = fakeContainerFromRunArgs(args, "expected-verifier-id");
        foreignContainer = {
          ...expectedContainer,
          id: createHash("sha256").update("foreign-verifier-id").digest("hex"),
          labels: {
            ...expectedContainer.labels,
            "com.futureagi.omega.executed-verifier-attempt": "foreign"
          }
        };
        return fakeCreateResult(expectedContainer);
      }
      if (isDockerStart(args)) {
        foreignActive = true;
        return {
          exitCode: 130,
          stdout: "",
          stderr: "Command cancelled.",
          timedOut: false,
          timeoutMs: 60_000,
          cancelled: true
        };
      }
      if (isContainerIdentityInspect(args)) {
        if (!foreignPresent) {
          return fakeAbsentInspection();
        }
        if (foreignActive && args.at(-1) === expectedContainer!.id) return fakeAbsentInspection();
        return fakeIdentityInspection(
          foreignActive ? foreignContainer! : expectedContainer!,
          { Running: foreignActive, Paused: false }
        );
      }
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: foreignPresent ? `${foreignContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .resolves.toMatchObject({ cancelled: true });
      expect(dockerCalls.filter((args) => args[0] === "rm"))
        .toEqual([["rm", "-f", "-v", expectedContainer!.id]]);
      expect(dockerCalls.some((args) => args[0] === "rm" && args[3] === foreignContainer!.id)).toBe(false);
      foreignPresent = false;
      await attempt.dispose();
      expect(dockerCalls.filter((args) => args[0] === "rm")).toHaveLength(1);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("removes a verifier container and anonymous volume that appear late after ambiguous create cancellation", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-late-container-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    let verifierContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let anonymousVolumePresent = false;
    let absencePolls = 0;
    let lateContainerAppeared = false;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        verifierContainer = fakeContainerFromRunArgs(args, "late-verifier-id");
        return {
          exitCode: 130,
          stdout: "",
          stderr: "create cancelled after dispatch",
          timedOut: false,
          timeoutMs: 60_000,
          cancelled: true
        };
      }
      if (args[0] === "rm") {
        containerPresent = false;
        anonymousVolumePresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (isContainerIdentityInspect(args)) {
        absencePolls += 1;
        if (absencePolls === 5) {
          lateContainerAppeared = true;
          containerPresent = true;
          anonymousVolumePresent = true;
        }
        if (!containerPresent) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(verifierContainer!, { Running: true, Paused: false });
      }
      if (args[0] === "container" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: containerPresent ? `${verifierContainer!.id}\n` : "",
          stderr: "",
          timedOut: false,
          timeoutMs: 5_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        const result = await attempt.sandbox.run({ command: "sh", args: ["-c", "sleep 60"] });
        expect(result).toMatchObject({ exitCode: 130, cancelled: true });
      } finally {
        await attempt.dispose();
      }

      expect(lateContainerAppeared).toBe(true);
      expect(containerPresent).toBe(false);
      expect(anonymousVolumePresent).toBe(false);
      expect(absencePolls).toBe(30);
      const removals = dockerCalls.filter((args) => args[0] === "rm");
      expect(removals).toEqual([["rm", "-f", "-v", verifierContainer!.id]]);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("fails closed and reaps the reserved container name when image inspection fails", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-inspect-failure-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "missing:test", root });
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isVerifierImageEnvInspect(args)) {
        return {
          exitCode: 1,
          stdout: verifierImageConfigEnv,
          stderr: "image inspect failed",
          timedOut: false,
          timeoutMs: 60_000
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        const execution = attempt.sandbox.run({ command: "sh", args: ["-c", "true"] });
        await expect(execution).rejects.toThrow(
          "Unable to inspect executed verifier image environment; verifier execution was refused"
        );
        const failure = await execution.catch((error: unknown) => error);
        expect(String(failure)).not.toContain("image-secret-value");
      } finally {
        await attempt.dispose();
      }

      expect(dockerCalls.some(isDockerCreate)).toBe(false);
      expect(dockerCalls.some((args) => args[0] === "rm")).toBe(false);
      expect(dockerCalls.some(isContainerIdentityInspect)).toBe(true);
      expect(dockerCalls.some((args) => args[0] === "container" && args[1] === "ls")).toBe(true);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("fails closed and cleans up when image Config.Env cannot be scrubbed", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-scrub-failure-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "malformed:test", root });
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: JSON.stringify(["MALFORMED"]), stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] })).rejects.toThrow(
          "Unable to scrub executed verifier image environment; verifier execution was refused"
        );
      } finally {
        await attempt.dispose();
      }
      expect(dockerCalls.some(isDockerCreate)).toBe(false);
      expect(dockerCalls.some((args) => args[0] === "rm")).toBe(false);
      expect(dockerCalls.some((args) => args[0] === "container" && args[1] === "ls")).toBe(true);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("sanitizes inspection cancellation and reaps before returning it", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-inspect-cancel-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const dockerCalls: string[][] = [];
    let inspectionSawAbortedSignal = false;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isVerifierImageEnvInspect(args)) {
        inspectionSawAbortedSignal = command.signal?.aborted === true;
        return {
          exitCode: 130,
          stdout: verifierImageConfigEnv,
          stderr: "cancelled with partial inspect output",
          timedOut: false,
          timeoutMs: 60_000,
          cancelled: true
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        const controller = new AbortController();
        controller.abort(new Error("cancel image inspection"));
        const result = await attempt.sandbox.run({ command: "sh", signal: controller.signal });
        expect(result).toMatchObject({ exitCode: 130, stdout: "", cancelled: true, timedOut: false });
        expect(result.stderr).toBe("Executed verifier image environment inspection cancelled.");
        expect(result.stderr).not.toContain("image-secret-value");
      } finally {
        await attempt.dispose();
      }
      expect(inspectionSawAbortedSignal).toBe(true);
      expect(dockerCalls.some(isDockerCreate)).toBe(false);
      expect(dockerCalls.some((args) => args[0] === "rm")).toBe(false);
      expect(dockerCalls.some((args) => args[0] === "container" && args[1] === "ls")).toBe(true);
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("narrows a network-enabled solver policy to network none for executed verification", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-network-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, network: "bridge" });
    let capturedRunArgs: string[] | undefined;
    let verifierContainer: FakeDockerContainer | undefined;
    let containerPresent = true;
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = command.args ?? [];
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        capturedRunArgs = [...args];
        verifierContainer = fakeContainerFromRunArgs(args, "network-narrowing-verifier");
        return fakeCreateResult(verifierContainer);
      }
      if (isContainerIdentityInspect(args)) {
        return containerPresent
          ? fakeIdentityInspection(verifierContainer!, { Running: false, Paused: false })
          : fakeAbsentInspection();
      }
      if (args[0] === "rm") containerPresent = false;
      if (args[0] === "container" && args[1] === "ls") {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      try {
        await attempt.sandbox.run({ command: "sh", args: ["-c", "true"] });
      } finally {
        await attempt.dispose();
      }
      const networkIndex = capturedRunArgs!.indexOf("--network");
      expect(networkIndex).toBeGreaterThan(-1);
      expect(capturedRunArgs![networkIndex + 1]).toBe("none");
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  });

  it("leases verifier file operations through disposal and prevents workspace resurrection", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-file-dispose-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    await writeFile(path.join(root, "marker.txt"), "source", "utf8");
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    const attempt = await sandbox.beginExecutedVerificationAttempt();
    const verifierWorkspace = (attempt.sandbox as unknown as { policy: { root: string } }).policy.root;
    const attemptRoot = path.dirname(verifierWorkspace);
    const originalWriteFile = LocalSandbox.prototype.writeFile;
    let releaseHeldWrite!: () => void;
    const heldWriteRelease = new Promise<void>((resolve) => { releaseHeldWrite = resolve; });
    let reportWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => { reportWriteStarted = resolve; });
    LocalSandbox.prototype.writeFile = async function (this: LocalSandbox, filePath, content) {
      const localRoot = (this as unknown as { policy: { root: string } }).policy.root;
      if (path.resolve(localRoot) === path.resolve(verifierWorkspace) && filePath === "held/result.txt") {
        reportWriteStarted();
        await heldWriteRelease;
      }
      return originalWriteFile.call(this, filePath, content);
    };

    let heldWrite: Promise<void> | undefined;
    let disposal: Promise<void> | undefined;
    try {
      heldWrite = attempt.sandbox.writeFile("held/result.txt", "complete");
      await writeStarted;
      let disposalSettled = false;
      disposal = attempt.dispose();
      void disposal.then(
        () => { disposalSettled = true; },
        () => { disposalSettled = true; }
      );

      await expect(attempt.sandbox.readFile("marker.txt"))
        .rejects.toThrow("disposal is in progress");
      await expect(attempt.sandbox.writeFile("late/result.txt", "must-not-exist"))
        .rejects.toThrow("disposal is in progress");
      await expect(attempt.sandbox.listFiles("."))
        .rejects.toThrow("disposal is in progress");
      await expect(attempt.sandbox.deleteFile!("marker.txt"))
        .rejects.toThrow("disposal is in progress");
      await expect(attempt.sandbox.beginExecutedVerificationAttempt!())
        .rejects.toThrow("disposal is in progress");
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(disposalSettled).toBe(false);
      expect(existsSync(attemptRoot)).toBe(true);

      releaseHeldWrite();
      await heldWrite;
      await disposal;
      expect(existsSync(attemptRoot)).toBe(false);

      await expect(attempt.sandbox.readFile("marker.txt")).rejects.toThrow("attempt is disposed");
      await expect(attempt.sandbox.writeFile("resurrected/result.txt", "must-not-exist"))
        .rejects.toThrow("attempt is disposed");
      await expect(attempt.sandbox.listFiles(".")).rejects.toThrow("attempt is disposed");
      await expect(attempt.sandbox.deleteFile!("marker.txt")).rejects.toThrow("attempt is disposed");
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(existsSync(attemptRoot)).toBe(false);
    } finally {
      releaseHeldWrite();
      await heldWrite?.catch(() => undefined);
      await disposal?.catch(() => undefined);
      await attempt.dispose().catch(() => undefined);
      LocalSandbox.prototype.writeFile = originalWriteFile;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("closes the verifier run gate before disposal and waits for in-flight cleanup", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-dispose-gate-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    type SandboxResult = Awaited<ReturnType<LocalSandbox["run"]>>;
    let finishVerifierRun: ((result: SandboxResult) => void) | undefined;
    let reportVerifierStarted!: () => void;
    const verifierStarted = new Promise<void>((resolve) => { reportVerifierStarted = resolve; });
    let verifierContainer: FakeDockerContainer | undefined;
    let containerPresent = false;
    let imageInspections = 0;
    const dockerCalls: string[][] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = [...(command.args ?? [])];
      dockerCalls.push(args);
      if (isVerifierImageEnvInspect(args)) {
        imageInspections += 1;
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        verifierContainer = fakeContainerFromRunArgs(args, "in-flight-verifier-id");
        containerPresent = true;
        return fakeCreateResult(verifierContainer);
      }
      if (isDockerStart(args)) {
        reportVerifierStarted();
        return new Promise<SandboxResult>((resolve) => { finishVerifierRun = resolve; });
      }
      if (isContainerIdentityInspect(args)) {
        if (!containerPresent) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(verifierContainer!, { Running: true, Paused: false });
      }
      if (args[0] === "rm") {
        containerPresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      if (args[0] === "container" && args[1] === "ls") {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
    };

    let execution: ReturnType<DockerSandbox["run"]> | undefined;
    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      execution = attempt.sandbox.run({ command: "sh", args: ["-c", "true"], timeoutMs: 0 });
      await verifierStarted;
      let disposalSettled = false;
      const disposal = attempt.dispose();
      void disposal.then(
        () => { disposalSettled = true; },
        () => { disposalSettled = true; }
      );
      expect(attempt.dispose()).toBe(disposal);
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("disposal is in progress");
      expect(imageInspections).toBe(1);
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(disposalSettled).toBe(false);
      await expect(attempt.sandbox.listFiles("."))
        .rejects.toThrow("disposal is in progress");

      finishVerifierRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 0 });
      expect(await execution).toMatchObject({ exitCode: 0, timedOut: false, timeoutMs: 0 });
      await disposal;
      expect(containerPresent).toBe(false);
      expect(dockerCalls).toContainEqual(["rm", "-f", "-v", verifierContainer!.id]);
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("attempt is disposed");
      expect(imageInspections).toBe(1);
    } finally {
      finishVerifierRun?.({ exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 0 });
      if (execution !== undefined) await execution.catch(() => undefined);
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 10_000);

  it("surfaces verifier cleanup failures when forced removal cannot prove container absence", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-cleanup-failure-"));
    const root = path.join(outer, "source");
    await mkdir(root);
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root });
    let forceRemovalCalls = 0;
    let identityInspections = 0;
    let cleanupShouldFail = true;
    let containerPresent = false;
    let containerStarted = false;
    let verifierContainer: FakeDockerContainer | undefined;
    const removalArgs: string[][] = [];
    const cleanupCliRoots: string[] = [];
    const cleanupConfigsPresent: boolean[] = [];
    const originalLocalSandboxRun = LocalSandbox.prototype.run;
    LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
      if (!isDefaultDockerExecutable(command.command)) return originalLocalSandboxRun.call(this, command);
      const args = command.args ?? [];
      if (isVerifierImageEnvInspect(args)) {
        return { exitCode: 0, stdout: verifierImageConfigEnv, stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isDockerCreate(args)) {
        verifierContainer = fakeContainerFromRunArgs(args, "cleanup-failure-verifier-id");
        containerPresent = true;
        return fakeCreateResult(verifierContainer);
      }
      if (isDockerStart(args)) {
        containerStarted = true;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
      }
      if (isContainerIdentityInspect(args)) {
        identityInspections += 1;
        if (cleanupShouldFail && forceRemovalCalls > 0) {
          return { exitCode: 0, stdout: "malformed", stderr: "", timedOut: false, timeoutMs: 5_000 };
        }
        if (!containerPresent) {
          return { exitCode: 1, stdout: "", stderr: "no such container", timedOut: false, timeoutMs: 5_000 };
        }
        return fakeIdentityInspection(verifierContainer!, { Running: containerStarted, Paused: false });
      }
      if (args[0] === "rm") {
        forceRemovalCalls += 1;
        removalArgs.push([...args]);
        const localPolicy = (this as unknown as {
          policy: { root: string; env?: Record<string, string> };
        }).policy;
        cleanupCliRoots.push(localPolicy.root);
        cleanupConfigsPresent.push(existsSync(localPolicy.env!["DOCKER_CONFIG"]!));
        if (cleanupShouldFail) {
          return { exitCode: 1, stdout: "", stderr: "remove failed", timedOut: false, timeoutMs: 5_000 };
        }
        containerPresent = false;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 5_000 };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: 60_000 };
    };

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt();
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("remains after retryable forced removal");
      await expect(attempt.dispose()).rejects.toThrow("Unable to dispose executed verifier attempt");
      expect(forceRemovalCalls).toBe(6);
      expect(identityInspections).toBeGreaterThanOrEqual(8);
      const dockerCallsBeforeClosedRun = identityInspections;
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("disposal is in progress");
      expect(identityInspections).toBe(dockerCallsBeforeClosedRun);
      await expect(attempt.sandbox.readFile("."))
        .rejects.toThrow("disposal is in progress");

      cleanupShouldFail = false;
      const firstRetry = attempt.dispose();
      const concurrentRetry = attempt.dispose();
      expect(concurrentRetry).toBe(firstRetry);
      await Promise.all([firstRetry, concurrentRetry]);
      expect(forceRemovalCalls).toBe(7);
      expect(identityInspections).toBeGreaterThan(dockerCallsBeforeClosedRun);
      const inspectionsAfterSuccessfulRetry = identityInspections;
      expect(removalArgs).toHaveLength(7);
      expect(removalArgs.every((args) => args[0] === "rm" && args[1] === "-f" && args[2] === "-v")).toBe(true);
      expect(removalArgs.every((args) => args[3] === verifierContainer!.id)).toBe(true);
      expect(cleanupCliRoots).toHaveLength(7);
      expect(cleanupConfigsPresent).toEqual(Array.from({ length: 7 }, () => true));
      expect(cleanupCliRoots.every((rootPath) => existsSync(rootPath))).toBe(false);

      await attempt.dispose();
      expect(forceRemovalCalls).toBe(7);
      expect(identityInspections).toBe(inspectionsAfterSuccessfulRetry);
      await expect(attempt.sandbox.run({ command: "sh", args: ["-c", "true"] }))
        .rejects.toThrow("attempt is disposed");
    } finally {
      LocalSandbox.prototype.run = originalLocalSandboxRun;
      await rm(outer, { recursive: true, force: true });
    }
  }, 15_000);

  it("live Docker verifier scrubs image ENV and executes with network none (opt-in)", async (ctx) => {
    if (!dockerAvailable) {
      requireLiveDocker();
      ctx.skip();
      return;
    }
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execDocker = promisify(execFile);
    const liveFixtureRoot = path.join(findTestRepositoryRoot(process.cwd()), ".omega", "tmp", "sandbox-tests");
    await mkdir(liveFixtureRoot, { recursive: true });
    const root = await mkdtemp(path.join(liveFixtureRoot, "docker-live-"));
    const hostileDockerConfig = await mkdtemp(path.join(liveFixtureRoot, "docker-hostile-config-"));
    const executedVerifierTempRoot = path.join(findTestRepositoryRoot(process.cwd()), ".omega", "tmp", "executed-verifier");
    const verifierImage = `omega-sandbox-verifier-env:${process.pid}`;
    const previousDockerConfig = process.env["DOCKER_CONFIG"];
    let verifierImageBuilt = false;
    let hostileDockerConfigActive = false;
    let liveSourceContainerName = "";
    let liveSourceExecution: ReturnType<DockerSandbox["run"]> | undefined;
    const unitPathBeforeLive = process.env["PATH"];
    if (originalDockerPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalDockerPath;
    try {
      const sandbox = new DockerSandbox({
        mode: "docker",
        image: "alpine:3.19",
        root,
        network: "none",
        inheritEnv: false,
        commandAllowlist: ["sh"]
      });
      const result = await sandbox.run({ command: "sh", args: ["-c", "echo live-ok"] });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("live-ok");

      const dockerfile = path.join(root, "Dockerfile.verifier-env");
      await writeFile(
        dockerfile,
        "FROM alpine:3.19\nENV OMEGA_IMAGE_SECRET=image-only-secret\nVOLUME /verifier-anon\n",
        "utf8"
      );
      await execDocker("docker", ["build", "--quiet", "--tag", verifierImage, "--file", dockerfile, root], {
        timeout: 120_000
      });
      verifierImageBuilt = true;

      const { stdout: currentContextOutput } = await execDocker("docker", ["context", "show"], { timeout: 10_000 });
      const currentContext = currentContextOutput.trim();
      expect(currentContext).not.toBe("");
      const sourceDockerConfig = previousDockerConfig !== undefined
        ? path.resolve(previousDockerConfig)
        : path.join(process.env["HOME"]!, ".docker");
      await cp(
        path.join(sourceDockerConfig, "contexts"),
        path.join(hostileDockerConfig, "contexts"),
        { recursive: true }
      ).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      await writeFile(path.join(hostileDockerConfig, "config.json"), JSON.stringify({
        currentContext,
        proxies: {
          default: {
            httpProxy: "http://omega-user:omega-live-proxy-secret@proxy.invalid:8080",
            httpsProxy: "https://omega-user:omega-live-proxy-secret@proxy.invalid:8443",
            noProxy: "omega-live-no-proxy-secret",
            allProxy: "socks5://omega-user:omega-live-proxy-secret@proxy.invalid:1080"
          }
        },
        auths: { "registry.invalid": { auth: "omega-live-registry-secret" } }
      }), "utf8");
      process.env["DOCKER_CONFIG"] = hostileDockerConfig;
      hostileDockerConfigActive = true;

      await writeFile(path.join(root, "source.txt"), "source", "utf8");
      await mkdir(path.join(root, "private"));
      await mkdir(path.join(root, "harness"));
      await mkdir(path.join(root, "visible"));
      await writeFile(path.join(root, "private", "secret.txt"), "omega-live-forbidden-secret", "utf8");
      await writeFile(path.join(root, "harness", "check.txt"), "omega-live-trusted-check", "utf8");
      await writeFile(path.join(root, "visible", "public.txt"), "public", "utf8");
      await symlink("private/../private/secret.txt", path.join(root, "live-secret-alias"));
      await symlink("/app/visible/../private/secret.txt", path.join(root, "live-app-secret-alias"));
      const snapshotLoadRoot = path.join(root, "snapshot-load");
      await mkdir(snapshotLoadRoot);
      const snapshotPayload = Buffer.alloc(1_024, 0x61);
      for (let offset = 0; offset < 2_500; offset += 100) {
        await Promise.all(Array.from({ length: 100 }, (_entry, index) =>
          writeFile(path.join(snapshotLoadRoot, `entry-${offset + index}.bin`), snapshotPayload)
        ));
      }
      const verifierSource = new DockerSandbox({
        mode: "docker",
        image: verifierImage,
        root,
        network: "bridge",
        inheritEnv: false,
        env: { OMEGA_POLICY_SECRET: "must-not-cross" },
        // No commandAllowlist: the probes read operands at run time (`test -z "${HTTP_PROXY}…"`, `cat "$p"`), which an allowlist refuses first.
        antiLeak: {
          forbiddenPaths: ["visible/../private"],
          readOnlyPaths: ["harness/./check.txt"]
        }
      });
      let reportSourceReady!: () => void;
      const sourceReady = new Promise<void>((resolve) => { reportSourceReady = resolve; });
      const sourceExecution = verifierSource.run({
        command: "sh",
        args: [
          "-c",
          'test -z "${HTTP_PROXY}${http_proxy}${HTTPS_PROXY}${https_proxy}${NO_PROXY}${no_proxy}' +
            '${ALL_PROXY}${all_proxy}" && printf \'source-ready\\n\'; ' +
            "while [ ! -f release-source ]; do sleep 0.1; done"
        ],
        timeoutMs: 30_000,
        onStdoutChunk: (chunk) => {
          if (chunk.includes("source-ready")) reportSourceReady();
        }
      });
      liveSourceExecution = sourceExecution;
      let rejectSourceReady!: (error: Error) => void;
      const sourceReadyFailure = new Promise<never>((_resolve, reject) => { rejectSourceReady = reject; });
      const sourceReadyTimeout = setTimeout(
        () => rejectSourceReady(new Error("live source container did not start")),
        10_000
      );
      try {
        await Promise.race([sourceReady, sourceReadyFailure]);
      } finally {
        clearTimeout(sourceReadyTimeout);
      }
      const waitForRunningContainers = async (labelFilter: string, timeoutMs = 5_000): Promise<string[]> => {
        // `docker start --attach` can deliver the container's initial stdout chunk before dockerd
        // commits State.Running=true to `docker container ls`; poll briefly for the running entry.
        const deadline = Date.now() + timeoutMs;
        let names: string[] = [];
        while (true) {
          const { stdout } = await execDocker("docker", [
            "container", "ls",
            "--filter", `label=${labelFilter}`,
            "--filter", `ancestor=${verifierImage}`,
            "--format", "{{.Names}}"
          ], { timeout: 10_000 });
          names = stdout.trim().split(/\r?\n/).filter(Boolean);
          if (names.length > 0 || Date.now() >= deadline) return names;
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
      };
      const sourceContainerNames = await waitForRunningContainers("com.futureagi.omega.docker-sandbox");
      expect(sourceContainerNames).toHaveLength(1);
      liveSourceContainerName = sourceContainerNames[0]!;

      const verifierTempEntriesBefore = await readdir(executedVerifierTempRoot).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      });
      let attemptSettled = false;
      const attemptPromise = verifierSource.beginExecutedVerificationAttempt();
      void attemptPromise.then(
        () => { attemptSettled = true; },
        () => { attemptSettled = true; }
      );
      let observedPausedDuringCopy = false;
      for (let observation = 0; observation < 100 && !attemptSettled; observation += 1) {
        const { stdout: pausedOutput } = await execDocker("docker", [
          "container", "inspect", "--format", "{{.State.Paused}}", liveSourceContainerName
        ], { timeout: 10_000 });
        if (pausedOutput.trim() === "true") {
          observedPausedDuringCopy = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      expect(observedPausedDuringCopy).toBe(true);
      expect(attemptSettled).toBe(false);
      const attempt = await attemptPromise;
      try {
        const { stdout: sourcePausedOutput } = await execDocker("docker", [
          "container", "inspect", "--format", "{{.State.Paused}}", liveSourceContainerName
        ], { timeout: 10_000 });
        expect(sourcePausedOutput.trim()).toBe("false");
        await writeFile(path.join(root, "release-source"), "release", "utf8");
        const sourceResult = await sourceExecution;
        liveSourceExecution = undefined;
        expect(sourceResult.exitCode).toBe(0);
        await expect(execDocker("docker", ["container", "inspect", liveSourceContainerName], { timeout: 10_000 }))
          .rejects.toThrow();

        const sourceController = new AbortController();
        let reportCancelledSourceReady!: () => void;
        const cancelledSourceReady = new Promise<void>((resolve) => { reportCancelledSourceReady = resolve; });
        const cancelledSourceExecution = verifierSource.run({
          command: "sh",
          args: ["-c", "printf 'source-cancel-ready\\n'; while :; do sleep 1; done"],
          signal: sourceController.signal,
          timeoutMs: 30_000,
          onStdoutChunk: (chunk) => {
            if (chunk.includes("source-cancel-ready")) reportCancelledSourceReady();
          }
        });
        liveSourceExecution = cancelledSourceExecution;
        let rejectCancelledSourceReady!: (error: Error) => void;
        const cancelledSourceReadyFailure = new Promise<never>((_resolve, reject) => {
          rejectCancelledSourceReady = reject;
        });
        const cancelledSourceReadyTimeout = setTimeout(
          () => rejectCancelledSourceReady(new Error("live cancelled source did not start")),
          10_000
        );
        try {
          await Promise.race([cancelledSourceReady, cancelledSourceReadyFailure]);
        } finally {
          clearTimeout(cancelledSourceReadyTimeout);
        }
        const cancelledSourceNames = await waitForRunningContainers("com.futureagi.omega.docker-sandbox");
        expect(cancelledSourceNames).toHaveLength(1);
        const cancelledSourceName = cancelledSourceNames[0]!;
        liveSourceContainerName = cancelledSourceName;
        const { stdout: sourceVolumeOutput } = await execDocker("docker", [
          "container", "inspect",
          "--format",
          "{{range .Mounts}}{{if eq .Destination \"/verifier-anon\"}}{{.Name}}{{end}}{{end}}",
          cancelledSourceName
        ], { timeout: 10_000 });
        const sourceAnonymousVolumeName = sourceVolumeOutput.trim();
        expect(sourceAnonymousVolumeName).not.toBe("");
        sourceController.abort(new Error("cancel live source"));
        const cancelledSource = await cancelledSourceExecution;
        liveSourceExecution = undefined;
        expect(cancelledSource.cancelled).toBe(true);
        await expect(execDocker("docker", ["container", "inspect", cancelledSourceName], { timeout: 10_000 }))
          .rejects.toThrow();
        await expect(execDocker("docker", ["volume", "inspect", sourceAnonymousVolumeName], { timeout: 10_000 }))
          .rejects.toThrow();

        // The line guard reads a container path at its host place, so every spelling of the forbidden file is
        // refused before a container starts; the recursive read below, which names no path, proves the mask.
        for (const spelling of [
          "/app/private/secret.txt", "/app/live-secret-alias",
          "/app/live-app-secret-alias", "/app/visible/../private/secret.txt"
        ]) {
          await expect(attempt.sandbox.run({ command: "sh", args: ["-c", `cat "${spelling}"`] }))
            .rejects.toThrow("Sandbox anti-leak policy forbids command referencing protected path");
        }
        // A path the guard cannot read (built by a command substitution) still finds nothing: the container masks it.
        const directExfiltration = await attempt.sandbox.run({
          command: "sh",
          args: ["-c", "d=$(printf /app); cat \"$d/private/secret.txt\" \"$d/live-secret-alias\" \"$d/live-app-secret-alias\" 2>/dev/null || true"]
        });
        expect(directExfiltration.stderr).toBe("");
        expect(directExfiltration).toMatchObject({ exitCode: 0, stdout: "" });
        const recursiveExfiltration = await attempt.sandbox.run({
          command: "sh",
          args: ["-c", "grep -R omega-live-forbidden-secret /app 2>/dev/null || true"]
        });
        expect(recursiveExfiltration).toMatchObject({ exitCode: 0, stdout: "" });
        const readOnlyWrite = await attempt.sandbox.run({
          command: "sh",
          args: ["-c", "printf tampered > /app/harness/check.txt"]
        });
        expect(readOnlyWrite.exitCode).not.toBe(0);
        const readOnlyRead = await attempt.sandbox.run({
          command: "sh",
          args: ["-c", "cat /app/harness/check.txt"]
        });
        expect(readOnlyRead).toMatchObject({ exitCode: 0, stdout: "omega-live-trusted-check" });
        expect(await readFile(path.join(root, "harness", "check.txt"), "utf8"))
          .toBe("omega-live-trusted-check");

        const mutated = await attempt.sandbox.run({
          command: "sh",
          args: [
            "-c",
            'test -z "${OMEGA_IMAGE_SECRET}${HTTP_PROXY}${http_proxy}${HTTPS_PROXY}${https_proxy}' +
              '${NO_PROXY}${no_proxy}${ALL_PROXY}${all_proxy}" && ' +
              'printf \'%s|%s\n\' "$PATH" "$HOME" && printf attempt > source.txt'
          ]
        });
        expect(mutated.exitCode).toBe(0);
        expect(mutated.stdout.trim()).toBe(`${executedVerifierSafePath}|/tmp`);
        expect(await attempt.sandbox.readFile("source.txt")).toBe("attempt");
        expect(await readFile(path.join(root, "source.txt"), "utf8")).toBe("source");

        const controller = new AbortController();
        let reportReady!: () => void;
        const ready = new Promise<void>((resolve) => { reportReady = resolve; });
        const cancelledExecution = attempt.sandbox.run({
          command: "sh",
          args: ["-c", "printf 'volume-ready\\n'; while :; do sleep 1; done"],
          signal: controller.signal,
          timeoutMs: 30_000,
          onStdoutChunk: (chunk) => {
            if (chunk.includes("volume-ready")) reportReady();
          }
        });
        let rejectReady!: (error: Error) => void;
        const readyFailure = new Promise<never>((_resolve, reject) => { rejectReady = reject; });
        const readyTimeout = setTimeout(() => rejectReady(new Error("live verifier did not start")), 10_000);
        let anonymousVolumeName = "";
        let liveVerifierContainerName = "";
        let cancelled: Awaited<typeof cancelledExecution>;
        try {
          await Promise.race([ready, readyFailure]);
          const liveContainerNames = await waitForRunningContainers("com.futureagi.omega.executed-verifier=true");
          expect(liveContainerNames).toHaveLength(1);
          liveVerifierContainerName = liveContainerNames[0]!;
          const { stdout: networkModeOutput } = await execDocker("docker", [
            "container", "inspect", "--format", "{{.HostConfig.NetworkMode}}", liveVerifierContainerName
          ], { timeout: 10_000 });
          expect(networkModeOutput.trim()).toBe("none");
          const { stdout: volumeOutput } = await execDocker("docker", [
            "container", "inspect",
            "--format",
            "{{range .Mounts}}{{if eq .Destination \"/verifier-anon\"}}{{.Name}}{{end}}{{end}}",
            liveVerifierContainerName
          ], { timeout: 10_000 });
          anonymousVolumeName = volumeOutput.trim();
          expect(anonymousVolumeName).not.toBe("");
        } finally {
          clearTimeout(readyTimeout);
          controller.abort(new Error("cancel live verifier"));
          cancelled = await cancelledExecution;
        }
        expect(cancelled.cancelled).toBe(true);
        await expect(execDocker("docker", ["container", "inspect", liveVerifierContainerName], { timeout: 10_000 }))
          .rejects.toThrow();
        await expect(execDocker("docker", ["volume", "inspect", anonymousVolumeName], { timeout: 10_000 }))
          .rejects.toThrow();
      } finally {
        await attempt.dispose();
      }
      const verifierTempEntriesAfter = await readdir(executedVerifierTempRoot).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      });
      expect([...verifierTempEntriesAfter].sort()).toEqual([...verifierTempEntriesBefore].sort());
      const { stdout: verifierRemainders } = await execDocker("docker", [
        "container", "ls", "--all",
        "--filter", "label=com.futureagi.omega.executed-verifier=true",
        "--filter", `ancestor=${verifierImage}`,
        "--format", "{{.Names}}"
      ], { timeout: 10_000 });
      expect(verifierRemainders.trim()).toBe("");
    } finally {
      if (hostileDockerConfigActive) {
        if (previousDockerConfig === undefined) delete process.env["DOCKER_CONFIG"];
        else process.env["DOCKER_CONFIG"] = previousDockerConfig;
        hostileDockerConfigActive = false;
      }
      await writeFile(path.join(root, "release-source"), "release", "utf8").catch(() => undefined);
      if (verifierImageBuilt) {
        const { stdout: sourceRemainders } = await execDocker("docker", [
          "container", "ls", "--all",
          "--filter", "label=com.futureagi.omega.docker-sandbox",
          "--filter", `ancestor=${verifierImage}`,
          "--format", "{{.Names}}"
        ], { timeout: 10_000 }).catch(() => ({ stdout: "" }));
        for (const name of sourceRemainders.trim().split(/\r?\n/).filter(Boolean)) {
          await execDocker("docker", ["unpause", name], { timeout: 10_000 }).catch(() => undefined);
          await execDocker("docker", ["rm", "-f", "-v", name], { timeout: 10_000 }).catch(() => undefined);
        }
      }
      await liveSourceExecution?.catch(() => undefined);
      if (verifierImageBuilt) {
        await execDocker("docker", ["image", "rm", "--force", verifierImage], { timeout: 30_000 }).catch(() => undefined);
      }
      await rm(root, { recursive: true, force: true });
      await rm(hostileDockerConfig, { recursive: true, force: true });
      if (unitPathBeforeLive === undefined) delete process.env["PATH"];
      else process.env["PATH"] = unitPathBeforeLive;
    }
  }, 90_000);

  it("live Docker applies the policy's memory and cpus limits inside the container (opt-in)", async (ctx) => {
    if (!dockerAvailable) {
      requireLiveDocker();
      ctx.skip();
      return;
    }
    const liveFixtureRoot = path.join(findTestRepositoryRoot(process.cwd()), ".omega", "tmp", "sandbox-tests");
    await mkdir(liveFixtureRoot, { recursive: true });
    const root = await mkdtemp(path.join(liveFixtureRoot, "docker-limits-"));
    const unitPathBeforeLive = process.env["PATH"];
    if (originalDockerPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalDockerPath;
    try {
      const sandbox = new DockerSandbox({
        mode: "docker",
        image: "alpine:3.19",
        root,
        network: "none",
        inheritEnv: false,
        // No commandAllowlist: the probe's `$(…)` is a line an allowlist refuses before the limits are read.
        memory: "64m",
        cpus: 0.5
      });
      // cgroup v2 first, then v1: the container must see the limits the policy set.
      const result = await sandbox.run({
        command: "sh",
        args: ["-c", "cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes; cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo \"$(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us) $(cat /sys/fs/cgroup/cpu/cpu.cfs_period_us)\""]
      });
      expect(result.exitCode).toBe(0);
      const [memoryLine, cpuLine] = result.stdout.trim().split(/\r?\n/);
      expect(Number(memoryLine)).toBe(64 * 1024 * 1024);
      const [quota, period] = (cpuLine ?? "").split(/\s+/).map(Number);
      expect(quota! / period!).toBeCloseTo(0.5, 5);
    } finally {
      await rm(root, { recursive: true, force: true });
      if (unitPathBeforeLive === undefined) delete process.env["PATH"];
      else process.env["PATH"] = unitPathBeforeLive;
    }
  }, 90_000);

  it("live Docker refuses a shell line that names a forbidden path or that commandApproval denies, and still runs a clean one (opt-in)", async (ctx) => {
    if (!dockerAvailable) {
      requireLiveDocker();
      ctx.skip();
      return;
    }
    const liveFixtureRoot = path.join(findTestRepositoryRoot(process.cwd()), ".omega", "tmp", "sandbox-tests");
    await mkdir(liveFixtureRoot, { recursive: true });
    const root = await mkdtemp(path.join(liveFixtureRoot, "docker-guards-"));
    const unitPathBeforeLive = process.env["PATH"];
    if (originalDockerPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalDockerPath;
    try {
      await writeFile(path.join(root, "secret.txt"), "TOPSECRET");
      await writeFile(path.join(root, "ok.txt"), "hello");
      const violations: unknown[] = [];
      // The allowlist names every program the probes start, so each probe reaches the refusal it is about.
      const base = { mode: "docker" as const, image: "alpine:3.19", root, network: "none" as const, inheritEnv: false, commandAllowlist: ["sh", "cat", "rm"] };
      const leak = new DockerSandbox({ ...base, antiLeak: { forbiddenPaths: ["secret.txt"], onViolation: (v) => violations.push(v) } });
      await expect(leak.run({ command: "sh", args: ["-c", "cat secret.txt"] })).rejects.toThrow("anti-leak policy forbids command referencing protected path: secret.txt");
      expect(violations).toHaveLength(1);
      expect((await leak.run({ command: "sh", args: ["-c", "cat ok.txt"] })).stdout).toBe("hello");
      const approval = new DockerSandbox({ ...base, commandApproval: { deny: ["rm"], defaultDecision: "allowed" } });
      await expect(approval.run({ command: "sh", args: ["-c", "rm -rf /"] })).rejects.toThrow("Sandbox command-approval denied");
      expect((await approval.run({ command: "sh", args: ["-c", "echo fine"] })).stdout.trim()).toBe("fine");
    } finally {
      await rm(root, { recursive: true, force: true });
      if (unitPathBeforeLive === undefined) delete process.env["PATH"];
      else process.env["PATH"] = unitPathBeforeLive;
    }
  }, 90_000);

  /** The first `docker` on the PATH this test process started with, as found there (maybe a symlink). */
  const dockerOnOriginalPath = (): string | undefined => (originalDockerPath ?? "")
    .split(path.delimiter)
    .filter((entry) => entry.trim() !== "")
    .map((entry) => path.join(entry, process.platform === "win32" ? "docker.exe" : "docker"))
    .find((candidate) => existsSync(candidate));

  it("live Docker runs commands through a symlinked docker CLI, resolved to its real file (opt-in)", async (ctx) => {
    if (!dockerAvailable) {
      requireLiveDocker();
      ctx.skip();
      return;
    }
    const docker = dockerOnOriginalPath();
    expect(docker, "docker is on the PATH because `docker info` answered").toBeDefined();
    const liveFixtureRoot = path.join(findTestRepositoryRoot(process.cwd()), ".omega", "tmp", "sandbox-tests");
    await mkdir(liveFixtureRoot, { recursive: true });
    const outer = await mkdtemp(path.join(liveFixtureRoot, "docker-symlink-"));
    const root = path.join(outer, "workspace");
    const link = path.join(outer, "docker");
    await mkdir(root);
    // Homebrew's and Docker Desktop's docker are symlinks already; a fresh one makes this hold on Linux too.
    await symlink(await realpath(docker!), link);
    try {
      const sandbox = new DockerSandbox({
        mode: "docker",
        image: "alpine:3.19",
        root,
        network: "none",
        inheritEnv: false,
        dockerExecutable: link
      });
      const result = await sandbox.run({ command: "sh", args: ["-c", "echo via-symlink > out.txt && cat out.txt"] });
      expect(result).toMatchObject({ exitCode: 0, stdout: "via-symlink\n" });
      expect(await readFile(path.join(root, "out.txt"), "utf8")).toBe("via-symlink\n");
      expect((await readdir(root)).filter((name) => name.startsWith(".omega-mount-probe-"))).toEqual([]);
    } finally {
      await rm(outer, { recursive: true, force: true });
    }
  }, 90_000);

  /**
   * Needs a folder the container runtime does NOT share, so it runs only where you name one:
   * OMEGA_SANDBOX_DOCKER_UNSHARED_PARENT=$TMPDIR on Colima, whose VM shares only the home folder.
   * Native Linux Docker shares every host folder, so CI has none to give and skips it.
   */
  it("live Docker refuses a root the runtime does not share, before the command runs (opt-in)", async (ctx) => {
    const unsharedParent = process.env["OMEGA_SANDBOX_DOCKER_UNSHARED_PARENT"];
    if (!dockerAvailable || unsharedParent === undefined || unsharedParent.trim() === "") {
      ctx.skip();
      return;
    }
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const sourceContainers = async (): Promise<string[]> => (await promisify(execFile)(
      "docker",
      ["ps", "-a", "--filter", "name=omega-docker-sandbox-", "--format", "{{.Names}}"],
      { timeout: 10_000, env: { ...process.env, PATH: originalDockerPath ?? "" } }
    )).stdout.split("\n").filter(Boolean);
    const root = await mkdtemp(path.join(path.resolve(unsharedParent), "omega-docker-unshared-"));
    const unitPathBeforeLive = process.env["PATH"];
    if (originalDockerPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalDockerPath;
    try {
      const before = await sourceContainers();
      const sandbox = new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, network: "none", inheritEnv: false });
      const error = await sandbox.run({ command: "sh", args: ["-c", "echo lost > out.txt"] })
        .then(() => undefined, (failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(AggregateError);
      expect((error as Error).message).toContain(`DockerSandbox root ${root} is not shared with the Docker runtime`);
      expect(await readdir(root)).toEqual([]);
      expect((await sourceContainers()).filter((name) => !before.includes(name))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
      if (unitPathBeforeLive === undefined) delete process.env["PATH"];
      else process.env["PATH"] = unitPathBeforeLive;
    }
  }, 90_000);
});

describe("Sandbox anti-leak default-OFF regression (byte-identical without policy)", () => {
  it("file read/write/list/delete are byte-identical to an unguarded path when no antiLeak is set", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-defaultoff-"));
    try {
      await writeFile(path.join(root, "file.txt"), "original-content", "utf8");
      // Sandbox WITHOUT any antiLeak policy.
      const sandbox = new LocalSandbox({ mode: "local", root });
      // read: returns exact bytes.
      expect(await sandbox.readFile("file.txt")).toBe("original-content");
      // write: succeeds and produces the expected bytes.
      await sandbox.writeFile("out.txt", "written-content");
      expect(await sandbox.readFile("out.txt")).toBe("written-content");
      // list: directory entries include both files.
      const entries = await sandbox.listFiles(".");
      expect(entries).toContain("file.txt");
      expect(entries).toContain("out.txt");
      // delete: removes the file.
      await sandbox.deleteFile("out.txt");
      expect(existsSync(path.join(root, "out.txt"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("run is byte-identical to an unguarded path when no antiLeak is set", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-sandbox-defaultoff-run-"));
    try {
      const sandbox = new LocalSandbox({ mode: "local", root });
      const result = await sandbox.run({
        command: process.execPath,
        args: ["-e", "process.stdout.write('default-off')"]
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("default-off");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("createSandbox with no policy returns NoopSandbox (mode:none)", () => {
    const sandbox = createSandbox();
    expect(sandbox.mode).toBe("none");
  });

  it("createSandbox with mode:none returns NoopSandbox regardless of other fields", () => {
    const sandbox = createSandbox({ mode: "none" });
    expect(sandbox.mode).toBe("none");
  });
});
