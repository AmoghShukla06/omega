// A dream saves a copy of the store beside it, for its undo. The records a chat writes by itself are trimmed later
// (automatic-records.ts), and no erase can name a trimmed record: so the trim itself takes it out of that copy.
import { createDecipheriv, createHmac } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DreamingEngine, FileDreamReceiptStore } from "../dreaming/index.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import type { MemoryRecord } from "../types.js";
import { MemoryFileCipher } from "./memory-file-encryption.js";
import { FileMemoryStore } from "./memory.js";

type Draft = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const LIMIT = 9;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** What a chat with a finished task writes by itself, on a subject no other record has. */
const episode = (n: number): Draft => ({
  scope: "workspace",
  workspaceId: "proj",
  agentId: "omega-chat",
  kind: "episodic",
  content: `Task [completed|verify:skipped]: fix the login parser in quartzmodule part ${n}`,
  tags: ["episode", "task-outcome"],
  importance: 0.3,
  metadata: { via: "living-memory", status: "completed", verifyVerdict: "skipped", runId: `t${n}` },
});
const question = (n: number): Draft => ({
  scope: "session",
  sessionId: "long",
  workspaceId: "proj",
  agentId: "omega-chat",
  content: `question number ${n}`,
  tags: ["conversation"],
  importance: 0.3,
  metadata: { runId: `r${n}`, turnRole: "user" },
});
const fact = (content: string): Draft => ({
  scope: "workspace",
  workspaceId: "proj",
  agentId: "omega-chat",
  content,
  tags: ["user-fact"],
  importance: 0.9,
});

async function project(encryption?: false) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-automatic-records-dream-"));
  dirs.push(dir);
  const file = path.join(dir, "chat-memory.json"),
    receipts = `${file}.dreams.json`;
  return {
    dir,
    file,
    receipts,
    undo: (dreamId: string) => path.join(`${receipts}.undo`, `${dreamId}.undo.enc`),
    store: new FileMemoryStore(file, {
      automaticRecordLimit: LIMIT,
      ...(encryption === false ? { encryption } : {}),
    }),
  };
}

/** The text of every file under `dir`, opened with the store's own key; the store file an undo holds is opened too. */
async function allText(dir: string, file: string): Promise<string> {
  const texts: string[] = [];
  const open = async (raw: string): Promise<string> => {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return raw;
    }
    let text = await new MemoryFileCipher(file).open(raw).catch(() => raw);
    if (parsed.omegaDreamReceiptsEncrypted === 1) {
      const label = "omega-memory-dream-receipts/v1",
        part = (name: string) => Buffer.from(parsed[name] as string, "base64"),
        key = Buffer.from(await new FileMemoryStore(file).exportEncryptionKey(), "base64");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        createHmac("sha256", key).update(label).digest(),
        part("iv"),
        { authTagLength: 16 },
      );
      decipher.setAAD(Buffer.from(label)).setAuthTag(part("tag"));
      text = Buffer.concat([decipher.update(part("data")), decipher.final()]).toString("utf8");
    }
    const bytes = (JSON.parse(text) as { priorFileBytesBase64?: string }).priorFileBytesBase64;
    return bytes === undefined
      ? text
      : text + (await open(Buffer.from(bytes, "base64").toString("utf8")));
  };
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }))
    if (entry.isFile() && !entry.name.endsWith(".key"))
      texts.push(await open(await readFile(path.join(entry.parentPath, entry.name), "utf8")));
  return texts.join("\n");
}
const mentions = (text: string): string[] =>
  [...new Set(text.match(/quartzmodule part \d/g) ?? [])].sort();
const contents = async (store: FileMemoryStore): Promise<string[]> =>
  (await store.list()).map((record) => record.content);

