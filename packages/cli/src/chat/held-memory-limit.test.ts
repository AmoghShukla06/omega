/** The limit on the records a chat writes by itself, on a clear-text memory file that may not be changed yet. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, isSealedMemoryFile } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryFileHeldError, MemoryFileReadOnlyError } from "../memory-file-problem.js";
import { upgradeChatMemoryFile } from "../user-data-migration.js";
import { createChatMemoryStore } from "./chat-memory-policy.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

const FACT = "The deploy region is eu-west-3.";
const TURNS = 8;
let top: string;
let folder: string;
let file: string;
let env: NodeJS.ProcessEnv;

/** One question as the runtime writes it. Eight of them hold more text than the chat's limit allows. */
const turn = (n: number): Parameters<FileMemoryStore["put"]>[0] => ({
  scope: "session",
  sessionId: "earlier",
  workspaceId: "w",
  agentId: "omega-chat",
  content: `question ${n} ${"word ".repeat(20_000)}`,
  tags: ["conversation"],
  importance: 0.3,
  metadata: { runId: `run_${n}`, turnRole: "user" },
});
const trust = (): void => {
  recordDirectoryTrustDecision({
    workspaceRoot: folder,
    decision: "trusted",
    sessionId: "test",
    env,
  });
};
const heads = async (store: FileMemoryStore): Promise<string[]> =>
  (await store.list()).map(
    (record) => /^question \d+/u.exec(record.content)?.[0] ?? record.content,
  );

beforeEach(async () => {
  top = mkdtempSync(path.join(tmpdir(), "omega-held-memory-limit-"));
  folder = path.join(top, "project");
  file = path.join(folder, ".omega", "chat-memory.json");
  mkdirSync(path.join(top, "home"), { mode: 0o700 });
  mkdirSync(path.dirname(file), { recursive: true });
  env = { ...process.env, OMEGA_HOME: path.join(top, "home") };
  delete env.OMEGA_PROFILE;
  delete env.OMEGA_MEMORY_FILE_ENCRYPTION;
  const earlier = new FileMemoryStore(file, { encryption: false, readLog: false });
  await earlier.put({
    scope: "workspace",
    workspaceId: "w",
    content: FACT,
    tags: ["user-fact"],
    importance: 0.9,
  });
  for (let n = 1; n <= TURNS; n += 1) await earlier.put(turn(n));
});
afterEach(() => {
  rmSync(top, { recursive: true, force: true });
});

describe("the limit on automatic records and a memory file of an earlier release", () => {
  it("removes nothing before the folder is trusted, and the oldest turns with the first turn after that", async () => {
    const plain = readFileSync(file, "utf8");
    const chat = createChatMemoryStore(file, env);
    await expect(chat.put(turn(9))).rejects.toThrow(MemoryFileHeldError);
    await expect(chat.list()).rejects.toThrow(MemoryFileHeldError);
    expect(readFileSync(file, "utf8")).toBe(plain);

    trust();
    await upgradeChatMemoryFile(file, env, () => undefined);
    expect(isSealedMemoryFile(readFileSync(file, "utf8"))).toBe(true);
    expect(await heads(chat)).toHaveLength(TURNS + 1);

    await chat.put(turn(9));
    const kept = await heads(new FileMemoryStore(file));
    expect(kept).toContain(FACT);
    expect(kept).toContain("question 9");
    expect(kept).toContain("question 8");
    expect(kept).not.toContain("question 1");
    expect(kept.length).toBeLessThan(TURNS + 1);
  }, 60_000);

  it("removes nothing from a file that is only read, because git tracks it", async () => {
    execFileSync("git", ["init", "-q"], { cwd: folder });
    execFileSync("git", ["add", "-f", ".omega/chat-memory.json"], { cwd: folder });
    trust();
    const plain = readFileSync(file, "utf8");
    const chat = createChatMemoryStore(file, env);
    await expect(chat.put(turn(9))).rejects.toThrow(MemoryFileReadOnlyError);
    expect(await heads(chat)).toHaveLength(TURNS + 1);
    expect(readFileSync(file, "utf8")).toBe(plain);
  }, 60_000);
});
