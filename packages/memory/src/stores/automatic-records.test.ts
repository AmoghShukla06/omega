// The records a chat writes by itself are bounded (automatic-records.ts): the cost of a turn stays flat however long a
// project is used, and nothing a person asked to keep is removed. The tests count bytes, records and log entries.
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import type { MemoryRecord } from "../types.js";
import { MemoryFileCipher } from "./memory-file-encryption.js";
import { FileMemoryStore } from "./memory.js";

type Draft = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
type Document = { records: MemoryRecord[]; operations: { kind: string; memoryId?: string }[] };

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function memoryFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-automatic-records-"));
  dirs.push(dir);
  return path.join(dir, "chat-memory.json");
}

const pad = (n: number): string => String(n).padStart(4, "0");
/** The two turn records and the task episode one chat turn writes, as the runtime and the chat write them. */
const turn = (n: number, more: Partial<MemoryRecord> = {}): Draft[] => [
  {
    scope: "session",
    sessionId: "long",
    workspaceId: "proj",
    agentId: "omega-chat",
    content: `question ${pad(n)}`,
    tags: ["conversation"],
    importance: 0.3,
    metadata: {
      runId: `run_${pad(n)}`,
      turnRole: "user",
      source: { timestamp: "2026-01-01T00:00:00.000Z" },
    },
    ...more,
  },
  {
    scope: "session",
    sessionId: "long",
    workspaceId: "proj",
    agentId: "omega-chat",
    content: `answer ${pad(n)}`,
    tags: ["conversation"],
    importance: 0.3,
    metadata: {
      runId: `run_${pad(n)}`,
      turnRole: "assistant",
      source: { timestamp: "2026-01-01T00:00:00.000Z" },
    },
    ...more,
  },
  {
    scope: "workspace",
    workspaceId: "proj",
    agentId: "omega-chat",
    content: `Task [completed|verify:skipped]: question ${pad(n)}`,
    tags: ["episode", "task-outcome", "verified-outcome"],
    importance: 0.3,
    metadata: {
      via: "living-memory",
      sessionId: "long",
      status: "completed",
      verifyVerdict: "skipped",
      trajectoryId: `trj-${pad(n)}`,
      runId: `run_${pad(n)}`,
    },
    ...more,
  },
];
const fact = (content: string, more: Partial<MemoryRecord> = {}): Draft => ({
  scope: "workspace",
  workspaceId: "proj",
  agentId: "omega-chat",
  content,
  tags: ["user-fact", "conversation"],
  importance: 0.9,
  metadata: { sessionId: "long", via: "tui-remember" },
  ...more,
});
const query = (text: string) => ({
  text,
  scopes: ["session" as const, "workspace" as const],
  sessionId: "long",
  workspaceId: "proj",
  agentId: "omega-chat",
  limit: 8,
});
const contents = async (store: FileMemoryStore): Promise<string[]> =>
  (await store.list()).map((record) => record.content);
async function onDisk(file: string): Promise<{ text: string; document: Document }> {
  const text = await new MemoryFileCipher(file).open(await readFile(file, "utf8"));
  return { text, document: JSON.parse(text) as Document };
}

