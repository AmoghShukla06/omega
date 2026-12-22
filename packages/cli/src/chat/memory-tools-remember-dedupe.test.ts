import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  type MemoryRecord,
  type MemoryStore,
} from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { createChatMemoryTools } from "./memory-tools.js";

// (writer rememberdup): the chat `remember` tool wrote a second record for a fact the same owner had stored
// already. In a live take the agent re-saved three facts it had saved earlier, leaving duplicate records that the erase
// dry run counted. With a LIVE record of the same binding (scope, owner, organization, workspace, session as the call
// writes it) whose content equals the new fact after whitespace and case are normalised, the tool writes nothing and its
// result says the fact is in memory, with the record id and the time it was stored. Another owner's record does not match,
// and a superseded one does not. Evidence class: deterministic fixtures through the public tool on FileMemoryStore /
// InMemoryMemoryStore. Synthetic data only.

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function storeFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-dedupe-"));
  dirs.push(dir);
  return path.join(dir, "chat-memory.json");
}

interface RememberResult {
  readonly ok: boolean;
  readonly remembered?: string;
  readonly id?: string;
  readonly note?: string;
  readonly alreadyStored?: { readonly storedAt?: string };
}

type Deps = Parameters<typeof createChatMemoryTools>[0];
type RememberTool = ReturnType<typeof createChatMemoryTools>[number];
const TOOL_CONTEXT = {} as Parameters<RememberTool["execute"]>[1];

async function remember(
  deps: Deps,
  fact: string,
): Promise<{ text: string; result: RememberResult }> {
  const tool = createChatMemoryTools(deps).find((candidate) => candidate.name === "remember")!;
  const result = (await tool.execute({ fact }, TOOL_CONTEXT)) as unknown as RememberResult;
  return { text: JSON.stringify(result), result };
}

async function recordsWith(store: MemoryStore, needle: string): Promise<MemoryRecord[]> {
  const fold = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();
  return (await store.list()).filter((record) => fold(record.content) === fold(needle));
}

const FACT = "Dana's locker is number 14.";
const base = (memory: MemoryStore) => ({ memory, workspaceId: "acme", agentId: "omega-chat" });

