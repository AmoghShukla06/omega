import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { main } from "./cli-main.js";
import { MemoryFileReadOnlyError } from "./memory-file-problem.js";
import { heldServeMemory, openMemoryFile, ReadOnlyMemoryFile } from "./project-memory-store.js";
import { runMemoryStoreFromArgs } from "./run-context-repair-policies.js";

const FACT = "The deploy region is eu-west-3.";
const saved = { cwd: process.cwd(), exitCode: process.exitCode };
let top: string;
let folder: string;
let file: string;
let said: string;
let printed: string;

const git = (...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: folder,
    stdio: "ignore",
  });
};
const trust = (): void => {
  recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "test" });
};

beforeEach(async () => {
  top = mkdtempSync(path.join(tmpdir(), "omega-read-only-memory-"));
  folder = path.join(top, "project");
  file = path.join(folder, ".omega", "memory.json");
  mkdirSync(path.join(top, "home"), { mode: 0o700 });
  mkdirSync(path.dirname(file), { recursive: true });
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_MEMORY_FILE_ENCRYPTION", undefined);
  const store = new FileMemoryStore(file, { encryption: false, readLog: false });
  await store.put({
    kind: "semantic",
    scope: "workspace",
    workspaceId: "w",
    content: FACT,
    importance: 0.7,
    tags: [],
  });
  await store.createBlock({ label: "team", content: "Platform", scope: "workspace" });
  git("init", "-q");
  git("add", "-f", ".omega/memory.json");
  process.chdir(folder);
  said = "";
  printed = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += String(text);
    return true;
  });
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(saved.cwd);
  process.exitCode = saved.exitCode;
  rmSync(top, { recursive: true, force: true });
});

