import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, open, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { LocalSandbox, SANDBOX_DEFAULT_HOME_SECRET_PATHS } from "@omega/core";
import {
  CHAT_HOME_SECRET_DIRS,
  chatSandboxPolicy,
  ignoredChatKernelReadablePaths,
  isIsolatedLinuxContainer,
  resolveChatSecretEnvNames,
  resolveChatShellEnvironment
} from "./sandbox-policy.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("chat shell environments", () => {
  it("projects venv and conda selections into the child environment", () => {
    const root = "/workspace/project";
    expect(resolveChatShellEnvironment(root, { kind: "venv", path: ".venv" }, "/usr/bin")).toEqual({
      path: path.join(root, ".venv"),
      env: { PATH: `${path.join(root, ".venv", "bin")}${path.delimiter}/usr/bin`, VIRTUAL_ENV: path.join(root, ".venv") }
    });
    expect(resolveChatShellEnvironment(root, { kind: "conda", path: "/opt/conda/envs/demo" }, "/usr/bin")).toEqual({
      path: "/opt/conda/envs/demo",
      env: {
        PATH: `/opt/conda/envs/demo/bin${path.delimiter}/usr/bin`,
        CONDA_PREFIX: "/opt/conda/envs/demo",
        CONDA_DEFAULT_ENV: "demo"
      }
    });
  });

  it("sources a configured BASH_ENV for every shell command", async () => {
    const root = await workspace();
    const bashEnv = path.join(root, "shell-env.bash");
    await writeFile(bashEnv, "export OMEGA_PROJECT_ENV=ready\n", "utf8");
    const sandbox = new LocalSandbox(chatSandboxPolicy(root, {
      confineShell: "off",
      shellEnvironment: { kind: "bash-env", path: "shell-env.bash" }
    }));

    await expect(sandbox.run({ command: "bash", args: ["-lc", "printf '%s' \"$OMEGA_PROJECT_ENV\""] }))
      .resolves.toMatchObject({ exitCode: 0, stdout: "ready" });
  });
});

describe("chatSandboxPolicy terminal mutation evidence", () => {
  it("does not read Git object or Omega state bodies while retaining both forbidden boundaries", async () => {
    const root = await workspace();
    const packDir = path.join(root, ".git", "objects", "pack");
    const omegaCacheDir = path.join(root, ".omega", "cache");
    await mkdir(packDir, { recursive: true });
    await mkdir(omegaCacheDir, { recursive: true });
    await writeFile(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    // Sparse, unreadable files prove these lanes use metadata: a body read would fail EACCES (and,
    // for readable real-world files, would allocate/read each full declared size).
    await sparseUnreadable(path.join(packDir, "pack-fixture.pack"));
    await sparseUnreadable(path.join(omegaCacheDir, "state-fixture.bin"));

    const policy = chatSandboxPolicy(root, { confineShell: "off" });
    expect(policy.antiLeak?.commandMutationMetadataOnlyPaths).toEqual([".git/objects", ".omega"]);
    expect(policy.antiLeak?.commandMutationExemptPaths).toContain(".omega/workspace-index.json");
    const sandbox = new LocalSandbox(policy);

    await expect(sandbox.run({ command: process.execPath, args: ["-e", ""] }))
      .resolves.toMatchObject({ exitCode: 0, timedOut: false });
    await expect(sandbox.readFile(".git/HEAD")).rejects.toThrow("protected path");
    await expect(sandbox.readFile(".omega/cache/state-fixture.bin")).rejects.toThrow("protected path");
  });

  it.each([
    ["Git object", ".git/objects/ab/object-fixture"],
    ["Omega state", ".omega/session-state"],
  ])("detects same-size %s mutation even when mtime is restored", async (_label, relativePath) => {
    const root = await workspace();
    const objectPath = path.join(root, relativePath);
    await mkdir(path.dirname(objectPath), { recursive: true });
    await writeFile(objectPath, "before", "utf8");
    const before = await stat(objectPath);
    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));

    const command = sandbox.run({
      command: process.execPath,
      args: ["-e", "require('fs').writeFileSync('started', 'yes'); setTimeout(() => {}, 150)"],
    });
    for (let attempt = 0; attempt < 100 && !existsSync(path.join(root, "started")); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(existsSync(path.join(root, "started"))).toBe(true);

    await writeFile(objectPath, "after!", "utf8");
    await utimes(objectPath, before.atime, before.mtime);

    await expect(command).rejects.toThrow("command mutation");
  });
});

