import { describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, type AgentSpec, type DurableRunRecord } from "@omega/core";
import {
  DEFAULT_CHAT_SESSION_RETENTION_POLICY,
  planChatSessionRetention,
  pruneChatSessions,
} from "./session-retention.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "fixture",
  sandbox: { mode: "none" },
};

function record(
  id: string,
  sessionId: string,
  updatedAt: string,
  metadata: Record<string, unknown> = {},
): DurableRunRecord {
  return {
    id,
    agent: AGENT,
    input: { input: "", sessionId, workspaceId: "project-a" },
    status: "succeeded",
    sessionId,
    traceId: `trace-${id}`,
    createdAt: updatedAt,
    updatedAt,
    checkpoints: [],
    metadata: {
      chatSessionId: sessionId,
      projectId: "project-a",
      transcript: [{ role: "user", content: id }],
      ...metadata,
    },
  } as unknown as DurableRunRecord;
}

describe("chat session retention", () => {
  it("selects old and over-count records while protecting current, titled and pinned sessions", () => {
    const records = [
      record("current", "current", "2026-12-19T00:00:00.000Z"),
      record("titled", "titled", "2026-01-01T00:00:00.000Z", { sessionTitle: "Keep this" }),
      record("pinned", "pinned", "2026-01-02T00:00:00.000Z", { sessionPinned: true }),
      record("old", "old", "2026-01-03T00:00:00.000Z"),
      record("new", "new", "2026-12-18T00:00:00.000Z"),
    ];
    const plan = planChatSessionRetention(
      records,
      "project-a",
      "current",
      undefined,
      { ...DEFAULT_CHAT_SESSION_RETENTION_POLICY, maxAgeDays: 30, maxCount: 3 },
      new Date("2026-12-20T00:00:00.000Z"),
    );

    expect(plan.totalSessions).toBe(5);
    expect(plan.protectedSessions).toBe(3);
    expect(plan.candidateIds).toEqual(expect.arrayContaining(["old"]));
    expect(plan.candidateIds).not.toEqual(expect.arrayContaining(["current", "titled", "pinned"]));
  });

  it("counts a session that holds only prompts waiting in its queue", () => {
    const waiting = { version: 1, items: [{ id: 1, input: "Later, please" }] };
    const plan = planChatSessionRetention(
      [
        record("empty", "empty", "2026-01-01T00:00:00.000Z", { transcript: [] }),
        record("queued", "queued", "2026-01-02T00:00:00.000Z", {
          transcript: [],
          tuiTurnQueue: waiting,
        }),
        record("drained", "drained", "2026-01-03T00:00:00.000Z", {
          transcript: [],
          tuiTurnQueue: { version: 1, items: [] },
        }),
        record("new", "new", "2026-12-19T00:00:00.000Z"),
      ],
      "project-a",
      undefined,
      undefined,
      { warningBytes: 1, maxCount: 1 },
      new Date("2026-12-20T00:00:00.000Z"),
    );
    expect(plan.candidateIds).toEqual(["queued"]);
  });

  it("still enforces the count when a protected current session is the oldest record", () => {
    const plan = planChatSessionRetention(
      [
        record("current", "current", "2026-01-01T00:00:00.000Z"),
        record("new", "new", "2026-12-19T00:00:00.000Z"),
      ],
      "project-a",
      "current",
      undefined,
      { ...DEFAULT_CHAT_SESSION_RETENTION_POLICY, maxCount: 1 },
      new Date("2026-12-20T00:00:00.000Z"),
    );

    expect(plan.candidateIds).toEqual(["new"]);
  });

  it("keeps recent sessions that fit once the count and age rules have freed space", () => {
    const old = record("old", "old", "2026-01-01T00:00:00.000Z", { padding: "x".repeat(10_000) });
    const recent = [
      record("recent-1", "recent-1", "2026-12-17T00:00:00.000Z"),
      record("recent-2", "recent-2", "2026-12-18T00:00:00.000Z"),
      record("recent-3", "recent-3", "2026-12-19T00:00:00.000Z"),
    ];
    const plan = (policy: { maxAgeDays?: number; maxCount?: number; maxBytes?: number }) =>
      planChatSessionRetention(
        [old, ...recent],
        "project-a",
        undefined,
        undefined,
        { ...DEFAULT_CHAT_SESSION_RETENTION_POLICY, ...policy },
        new Date("2026-12-20T00:00:00.000Z"),
      );
    const total = plan({}).totalBytes;

    // Removing "old" alone brings the total under the limit, whichever rule removed it.
    expect(plan({ maxAgeDays: 30, maxBytes: total - 5_000 }).candidateIds).toEqual(["old"]);
    expect(plan({ maxAgeDays: 3_650, maxCount: 3, maxBytes: total - 5_000 }).candidateIds).toEqual([
      "old",
    ]);
    // A limit the recent sessions still exceed removes the oldest of them and stops.
    const recentBytes = total - plan({ maxAgeDays: 30 }).candidateBytes;
    expect(plan({ maxAgeDays: 30, maxBytes: recentBytes - 1 }).candidateIds).toEqual([
      "old",
      "recent-1",
    ]);
  });

  it("scopes cleanup to the project and user and applies only through the store capability", async () => {
    const store = new InMemoryDurableRunStore();
    const old = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "old", workspaceId: "project-a" },
      metadata: { chatSessionId: "old", projectId: "project-a", userId: "dana" },
    });
    const otherUser = await store.create({
      agent: AGENT,
      input: { input: "", sessionId: "other", workspaceId: "project-a" },
      metadata: { chatSessionId: "other", projectId: "project-a", userId: "lee" },
    });
    const removable = store as InMemoryDurableRunStore & {
      removeSessionRecords(ids: readonly string[]): Promise<number>;
    };
    removable.removeSessionRecords = async (ids) => {
      for (const id of ids) await store.update(id, { metadata: { pruned: true } });
      return ids.length;
    };

    const result = await pruneChatSessions(store, "project-a", "live", "dana", {
      records: [
        { ...old, updatedAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" },
        {
          ...otherUser,
          updatedAt: "2026-01-01T00:00:00.000Z",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      policy: { ...DEFAULT_CHAT_SESSION_RETENTION_POLICY, maxAgeDays: 30 },
      now: new Date("2026-12-20T00:00:00.000Z"),
    });

    expect(result.removed).toBe(1);
    expect(result.candidateIds).toEqual([old.id]);
    expect((await store.get(otherUser.id))?.metadata?.pruned).toBeUndefined();
  });
});
