import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import {
  createTenantScopedMemoryStore,
  ingestMemoryConversation,
  ingestMemoryDocument,
  pruneSessionDigestsForErasedRecord,
  writeSessionDigests,
} from "@omega/memory";
import type { ConversationFactWriter } from "@omega/memory/ingest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryScopeError,
  renderContextPack,
} from "@omega/memory/stores";
import { describe, expect, it, vi } from "vitest";
import { assembleContextPack } from "./contexts.js";
import { createOmega } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, persistAutomaticConversationMemoryRecord } from "./runtime.js";
import { NoopSandbox } from "./sandbox.js";
import { SqliteMemoryStore } from "./sqlite.js";
import { listStandingDirectiveRecords, liveStandingDirectives, markStandingDirective } from "./standing-directives.js";
import { InMemoryTraceSink } from "./index.js";
import type {
  AgentSpec,
  MemoryConnector,
  MemoryQuery,
  MemoryRecord,
  MemoryScope,
  MemorySearchResult,
  MemoryStore,
  ModelProvider,
  RuntimeContext,
} from "./types.js";

const FIND_LIVE_SYMBOL = Symbol.for("omega.memory.findLive");

type BoundedFindLive = (query: {
  readonly scope?: MemoryScope;
  readonly sessionId?: string;
  readonly content?: string;
  readonly trimmedContent?: string;
  readonly hasSessionDigest?: boolean;
  readonly ids?: readonly string[];
  readonly identity?: Record<string, unknown>;
  readonly allTenants?: boolean;
  readonly limit?: number;
  readonly offset?: number;
  readonly order?: "asc" | "desc";
}) => Promise<MemoryRecord[]>;

function findLiveOf(store: object): BoundedFindLive {
  const fn = (store as Record<symbol, unknown>)[FIND_LIVE_SYMBOL];
  expect(typeof fn).toBe("function");
  return (query) => (fn as BoundedFindLive).call(store, query);
}

function fastStubProvider(delayMs = 0): ModelProvider {
  return {
    id: "stub:fast",
    supports: ["text"],
    async generate(req) {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs + Math.floor(Math.random() * 15)));
      }
      const last = req.messages[req.messages.length - 1]?.content ?? "";
      return {
        content: `ack:${typeof last === "string" ? last.slice(0, 32) : "ok"}`,
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  };
}

