import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  assembleContextPack,
  renderContextPack,
  type AgentSpec,
  type ContextAssemblyOptions,
} from "./index.js";
import type { RuntimeContext } from "./types.js";

// the assembly passes the two opt-in pack options through to the pack it builds
// (sessionGroupFallback: "utc-day", relativeTimeForms: "extended"); both are off by default. Synthetic data only.

const agent: AgentSpec = {
  id: "agent_garden_ctx",
  name: "Garden",
  instructions: "Answer with cited memory.",
  model: "echo",
  memory: { enabled: true, scopes: ["workspace"], topK: 10, contextBudget: 2000 },
};
const context: RuntimeContext = {
  runId: "run_garden_1",
  traceId: "trace_garden_1",
  agent,
  sessionId: "session_garden",
  workspaceId: "ws_garden",
};

async function store(): Promise<InMemoryMemoryStore> {
  const memory = new InMemoryMemoryStore({ embedder: null });
  const put = (content: string, turnRole: "user" | "assistant", timestamp: string) =>
    memory.put({
      scope: "workspace",
      workspaceId: "ws_garden",
      content,
      tags: ["garden"],
      importance: 0.5,
      metadata: { turnRole, source: { timestamp } },
    });
  await put("garden note: I planted tomatoes today.", "user", "2024-03-04T09:00:00.000Z");
  await put("garden note: tomatoes like full sun.", "assistant", "2024-03-04T09:00:05.000Z");
  await put("garden note: the basil sprouted on Monday.", "user", "2024-03-06T10:00:00.000Z");
  return memory;
}

async function rendered(
  options?: ContextAssemblyOptions,
  memory?: InMemoryMemoryStore,
): Promise<{ text: string; pack: Record<string, unknown> }> {
  const pack = await assembleContextPack({
    memory: memory ?? (await store()),
    agent,
    input: { input: "garden note", workspaceId: "ws_garden" },
    context,
    ...(options === undefined ? {} : { options }),
  });
  return { text: renderContextPack(pack), pack: pack as unknown as Record<string, unknown> };
}

describe("assembly options", () => {
  it('sessionGroupFallback "utc-day" groups the recalled turns by UTC day', async () => {
    const { text, pack } = await rendered({
      sessionGroupFallback: "utc-day",
    } as ContextAssemblyOptions);
    expect(pack.sessionGroupFallback).toBe("utc-day");
    expect(text).toContain("Session 1 — 2024-03-04");
    expect(text).toContain("Session 2 — 2024-03-06");
    expect(text).toContain("User: garden note: I planted tomatoes today.");
    expect(text).toContain("Assistant: garden note: tomatoes like full sun.");
  });

  it('relativeTimeForms "extended" resolves the wider forms in the dates note', async () => {
    const { text, pack } = await rendered({
      relativeTimeForms: "extended",
    } as ContextAssemblyOptions);
    expect(pack.relativeTimeForms).toBe("extended");
    expect(text).toContain('[dates: "today" = 4 March 2024]');
    expect(text).toContain('[dates: "on Monday" = 4 March 2024]');
  });

  it("absent or inherited options assemble the pack as without them", async () => {
    const memory = await store();
    const off = await rendered(undefined, memory);
    expect(off.text).not.toContain("Session 1 — 2024-03-04");
    expect(off.text).not.toContain("[dates:");
    const inherited = Object.create({
      sessionGroupFallback: "utc-day",
      relativeTimeForms: "extended",
    }) as ContextAssemblyOptions;
    const viaPrototype = await rendered(inherited, memory);
    expect(viaPrototype.text).toBe(off.text);
    expect((viaPrototype.pack.version as { id: string }).id).toBe(
      (off.pack.version as { id: string }).id,
    );
  });
});