// Every write seals and syncs a file, which a busy machine does slowly.
describe("automaticRecordLimit", { timeout: 60_000 }, () => {
  it("writes, holds and ranks the same amount per turn after 10 turns and after 40", async () => {
    const file = await memoryFile(),
      store = new FileMemoryStore(file, { automaticRecordLimit: 15 });
    const perTurn = async (n: number) => {
      let written = 0;
      for (const record of turn(n)) {
        await store.put(record);
        written += (await stat(file)).size;
      }
      await store.search(query(`question ${pad(n)}`));
      return {
        written,
        ranked: store.lastRecallPool()!.scored,
        entries: (await store.listOperations()).length,
      };
    };
    for (let n = 1; n < 10; n += 1) await perTurn(n);
    const early = await perTurn(10);
    for (let n = 11; n < 40; n += 1) await perTurn(n);
    const late = await perTurn(40);
    expect(late).toEqual(early);
    expect(late).toMatchObject({ ranked: 15, entries: 15 });
  });

  it("removes the oldest first, and leaves nothing of them in the file", async () => {
    const file = await memoryFile(),
      store = new FileMemoryStore(file, { automaticRecordLimit: 6 });
    for (let n = 1; n <= 5; n += 1) for (const record of turn(n)) await store.put(record);
    expect((await contents(store)).filter((text) => text.startsWith("answer"))).toEqual([
      "answer 0004",
      "answer 0005",
    ]);
    const { text, document } = await onDisk(file);
    expect(text).not.toMatch(/000[123]/);
    expect(document.operations.map((entry) => entry.memoryId).sort()).toEqual(
      document.records.map((record) => record.id).sort(),
    );
  });

  it("holds the text of an automatic record once, and logs any other record as before", async () => {
    const file = await memoryFile(),
      store = new FileMemoryStore(file, { automaticRecordLimit: 30 });
    for (const record of turn(1)) await store.put(record);
    const kept = await store.put(fact("the staging port is 8123"));
    const { text } = await onDisk(file);
    expect(text.split("answer 0001")).toHaveLength(2);
    const [logged] = await store.listOperations({ memoryId: kept.id });
    expect(logged?.after).toMatchObject({ content: "the staging port is 8123" });
    const answer = (await store.list()).find((record) => record.content === "answer 0001")!;
    const [entry] = await store.history(answer.id);
    expect(entry).toMatchObject({
      kind: "record.put",
      memoryId: answer.id,
      after: { id: answer.id, scope: "session", sessionId: "long" },
    });
  });

  it("never removes what a person or a review touched, and does not count it", async () => {
    const file = await memoryFile(),
      store = new FileMemoryStore(file, { automaticRecordLimit: 3 });
    const [question, answer, episode] = [turn(1)[0]!, turn(1)[1]!, turn(1)[2]!];
    const keep = [
      fact("remembered fact"),
      {
        ...question,
        content: "always answer in French",
        tags: ["conversation", "standing-directive"],
        metadata: { ...question.metadata, standingDirective: { kind: "directive", role: "user" } },
      },
      { ...question, content: "pinned by tag", tags: ["conversation", "pinned"] },
      { ...answer, content: "pinned by field", metadata: { ...answer.metadata, pinned: true } },
      {
        ...answer,
        content: "held for review",
        metadata: { ...answer.metadata, omegaQuarantine: { quarantined: true } },
      },
      { ...question, content: "put by hand", metadata: {} },
      { ...question, content: "a turn shared with the team", scope: "workspace" as const },
      {
        ...episode,
        content: "an episode of another tool",
        metadata: { ...episode.metadata, via: "import" },
      },
    ];
    for (const record of keep) await store.put(record);
    const updated = await store.put({ ...answer, content: "first wording" });
    await store.update(updated.id, { content: "corrected by a person" });
    const [linked, target] = [
      await store.put({ ...episode, content: "linked episode" }),
      await store.put(fact("link target")),
    ];
    await store.createLink({ sourceId: linked.id, targetId: target.id, kind: "supports" });
    for (let n = 2; n <= 12; n += 1) for (const record of turn(n)) await store.put(record);
    const held = await contents(store);
    expect(held).toEqual(
      expect.arrayContaining([
        ...keep.map((record) => record.content),
        "corrected by a person",
        "linked episode",
        "link target",
      ]),
    );
    expect(held.filter((text) => /00\d\d$/.test(text)).sort()).toEqual([
      "Task [completed|verify:skipped]: question 0012",
      "answer 0012",
      "question 0012",
    ]);
  });

  it("counts each owner, workspace and organization by itself", async () => {
    const store = new FileMemoryStore(await memoryFile(), { automaticRecordLimit: 3 });
    for (const record of turn(1, { ownerId: "ada" })) await store.put(record);
    for (const record of turn(2, { workspaceId: "other" })) await store.put(record);
    for (const record of turn(3, { orgId: "acme" })) await store.put(record);
    for (let n = 4; n <= 9; n += 1) for (const record of turn(n)) await store.put(record);
    expect((await contents(store)).filter((text) => text.startsWith("answer"))).toEqual([
      "answer 0001",
      "answer 0002",
      "answer 0003",
      "answer 0009",
    ]);
  });

  it("bounds the text as well as the number, and always keeps the record just written", async () => {
    const store = new FileMemoryStore(await memoryFile(), { automaticRecordLimit: 4 });
    const answer = (n: number, length: number): Draft => ({
      ...turn(n)[1]!,
      content: `answer ${pad(n)} ${"x".repeat(length)}`,
    });
    for (let n = 1; n <= 4; n += 1) await store.put(answer(n, 1500));
    expect((await contents(store)).map((text) => text.slice(0, 11))).toEqual([
      "answer 0003",
      "answer 0004",
    ]);
    await store.put(answer(5, 9000));
    expect((await contents(store)).map((text) => text.slice(0, 11))).toEqual(["answer 0005"]);
  });

  it("brings a file an earlier release let grow under the limit with the first turn, and keeps its facts", async () => {
    const file = await memoryFile(),
      before = new FileMemoryStore(file);
    await before.put(fact("the staging port is 8123"));
    for (let n = 1; n <= 20; n += 1) for (const record of turn(n)) await before.put(record);
    const grown = (await stat(file)).size,
      store = new FileMemoryStore(file, { automaticRecordLimit: 6 });
    await store.put(turn(21)[0]!);
    expect((await stat(file)).size).toBeLessThan(grown / 4);
    expect(await contents(store)).toHaveLength(7);
    expect((await store.search(query("which port is staging on")))[0]?.record.content).toBe(
      "the staging port is 8123",
    );
    // A store without the option (an earlier release has none) reads and extends the same file.
    const back = new FileMemoryStore(file);
    await back.put(turn(22)[1]!);
    expect(await contents(back)).toHaveLength(8);
    expect(back.loadReport()?.unreadable).toEqual([]);
  });

  it("keeps the limit when two stores write one file, and removes nothing on a write that fails", async () => {
    const file = await memoryFile(),
      [one, two] = [1, 2].map(() => new FileMemoryStore(file, { automaticRecordLimit: 6 })) as [
        FileMemoryStore,
        FileMemoryStore,
      ];
    for (let n = 1; n <= 6; n += 1)
      await Promise.all(turn(n).map((record, index) => (index % 2 === 0 ? one : two).put(record)));
    expect(await contents(one)).toHaveLength(6);
    const sorted = async (store: FileMemoryStore) => (await contents(store)).sort();
    const held = await sorted(one);
    await expect(one.put(turn(7)[0]!, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(await sorted(one)).toEqual(held);
    expect(await sorted(new FileMemoryStore(file))).toEqual(held);
  });

  it("erases a kept automatic record with a verified receipt, and a removed one stays erasable by id", async () => {
    const file = await memoryFile(),
      store = new FileMemoryStore(file, { automaticRecordLimit: 3 });
    const first = await store.put(turn(1)[0]!);
    for (const record of turn(2)) await store.put(record);
    const kept = (await store.list()).find((record) => record.content === "answer 0002")!;
    expect(await verifiablyDeleteMemory(store, kept.id)).toMatchObject({
      deleted: true,
      verified: true,
    });
    expect((await onDisk(file)).text).not.toContain("answer 0002");
    expect((await store.list()).some((record) => record.id === first.id)).toBe(false);
    await store.delete(first.id, { redactContent: true });
    expect(await store.erasedIds()).toEqual(expect.arrayContaining([first.id, kept.id]));
  });

  it("changes nothing without the option, and refuses a limit that is not a positive integer", async () => {
    const store = new FileMemoryStore(await memoryFile());
    for (let n = 1; n <= 5; n += 1) for (const record of turn(n)) await store.put(record);
    expect(await contents(store)).toHaveLength(15);
    expect((await store.listOperations())[0]?.after).toMatchObject({ content: "question 0001" });
    for (const automaticRecordLimit of [0, -1, 1.5, Number.NaN, "600" as unknown as number]) {
      expect(() => new FileMemoryStore("unused.json", { automaticRecordLimit })).toThrow(
        "automaticRecordLimit is a positive integer.",
      );
    }
  });
});
