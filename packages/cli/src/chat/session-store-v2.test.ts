import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSpec, DurableRunRecord } from "@omega/core";
import {
  CHAT_SESSION_INDEX_PROTOCOL,
  CHAT_SESSION_MIGRATION_PROTOCOL,
  ChatSessionStoreV2,
  chatSessionRecordFileName,
  chatSessionStoreV2Root,
  peekChatSessionRecords
} from "./session-store-v2.js";
import {
  chatSessionSummaries,
  listChatSessionSummaries,
  loadSessionTranscript,
  openChatSessionStore,
  peekChatSessions,
  persistBackgroundArtifacts,
  persistTranscript,
  persistTuiTurnQueue,
  resolveSessionRecord,
  restoreBackgroundArtifacts,
  restoreTranscript,
  restoreTuiTurnQueue
} from "./session-controls.js";
import { bindLiveChatSession, resolveContinueTarget, switchLiveChatSession } from "./session-switch.js";
import { searchChatSessions } from "./session-search.js";
import { COMPACT_SUMMARY_FENCE_HEADER, COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import { fencedJsonString } from "@omega/memory";

const agent: AgentSpec = { id: "omega-chat", name: "Omega", instructions: "chat", model: "fixture" };

let dir: string;
let legacyPath: string;
let lines: string[];
const notify = (line: string): void => {
  lines.push(line);
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-session-store-v2-"));
  legacyPath = path.join(dir, ".omega", "chat-sessions.json");
  lines = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function v2Paths(storePath: string): { root: string; records: string; index: string; migration: string } {
  const root = chatSessionStoreV2Root(storePath);
  return {
    root,
    records: path.join(root, "records"),
    index: path.join(root, "index.json"),
    migration: path.join(root, "migration.json")
  };
}

function legacyRecord(id: string, sessionId: string, createdAt: string, extra: Record<string, unknown> = {}): DurableRunRecord {
  return {
    id,
    agent,
    input: { input: "", sessionId, workspaceId: "proj-1" },
    status: "running",
    sessionId,
    traceId: `trace-${id}`,
    createdAt,
    updatedAt: createdAt,
    checkpoints: [],
    metadata: { chatSessionId: sessionId, transcript: [], projectId: "proj-1", ...extra }
  } as unknown as DurableRunRecord;
}

/** The record files `store` opens from now on, by name. */
function recordFilesOpened(store: ChatSessionStoreV2): () => string[] {
  const read = vi.spyOn(store as unknown as { readRecordFile(file: string): Promise<unknown> }, "readRecordFile");
  return () => read.mock.calls.map(([file]) => file);
}

async function readJson(filePath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
}

describe("chatSessionRecordFileName", () => {
  it("keeps filesystem-safe ids verbatim and hash-suffixes sanitized ids so they cannot collide", () => {
    expect(chatSessionRecordFileName("durable_run_abc-123")).toBe("durable_run_abc-123.json");
    const a = chatSessionRecordFileName("weird/id");
    const b = chatSessionRecordFileName("weird:id");
    expect(a).toMatch(/^weird-id-[0-9a-f]{8}\.json$/);
    expect(b).toMatch(/^weird-id-[0-9a-f]{8}\.json$/);
    expect(a).not.toBe(b);
    expect(chatSessionRecordFileName("weird/id")).toBe(a);
  });
});

describe("ChatSessionStoreV2 layout and record IO", () => {
  it("persists one file per record, round-trips create/get/update/checkpoint, and maintains the index", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "sess-a", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-a", transcript: [], projectId: "proj-1" }
    });
    const paths = v2Paths(legacyPath);
    expect(await readdir(paths.records)).toEqual([chatSessionRecordFileName(record.id)]);

    expect((await store.get(record.id))?.id).toBe(record.id);
    const updated = await store.update(record.id, { metadata: { note: "v1" } });
    expect(updated.metadata?.note).toBe("v1");
    const checkpointed = await store.checkpoint(record.id, { status: "paused", reason: "test pause" });
    expect(checkpointed.checkpoints).toHaveLength(1);
    expect((await store.get(record.id))?.checkpoints[0]?.reason).toBe("test pause");

    const index = await readJson(paths.index);
    expect(index.protocol).toBe(CHAT_SESSION_INDEX_PROTOCOL);
    const entries = index.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: record.id, chatSessionId: "sess-a", projectId: "proj-1" });
    expect(await store.get("durable_run_missing")).toBeUndefined();
    await expect(store.update("durable_run_missing", {})).rejects.toThrow("Durable run not found: durable_run_missing");
  });

  it("rewrites ONLY the mutated record's file — other session files stay byte-identical (O(session) IO)", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const big = await store.create({
      agent,
      input: { input: "", sessionId: "sess-big" },
      metadata: { chatSessionId: "sess-big", transcript: [{ role: "user", content: "x".repeat(5000) }] }
    });
    const small = await store.create({ agent, input: { input: "", sessionId: "sess-small" }, metadata: { chatSessionId: "sess-small" } });
    const paths = v2Paths(legacyPath);
    const bigFile = path.join(paths.records, chatSessionRecordFileName(big.id));
    const bigBytesBefore = await readFile(bigFile, "utf8");

    await store.update(small.id, { metadata: { note: "touched" } });

    expect(await readFile(bigFile, "utf8")).toBe(bigBytesBefore);
    expect((await store.get(small.id))?.metadata?.note).toBe("touched");
  });

  it("masks secret-shaped tokens before a record reaches disk (red-team F3)", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const stripe = "sk_live_" + "a1B2c3D4e5F6g7H8i9J0k1L2";
    const record = await store.create({
      agent,
      input: { input: `remember ${token}`, sessionId: "sess-secret" },
      metadata: { chatSessionId: "sess-secret", transcript: [{ role: "user", content: `key ${stripe}` }] }
    });
    const onDisk = await readFile(path.join(v2Paths(legacyPath).records, chatSessionRecordFileName(record.id)), "utf8");
    expect(onDisk).not.toContain(token);
    expect(onDisk).not.toContain(stripe);
    expect(onDisk).toContain("remember");
  });

  it("masks secrets in queued prompts and in the names of their attachments, also when the session is saved again", async () => {
    const token = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const record = await new ChatSessionStoreV2(legacyPath, { notify }).create({
      agent,
      input: { input: "start", sessionId: "sess-queue" },
      metadata: { chatSessionId: "sess-queue" }
    });
    const onDisk = () => readFile(path.join(v2Paths(legacyPath).records, chatSessionRecordFileName(record.id)), "utf8");
    const queue = [{ text: `deploy with ${token}`, attachments: [{ name: `${token}.txt` }] }];
    await persistTuiTurnQueue(new ChatSessionStoreV2(legacyPath, { notify }), record.id, queue);
    expect(await onDisk()).toContain("deploy with");
    expect(await onDisk()).not.toContain(token);

    const resumed = new ChatSessionStoreV2(legacyPath, { notify });
    const restored = restoreTuiTurnQueue((await resumed.get(record.id))!) as typeof queue;
    await persistTuiTurnQueue(resumed, record.id, [...restored, { text: `then ${token}`, attachments: [] }]);
    expect(await onDisk()).toContain("then ");
    expect(await onDisk()).not.toContain(token);
  });

  it("redacts string values, never the serialized JSON: a quote after a name=value stays escaped and the record stays readable", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const inputs = [
      'export GITHUB_TOKEN="$(gh auth token)"',
      'const api_key="";',
      'set password="hunter2"',
      'curl "https://x.test/?key=abc"',
      'Reply with just OK. My config line reads: token=abcdefgh12345678" end'
    ];
    const record = await store.create({
      agent,
      input: { input: inputs[4]!, sessionId: "sess-quote" },
      metadata: { chatSessionId: "sess-quote", transcript: inputs.map((content) => ({ role: "user", content })) }
    });
    const file = path.join(v2Paths(legacyPath).records, chatSessionRecordFileName(record.id));
    const onDisk = await readFile(file, "utf8");
    expect(() => JSON.parse(onDisk)).not.toThrow();
    expect(onDisk).not.toContain("abcdefgh12345678");
    const reopened = new ChatSessionStoreV2(legacyPath, { notify });
    expect((await reopened.get(record.id))?.id).toBe(record.id);
    expect(lines.join("\n")).not.toContain("quarantined");
    expect((await readdir(v2Paths(legacyPath).records)).filter((name) => name.includes(".corrupt"))).toEqual([]);
  });

  it("masks a credential the process holds in a *_API_KEY variable even when it has no known prefix", async () => {
    const unprefixed = "Zq7" + "Lm2Xc9Vb4Nn8Kk1Pp6Rr3Tt0Yy5Ww2Ee9";
    const previous = process.env.COHERE_API_KEY;
    process.env.COHERE_API_KEY = unprefixed;
    try {
      const store = new ChatSessionStoreV2(legacyPath, { notify });
      const record = await store.create({
        agent,
        input: { input: `my key is ${unprefixed}`, sessionId: "sess-env" },
        metadata: { chatSessionId: "sess-env" }
      });
      const onDisk = await readFile(path.join(v2Paths(legacyPath).records, chatSessionRecordFileName(record.id)), "utf8");
      expect(onDisk).not.toContain(unprefixed);
      expect(onDisk).toContain("my key is");
    } finally {
      if (previous === undefined) delete process.env.COHERE_API_KEY;
      else process.env.COHERE_API_KEY = previous;
    }
  });

  it("lists with the DurableRunStore contract: status filter + ascending createdAt order", async () => {
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, JSON.stringify([
      { ...legacyRecord("durable_run_new", "sess-2", "2026-03-01T00:00:00.000Z"), status: "succeeded" },
      legacyRecord("durable_run_old", "sess-1", "2026-01-01T00:00:00.000Z")
    ]), "utf8");
    const store = new ChatSessionStoreV2(legacyPath, { notify });

    const all = await store.list();
    expect(all.map((record) => record.id)).toEqual(["durable_run_old", "durable_run_new"]);
    expect((await store.list("succeeded")).map((record) => record.id)).toEqual(["durable_run_new"]);
  });

  it("serves picker fields from the derived index without opening record files", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "sess-indexed", workspaceId: "proj-1" },
      metadata: {
        chatSessionId: "sess-indexed",
        projectId: "proj-1",
        sessionTitle: "Indexed session",
        transcript: [
          { role: "user", content: "first question" },
          { role: "assistant", content: "answer" }
        ]
      }
    });
    const paths = v2Paths(legacyPath);
    const entries = await store.listSessionIndexEntries();
    expect(entries).toEqual([expect.objectContaining({
      id: record.id,
      chatSessionId: "sess-indexed",
      title: "Indexed session",
      turns: 1,
      revision: expect.any(String),
      size: expect.any(Number)
    })]);

    const opened = recordFilesOpened(store);
    const index = await readFile(paths.index, "utf8");
    await expect(store.listSessionIndexEntries()).resolves.toEqual(entries);
    expect(opened()).toEqual([]);
    expect(await readFile(paths.index, "utf8")).toBe(index);
  });

  /** A turn is one record write, then one index write. Stopping between the two leaves an old row, or none for a new session. */
  it("lists what the record files hold when the last index write did not happen", async () => {
    const session = (store: ChatSessionStoreV2, id: string) => store.create({
      agent,
      input: { input: "", sessionId: id, workspaceId: "proj-1" },
      metadata: { chatSessionId: id, projectId: "proj-1", transcript: [] }
    });
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const lastWork = await session(store, "last-work");
    const older = await session(store, "older");
    await persistTranscript(store, older.id, [{ role: "user", content: "older question" }, { role: "assistant", content: "ok" }]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const { index } = v2Paths(legacyPath);
    const beforeTurn = await readFile(index, "utf8");
    await persistTranscript(store, lastWork.id, [
      { role: "user", content: "finish the report" },
      { role: "assistant", content: "done" }
    ]);
    await writeFile(index, beforeTurn);
    const reopened = new ChatSessionStoreV2(legacyPath, { notify });
    const opened = recordFilesOpened(reopened);
    const summaries = await listChatSessionSummaries(reopened, "proj-1", "");
    expect(summaries.find((row) => row.id === "last-work")).toMatchObject({ turns: 1, firstMessage: "finish the report" });
    expect(opened()).toEqual([chatSessionRecordFileName(lastWork.id)]); // only the record whose row was old is read
    expect(resolveContinueTarget(summaries)).toMatchObject({ kind: "resolved", sessionId: "last-work" }); // --continue

    const beforeNew = await readFile(index, "utf8");
    await session(store, "brand-new");
    await writeFile(index, beforeNew);
    const ids = (await listChatSessionSummaries(new ChatSessionStoreV2(legacyPath, { notify }), "proj-1", "")).map((row) => row.id);
    expect(ids.sort()).toEqual(["brand-new", "last-work", "older"]);
  });

  it("uses the incremental text index to read only matching records", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const matching = await store.create({
      agent,
      input: { input: "", sessionId: "sess-match", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-match", projectId: "proj-1", transcript: [{ role: "user", content: "needle in this session" }] }
    });
    await store.create({
      agent,
      input: { input: "", sessionId: "sess-other", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-other", projectId: "proj-1", transcript: [{ role: "user", content: "different text" }] }
    });
    await store.searchCandidates("needle", "proj-1"); // builds the text index
    const opened = recordFilesOpened(store);

    const result = await store.searchCandidates("needle", "proj-1");
    expect(opened()).toEqual([chatSessionRecordFileName(matching.id)]);
    expect(result.indexed).toBe(true);
    expect(result.sessionsSearched).toBe(2);
    expect(result.records.map((record) => record.id)).toEqual([matching.id]);
  });

  it("indexes turns and search text from a persisted transcript", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "sess-chunk-search", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-chunk-search", projectId: "proj-1", transcript: [] }
    });
    await persistTranscript(store, record.id, [
      { role: "user", content: "where is the haystack needle" },
      { role: "assistant", content: "in the chunk" }
    ]);

    expect(await store.listSessionIndexEntries()).toEqual([expect.objectContaining({ id: record.id, turns: 1 })]);
    const result = await store.searchCandidates("haystack", "proj-1");
    expect(result.indexed).toBe(true);
    expect(result.records.map((found) => found.id)).toEqual([record.id]);
  });

  it("gives the picker the same summaries from the index as from the full records", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    await store.create({
      agent,
      input: { input: "", sessionId: "sess-untitled", workspaceId: "proj-1" },
      metadata: {
        chatSessionId: "sess-untitled",
        projectId: "proj-1",
        transcript: [
          { role: "user", content: "why does   the \u001b[31mdeploy\u001b[0m\nfail on Fridays?" },
          { role: "assistant", content: "because" },
          { role: "user", content: "and Mondays?" }
        ]
      }
    });
    await store.create({
      agent,
      input: { input: "", sessionId: "sess-titled", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-titled", projectId: "proj-1", sessionTitle: "Named", transcript: [{ role: "user", content: "x".repeat(400) }] }
    });
    await store.create({
      agent,
      input: { input: "", sessionId: "sess-empty", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-empty", projectId: "proj-1", transcript: [] }
    });

    const fromIndex = await listChatSessionSummaries(store, "proj-1", "sess-titled");
    const fromRecords = chatSessionSummaries(await store.list(), "proj-1", "sess-titled");
    expect(fromIndex).toEqual(fromRecords);
    expect(fromIndex.find((row) => row.id === "sess-untitled")?.firstMessage).toBe("why does the deploy fail on Fridays?");
  });

  it("keeps the search index near the size of the text it indexes and follows edits", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    // About 100 KB of random 5-letter words: nearly every possible 3-gram appears, the index's worst case.
    let seed = 7;
    const letter = (): string => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return String.fromCharCode(97 + ((seed >>> 16) % 26));
    };
    const words = Array.from({ length: 16_000 }, () => Array.from({ length: 5 }, letter).join("")).join(" ");
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "sess-large", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-large", projectId: "proj-1", transcript: [{ role: "user", content: `${words} oldneedle` }] }
    });
    expect((await store.searchCandidates("oldneedle", "proj-1")).records.map((found) => found.id)).toEqual([record.id]);
    const paths = v2Paths(legacyPath);
    const recordBytes = (await readFile(path.join(paths.records, chatSessionRecordFileName(record.id)))).length;
    const indexBytes = (await readFile(path.join(paths.root, "search-index.json"))).length;
    expect(indexBytes).toBeLessThanOrEqual(recordBytes * 3);

    await persistTranscript(store, record.id, [{ role: "user", content: `${words} newneedle` }]);
    const fresh = await store.searchCandidates("newneedle", "proj-1");
    expect(fresh.indexed).toBe(true);
    expect(fresh.records.map((found) => found.id)).toEqual([record.id]);
    expect((await store.searchCandidates("oldneedle", "proj-1")).records).toEqual([]);
  });

  it.each(["\"parser\"", "parser\" bug", "c:\\work\\app", "\u201ccurly\u201d", "redalert", "boldword", "plain words"])(
    "finds a /compact summary through the index exactly as the full scan does: %s",
    async (query) => {
      const store = new ChatSessionStoreV2(legacyPath, { notify });
      const record = await store.create({
        agent,
        input: { input: "", sessionId: "sess-summary", workspaceId: "proj-1" },
        metadata: { chatSessionId: "sess-summary", projectId: "proj-1", transcript: [] }
      });
      const summary = "fixed \"parser\" bug in C:\\work\\app; \u201ccurly\u201d text; \u001b[31mred\u001b[0malert; plain words";
      await persistTranscript(store, record.id, [
        { role: "user", content: `${COMPACT_SUMMARY_HEADER}\n${COMPACT_SUMMARY_FENCE_HEADER}\n${fencedJsonString(summary)}` },
        { role: "assistant", content: "ok" }
      ]);
      // A summary saved before summaries were fenced: the search reads it sanitized.
      await store.create({
        agent,
        input: { input: "", sessionId: "sess-old-summary", workspaceId: "proj-1" },
        metadata: {
          chatSessionId: "sess-old-summary",
          projectId: "proj-1",
          transcript: [{ role: "user", content: `${COMPACT_SUMMARY_HEADER}\nolder \u001b[1mbold\u001b[0mword` }]
        }
      });

      const fullScan = searchChatSessions(await store.list(), query).hits.map((hit) => hit.recordId);
      const candidates = await store.searchCandidates(query);
      expect(candidates.indexed).toBe(true);
      expect(fullScan).toHaveLength(1);
      expect(searchChatSessions(candidates.records, query).hits.map((hit) => hit.recordId)).toEqual(fullScan);
    }
  );

  it("reads no file outside the records folder that the search index names", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "sess-inside", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-inside", projectId: "proj-1", transcript: [{ role: "user", content: "needle inside" }] }
    });
    expect((await store.searchCandidates("needle")).records.map((found) => found.id)).toEqual([record.id]);
    const paths = v2Paths(legacyPath);
    const outside = path.join(paths.root, "outside.json");
    await writeFile(outside, JSON.stringify({ ...record, id: "outside-record" }), "utf8");
    const indexPath = path.join(paths.root, "search-index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8")) as { entries: Record<string, { file: string }> };
    index.entries[record.id]!.file = "../outside.json";
    await writeFile(indexPath, JSON.stringify(index), "utf8");

    const found = await new ChatSessionStoreV2(legacyPath, { notify }).searchCandidates("needle");
    expect(found.records.map((entry) => entry.id)).toEqual([record.id]);
    expect(await readFile(outside, "utf8")).toContain("outside-record");
  });

  it("falls back to the full scan when the search index cannot be written", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "sess-fallback", workspaceId: "proj-1" },
      metadata: { chatSessionId: "sess-fallback", projectId: "proj-1", transcript: [{ role: "user", content: "needle here" }] }
    });
    // A directory where the index file belongs: every write of it fails.
    await mkdir(path.join(v2Paths(legacyPath).root, "search-index.json", "blocked"), { recursive: true });
    const result = await store.searchCandidates("needle", "proj-1");
    expect(result.indexed).toBe(false);
    expect(result.records.map((found) => found.id)).toContain(record.id);
  });

  it("serializes concurrent updates through the advisory lock without losing writes and releases the lock", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const record = await store.create({ agent, input: { input: "", sessionId: "sess-c" }, metadata: { chatSessionId: "sess-c" } });

    await Promise.all(Array.from({ length: 8 }, (_, i) => store.update(record.id, { metadata: { [`k${i}`]: i } })));

    const final = await store.get(record.id);
    for (let i = 0; i < 8; i += 1) {
      expect(final?.metadata?.[`k${i}`]).toBe(i);
    }
    const paths = v2Paths(legacyPath);
    expect((await readdir(paths.root)).some((name) => name.endsWith(".lock"))).toBe(false);
  });
});