describe("bounded candidate lookup for automatic conversation write-hold", () => {
  it.each(["in-memory", "file", "sqlite"] as const)(
    "%s: never calls memory.list for write-hold evaluation and dedupes direct trimmed tool writes and owner-bound metadata.sessionId",
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), `omega-bounded-dedupe-${kind}-`));
      const store =
        kind === "in-memory"
          ? new InMemoryMemoryStore()
          : kind === "file"
            ? new FileMemoryStore(join(dir, "mem.json"))
            : await SqliteMemoryStore.open(join(dir, "mem.sqlite"));
      try {
        const toolCallingProvider: ModelProvider = {
          id: "stub:tool",
          supports: ["text", "tools"],
          async generate(req) {
            const hasToolResult = req.messages.some((m) => m.role === "tool");
            if (!hasToolResult) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "tc-1",
                    name: "direct_remember",
                    arguments: { text: "Remember this deploy window" },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              content: "Noted!",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        };

        const omega = createOmega({
          memory: store,
          providers: [fastStubProvider(), toolCallingProvider],
          agents: [
            {
              id: "agent-dedupe",
              name: "Dedupe Agent",
              model: "stub:tool",
              instructions: "Test",
              tools: ["direct_remember"],
              memory: {
                enabled: true,
                scopes: ["user", "session", "workspace"] as const,
                writeUserMessages: true,
                writeAssistantMessages: true,
              },
            },
            {
              id: "agent-owner",
              name: "Owner Agent",
              model: "stub:fast",
              instructions: "Test",
              memory: {
                enabled: true,
                scopes: ["user"] as const,
                writeUserMessages: true,
                writeAssistantMessages: true,
              },
            },
          ],
          tools: [
            {
              name: "direct_remember",
              description: "Writes directly to store.put",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
              async execute(raw, ctx) {
                const { text } = raw as { text: string };
                await store.put({
                  scope: "workspace",
                  agentId: "agent-dedupe",
                  workspaceId: "ws-1",
                  content: text,
                  tags: ["user-fact"],
                  importance: 0.9,
                  metadata: { sessionId: ctx.sessionId },
                });
                return { saved: true };
              },
            },
          ],
        });

        // Warmup once so periodic decay maintenance is not due during the spied runs.
        await omega.run("agent-owner", {
          input: "warmup",
          sessionId: "sess-warmup",
          userId: "user-warm",
          workspaceId: "ws-1",
        });

        // Trimmed user turn matches same-run workspace write with metadata.sessionId with 0 store.list calls.
        const listSpy = vi.spyOn(store, "list");
        await omega.run("agent-dedupe", {
          input: "  Remember this deploy window  ",
          sessionId: "sess-1",
          userId: "user-1",
          workspaceId: "ws-1",
        });
        expect(listSpy).not.toHaveBeenCalled();

        listSpy.mockRestore();
        const afterRun1 = await store.list();
        expect(
          afterRun1.filter((r) => r.content.trim() === "Remember this deploy window"),
        ).toHaveLength(1);

        // Repeated owner-bound turn in the same session dedupes without calling list.
        const listSpy2 = vi.spyOn(store, "list");
        await omega.run("agent-owner", {
          input: "Same owner prompt",
          sessionId: "sess-owner",
          userId: "user-1",
          workspaceId: "ws-1",
        });
        await omega.run("agent-owner", {
          input: "Same owner prompt",
          sessionId: "sess-owner",
          userId: "user-1",
          workspaceId: "ws-1",
        });
        expect(listSpy2).not.toHaveBeenCalled();
        listSpy2.mockRestore();

        const ownerRecords = (await store.list("user")).filter(
          (r) => r.content === "Same owner prompt",
        );
        expect(ownerRecords).toHaveLength(1);
      } finally {
        if ("close" in store && typeof store.close === "function") await store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["in-memory", "file", "sqlite"] as const)(
    "%s: indexes empty-string sessionId with own-field precedence and holds automatic writes without duplicating",
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), `omega-bounded-empty-sid-${kind}-`));
      const store =
        kind === "in-memory"
          ? new InMemoryMemoryStore()
          : kind === "file"
            ? new FileMemoryStore(join(dir, "mem.json"))
            : await SqliteMemoryStore.open(join(dir, "mem.sqlite"));
      try {
        const findLive = findLiveOf(store);
        const ownEmpty = await store.put({
          scope: "agent",
          agentId: "agent-empty-direct",
          sessionId: "",
          content: "empty-own-session",
          tags: [],
          importance: 0.5,
        });
        const metaEmpty = await store.put({
          scope: "user",
          ownerId: "user-empty",
          content: "empty-meta-session",
          tags: [],
          importance: 0.5,
          metadata: { sessionId: "" },
        });
        const ownEmptyBeatsMeta = await store.put({
          scope: "agent",
          agentId: "agent-empty-direct",
          sessionId: "",
          content: "empty-own-beats-meta",
          tags: [],
          importance: 0.5,
          metadata: { sessionId: "other-session" },
        });
        await store.put({
          scope: "agent",
          agentId: "agent-empty-direct",
          content: "missing-session",
          tags: [],
          importance: 0.5,
        });
        await store.put({
          scope: "user",
          ownerId: "user-empty",
          content: "empty-metadata-no-session",
          tags: [],
          importance: 0.5,
          metadata: {},
        });
        await store.put({
          scope: "agent",
          agentId: "agent-empty-direct",
          sessionId: "non-empty-session",
          content: "non-empty-session-content",
          tags: [],
          importance: 0.5,
        });

        const sessionOf = (record: MemoryRecord): unknown => {
          if (
            Object.prototype.hasOwnProperty.call(record, "sessionId") &&
            record.sessionId !== undefined &&
            record.sessionId !== null
          ) {
            return record.sessionId;
          }
          const meta = record.metadata;
          return meta !== null &&
            typeof meta === "object" &&
            Object.prototype.hasOwnProperty.call(meta, "sessionId")
            ? (meta as Record<string, unknown>).sessionId
            : undefined;
        };

        const listEmptyIds = (await store.list())
          .filter((r) => sessionOf(r) === "")
          .map((r) => r.id)
          .sort();
        const foundEmptyIds = (await findLive({ sessionId: "" })).map((r) => r.id).sort();
        expect(listEmptyIds).toEqual([ownEmpty.id, metaEmpty.id, ownEmptyBeatsMeta.id].sort());
        expect(foundEmptyIds).toEqual(listEmptyIds);

        expect(
          (await findLive({ sessionId: "", trimmedContent: "empty-own-session" })).map((r) => r.id),
        ).toEqual([ownEmpty.id]);
        expect(
          (await findLive({ scope: "user", sessionId: "", content: "empty-meta-session" })).map(
            (r) => r.id,
          ),
        ).toEqual([metaEmpty.id]);
        expect(
          (
            await findLive({
              scope: "agent",
              sessionId: "",
              content: "empty-own-beats-meta",
            })
          ).map((r) => r.id),
        ).toEqual([ownEmptyBeatsMeta.id]);

        // Own empty sessionId takes precedence over metadata.sessionId = "other-session".
        expect(await findLive({ sessionId: "other-session" })).toEqual([]);

        // Delete removes empty-session records cleanly from the bounded index.
        expect(await store.delete(ownEmpty.id)).toBe(true);
        expect(await findLive({ sessionId: "", trimmedContent: "empty-own-session" })).toEqual([]);
        expect((await findLive({ sessionId: "" })).map((r) => r.id).sort()).toEqual(
          [metaEmpty.id, ownEmptyBeatsMeta.id].sort(),
        );

        // Update on stores supporting update() keeps empty-session index consistent.
        if ("update" in store && typeof store.update === "function") {
          await store.update(ownEmptyBeatsMeta.id, { content: "empty-own-beats-meta-v2" });
          expect(await findLive({ sessionId: "", content: "empty-own-beats-meta" })).toEqual([]);
          expect(
            (await findLive({ sessionId: "", content: "empty-own-beats-meta-v2" })).map(
              (r) => r.id,
            ),
          ).toEqual([ownEmptyBeatsMeta.id]);
        }

        // End-to-end automaticConversationWriteHeld with sessionId: "" does not duplicate.
        const toolCallingProvider: ModelProvider = {
          id: "stub:empty-tool",
          supports: ["text", "tools"],
          async generate(req) {
            const hasToolResult = req.messages.some((m) => m.role === "tool");
            if (!hasToolResult) {
              return {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "tc-empty-1",
                    name: "direct_remember_empty",
                    arguments: { text: "empty-session-trimmed-fact" },
                  },
                ],
                usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              };
            }
            return {
              content: "Empty session noted!",
              finishReason: "stop",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        };

        const omega = createOmega({
          memory: store,
          providers: [fastStubProvider(), toolCallingProvider],
          agents: [
            {
              id: "agent-empty-own",
              name: "Empty Own Session Agent",
              model: "stub:fast",
              instructions: "Test",
              memory: {
                enabled: true,
                scopes: ["agent"] as const,
                writeUserMessages: true,
                writeAssistantMessages: true,
              },
            },
            {
              id: "agent-empty-owner",
              name: "Empty Owner Agent",
              model: "stub:fast",
              instructions: "Test",
              memory: {
                enabled: true,
                scopes: ["user"] as const,
                writeUserMessages: true,
                writeAssistantMessages: true,
              },
            },
            {
              id: "agent-empty-tool",
              name: "Empty Tool Agent",
              model: "stub:empty-tool",
              instructions: "Test",
              tools: ["direct_remember_empty"],
              memory: {
                enabled: true,
                scopes: ["user", "agent", "workspace"] as const,
                writeUserMessages: true,
                writeAssistantMessages: true,
              },
            },
          ],
          tools: [
            {
              name: "direct_remember_empty",
              description: "Writes directly to store.put with empty sessionId metadata",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
              async execute(raw, ctx) {
                const { text } = raw as { text: string };
                await store.put({
                  scope: "workspace",
                  agentId: "agent-empty-tool",
                  workspaceId: "ws-empty",
                  content: text,
                  tags: ["user-fact"],
                  importance: 0.9,
                  metadata: { sessionId: ctx.sessionId },
                });
                return { saved: true };
              },
            },
          ],
        });

        // Warmup so periodic decay maintenance is not triggered during spied runs.
        await omega.run("agent-empty-own", {
          input: "warmup-empty",
          sessionId: "warmup-sid",
        });

        // A record with missing sessionId must NOT hold an automatic write for sessionId: "".
        await store.put({
          scope: "agent",
          agentId: "agent-empty-own",
          content: "missing-session-does-not-hold",
          tags: ["conversation"],
          importance: 0.3,
        });
        await omega.run("agent-empty-own", {
          input: "missing-session-does-not-hold",
          sessionId: "",
        });
        const afterMissingCheck = (await store.list("agent")).filter(
          (r) => r.content === "missing-session-does-not-hold",
        );
        expect(afterMissingCheck).toHaveLength(2);
        expect(afterMissingCheck.filter((r) => sessionOf(r) === "")).toHaveLength(1);

        // Repeated agent-scope automatic write with own sessionId: "" must hold (0 list calls, no duplicates).
        const listSpy = vi.spyOn(store, "list");
        await omega.run("agent-empty-own", {
          input: "repeat-empty-own-scope",
          sessionId: "",
        });
        await omega.run("agent-empty-own", {
          input: "repeat-empty-own-scope",
          sessionId: "",
        });
        // Repeated owner-bound user-scope automatic write with metadata.sessionId: "".
        await omega.run("agent-empty-owner", {
          input: "repeat-empty-owner-scope",
          sessionId: "",
          userId: "user-empty",
          workspaceId: "ws-empty",
        });
        await omega.run("agent-empty-owner", {
          input: "repeat-empty-owner-scope",
          sessionId: "",
          userId: "user-empty",
          workspaceId: "ws-empty",
        });
        // Same-run trimmed workspace tool write with metadata.sessionId === "".
        await omega.run("agent-empty-tool", {
          input: "  empty-session-trimmed-fact  ",
          sessionId: "",
          userId: "user-empty",
          workspaceId: "ws-empty",
        });
        expect(listSpy).not.toHaveBeenCalled();
        listSpy.mockRestore();

        const allAfter = await store.list();
        expect(
          allAfter.filter((r) => r.scope === "agent" && r.content === "repeat-empty-own-scope"),
        ).toHaveLength(1);
        expect(
          allAfter.filter((r) => r.scope === "user" && r.content === "repeat-empty-owner-scope"),
        ).toHaveLength(1);
        expect(
          allAfter.filter((r) => r.content.trim() === "empty-session-trimmed-fact"),
        ).toHaveLength(1);
      } finally {
        if ("close" in store && typeof store.close === "function") await store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("handles expiration past 16 stale copies, same-run delete/update invalidation, and multi-tenant isolation", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const expiredAt = new Date(Date.now() - 60_000).toISOString();

    // Seed 20 expired copies for org-a so any pre-expiry cap like limit=16 would miss a live copy after them.
    for (let i = 0; i < 20; i += 1) {
      await store.put({
        scope: "session",
        orgId: "org-a",
        ownerId: "user-a",
        workspaceId: "ws-a",
        agentId: "agent-iso",
        sessionId: "sess-exp",
        content: "expiring note",
        tags: ["conversation"],
        importance: 0.5,
        metadata: { expiresAt: expiredAt },
      });
    }

    // Seed a live copy in org-b with the same sessionId and text: must NEVER hold org-a's write.
    await store.put({
      scope: "session",
      orgId: "org-b",
      ownerId: "user-a",
      workspaceId: "ws-a",
      agentId: "agent-iso",
      sessionId: "sess-exp",
      content: "expiring note",
      tags: ["conversation"],
      importance: 0.5,
    });

    const omega = createOmega({
      memory: store,
      providers: [fastStubProvider()],
      agents: [
        {
          id: "agent-iso",
          name: "Iso Agent",
          model: "stub:fast",
          instructions: "Test",
          memory: {
            enabled: true,
            scopes: ["session"] as const,
            writeUserMessages: true,
            writeAssistantMessages: false,
          },
        },
      ],
    });

    // Warmup once so decay maintenance is not due during the spied runs.
    await omega.run("agent-iso", {
      input: "warmup",
      sessionId: "sess-warm",
      orgId: "org-a",
      userId: "user-a",
      workspaceId: "ws-a",
    });

    const listSpy = vi.spyOn(store, "list");

    // Run 1 for org-a: 20 expired org-a copies + 1 live org-b copy must NOT hold org-a's write.
    await omega.run("agent-iso", {
      input: "expiring note",
      sessionId: "sess-exp",
      orgId: "org-a",
      userId: "user-a",
      workspaceId: "ws-a",
    });
    expect(listSpy).not.toHaveBeenCalled();

    // Run 2 for org-a: the live org-a record (after 20 expired copies) MUST hold the duplicate write.
    await omega.run("agent-iso", {
      input: "expiring note",
      sessionId: "sess-exp",
      orgId: "org-a",
      userId: "user-a",
      workspaceId: "ws-a",
    });
    expect(listSpy).not.toHaveBeenCalled();
    listSpy.mockRestore();

    const orgARecords = await store.list("session", {
      identity: {
        orgId: "org-a",
        ownerId: "user-a",
        workspaceId: "ws-a",
        agentId: "agent-iso",
        sessionId: "sess-exp",
      },
    });
    const liveOrgA = orgARecords.filter(
      (r) => r.metadata?.expiresAt === undefined && r.content === "expiring note",
    );
    expect(liveOrgA).toHaveLength(1);

    // Same-run tool writes then deletes the record: automatic write must NOT be held by a stale cache.
    const delStore = new InMemoryMemoryStore();
    const delProvider: ModelProvider = {
      id: "stub:write-then-delete",
      supports: ["text", "tools"],
      async generate(req) {
        if (!req.messages.some((m) => m.role === "tool")) {
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              { id: "tc-del", name: "write_and_delete", arguments: { text: "ephemeral turn" } },
            ],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        }
        return {
          content: "done",
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    };
    const delOmega = createOmega({
      memory: delStore,
      providers: [delProvider],
      agents: [
        {
          id: "agent-del",
          name: "Delete Agent",
          model: "stub:write-then-delete",
          instructions: "Test",
          tools: ["write_and_delete"],
          memory: {
            enabled: true,
            scopes: ["session", "workspace"] as const,
            writeUserMessages: true,
            writeAssistantMessages: false,
          },
        },
      ],
      tools: [
        {
          name: "write_and_delete",
          description: "Writes then immediately deletes",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
          async execute(raw, ctx) {
            const { text } = raw as { text: string };
            const written = await delStore.put({
              scope: "workspace",
              agentId: "agent-del",
              workspaceId: "ws-del",
              content: text,
              tags: [],
              importance: 0.5,
              metadata: { sessionId: ctx.sessionId },
            });
            await delStore.delete(written.id);
            return { deleted: true };
          },
        },
      ],
    });
    await delOmega.run("agent-del", {
      input: "warmup",
      sessionId: "sess-del-warm",
      workspaceId: "ws-del",
    });
    const delListSpy = vi.spyOn(delStore, "list");
    await delOmega.run("agent-del", {
      input: "ephemeral turn",
      sessionId: "sess-del",
      workspaceId: "ws-del",
    });
    expect(delListSpy).not.toHaveBeenCalled();
    delListSpy.mockRestore();
    const surviving = await delStore.list();
    expect(surviving.filter((r) => r.content === "ephemeral turn")).toHaveLength(1);
  });

  it("keeps bounded index consistent across update, delete, restoreSnapshot clear, importPortableState, and direct clear", async () => {
    const store = new InMemoryMemoryStore();
    const emptySnapshot = await store.exportSnapshot();
    const rec = await store.put({
      scope: "user",
      ownerId: "ada",
      content: "initial preference",
      tags: [],
      importance: 0.6,
      metadata: { sessionId: "s-1" },
    });
    const findLive = findLiveOf(store);

    // Warm the index and verify cached lookup avoids scanning records.values().
    expect(
      (
        await findLive({
          sessionId: "s-1",
          content: "initial preference",
          identity: { ownerId: "ada" },
        })
      ).map((r) => r.id),
    ).toEqual([rec.id]);
    const valuesSpy = vi.spyOn(
      (store as unknown as { records: Map<string, MemoryRecord> }).records,
      "values",
    );
    expect(
      (
        await findLive({
          sessionId: "s-1",
          trimmedContent: "initial preference",
          identity: { ownerId: "ada" },
        })
      ).map((r) => r.id),
    ).toEqual([rec.id]);
    expect(valuesSpy).not.toHaveBeenCalled();

    // Update content and metadata.sessionId: old keys vanish immediately, new keys match immediately without full rebuild.
    await store.update(rec.id, { content: "updated preference", metadata: { sessionId: "s-2" } });
    expect(
      await findLive({
        sessionId: "s-1",
        content: "initial preference",
        identity: { ownerId: "ada" },
      }),
    ).toEqual([]);
    expect(
      (
        await findLive({
          sessionId: "s-2",
          content: "updated preference",
          identity: { ownerId: "ada" },
        })
      ).map((r) => r.id),
    ).toEqual([rec.id]);
    expect(valuesSpy).not.toHaveBeenCalled();

    // Delete: record vanishes immediately without full rebuild.
    await store.delete(rec.id);
    expect(
      await findLive({
        sessionId: "s-2",
        content: "updated preference",
        identity: { ownerId: "ada" },
      }),
    ).toEqual([]);
    expect(valuesSpy).not.toHaveBeenCalled();
    valuesSpy.mockRestore();

    // Snapshot restore back to empty clears the index cleanly.
    const rec2 = await store.put({
      scope: "session",
      sessionId: "s-3",
      content: "before restore",
      tags: [],
      importance: 0.5,
    });
    expect(
      (
        await findLive({
          sessionId: "s-3",
          content: "before restore",
          identity: { sessionId: "s-3" },
        })
      ).map((r) => r.id),
    ).toEqual([rec2.id]);
    await store.restoreSnapshot(emptySnapshot);
    expect(
      await findLive({
        sessionId: "s-3",
        content: "before restore",
        identity: { sessionId: "s-3" },
      }),
    ).toEqual([]);

    // Direct map clear invalidates via size check so stale records never leak.
    const rec3 = await store.put({
      scope: "session",
      sessionId: "s-4",
      content: "before clear",
      tags: [],
      importance: 0.5,
    });
    expect(
      (
        await findLive({
          sessionId: "s-4",
          content: "before clear",
          identity: { sessionId: "s-4" },
        })
      ).map((r) => r.id),
    ).toEqual([rec3.id]);
    (store as unknown as { records: Map<string, MemoryRecord> }).records.clear();
    expect(
      await findLive({ sessionId: "s-4", content: "before clear", identity: { sessionId: "s-4" } }),
    ).toEqual([]);

    // FileMemoryStore update/delete invalidation.
    const dir = mkdtempSync(join(tmpdir(), "omega-file-index-"));
    try {
      const fileStore = new FileMemoryStore(join(dir, "mem.json"));
      const fileFindLive = findLiveOf(fileStore);
      const fRec = await fileStore.put({
        scope: "session",
        sessionId: "fs-1",
        content: "file v1",
        tags: [],
        importance: 0.5,
      });
      expect(
        (
          await fileFindLive({
            sessionId: "fs-1",
            content: "file v1",
            identity: { sessionId: "fs-1" },
          })
        ).map((r) => r.id),
      ).toEqual([fRec.id]);
      await fileStore.update(fRec.id, { content: "file v2" });
      expect(
        await fileFindLive({
          sessionId: "fs-1",
          content: "file v1",
          identity: { sessionId: "fs-1" },
        }),
      ).toEqual([]);
      expect(
        (
          await fileFindLive({
            sessionId: "fs-1",
            content: "file v2",
            identity: { sessionId: "fs-1" },
          })
        ).map((r) => r.id),
      ).toEqual([fRec.id]);
      await fileStore.delete(fRec.id);
      expect(
        await fileFindLive({
          sessionId: "fs-1",
          content: "file v2",
          identity: { sessionId: "fs-1" },
        }),
      ).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses non-primitive boundary and pagination values on findLive and falls back cleanly to memory.list for custom MemoryStore implementations", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const findLive = findLiveOf(store);
    for (const bad of [new String("s1"), ["s1"], { toJSON: () => "s1" }]) {
      await expect(
        findLive({ sessionId: bad as unknown as string, identity: { orgId: "acme" } }),
      ).rejects.toThrow(TypeError);
      await expect(
        findLive({ scope: bad as unknown as MemoryScope, identity: { orgId: "acme" } }),
      ).rejects.toThrow(MemoryScopeError);
      await expect(findLive({ identity: { orgId: "acme", ownerId: bad } })).rejects.toThrow(
        MemoryScopeError,
      );
    }
    for (const badOffset of [-1, 1.5, "0", Number.NaN]) {
      await expect(
        findLive({ offset: badOffset as unknown as number, identity: { orgId: "acme" } }),
      ).rejects.toThrow(TypeError);
    }
    for (const badLimit of [0, -5, 1.5, "10"]) {
      await expect(
        findLive({ limit: badLimit as unknown as number, identity: { orgId: "acme" } }),
      ).rejects.toThrow(TypeError);
    }
    await expect(
      findLive({ order: "newest" as unknown as "asc", identity: { orgId: "acme" } }),
    ).rejects.toThrow(TypeError);

    // Custom MemoryStore without findLive symbol falls back to memory.list() even when search() returns [] and preserves exact write-hold dedupe.
    const backing: MemoryRecord[] = [];
    let listCalls = 0;
    const customStore: MemoryStore = {
      async put(rec) {
        const now = new Date().toISOString();
        const saved: MemoryRecord = {
          ...rec,
          id: `custom_${backing.length + 1}`,
          createdAt: now,
          updatedAt: now,
        };
        backing.push(saved);
        return saved;
      },
      async search(_q: MemoryQuery): Promise<MemorySearchResult[]> {
        return [];
      },
      async list(scope) {
        listCalls += 1;
        return scope === undefined ? [...backing] : backing.filter((r) => r.scope === scope);
      },
      async delete(id) {
        const idx = backing.findIndex((r) => r.id === id);
        if (idx === -1) return false;
        backing.splice(idx, 1);
        return true;
      },
    };
    const omega = createOmega({
      memory: customStore,
      providers: [fastStubProvider()],
      agents: [
        {
          id: "agent-custom",
          name: "Custom Store Agent",
          model: "stub:fast",
          instructions: "Test",
          memory: {
            enabled: true,
            scopes: ["session"] as const,
            writeUserMessages: true,
            writeAssistantMessages: true,
          },
        },
      ],
    });
    await omega.run("agent-custom", { input: "repeat me", sessionId: "custom-s1" });
    await omega.run("agent-custom", { input: "repeat me", sessionId: "custom-s1" });
    expect(listCalls).toBeGreaterThan(0);
    expect(backing.filter((r) => r.content === "repeat me")).toHaveLength(1);
  });

  it("evaluates bounded candidates in O(1) even when all 50,000 records belong to a single session", async () => {
    const store = new InMemoryMemoryStore();
    const map = (store as unknown as { records: Map<string, unknown> }).records;
    const now = new Date().toISOString();
    for (let i = 0; i < 50_000; i += 1) {
      const id = `single_sess_${i}`;
      map.set(id, {
        id,
        scope: "session",
        ownerId: "seed-user",
        workspaceId: "ws-seed",
        agentId: "seed-agent",
        sessionId: "mega-single-session",
        content: `Single session note ${i}`,
        tags: ["conversation"],
        importance: 0.3,
        createdAt: now,
        updatedAt: now,
      });
    }
    const findLive = findLiveOf(store);
    // Warm lazy index once.
    const singleIdentity = {
      ownerId: "seed-user",
      workspaceId: "ws-seed",
      agentId: "seed-agent",
      sessionId: "mega-single-session",
    };
    const first = await findLive({
      scope: "session",
      sessionId: "mega-single-session",
      content: "Single session note 49999",
      identity: singleIdentity,
    });
    expect(first).toHaveLength(1);

    const valuesSpy = vi.spyOn(
      (store as unknown as { records: Map<string, unknown> }).records,
      "values",
    );
    const t0 = performance.now();
    for (let i = 0; i < 500; i += 1) {
      const hit = await findLive({
        sessionId: "mega-single-session",
        trimmedContent: `Single session note ${(i * 97) % 50_000}`,
        identity: singleIdentity,
      });
      expect(hit).toHaveLength(1);
    }
    const elapsedMs = performance.now() - t0;
    expect(valuesSpy).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(200);
    valuesSpy.mockRestore();
  });

  it("completes 100 concurrent runs on a 50k-record SQLite store with durable writes on, zero store.list calls, indexed lookup plan, and bounded event-loop stall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-sqlite-50k-"));
    const dbPath = join(dir, "scale.sqlite");
    const initStore = await SqliteMemoryStore.open(dbPath);
    await initStore.close();
    const seedDb = new DatabaseSync(dbPath);
    const insert = seedDb.prepare(
      "INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const now = new Date().toISOString();
    seedDb.exec("BEGIN");
    for (let i = 0; i < 50_000; i += 1) {
      insert.run(
        `seed_${i}`,
        "episodic",
        "session",
        "seed-user",
        null,
        "ws-seed",
        "seed-agent",
        `seed_sess_${i % 2000}`,
        `Seed record number ${i} for scale test`,
        '["conversation"]',
        0.3,
        now,
        now,
        "{}",
        null,
      );
    }
    seedDb.exec("COMMIT");
    seedDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    seedDb.close();

    const store = await SqliteMemoryStore.open(dbPath);
    try {
      const omega = createOmega({
        memory: store,
        providers: [fastStubProvider(15)],
        agents: [
          {
            id: "agent-scale-off",
            name: "Scale Off",
            model: "stub:fast",
            instructions: "Scale test",
            memory: {
              enabled: true,
              scopes: ["session"] as const,
              writeUserMessages: false,
              writeAssistantMessages: false,
            },
          },
          {
            id: "agent-scale-on",
            name: "Scale On",
            model: "stub:fast",
            instructions: "Scale test",
            memory: {
              enabled: true,
              scopes: ["session"] as const,
              writeUserMessages: true,
              writeAssistantMessages: true,
            },
          },
        ],
      });

      await omega.run("agent-scale-off", { input: "warmup", sessionId: "warm-off" });
      await omega.run("agent-scale-on", { input: "warmup", sessionId: "warm-on" });

      const tOff0 = performance.now();
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          omega.run("agent-scale-off", { input: `off-${i}`, sessionId: `live-off-${i}` }),
        ),
      );
      const dtOff = performance.now() - tOff0;

      const listSpy = vi.spyOn(store, "list");
      const h = monitorEventLoopDelay({ resolution: 10 });
      h.enable();
      const tOn0 = performance.now();
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          omega.run("agent-scale-on", { input: `on-${i}`, sessionId: `live-on-${i}` }),
        ),
      );
      const dtOn = performance.now() - tOn0;
      h.disable();

      const p99StallMs = h.percentile(99) / 1e6;
      const maxStallMs = h.max / 1e6;
      // Structural proof that bounded session/provenance lookup uses indexes rather than scanning 50k rows.
      const db = (store as unknown as { db: { prepare: (sql: string) => { all: (...a: unknown[]) => { detail?: string }[] } } }).db;
      const planRows = db.prepare(
        "EXPLAIN QUERY PLAN " +
        "SELECT * FROM omega_memory WHERE session_id = ? " +
        "UNION ALL " +
        "SELECT * FROM omega_memory WHERE json_extract(metadata_json, '$.sessionId') = ? AND session_id IS NULL " +
        "UNION ALL " +
        "SELECT * FROM omega_memory WHERE json_extract(metadata_json, '$.source.sessionId') = ? AND session_id IS NULL AND json_extract(metadata_json, '$.sessionId') IS NULL"
      ).all("live-on-0", "live-on-0", "live-on-0");
      const planText = planRows.map((row) => String(row.detail ?? "")).join("\n");
      expect(planText).toContain("USING INDEX");
      expect(planText).not.toMatch(/SCAN omega_memory\b/);

      expect(listSpy).not.toHaveBeenCalled();
      // Strict event-loop responsiveness SLA: p99 and max stall stay below 200ms under 100 concurrent runs.
      expect(p99StallMs).toBeLessThan(200);
      expect(maxStallMs).toBeLessThan(200);
      // Strict 2x wall-clock throughput SLA for 200 durable FULL-sync commits vs writes-off baseline.
      expect(dtOn).toBeLessThan(dtOff * 2);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("completes 100 concurrent runs on a 50k-record InMemory store with writes on within 2x of writes off and <200ms stall", async () => {
    const store = new InMemoryMemoryStore();
    const map = (store as unknown as { records: Map<string, unknown> }).records;
    const now = new Date().toISOString();
    for (let i = 0; i < 50_000; i += 1) {
      const id = `mem_seed_${i}`;
      map.set(id, {
        id,
        scope: "session",
        ownerId: "seed-user",
        workspaceId: "ws-seed",
        agentId: "seed-agent",
        sessionId: `seed_sess_${i % 2000}`,
        content: `InMemory seed ${i}`,
        tags: ["conversation"],
        importance: 0.3,
        createdAt: now,
        updatedAt: now,
      });
    }
    // Isolate automatic write-hold and write evaluation from InMemoryMemoryStore.search's full-map recall pass.
    const searchSpy = vi.spyOn(store, "search").mockResolvedValue([]);
    try {
      const omega = createOmega({
        memory: store,
        providers: [fastStubProvider(15)],
        agents: [
          {
            id: "mem-scale-off",
            name: "Off",
            model: "stub:fast",
            instructions: "Test",
            memory: {
              enabled: true,
              scopes: ["session"] as const,
              writeUserMessages: false,
              writeAssistantMessages: false,
            },
          },
          {
            id: "mem-scale-on",
            name: "On",
            model: "stub:fast",
            instructions: "Test",
            memory: {
              enabled: true,
              scopes: ["session"] as const,
              writeUserMessages: true,
              writeAssistantMessages: true,
            },
          },
        ],
      });

      // Warmup builds lazy bounded index once.
      await omega.run("mem-scale-off", { input: "warmup", sessionId: "warm-off" });
      await omega.run("mem-scale-on", { input: "warmup", sessionId: "warm-on" });

      const tOff0 = performance.now();
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          omega.run("mem-scale-off", { input: `off-${i}`, sessionId: `live-off-${i}` }),
        ),
      );
      const dtOff = performance.now() - tOff0;

      const listSpy = vi.spyOn(store, "list");
      const h = monitorEventLoopDelay({ resolution: 10 });
      h.enable();
      const tOn0 = performance.now();
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          omega.run("mem-scale-on", { input: `on-${i}`, sessionId: `live-on-${i}` }),
        ),
      );
      const dtOn = performance.now() - tOn0;
      h.disable();

      const p99StallMs = h.percentile(99) / 1e6;
      const maxStallMs = h.max / 1e6;
      expect(listSpy).not.toHaveBeenCalled();
      expect(p99StallMs).toBeLessThan(200);
      expect(maxStallMs).toBeLessThan(200);
      expect(dtOn).toBeLessThan(dtOff * 2);
    } finally {
      searchSpy.mockRestore();
    }
  }, 30_000);

  it("re-checks record expiration after awaited findLive resolves so a record expiring in flight does not suppress a new write", async () => {
    const store = new InMemoryMemoryStore();
    const omega = createOmega({
      memory: store,
      providers: [fastStubProvider(0)],
      agents: [
        {
          id: "agent-expire-inflight",
          name: "Expire Inflight",
          model: "stub:fast",
          instructions: "Test",
          memory: {
            enabled: true,
            scopes: ["session"] as const,
            writeUserMessages: true,
            writeAssistantMessages: false,
          },
        },
      ],
    });
    // Warmup once so decay maintenance is not due during the spied run.
    await omega.run("agent-expire-inflight", { input: "warmup", sessionId: "sess-warm-exp" });

    const sessionId = "sess-expire-inflight";
    const text = "expiring while findLive awaits";
    const expiresAtMs = Date.now() + 200;
    await store.put({
      scope: "session",
      agentId: "agent-expire-inflight",
      sessionId,
      content: text,
      tags: ["conversation"],
      importance: 0.3,
      metadata: { expiresAt: new Date(expiresAtMs).toISOString() },
    });

    const originalFindLive = findLiveOf(store);
    let releaseLookup!: () => void;
    let lookupStarted!: () => void;
    const lookupStartedPromise = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let intercepted = false;
    Object.defineProperty(store, FIND_LIVE_SYMBOL, {
      configurable: true,
      value: async (query: Parameters<BoundedFindLive>[0]) => {
        const result = await originalFindLive(query);
        if (!intercepted && query.sessionId === sessionId) {
          intercepted = true;
          lookupStarted();
          await gate;
        }
        return result;
      },
    });

    const listSpy = vi.spyOn(store, "list");
    const runPromise = omega.run("agent-expire-inflight", {
      input: text,
      sessionId,
    });
    await lookupStartedPromise;
    // Wait until after expiresAtMs while the awaited findLive promise is still pending.
    while (Date.now() <= expiresAtMs + 15) {
      await new Promise((r) => setTimeout(r, 10));
    }
    releaseLookup();
    await runPromise;

    expect(listSpy).not.toHaveBeenCalled();
    const all = await store.list("session");
    const matching = all.filter((r) => r.sessionId === sessionId && r.content === text);
    expect(matching).toHaveLength(2);
  });

  it("preserves SQLite default FULL synchronous durability on file-backed stores", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-sqlite-sync-"));
    const dbPath = join(dir, "durability.sqlite");
    const store = await SqliteMemoryStore.open(dbPath);
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const row = db.prepare("PRAGMA synchronous").get() as { synchronous: number };
      expect(row.synchronous).toBe(2);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["in-memory", "file", "sqlite"] as const)(
    "%s: tenant-scoped memory view forwards findLive with zero store.list calls and enforces strict tenant isolation",
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), `omega-tenant-view-findlive-${kind}-`));
      const store =
        kind === "in-memory"
          ? new InMemoryMemoryStore({ tenancy: "multi-tenant" })
          : kind === "file"
            ? new FileMemoryStore(join(dir, "mem.json"), { tenancy: "multi-tenant" })
            : await SqliteMemoryStore.open(join(dir, "mem.sqlite"), { tenancy: "multi-tenant" });
      try {
        const tenantA = { orgId: "org-a", workspaceId: "ws-a", ownerId: "user-a" } as const;
        const tenantB = { orgId: "org-b", workspaceId: "ws-b", ownerId: "user-b" } as const;
        const viewA = createTenantScopedMemoryStore(store, tenantA);
        const viewB = createTenantScopedMemoryStore(store, tenantB);

        const sessionId = "shared-tenant-sess";
        const content = "shared tenant conversation turn";

        // Tenant B already holds an identical sessionId + content record (both user/owner-bound and org-scoped).
        await viewB.put({
          scope: "user",
          orgId: tenantB.orgId,
          workspaceId: tenantB.workspaceId,
          ownerId: tenantB.ownerId,
          agentId: "agent-tenant",
          content,
          tags: ["conversation"],
          importance: 0.3,
          metadata: { sessionId },
        });
        await viewB.put({
          scope: "org",
          orgId: tenantB.orgId,
          sessionId,
          content,
          tags: ["conversation"],
          importance: 0.3,
        });

        const omegaA = createOmega({
          memory: viewA,
          providers: [fastStubProvider(0)],
          agents: [
            {
              id: "agent-tenant",
              name: "Tenant Agent",
              model: "stub:fast",
              instructions: "Test",
              memory: {
                enabled: true,
                scopes: ["user"] as const,
                writeUserMessages: true,
                writeAssistantMessages: false,
              },
            },
          ],
        });
        await omegaA.run("agent-tenant", {
          input: "warmup",
          sessionId: "sess-warm-tenant",
          userId: tenantA.ownerId,
          orgId: tenantA.orgId,
          workspaceId: tenantA.workspaceId,
        });

        const listSpy = vi.spyOn(store, "list");
        const viewAListSpy = vi.spyOn(viewA, "list");

        // (a) Automatic write for Tenant A must use findLive (0 store.list calls) and must NOT be held by Tenant B.
        await omegaA.run("agent-tenant", {
          input: content,
          sessionId,
          userId: tenantA.ownerId,
          orgId: tenantA.orgId,
          workspaceId: tenantA.workspaceId,
        });
        expect(listSpy).not.toHaveBeenCalled();
        expect(viewAListSpy).not.toHaveBeenCalled();

        // Second identical run for Tenant A IS held by Tenant A own record, still with 0 store.list calls.
        await omegaA.run("agent-tenant", {
          input: content,
          sessionId,
          userId: tenantA.ownerId,
          orgId: tenantA.orgId,
          workspaceId: tenantA.workspaceId,
        });
        expect(listSpy).not.toHaveBeenCalled();
        expect(viewAListSpy).not.toHaveBeenCalled();

        // (b) Direct findLive calls on viewA with spoofed identity/scope never return Tenant B records.
        const viewAFindLive = findLiveOf(viewA);
        const spoofedUser = await viewAFindLive({
          scope: "user",
          sessionId,
          content,
          identity: { ...tenantB },
        });
        expect(spoofedUser.every((r) => r.orgId === tenantA.orgId)).toBe(true);
        expect(spoofedUser).toHaveLength(1);

        const spoofedOrg = await viewAFindLive({
          scope: "org",
          sessionId,
          content,
          identity: { ...tenantB },
        });
        expect(spoofedOrg).toHaveLength(0);

        await expect(
          viewAFindLive({
            sessionId,
            content,
            allTenants: true,
          }),
        ).rejects.toThrow(MemoryScopeError);
        expect(listSpy).not.toHaveBeenCalled();

        // Verify exact record counts stored (Tenant A wrote exactly 1 user record; Tenant B untouched).
        listSpy.mockRestore();
        const tenantARecords = await viewA.list("user");
        expect(tenantARecords.filter((r) => r.content === content)).toHaveLength(1);
      } finally {
        if ("close" in store && typeof store.close === "function") {
          await store.close();
        }
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("tenant-scoped memory view omits findLive when underlying store lacks it and re-filters leaky underlying findLive", async () => {
    const backing: MemoryRecord[] = [];
    const customWithoutFindLive: MemoryStore = {
      async put(record) {
        const now = new Date().toISOString();
        const saved: MemoryRecord = {
          ...record,
          id: `c_${backing.length + 1}`,
          createdAt: now,
          updatedAt: now,
        };
        backing.push(saved);
        return saved;
      },
      async search(_query: MemoryQuery): Promise<MemorySearchResult[]> {
        return [];
      },
      async list() {
        return [...backing];
      },
      async delete() {
        return false;
      },
    };
    const viewWithout = createTenantScopedMemoryStore(customWithoutFindLive, { orgId: "org-a" });
    expect((viewWithout as unknown as Record<symbol, unknown>)[FIND_LIVE_SYMBOL]).toBeUndefined();

    // Leaky underlying store whose findLive ignores identity/scope and returns another tenant record too.
    const now = new Date().toISOString();
    const foreignRecord: MemoryRecord = {
      id: "foreign_1",
      scope: "user",
      orgId: "org-b",
      ownerId: "user-b",
      sessionId: "sess-1",
      content: "leaky",
      tags: [],
      importance: 0.5,
      createdAt: now,
      updatedAt: now,
    };
    const ownRecord: MemoryRecord = {
      id: "own_1",
      scope: "user",
      orgId: "org-a",
      ownerId: "user-a",
      sessionId: "sess-1",
      content: "leaky",
      tags: [],
      importance: 0.5,
      createdAt: now,
      updatedAt: now,
    };
    let observedQuery: Record<string, unknown> | undefined;
    const leakyStore: MemoryStore = { ...customWithoutFindLive };
    Object.defineProperty(leakyStore, FIND_LIVE_SYMBOL, {
      configurable: true,
      value: async (q: Record<string, unknown>) => {
        observedQuery = q;
        return [foreignRecord, ownRecord];
      },
    });
    const viewLeaky = createTenantScopedMemoryStore(
      leakyStore,
      { orgId: "org-a", ownerId: "user-a" },
      { tenancy: "multi-tenant" },
    );
    const results = await findLiveOf(viewLeaky)({
      scope: "user",
      sessionId: "sess-1",
      content: "leaky",
      identity: { orgId: "org-b", ownerId: "user-b" },
      limit: 1,
    });
    expect(observedQuery?.identity).toEqual({ orgId: "org-a", ownerId: "user-a" });
    expect(results.map((r) => r.id)).toEqual(["own_1"]);
  });

  it("an identity read with no scope or session (the conflict gate's) reads only the identity's scope bindings and global, and keeps org-less records", async () => {
    type FindLive = (query: {
      readonly identity?: Record<string, string>;
      readonly allTenants?: boolean;
    }) => Promise<{ readonly id: string }[]>;
    const findLiveOf = (store: object): FindLive => {
      const fn = (store as Record<symbol, unknown>)[
        Symbol.for("omega.memory.findLive")
      ] as FindLive;
      return (query) => fn.call(store, query);
    };
    const ids = (rows: readonly { readonly id: string }[]) => rows.map((row) => row.id).sort();
    const dir = mkdtempSync(join(tmpdir(), "omega-bounded-identity-"));
    try {
      for (const tenancy of ["single-org", "multi-tenant"] as const) {
        // SQLite: seed rows directly so the multi-tenant store also holds org-less records (a v1 install's notes).
        const dbPath = join(dir, `${tenancy}.sqlite`);
        await (await SqliteMemoryStore.open(dbPath, { tenancy })).close();
        const seedDb = new DatabaseSync(dbPath);
        const insert = seedDb.prepare(
          "INSERT INTO omega_memory (id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        const at = new Date().toISOString();
        const row = (
          id: string,
          scope: string,
          ownerId: string | null,
          orgId: string | null,
          workspaceId: string | null,
        ) =>
          insert.run(
            id,
            "semantic",
            scope,
            ownerId,
            orgId,
            workspaceId,
            null,
            null,
            `note ${id}`,
            "[]",
            0.5,
            at,
            at,
            null,
            null,
          );
        seedDb.exec("BEGIN");
        row("ada-acme", "user", "ada", "acme", null);
        row("ada-orgless", "user", "ada", null, null);
        row("ws-acme", "workspace", null, "acme", "w1");
        row("shared", "global", null, null, null);
        for (let i = 0; i < 400; i += 1) row(`bob-${i}`, "user", "bob", "acme", null);
        for (let i = 0; i < 400; i += 1) row(`ws2-${i}`, "workspace", null, "acme", "w2");
        seedDb.exec("COMMIT");
        seedDb.close();
        const store = await SqliteMemoryStore.open(dbPath, { tenancy });
        try {
          const identity = { ownerId: "ada", orgId: "acme", workspaceId: "w1" };
          const db = (
            store as unknown as {
              db: { prepare: (sql: string) => { all: (...a: unknown[]) => unknown[] } };
            }
          ).db;
          const prepare = db.prepare.bind(db);
          let rowsRead = 0;
          db.prepare = (sql: string) => {
            const statement = prepare(sql);
            const all = statement.all.bind(statement);
            return Object.assign(statement, {
              all: (...a: unknown[]) => {
                const rows = all(...a);
                rowsRead += rows.length;
                return rows;
              },
            });
          };
          const found = await findLiveOf(store)({ identity });
          db.prepare = prepare;
          // The same records the list law gives the identity, org-less note included, from the 4 rows its bindings name.
          expect(ids(found)).toEqual(ids(await store.list(undefined, { identity })));
          expect(ids(found)).toContain("ada-orgless");
          expect(rowsRead).toBeLessThanOrEqual(4);
        } finally {
          await store.close();
        }
      }

      // InMemory: once its index is built, an identity read never walks the record map.
      const memory = new InMemoryMemoryStore();
      for (let i = 0; i < 400; i += 1)
        await memory.put({
          scope: "user",
          ownerId: "bob",
          content: `bob ${i}`,
          tags: [],
          importance: 0.5,
        });
      const ada = await memory.put({
        scope: "user",
        ownerId: "ada",
        content: "ada note",
        tags: [],
        importance: 0.5,
      });
      const shared = await memory.put({
        scope: "global",
        content: "shared note",
        tags: [],
        importance: 0.5,
      });
      await findLiveOf(memory)({ identity: { ownerId: "ada" } });
      const values = vi.spyOn(
        (memory as unknown as { records: Map<string, unknown> }).records,
        "values",
      );
      const found = await findLiveOf(memory)({ identity: { ownerId: "ada" } });
      expect(values).not.toHaveBeenCalled();
      values.mockRestore();
      expect(ids(found)).toEqual([ada.id, shared.id].sort());
      expect(ids(found)).toEqual(
        ids(await memory.list(undefined, { identity: { ownerId: "ada" } })),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });


});


describe("bounded store reads for gatedPut/fact-writer, conflict gate, and session digest", () => {
  async function openStoreByKind(
    kind: "in-memory" | "file" | "sqlite",
    options?: { readonly tenancy?: "single-org" | "multi-tenant" },
  ): Promise<{ store: MemoryConnector; cleanup: () => void }> {
    const tenancy = options?.tenancy;
    if (kind === "in-memory") {
      return {
        store: new InMemoryMemoryStore({
          embedder: null,
          ...(tenancy !== undefined ? { tenancy } : {}),
        }),
        cleanup: () => {},
      };
    }
    const dir = mkdtempSync(join(tmpdir(), `omega-bounded-reads-${kind}-`));
    if (kind === "file") {
      const store = new FileMemoryStore(join(dir, "memory.json"), {
        embedder: null,
        ...(tenancy !== undefined ? { tenancy } : {}),
      });
      return { store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
    }
    const store = await SqliteMemoryStore.open(join(dir, "memory.db"), {
      ...(tenancy !== undefined ? { tenancy } : {}),
    });
    return {
      store,
      cleanup: () => {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it.each(["in-memory", "file", "sqlite"] as const)(
    "%s: gatedPut provenance and conversationFactWriter use bounded lookups with zero store.list calls",
    async (kind) => {
      const { store, cleanup } = await openStoreByKind(kind);
      try {
        // Seed unrelated sessions and owners to verify bounded lookup never scans the full store.
        for (let i = 0; i < 40; i += 1) {
          await store.put({
            scope: "user",
            ownerId: `other-user-${i}`,
            agentId: "fact-agent",
            kind: "episodic",
            content: `unrelated memory ${i}`,
            tags: ["conversation"],
            importance: 0.3,
            metadata: { sessionId: `other-session-${i}` },
          });
        }
        const factWriter: ConversationFactWriter = async (input) => {
          const latest = input.sources.at(-1)!;
          return {
            facts: [
              {
                subject: "Ada",
                relation: "lives_in",
                object: latest.content.includes("Kyoto") ? "Kyoto" : "Osaka",
                content: latest.content,
                kind: "semantic",
                assertionStatus: "completed",
                negated: false,
                event: false,
                supports: [
                  {
                    recordId: latest.recordId,
                    start: latest.start,
                    end: latest.end,
                    quote: latest.content,
                  },
                ],
              },
            ],
          };
        };
        const runtime = new OmegaRuntime({
          memory: store,
          providers: new ProviderRegistry().register(fastStubProvider()),
          trace: new InMemoryTraceSink(),
          autoTracing: false,
          sandboxFactory: () => new NoopSandbox(),
          conversationFactWriter: factWriter,
          conversationFactTimeoutMs: 2000,
          memoryMaintenance: false,
        });
        const agent: AgentSpec = {
          id: "fact-agent",
          name: "FactAgent",
          model: "stub:fast",
          instructions: "Reply briefly.",
          memory: {
            enabled: true,
            scopes: ["user"],
            writeUserMessages: true,
            writeAssistantMessages: false,
            topK: 5,
            workingMemory: false,
          },
        };

        const listSpy = vi.spyOn(store, "list");
        const r1 = await runtime.run(agent, {
          input: "Ada lives in Osaka.",
          sessionId: "sess-facts-1",
          userId: "ada",
        });
        const r2 = await runtime.run(agent, {
          input: "Ada moved to Kyoto.",
          sessionId: "sess-facts-1",
          userId: "ada",
        });
        expect(listSpy).not.toHaveBeenCalled();

        // Both raw turns have monotonically increasing turnIndex and derived facts were persisted.
        const raw1 = r1.memoriesWritten.find((r) => r.tags.includes("conversation"));
        const raw2 = r2.memoriesWritten.find((r) => r.tags.includes("conversation"));
        expect((raw1?.metadata?.source as { turnIndex?: number } | undefined)?.turnIndex).toBe(0);
        expect((raw2?.metadata?.source as { turnIndex?: number } | undefined)?.turnIndex).toBe(1);
        expect(r1.memoriesWritten.some((r) => r.kind === "semantic" && r.content.includes("Osaka"))).toBe(true);
        expect(r2.memoriesWritten.some((r) => r.kind === "semantic" && r.content.includes("Kyoto"))).toBe(true);
      } finally {
        cleanup();
      }
    },
  );

  it.each(["in-memory", "file", "sqlite"] as const)(
    "%s: conflict gate bounds tenant and link-endpoint reads with zero store.list calls",
    async (kind) => {
      const { store, cleanup } = await openStoreByKind(kind, { tenancy: "multi-tenant" });
      try {
        // Seed unrelated tenants and a hidden cross-tenant link + dangling link.
        for (let i = 0; i < 30; i += 1) {
          await store.put({
            scope: "user",
            orgId: `org-noise-${i}`,
            ownerId: `user-noise-${i}`,
            agentId: "conflict-agent",
            kind: "semantic",
            content: `I always prefer window seats noise-${i}.`,
            tags: ["preference"],
            importance: 0.5,
          });
        }
        const orgAPref = await store.put({
          scope: "user",
          orgId: "org-a",
          ownerId: "ada",
          agentId: "conflict-agent",
          kind: "semantic",
          content: "I prefer window seats.",
          tags: ["preference"],
          importance: 0.7,
        });
        const orgBPref = await store.put({
          scope: "user",
          orgId: "org-b",
          ownerId: "ada",
          agentId: "conflict-agent",
          kind: "semantic",
          content: "I prefer aisle seats.",
          tags: ["preference"],
          importance: 0.7,
        });
        // Add a contradiction link between two records in org-b (hidden from org-a) so conflict gate
        // must classify unknown link endpoints via bounded findLive({ ids, allTenants: true }).
        const orgBContradiction = await store.put({
          scope: "user",
          orgId: "org-b",
          ownerId: "ada",
          agentId: "conflict-agent",
          kind: "semantic",
          content: "I do not prefer aisle seats.",
          tags: ["preference"],
          importance: 0.7,
        });
        await store.createLink({
          sourceId: orgBPref.id,
          targetId: orgBContradiction.id,
          kind: "contradicts",
        });

        // Also seed a same-tenant contradiction link inside org-a to prove conflict blocking still fires.
        const orgAConflict = await store.put({
          scope: "user",
          orgId: "org-a",
          ownerId: "ada",
          agentId: "conflict-agent",
          kind: "semantic",
          content: "I never want window seats.",
          tags: ["preference"],
          importance: 0.7,
        });
        await store.createLink({
          sourceId: orgAPref.id,
          targetId: orgAConflict.id,
          kind: "contradicts",
        });

        const listSpy = vi.spyOn(store, "list");
        const trace = new InMemoryTraceSink();
        const strictPolicy = { mode: "strict" as const };

        // (1) org-a write is blocked by org-a's own contradiction link with 0 store.list calls.
        const blocked = await persistAutomaticConversationMemoryRecord({
          memory: store,
          trace,
          traceId: "trace-cg-1",
          runId: "run-cg-1",
          record: {
            scope: "user",
            orgId: "org-a",
            ownerId: "ada",
            agentId: "conflict-agent",
            kind: "semantic",
            content: "Seat note for org-a.",
            tags: ["conversation"],
            importance: 0.5,
          },
          conflictPolicy: strictPolicy,
        });
        expect(blocked).toBeUndefined();

        // (2) org-c write (no contradictions in org-c) is admitted despite org-a and org-b links, with 0 store.list calls.
        const allowed = await persistAutomaticConversationMemoryRecord({
          memory: store,
          trace,
          traceId: "trace-cg-2",
          runId: "run-cg-2",
          record: {
            scope: "user",
            orgId: "org-c",
            ownerId: "ada",
            agentId: "conflict-agent",
            kind: "semantic",
            content: "Seat note for org-c.",
            tags: ["conversation"],
            importance: 0.5,
          },
          conflictPolicy: strictPolicy,
        });
        expect(allowed?.content).toBe("Seat note for org-c.");

        // (3) Global-only review when candidate has no orgId uses bounded global lookup (0 store.list calls)
        // before multi-tenant store.put rejects an un-orged write.
        await expect(
          persistAutomaticConversationMemoryRecord({
            memory: store,
            trace,
            traceId: "trace-cg-3",
            runId: "run-cg-3",
            record: {
              scope: "global",
              kind: "semantic",
              content: "Shared release note.",
              tags: ["global"],
              importance: 0.5,
            },
            conflictPolicy: strictPolicy,
          }),
        ).rejects.toThrow(MemoryScopeError);
        expect(listSpy).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    },
  );

  it.each(["in-memory", "file", "sqlite"] as const)(
    "%s: session digest assembly and reflector use bounded findLive with zero store.list calls",
    async (kind) => {
      const { store, cleanup } = await openStoreByKind(kind);
      try {
        // Seed unrelated non-digest records across many sessions/owners.
        for (let i = 0; i < 40; i += 1) {
          await store.put({
            scope: "workspace",
            workspaceId: `w-other-${i}`,
            ownerId: `other-${i}`,
            agentId: "digest-agent",
            kind: "episodic",
            content: `unrelated history turn ${i}`,
            tags: ["conversation"],
            importance: 0.3,
          });
        }
        const liveTurn = await store.put({
          scope: "workspace",
          workspaceId: "w1",
          ownerId: "ada",
          agentId: "digest-agent",
          kind: "episodic",
          content: "We finalized the garden greenhouse blueprint on Tuesday.",
          tags: ["conversation"],
          importance: 0.3,
        });
        const deletedTurn = await store.put({
          scope: "workspace",
          workspaceId: "w1",
          ownerId: "ada",
          agentId: "digest-agent",
          kind: "episodic",
          content: "The temporary placeholder budget number should be removed.",
          tags: ["conversation"],
          importance: 0.3,
        });
        await store.put({
          scope: "workspace",
          workspaceId: "w1",
          ownerId: "ada",
          agentId: "digest-agent",
          kind: "episodic",
          content: liveTurn.content,
          tags: ["session-digest"],
          importance: 0.5,
          metadata: {
            sessionDigest: {
              version: "session-digest/v1",
              sessionId: "s-digest-1",
              startedAt: "2026-01-03T09:00:00.000Z",
              turnCount: 1,
              sentences: [{ text: liveTurn.content, sourceId: liveTurn.id }],
            },
            source: { timestamp: "2026-01-03T09:00:00.000Z" },
          },
        });
        await store.put({
          scope: "workspace",
          workspaceId: "w1",
          ownerId: "ada",
          agentId: "digest-agent",
          kind: "episodic",
          content: deletedTurn.content,
          tags: ["session-digest"],
          importance: 0.5,
          metadata: {
            sessionDigest: {
              version: "session-digest/v1",
              sessionId: "s-digest-2",
              startedAt: "2026-01-04T09:00:00.000Z",
              turnCount: 1,
              sentences: [{ text: deletedTurn.content, sourceId: deletedTurn.id }],
            },
            source: { timestamp: "2026-01-04T09:00:00.000Z" },
          },
        });
        // Delete one cited source turn to prove reflector's bounded findLive({ ids }) detects erasure.
        await store.delete(deletedTurn.id);

        const agent: AgentSpec = {
          id: "digest-agent",
          name: "DigestAgent",
          model: "stub:fast",
          instructions: "Answer.",
          memory: {
            enabled: true,
            scopes: ["workspace"],
            retrieval: { mode: "keyword" },
            contextBudget: 800,
            writeUserMessages: false,
            writeAssistantMessages: false,
          },
        };
        const context: RuntimeContext = {
          runId: "run-digest",
          traceId: "trace-digest",
          agent,
          sessionId: "current-session",
          workspaceId: "w1",
        };

        const listSpy = vi.spyOn(store, "list");

        // (1) Standard summary digest assembly uses findLive({ hasSessionDigest: true, identity }).
        const summaryPack = await assembleContextPack({
          agent,
          context,
          input: {
            input: "Summarize what we discussed earlier across sessions.",
            sessionId: "current-session",
            workspaceId: "w1",
            userId: "ada",
          },
          memory: store,
          options: { sessionDigestShare: 0.35 },
        });
        const summaryText = renderContextPack(summaryPack);
        expect(summaryText).toContain("Session 1 -");
        expect(summaryText).toContain("greenhouse blueprint");

        // (2) Reflector verifies live source IDs via findLive({ ids, identity }) and drops deleted source sentence.
        const reflectedPack = await assembleContextPack({
          agent,
          context,
          input: {
            input: "What did we finalize?",
            sessionId: "current-session",
            workspaceId: "w1",
            userId: "ada",
          },
          memory: store,
          options: {
            sessionDigestShare: 0.35,
            sessionDigestMode: "always",
            sessionDigestReflector: true,
          },
        });
        const reflectedText = renderContextPack(reflectedPack);
        expect(reflectedText).toContain("Session 1 -");
        expect(reflectedText).toContain("greenhouse blueprint");
        const digestSection = reflectedPack.blocks?.find((b) => b.content.includes("Session 1 -"))?.content ?? reflectedText;
        expect(digestSection).toContain("greenhouse blueprint");
        expect(digestSection).not.toContain("temporary placeholder budget number");

        // (3) factResolveAuto also uses bounded findLive({ identity }) rather than store.list.
        const autoPack = await assembleContextPack({
          agent,
          context,
          input: {
            input: "What did we finalize?",
            sessionId: "current-session",
            workspaceId: "w1",
            userId: "ada",
          },
          memory: store,
          options: {
            sessionDigestShare: 0.35,
            sessionDigestMode: "always",
            sessionDigestReflector: true,
            factResolveAuto: true,
          },
        });
        expect(renderContextPack(autoPack)).toContain("greenhouse blueprint");

        // (4) Tenant-scoped view also uses bounded findLive with 0 list calls on view or backing store.
        const view = createTenantScopedMemoryStore(store, {
          workspaceId: "w1",
          ownerId: "ada",
        });
        const viewListSpy = vi.spyOn(view, "list");
        const viewPack = await assembleContextPack({
          agent,
          context,
          input: {
            input: "What did we finalize?",
            sessionId: "current-session",
            workspaceId: "w1",
            userId: "ada",
          },
          memory: view,
          options: {
            sessionDigestShare: 0.35,
            sessionDigestMode: "always",
            sessionDigestReflector: true,
          },
        });
        const viewText = renderContextPack(viewPack);
        expect(viewText).toContain("Session 1 -");
        expect(viewText).toContain("greenhouse blueprint");
        const viewDigestSection = viewPack.blocks?.find((b) => b.content.includes("Session 1 -"))?.content ?? viewText;
        expect(viewDigestSection).toContain("greenhouse blueprint");
        expect(viewDigestSection).not.toContain("temporary placeholder budget number");

        expect(viewListSpy).not.toHaveBeenCalled();
        expect(listSpy).not.toHaveBeenCalled();
      } finally {
        cleanup();
      }
    },
  );

  it("validates ids and hasSessionDigest on findLive and keeps digest/binding indexes consistent across mutations", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const findLive = findLiveOf(store);
    await expect(
      findLive({ hasSessionDigest: "yes" as unknown as boolean }),
    ).rejects.toThrow(TypeError);
    await expect(
      findLive({ ids: "not-an-array" as unknown as string[] }),
    ).rejects.toThrow(TypeError);
    await expect(
      findLive({ ids: [new String("mem_1") as unknown as string] }),
    ).rejects.toThrow(TypeError);

    const rec = await store.put({
      scope: "user",
      ownerId: "ada",
      kind: "episodic",
      content: "digest v1",
      tags: ["session-digest"],
      importance: 0.5,
      metadata: {
        sessionDigest: {
          version: "session-digest/v1",
          sessionId: "s1",
          startedAt: "2026-01-01T00:00:00.000Z",
          turnCount: 1,
          sentences: [],
        },
      },
    });
    expect((await findLive({ hasSessionDigest: true, identity: { ownerId: "ada" } })).map((r) => r.id)).toEqual([rec.id]);
    expect((await findLive({ ids: [rec.id, rec.id], identity: { ownerId: "ada" } })).map((r) => r.id)).toEqual([rec.id]);

    // Removing sessionDigest metadata via update drops it from the digest index while keeping binding index intact.
    await store.update(rec.id, { content: "plain v2", metadata: {} });
    expect(await findLive({ hasSessionDigest: true, identity: { ownerId: "ada" } })).toEqual([]);
    expect((await findLive({ scope: "user", identity: { ownerId: "ada" } })).map((r) => r.id)).toEqual([rec.id]);

    // Deleting removes it from both binding and id lookups.
    await store.delete(rec.id);
    expect(await findLive({ scope: "user", identity: { ownerId: "ada" } })).toEqual([]);
    expect(await findLive({ ids: [rec.id], identity: { ownerId: "ada" } })).toEqual([]);
  });

  it("custom MemoryStore without findLive keeps list() as completeness fallback across writeSessionDigests, standing directives, contexts, and runtime paths", async () => {
    const backing: MemoryRecord[] = [];
    let listCalls = 0;
    const customStore: MemoryStore = {
      async put(rec) {
        const now = new Date().toISOString();
        const saved: MemoryRecord = {
          ...rec,
          id: `c_list_${backing.length + 1}`,
          createdAt: now,
          updatedAt: now,
        };
        backing.push(saved);
        return saved;
      },
      // Return empty from relevance-ranked search to prove completeness-critical paths use list() fallback rather than search().
      async search(_q: MemoryQuery): Promise<MemorySearchResult[]> {
        return [];
      },
      async list(scope) {
        listCalls += 1;
        return scope === undefined ? [...backing] : backing.filter((r) => r.scope === scope);
      },
      async delete(id) {
        const idx = backing.findIndex((r) => r.id === id);
        if (idx === -1) return false;
        backing.splice(idx, 1);
        return true;
      },
    };

    const providers = new ProviderRegistry();
    providers.register(fastStubProvider(0));
    const factWriter: ConversationFactWriter = async (window) => [
      {
        subject: "release",
        attribute: "window",
        value: "Friday",
        content: "Release window is Friday",
        sourceRecordIds: [window.sources[0]!.recordId],
        confidence: 0.9,
      },
    ];
    const runtime = new OmegaRuntime({
      providers,
      memory: customStore,
      sandbox: new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      conversationProvenance: true,
      conversationFactWriter: factWriter,
    });
    const agent: AgentSpec = {
      id: "agent-custom-all",
      name: "Custom All",
      model: "stub:fast",
      instructions: "Test",
      memory: {
        enabled: true,
        scopes: ["session", "user"] as const,
        writeUserMessages: true,
        writeAssistantMessages: true,
      },
      memoryConflictPolicy: { mode: "warn" },
    };
    const context: RuntimeContext = {
      traceId: "tr-custom-all",
      runId: "run-custom-all",
      sessionId: "sess-custom-all",
      agentId: agent.id,
      userId: "ada",
    };

    await runtime.run(agent, { input: "Release window is Friday", sessionId: "sess-custom-all", userId: "ada" }, context);

    // 1) writeSessionDigests on a minimal store with ONLY { put, list, delete } (no findLive, no search) must write & dedupe digests, never return [].
    const minimalDigestStore: Pick<MemoryStore, "put" | "list" | "delete"> = {
      put: (rec) => customStore.put(rec),
      list: (scope, opts) => customStore.list(scope, opts),
      delete: (id, opts) => customStore.delete(id, opts),
    };
    const firstDigests = await writeSessionDigests(minimalDigestStore, {
      sessionId: "sess-custom-all",
      identity: { ownerId: "ada", agentId: agent.id, sessionId: "sess-custom-all" },
    });
    expect(firstDigests.length).toBeGreaterThan(0);
    const secondDigests = await writeSessionDigests(minimalDigestStore, {
      sessionId: "sess-custom-all",
      identity: { ownerId: "ada", agentId: agent.id, sessionId: "sess-custom-all" },
    });
    expect(secondDigests.map((d) => d.id)).toEqual(firstDigests.map((d) => d.id));

    // 2) Standing directives on custom store without findLive (and with empty search()) must still be listed via list().
    const markedDirective = await markStandingDirective(
      {
        scope: "user",
        ownerId: "ada",
        kind: "semantic",
        content: "Always summarize release notes in bullets.",
        tags: ["conversation"],
        importance: 0.7,
      },
      async () => customStore.list("user"),
    );
    const savedDirective = await customStore.put(markedDirective);
    const directives = await listStandingDirectiveRecords(customStore, ["user"], { ownerId: "ada" });
    expect(directives.map((r) => r.id)).toContain(savedDirective.id);

    // 3) Context assembly with session digests on custom store without findLive (and empty search()) must still attach digests via list().
    const pack = await assembleContextPack({
      agent,
      context,
      input: { input: "Summarize our past sessions", sessionId: "sess-custom-all-2", userId: "ada" },
      memory: customStore,
      options: { sessionDigestShare: 0.35, sessionDigestMode: "always" },
    });
    expect(renderContextPack(pack)).toContain("Release window is Friday");

    // 4) Conflict gate on custom store without findLive works cleanly via list().
    await persistAutomaticConversationMemoryRecord({
      memory: customStore,
      trace: new InMemoryTraceSink(),
      traceId: "tr-cg",
      runId: "run-cg",
      conflictPolicy: { mode: "warn" },
      record: {
        scope: "user",
        ownerId: "ada",
        kind: "semantic",
        content: "Release window is Monday",
        tags: ["conversation"],
        importance: 0.5,
      },
    });

    expect(listCalls).toBeGreaterThan(0);
  });

  it("supports single-snapshot unlimited findLive as well as explicit limit, offset, and order across InMemory, File, Sqlite, and TenantScoped stores", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-findlive-page-"));
    const fileStore = new FileMemoryStore(join(dir, "mem.json"));
    const sqliteStore = await SqliteMemoryStore.open(join(dir, "mem.sqlite"));
    const memStore = new InMemoryMemoryStore();
    const tenantUnderlying = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const tenantView = createTenantScopedMemoryStore(tenantUnderlying, { orgId: "acme", ownerId: "ada" });
    try {
      const stores: readonly { readonly name: string; readonly store: MemoryStore; readonly identity: Record<string, string> }[] = [
        { name: "in-memory", store: memStore, identity: { ownerId: "ada" } },
        { name: "file", store: fileStore, identity: { ownerId: "ada" } },
        { name: "sqlite", store: sqliteStore, identity: { ownerId: "ada" } },
        { name: "tenant-view", store: tenantView, identity: { orgId: "acme", ownerId: "ada" } },
      ];
      for (const { store, identity } of stores) {
        const expectedIds: string[] = [];
        for (let i = 0; i < 11; i += 1) {
          const saved = await store.put({
            scope: "user",
            ...identity,
            content: `page-rec-${String(i).padStart(2, "0")}`,
            tags: ["paging"],
            importance: 0.5,
          });
          expectedIds.push(saved.id);
        }
        const findLive = findLiveOf(store);
        const page0 = await findLive({ scope: "user", identity, limit: 4, offset: 0 });
        const page1 = await findLive({ scope: "user", identity, limit: 4, offset: 4 });
        const page2 = await findLive({ scope: "user", identity, limit: 4, offset: 8 });
        expect([...page0, ...page1, ...page2].map((r) => r.id)).toEqual(expectedIds);

        const descTop3 = await findLive({ scope: "user", identity, limit: 3, offset: 0, order: "desc" });
        expect(descTop3.map((r) => r.id)).toEqual(expectedIds.slice(-3).reverse());

        const allSingleSnapshot = await findLive({ scope: "user", identity });
        expect(allSingleSnapshot.map((r) => r.id)).toEqual(expectedIds);
      }
    } finally {
      sqliteStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves 100% completeness past page/limit boundaries for doc re-ingest replace, ingest dedupe, write-hold, standing directives+retractions, and session digests with zero store.list calls", async () => {
    const pastIso = new Date(Date.now() - 60_000).toISOString();

    // 1) Doc re-ingest replace with > 2048 records in scope (target doc placed AFTER index 2048).
    {
      const store = new InMemoryMemoryStore();
      const listSpy = vi.spyOn(store, "list");
      const binding = { scope: "workspace" as const, workspaceId: "ws-reingest" };
      for (let i = 0; i < 2100; i += 1) {
        await store.put({
          scope: "workspace",
          workspaceId: "ws-reingest",
          content: `filler-doc-scope-${i}`,
          tags: ["filler"],
          importance: 0.2,
        });
      }
      const provenance = { sourceUri: "file://handbook.md", channel: "docs", actor: "ada" } as const;
      const firstIngest = await ingestMemoryDocument(
        {
          id: "doc-handbook",
          text: "Version one policy text for quarterly vendor reviews.",
          provenance,
          binding,
        },
        { store },
      );
      expect(firstIngest.recordIds.length).toBeGreaterThan(0);

      const secondIngest = await ingestMemoryDocument(
        {
          id: "doc-handbook",
          text: "Version two updated policy text for annual vendor reviews.",
          provenance,
          binding,
        },
        { store },
      );
      expect(secondIngest.recordIds.length).toBeGreaterThan(0);
      expect(secondIngest.recordIds).not.toEqual(firstIngest.recordIds);
      const remainingOld = await findLiveOf(store)({ ids: firstIngest.recordIds, identity: binding });
      expect(remainingOld).toEqual([]);
      const liveNew = await findLiveOf(store)({ ids: secondIngest.recordIds, identity: binding });
      expect(liveNew).toHaveLength(secondIngest.recordIds.length);
      expect(listSpy).not.toHaveBeenCalled();
    }

    // 2) Ingest conversation dedupe with > 2048 records in scope (prior turns placed AFTER index 2048).
    {
      const store = new InMemoryMemoryStore();
      const listSpy = vi.spyOn(store, "list");
      const binding = { scope: "session" as const, sessionId: "sess-ingest-dedupe" };
      for (let i = 0; i < 2100; i += 1) {
        await store.put({
          scope: "session",
          sessionId: "sess-ingest-dedupe",
          content: `filler-conv-scope-${i}`,
          tags: ["filler"],
          importance: 0.2,
        });
      }
      const conv = {
        conversationId: "conv-over-limit",
        sessionId: "sess-ingest-dedupe",
        binding,
        participants: [
          { id: "ada", name: "Ada" },
          { id: "bot", name: "Bot" },
        ],
        turns: [
          { turnIndex: 0, turnId: "t-0", speaker: "ada", role: "user" as const, content: "Ship on Tuesday." },
          { turnIndex: 1, turnId: "t-1", speaker: "bot", role: "assistant" as const, content: "Noted: Tuesday." },
        ],
      };
      const firstReceipt = await ingestMemoryConversation(conv, { store });
      const secondReceipt = await ingestMemoryConversation(conv, { store });
      expect(secondReceipt.rawRecords.map((r) => r.id)).toEqual(firstReceipt.rawRecords.map((r) => r.id));
      expect(listSpy).not.toHaveBeenCalled();
    }

    // 3) Automatic conversation write-hold with > 128 older expired copies before live record #141.
    {
      const store = new InMemoryMemoryStore();
      for (let i = 0; i < 140; i += 1) {
        await store.put({
          scope: "session",
          agentId: "agent-hold-128",
          sessionId: "sess-hold-over-128",
          content: "hold me past 128",
          tags: ["conversation"],
          importance: 0.5,
          expiresAt: pastIso,
        });
      }
      const liveCopy = await store.put({
        scope: "session",
        agentId: "agent-hold-128",
        sessionId: "sess-hold-over-128",
        content: "hold me past 128",
        tags: ["conversation"],
        importance: 0.5,
      });
      const omega = createOmega({
        memory: store,
        providers: [fastStubProvider(0)],
        agents: [
          {
            id: "agent-hold-128",
            name: "Hold 128",
            model: "stub:fast",
            instructions: "Test",
            memory: {
              enabled: true,
              scopes: ["session"],
              writeUserMessages: true,
              writeAssistantMessages: false,
            },
          },
        ],
      });
      // Warmup once so periodic decay maintenance is not due during the spied run.
      await omega.run("agent-hold-128", { input: "warmup-hold-128", sessionId: "sess-hold-warmup" });
      const listSpy = vi.spyOn(store, "list");
      await omega.run("agent-hold-128", { input: "hold me past 128", sessionId: "sess-hold-over-128" });
      const allMatches = await findLiveOf(store)({
        scope: "session",
        sessionId: "sess-hold-over-128",
        content: "hold me past 128",
      });
      const nonExpired = (allMatches ?? []).filter((r) => r.expiresAt === undefined);
      expect(nonExpired.map((r) => r.id)).toEqual([liveCopy.id]);
      expect(listSpy).not.toHaveBeenCalled();
    }

    // 4) Standing directives + retractions with > 2048 records in scope (newest directives & retraction AFTER index 2048).
    {
      const store = new InMemoryMemoryStore();
      const listSpy = vi.spyOn(store, "list");
      for (let i = 0; i < 2100; i += 1) {
        await store.put({
          scope: "user",
          ownerId: "ada",
          content: `ordinary-note-${i}`,
          tags: ["note"],
          importance: 0.3,
        });
      }
      const dir1Marked = await markStandingDirective(
        {
          scope: "user",
          ownerId: "ada",
          kind: "semantic",
          content: "Always reply with markdown tables.",
          tags: ["conversation"],
          importance: 0.7,
        },
        async () => await findLiveOf(store)({ scope: "user", identity: { ownerId: "ada" } }),
      );
      const dir1 = await store.put(dir1Marked);
      const dir2Marked = await markStandingDirective(
        {
          scope: "user",
          ownerId: "ada",
          kind: "semantic",
          content: "Never use emojis in incident reports.",
          tags: ["conversation"],
          importance: 0.7,
        },
        async () => await findLiveOf(store)({ scope: "user", identity: { ownerId: "ada" } }),
      );
      const dir2 = await store.put(dir2Marked);
      const retractMarked = await markStandingDirective(
        {
          scope: "user",
          ownerId: "ada",
          kind: "semantic",
          content: "Please stop using markdown tables from now on.",
          tags: ["conversation"],
          importance: 0.7,
        },
        async () => await findLiveOf(store)({ scope: "user", identity: { ownerId: "ada" } }),
      );
      await store.put(retractMarked);

      const allDirectives = await listStandingDirectiveRecords(store, ["user"], { ownerId: "ada" });
      const active = liveStandingDirectives(allDirectives);
      expect(active.map((r) => r.id)).toContain(dir2.id);
      expect(active.map((r) => r.id)).not.toContain(dir1.id);
      expect(listSpy).not.toHaveBeenCalled();
    }

    // 5) Prior session digests with > 2048 existing digests (newest target digest AFTER index 2048 -> zero duplicates + included in assembly).
    {
      const store = new InMemoryMemoryStore();
      const listSpy = vi.spyOn(store, "list");
      const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
      for (let i = 0; i < 2100; i += 1) {
        const startedAt = new Date(baseMs + i * 60_000).toISOString();
        await store.put({
          scope: "user",
          ownerId: "ada",
          kind: "episodic",
          content: `Older session ${i} summary.`,
          tags: ["session-digest"],
          importance: 0.4,
          metadata: {
            sessionDigest: {
              version: "session-digest/v1",
              sessionId: `sess-old-${i}`,
              startedAt,
              turnCount: 1,
              sentences: [{ text: `Older session ${i} summary.`, sourceId: `src-old-${i}` }],
            },
          },
        });
      }
      const targetStartedAt = new Date(baseMs + 2200 * 60_000).toISOString();
      await store.put({
        scope: "user",
        ownerId: "ada",
        kind: "episodic",
        content: "Launch checklist approved for Mars rover telemetry.",
        tags: ["conversation"],
        importance: 0.8,
        metadata: {
          source: {
            version: "conversation-raw/v1",
            conversationId: "sess-target-2101",
            sessionId: "sess-target-2101",
            turnIndex: 0,
            turnId: "turn-target-0",
            speaker: "ada",
            role: "user",
            timestamp: targetStartedAt,
            coordinateSystem: "stored-record",
            originalSpan: { start: 0, end: 51 },
            participants: [{ id: "ada", name: "Ada" }],
          },
        },
      });
      const firstWritten = await writeSessionDigests(store, {
        sessionId: "sess-target-2101",
        identity: { ownerId: "ada", sessionId: "sess-target-2101" },
      });
      expect(firstWritten).toHaveLength(1);

      const secondWritten = await writeSessionDigests(store, {
        sessionId: "sess-target-2101",
        identity: { ownerId: "ada", sessionId: "sess-target-2101" },
      });
      expect(secondWritten.map((d) => d.id)).toEqual(firstWritten.map((d) => d.id));
      const allDigests = await findLiveOf(store)({ hasSessionDigest: true, identity: { ownerId: "ada" } });
      const targetDigests = (allDigests ?? []).filter(
        (r) => (r.metadata?.sessionDigest as { sessionId?: string } | undefined)?.sessionId === "sess-target-2101",
      );
      expect(targetDigests).toHaveLength(1);

      const pack = await assembleContextPack({
        agent: {
          id: "agent-digest-2100",
          name: "Digest 2100",
          model: "stub:fast",
          instructions: "Test",
          memory: { enabled: true, scopes: ["user"] },
        },
        context: {
          traceId: "tr-d2100",
          runId: "run-d2100",
          sessionId: "sess-current",
          agentId: "agent-digest-2100",
          userId: "ada",
        },
        input: { input: "What did we decide about Mars rover telemetry?", sessionId: "sess-current", userId: "ada" },
        memory: store,
        options: { sessionDigestShare: 0.4, sessionDigestMode: "always" },
      });
      expect(renderContextPack(pack)).toContain("Mars rover telemetry");
      expect(listSpy).not.toHaveBeenCalled();
    }
  });

  it("never skips records under concurrent deletes/puts during pruneSessionDigestsForErasedRecord (>1024 digests) or doc re-ingest replace (>1024 records) and issues one atomic findLive scan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-concurrent-snapshot-"));
    const backends: readonly { readonly name: string; readonly create: () => Promise<{ store: MemoryStore; close: () => void }> }[] = [
      {
        name: "InMemoryMemoryStore",
        create: async () => ({ store: new InMemoryMemoryStore(), close: () => {} }),
      },
      {
        name: "SqliteMemoryStore",
        create: async () => {
          const store = await SqliteMemoryStore.open(join(dir, `db-${Math.random().toString(36).slice(2)}.sqlite`));
          return { store, close: () => store.close() };
        },
      },
    ];

    try {
      for (const backend of backends) {
        // A) pruneSessionDigestsForErasedRecord with >1024 digests + concurrent deletes/puts mid-flight
        {
          const { store, close } = await backend.create();
          try {
            const erasedSourceId = "src-erased-secret-record";
            const secretPhrase = "TOP_SECRET_ERASED_TOKEN_9941";
            const totalDigests = 1120;
            const targetIndices = new Set([1023, 1024, 1025, 1119]);
            const earlyDigestIds: string[] = [];
            const baseMs = Date.UTC(2026, 1, 1, 0, 0, 0);

            for (let i = 0; i < totalDigests; i += 1) {
              const startedAt = new Date(baseMs + i * 60_000).toISOString();
              const quotesErased = targetIndices.has(i);
              const sentences = quotesErased
                ? [
                    { text: `Safe note for session ${i}.`, sourceId: `src-safe-${i}` },
                    { text: `Erased quote ${secretPhrase} in session ${i}.`, sourceId: erasedSourceId },
                  ]
                : [{ text: `Routine digest summary ${i}.`, sourceId: `src-routine-${i}` }];
              const saved = await store.put({
                scope: "user",
                ownerId: "ada",
                kind: "episodic",
                content: sentences.map((s) => s.text).join("\n"),
                tags: ["session-digest"],
                importance: 0.5,
                metadata: {
                  sessionDigest: {
                    version: "session-digest/v1",
                    sessionId: `sess-prune-${i}`,
                    startedAt,
                    turnCount: sentences.length,
                    sentences,
                  },
                },
              });
              if (i < 12) earlyDigestIds.push(saved.id);
            }

            const listSpy = vi.spyOn(store, "list");
            const originalFindLive = findLiveOf(store);
            let findLiveCalls = 0;
            const seenQueries: Record<string, unknown>[] = [];
            // Wrap findLive to verify single unlimited snapshot AND mutate earlier records right after findLive resolves
            // (which would shift index 1024 -> 1023 and skip it under offset pagination).
            Object.defineProperty(
              store,
              FIND_LIVE_SYMBOL,
              Object.assign(Object.create(null), {
                configurable: true,
                value: async (query: Record<string, unknown>) => {
                  findLiveCalls += 1;
                  seenQueries.push({ ...query });
                  const result = await originalFindLive(query);
                  if (findLiveCalls === 1 && earlyDigestIds.length >= 2) {
                    await store.delete(earlyDigestIds[0]!);
                    await store.put({
                      scope: "user",
                      ownerId: "ada",
                      kind: "episodic",
                      content: "Concurrent fresh digest summary.",
                      tags: ["session-digest"],
                      importance: 0.4,
                      metadata: {
                        sessionDigest: {
                          version: "session-digest/v1",
                          sessionId: "sess-concurrent-fresh",
                          startedAt: new Date(baseMs + 9999 * 60_000).toISOString(),
                          turnCount: 1,
                          sentences: [{ text: "Concurrent fresh digest summary.", sourceId: "src-concurrent" }],
                        },
                      },
                    });
                  }
                  return result;
                },
              }),
            );

            // Also run concurrent deletes/puts alongside pruneSessionDigestsForErasedRecord.
            const [pruned] = await Promise.all([
              pruneSessionDigestsForErasedRecord(store, erasedSourceId, { redactContent: true }),
              (async () => {
                for (const id of earlyDigestIds.slice(1, 6)) {
                  await store.delete(id);
                }
                await store.put({
                  scope: "user",
                  ownerId: "ada",
                  kind: "episodic",
                  content: "Parallel writer note.",
                  tags: ["session-digest"],
                  importance: 0.4,
                  metadata: {
                    sessionDigest: {
                      version: "session-digest/v1",
                      sessionId: "sess-parallel-writer",
                      startedAt: new Date(baseMs + 9998 * 60_000).toISOString(),
                      turnCount: 1,
                      sentences: [{ text: "Parallel writer note.", sourceId: "src-parallel" }],
                    },
                  },
                });
              })(),
            ]);

            expect(findLiveCalls, `${backend.name}: prune must do exactly 1 atomic findLive call`).toBe(1);
            expect(seenQueries[0]?.limit).toBeUndefined();
            expect(seenQueries[0]?.offset).toBeUndefined();
            expect(listSpy).not.toHaveBeenCalled();
            expect(pruned.refreshed).toBe(targetIndices.size);
            expect(pruned.removed).toBe(0);

            const remaining = await originalFindLive({ hasSessionDigest: true });
            const survivors = remaining.filter((r) => r.content.includes(secretPhrase));
            expect(survivors, `${backend.name}: erased text must never survive in any digest`).toHaveLength(0);
          } finally {
            close();
          }
        }

        // B) Document re-ingest replace with >1024 records in scope + concurrent deletes/puts mid-flight
        {
          const { store, close } = await backend.create();
          try {
            const fillerIds: string[] = [];
            for (let i = 0; i < 1060; i += 1) {
              const saved = await store.put({
                scope: "workspace",
                workspaceId: "ws-concurrent-doc",
                content: `filler-ws-record-${i}`,
                tags: ["filler"],
                importance: 0.2,
              });
              if (i < 12) fillerIds.push(saved.id);
            }
            const provenance = { sourceUri: "file://concurrent-doc.md", channel: "docs", actor: "ada" } as const;
            const binding = { scope: "workspace" as const, workspaceId: "ws-concurrent-doc" };
            const firstIngest = await ingestMemoryDocument(
              {
                id: "doc-concurrent-replace",
                text: `STALE_CHUNK_V1_ALPHA ${"alpha ".repeat(120)}\n\nSTALE_CHUNK_V1_BETA ${"beta ".repeat(120)}`,
                provenance,
                binding,
              },
              { store, chunking: { maxChars: 400, overlapChars: 0 } },
            );
            expect(firstIngest.recordIds.length).toBeGreaterThanOrEqual(2);

            const listSpy = vi.spyOn(store, "list");
            const originalFindLive = findLiveOf(store);
            let findLiveCalls = 0;
            const seenQueries: Record<string, unknown>[] = [];
            Object.defineProperty(
              store,
              FIND_LIVE_SYMBOL,
              Object.assign(Object.create(null), {
                configurable: true,
                value: async (query: Record<string, unknown>) => {
                  findLiveCalls += 1;
                  seenQueries.push({ ...query });
                  const result = await originalFindLive(query);
                  if (findLiveCalls === 1 && fillerIds.length >= 2) {
                    await store.delete(fillerIds[0]!);
                    await store.put({
                      scope: "workspace",
                      workspaceId: "ws-concurrent-doc",
                      content: "concurrent-filler-put",
                      tags: ["filler"],
                      importance: 0.2,
                    });
                  }
                  return result;
                },
              }),
            );

            const [reIngest] = await Promise.all([
              ingestMemoryDocument(
                {
                  id: "doc-concurrent-replace",
                  text: "FRESH_CHUNK_V2_ONLY",
                  provenance,
                  binding,
                },
                { store },
              ),
              (async () => {
                for (const id of fillerIds.slice(1, 6)) {
                  await store.delete(id);
                }
                await store.put({
                  scope: "workspace",
                  workspaceId: "ws-concurrent-doc",
                  content: "parallel-workspace-write",
                  tags: ["filler"],
                  importance: 0.2,
                });
              })(),
            ]);

            expect(findLiveCalls, `${backend.name}: doc replace must do exactly 1 atomic findLive call`).toBe(1);
            expect(seenQueries[0]?.limit).toBeUndefined();
            expect(seenQueries[0]?.offset).toBeUndefined();
            expect(listSpy).not.toHaveBeenCalled();
            expect(reIngest.recordIds.length).toBeGreaterThan(0);
            expect(await originalFindLive({ ids: firstIngest.recordIds, identity: binding })).toEqual([]);

            const liveWorkspace = await originalFindLive({
              scope: "workspace",
              identity: { workspaceId: "ws-concurrent-doc" },
            });
            const staleChunks = liveWorkspace.filter((r) => r.content.includes("STALE_CHUNK_V1"));
            expect(staleChunks, `${backend.name}: stale doc chunks must never survive replace`).toHaveLength(0);
            const freshChunks = liveWorkspace.filter((r) => r.content.includes("FRESH_CHUNK_V2_ONLY"));
            expect(freshChunks).toHaveLength(1);
          } finally {
            close();
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("SqliteMemoryStore flushes pending group-commit puts before search, findLive, project, and listOperations for immediate read-after-put visibility", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-sqlite-ryow-"));
    const dbPath = join(dir, "ryow.sqlite");
    const store = await SqliteMemoryStore.open(dbPath);
    try {
      // 1) Immediate search() right after un-awaited put() sees the record.
      const pendingAlpha = store.put({
        scope: "session",
        sessionId: "ryow-s",
        content: "quantum telemetry calibration alpha",
        tags: ["ryow"],
        importance: 0.8,
      });
      const searchHits = await store.search({
        text: "quantum telemetry calibration alpha",
        scopes: ["session"],
        sessionId: "ryow-s",
        limit: 5,
      });
      const savedAlpha = await pendingAlpha;
      expect(searchHits.map((h) => h.record.id)).toContain(savedAlpha.id);

      // 2) Immediate findLive() right after un-awaited put() sees the record.
      const pendingBeta = store.put({
        scope: "session",
        sessionId: "ryow-s",
        content: "orbital maneuver checksum beta",
        tags: ["ryow"],
        importance: 0.8,
      });
      const liveHits = await findLiveOf(store)({
        scope: "session",
        sessionId: "ryow-s",
        content: "orbital maneuver checksum beta",
      });
      const savedBeta = await pendingBeta;
      expect(liveHits.map((r) => r.id)).toContain(savedBeta.id);

      // 3) Immediate project() and listOperations() right after un-awaited put() see the record.
      const pendingGamma = store.put({
        scope: "session",
        sessionId: "ryow-s",
        content: "propulsion sequence gamma",
        tags: ["ryow"],
        importance: 0.8,
      });
      const projection = await store.project({ scope: "session" });
      const ops = await store.listOperations();
      const savedGamma = await pendingGamma;
      expect(projection.nodes.some((n) => n.kind === "record" && n.id.includes(savedGamma.id))).toBe(true);
      expect(ops.some((op) => op.memoryId === savedGamma.id && op.kind === "record.put")).toBe(true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SqliteMemoryStore group commit isolates per-write failures and flushes pending writes before close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-sqlite-gc-isolate-"));
    const dbPath = join(dir, "isolate.sqlite");
    const store = await SqliteMemoryStore.open(dbPath);
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const syncRow = db.prepare("PRAGMA synchronous").get() as { synchronous: number };
      expect(syncRow.synchronous).toBe(2);

      // Add a CHECK trigger that fails one specific marker content so we verify batch rollback + per-item isolation.
      db.exec(`
        CREATE TRIGGER fail_poison_marker BEFORE INSERT ON omega_memory
        WHEN NEW.content = '__FORCE_SQLITE_FAIL__'
        BEGIN
          SELECT RAISE(ABORT, 'injected write failure');
        END;
      `);

      const settled = await Promise.allSettled([
        store.put({ scope: "session", sessionId: "gc-s", content: "good-1", tags: ["t"], importance: 0.5 }),
        store.put({ scope: "session", sessionId: "gc-s", content: "__FORCE_SQLITE_FAIL__", tags: ["t"], importance: 0.5 }),
        store.put({ scope: "session", sessionId: "gc-s", content: "good-2", tags: ["t"], importance: 0.5 }),
      ]);
      expect(settled[0]!.status).toBe("fulfilled");
      expect(settled[1]!.status).toBe("rejected");
      expect(settled[2]!.status).toBe("fulfilled");

      // Enqueue a write and call close() immediately without awaiting first; close() must flush it durably.
      const pendingBeforeClose = store.put({
        scope: "session",
        sessionId: "gc-s",
        content: "flushed-on-close",
        tags: ["t"],
        importance: 0.5,
      });
      store.close();
      await expect(pendingBeforeClose).resolves.toMatchObject({ content: "flushed-on-close" });

      const reopened = await SqliteMemoryStore.open(dbPath);
      try {
        const contents = (await reopened.list("session")).map((r) => r.content).sort();
        expect(contents).toEqual(["flushed-on-close", "good-1", "good-2"]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