describe("chatSandboxPolicy read-only git commands", () => {
  // Measured 2026-09-23 in the real TUI: `!git status` in a fresh checkout failed with "Sandbox
  // anti-leak policy detected command mutation of protected path: .git", because git status
  // refreshes the stat cache in .git/index. Read-only git commands must work; real writes stay refused.
  it("lets git status run after a file's timestamp changed, and still refuses a commit", async () => {
    const root = await workspace();
    const git = (args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git(["init", "-q"]);
    await writeFile(path.join(root, "a.txt"), "alpha\n");
    git(["add", "a.txt"]);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    // Same content, new timestamps: a plain `git status` rewrites .git/index to refresh its stat cache.
    const later = new Date(Date.now() + 5_000);
    await utimes(path.join(root, "a.txt"), later, later);
    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));

    const status = await sandbox.run({ command: "git", args: ["status", "--short"] });
    expect(status.exitCode).toBe(0);

    await expect(
      sandbox.run({ command: "git", args: ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "x"] })
    ).rejects.toThrow("git commit writes .git, which this sandbox protects");
  });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-sandbox-policy-"));
  roots.push(root);
  return root;
}

async function sparseUnreadable(filePath: string): Promise<void> {
  const file = await open(filePath, "w", 0o600);
  try {
    await file.truncate(256 * 1024 * 1024);
  } finally {
    await file.close();
  }
  await chmod(filePath, 0o000);
}

describe("ignoredChatKernelReadablePaths", () => {
  it("lists the OMEGA_SHELL_KERNEL_READABLE entries that had no effect, with why; a secret entry applies", () => {
    expect(ignoredChatKernelReadablePaths("/w/ws", [".ssh", ".env", "secrets", ".git", "creds", ".env"])).toEqual([
      { entry: ".env", reason: "toolchain config, already readable" },
      { entry: "secrets", reason: "toolchain config, already readable" },
      { entry: ".git", reason: "history/state, already readable" },
      { entry: "creds", reason: "not a protected path" }
    ]);
    expect(ignoredChatKernelReadablePaths("/w/ws", [".ssh"])).toEqual([]);
    expect(ignoredChatKernelReadablePaths("/w/ws", [])).toEqual([]);
  });

  it("does not call a home credential store ignored: the kernel denies it, and an absolute path downgrades it", () => {
    const home = os.homedir();
    for (const store of CHAT_HOME_SECRET_DIRS) {
      expect(ignoredChatKernelReadablePaths("/w/ws", [path.join(home, store)]), store).toEqual([]);
    }
    expect(ignoredChatKernelReadablePaths("/w/ws", [path.join(os.userInfo().homedir, ".ssh")])).toEqual([]);
    expect(ignoredChatKernelReadablePaths("/w/ws", [path.join(home, ".not-a-store")])).toEqual([
      { entry: path.join(home, ".not-a-store"), reason: "not a protected path" }
    ]);
  });

  it("reads the operator's environment by default, as the policy does", () => {
    const previous = process.env.OMEGA_SHELL_KERNEL_READABLE;
    process.env.OMEGA_SHELL_KERNEL_READABLE = ".omega,.ssh";
    try {
      expect(ignoredChatKernelReadablePaths("/w/ws")).toEqual([{ entry: ".omega", reason: "history/state, already readable" }]);
    } finally {
      if (previous === undefined) delete process.env.OMEGA_SHELL_KERNEL_READABLE;
      else process.env.OMEGA_SHELL_KERNEL_READABLE = previous;
    }
  });
});

