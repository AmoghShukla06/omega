import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore, InMemoryMemoryStore,
  type MemorySearchResult, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";

/**
 * the recall chip names the ranking in user terms (`ranked as a single-answer question`), not the raw
 * strategy label (`via focused recall`). Synthetic facts only.
 */

const PROMPT = "What do you remember about me?";
const WORKSPACE = "ranking-words";
const SKEPTIC = { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };

class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id !== CHAT_AGENT_ID) return SKEPTIC;
    this.requests.push(request);
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> { return this.answer(request); }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const chips = (messages: TuiMessage[]) => messages.filter((m) => m.id.startsWith("mem-")).map((m) => m.text);

describe("the recall chip names its ranking in user terms", () => {
  let root: string;
  let workspaceRoot: string;
  let brainDir: string;
  let controllers: ChatTuiController[];
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-recall-words-"));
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

  async function chipFor(law: MemorySearchResult["strategy"]): Promise<string[]> {
    const memory = new InMemoryMemoryStore();
    const fact = await memory.put({
      scope: "workspace", workspaceId: WORKSPACE, agentId: CHAT_AGENT_ID,
      content: "The user prefers metric units.", tags: ["user-fact"], importance: 0.9,
    });
    const search = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation((q) => q.scopes.length === 1 && q.scopes[0] === "workspace"
      ? Promise.resolve([{ record: fact, score: 1, ...(law !== undefined ? { strategy: law } : {}) }])
      : search(q));
    const messages: TuiMessage[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (m) => messages.push(m), onStatus: () => {},
      onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
      onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {},
    };
    const provider = new ScriptedProvider();
    const controller = createLiveTuiController({
      io: { provider, memory, sessionStore: new InMemoryDurableRunStore(), workspace: workspaceRoot },
      args: ["--model", "fixture", "--brain-dir", brainDir, "--session", `words-${controllers.length}`, "--project", WORKSPACE],
      workspaceRoot,
    });
    controllers.push(controller);
    await controller.start(handlers);
    controller.submit(PROMPT);
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), { timeout: 12_000 });
    return chips(messages);
  }

  async function realRecall(prompt: string, facts: string[], minScore?: string): Promise<{ input: string; scores: number[] }> {
    const memory = new InMemoryMemoryStore();
    for (const content of facts) {
      await memory.put({ scope: "workspace", workspaceId: WORKSPACE, agentId: CHAT_AGENT_ID, content, tags: ["user-fact"], importance: 0.9 });
    }
    const scored = await memory.search({ text: prompt, scopes: ["workspace"], workspaceId: WORKSPACE });
    const messages: TuiMessage[] = [];
    const handlers: TuiEventHandlers = { onMessage: (m) => messages.push(m), onStatus: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {}, onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {} };
    const provider = new ScriptedProvider();
    const controller = createLiveTuiController({
      io: { provider, memory, sessionStore: new InMemoryDurableRunStore(), workspace: workspaceRoot, ...(minScore === undefined ? {} : { env: { ...process.env, OMEGA_CHAT_MEMORY_MIN_SCORE: minScore } }) },
      args: ["--model", "fixture", "--brain-dir", brainDir, "--session", `real-${controllers.length}`, "--project", WORKSPACE], workspaceRoot,
    });
    controllers.push(controller); await controller.start(handlers); controller.submit(prompt);
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), { timeout: 12_000 });
    return { input: String(provider.requests[0]?.messages.filter((m) => m.role === "user").at(-1)?.content ?? ""), scores: scored.map((hit) => hit.score) };
  }

  it("uses a relative floor for real-store recall", async () => {
    const lone = await realRecall("which editor do I use?", ["The user's favourite editor is Neovim"]);
    expect(lone.input).toContain("The user's favourite editor is Neovim");

    const normal = await realRecall("where does the project deploy?", [
      "The project deploys to production in the primary region.",
      "The user likes concise answers",
    ]);
    const unrestricted = await realRecall("where does the project deploy?", [
      "The project deploys to production in the primary region.",
      "The user likes concise answers",
    ], "0");
    expect(normal.scores.length).toBeGreaterThanOrEqual(2);
    expect(normal.scores[0]).toBeGreaterThan(normal.scores.at(-1)!);
    expect(normal.input).toContain("The project deploys to production in the primary region.");
    expect(normal.input).not.toContain("The user likes concise answers");
    expect(unrestricted.input).toContain("The user likes concise answers");
  }, 60_000);

  it("names the question shape instead of the strategy", async () => {
    expect(await chipFor({ strategy: "focused", selection: "auto", why: "no shape cue", matched: [] }))
      .toEqual(["◇ recalled 1 thing I remember about you · ranked as a single-answer question"]);
  }, 30_000);

  it("keeps the chip without a suffix when the store reported no ranking", async () => {
    expect(await chipFor(undefined)).toEqual(["◇ recalled 1 thing I remember about you"]);
  }, 30_000);
});
