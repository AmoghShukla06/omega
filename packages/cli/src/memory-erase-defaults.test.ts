import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";

const MEMORY = ".omega/memory.json";
const CHAT = ".omega/chat-memory.json";
const home = process.cwd();
type MemoryWrite = Parameters<FileMemoryStore["put"]>[0];
let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-erase-defaults-")));
  await mkdir(path.join(dir, ".omega"));
  vi.stubEnv("OMEGA_HOME", path.join(dir, "home"));
  vi.stubEnv("OMEGA_CHAT_STATE_DIR", undefined);
  process.chdir(dir);
});

afterEach(async () => {
  process.chdir(home);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function run(...args: string[]) {
  let stdout = "";
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  const code = await memoryCommand(args, {
    stdin: process.stdin,
    stdout: {
      write: (chunk: string) => {
        stdout += chunk;
        return true;
      },
    },
  });
  return { code, stdout, stderr };
}

const note = (content: string, fields: Partial<MemoryWrite> = {}): MemoryWrite => ({
  scope: "user",
  ownerId: "dana",
  content,
  importance: 0.6,
  tags: [],
  ...fields,
});

const contents = async (file: string): Promise<unknown[]> =>
  (await new FileMemoryStore(file).list(undefined, { allTenants: true })).map(
    (record) => record.content,
  );

describe("omega memory erase without --store", () => {
  it("erases what omega memory put stored, so omega memory list is empty", async () => {
    await run(
      "put",
      "--content",
      "Dana's code is 4417.",
      "--importance",
      "0.6",
      "--scope",
      "user",
      "--owner-id",
      "dana",
    );
    expect((await run("list", "--user", "dana")).stdout).toContain("4417");

    const erased = await run("erase", "--user", "dana");
    expect(erased.code).toBe(0);
    expect(erased.stdout).toContain("erase: 1 record match (owner dana) in memory.json");
    expect(erased.stdout).toContain("1 erased, 1 verified");

    const listed = await run("list", "--user", "dana", "--json");
    expect(listed.stdout).not.toContain("4417");
    expect(await contents(MEMORY)).toEqual([]);
    expect(existsSync(CHAT)).toBe(false);
  });

  it("erases a match in both the memory store and the chat's store, one receipt each", async () => {
    const { id } = await new FileMemoryStore(MEMORY).put(note("Dana's code is 4417."));
    // A copy of the store file, so both stores hold the record under one id.
    for (const name of await readdir(".omega")) {
      await copyFile(`.omega/${name}`, `.omega/chat-${name}`);
    }
    await new FileMemoryStore(MEMORY).put(note("Ezra sits by the window.", { ownerId: "ezra" }));

    const preview = await run("erase", "--user", "dana", "--dry-run", "--json");
    expect(JSON.parse(preview.stdout)).toMatchObject({ matched: 2, stores: [MEMORY, CHAT] });
    expect(await contents(CHAT)).toHaveLength(1);

    const erased = await run("erase", "--user", "dana");
    expect(erased.code).toBe(0);
    expect(erased.stdout).toContain(
      "2 records match (owner dana) in memory.json and chat-memory.json",
    );
    expect(erased.stdout).toContain("2 erased, 2 verified");
    expect(await contents(MEMORY)).toEqual(["Ezra sits by the window."]);
    expect(await contents(CHAT)).toEqual([]);
    const receipts = (await readdir(".omega/erase-receipts")).sort();
    expect(receipts).toEqual([`${id}.2.json`, `${id}.json`]);

    expect(await run("erase", "--verify-receipts")).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("2 receipts re-checked: 2 verified"),
    });
    // The text back in either store fails the re-check.
    await new FileMemoryStore(CHAT).put(note("Dana's code is 4417."));
    expect((await run("erase", "--verify-receipts")).code).toBe(3);
  });

  it("does not call a record verified while the other store still holds its text", async () => {
    await new FileMemoryStore(MEMORY).put(
      note("Dana's code is 4417.", { workspaceId: "w-1", sessionId: "s-1" }),
    );
    // Not named by the selection, and the erasure could own it: dana's record in another session.
    const kept = await new FileMemoryStore(CHAT).put(
      note("Dana's code is 4417.", { sessionId: "s-2" }),
    );
    // Another user's own record with the same text is not dana's copy, and is not named.
    const other = await new FileMemoryStore(CHAT).put(
      note("Dana's code is 4417.", { ownerId: "lee", sessionId: "s-3" }),
    );
    const erased = await run("erase", "--workspace-id", "w-1");
    expect(erased.stdout).toContain("1 erased, 0 verified");
    expect(erased.code).toBe(3);
    expect(erased.stdout).toContain(`a copy is still held by record ${kept.id}`);
    expect(erased.stdout).not.toContain(other.id);
    const [file] = await readdir(".omega/erase-receipts");
    const receipt = JSON.parse(await readFile(path.join(".omega/erase-receipts", file!), "utf8"));
    expect(receipt).toMatchObject({ deleted: true, verified: false });
  });

  it("covers the files the user's chat config routes memory to", async () => {
    await mkdir("home");
    const routed = path.join(dir, "elsewhere.json");
    await writeFile(
      path.join("home", "config.json"),
      JSON.stringify({ memory: { backends: [{ type: "file", path: routed, scopes: ["user"] }] } }),
    );
    await new FileMemoryStore(routed).put(note("Dana's code is 4417."));
    const erased = await run("erase", "--user", "dana");
    expect(erased.code).toBe(0);
    expect(erased.stdout).toContain("in elsewhere.json");
    expect(await contents(routed)).toEqual([]);
  });

  it("keeps to --store when it is given, and names every default store when nothing matches", async () => {
    await new FileMemoryStore(MEMORY).put(note("Dana's code is 4417."));
    await new FileMemoryStore(CHAT).put(note("Dana walks to work."));
    expect((await run("erase", "--user", "dana", "--store", CHAT)).stdout).toContain(
      "1 erased, 1 verified",
    );
    expect(await contents(MEMORY)).toEqual(["Dana's code is 4417."]);

    const none = await run("erase", "--user", "nobody");
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("no record in memory.json or chat-memory.json matches");
  });
});
