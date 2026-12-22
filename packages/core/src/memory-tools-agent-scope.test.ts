import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { memoryTools } from "./memory-tools.js";
import type { AgentSpec, ToolExecutionContext } from "./types.js";

const agent: AgentSpec = {
  id: "standing-rules",
  name: "Standing rules",
  instructions: "Use memory.",
  model: "echo",
};
const context = {
  agent,
  userId: "user",
  workspaceId: "workspace",
  orgId: "org",
  sessionId: "session",
} as ToolExecutionContext;

describe("memoryTools agent scope", () => {
  it("writes and searches records bound to the running agent", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const [remember, search] = memoryTools({ store, scope: "agent", searchScopes: ["agent"] });
    const runContext = {
      ...context,
      remember: (record: Parameters<typeof store.put>[0]) => store.put(record),
    } as ToolExecutionContext;

    const written = (await remember.execute(
      { fact: "Always keep standing rules visible." },
      runContext,
    )) as { ok: boolean; id: string };
    expect(written.ok).toBe(true);

    const result = (await search.execute({ query: "standing rules" }, runContext)) as {
      records: Array<{ id: string }>;
      facts: string[];
    };
    expect(result.records.map(({ id }) => id)).toEqual([written.id]);
    expect(result.facts).toEqual(["Always keep standing rules visible."]);
    expect(
      (await store.list("agent", { identity: { agentId: agent.id, orgId: "org" } })).map(
        (record) => record.agentId,
      ),
    ).toEqual([agent.id]);
  });

  it("does not recall another agent's records", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await store.put({
      scope: "agent",
      agentId: "other-agent",
      content: "private standing rule",
      tags: [],
      importance: 1,
    });
    const [, search] = memoryTools({ store, scope: "agent", searchScopes: ["agent"] });

    const result = (await search.execute({ query: "standing rule" }, context)) as {
      records: unknown[];
      facts: unknown[];
    };
    expect(result.records).toEqual([]);
    expect(result.facts).toEqual([]);
  });
});