describe("a clear-text memory file that is only read", () => {
  it("has every record and block, and refuses every change", async () => {
    const before = readFileSync(file);
    const store = openMemoryFile(file);
    expect(store).toBeInstanceOf(ReadOnlyMemoryFile);
    expect((await store.list()).map((record) => record.content)).toEqual([FACT]);
    expect(
      await store.search({ text: "deploy region", scopes: ["workspace"], workspaceId: "w" }),
    ).toHaveLength(1);
    expect(await store.listBlocks()).toHaveLength(1);
    const { id } = (await store.list())[0]!;
    const bundle = await store.exportSnapshot(); // reads, though the store logs it in a file it may write
    for (const write of [
      () => store.delete(id),
      () => store.update(id, { content: "changed" }),
      () => store.restoreSnapshot(bundle),
    ])
      await expect(write()).rejects.toThrow(MemoryFileReadOnlyError);
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(path.dirname(file))).toEqual(["memory.json"]);
  });

  it("stops every method of the store that writes the file", () => {
    const own = Object.getOwnPropertyDescriptors(ReadOnlyMemoryFile.prototype);
    const writing = Object.entries(Object.getOwnPropertyDescriptors(FileMemoryStore.prototype))
      .filter(([, { value }]) => typeof value === "function")
      .filter(([, { value }]) => /\bthis\.flush\(|\bwriteFileExclusively\(/u.test(String(value)))
      .map(([name]) => name);
    expect(writing).toContain("put");
    expect(writing.filter((name) => !Object.hasOwn(own, name))).toEqual(["rewriteHeldTenantIds"]); // stops at `flush`
    expect(Object.hasOwn(own, "flush")).toBe(true);
  });
});

for (const trusted of [false, true])
  describe(`--memory-store names a clear-text file git tracks, folder ${trusted ? "trusted" : "not trusted"}`, () => {
    beforeEach(() => {
      if (trusted) trust();
    });

    it("omega run reads it and says that nothing new is saved", async () => {
      const before = readFileSync(file);
      const store = runMemoryStoreFromArgs(["--memory-store", ".omega/memory.json"]);
      expect((await store.list()).map((record) => record.content)).toEqual([FACT]);
      expect(said.split("\n")).toHaveLength(2);
      expect(said).toContain("git tracks it. Its memory is read, but nothing new is saved in it.");
      expect(said.includes("omega permissions trust-directory trusted")).toBe(!trusted);
      expect(said).toContain("OMEGA_MEMORY_FILE_ENCRYPTION=true");
      expect(readFileSync(file)).toEqual(before);
    });

    it("omega context capture reads it, and its output stays JSON", async () => {
      writeFileSync(
        "agent.json",
        JSON.stringify({
          ...{ id: "a", name: "A", instructions: "Answer.", model: "m" },
          memory: { enabled: true, scopes: ["workspace"] },
        }),
      );
      await main([
        ...["context", "capture", "--spec", "agent.json", "--input", "deploy region"],
        ...["--memory-store", ".omega/memory.json", "--workspace-id", "w", "--rendered", "--json"],
      ]);
      expect(JSON.stringify(JSON.parse(printed))).toContain(FACT);
      expect(said.match(/Its memory is read/gu)).toHaveLength(1);
    });

    it("omega serve gets it open, without background dreaming", () => {
      const held = heldServeMemory(folder, file);
      expect(held.projectMemory).toBeInstanceOf(ReadOnlyMemoryFile);
      expect(held.memoryDreaming).toEqual({ enabled: false });
      expect(said).toContain("Its memory is read");
    });

    it("omega memory lists it, and an erase changes nothing and says so", async () => {
      const before = readFileSync(file);
      await main(["memory", "list", "--json"]);
      expect(JSON.stringify(JSON.parse(printed))).toContain(FACT);
      expect(said.match(/Its memory is read/gu)).toHaveLength(1);
      expect(said).not.toMatch(/damaged|sealed/u);
      await expect(
        main(["memory", "erase", "--workspace-id", "w", "--receipt-dir", path.join(top, "r")]),
      ).rejects.toThrow(MemoryFileReadOnlyError);
      expect(readFileSync(file)).toEqual(before);
    });
  });

for (const trusted of [false, true])
  it(`omega memory quarantine clear changes nothing beside a file it leaves as it is, folder ${trusted ? "trusted" : "not trusted"}`, async () => {
    if (trusted) trust();
    const damaged = `${file}.tombstones.json.damaged-0123456789abcdef`;
    writeFileSync(damaged, "{");
    const before = readFileSync(file);
    const clear = ["memory", "quarantine", "clear", "--store", ".omega/memory.json"];
    await main([...clear, "--dry-run"]);
    expect(printed).toBe("quarantine: 1 damaged entries\n");
    await expect(main(clear)).rejects.toThrow(MemoryFileReadOnlyError);
    expect(said).toContain("nothing new is saved in it");
    expect(readFileSync(file)).toEqual(before);
    expect(readFileSync(damaged, "utf8")).toBe("{");
    expect(readdirSync(path.dirname(file))).toHaveLength(2);
  });
it("omega memory key export makes no key for a clear-text file it leaves as it is", async () => {
  const before = readFileSync(file);
  await expect(main(["memory", "key", "export", "--store", ".omega/memory.json"])).rejects.toThrow(
    "no key to export",
  );
  expect(readFileSync(file)).toEqual(before);
  expect(readdirSync(path.dirname(file))).toEqual(["memory.json"]);
});
it("omega serve leaves a saved dream schedule alone while the memory file is not its to rewrite", () => {
  expect(heldServeMemory(folder, undefined)).toEqual({});
  writeFileSync(`${file}.dream-schedule.json`, "{}\n");
  expect(heldServeMemory(folder, undefined)).toEqual({ memoryDreaming: { enabled: false } });
  expect(said).toContain("Its memory is not used.");
});

it("a named file outside .omega is not changed before the folder is trusted", async () => {
  const plain = readFileSync(file);
  writeFileSync("notes.json", plain);
  await main(["context", "list", "--memory-store", "notes.json"]);
  expect(readFileSync("notes.json")).toEqual(plain);
});

it("a named file git does not track is encrypted once the folder is trusted, and used", async () => {
  git("rm", "-q", "--cached", ".omega/memory.json");
  trust();
  await main(["context", "list", "--memory-store", ".omega/memory.json"]);
  expect(openMemoryFile(file)).not.toBeInstanceOf(ReadOnlyMemoryFile);
  expect((await openMemoryFile(file).list()).map((record) => record.content)).toEqual([FACT]);
});
