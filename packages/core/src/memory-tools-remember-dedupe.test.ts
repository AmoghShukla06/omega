import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { agent, runAgent } from "./framework.js";
import { memoryTools, type MemoryToolsOptions } from "./memory-tools.js";
import type { JsonObject, MemoryRecord, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// (writer rememberdup): `memory_remember` wrote a second record for a fact the same owner had stored already, so
// a re-save left duplicates (and an erase dry run counted them). With a LIVE record of the same owner and tenant binding
// whose content equals the new fact after whitespace and case are normalised, the tool writes nothing and its result
// names that record (`id`, `alreadyStored.storedAt`). Another owner's record does not match, and a superseded one does not.
// Evidence class: deterministic fixtures through the public tool on InMemoryMemoryStore / FileMemoryStore. Synthetic data.

/** A scripted model: calls `toolName` with `args` on its first turn, then echoes the tool result. */
function scripted(toolName: string, args: Record<string, unknown>): ModelProvider & { readonly results: string[] } {
  const results: string[] = [];
  return {
    id: "scripted",
    supports: ["text"],
    results,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const last = [...request.messages].reverse().find((message) => message.role === "tool");
      if (last === undefined) return { content: "", toolCalls: [{ id: `call_${toolName}`, name: toolName, arguments: args as JsonObject }] };
      const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
      results.push(text);
      return { content: `done: ${text}` };
    }
  } as ModelProvider & { readonly results: string[] };
}

interface RememberResult {
  readonly ok: boolean;
  readonly id?: string;
  readonly checkedAgainst?: string;
  readonly alreadyStored?: { readonly storedAt?: string };
  readonly error?: string;
}

interface Run { readonly userId?: string; readonly workspaceId?: string; readonly orgId?: string; readonly sessionId?: string }

async function remember(store: MemoryStore, fact: string, run: Run, options: Omit<MemoryToolsOptions, "store"> = {}, replaces?: string[]): Promise<{ text: string; result: RememberResult }> {
  const tools = memoryTools({ store, ...options });
  const provider = scripted("memory_remember", { fact, ...(replaces !== undefined ? { replaces } : {}) });
  await runAgent(agent({ name: "Concierge", instructions: "Save facts.", model: "scripted", tools }), "Remember it.", {
    providers: [provider],
    memory: store,
    run: { sessionId: "s1", ...run }
  });
  const text = provider.results[0]!;
  return { text, result: JSON.parse(text) as RememberResult };
}

function bare(): InMemoryMemoryStore {
  return new InMemoryMemoryStore({ embedder: null, lexical: null, selector: null, graph: false });
}

async function recordsWith(store: MemoryStore, needle: string): Promise<MemoryRecord[]> {
  const fold = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();
  return (await store.list()).filter((record) => fold(record.content) === fold(needle));
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function fileStore(): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-remember-dedupe-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, "memory.json"));
}

const DANA = { userId: "dana" } as const;
const FACT = "Dana's locker is number 14.";