describe("chatSandboxPolicy home credential directories (red-team F1)", () => {
  it("refuses a shell line that reads ~/.ssh, even with confinement off", async () => {
    const root = await workspace();
    const home = await mkdtemp(path.join(os.tmpdir(), "omega-fake-home-"));
    roots.push(home);
    await mkdir(path.join(home, ".ssh"), { recursive: true });
    await writeFile(path.join(home, ".ssh", "id_rsa"), "FAKE-PRIVATE-KEY\n", "utf8");
    const saved = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
      for (const line of [`cat ${home}/.ssh/id_rsa`, "cat ~/.ssh/id_rsa", "cat $HOME/.ssh/id_rsa"]) {
        await expect(sandbox.run({ command: "bash", args: ["-c", line], env: { HOME: home } }), line)
          .rejects.toThrow("protected path");
      }
    } finally {
      if (saved === undefined) delete process.env["HOME"]; else process.env["HOME"] = saved;
    }
  });
});

describe("the home credential stores and the operator-only reopen knob", () => {
  it("chat's text guard and receipts list exactly the stores core's kernel denies", () => {
    expect([...CHAT_HOME_SECRET_DIRS]).toEqual([...SANDBOX_DEFAULT_HOME_SECRET_PATHS]);
    const forbidden = chatSandboxPolicy("/w/ws", { confineShell: "off" }).antiLeak?.forbiddenPaths ?? [];
    for (const store of SANDBOX_DEFAULT_HOME_SECRET_PATHS) expect(forbidden).toContain(path.join(os.homedir(), store));
  });

  it("kernelReadableProtectedPaths comes only from the process environment: a project .env does not reach it", async () => {
    const root = await workspace();
    await writeFile(path.join(root, ".env"), `OMEGA_SHELL_KERNEL_READABLE=${path.join(os.homedir(), ".ssh")}\n`, "utf8");
    await writeFile(path.join(root, ".omega-config.json"), JSON.stringify({ kernelReadableProtectedPaths: [path.join(os.homedir(), ".ssh")] }), "utf8");
    const previous = process.env.OMEGA_SHELL_KERNEL_READABLE;
    delete process.env.OMEGA_SHELL_KERNEL_READABLE;
    try {
      expect(chatSandboxPolicy(root).kernelReadableProtectedPaths).toEqual([]);
      process.env.OMEGA_SHELL_KERNEL_READABLE = ".ssh";
      expect(chatSandboxPolicy(root).kernelReadableProtectedPaths).toEqual([".ssh"]);
    } finally {
      if (previous === undefined) delete process.env.OMEGA_SHELL_KERNEL_READABLE;
      else process.env.OMEGA_SHELL_KERNEL_READABLE = previous;
    }
  });
});