describe("chat remember: a second identical fact is not stored again", () => {
  it("dana remembers the same fact twice (disk): one record, and the second result says it is in memory with its id and time", async () => {
    const memory = new FileMemoryStore(await storeFile());
    const deps = { ...base(memory), userId: "dana" };
    const first = await remember(deps, FACT);
    expect(first.result.ok).toBe(true);
    expect(Object.keys(first.result)).toEqual(["ok", "remembered", "id", "note"]);
    expect(first.result.note).toBe(
      "stored to your memory in project acme (user dana) and read back from disk; view with /memory",
    );
    const second = await remember(deps, FACT);
    const records = await recordsWith(memory, FACT);
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(second.result).toEqual({
      ok: true,
      remembered: FACT,
      id: first.result.id,
      alreadyStored: { storedAt: record!.createdAt },
      note: `already in your memory in project acme (user dana) as ${record!.id} (stored ${record!.createdAt}) and read back from disk; nothing new stored; view with /memory`,
    });
  });

  it("a re-save that differs only in case and whitespace still leaves one record", async () => {
    const memory = new InMemoryMemoryStore();
    const deps = { ...base(memory), userId: "dana" };
    const first = await remember(deps, FACT);
    const second = await remember(deps, "\tdana's  locker IS number 14. ");
    expect(await recordsWith(memory, FACT)).toHaveLength(1);
    expect(second.result.id).toBe(first.result.id);
    expect(second.result.remembered).toBe(FACT);
    expect(second.result.note).toMatch(
      /^already in your memory in project acme \(user dana\) as \S+ \(stored \S+\); this store cannot verify durability past its own cache; nothing new stored; view with \/memory$/u,
    );
  });

  it("a different fact is a second record, and its result is the ordinary save result", async () => {
    const memory = new InMemoryMemoryStore();
    const deps = { ...base(memory), userId: "dana" };
    await remember(deps, FACT);
    const other = await remember(deps, "Dana's locker is number 15.");
    expect(Object.keys(other.result)).toEqual(["ok", "remembered", "id", "note"]);
    expect((await memory.list("user")).filter((record) => record.ownerId === "dana")).toHaveLength(
      2,
    );
  });

  it("lee remembering dana's identical sentence gets lee's own record, and lee's result holds nothing of dana's", async () => {
    const memory = new FileMemoryStore(await storeFile());
    const sentence = "My locker is number 14.";
    const dana = await remember({ ...base(memory), userId: "dana" }, sentence);
    const lee = await remember({ ...base(memory), userId: "lee" }, sentence);
    expect(lee.result.ok).toBe(true);
    expect(lee.result).not.toHaveProperty("alreadyStored");
    expect(lee.result.id).not.toBe(dana.result.id);
    expect(lee.text).not.toContain(dana.result.id!);
    expect(lee.text).not.toMatch(/dana/iu);
    expect((await recordsWith(memory, sentence)).map((record) => record.ownerId).sort()).toEqual([
      "dana",
      "lee",
    ]);
  });

  it("project memory (no chat user): a re-save is one record, with the project wording", async () => {
    const memory = new FileMemoryStore(await storeFile());
    const deps = base(memory);
    const first = await remember(deps, "The project codename is ZZ1160.");
    const second = await remember(deps, "the project codename is zz1160.");
    const records = await recordsWith(memory, "The project codename is ZZ1160.");
    expect(records).toHaveLength(1);
    expect(second.result).toEqual({
      ok: true,
      remembered: "The project codename is ZZ1160.",
      id: first.result.id,
      alreadyStored: { storedAt: records[0]!.createdAt },
      note: `already in project memory as ${records[0]!.id} (stored ${records[0]!.createdAt}) and read back from disk; nothing new stored; view with /memory`,
    });
  });

  it("the binding counts: a user's record does not satisfy a project save, nor one in another project", async () => {
    const memory = new InMemoryMemoryStore();
    const sentence = "The deploy window is Friday.";
    await remember({ ...base(memory), userId: "dana" }, sentence);
    const project = await remember(base(memory), sentence);
    expect(project.result).not.toHaveProperty("alreadyStored");
    const other = await remember({ ...base(memory), workspaceId: "other-project" }, sentence);
    expect(other.result).not.toHaveProperty("alreadyStored");
    expect(
      (await recordsWith(memory, sentence))
        .map((record) => `${record.scope}:${record.workspaceId}`)
        .sort(),
    ).toEqual(["user:acme", "workspace:acme", "workspace:other-project"]);
  });

  it("a match whose metadata names a successor (`supersededBy`) is not live: a new record", async () => {
    const memory = new InMemoryMemoryStore();
    const held = await memory.put({
      scope: "user",
      ownerId: "dana",
      workspaceId: "acme",
      agentId: "omega-chat",
      content: FACT,
      tags: ["user-fact", "conversation"],
      importance: 0.9,
      metadata: { supersededBy: "mem_successor" },
    });
    const out = await remember({ ...base(memory), userId: "dana" }, FACT);
    expect(out.result).not.toHaveProperty("alreadyStored");
    expect(out.result.id).not.toBe(held.id);
    expect(await recordsWith(memory, FACT)).toHaveLength(2);
  });

  it("a match another live record replaces (`metadata.supersedes`) is not live: a new record", async () => {
    const memory = new InMemoryMemoryStore();
    const deps = { ...base(memory), userId: "dana" };
    const old = await remember(deps, FACT);
    await memory.put({
      scope: "user",
      ownerId: "dana",
      workspaceId: "acme",
      agentId: "omega-chat",
      content: "Dana's locker is number 15.",
      tags: ["user-fact", "conversation"],
      importance: 0.9,
      metadata: { supersedes: [old.result.id!] },
    });
    const back = await remember(deps, FACT);
    expect(back.result).not.toHaveProperty("alreadyStored");
    expect(back.result.id).not.toBe(old.result.id);
    expect(await recordsWith(memory, FACT)).toHaveLength(2);
  });
});

