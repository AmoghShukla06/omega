import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, isSealedMemoryFile } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadChatConfigWithDiagnostics } from "./chat/config.js";
import {
  recordDirectoryTrustDecision,
  type DirectoryTrustDecision,
} from "./chat/directory-trust.js";
import { main } from "./cli-main.js";
import { ensureOmegaDirGitignore } from "./chat/omega-dir-gitignore.js";
import {
  memoryEncryptionHold,
  memoryEncryptionHoldNotice,
  projectConfigHold,
} from "./project-data-gate.js";
import {
  createScheduleSurfaceBeaconWriter,
  resolveScheduleSurfaceBeaconPath,
} from "./schedule-daemon.js";
import { shouldStepAsideForChatFastBoot } from "./user-data-migration-probe.js";
import {
  ensureMemoryStoreMigrated,
  ensureOmegaUserDataMigrated,
  upgradeChatMemoryFile,
} from "./user-data-migration.js";

/** What the first release that wrote `.omega/.gitignore` put in it. */
const EARLY_GITIGNORE = [
  "# Written by Omega. Everything in .omega/ is private runtime state (chat transcripts, memory,",
  "# permissions, history, caches) and is ignored by default, so `git add -A` never commits it.",
  "# Shareable project files are re-included below. Omega never rewrites this file: edit it freely,",
  "# e.g. add `!/chat.config.json` to share the project chat config with your team.",
  ...["/*", "!/team-policy.md", "!/skills/", "!/agents/", "!/slash-commands/"],
  ...["!/first-run.json", "!/first-run-evidence.json", "!/framework/"],
];
let top: string;
let home: string;
let folder: string;
let env: NodeJS.ProcessEnv;

const inFolder = (name: string): string => path.join(folder, ".omega", name);

/** Every file under `directory`, by its path there, with its contents. */
function filesOf(directory: string): Record<string, string> {
  if (!existsSync(directory)) return {};
  return Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .filter((file) => !file.includes(`${path.sep}.git${path.sep}`))
      .sort()
      .map((file) => [path.relative(directory, file), readFileSync(file, "utf8")]),
  );
}

function git(...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: folder, stdio: "ignore" },
  );
}

function decide(decision: DirectoryTrustDecision): void {
  recordDirectoryTrustDecision({ workspaceRoot: folder, decision, sessionId: "test", env });
}

/** The state an earlier release leaves in a project: a chat config without a version and plain memory files. */
async function seedOlderProject(): Promise<void> {
  mkdirSync(path.join(folder, ".omega"), { recursive: true });
  writeFileSync(inFolder("chat.config.json"), `{"verifyMode":"fast"}\n`);
  writeFileSync(inFolder("scheduled-tasks.json"), "[]\n");
  for (const name of ["memory.json", "chat-memory.json"]) {
    const store = new FileMemoryStore(inFolder(name), { encryption: false });
    await store.put({
      kind: "semantic",
      scope: "workspace",
      workspaceId: "w",
      content: `kept in ${name}`,
      importance: 0.7,
      tags: [],
    });
  }
}

/** Everything that runs when omega opens the folder, before and after the trust question. */
async function openFolder(): Promise<string[]> {
  const lines: string[] = [];
  await ensureOmegaUserDataMigrated({
    env,
    workspaceRoot: folder,
    notice: (line) => lines.push(line),
  });
  loadChatConfigWithDiagnostics(folder, env);
  await upgradeChatMemoryFile(inFolder("chat-memory.json"), env, (line) => lines.push(line));
  createScheduleSurfaceBeaconWriter({ workspaceRoot: folder, surface: "tui", env })(1_000);
  return lines;
}

beforeEach(async () => {
  top = mkdtempSync(path.join(tmpdir(), "omega-project-data-"));
  home = path.join(top, "home", ".omega");
  folder = path.join(top, "project");
  env = { ...process.env, OMEGA_HOME: home };
  delete env.OMEGA_PROFILE;
  delete env.OMEGA_MEMORY_FILE_ENCRYPTION;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(folder);
  await seedOlderProject();
});

