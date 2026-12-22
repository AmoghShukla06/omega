import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  verifiablyDeleteMemory,
  type MemoryRecord,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalHandler,
} from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { CHAT_AGENT_ID, chatAgent } from "./agent-runtime.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";

// one chat turn stored a fact the user stated twice (the runtime's automatic user-turn record in the
// session scope and the `remember` tool's record in the workspace scope), and each repeated assistant reply was
// stored again. On a keyed store the erase receipt of the first copy then read verified=false while the other copy
// was live. Evidence class: deterministic fixtures, a scripted model through the real chat runtime and a sealed
// FileMemoryStore. No network, no live provider. Synthetic data only.

const SESSION = "ref1134-session";
const WORKSPACE = "ref1134-workspace";
const REPLY = "Got it, that is saved.";
const approveTool: ToolApprovalHandler = () => ({ approved: true });
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** The chat agent's first request of a run calls `remember` with the user's sentence (unless `remember` is false); its next request answers. */
function scriptedRemember(remember = true): ModelProvider {
  return {
    id: "ref1134-scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.agent.id !== CHAT_AGENT_ID || !remember) return { content: REPLY };
      if (request.messages.some((message) => message.role === "tool")) return { content: REPLY };
      const user = [...request.messages].reverse().find((message) => message.role === "user");
      const fact = typeof user?.content === "string" ? user.content : "";
      return {
        content: "Saving that.",
        toolCalls: [{ id: `remember-${fact.length}`, name: "remember", arguments: { fact } }],
      };
    },
  };
}

async function chatTurns(
  inputs: readonly string[],
  remember = true,
): Promise<{ store: FileMemoryStore; file: string; outputs: string[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-ref1134-"));
  dirs.push(dir);
  const file = path.join(dir, "chat-memory.json");
  const store = new FileMemoryStore(file, { graph: true });
  const provider = scriptedRemember(remember);
  const tools = createChatMemoryTools({
    memory: store,
    workspaceId: WORKSPACE,
    agentId: CHAT_AGENT_ID,
    sessionId: SESSION,
    autoEventTime: false,
  });
  const selected = chatAgent(provider.id, tools, undefined, {});
  const chat = createChatOmegaRuntime({
    args: ["--lean"],
    cfgArgs: [],
    provider,
    model: provider.id,
    tools,
    memory: store,
    approveTool,
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(),
    isTty: false,
    json: true,
    io: { env: {} },
  });
  chat.app.registerAgent(selected);
  const outputs: string[] = [];
  for (const input of inputs) {
    const output = await chat.app.runtime.run(selected.spec, {
      input,
      sessionId: SESSION,
      workspaceId: WORKSPACE,
    });
    outputs.push(
      typeof output.content === "string" ? output.content : JSON.stringify(output.content),
    );
  }
  return { store, file, outputs };
}

function sessionOf(record: MemoryRecord): unknown {
  return record.sessionId ?? record.metadata?.["sessionId"];
}

describe("a chat turn stores a stated fact once", () => {
  it("(i) a turn whose model remembers the user's sentence leaves ONE record with that text", async () => {
    const { store } = await chatTurns(["my dog is Biscuit"]);
    const records = await store.list();
    expect(records.filter((record) => record.content === "my dog is Biscuit")).toHaveLength(1);
    // The one record is the remembered fact, in the project scope the chat recalls.
    expect(records.find((record) => record.content === "my dog is Biscuit")).toMatchObject({
      scope: "workspace",
      workspaceId: WORKSPACE,
    });
  });

  it("(ii) two turns with the same assistant reply leave ONE assistant record", async () => {
    const { store, outputs } = await chatTurns(["my dog is Biscuit", "my cat is Mochi"]);
    expect(outputs).toEqual([REPLY, REPLY]);
    const records = await store.list();
    expect(records.filter((record) => record.content === REPLY)).toHaveLength(1);
    // Each stated fact still lands in memory exactly once.
    expect(records.filter((record) => record.content === "my dog is Biscuit")).toHaveLength(1);
    expect(records.filter((record) => record.content === "my cat is Mochi")).toHaveLength(1);
  });

  it("(iii) on a sealed FileMemoryStore, erasing every record of the session one by one verifies on the first pass", async () => {
    const { store, file } = await chatTurns(["my dog is Biscuit", "my cat is Mochi"]);
    const ids = (await store.list())
      .filter((record) => sessionOf(record) === SESSION)
      .map((record) => record.id);
    expect(ids.length).toBeGreaterThan(0);
    const verdicts: Array<{ id: string; verified: boolean }> = [];
    for (const id of ids) {
      const receipt = await verifiablyDeleteMemory(new FileMemoryStore(file, { graph: true }), id, {
        verifyAttempts: 1,
        verifyRetryDelayMs: 0,
      });
      verdicts.push({ id, verified: receipt.verified });
    }
    expect(verdicts.filter((verdict) => !verdict.verified)).toEqual([]);
    expect(
      (await new FileMemoryStore(file, { graph: true }).list()).filter(
        (record) => sessionOf(record) === SESSION,
      ),
    ).toEqual([]);
  });

  it("(b) for the user turn: a message repeated in the same session with no remember call leaves ONE record", async () => {
    const { store } = await chatTurns(
      ["the build runs on Tuesdays", "the build runs on Tuesdays"],
      false,
    );
    const records = await store.list();
    expect(
      records.filter((record) => record.content === "the build runs on Tuesdays"),
    ).toMatchObject([{ scope: "session", sessionId: SESSION }]);
    expect(records.filter((record) => record.content === REPLY)).toHaveLength(1);
  });

  it("keeps recall: a later search in another session recalls the remembered fact", async () => {
    const { store } = await chatTurns(["my dog is Biscuit"]);
    const hits = await store.search({
      text: "dog Biscuit",
      scopes: ["session", "workspace"],
      workspaceId: WORKSPACE,
      sessionId: "ref1134-later",
      agentId: CHAT_AGENT_ID,
      limit: 5,
    });
    expect(hits.map((hit) => hit.record.content)).toContain("my dog is Biscuit");
  });
});
