import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore, InMemoryMemoryStore,
  type AgentSpec, type DurableRunRecord, type JsonObject, type JsonValue,
  type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/**
 * chat S6: the recall line counts what the answer drew on. A recap turn ("What did we talk about last
 * time?") that recalls one memory and reads two earlier sessions with session_search shows a line naming both
 * counts, so "recalled 1 thing" does not stand alone against a reply built from session search. A turn with
 * memory recall only shows the memory chip, byte for byte. Synthetic sessions and facts only.
 */

const PROMPT = "What did we talk about last time?";
const WORKSPACE = "recall-line";
const SKEPTIC = { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };
const RECAP = "Last time we planned the kiln schedule, the glaze order, the shelf repair and the open-studio date.";
const MEMORY_CHIP = "◇ recalled 1 thing I remember about you";

class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(private readonly searchArguments?: JsonObject) {}
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id !== CHAT_AGENT_ID) return SKEPTIC;
    this.requests.push(request);
    if (this.searchArguments !== undefined && !request.messages.some((m) => m.role === "tool" && m.toolCallId === "search-1")) {
      return { content: "", toolCalls: [{ id: "search-1", name: "session_search", arguments: this.searchArguments }] };
    }
    return { content: RECAP };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> { return this.answer(request); }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const AGENT: AgentSpec = { id: CHAT_AGENT_ID, name: "Omega Chat", instructions: "synthetic", model: "fixture", sandbox: { mode: "none" } };

function earlierSession(id: string, at: string, turns: readonly string[]): DurableRunRecord {
  const transcript = turns.flatMap((text) => [{ role: "user", content: text }, { role: "assistant", content: `Noted: ${text}` }]);
  return {
    id: `rec-${id}`, agent: AGENT, input: { input: "", sessionId: id, workspaceId: WORKSPACE }, status: "succeeded",
    sessionId: id, traceId: `trace-${id}`, createdAt: at, updatedAt: at, checkpoints: [],
    metadata: { chatSessionId: id, projectId: WORKSPACE, transcript: transcript as unknown as JsonValue },
  };
}

const EARLIER = [
  earlierSession("kiln-a", "2026-11-20T10:00:00Z", ["Plan the kiln schedule for the glaze firing.", "Order the celadon glaze."]),
  earlierSession("kiln-b", "2026-11-21T10:00:00Z", ["Repair the kiln shelf before the open-studio date."]),
];

const chips = (messages: TuiMessage[]) => messages.filter((m) => m.id.startsWith("mem-")).map((m) => m.text);

describe("chat S6: the TUI recall line counts memories and session-search hits", () => {
  let root: string;
  let workspaceRoot: string;
  let brainDir: string;
  let controllers: ChatTuiController[];
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-recall-line-"));
    workspaceRoot = path.join(root, "workspace");
    brainDir = path.join(root, "brain");
    await mkdir(workspaceRoot);
    await mkdir(path.join(root, "home"));
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    vi.stubEnv("HOME", path.join(root, "home"));
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", brainDir);
    controllers = [];
  });
  afterEach(async () => {
    for (const controller of controllers) {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function runTurn(options: { readonly fact: boolean; readonly search?: JsonObject }): Promise<string[]> {
    const memory = new InMemoryMemoryStore();
    const fact = await memory.put({
      scope: "workspace", workspaceId: WORKSPACE, agentId: CHAT_AGENT_ID,
      content: "The user runs a pottery studio.", tags: ["user-fact"], importance: 0.9,
    });
    const search = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation((q) => q.scopes.length === 1 && q.scopes[0] === "workspace"
      ? Promise.resolve(options.fact ? [{ record: fact, score: 1 }] : [])
      : search(q));
    const sessionStore = new InMemoryDurableRunStore();
    const list = sessionStore.list.bind(sessionStore);
    vi.spyOn(sessionStore, "list").mockImplementation(async (status) => [...EARLIER, ...await list(status)]);
    const messages: TuiMessage[] = [];
    const status: Partial<TuiStatus>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (m) => messages.push(m), onStatus: (s) => status.push(s),
      onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
      onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {},
    };
    const provider = new ScriptedProvider(options.search);
    const controller = createLiveTuiController({
      io: { provider, memory, sessionStore, workspace: workspaceRoot },
      args: ["--model", "fixture", "--brain-dir", brainDir, "--session", `recall-line-${controllers.length}`, "--project", WORKSPACE],
      workspaceRoot,
    });
    controllers.push(controller);
    await controller.start(handlers);
    const before = status.length;
    controller.submit(PROMPT);
    await vi.waitFor(() => {
      expect(provider.requests.length).toBeGreaterThan(options.search === undefined ? 0 : 1);
      expect(status.slice(before).some((s) => s.busy === true)).toBe(true);
      expect(status.at(-1)?.busy).toBe(false);
    }, { timeout: 20_000 });
    return chips(messages);
  }

  it("a recap turn with 1 recalled memory and session_search over 2 earlier sessions names both counts", async () => {
    expect(await runTurn({ fact: true, search: { recent: true } }))
      .toEqual([MEMORY_CHIP, "◇ recalled 1 memory · session search found 2 earlier sessions"]);
  }, 40_000);

  it("a turn with memory recall only shows the memory chip byte for byte", async () => {
    expect(await runTurn({ fact: true })).toEqual([MEMORY_CHIP]);
  }, 40_000);

  it("a turn with session_search and no recalled memory names session search alone", async () => {
    expect(await runTurn({ fact: false, search: { query: "kiln" } }))
      .toEqual(["◇ session search found 2 earlier sessions"]);
  }, 40_000);
});