afterEach(() => {
  rmSync(top, { recursive: true, force: true });
});

describe("a project folder's files before it is trusted", () => {
  for (const decision of [undefined, "reduced"] as const)
    it(`opening the folder changes none of them (${decision ?? "not asked yet"})`, async () => {
      if (decision !== undefined) decide(decision);
      const before = filesOf(folder);
      const lines = await openFolder();
      expect(filesOf(folder)).toEqual(before);
      expect(lines).toEqual([
        expect.stringMatching(
          /chat-memory\.json is not encrypted\. Its memory is not used\. .*trust the folder with `omega permissions trust-directory trusted` \(run it in /,
        ),
      ]);
      expect(existsSync(path.join(home, "backups"))).toBe(false);
      expect(shouldStepAsideForChatFastBoot([], env, folder)).toBe(false);
    });

  it("a memory file git tracks: the first line has both steps, and the folder when it is another one", () => {
    git("init", "-q");
    git("add", ".omega/memory.json");
    const say = (): string =>
      memoryEncryptionHoldNotice(inFolder("memory.json"), "folder-not-trusted", "not-used", env);
    expect(say()).toMatch(
      /git tracks it\. .* trust the folder with .* \(run it in .*project\), and then either run .*OMEGA_MEMORY_FILE_ENCRYPTION=true .*git rm --cached/,
    );
    const cwd = process.cwd();
    process.chdir(folder);
    try {
      expect(say()).not.toContain("run it in");
    } finally {
      process.chdir(cwd);
    }
  });

  it("a committed .gitignore of an early release is repaired only after trust", () => {
    const early = `${EARLY_GITIGNORE.join("\n")}\n`;
    writeFileSync(inFolder(".gitignore"), early);
    git("init", "-q");
    git("add", "-f", ".omega/.gitignore");
    vi.stubEnv("OMEGA_HOME", home);
    try {
      expect(ensureOmegaDirGitignore(path.join(folder, ".omega"))).toBe(false);
      expect(readFileSync(inFolder(".gitignore"), "utf8")).toBe(early);
      decide("trusted");
      expect(ensureOmegaDirGitignore(path.join(folder, ".omega"))).toBe(true);
      expect(readFileSync(inFolder(".gitignore"), "utf8")).toContain("!/agents/*.json");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the version missing from the config does not change what it says", () => {
    expect(loadChatConfigWithDiagnostics(folder, env).config.verifyMode).toBe("fast");
  });

  it("omega memory leaves the file as it is and says how to go on", async () => {
    const saved = { cwd: process.cwd(), home: process.env.OMEGA_HOME, write: process.stderr.write };
    const before = filesOf(folder);
    let said = "";
    process.env.OMEGA_HOME = home;
    process.chdir(folder);
    process.stderr.write = ((text: string) => {
      said += text;
      return true;
    }) as never;
    try {
      await main(["memory", "list"]).catch(() => undefined);
    } finally {
      process.stderr.write = saved.write;
      process.chdir(saved.cwd);
      if (saved.home === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = saved.home;
      process.exitCode = undefined;
    }
    expect(filesOf(folder)).toEqual(before);
    expect(said).toContain(`${path.join(".omega", "memory.json")} is not encrypted`);
    expect(said).toContain("omega permissions trust-directory trusted");
  });
});

describe("a trusted project folder", () => {
  it("is upgraded, with backups in the Omega home", async () => {
    decide("trusted");
    expect(shouldStepAsideForChatFastBoot([], env, folder)).toBe(true);
    const lines = await openFolder();
    expect(lines).toEqual([
      expect.stringMatching(
        /^\[omega\] Upgraded local user data to v.* \(3 files migrated; backup: /,
      ),
    ]);
    for (const name of ["memory.json", "chat-memory.json"]) {
      expect(isSealedMemoryFile(readFileSync(inFolder(name), "utf8"))).toBe(true);
      expect(
        (await new FileMemoryStore(inFolder(name)).list()).map((record) => record.content),
      ).toEqual([`kept in ${name}`]);
    }
    expect(JSON.parse(readFileSync(inFolder("chat.config.json"), "utf8"))).toEqual({
      verifyMode: "fast",
      _configVersion: 1,
    });
    expect(existsSync(resolveScheduleSurfaceBeaconPath(folder))).toBe(true);
  });

  it("the chat's memory is upgraded in the session that trusts the folder", async () => {
    await openFolder();
    decide("trusted");
    const lines: string[] = [];
    await upgradeChatMemoryFile(inFolder("chat-memory.json"), env, (line) => lines.push(line));
    expect(lines).toEqual([expect.stringMatching(/^Upgraded local memory store to encrypted/)]);
    expect(await new FileMemoryStore(inFolder("chat-memory.json")).list()).toHaveLength(1);
  });

  it("a memory file git tracks is encrypted only when that is asked for", async () => {
    git("init", "-q");
    git("add", ".omega/chat-memory.json");
    git("commit", "-q", "-m", "memory");
    decide("trusted");
    const plain = readFileSync(inFolder("chat-memory.json"), "utf8");
    const lines = await openFolder();
    expect(readFileSync(inFolder("chat-memory.json"), "utf8")).toBe(plain);
    expect(existsSync(inFolder("chat-memory.json.key"))).toBe(false);
    expect(lines.at(-1)).toMatch(
      /chat-memory\.json is not encrypted and git tracks it\. Its memory is read, but nothing new.*OMEGA_MEMORY_FILE_ENCRYPTION=true/,
    );
    expect(isSealedMemoryFile(readFileSync(inFolder("memory.json"), "utf8"))).toBe(true); // not tracked
    expect(shouldStepAsideForChatFastBoot([], env, folder)).toBe(false);
    env.OMEGA_MEMORY_FILE_ENCRYPTION = "true";
    expect((await ensureMemoryStoreMigrated(inFolder("chat-memory.json"), { env })).migrated).toBe(
      true,
    );
    expect(await new FileMemoryStore(inFolder("chat-memory.json")).list()).toHaveLength(1);
  });

  it("a repository git cannot read counts as one that tracks the file", () => {
    decide("trusted");
    expect(memoryEncryptionHold(inFolder("memory.json"), env)).toBeUndefined();
    writeFileSync(path.join(folder, ".git"), "gitdir: missing\n");
    expect(memoryEncryptionHold(inFolder("memory.json"), env)).toBe("git-cannot-tell");
    expect(
      memoryEncryptionHoldNotice(inFolder("memory.json"), "git-cannot-tell", "read-only", env),
    ).toContain("git could not say whether it tracks it");
    expect(projectConfigHold(inFolder("chat.config.json"), env)).toBeUndefined();
  });

  it("a GIT_DIR of another repository does not decide", () => {
    git("init", "-q");
    git("add", ".omega/memory.json");
    decide("trusted");
    const other = path.join(top, "other");
    mkdirSync(other);
    execFileSync("git", ["init", "-q"], { cwd: other, stdio: "ignore" });
    env.GIT_DIR = path.join(other, ".git"); // a real repository, which does not track the file
    expect(memoryEncryptionHold(inFolder("memory.json"), env)).toBe("tracked-by-git");
  });
});

describe("the user's own Omega home", () => {
  it("is not held, also when omega runs in the directory above it", () => {
    for (const name of ["config.json", path.join("brain", "memory.json")]) {
      expect(projectConfigHold(path.join(home, name), env)).toBeUndefined();
      expect(memoryEncryptionHold(path.join(home, name), env)).toBeUndefined();
    }
  });

  it("a config that only lacks its version is stamped without an upgrade notice", async () => {
    writeFileSync(path.join(home, "config.json"), `{"mcpServers":{},"backend":"openai"}\n`, {
      mode: 0o600,
    });
    const lines: string[] = [];
    const result = await ensureOmegaUserDataMigrated({ env, notice: (line) => lines.push(line) });
    expect(lines).toEqual([]);
    expect(result.notice).toBeUndefined();
    expect(JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"))).toMatchObject({
      backend: "openai",
      _configVersion: 1,
    });
  });
});