describe("automaticRecordLimit after a dream", { timeout: 60_000 }, () => {
  it.each([
    ["a sealed", undefined],
    ["a clear-text", false as const],
  ])(
    "leaves no text of a trimmed record beside %s store, before or after an erase",
    async (_, encryption) => {
      const { dir, file, store, undo } = await project(encryption);
      for (let n = 1; n <= 8; n += 1) await store.put(episode(n));
      // Without the episodes' own text in a lesson the dream writes: that is a record of its own, which stays.
      const dream = await new DreamingEngine({ store }).runDreamCycle({ minClusterSize: 99 });
      expect(dream.reversible).toBe(true);
      const dreamt = (await store.list()).map((record) => record.id);
      expect(mentions(await allText(path.dirname(undo(dream.dreamId)), file))).toHaveLength(8);
      for (let n = 1; n <= 5; n += 1) await store.put(question(n));
      const left = (await store.list()).filter((record) => record.content.includes("quartzmodule"));
      expect(left).toHaveLength(LIMIT - 5);
      expect(mentions(await allText(dir, file))).toEqual(
        left.map((record) => record.content.match(/quartzmodule part \d/)![0]).sort(),
      );
      // The log entry of the snapshot the dream took named every record, each with a hash of it.
      const held = new Set((await store.list()).map((record) => record.id));
      const log = JSON.stringify(await store.listOperations());
      expect(dreamt.filter((id) => log.includes(id))).toEqual(dreamt.filter((id) => held.has(id)));
      expect(log).toContain('"kind":"snapshot.create"');
      for (const record of await store.list())
        expect(await verifiablyDeleteMemory(store, record.id)).toMatchObject({ verified: true });
      expect(await allText(dir, file)).not.toContain("quartzmodule");
    },
  );

  it("still undoes the dream, and brings no trimmed record back", async () => {
    const { store } = await project();
    for (let n = 1; n <= 8; n += 1) await store.put(episode(n));
    for (let n = 1; n <= 2; n += 1) await store.put(fact("the staging port is 8123"));
    const before = await contents(store);
    const engine = new DreamingEngine({ store });
    const dream = await engine.runDreamCycle();
    expect(dream.metrics).toMatchObject({ duplicatesPruned: 1, abstractionsCreated: 1 });
    const questions = [1, 2, 3, 4].map(question);
    for (const record of questions) await store.put(record);
    const dreamt = await contents(store);
    const trimmed = before.filter((text) => !dreamt.includes(text));
    expect(trimmed).toEqual([1, 2, 3].map((n) => episode(n).content));
    await engine.rollbackDreamCycle(dream.dreamId);
    expect((await contents(store)).sort()).toEqual(
      [
        ...before.filter((text) => !trimmed.includes(text)),
        ...questions.map((record) => record.content),
      ].sort(),
    );
    expect(await store.erasedIds()).toEqual([]);
  });

  it("still trims the records a dream only weighed again, and not one a person changed", async () => {
    const { dir, file, store } = await project();
    for (let n = 1; n <= 4; n += 1) {
      const said = `the quartzmodule part ${n} parser lives in the src folder`;
      const turn = { ...question(n), content: said };
      await store.put(turn);
      await store.put({
        ...turn,
        content: `You said ${said}.`,
        metadata: { ...turn.metadata, turnRole: "assistant" },
      });
    }
    const changed = (await store.list())[1]!;
    await store.update(changed.id, { content: "corrected by a person" });
    const dream = await new DreamingEngine({ store }).runDreamCycle();
    expect(dream.metrics.echoesDemoted + dream.metrics.reweightedRecords).toBeGreaterThan(2);
    for (let n = 5; n <= 20; n += 1) await store.put(question(n));
    expect((await contents(store)).sort()).toEqual(
      [
        "corrected by a person",
        ...Array.from({ length: LIMIT }, (_, n) => question(20 - n).content),
      ].sort(),
    );
    expect(mentions(await allText(dir, file))).toEqual(["quartzmodule part 1"]);
  });

  it("rewrites the undo file for the first trim only", async () => {
    const { store, undo } = await project();
    for (let n = 1; n <= 8; n += 1) await store.put(episode(n));
    const dream = await new DreamingEngine({ store }).runDreamCycle();
    const written = async () => {
      const { ino, mtimeMs, size } = await stat(undo(dream.dreamId));
      return { ino, mtimeMs, size };
    };
    const whole = await written();
    await store.put(question(1));
    expect(await written()).toEqual(whole);
    await store.put(question(2));
    const cleaned = await written();
    expect(cleaned.size).toBeLessThan(whole.size / 2);
    for (let n = 3; n <= 20; n += 1) await store.put(question(n));
    expect(await written()).toEqual(cleaned);
  });

  it("keeps the records while their copy cannot be cleaned, and trims them with the first write after", async () => {
    const { dir, file, store, undo } = await project();
    for (let n = 1; n <= 8; n += 1) await store.put(episode(n));
    const dream = await new DreamingEngine({ store }).runDreamCycle({ minClusterSize: 99 });
    const saved = await readFile(undo(dream.dreamId), "utf8");
    await writeFile(undo(dream.dreamId), saved.slice(0, 100));
    for (let n = 1; n <= 3; n += 1) await store.put(question(n));
    expect(await contents(store)).toHaveLength(11);
    await writeFile(undo(dream.dreamId), saved);
    // Another dream is running: it is about to save a copy of the store as it was when it began.
    await writeFile(`${file}.dream.lock`, "{}");
    await store.put(question(4));
    expect(await contents(store)).toHaveLength(12);
    await rm(`${file}.dream.lock`);
    await store.put(question(5));
    expect(await contents(store)).toHaveLength(LIMIT);
    expect(mentions(await allText(dir, file))).toHaveLength(4);
  });

  it("does not save a record in the undo that was erased while the dream ran", async () => {
    const { dir, file, store, receipts } = await project();
    for (let n = 1; n <= 3; n += 1) await store.put(episode(n));
    const gone = await store.put(fact("the garnetword is in the drawer"));
    const dream = await new DreamingEngine({ store }).runDreamCycle({
      synthesizer: {
        synthesizeAbstraction: async () => {
          await verifiablyDeleteMemory(store, gone.id);
          return { content: "Parser work." };
        },
      },
    });
    expect(await store.erasedIds()).toEqual([gone.id]);
    expect(
      await new FileDreamReceiptStore(receipts, { keyStore: store }).get(dream.dreamId),
    ).toMatchObject({
      reversible: true,
      undo: { addedRecordIds: dream.abstractions.map((entry) => entry.summaryRecordId) },
    });
    expect(await allText(dir, file)).not.toContain("garnetword");
  });
});