describe("legacy single-JSON migration", () => {
  async function writeLegacy(records: readonly DurableRunRecord[]): Promise<void> {
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, `${JSON.stringify(records, null, 2)}\n`, "utf8");
  }

  it("migrates records to per-session files on first load, keeps the legacy file, and prints a true proof line", async () => {
    await writeLegacy([
      legacyRecord("durable_run_a", "sess-a", "2026-01-01T00:00:00.000Z"),
      legacyRecord("durable_run_b", "sess-b", "2026-02-01T00:00:00.000Z")
    ]);
    const legacyBytes = await readFile(legacyPath, "utf8");
    const store = new ChatSessionStoreV2(legacyPath, { notify });

    expect((await store.list()).map((record) => record.id)).toEqual(["durable_run_a", "durable_run_b"]);
    const paths = v2Paths(legacyPath);
    expect((await readdir(paths.records)).sort()).toEqual(["durable_run_a.json", "durable_run_b.json"]);
    expect(await readFile(legacyPath, "utf8")).toBe(legacyBytes);
    const receipt = await readJson(paths.migration);
    expect(receipt).toMatchObject({ protocol: CHAT_SESSION_MIGRATION_PROTOCOL, outcome: "legacy_store", migrated: 2, skipped: 0 });
    expect(lines).toEqual(["↺ migrated 2 session records from chat-sessions.json to the per-session store (original kept)"]);
  });

  it("is idempotent and crash-safe: a re-run after a lost receipt never clobbers newer per-record state", async () => {
    await writeLegacy([legacyRecord("durable_run_a", "sess-a", "2026-01-01T00:00:00.000Z")]);
    const first = new ChatSessionStoreV2(legacyPath, { notify });
    await first.update("durable_run_a", { metadata: { marker: "updated-in-v2" } });
    const paths = v2Paths(legacyPath);
    await rm(paths.migration); // simulate a crash before the receipt landed
    lines = [];

    const second = new ChatSessionStoreV2(legacyPath, { notify });
    expect((await second.get("durable_run_a"))?.metadata?.marker).toBe("updated-in-v2");
    expect(await readJson(paths.migration)).toMatchObject({ migrated: 0, skipped: 1 });
    expect(lines).toEqual([]); // nothing migrated → no migration claim

    const third = new ChatSessionStoreV2(legacyPath, { notify });
    expect((await third.get("durable_run_a"))?.metadata?.marker).toBe("updated-in-v2");
  });

  it("starts empty with a silent receipt when no legacy store exists, and reports an unreadable one without touching it", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    expect(await store.list()).toEqual([]);
    expect(await readJson(v2Paths(legacyPath).migration)).toMatchObject({ outcome: "no_legacy_store", migrated: 0 });
    expect(lines).toEqual([]);

    const brokenPath = path.join(dir, "broken", "chat-sessions.json");
    await mkdir(path.dirname(brokenPath), { recursive: true });
    await writeFile(brokenPath, "{ not an array", "utf8");
    const broken = new ChatSessionStoreV2(brokenPath, { notify });
    expect(await broken.list()).toEqual([]);
    expect(await readFile(brokenPath, "utf8")).toBe("{ not an array");
    expect(lines).toEqual(["▲ legacy session store chat-sessions.json unreadable — left untouched; starting per-session store empty"]);
  });
});