describe("memory_remember: a second identical fact is not stored again", () => {
  it("dana remembers the same fact twice: one record, and the second result names the stored record and its time", async () => {
    const store = bare();
    const first = await remember(store, FACT, DANA);
    expect(first.result.ok).toBe(true);
    expect(Object.keys(first.result).sort()).toEqual(["checkedAgainst", "id", "ok"]);
    const second = await remember(store, FACT, DANA);
    const records = await recordsWith(store, FACT);
    expect(records).toHaveLength(1);
    expect(second.result).toEqual({ ok: true, id: first.result.id, checkedAgainst: first.result.checkedAgainst, alreadyStored: { storedAt: records[0]!.createdAt } });
  });

  it("a FileMemoryStore re-save says the fact was read back from disk", async () => {
    const store = await fileStore();
    const first = await remember(store, FACT, DANA);
    const second = await remember(store, FACT, DANA);
    expect((await recordsWith(store, FACT)).length).toBe(1);
    expect(second.result).toMatchObject({ ok: true, id: first.result.id, checkedAgainst: "disk", alreadyStored: {} });
  });

  it("a re-save that differs only in case and whitespace still leaves one record", async () => {
    const store = bare();
    const first = await remember(store, FACT, DANA);
    const second = await remember(store, "  dana's   LOCKER is\tnumber 14.  ", DANA);
    expect((await recordsWith(store, FACT)).length).toBe(1);
    expect(second.result.id).toBe(first.result.id);
    expect(second.result.alreadyStored).toBeDefined();
  });

  it("a different fact is a second record, and its result has no alreadyStored field", async () => {
    const store = bare();
    await remember(store, FACT, DANA);
    const other = await remember(store, "Dana's locker is number 15.", DANA);
    expect(other.result.ok).toBe(true);
    expect(other.result).not.toHaveProperty("alreadyStored");
    const dana = (await store.list("user")).filter((record) => record.ownerId === "dana");
    expect(dana).toHaveLength(2);
  });

  it("lee remembering dana's identical sentence gets lee's own record, and lee's result holds nothing of dana's", async () => {
    const store = bare();
    const sentence = "My locker is number 14.";
    const dana = await remember(store, sentence, DANA);
    const lee = await remember(store, sentence, { userId: "lee" });
    expect(lee.result.ok).toBe(true);
    expect(lee.result).not.toHaveProperty("alreadyStored");
    expect(lee.result.id).not.toBe(dana.result.id);
    expect(lee.text).not.toContain(dana.result.id!);
    expect(lee.text).not.toMatch(/dana/iu);
    const owners = (await recordsWith(store, sentence)).map((record) => record.ownerId).sort();
    expect(owners).toEqual(["dana", "lee"]);
  });

  it("the same owner id in another organization is another tenant: a second record", async () => {
    const store = bare();
    const a = await remember(store, FACT, { userId: "dana", orgId: "org-a" });
    const b = await remember(store, FACT, { userId: "dana", orgId: "org-b" });
    expect(b.result).not.toHaveProperty("alreadyStored");
    expect(b.result.id).not.toBe(a.result.id);
    expect((await recordsWith(store, FACT)).map((record) => record.orgId).sort()).toEqual(["org-a", "org-b"]);
    const again = await remember(store, FACT, { userId: "dana", orgId: "org-a" });
    expect(again.result).toMatchObject({ id: a.result.id, alreadyStored: {} });
  });

  it("workspace scope: the same workspace matches, another workspace does not", async () => {
    const store = bare();
    const options = { scope: "workspace" } as const;
    const first = await remember(store, "The release branch is rc-7.", { workspaceId: "w1" }, options);
    const again = await remember(store, "the release branch is RC-7.", { workspaceId: "w1" }, options);
    expect(again.result).toMatchObject({ ok: true, id: first.result.id, alreadyStored: {} });
    const elsewhere = await remember(store, "The release branch is rc-7.", { workspaceId: "w2" }, options);
    expect(elsewhere.result).not.toHaveProperty("alreadyStored");
    expect((await recordsWith(store, "The release branch is rc-7.")).map((record) => record.workspaceId).sort()).toEqual(["w1", "w2"]);
  });

  it("a match superseded through `replaces` is not live: remembering it again writes a new record", async () => {
    const store = bare();
    const old = await remember(store, FACT, DANA);
    await remember(store, "Dana's locker is number 15.", DANA, {}, [old.result.id!]);
    const back = await remember(store, FACT, DANA);
    expect(back.result.ok).toBe(true);
    expect(back.result).not.toHaveProperty("alreadyStored");
    expect(back.result.id).not.toBe(old.result.id);
    expect(await recordsWith(store, FACT)).toHaveLength(2);
  });

  it("a match whose metadata names a successor (`supersededBy`) is not live: a new record", async () => {
    const store = bare();
    const held = await store.put({ scope: "user", ownerId: "dana", kind: "semantic", content: FACT, tags: ["memory_tools"], importance: 0.8, metadata: { supersededBy: "mem_successor" } });
    const out = await remember(store, FACT, DANA);
    expect(out.result).not.toHaveProperty("alreadyStored");
    expect(out.result.id).not.toBe(held.id);
    expect(await recordsWith(store, FACT)).toHaveLength(2);
  });

  it("an expired match is not live: a new record", async () => {
    const store = bare();
    const held = await store.put({ scope: "user", ownerId: "dana", kind: "semantic", content: FACT, tags: ["memory_tools"], importance: 0.8, metadata: { expiresAt: "2001-01-01T00:00:00.000Z" } });
    const out = await remember(store, FACT, DANA);
    expect(out.result).not.toHaveProperty("alreadyStored");
    expect(out.result.id).not.toBe(held.id);
  });
});

// (writer dedupfix): a memory_remember that carries `replaces` is a correction, so the identical-fact check does
// not answer it, even when its text equals another live fact of the owner. Guard for the core form the chat tool matches.
describe("memory_remember: a correction (`replaces`) is stored even when its text equals another live fact", () => {
  it("replaces:[Lisbon] with the text of the live Porto fact writes a new record that supersedes Lisbon, with no alreadyStored", async () => {
    const store = bare();
    const lisbon = await remember(store, "Dana lives in Lisbon.", DANA);
    const porto = await remember(store, "Dana lives in Porto.", DANA);
    const out = await remember(store, "Dana lives in Porto.", DANA, {}, [lisbon.result.id!]);
    expect(out.result.ok).toBe(true);
    expect(out.result).not.toHaveProperty("alreadyStored");
    expect(out.result.id).not.toBe(porto.result.id);
    const written = (await recordsWith(store, "Dana lives in Porto.")).find((record) => record.id === out.result.id);
    expect(written?.metadata).toMatchObject({ supersedes: [lisbon.result.id] });
  });
});
