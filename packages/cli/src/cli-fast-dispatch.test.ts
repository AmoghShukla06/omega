import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, isSealedMemoryFile } from "@omega/core";
import { cliVersion } from "./cli-version.js";
import { tryRunFastCommand } from "./cli-fast-dispatch.js";
import { chatCommand } from "./chat-command.js";
import {
  resolveChatWorkspaceFlag,
  shouldStepAsideForChatFastBoot,
} from "./user-data-migration-probe.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "../dist/index.js");

const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function seedLegacyPlaintextMemory(filePath: string, content: string): Promise<string> {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const plain = new FileMemoryStore(filePath, { encryption: false });
  const saved = await plain.put({
    scope: "workspace",
    workspaceId: "legacy-ws",
    content,
    importance: 0.8,
    tags: ["legacy-v1"],
  });
  expect(isSealedMemoryFile(readFileSync(filePath, "utf8"))).toBe(false);
  expect(existsSync(`${filePath}.key`)).toBe(false);
  return saved.id;
}

function runBuiltCliInPty(
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly until?: string; },
): Promise<{ readonly output: string; readonly exitCode: number | null }> {
  const command = [process.execPath, CLI, ...args]
    .map((part) => `'${part.replace(/'/gu, "'\\''")}'`)
    .join(" ");
  const escaped = options.until === undefined ? command : `stty cols 100 rows 40; ${command}`; // wide enough for the text waited for
  return new Promise((resolve) => {
    const child = spawn("script", ["-qec", escaped, "/dev/null"], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let exitSent = false;
    const sendExit = (): void => {
      if (exitSent) return;
      exitSent = true;
      if (options.until !== undefined) return void child.kill("SIGKILL"); // the terminal is closed at that question
      child.stdin.write("\x04");
      setTimeout(() => {
        if (!child.killed) {
          child.stdin.write("\x03\x03");
        }
      }, 400);
    };
    const onData = (chunk: Buffer): void => {
      output += Buffer.from(chunk).toString("utf8");
      if (!exitSent && (options.until !== undefined ? output.includes(options.until) : output.includes("type a task") || output.includes("/help"))) {
        sendExit();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const waiting = options.until !== undefined; // the question may take long on a busy machine: only the last limit ends that wait
    const fallbackExit = waiting ? undefined : setTimeout(sendExit, 6_000);
    const hardKill = setTimeout(() => child.kill("SIGKILL"), waiting ? 60_000 : 15_000);
    child.on("close", (code) => {
      clearTimeout(fallbackExit);
      clearTimeout(hardKill);
      resolve({ output, exitCode: code });
    });
  });
}

describe("cli-fast-dispatch upgrade safety and parity", () => {
  it("keeps user-data-migration-probe zero-@omega/core and zero-cli-main", () => {
    const src = readFileSync(new URL("./user-data-migration-probe.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from\s+["']@omega\//);
    expect(src).not.toMatch(/from\s+["']\.\/cli-main/);
    expect(src).not.toMatch(/from\s+["']\.\/user-data-migration["']/);
  });

  it.skipIf(!existsSync("/usr/bin/script") || process.platform !== "linux" || !existsSync(CLI))(
    "omega chat in a folder that was not trusted yet leaves its committed files as they are when the question is not answered",
    async () => {
      const root = mkTemp("omega-fast-clone-");
      const ws = path.join(root, "ws");
      mkdirSync(path.join(ws, ".omega"), { recursive: true });
      await seedLegacyPlaintextMemory(path.join(ws, ".omega", "memory.json"), "Shared by the team.");
      await seedLegacyPlaintextMemory(path.join(ws, ".omega", "chat-memory.json"), "Shared chat memory.");
      writeFileSync(path.join(ws, ".omega", "chat.config.json"), `{"verifyMode":"fast"}\n`);
      const committed = ["memory.json", "chat-memory.json", "chat.config.json"].map((name) => path.join(ws, ".omega", name));
      const before = committed.map((file) => readFileSync(file, "utf8"));
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_NO_UPDATE_CHECK: "1", OMEGA_ALLOW_INTRINSIC_MUTATION: "", NODE_OPTIONS: "" };
      delete env["OMEGA_PROFILE"];
      delete env["CI"]; // with it set, the chat does not ask
      const { output } = await runBuiltCliInPty(["chat", "--no-onboarding"], { cwd: ws, env, until: "Trust check" });
      expect(output).toContain("Trust check");
      expect(output).not.toContain("Upgraded local user data");
      expect(committed.map((file) => readFileSync(file, "utf8"))).toEqual(before);
      expect(readdirSync(path.join(ws, ".omega")).filter((name) => name.endsWith(".key"))).toEqual([]);
    },
    90_000,
  );

  it.skipIf(!existsSync("/usr/bin/script") || process.platform !== "linux" || !existsSync(CLI))(
    "migrates legacy clear-text <ws>/.omega/chat-memory.json before first paint on interactive TTY omega chat",
    async () => {
      const root = mkTemp("omega-fast-upgrade-");
      const omegaHome = path.join(root, "home");
      const ws = path.join(root, "ws");
      mkdirSync(omegaHome, { recursive: true, mode: 0o700 });
      mkdirSync(path.join(ws, ".omega"), { recursive: true, mode: 0o700 });

      const memPath = path.join(ws, ".omega", "chat-memory.json");
      const seededId = await seedLegacyPlaintextMemory(memPath, "Project uses pnpm workspaces.");
      const originalBytes = readFileSync(memPath, "utf8");

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: root,
        OMEGA_HOME: omegaHome,
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_ALLOW_INTRINSIC_MUTATION: "",
        NODE_OPTIONS: "",
      };
      delete env["OMEGA_PROFILE"];

      recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "test", env });
      // Before migration, probe detects the legacy store and steps aside.
      expect(shouldStepAsideForChatFastBoot(["--demo", "--no-onboarding"], env, ws)).toBe(true);

      const { output } = await runBuiltCliInPty(["chat", "--demo", "--no-onboarding"], {
        cwd: ws,
        env,
      });

      // Sealed file + .key + backup + state-version.json + upgrade notice matching main.
      expect(isSealedMemoryFile(readFileSync(memPath, "utf8"))).toBe(true);
      expect(existsSync(`${memPath}.key`)).toBe(true);
      expect(output).toContain(`[omega] Upgraded local user data to v${cliVersion()} (`);

      const backupsRoot = path.join(omegaHome, "backups");
      expect(existsSync(backupsRoot)).toBe(true);
      const upgradeDirs = readdirSync(backupsRoot).filter((d) =>
        d.startsWith(`upgrade-v${cliVersion()}-`),
      );
      expect(upgradeDirs.length).toBeGreaterThanOrEqual(1);
      const backupDir = path.join(backupsRoot, upgradeDirs[0]!);
      const backupFiles = readdirSync(backupDir);
      const backupFile = backupFiles.find((f) => f.includes("chat-memory.json"));
      expect(backupFile).toBeDefined();
      expect(readFileSync(path.join(backupDir, backupFile!), "utf8")).toBe(originalBytes);

      const receiptPath = path.join(omegaHome, "state-version.json");
      expect(existsSync(receiptPath)).toBe(true);
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
        schemaVersion: number;
        release: string;
        migratedCount: number;
      };
      expect(receipt.schemaVersion).toBe(2);
      expect(receipt.release).toBe(cliVersion());
      expect(receipt.migratedCount).toBeGreaterThanOrEqual(1);

      // Default sealed FileMemoryStore (no migratePlaintext) reads back the exact migrated record.
      const records = await new FileMemoryStore(memPath).list();
      expect(records.map((r) => r.id)).toEqual([seededId]);
      expect(records[0]?.content).toBe("Project uses pnpm workspaces.");

      // Immediately after migration, subsequent launches stay on fast-boot (zero perf regression).
      expect(shouldStepAsideForChatFastBoot(["--demo", "--no-onboarding"], env, ws)).toBe(false);
    },
    30_000,
  );

  it("short-circuits on fresh/already-migrated workspaces and handles edge cases accurately", async () => {
    const root = mkTemp("omega-fast-probe-");
    const freshHome = path.join(root, "fresh-home");
    const freshWs = path.join(root, "fresh-ws");
    mkdirSync(freshWs, { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = { HOME: root, OMEGA_HOME: freshHome };

    // Fresh home & workspace: stay on fast-boot without creating any directory or file.
    expect(shouldStepAsideForChatFastBoot([], env, freshWs)).toBe(false);
    expect(existsSync(freshHome)).toBe(false);
    expect(existsSync(path.join(freshWs, ".omega"))).toBe(false);

    // Explicit --workspace flag resolved relative to a different cwd.
    const otherWs = path.join(root, "other-ws");
    const otherMem = path.join(otherWs, ".omega", "chat-memory.json");
    await seedLegacyPlaintextMemory(otherMem, "Workspace passed via flag.");
    expect(resolveChatWorkspaceFlag(["--workspace", otherWs], freshWs)).toBe(path.resolve(otherWs));
    expect(resolveChatWorkspaceFlag([`--workspace=${otherWs}`], freshWs)).toBe(
      path.resolve(otherWs),
    );
    // Its files change only once it is trusted, so until then there is nothing to step aside for.
    expect(shouldStepAsideForChatFastBoot(["--workspace", otherWs], env, freshWs)).toBe(false);
    recordDirectoryTrustDecision({ workspaceRoot: otherWs, decision: "trusted", sessionId: "test", env });
    expect(shouldStepAsideForChatFastBoot(["--workspace", otherWs], env, freshWs)).toBe(true);

    // OMEGA_MEMORY_FILE_ENCRYPTION=false disables plaintext sealing, so fast-boot stays active.
    expect(
      shouldStepAsideForChatFastBoot(
        ["--workspace", otherWs],
        { ...env, OMEGA_MEMORY_FILE_ENCRYPTION: "false" },
        freshWs,
      ),
    ).toBe(false);

    // Anti-downgrade: plaintext file beside an existing .key is never migrated.
    writeFileSync(`${otherMem}.key`, "already-present-key\n", { mode: 0o600 });
    expect(shouldStepAsideForChatFastBoot(["--workspace", otherWs], env, freshWs)).toBe(false);

    // Symlinked chat-memory.json is skipped (never followed).
    const linkWs = path.join(root, "link-ws");
    mkdirSync(path.join(linkWs, ".omega"), { recursive: true, mode: 0o700 });
    const targetFile = path.join(root, "target-mem.json");
    await seedLegacyPlaintextMemory(targetFile, "symlink target");
    symlinkSync(targetFile, path.join(linkWs, ".omega", "chat-memory.json"));
    expect(shouldStepAsideForChatFastBoot([], env, linkWs)).toBe(false);

    // Newer state-version.json triggers step-aside so the downgrade warning is emitted.
    mkdirSync(freshHome, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(freshHome, "state-version.json"),
      JSON.stringify({ schemaVersion: 99, release: "99.0.0", releaseSource: "cli" }),
      { mode: 0o600 },
    );
    expect(shouldStepAsideForChatFastBoot([], env, freshWs)).toBe(true);

    // Current state-version.json stays on fast-boot.
    writeFileSync(
      path.join(freshHome, "state-version.json"),
      JSON.stringify({ schemaVersion: 2, release: cliVersion(), releaseSource: "cli" }),
      { mode: 0o600 },
    );
    expect(shouldStepAsideForChatFastBoot([], env, freshWs)).toBe(false);
  });

  it("routes omega model <sub> --help to full path like models while keeping top-level --help fast", async () => {
    expect(await tryRunFastCommand(["model", "add", "--help"])).toBe(false);
    expect(await tryRunFastCommand(["models", "add", "--help"])).toBe(false);
    expect(await tryRunFastCommand(["model", "smoke", "--help"])).toBe(false);

    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await tryRunFastCommand(["model", "--help"])).toBe(true);
      expect(await tryRunFastCommand(["models", "--help"])).toBe(true);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(chunks.join("")).toContain("omega model");
  });

  it("does not write or migrate anything on omega chat --help even with legacy clear-text memory", async () => {
    const root = mkTemp("omega-fast-help-");
    const omegaHome = path.join(root, "home");
    const ws = path.join(root, "ws");
    mkdirSync(omegaHome, { recursive: true, mode: 0o700 });
    mkdirSync(path.join(ws, ".omega"), { recursive: true, mode: 0o700 });
    const memPath = path.join(ws, ".omega", "chat-memory.json");
    await seedLegacyPlaintextMemory(memPath, "Help must never touch user data.");

    const origHome = process.env["OMEGA_HOME"];
    const origCwd = process.cwd();
    const origWrite = process.stdout.write.bind(process.stdout);
    let out = "";
    process.env["OMEGA_HOME"] = omegaHome;
    process.chdir(ws);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await tryRunFastCommand(["chat", "--help"])).toBe(true);
    } finally {
      process.stdout.write = origWrite;
      process.chdir(origCwd);
      if (origHome === undefined) delete process.env["OMEGA_HOME"];
      else process.env["OMEGA_HOME"] = origHome;
    }

    expect(out).toContain("omega chat");
    expect(isSealedMemoryFile(readFileSync(memPath, "utf8"))).toBe(false);
    expect(existsSync(`${memPath}.key`)).toBe(false);
    expect(existsSync(path.join(omegaHome, "state-version.json"))).toBe(false);
    expect(existsSync(path.join(omegaHome, "backups"))).toBe(false);
  });

  it("steps aside on active OMEGA_PROFILE with unknown saved backend so full path exits 2", async () => {
    const root = mkTemp("omega-fast-profile-");
    const omegaHome = path.join(root, "home");
    const profileDir = path.join(omegaHome, "profiles", "qa");
    const ws = path.join(root, "ws");
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    mkdirSync(ws, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(profileDir, "config.json"),
      JSON.stringify({ _configVersion: 1, backend: "nosuchprofilebackend" }),
      "utf8",
    );

    const origEnv = {
      OMEGA_HOME: process.env["OMEGA_HOME"],
      OMEGA_PROFILE: process.env["OMEGA_PROFILE"],
      OMEGA_NO_UPDATE_CHECK: process.env["OMEGA_NO_UPDATE_CHECK"],
    };
    const origStdinTty = process.stdin.isTTY;
    const origStdoutTty = process.stdout.isTTY;
    const origExitCode = process.exitCode;
    process.env["OMEGA_HOME"] = omegaHome;
    process.env["OMEGA_PROFILE"] = "qa";
    process.env["OMEGA_NO_UPDATE_CHECK"] = "1";
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });

    let handled: boolean;
    try {
      handled = await tryRunFastCommand(["chat", "--workspace", ws]);
    } finally {
      Object.defineProperty(process.stdin, "isTTY", { value: origStdinTty, configurable: true });
      Object.defineProperty(process.stdout, "isTTY", { value: origStdoutTty, configurable: true });
    }

    expect(handled).toBe(false);

    // Full path refuses unknown backend saved in the active profile with exit 2.
    const outChunks: string[] = [];
    try {
      const code = await chatCommand(["--workspace", ws], {
        env: {
          ...process.env,
          OMEGA_HOME: omegaHome,
          OMEGA_PROFILE: "qa",
          OMEGA_NO_UPDATE_CHECK: "1",
        },
        workspace: ws,
        stdin: (async function* () {})(),
        stdout: {
          write(chunk: string): boolean {
            outChunks.push(chunk);
            return true;
          },
        },
      });
      expect(code).toBe(2);
      expect(outChunks.join("")).toContain("omega chat did not start: it has no backend");
    } finally {
      process.exitCode = origExitCode;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 15_000);
});
