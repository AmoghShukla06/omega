// the runtime passes its resolved memory write gate to the conversation fact screen, so a derived fact whose
// metadata holds personal data the writer reconstructed is not stored, and the drop is counted value-free on the trace.
// Synthetic data only: example.com addresses.
import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type ModelProvider,
} from "./index.js";
import type { ConversationFactInput, ConversationFactWriter } from "@omega/memory/ingest";

const provider: ModelProvider = {
  id: "fact-848-chat",
  supports: ["text"],
  async generate() {
    return { content: "Understood." };
  },
};
const agent: AgentSpec = {
  id: "fact-848-agent",
  name: "Test",
  model: provider.id,
  instructions: "Reply briefly.",
  memory: {
    enabled: true,
    scopes: ["session"],
    writeUserMessages: true,
    writeAssistantMessages: false,
    topK: 10,
  },
};
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

function proposing(object: string, content: string): ConversationFactWriter {
  return async (input: ConversationFactInput) => ({
    facts: [
      {
        subject: "Mira",
        relation: "mailbox",
        object,
        content,
        kind: "semantic",
        assertionStatus: "asserted",
        negated: false,
        event: false,
        supports: input.sources.map((s) => ({
          recordId: s.recordId,
          start: s.start,
          end: s.end,
          quote: s.content,
        })),
      },
    ],
  });
}
function runtime(writer: ConversationFactWriter, gate?: { readonly redactPii: false }) {
  const trace = new InMemoryTraceSink();
  const memory = new InMemoryMemoryStore({
    embedder: null,
    ...(gate !== undefined ? { writeGate: gate } : {}),
  });
  const app = new OmegaRuntime({
    memory,
    providers: new ProviderRegistry().register(provider),
    trace,
    autoTracing: false,
    sandboxFactory: () => new NoopSandbox(),
    conversationFactWriter: writer,
    conversationFactTimeoutMs: 200,
    ...(gate !== undefined ? { memoryWriteGate: gate } : {}),
  });
  return { app, trace };
}
const facts = async (app: OmegaRuntime) =>
  (await app.memory.list()).filter((r) => r.metadata?.fact !== undefined);
const INPUT = "Mira's mailbox is alice at example.com.";

describe("runtime conversation fact metadata screen", () => {
  it("does not store a fact whose object the writer normalized to an email address, and counts it on the trace", async () => {
    const { app, trace } = runtime(
      proposing("alice@example.com", "Mira's mailbox is alice@example.com."),
    );
    const result = await app.run(agent, { input: INPUT, sessionId: "s" });
    expect(result.content).toBe("Understood.");
    expect(await facts(app)).toEqual([]);
    expect(JSON.stringify(await app.memory.list())).not.toContain("alice@example.com");
    expect(JSON.stringify(result.memoriesWritten)).not.toContain("alice@example.com");
    const counted = trace.events.filter(
      (e) =>
        e.kind === "memory.write.rejected" &&
        (e.data as { factsDroppedPersonalData?: number }).factsDroppedPersonalData !== undefined,
    );
    expect(counted).toHaveLength(1);
    expect(counted[0]!.data).toMatchObject({ factsDroppedPersonalData: 1 });
    expect(JSON.stringify(trace.events)).not.toContain("alice@example.com");
  });

  it("refuses a fact whose object holds a secret and counts it on the trace", async () => {
    const { app, trace } = runtime(proposing(TOKEN, "Mira's mailbox is on file."));
    await app.run(agent, { input: INPUT, sessionId: "s" });
    expect(await facts(app)).toEqual([]);
    expect(JSON.stringify(await app.memory.list())).not.toContain(TOKEN);
    const counted = trace.events.filter(
      (e) =>
        e.kind === "memory.write.rejected" &&
        (e.data as { factsRefusedSecret?: number }).factsRefusedSecret !== undefined,
    );
    expect(counted).toHaveLength(1);
    expect(counted[0]!.data).toMatchObject({ factsRefusedSecret: 1 });
    expect(JSON.stringify(trace.events)).not.toContain(TOKEN);
  });

  it("guard: a fact with no personal data is stored as given", async () => {
    const { app, trace } = runtime(
      proposing("the blue mailbox", "Mira's mailbox is the blue mailbox."),
    );
    await app.run(agent, { input: "Mira's mailbox is the blue mailbox.", sessionId: "s" });
    const stored = await facts(app);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.content).toBe("Mira's mailbox is the blue mailbox.");
    expect(stored[0]!.metadata?.memoryGuard).toBeUndefined();
    expect(stored[0]!.metadata?.fact).toMatchObject({
      object: "the blue mailbox",
      sourceSpans: [{ quote: "Mira's mailbox is the blue mailbox." }],
    });
    expect(trace.events.filter((e) => e.kind === "memory.write.rejected")).toEqual([]);
  });

  it("guard: a runtime and store that keep personal data (redactPii false) keep the fact as written", async () => {
    const { app } = runtime(
      proposing("alice@example.com", "Mira's mailbox is alice@example.com."),
      { redactPii: false },
    );
    await app.run(agent, { input: INPUT, sessionId: "s" });
    const stored = await facts(app);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.metadata?.fact).toMatchObject({ object: "alice@example.com" });
  });
});
