import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileMemoryStore, InMemoryMemoryStore, type RunOutput } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNullBrain } from "../society/brain.js";
import { formatMemoryMaskedNotice, withMaskedMemoryWrites } from "./memory-masked-notice.js";
import { isUserFactRecord, rememberVerifiedUserFact } from "./memory-operator.js";
import { ASSISTANT_REMEMBER_ORIGIN, createChatMemoryTools, type ChatMemoryToolsDeps } from "./memory-tools.js";

const WS = "proj-x";
const AGENT = "omega-chat";
const FACT = "Use ISO dates in release notes.";
const scratch: string[] = [];

// RC1 memory-tools.test.ts:194-208 uses the real store, createNullBrain and execute({ fact }, {} as never).
function remember(memory: ChatMemoryToolsDeps["memory"], extra: Partial<ChatMemoryToolsDeps> = {}) {
  return createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT, ...extra })
    .find((tool) => tool.name === "remember")!;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("remember tool origin (LR-12, label only)", () => {
  it.each([undefined, "session-a"])("O1: labels the workspace write with session %s", async (sessionId) => {
    const memory = new InMemoryMemoryStore();
    const put = vi.spyOn(memory, "put");
    const session = sessionId === undefined ? {} : { sessionId };
    const result = await remember(memory, session).execute({ fact: FACT }, {} as never);
    expect(ASSISTANT_REMEMBER_ORIGIN).toBe("assistant-remember-tool");
    expect(put).toHaveBeenCalledWith({
      scope: "workspace", agentId: AGENT, workspaceId: WS, content: FACT,
      tags: ["user-fact", "conversation"], importance: 0.9,
      metadata: { origin: "assistant-remember-tool", ...session }
    });
    const [stored] = await memory.list("workspace");
    expect(stored?.metadata).toMatchObject({ origin: "assistant-remember-tool", ...session });
    expect(stored?.tags).toEqual(["user-fact", "conversation"]);
    if (sessionId === undefined) expect(stored?.metadata).not.toHaveProperty("sessionId");
    expect(result).toMatchObject({ ok: true, remembered: FACT, note: expect.stringContaining("cannot verify durability past its own cache") });
  });

  it.each([undefined, "session-a"])("O2: labels the brain contribution with session %s", async (sessionId) => {
    const memory = new InMemoryMemoryStore();
    // Spy on the same RC1 brain double (memory-tools.test.ts:196; brain.ts:106-116).
    const brain = createNullBrain();
    const contribute = vi.spyOn(brain, "contribute");
    const session = sessionId === undefined ? {} : { sessionId };
    await remember(memory, { brain, ...session }).execute({ fact: FACT }, {} as never);
    expect(contribute).toHaveBeenCalledTimes(1);
    expect(contribute).toHaveBeenCalledWith({
      goal: "user-stated fact", artifact: FACT,
      executionVerified: false, insight: FACT,
      provenance: { source: "assistant-remember-tool", ...session }
    });
  });

  it("O1/O2: retains active-session precedence across switches", async () => {
    const memory = new InMemoryMemoryStore();
    const brain = createNullBrain();
    const contribute = vi.spyOn(brain, "contribute");
    const put = vi.spyOn(memory, "put");
    let sessionId = "session-a";
    const tool = remember(memory, { brain, sessionId: "fallback", getSessionId: () => sessionId });
    for (const active of ["session-a", "session-b"]) {
      sessionId = active;
      await tool.execute({ fact: `${FACT} (${active})` }, {} as Parameters<typeof tool.execute>[1]); // one fact per session, as an identical re-save writes nothing (memory-tools-remember-dedupe.test.ts)
      expect(put).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: { origin: "assistant-remember-tool", sessionId: active } }));
      expect(contribute).toHaveBeenLastCalledWith(expect.objectContaining({ provenance: { source: "assistant-remember-tool", sessionId: active } }));
    }
  });

  it.each(["slash-remember", "tui-remember"])("O3: leaves the user-typed %s write unlabelled", async (via) => {
    const memory = new InMemoryMemoryStore();
    const put = vi.spyOn(memory, "put");
    const result = await rememberVerifiedUserFact(memory, FACT, { projectId: WS, agentId: AGENT, sessionId: "session-a" }, via);
    expect(result.ok).toBe(true);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith({
      scope: "workspace", agentId: AGENT, workspaceId: WS, content: FACT,
      tags: ["user-fact", "conversation"], importance: 0.9,
      metadata: { sessionId: "session-a", via }
    });
    const [stored] = await memory.list("workspace");
    expect(stored?.metadata).toMatchObject({ sessionId: "session-a", via });
    expect(stored?.metadata).not.toHaveProperty("origin");
    expect(stored?.tags).toEqual(["user-fact", "conversation"]);
  });

  it("O4: still admits the labelled tool record as a user fact", async () => {
    const memory = new InMemoryMemoryStore();
    await remember(memory).execute({ fact: FACT }, {} as never);
    const [stored] = await memory.list("workspace");
    expect(stored).toBeDefined();
    expect(stored?.metadata).toHaveProperty("origin", "assistant-remember-tool");
    expect(isUserFactRecord(stored!)).toBe(true);
  });

  it("O5: preserves masked content in the result, brain and one-write notice", async () => {
    // Mirrors RC1 memory-masked-notice.test.ts:291-304 without starting a chat runtime.
    const memory = new InMemoryMemoryStore();
    const brain = createNullBrain();
    const contribute = vi.spyOn(brain, "contribute");
    const result = await remember(memory, { brain }).execute({ fact: "The user's billing contact is ada.lovelace@example.com" }, {} as never);
    const [stored] = await memory.list("workspace");
    const masked = { fields: ["content"], kinds: ["pii.email"], optIn: expect.stringContaining("redactPii: false") };
    expect(stored?.metadata).toHaveProperty("origin", "assistant-remember-tool");
    expect(stored?.content).toBe("The user's billing contact is [REDACTED:pii.email]");
    expect(result).toMatchObject({ ok: true, id: stored?.id, remembered: stored?.content, masked });
    expect(JSON.stringify(result)).not.toContain("ada.lovelace@example.com");
    expect(contribute).toHaveBeenCalledWith(expect.objectContaining({ artifact: stored?.content, insight: stored?.content }));
    const run = { memoriesWritten: [], toolResults: [{ id: "c1", name: "remember", ok: true, content: result }] } as unknown as RunOutput;
    const once = withMaskedMemoryWrites(run, []);
    expect(once.memoriesMasked).toEqual([{ memoryId: stored?.id, ...masked }]);
    expect(formatMemoryMaskedNotice(once.memoriesMasked)).toBe("memory: masked pii.email in 1 write");
    expect(withMaskedMemoryWrites(once, [stored!]).memoriesMasked).toHaveLength(1);
  });

  it("O5: reads the labelled record back from disk, including through a fresh store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-remember-origin-"));
    scratch.push(dir);
    const file = join(dir, "memory.json");
    const memory = new FileMemoryStore(file);
    const isDurable = vi.spyOn(memory, "isDurable");
    const result = await remember(memory).execute({ fact: FACT }, {} as never);
    const [fresh] = await new FileMemoryStore(file).list("workspace");
    expect(fresh?.metadata).toHaveProperty("origin", "assistant-remember-tool");
    expect(fresh?.content).toBe(FACT);
    expect(isDurable).toHaveBeenCalledTimes(1);
    expect(isDurable).toHaveBeenCalledWith(fresh?.id);
    expect(result).toMatchObject({ ok: true, note: expect.stringContaining("read back from disk") });
  });

  it("O5: a torn disk write still returns failure and never contributes to the brain", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-remember-origin-"));
    scratch.push(dir);
    const file = join(dir, "memory.json");
    const memory = new FileMemoryStore(file);
    const readBack = memory.isDurable.bind(memory);
    const isDurable = vi.spyOn(memory, "isDurable").mockImplementation(async (id) => {
      await writeFile(file, "", "utf8");
      return readBack(id);
    });
    const brain = createNullBrain();
    const contribute = vi.spyOn(brain, "contribute");
    const result = await remember(memory, { brain }).execute({ fact: FACT }, {} as never);
    expect(isDurable).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, remembered: FACT, error: expect.stringContaining("NOT stored") });
    expect(contribute).not.toHaveBeenCalled();
  });
});