describe("chat shell named secrets", () => {
  it("passes only selected names and can add one after the session starts", async () => {
    const root = await workspace();
    const { createReadRootSandbox } = await import("./read-root-sandbox.js");
    const sandbox = createReadRootSandbox({
      primaryRoot: root,
      policyOptions: { confineShell: "off", secretEnv: ["DEPLOY_TOKEN"] },
      chatSecretEnv: { DEPLOY_TOKEN: "fixture-deploy-secret", OTHER_TOKEN: "not-selected" }
    });
    const probe = ["process.stdout.write(`${process.env.DEPLOY_TOKEN ?? \"missing\"}|${process.env.OTHER_TOKEN ?? \"missing\"}`)"];
    await expect(sandbox.run({ command: process.execPath, args: ["-e", ...probe] }))
      .resolves.toMatchObject({ stdout: "[redacted]|missing" });
    sandbox.setChatSecret("OTHER_TOKEN", "fixture-other-secret");
    await expect(sandbox.run({ command: process.execPath, args: ["-e", "process.stdout.write(`${process.env.DEPLOY_TOKEN}|${process.env.OTHER_TOKEN}`)"] }))
      .resolves.toMatchObject({ stdout: "[redacted]|[redacted]" });
  });

  it("masks the selected values in streamed chunks too, even split across two chunks", async () => {
    const root = await workspace();
    const { createReadRootSandbox, createSecretChunkMasker } = await import("./read-root-sandbox.js");
    const sandbox = createReadRootSandbox({
      primaryRoot: root,
      policyOptions: { confineShell: "off", secretEnv: ["DEPLOY_TOKEN"] },
      chatSecretEnv: { DEPLOY_TOKEN: "fixture-deploy-secret" }
    });
    const seen: string[] = [];
    const program = "process.stdout.write(process.env.DEPLOY_TOKEN.slice(0, 9)); setTimeout(() => process.stdout.write(process.env.DEPLOY_TOKEN.slice(9) + ' done'), 50)";
    const result = await sandbox.run({ command: process.execPath, args: ["-e", program], onStdoutChunk: (chunk) => { seen.push(chunk); } });
    expect(result.stdout).toBe("[redacted] done");
    expect(seen.join("")).toBe("[redacted] done");
    expect(seen.join("")).not.toContain("fixture-deploy");

    const forwarded: string[] = [];
    const masker = createSecretChunkMasker(["fixture-deploy-secret"], (chunk) => { forwarded.push(chunk); });
    for (const chunk of ["log: fixture-de", "ploy-sec", "ret and fixture-deploy-secret", " end"]) masker.push(chunk);
    masker.flush();
    expect(forwarded.join("")).toBe("log: [redacted] and [redacted] end");
    expect(forwarded.some((chunk) => chunk.includes("fixture-de"))).toBe(false);
  });

  it("parses the launch setting as names only", () => {
    expect(resolveChatSecretEnvNames({ OMEGA_CHAT_SECRET_ENV: "DEPLOY_TOKEN, OTHER_TOKEN bad-name" })).toEqual(["DEPLOY_TOKEN", "OTHER_TOKEN"]);
  });
});