// (writer dedupfix): a remember that carries `replaces` is a correction, so the identical-fact check does not
// answer it. Before this, a correction whose text equalled ANOTHER live fact of the binding returned `alreadyStored`,
// wrote nothing and left the replaced fact live, so recall kept serving it. Core memory_remember skips its check the same
// way when the call replaces records. Evidence class: deterministic fixtures through the public tool on
// InMemoryMemoryStore. Synthetic data only.
import { supersededMemoryIds as replacedIds } from "@omega/memory/machinery";

interface CorrectionResult extends RememberResult {
  readonly replaced?: readonly string[];
}

async function correct(deps: Deps, fact: string, replaces: string[]): Promise<CorrectionResult> {
  const tool = createChatMemoryTools(deps).find((candidate) => candidate.name === "remember")!;
  return (await tool.execute({ fact, replaces }, TOOL_CONTEXT)) as unknown as CorrectionResult;
}

describe("chat remember: a correction (`replaces`) is stored even when its text equals another live fact", () => {
  const LISBON = "Dana lives in Lisbon.",
    PORTO = "Dana lives in Porto.";

  it("replaces:[Lisbon] with the text of the live Porto fact writes the correction, marks Lisbon replaced, and recall drops Lisbon", async () => {
    // The replace path does not dedupe: at BASE without the identical-fact check it writes a NEW record carrying
    // `metadata.supersedes: [Lisbon]`, so the store then holds two live "Porto" records (the earlier B and the correction).
    // This cell pins exactly that replace-path outcome.
    const memory = new InMemoryMemoryStore();
    const deps = { ...base(memory), userId: "dana" };
    const lisbon = await remember(deps, LISBON),
      porto = await remember(deps, PORTO);
    const out = await correct(deps, PORTO, [lisbon.result.id!]);
    expect(out.ok).toBe(true);
    expect(out).not.toHaveProperty("alreadyStored");
    expect(out.replaced).toEqual([lisbon.result.id]);
    expect(out.id).not.toBe(porto.result.id);
    const portos = await recordsWith(memory, PORTO);
    expect(portos.map((record) => record.id).sort()).toEqual([porto.result.id, out.id].sort());
    expect(portos.find((record) => record.id === out.id)!.metadata).toMatchObject({
      supersedes: [lisbon.result.id],
    });
    expect(replacedIds(await memory.list()).has(lisbon.result.id!)).toBe(true);
    expect(await recordsWith(memory, LISBON)).toHaveLength(1);
    const recall = createChatMemoryTools(deps).find((candidate) => candidate.name === "recall")!;
    const found = (await recall.execute(
      { query: "Where does Dana live? Lisbon Porto" },
      TOOL_CONTEXT,
    )) as { memories: string[] };
    expect(found.memories).not.toContain(LISBON);
    expect(found.memories).toContain(PORTO);
  });

  it("guard: an empty `replaces` list is no correction, so an identical re-save answers alreadyStored and writes nothing", async () => {
    const memory = new InMemoryMemoryStore();
    const deps = { ...base(memory), userId: "dana" };
    const first = await remember(deps, PORTO);
    const again = await correct(deps, PORTO, []);
    expect(again.id).toBe(first.result.id);
    expect(again.alreadyStored).toBeDefined();
    expect(await recordsWith(memory, PORTO)).toHaveLength(1);
  });

  it("guard: an identical re-save with no `replaces` answers alreadyStored with the held record", async () => {
    const memory = new InMemoryMemoryStore();
    const deps = { ...base(memory), userId: "dana" };
    const first = await remember(deps, PORTO);
    const again = await remember(deps, PORTO);
    expect(again.result).toMatchObject({ ok: true, id: first.result.id, alreadyStored: {} });
    expect(await recordsWith(memory, PORTO)).toHaveLength(1);
  });
});