describe("index durability", () => {
  it("quarantines a corrupt index, rebuilds it from the record files, and prints the proof line", async () => {
    const seed = new ChatSessionStoreV2(legacyPath, { notify });
    const record = await seed.create({ agent, input: { input: "", sessionId: "sess-a" }, metadata: { chatSessionId: "sess-a" } });
    const paths = v2Paths(legacyPath);
    await writeFile(paths.index, "corrupt{{not json", "utf8");
    lines = [];

    const store = new ChatSessionStoreV2(legacyPath, { notify });
    expect((await store.findBySessionId("sess-a"))?.id).toBe(record.id);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^↻ session index rebuilt from 1 record file — corrupt index quarantined to index\.json\.corrupt-\d+$/);
    const rootEntries = await readdir(paths.root);
    const quarantine = rootEntries.find((name) => name.startsWith("index.json.corrupt-"));
    expect(quarantine).toBeDefined();
    expect(await readFile(path.join(paths.root, quarantine!), "utf8")).toBe("corrupt{{not json");
    expect((await readJson(paths.index)).protocol).toBe(CHAT_SESSION_INDEX_PROTOCOL);
  });

  it("quarantines a corrupt record file, keeps serving the rest, and reports it", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    const good = await store.create({ agent, input: { input: "", sessionId: "sess-a" }, metadata: { chatSessionId: "sess-a" } });
    const paths = v2Paths(legacyPath);
    await writeFile(path.join(paths.records, "broken.json"), "not a record", "utf8");
    lines = [];

    expect((await store.list()).map((record) => record.id)).toEqual([good.id]);
    const names = await readdir(paths.records);
    expect(names).not.toContain("broken.json");
    expect(names.some((name) => name.startsWith("broken.json.corrupt-"))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^▲ session record broken\.json unreadable — quarantined to broken\.json\.corrupt-\d+$/);
  });

  it("reconciles a stale index on lookup miss so an unindexed record file cannot fork a session identity", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    await store.create({ agent, input: { input: "", sessionId: "sess-a" }, metadata: { chatSessionId: "sess-a" } });
    const paths = v2Paths(legacyPath);
    const oob = legacyRecord("durable_run_oob", "sess-oob", "2026-04-01T00:00:00.000Z");
    await writeFile(path.join(paths.records, chatSessionRecordFileName(oob.id)), JSON.stringify(oob), "utf8");

    expect((await store.findBySessionId("sess-oob"))?.id).toBe("durable_run_oob");
    const index = await readJson(paths.index);
    expect((index.entries as Array<Record<string, unknown>>).map((entry) => entry.id)).toContain("durable_run_oob");
    expect(await store.findBySessionId("sess-none")).toBeUndefined();
  });

  it("resolves the NEWEST record when several carry the same chat session id (legacy list-scan parity)", async () => {
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, JSON.stringify([
      legacyRecord("durable_run_older", "sess-dup", "2026-01-01T00:00:00.000Z"),
      legacyRecord("durable_run_newer", "sess-dup", "2026-02-01T00:00:00.000Z")
    ]), "utf8");
    const store = new ChatSessionStoreV2(legacyPath, { notify });

    expect((await store.findBySessionId("sess-dup"))?.id).toBe("durable_run_newer");
  });
});

