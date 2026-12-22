import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { memoryBlockTools, workingMemoryUpdateTool } from "./memory-block-tools.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

// Synthetic fixtures only: the refusal text is what the model and the operator read, so it is asserted word for word.
const identity = async (s: string) => s;
function run(memory: JsonObject, fields: Record<string, unknown> = {}): ToolExecutionContext {
  return { agent: { id: "atlas", memory: { enabled: true, scopes: ["session", "user", "agent"], ...memory } },
    userId: "nora", sessionId: "a", workspaceId: "w", screenMemoryBlockWrite: identity, ...fields } as unknown as ToolExecutionContext;
}
const limitText = (size: number, limit: number) =>
  `Memory block limit exceeded: the update is ${size} characters and the block limit is ${limit}. Shorten the content and retry; the block was not changed.`;
const unboundText = "Block is not editable in this run: it has no ownerId and memory.unboundBlockEdits is not true (see in-agents-options.md).";

describe("update_working_memory over-limit refusal", () => {
  it("names the update size and the default limit of 8000, and leaves the store as it was", async () => {
    const store = new InMemoryMemoryStore();
    const update = workingMemoryUpdateTool({ store });
    const ctx = run({ workingMemory: { scope: "user" } });
    await update.execute({ content: "x".repeat(8000) }, ctx);
    const before = await store.listBlocks();
    await expect(update.execute({ content: "y".repeat(10000) }, ctx)).rejects.toThrow(limitText(10000, 8000));
    await expect(update.execute({ content: "y".repeat(8001) }, ctx)).rejects.toThrow(limitText(8001, 8000));
    expect(await store.listBlocks()).toEqual(before);
  });

  it("names the block's own limit when the block sets one", async () => {
    const store = new InMemoryMemoryStore();
    const [, , rewrite] = memoryBlockTools({ store });
    const block = await store.createBlock({ label: "memo", scope: "user", content: "aaa", limit: 8, ownerId: "nora", workspaceId: "w", agentIds: ["atlas"] });
    const ctx = run({ sharedBlockEditors: true, sharedBlockIds: [block.id] });
    await expect(rewrite.execute({ blockId: block.id, content: "x".repeat(9) }, ctx)).rejects.toThrow(limitText(9, 8));
    expect((await store.listBlocks())[0]!.content).toBe("aaa");
  });
});

describe("shared-block editor refusal for a block with no ownerId", () => {
  it("names ownerId and memory.unboundBlockEdits when that is the reason", async () => {
    const store = new InMemoryMemoryStore();
    const block = await store.createBlock({ label: "Org policy", scope: "agent", content: "Org policy: be brief." });
    const [replace, append, rewrite] = memoryBlockTools({ store });
    const ctx = run({ sharedBlockEditors: true, sharedBlockIds: [block.id] });
    await expect(rewrite.execute({ blockId: block.id, content: "x" }, ctx)).rejects.toThrow(unboundText);
    await expect(append.execute({ blockId: block.id, text: "x" }, ctx)).rejects.toThrow(unboundText);
    await expect(replace.execute({ blockId: block.id, oldText: "brief", newText: "long" }, ctx)).rejects.toThrow(unboundText);
    expect((await store.listBlocks())[0]!.version).toBe(1);
  });

  it("keeps the short refusal for every other reason", async () => {
    const store = new InMemoryMemoryStore();
    const unbound = await store.createBlock({ label: "Org policy", scope: "agent", content: "Org policy: be brief." });
    const owned = await store.createBlock({ label: "memo", scope: "user", content: "aaa", ownerId: "bob", workspaceId: "w" });
    const locked = await store.createBlock({ label: "lock", scope: "agent", content: "aaa", readOnly: true });
    const [, , rewrite] = memoryBlockTools({ store });
    const plain = "Block is not editable in this run.";
    const refusals = await Promise.all([
      rewrite.execute({ blockId: unbound.id, content: "x" }, run({ sharedBlockIds: [unbound.id] })),
      rewrite.execute({ blockId: unbound.id, content: "x" }, run({ sharedBlockEditors: true, sharedBlockIds: [] })),
      rewrite.execute({ blockId: owned.id, content: "x" }, run({ sharedBlockEditors: true, sharedBlockIds: [owned.id] })),
      rewrite.execute({ blockId: locked.id, content: "x" }, run({ sharedBlockEditors: true, sharedBlockIds: [locked.id] })),
      rewrite.execute({ blockId: "memblock_missing", content: "x" }, run({ sharedBlockEditors: true, sharedBlockIds: ["memblock_missing"] })),
    ].map((pending) => pending.then(() => "accepted", (error: Error) => error.message)));
    expect(refusals).toEqual([plain, plain, plain, plain, plain]);
  });
});
