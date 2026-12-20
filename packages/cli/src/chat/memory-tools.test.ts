import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  OmegaRuntime,
  ProviderRegistry,
  type MemoryEmbedder,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import { createChatMemoryTools } from "./memory-tools.js";
import { createNullBrain } from "../society/brain.js";

const WS = "proj-x";
const AGENT = "omega-chat";

function findTool(name: string) {
  const t = createChatMemoryTools({ memory: new InMemoryMemoryStore(), workspaceId: WS, agentId: AGENT }).find((x) => x.name === name);
  if (t === undefined) throw new Error(`tool ${name} not found`);
  return t;
}

describe("chat memory tools", () => {
  it("exposes remember + recall + forget", () => {
    const names = createChatMemoryTools({ memory: new InMemoryMemoryStore(), workspaceId: WS, agentId: AGENT }).map((t) => t.name);
    expect(names).toEqual(["remember", "recall", "forget"]);
  });

  it("recalls a known opaque continuity key without fuzzy prefix matches", async () => {
    const memory = new InMemoryMemoryStore();
    const knownKey = "release-token-a1b2c3d4e5";
    await memory.put({
      scope: "workspace",
      workspaceId: WS,
      content: `Continuity key ${knownKey} maps to nonce saved-nonce-1234567890.`,
      tags: ["continuity"],
      importance: 0.9
    });
    for (let index = 0; index < 6; index += 1) {
      await memory.put({
        scope: "workspace",
        workspaceId: WS,
        content: `Release token rotation note ${index}.`,
        tags: ["release", "token"],
        importance: 0.5
      });
    }

    const recall = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT }).find((tool) => tool.name === "recall")!;
    const result = (await recall.execute({ query: knownKey }, {} as never)) as { found: number; memories: string[] };

    expect(result.found).toBe(1);
    expect(result.memories).toEqual([expect.stringContaining(knownKey)]);
  });

  it("returns no memories for an unknown opaque key, including a quoted exact retry", async () => {
    const memory = new InMemoryMemoryStore();
    for (let index = 0; index < 6; index += 1) {
      await memory.put({
        scope: "workspace",
        workspaceId: WS,
        content: `Release token policy note ${index}.`,
        tags: ["release", "token"],
        importance: 0.5
      });
    }
    const recall = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT }).find((tool) => tool.name === "recall")!;
    const missingKey = "release-token-f9e8d7c6b5";

    const direct = (await recall.execute({ query: missingKey }, {} as never)) as { found: number; memories: string[] };
    const quoted = (await recall.execute({ query: `"${missingKey}" exact` }, {} as never)) as {
      found: number;
      memories: string[];
    };

    expect(direct).toMatchObject({ found: 0, memories: [] });
    expect(quoted).toMatchObject({ found: 0, memories: [] });
  });

  it("reports a backend failure instead of turning it into an empty recall", async () => {
    class Throws extends InMemoryMemoryStore {
      override async search(): Promise<never> {
        throw new Error("private backend detail");
      }
    }
    const recall = createChatMemoryTools({ memory: new Throws(), workspaceId: WS, agentId: AGENT }).find((tool) => tool.name === "recall")!;

    const result = (await recall.execute({ query: "locker code" }, {} as never)) as {
      ok: boolean;
      status: string;
      found: number;
      memories: string[];
      reason: string;
      detail: string;
    };

    expect(result).toEqual({
      ok: false,
      status: "error",
      found: 0,
      memories: [],
      reason: "memory_unavailable",
      detail: "Memory could not be read; try again.",
    });
    expect(JSON.stringify(result)).not.toContain("private backend detail");
  });

  it("preserves semantic recall for ordinary natural-language queries", async () => {
    const embedder: MemoryEmbedder = {
      id: "test.recall-concepts",
      embed(text) {
        const normalized = text.toLowerCase();
        return normalized.includes("coding environment") ||
          normalized.includes("preferred text editor") ||
          normalized.includes("neovim")
          ? [1, 0]
          : [0, 1];
      }
    };
    const memory = new InMemoryMemoryStore({ embedder });
    await memory.put({
      scope: "workspace",
      workspaceId: WS,
      content: "The user's preferred text editor is Neovim.",
      tags: ["preference"],
      importance: 0.9
    });
    await memory.put({
      scope: "workspace",
      workspaceId: WS,
      content: "Release token rotation happens every ninety days.",
      tags: ["operations"],
      importance: 0.5
    });
    const recall = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT }).find((tool) => tool.name === "recall")!;

    const result = (await recall.execute({ query: "coding environment choice" }, {} as never)) as {
      found: number;
      memories: string[];
    };

    expect(result.found).toBe(1);
    expect(result.memories[0]).toContain("Neovim");
  });

  it("applies the configured recall policy to scopes and memory kinds", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "workspace",
      workspaceId: WS,
      kind: "semantic",
      content: "confirmed editor is Neovim",
      tags: ["preference"],
      importance: 0.9
    });
    await memory.put({
      scope: "workspace",
      workspaceId: WS,
      kind: "episodic",
      content: "conversation mentioned Neovim yesterday",
      tags: ["conversation"],
      importance: 0.9
    });
    const recall = createChatMemoryTools({
      memory,
      workspaceId: WS,
      agentId: AGENT,
      memoryPolicy: { scopes: ["workspace"], kinds: ["semantic"] }
    }).find((tool) => tool.name === "recall")!;

    const result = (await recall.execute({ query: "Neovim" }, {} as never)) as { memories: string[] };

    expect(result.memories).toEqual(["confirmed editor is Neovim"]);
  });

  it("binds session recall to the active session and follows session switches", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({
      scope: "session",
      workspaceId: WS,
      sessionId: "session-a",
      content: "session continuity secret alpha-9182736450",
      tags: ["conversation"],
      importance: 0.9
    });
    await memory.put({
      scope: "session",
      workspaceId: WS,
      sessionId: "session-b",
      content: "session continuity secret beta-5647382910",
      tags: ["conversation"],
      importance: 0.9
    });
    let sessionId = "session-a";
    const recall = createChatMemoryTools({
      memory,
      workspaceId: WS,
      agentId: AGENT,
      getSessionId: () => sessionId
    }).find((tool) => tool.name === "recall")!;

    const fromA = (await recall.execute({ query: "session continuity secret" }, {} as never)) as { memories: string[] };
    sessionId = "session-b";
    const fromB = (await recall.execute({ query: "session continuity secret" }, {} as never)) as { memories: string[] };

    expect(fromA.memories.join(" ")).toContain("alpha-9182736450");
    expect(fromA.memories.join(" ")).not.toContain("beta-5647382910");
    expect(fromB.memories.join(" ")).toContain("beta-5647382910");
    expect(fromB.memories.join(" ")).not.toContain("alpha-9182736450");
  });

  it("forget VERIFIABLY erases a remembered fact (Phase N memory-governance organ)", async () => {
    const memory = new InMemoryMemoryStore();
    const tools = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT });
    const remember = tools.find((t) => t.name === "remember")!;
    const recall = tools.find((t) => t.name === "recall")!;
    const forget = tools.find((t) => t.name === "forget")!;
    const ctx = {} as never;

    await remember.execute({ fact: "The user's API key hint is hunter2" }, ctx);
    expect((await memory.list("workspace")).some((r) => r.content.includes("hunter2"))).toBe(true);

    const out = (await forget.execute({ query: "API key hint hunter2" }, ctx)) as { forgotten: number; proof: { hash: string; verified: boolean }[] };
    expect(out.forgotten).toBeGreaterThan(0);
    expect(out.proof[0]!.verified).toBe(true);      // re-read confirmed absent
    expect(out.proof[0]!.hash, "an in-memory store has no data key to key a digest with, so the proof carries none").toBe("");
    // actually gone from the store + no longer recallable
    expect((await memory.list("workspace")).some((r) => r.content.includes("hunter2"))).toBe(false);
    const after = (await recall.execute({ query: "API key hint" }, ctx)) as { memories: string[] };
    expect(after.memories.join(" ")).not.toContain("hunter2");
  });

  it("forget says the fact is STILL STORED when the store's delete throws", async () => {
    class Throws extends InMemoryMemoryStore {
      override async delete(): Promise<boolean> {
        throw new Error("backend offline");
      }
    }
    const memory = new Throws();
    const tools = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT });
    const remember = tools.find((t) => t.name === "remember")!;
    const forget = tools.find((t) => t.name === "forget")!;
    await remember.execute({ fact: "The user's locker code is 4417" }, {} as never);
    const out = (await forget.execute({ query: "locker code 4417" }, {} as never)) as { ok: boolean; forgotten: number; failed: { reason: string }[]; note: string };
    expect(out.ok).toBe(false);
    expect(out.forgotten).toBe(0);
    expect(out.failed[0]!.reason).toContain("backend offline");
    expect(out.note).toContain("STILL STORED");
    expect((await memory.list("workspace")).some((r) => r.content.includes("4417"))).toBe(true);
  });

  it("remember writes a workspace-scoped fact; recall finds it", async () => {
    const memory = new InMemoryMemoryStore();
    const tools = createChatMemoryTools({ memory, brain: createNullBrain(), workspaceId: WS, agentId: AGENT });
    const remember = tools.find((t) => t.name === "remember")!;
    const recall = tools.find((t) => t.name === "recall")!;
    const ctx = {} as never; // these tools don't use the execution context

    await remember.execute({ fact: "The user's name is Tomasz Nowak" }, ctx);
    // stored at workspace scope
    const all = await memory.list("workspace");
    expect(all.some((r) => r.content.includes("Tomasz"))).toBe(true);
    // recall tool surfaces it
    const out = (await recall.execute({ query: "what is the user's name" }, ctx)) as { found: number; memories: string[] };
    expect(out.found).toBeGreaterThan(0);
    expect(out.memories.join(" ")).toContain("Tomasz");
  });

  it("END-TO-END: a remembered fact is AUTO-RECALLED into a later session's prompt (the broken loop, now fixed)", async () => {
    const memory = new InMemoryMemoryStore();
    // turn 1 (session A): the agent remembers the user's name
    const remember = createChatMemoryTools({ memory, workspaceId: WS, agentId: AGENT }).find((t) => t.name === "remember")!;
    await remember.execute({ fact: "The user's name is Tomasz Nowak" }, {} as never);

    // turn 2 (a DIFFERENT session): a real runtime turn — the name must land in the model's prompt via auto-recall
    let prompt = "";
    class Capture implements ModelProvider {
      readonly id = "capture";
      readonly supports = ["text"] as const;
      async generate(req: ModelRequest) { prompt += JSON.stringify(req.messages); return { content: "ok" }; }
      async *stream(req: ModelRequest): AsyncIterable<ModelStreamEvent> { prompt += JSON.stringify(req.messages); yield { kind: "model.stream.completed", response: { content: "ok" } }; }
    }
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new Capture()), memory });
    await runtime.run(
      { id: AGENT, name: "Omega Chat", instructions: "You are Omega Chat.", model: "capture", tools: [], memory: { enabled: true, scopes: ["session", "workspace"], topK: 8, writeUserMessages: true, writeAssistantMessages: true, tags: ["conversation"] } },
      { input: "what is my name?", sessionId: "session-B", workspaceId: WS, userId: "u" }
    );
    expect(prompt, "expected the remembered name to be auto-recalled into the later session's prompt").toContain("Tomasz");
  });
});