describe("session-controls adapter (W2-10)", () => {
  it("openChatSessionStore roots the v2 store at the resolved path (honouring --session-store) and serves resolveSessionRecord", async () => {
    const custom = path.join(dir, "custom-store.json");
    const store = openChatSessionStore(["--session-store", custom], dir, { notify });

    const record = await resolveSessionRecord(store, agent, "sess-a", "proj-1");
    expect(record.id).not.toMatch(/^chat-ephemeral-/);
    const files = await readdir(path.join(chatSessionStoreV2Root(custom), "records"));
    expect(files).toEqual([chatSessionRecordFileName(record.id)]);

    const again = await resolveSessionRecord(store, agent, "sess-a", "proj-1");
    expect(again.id).toBe(record.id); // found via the index — no duplicate identity
  });

  it("uses the O(session) findBySessionId capability for session lookup", async () => {
    const store = openChatSessionStore([], dir, { notify });
    const record = await resolveSessionRecord(store, agent, "sess-a", "proj-1");
    await persistTranscript(store, record.id, [{ role: "user", content: "hello" }]);
    const spy = vi.spyOn(store as unknown as ChatSessionStoreV2, "findBySessionId");

    const loaded = await loadSessionTranscript(store, "sess-a");

    expect(spy).toHaveBeenCalledWith("sess-a");
    expect(loaded.ok).toBe(true);
    expect(loaded.ok && loaded.history.map((message) => message.content)).toEqual(["hello"]);
  });

  it("preserves the fix-pass rebind semantics: alias redirect for transcripts, none for session-scoped snapshots", async () => {
    const store = openChatSessionStore([], dir, { notify });
    const recordA = await resolveSessionRecord(store, agent, "sess-a", "proj-1");
    bindLiveChatSession(store, { sessionId: "sess-a", recordId: recordA.id });
    const recordB = await resolveSessionRecord(store, agent, "sess-b", "proj-1");
    switchLiveChatSession(store, { sessionId: "sess-b", recordId: recordB.id });

    // Transcript persists REDIRECT: a call site still holding the pre-switch record id must save
    // into the live (switched-to) record — "new turns save there".
    await persistTranscript(store, recordA.id, [{ role: "user", content: "post-switch turn" }]);
    expect(restoreTranscript((await store.get(recordB.id))!).map((message) => message.content)).toEqual(["post-switch turn"]);
    expect(restoreTranscript((await store.get(recordA.id))!)).toEqual([]);

    // Background-artifact persists DO NOT redirect: the snapshot stays with the record it was
    // restored from, so a post-switch checkpoint cannot erase the other session's lanes.
    await persistBackgroundArtifacts(store, recordA.id, [{
      id: "artifact-1", taskId: "bg-1", agent: "researcher", scope: "read-only",
      task: "look", result: "ok", createdAt: "2026-07-05T00:00:00.000Z", carriedTurns: 0
    }]);
    expect(restoreBackgroundArtifacts((await store.get(recordA.id))!).map((artifact) => artifact.id)).toEqual(["artifact-1"]);
    expect(restoreBackgroundArtifacts((await store.get(recordB.id))!)).toEqual([]);
  });
});