describe("chatSandboxPolicy containerFullAccess mode", () => {
  it("detects isolated Linux containers only on linux with /.dockerenv or /run/.containerenv", () => {
    expect(isIsolatedLinuxContainer("darwin", () => true)).toBe(false);
    expect(isIsolatedLinuxContainer("linux", () => false)).toBe(false);
    expect(isIsolatedLinuxContainer("linux", (p) => p === "/.dockerenv")).toBe(true);
    expect(isIsolatedLinuxContainer("linux", (p) => p === "/run/.containerenv")).toBe(true);
  });

  it("allows workspace rm and git writes while preserving .omega, home-secret, and credential-env protection", async () => {
    const root = await workspace();
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    await writeFile(path.join(root, "temp.txt"), "hello\n", "utf8");
    await mkdir(path.join(root, ".omega"), { recursive: true });
    await writeFile(path.join(root, ".omega", "state"), "x\n", "utf8");

    const policy = chatSandboxPolicy(root, { containerFullAccess: true });
    expect(policy.commandDenylist).toEqual([]);
    expect(policy.confinedDeletePrograms).toEqual([]);
    expect(policy.inheritEnv).toBe(true);
    expect(policy.antiLeak?.forbiddenPaths).toContain(".omega");
    expect(policy.antiLeak?.forbiddenPaths).not.toContain(".git");
    for (const store of SANDBOX_DEFAULT_HOME_SECRET_PATHS) {
      expect(policy.antiLeak?.forbiddenPaths).toContain(path.join(os.homedir(), store));
    }

    const sandbox = new LocalSandbox(policy);
    const savedTool = process.env.OMEGA_TEST_TOOLCHAIN_VAR;
    const savedKey = process.env.OPENAI_API_KEY;
    process.env.OMEGA_TEST_TOOLCHAIN_VAR = "toolchain-ok";
    process.env.OPENAI_API_KEY = "fixture-secret-value";
    try {
      const rmResult = await sandbox.run({ command: "bash", args: ["-c", "rm temp.txt && git add -A && git commit --allow-empty -m ok && printf '%s|%s' \"$OMEGA_TEST_TOOLCHAIN_VAR\" \"${OPENAI_API_KEY:-scrubbed}\""] });
      expect(rmResult.exitCode).toBe(0);
      expect(existsSync(path.join(root, "temp.txt"))).toBe(false);
      expect(rmResult.stdout).toContain("toolchain-ok|scrubbed");
      await expect(sandbox.readFile(".omega/state")).rejects.toThrow("protected path");
    } finally {
      if (savedTool === undefined) delete process.env.OMEGA_TEST_TOOLCHAIN_VAR; else process.env.OMEGA_TEST_TOOLCHAIN_VAR = savedTool;
      if (savedKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = savedKey;
    }
  });
});

describe("chatSandboxPolicy here-document text", () => {
  const testFile = [
    "cat > packages/cli/src/store.test.ts <<'EOF'",
    'const STORE_DIR = ".omega";',
    'const state = path.join(root, ".omega", "state.json");',
    "EOF"
  ].join("\n");

  it("lets cat write a file whose text names .omega, and still refuses a command that opens it", async () => {
    const root = await workspace();
    await mkdir(path.join(root, "packages", "cli", "src"), { recursive: true });
    await mkdir(path.join(root, ".omega"), { recursive: true });
    await writeFile(path.join(root, ".omega", "state.json"), "{}\n", "utf8");
    const sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
    const shell = (line: string) => ({ command: "bash", args: ["-lc", line] });

    for (const line of [testFile, testFile.replace("<<'EOF'", "<<EOF"), testFile.replace("cat > packages/cli/src/store.test.ts", "tee packages/cli/src/store.test.ts")]) {
      expect((await sandbox.inspectCommand(shell(line))).refusal, line).toBeUndefined();
    }
    await expect(sandbox.run(shell(testFile))).resolves.toMatchObject({ exitCode: 0 });
    expect(await readFile(path.join(root, "packages", "cli", "src", "store.test.ts"), "utf8")).toContain('const STORE_DIR = ".omega";');

    for (const line of [
      "cat .omega/state.json",
      "cat > out.txt < .omega/state.json",
      "bash <<'EOF'\ncat .omega/state.json\nEOF",
      "cat <<'EOF' | bash\ncat .omega/state.json\nEOF",
      "python3 - <<'EOF'\nprint(open('.omega/state.json').read())\nEOF",
      // A copy that the same line then runs, and a `cat` that is not the real one.
      "cat > x.sh <<'EOF'\ncat .omega/state.json\nEOF\nbash x.sh",
      "cat > x.py <<'EOF'\nprint(open('.omega/state.json').read())\nEOF\npython3 x.py",
      "cat() { bash; }; cat <<'EOF'\nhead .omega/state.json\nEOF",
      "./cat <<'EOF'\nhead .omega/state.json\nEOF",
      "cat > x.txt <<EOF\n$(cat .omega/state.json)\nEOF",
      "cat <<'EOF' > \"x$(bash >&2)\"\nhead .omega/state.json\nEOF",
      "cat <<EOF\nEO\\\nF\nhead .omega/state.json\nEOF",
      // bash takes a `$` in the delimiter as written, so the text ends at that line.
      "cat <<E$X\nE$X\nhead .omega/state.json\nE",
      "cat <<\"E$X\"\nE$X\nhead .omega/state.json\nE",
      "cat <<E${X}F\nE${X}F\nhead .omega/state.json\nEF",
      "cat <<E$X\n$(head .omega/state.json)\nE$X\nE"
    ]) {
      expect((await sandbox.inspectCommand(shell(line))).refusal, line).toMatch(/anti-leak policy forbids command referencing protected path: \.omega/);
    }
    // Only shells that end the text where the lexer does: csh compares the delimiter with its quotes, zsh expands aliases.
    for (const program of ["csh", "/bin/tcsh", "zsh", "ksh", "fish"]) {
      const line = "cat <<'EOF'\n'EOF'\nhead .omega/state.json\nEOF";
      expect((await sandbox.inspectCommand({ command: program, args: ["-c", line] })).refusal, program).toMatch(/anti-leak policy forbids command referencing protected path: \.omega/);
    }
    // Text an interpreter reads from its arguments is never cut, whatever shell syntax it holds.
    const heredocShaped = "cat=EOF=1\ncat <<EOF\nprint(open('.omega/state.json').read())\nEOF\n";
    for (const command of [{ command: "python3", args: ["-c", heredocShaped] }, { command: "node", args: ["-e", heredocShaped] }]) {
      expect((await sandbox.inspectCommand(command)).refusal, command.command).toMatch(/anti-leak policy forbids command referencing protected path: \.omega/);
    }
    expect((await sandbox.inspectCommand(shell("cat ~/.omega/providers.json"))).refusal).toMatch(/anti-leak policy forbids command referencing protected path: .*\.omega/);
  });
});

describe("ReadRootSandbox containerFullAccess read-only scratch access", () => {
  it("allows read-only access to /tmp scratch files while blocking writes and symlink escapes", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } = await import("node:fs");
    const osMod = await import("node:os");
    const pathMod = await import("node:path");
    const { createReadRootSandbox } = await import("./read-root-sandbox.js");

    const base = mkdtempSync(pathMod.join(osMod.tmpdir(), "omega-rrs-sota-"));
    const ws = pathMod.join(base, "workspace");
    const scratchFile = pathMod.join(osMod.tmpdir(), `omega-sota-scratch-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
    const escapedLink = pathMod.join(osMod.tmpdir(), `omega-sota-link-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    mkdirSync(ws, { recursive: true });
    writeFileSync(scratchFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    symlinkSync("/etc/hosts", escapedLink);
    try {
      const sb = createReadRootSandbox({ primaryRoot: ws, containerFullAccess: true });
      const bytes = await sb.readFileBytes(scratchFile, 64);
      expect(bytes.byteLength).toBe(8);
      await expect(sb.writeFile(scratchFile, "nope")).rejects.toThrow(/escapes root/);
      await expect(sb.readFileBytes("/etc/hosts", 64)).rejects.toThrow(/escapes root/);
      await expect(sb.readFileBytes("/tests/verifier.py", 64)).rejects.toThrow(/escapes root/);
      await expect(sb.readFileBytes(escapedLink, 64)).rejects.toThrow(/escapes root/);

      const testsDir = pathMod.join(base, "tests");
      const testsFile = pathMod.join(testsDir, "secret.txt");
      const testsLink = pathMod.join(osMod.tmpdir(), `omega-sota-tests-link-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
      mkdirSync(testsDir, { recursive: true });
      writeFileSync(testsFile, "secret");
      symlinkSync(testsFile, testsLink);
      try {
        const local = new LocalSandbox({
          mode: "local",
          root: ws,
          extraReadOnlyPaths: [osMod.tmpdir()],
          antiLeak: { forbiddenPaths: [testsDir] }
        });
        expect((await local.readFileBytes(scratchFile, 64)).byteLength).toBe(8);
        await expect(local.writeFile(scratchFile, "nope")).rejects.toThrow(/escapes root/);
        await expect(local.readFileBytes(testsFile, 64)).rejects.toThrow(/escapes root|anti-leak/);
        await expect(local.readFileBytes(testsLink, 64)).rejects.toThrow(/escapes root|anti-leak/);
      } finally {
        rmSync(testsLink, { force: true });
      }
    } finally {
      rmSync(scratchFile, { force: true });
      rmSync(escapedLink, { force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });
});
