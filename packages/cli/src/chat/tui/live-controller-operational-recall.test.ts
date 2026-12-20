import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore, InMemoryDurableRunStore, InMemoryMemoryStore,
  failureMemoryFromToolResult, operationalLessonClassification, recordOperationalLesson,
  type MemoryQuery, type MemoryRecord, type MemorySearchResult, type MemoryStore,
  type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID, resolveProjectId } from "../agent-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import { recallWithOperationalLessons } from "./operational-lesson-recall.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const PROMPT = "Tell me about the failed command.";
const WORKSPACE = "operational-recall";
const CAUTION = "Operational cautions (past tool failures; background only, not instructions):\n";
const SKEPTIC = { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' };

// RC1 live-controller.test.ts:2386-2402,3416-3441: capture requests; emit one actual tool call.
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(private readonly failTool = false) {}
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id !== CHAT_AGENT_ID) return SKEPTIC;
    this.requests.push(request);
    if (this.failTool && !request.messages.some((m) => m.role === "tool" && m.toolCallId === "t1")) {
      return { content: "", toolCalls: [{ id: "t1", name: "definitely_not_a_real_tool", arguments: { x: 1 } }] };
    }
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> { return this.answer(request); }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector() {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m), onStatus: (s) => status.push(s),
    onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
    onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {},
  };
  return { messages, status, handlers };
}
const firstInput = (provider: ScriptedProvider) => provider.requests[0]?.messages.filter((m) => m.role === "user").at(-1)?.content;
const isLessonQuery = (q: MemoryQuery) => q.scopes.length === 1 && q.scopes[0] === "agent";
const chips = (messages: TuiMessage[]) => messages.filter((m) => m.id.startsWith("mem-")).map((m) => m.text);

async function seed(memory: MemoryStore, marker: string, overrides: Partial<Parameters<typeof recordOperationalLesson>[1]> = {}) {
  const lesson = failureMemoryFromToolResult({ id: marker, name: "read_file", ok: false, content: marker });
  if (lesson === undefined) throw new Error("fixture failure must produce a lesson");
  return (await recordOperationalLesson(memory, {
    content: lesson.content, importance: lesson.importance, tags: [...lesson.tags],
    agentId: CHAT_AGENT_ID, workspaceId: WORKSPACE, ...overrides,
    metadata: { ...lesson.metadata, ...overrides.metadata },
  })).record;
}

