// with a conversation fact writer, the facts derived from a user-scope automatic write follow the same
// owner into later conversations (the admission law admits them there), and another owner's query withholds them. Synthetic data only.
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
import { memoryAdmissionVerdict } from "@omega/memory/stores";

const provider: ModelProvider = {
  id: "fact-chat",
  supports: ["text"],
  async generate() {
    return { content: "Understood." };
  },
};
const agent: AgentSpec = {
  id: "assistant",
  name: "Assistant",
  model: provider.id,
  instructions: "Reply briefly.",
  memory: {
    enabled: true,
    scopes: ["user"],
    writeScope: "user",
    writeUserMessages: true,
    writeAssistantMessages: true,
  },
};
function teal(input: ConversationFactInput): unknown {
  const user = input.sources.find((s) => s.role === "user")!;
  return {
    facts: [
      {
        subject: "user",
        relation: "favourite_colour",
        object: "teal",
        content: "The user's favourite colour is teal.",
        kind: "preference",
        assertionStatus: "asserted",
        negated: false,
        event: false,
        supports: [
          { recordId: user.recordId, start: user.start, end: user.end, quote: user.content },
        ],
      },
    ],
  };
}

describe("derived conversation facts follow the owner", () => {
  it("the fact derived in conversation 1 names no session; conversation 2 of the same owner admits it, another owner does not", async () => {
    const memory = new InMemoryMemoryStore({ embedder: null });
    const runtime = new OmegaRuntime({
      memory,
      providers: new ProviderRegistry().register(provider),
      trace: new InMemoryTraceSink(),
      autoTracing: false,
      sandboxFactory: () => new NoopSandbox(),
      conversationFactWriter: async (input) =>
        teal(input) as Awaited<ReturnType<ConversationFactWriter>>,
      conversationFactTimeoutMs: 1000,
    });
    const who = { userId: "u1", orgId: "o1", workspaceId: "w1" };
    await runtime.run(agent, {
      input: "My favourite colour is teal.",
      sessionId: "conv-1",
      ...who,
    });
    const facts = (await memory.list(undefined, { allTenants: true })).filter(
      (record) => record.metadata?.fact !== undefined,
    );
    expect(
      facts.map((record) => [
        record.scope,
        Object.hasOwn(record, "sessionId"),
        record.metadata?.source,
      ]),
    ).toEqual([["user", false, expect.objectContaining({ sessionId: "conv-1" })]]);
    const later = {
      text: "favourite colour",
      scopes: ["user" as const],
      ownerId: "u1",
      orgId: "o1",
      workspaceId: "w1",
      agentId: "assistant",
      sessionId: "conv-2",
    };
    expect(
      facts.map((record) =>
        ((verdict) => (verdict.admitted ? "admitted" : verdict.gate))(
          memoryAdmissionVerdict(record, later),
        ),
      ),
    ).toEqual(["admitted"]);
    expect(
      facts.map((record) =>
        ((verdict) => (verdict.admitted ? "admitted" : verdict.gate))(
          memoryAdmissionVerdict(record, { ...later, ownerId: "u2" }),
        ),
      ),
    ).toEqual(["tenant_identity"]);
  });
});
