// an automatic conversation write at `user` or `agent` scope keeps the run's session in `metadata.sessionId`
// and names no session on the record. The legacy reply pairing compares that kept session, so the last turn of one
// conversation and the first turn of the next do not pair as a question and its reply. Synthetic data only.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";

const owner = {
  scope: "user" as const,
  ownerId: "u1",
  orgId: "o1",
  workspaceId: "w1",
  agentId: "assistant",
  tags: ["conversation"],
  importance: 0.3,
};
const query = {
  text: "Shall I note your favourite colour?",
  scopes: ["user" as const],
  ownerId: "u1",
  orgId: "o1",
  workspaceId: "w1",
  agentId: "assistant",
  retrieval: { replyPromotion: true },
};

async function replyOf(
  first: Record<string, unknown>,
  second: Record<string, unknown>,
): Promise<string | undefined> {
  const store = new InMemoryMemoryStore();
  const ask = await store.put({
    ...owner,
    content: "Shall I note your favourite colour?",
    ...first,
  });
  await store.put({ ...owner, content: "My favourite colour is teal.", ...second });
  const results = await store.search(query);
  return results.find((result) => result.reply?.completes === ask.id)?.record.content;
}

describe("reply pairing reads the session an automatic write keeps", () => {
  it("two conversations' automatic user-scope turns do not pair", async () => {
    expect(
      await replyOf(
        { metadata: { runId: "r1", sessionId: "conv-1" } },
        { metadata: { runId: "r2", sessionId: "conv-2" } },
      ),
    ).toBeUndefined();
  });
  it("control: turns of one conversation pair", async () => {
    expect(
      await replyOf(
        { metadata: { runId: "r1", sessionId: "conv-1" } },
        { metadata: { runId: "r1", sessionId: "conv-1" } },
      ),
    ).toBe("My favourite colour is teal.");
  });
  it("control: records that name no session pair, as at BASE", async () => {
    expect(await replyOf({}, {})).toBe("My favourite colour is teal.");
  });
  it("control: a record's own sessionId is compared, as at BASE", async () => {
    expect(
      await replyOf({ sessionId: "s1", scope: "session" }, { sessionId: "s2", scope: "session" }),
    ).toBeUndefined();
  });
});