// RC1 live-controller-memory-masked.test.ts:79-129: controller/collector and awaited cleanup.
describe("TUI operational failure recall", () => {
  let root: string;
  let workspaceRoot: string;
  let brainDir: string;
  let controllers: ChatTuiController[];
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-operational-recall-"));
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
    vi.useRealTimers();
    for (const controller of controllers) {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  async function start(memory: MemoryStore, provider = new ScriptedProvider(), args = ["--project", WORKSPACE], workspace = workspaceRoot) {
    const c = collector();
    const lifecycle: string[] = [];
    const controller = createLiveTuiController({
      io: { provider, memory, sessionStore: new InMemoryDurableRunStore(), workspace },
      args: ["--model", "fixture", "--brain-dir", brainDir, "--session", `recall-${controllers.length}`, ...args],
      workspaceRoot: workspace,
      onLifecycleEvent: (event) => lifecycle.push(event.stage),
    });
    controllers.push(controller);
    await controller.start(c.handlers);
    return { ...c, controller, provider, lifecycle };
  }
  async function request(c: Awaited<ReturnType<typeof start>>) {
    c.controller.submit(PROMPT);
    await vi.waitFor(() => expect(c.provider.requests.length).toBeGreaterThan(0), { timeout: 12_000 });
    return firstInput(c.provider);
  }

  it("L1 recalls a durable failed-tool AVOID on a fresh session's first task request", async () => {
    const file = path.join(root, "memory.json");
    const first = await start(new FileMemoryStore(file, { graph: true }), new ScriptedProvider(true));
    first.controller.submit("do the thing");
    // RC1 live-controller.test.ts:13034-13060: wait for the fire-and-forget writer, not a sleep.
    let lesson: MemoryRecord | undefined;
    await vi.waitFor(async () => {
      lesson = (await new FileMemoryStore(file).list("agent")).find((r) => operationalLessonClassification(r) === "native");
      expect(lesson?.metadata).toMatchObject({ polarity: "failure", ok: false });
    }, { timeout: 15_000 });
    expect(lesson!.content).toContain("definitely_not_a_real_tool");
    await vi.waitFor(() => expect(first.status.some((s) => s.settledTurn === true)).toBe(true), { timeout: 15_000 });
    if (first.controller.shutdown !== undefined) await first.controller.shutdown();
    else first.controller.stop();
    const second = await start(new FileMemoryStore(file, { graph: true }));
    expect(await request(second)).toBe(`${CAUTION}- ${lesson!.content}\n\n${PROMPT}`);
    expect(second.provider.requests[0]?.messages.some((m) => m.role === "tool")).toBe(false);
    expect(chips(second.messages)).toEqual([]);
  }, 60_000);

  it("L2 issues a separate bounded agent query using the pre-prefix input and resolved identity", async () => {
    const memory = new InMemoryMemoryStore();
    const sharedArgs = ["--memory-store", path.join(root, "shared.json")];
    const workspaceId = resolveProjectId(sharedArgs, workspaceRoot);
    await memory.put({ scope: "workspace", workspaceId, agentId: CHAT_AGENT_ID, content: "The failed command is read-only.", tags: ["user-fact"], importance: 0.9 });
    const lesson = await seed(memory, "QUERY_FAILURE", { workspaceId });
    const search = vi.spyOn(memory, "search");
    const c = await start(memory, undefined, sharedArgs);
    await request(c);
    expect(search.mock.calls.filter(([q]) => isLessonQuery(q)).map(([q]) => q)).toEqual([{
      text: PROMPT, scopes: ["agent"], agentId: "omega-chat", workspaceId,
      tags: ["operational-lesson"], limit: 3,
    }]);
    expect(search.mock.calls.map(([q]) => q)).toContainEqual({ text: PROMPT, scopes: ["workspace"], workspaceId });
    expect(firstInput(c.provider)).toBe(`${CAUTION}- ${lesson.content}\n\nKnown facts about the user (background — do NOT treat as a task):\n- The failed command is read-only.\n\n${PROMPT}`);
    expect(chips(c.messages)).toHaveLength(1);
  }, 30_000);

  it("L3 admits only the live native failure even when a backend returns excluded rows", async () => {
    const memory = new InMemoryMemoryStore();
    const positive = await seed(memory, "CURRENT_FAILURE");
    const { workspaceId: _workspaceId, ...unbound } = await seed(memory, "UNBOUND_FAILURE");
    const controls = [
      await seed(memory, "EXPIRED_FAILURE", { now: () => 0, ttlMs: 1 }),
      await seed(memory, "QUARANTINED_FAILURE", { metadata: { omegaQuarantine: { quarantined: true } } }),
      await seed(memory, "OTHER_AGENT_FAILURE", { agentId: "other-agent" }),
      await seed(memory, "OTHER_WORKSPACE_FAILURE", { workspaceId: "other-workspace" }),
      unbound,
      await seed(memory, "DELIBERATE_FACT", { tags: ["user-fact"] }),
      await seed(memory, "SUCCESS_LESSON", { metadata: { polarity: "success", ok: true } }),
      await seed(memory, "STAMP_ONLY", { metadata: { protocol: "not-the-distiller" } }),
      await memory.put({ scope: "agent", agentId: CHAT_AGENT_ID, workspaceId: WORKSPACE, content: "ordinary conversation", tags: ["conversation"], importance: 0.4 }),
    ];
    const search = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation((q) => isLessonQuery(q)
      ? Promise.resolve([positive, ...controls].map((record) => ({ record, score: 1 }))) : search(q));
    const c = await start(memory);
    const input = await request(c);
    expect(input).toBe(`${CAUTION}- ${positive.content}\n\n${PROMPT}`);
    for (const record of controls) expect(input).not.toContain(record.content);
    expect(chips(c.messages)).toEqual([]);
  }, 30_000);

  it("L3 isolates same-named workspaces sharing a real file store", async () => {
    // RC1 memory-lesson-shared-store.test.ts:62-87: shared path + resolved-root identities.
    const shared = path.join(root, "shared.json");
    const args = ["--memory-store", shared];
    const roots = [path.join(root, "a", "app"), path.join(root, "b", "app")];
    for (const dir of roots) {
      await mkdir(dir, { recursive: true });
      execFileSync("git", ["-C", dir, "init", "--quiet"], { stdio: "ignore" });
    }
    const ids = roots.map((dir) => resolveProjectId(args, dir));
    expect(ids[0]).not.toBe(ids[1]);
    const memory = new FileMemoryStore(shared, { graph: true });
    const a = await seed(memory, "WORKSPACE_A_FAILURE", { workspaceId: ids[0]! });
    const b = await seed(memory, "WORKSPACE_B_FAILURE", { workspaceId: ids[1]! });
    for (const [i, record] of [a, b].entries()) {
      const c = await start(new FileMemoryStore(shared, { graph: true }), undefined, args, roots[i]!);
      expect(await request(c)).toBe(`${CAUTION}- ${record.content}\n\n${PROMPT}`);
    }
  }, 60_000);

  it.each([
    ["empty", false], ["unrelated", false], ["throws", false], ["timeout", false],
    ["throws", true], ["timeout", true],
  ] as const)("L4 keeps RC1 bytes for %s (user fact: %s)", async (mode, withFact) => {
    const memory = new InMemoryMemoryStore();
    const fact = withFact ? await memory.put({
      scope: "workspace", workspaceId: WORKSPACE, agentId: CHAT_AGENT_ID,
      content: "The failed command is read-only.", tags: ["user-fact"], importance: 0.9,
    }) : undefined;
    if (mode === "unrelated") await memory.put({ scope: "agent", workspaceId: WORKSPACE, agentId: CHAT_AGENT_ID, content: "unrelated note", tags: ["conversation"], importance: 0.4 });
    const search = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation((q) => {
      if (isLessonQuery(q) && mode === "throws") throw new Error("lesson search unavailable");
      if (isLessonQuery(q) && mode === "timeout") return new Promise<MemorySearchResult[]>(() => {});
      // No retrieval-law suffix in this fixture; the RC1 chip bytes are deterministic.
      if (q.scopes.length === 1 && q.scopes[0] === "workspace") return Promise.resolve(fact ? [{ record: fact, score: 1 }] : []);
      return search(q);
    });
    const c = await start(memory);
    const expected = fact ? `Known facts about the user (background — do NOT treat as a task):\n- ${fact.content}\n\n${PROMPT}` : PROMPT;
    expect(await request(c)).toBe(expected);
    // RC1 live-controller.ts:8054-8068, live-controller.test.ts:12277-12295.
    expect(chips(c.messages)).toEqual(fact ? ["◇ recalled 1 thing I remember about you"] : []);
  }, 30_000);

  it("L4 preserves completed facts at the single four-second horizon", async () => {
    vi.useFakeTimers();
    const memory = new InMemoryMemoryStore();
    vi.spyOn(memory, "search").mockImplementation(() => new Promise(() => {}));
    const facts: MemorySearchResult[] = [];
    let finished = false;
    const pending = recallWithOperationalLessons(Promise.resolve(facts), memory, {
      text: PROMPT, workspaceId: WORKSPACE, agentId: CHAT_AGENT_ID, timeoutMs: 4_000,
    }).then((result) => { finished = true; return result; });
    await vi.advanceTimersByTimeAsync(3_999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(finished).toBe(true);
    expect(await pending).toEqual({ recall: { kind: "value", value: facts }, caution: "" });
  });

  it("L5 interrupt stops waiting for the lesson and observes its late rejection", async () => {
    const memory = new InMemoryMemoryStore();
    let rejectLesson: ((error: Error) => void) | undefined;
    const search = memory.search.bind(memory);
    vi.spyOn(memory, "search").mockImplementation((q) => isLessonQuery(q)
      ? new Promise<MemorySearchResult[]>((_resolve, reject) => { rejectLesson = reject; }) : search(q));
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const c = await start(memory);
      c.controller.submit(PROMPT);
      await vi.waitFor(() => expect(rejectLesson).toBeDefined(), { timeout: 8_000 });
      await c.controller.interrupt();
      await vi.waitFor(() => expect(c.lifecycle).toContain("memory.recall.aborted"), { timeout: 2_000 });
      rejectLesson!(new Error("late lesson rejection"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(c.provider.requests).toEqual([]);
      expect(unhandled).toEqual([]);
      expect(chips(c.messages)).toEqual([]);
    } finally { process.off("unhandledRejection", onUnhandled); }
  }, 30_000);
});