describe("peekChatSessionRecords (read-only listing)", () => {
  async function tree(root: string): Promise<string[]> {
    return (await readdir(root, { recursive: true })).sort();
  }

  it("reads a folder with no store as empty and creates nothing in it", async () => {
    expect(await peekChatSessions([], dir)).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("reports a legacy store it cannot parse, and nothing for a store that is not there", async () => {
    let unreadable = 0;
    expect(await peekChatSessionRecords(legacyPath, () => { unreadable += 1; })).toEqual([]);
    expect(unreadable).toBe(0);
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, "[{\"id\":");
    expect(await peekChatSessionRecords(legacyPath, () => { unreadable += 1; })).toEqual([]);
    expect(unreadable).toBe(1);
  });

  it("reads a missing folder as empty without creating it", async () => {
    const gone = path.join(dir, "deleted-workspace");
    expect(await peekChatSessions([], gone)).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("shows an unmigrated legacy store's records without migrating, locking or notifying", async () => {
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, JSON.stringify([
      legacyRecord("run-b", "sess-b", "2026-07-02T00:00:00.000Z"),
      legacyRecord("run-a", "sess-a", "2026-07-01T00:00:00.000Z")
    ]));
    const before = await tree(dir);
    expect((await peekChatSessionRecords(legacyPath)).map((record) => record.id)).toEqual(["run-a", "run-b"]);
    expect(await tree(dir)).toEqual(before);
    expect(lines).toEqual([]);
  });

  it("returns what list() returns for a live store and leaves a corrupt record where it is", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify });
    await store.create({ agent, input: { input: "", sessionId: "sess-1" }, metadata: { chatSessionId: "sess-1" } });
    await store.create({ agent, input: { input: "", sessionId: "sess-2" }, metadata: { chatSessionId: "sess-2" } });
    const expected = (await store.list()).map((record) => record.id);
    await writeFile(path.join(v2Paths(legacyPath).records, "broken.json"), "{not json");
    const before = await tree(dir);
    let unreadable = 0;
    expect((await peekChatSessionRecords(legacyPath, () => { unreadable += 1; })).map((record) => record.id)).toEqual(expected);
    expect(unreadable).toBe(1);
    expect(await tree(dir)).toEqual(before);
  });
});
