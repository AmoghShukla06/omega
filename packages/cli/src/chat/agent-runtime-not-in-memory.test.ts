import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  assembleContextPack,
  type ModelProvider,
  type OmegaAgent,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalHandler
} from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { CHAT_AGENT_ID, chatAgent, chatMemoryPolicy } from "./agent-runtime.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";

// chat S7: when memory cannot answer, omega chat replies with one full sentence that names the missing thing
// ("Your manager is not in memory."), not the bare fragment the core automatic answer contract asks for. The wording is
// chat scope: chat composes it into its own instructions, other runtime agents do not get it, and the core contract bytes
// stay as they are at default. Evidence class: deterministic fixtures, a scripted model through the real chat runtime and
// a FileMemoryStore. No network, no live provider. Synthetic data only.

/** The chat instruction text, quoted literally so a wording change is a reviewed test change. */
// One short line with no heading, so the lean coding-turn prompt stays under its 25000-char cap
// (live-controller-tool-surface.test.ts). It overrides the core contract's bare "not in memory" reply in chat requests only.
const CHAT_NOT_IN_MEMORY_WORDING = "Not in memory? Say what is missing in one sentence.";
/** The core empty-recall line (packages/core/src/contexts.ts) a chat request still carries, byte for byte. */
const CORE_EMPTY_RECALL_LINE = "If the question requires a remembered fact missing from the conversation, reply exactly: not in memory";

const SESSION = "ref1160-notinmemory-session";
const WORKSPACE = "ref1160-notinmemory-workspace";
const QUESTION = "Who is my manager?";
const approveTool: ToolApprovalHandler = () => ({ approved: true });
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function recordingProvider(requests: ModelRequest[]): ModelProvider {
  return {
    id: "ref1160-scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      return { content: "Your manager is not in memory." };
    }
  };
}

function systemText(request: ModelRequest | undefined): string {
  const system = request?.messages.find((message) => message.role === "system");
  return typeof system?.content === "string" ? system.content : "";
}

/** One question to the chat agent and one to a plain runtime agent with the same memory policy, on one empty store. */
async function askBoth(): Promise<{ chat: string; plain: string; chatInstructions: string; plainInstructions: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-ref1160-"));
  dirs.push(dir);
  const store = new FileMemoryStore(path.join(dir, "chat-memory.json"), { graph: true });
  const requests: ModelRequest[] = [];
  const provider = recordingProvider(requests);
  // The memory policy is pinned so OMEGA_CHAT_MEMORY_PROFILE in the caller's shell cannot change the chat request.
  const selected = chatAgent(provider.id, [], undefined, { memoryPolicy: chatMemoryPolicy() });
  const plain: OmegaAgent["spec"] = {
    id: "ref1160-plain-agent",
    name: "Plain agent",
    instructions: "You answer questions.",
    model: provider.id,
    tools: [],
    memory: chatMemoryPolicy()
  };
  const chat = createChatOmegaRuntime({
    args: ["--lean"], cfgArgs: [], provider, model: provider.id, tools: [], memory: store,
    approveTool, sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
    isTty: false, json: true, io: { env: {} }
  });
  chat.app.registerAgent(selected);
  chat.app.registerAgent({ spec: plain, tools: [] });
  await chat.app.runtime.run(selected.spec, { input: QUESTION, sessionId: SESSION, workspaceId: WORKSPACE });
  await chat.app.runtime.run(plain, { input: QUESTION, sessionId: `${SESSION}-plain`, workspaceId: WORKSPACE });
  const chatRequest = requests.find((request) => request.agent.id === CHAT_AGENT_ID);
  const plainRequest = requests.find((request) => request.agent.id === plain.id);
  return {
    chat: systemText(chatRequest),
    plain: systemText(plainRequest),
    chatInstructions: selected.spec.instructions,
    plainInstructions: plain.instructions
  };
}

describe("chat S7: a not-in-memory answer is one full sentence (chat scope)", () => {
  it("(a) the chat agent's instructions carry the one-sentence wording", () => {
    expect(chatAgent("model-x", []).spec.instructions).toContain(CHAT_NOT_IN_MEMORY_WORDING);
  });

  it("(b) a chat request carries the wording ahead of the core contract it overrides", async () => {
    const { chat } = await askBoth();
    expect(chat).toContain(CORE_EMPTY_RECALL_LINE);
    expect(chat).toContain(CHAT_NOT_IN_MEMORY_WORDING);
    expect(chat.indexOf(CHAT_NOT_IN_MEMORY_WORDING)).toBeLessThan(chat.indexOf(CORE_EMPTY_RECALL_LINE));
  });

  it("(c) GUARD: a non-chat runtime request has no chat wording, and its memory section matches the chat one byte for byte", async () => {
    const { chat, plain, chatInstructions, plainInstructions } = await askBoth();
    expect(plain).toContain(CORE_EMPTY_RECALL_LINE);
    expect(plain).not.toContain(CHAT_NOT_IN_MEMORY_WORDING);
    expect(plain).not.toContain("Your manager is not in memory.");
    // The system prompt is instructions, a blank line, then the rendered pack: the pack part is the same bytes in both.
    expect(chat.startsWith(`${chatInstructions}\n\n`)).toBe(true);
    expect(plain.startsWith(`${plainInstructions}\n\n`)).toBe(true);
    const memorySection = (system: string, instructions: string) => system.slice(instructions.length + 2).replace(/^.*generatedAt.*$/gmu, "");
    expect(memorySection(chat, chatInstructions)).toBe(memorySection(plain, plainInstructions));
  });

  it("(d) GUARD: the core automatic answer contract keeps its bytes at default", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-ref1160-core-"));
    dirs.push(dir);
    const memory = new FileMemoryStore(path.join(dir, "memory.json"), { graph: true });
    const agent: OmegaAgent["spec"] = { id: "ref1160-core", name: "Core", instructions: "", model: "m", tools: [], memory: chatMemoryPolicy() };
    const pack = await assembleContextPack({
      memory, agent, context: { agent, sessionId: SESSION, runId: "run", traceId: "trace", workspaceId: WORKSPACE },
      input: { input: QUESTION, workspaceId: WORKSPACE }, options: { currentDate: false }
    });
    expect(pack.answerPolicy).toBe(CORE_EMPTY_RECALL_LINE);
  });
});
