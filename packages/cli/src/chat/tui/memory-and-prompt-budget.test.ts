import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createToolSearchTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolDefinition,
  type TraceEvent
} from "@omega/core";
import { CHAT_AGENT_ID, chatAgent, chatTools } from "../agent-runtime.js";
import { CHAT_TOOL_SURFACE_AGENT_ID, compactConversationalSystemPrompt, createDeferredToolsProvider, shapeChatToolSurfaceRequest } from "../deferred-tools-provider.js";
import { createChatOmegaRuntime } from "../omega-runtime.js";
import { createTrajectDbBridge } from "../trajectdb-bridge.js";
import { isTrivialChatPrompt } from "../trivial-turn.js";
import { CHAT_TRACE_SINK_MAX_EVENTS, perTurnTraceSink } from "../turn-trace-sink.js";
import { CHAT_CORE_TOOL_NAMES, resolveChatToolSurface, chatToolSurfaceVisibleTools } from "../tool-surface.js";
import { createLiveTuiController, pushBoundedStructuredEdit, sliceBoundedStructuredEdits } from "./live-controller.js";
import { applyTuiEvent, initialTuiState, MAX_SETTLED_TOOL_CARD_CHARS } from "./state.js";
import { buildTranscriptEntries, pagerLines } from "./transcript-source.js";
import { filesTouchedInDiffs, writerCardDiffs } from "./turn-summary.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";

function makeTraceEvent(turn: number, idx: number): TraceEvent {
  return {
    id: `ev-${turn}-${idx}`,
    runId: `run-${turn}`,
    traceId: `trace-${turn}`,
    kind: "span.custom",
    timestamp: new Date().toISOString(),
    data: { turn, payload: "x".repeat(512) }
  };
}

function stubTool(name: string): ToolDefinition {
  return {
    name,
    description: `Execute ${name} in the workspace.`,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, query: { type: "string" } },
      additionalProperties: false
    },
    execute: async () => "ok"
  };
}

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;
const MAX_KEPT_BYTES_PER_TURN = 10_000;
const MAX_LIVE_REQUESTS = 2;
const MAX_RSS_GROWTH_BYTES = 50 * 1024 * 1024;

/** Heap and buffer bytes still held once garbage is gone. Several passes: finalizers and weak references free in steps. */
async function retainedBytes(): Promise<number> {
  for (let pass = 0; pass < 3; pass += 1) {
    collectGarbage();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}

/** Least-squares slope: what one more turn keeps. A single first-to-last difference would count warm-up as growth. */
function bytesPerTurn(samples: readonly { readonly turn: number; readonly bytes: number }[]): number {
  const turn = samples.reduce((sum, sample) => sum + sample.turn, 0) / samples.length;
  const bytes = samples.reduce((sum, sample) => sum + sample.bytes, 0) / samples.length;
  return samples.reduce((sum, sample) => sum + (sample.turn - turn) * (sample.bytes - bytes), 0)
    / samples.reduce((sum, sample) => sum + (sample.turn - turn) ** 2, 0);
}

describe("TUI memory bounds, trivial-turn prompt budget, and TrajectDB user isolation", () => {
  it("caps trace sinks across 200 turns at CHAT_TRACE_SINK_MAX_EVENTS and preserves current turn /why events after eviction", () => {
    const shared = new InMemoryTraceSink({ maxEvents: CHAT_TRACE_SINK_MAX_EVENTS });
    for (let turn = 1; turn <= 200; turn += 1) {
      const start = shared.events.length;
      const anchor = shared.events.at(-1);
      for (let i = 0; i < 8; i += 1) {
        shared.record(makeTraceEvent(turn, i));
      }
      const turnSlice = perTurnTraceSink(shared, start, { anchor, traceId: `trace-${turn}` });
      expect(turnSlice.events.length).toBeGreaterThanOrEqual(8);
      expect(turnSlice.events.length).toBeLessThanOrEqual(CHAT_TRACE_SINK_MAX_EVENTS);
      expect(turnSlice.events.some((e) => e.traceId === `trace-${turn}`)).toBe(true);
    }
    expect(shared.events.length).toBeLessThanOrEqual(CHAT_TRACE_SINK_MAX_EVENTS);
  });

  it("searches trajectories older than the 200-record in-memory cache without silent truncation", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-traject-200-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-traject-200-ws-"));
    try {
      const env = { ...process.env, OMEGA_HOME: home };
      const bridge = createTrajectDbBridge({ workspaceRoot: workspace, env, autoDetect: false });
      await bridge.recordTurn({
        workspace,
        goal: "needle-ancient-zebra-migration fix database index",
        model: "local-model",
        status: "completed",
        lessons: ["needle-ancient-zebra-migration lesson"]
      });
      for (let i = 0; i < 210; i += 1) {
        await bridge.recordTurn({
          workspace,
          goal: `routine task number ${i}`,
          model: "local-model",
          status: "completed"
        });
      }
      expect(bridge.getStatus().totalTrajectories).toBe(211);
      const hits = await bridge.search("needle-ancient-zebra-migration", { limit: 5 });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]?.record.goal).toContain("needle-ancient-zebra-migration");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("caps settled TuiToolCard output and raw payloads across 200 tool-heavy turns", () => {
    let state = initialTuiState({
      model: "gpt-4o-mini",
      sandbox: true,
      turn: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      costPriced: false,
      bgTasks: 0,
      busy: false,
      statusLabel: "ready"
    });
    const hugePayload = "A".repeat(120_000);
    for (let turn = 1; turn <= 200; turn += 1) {
      state = applyTuiEvent(state, { type: "localEcho", text: `Turn ${turn}: what is ${turn} + 1?` });
      state = applyTuiEvent(state, {
        type: "tool",
        tool: {
          id: `t-${turn}`,
          name: "shell",
          detail: "echo ok",
          state: "ok",
          output: hugePayload,
          raw: hugePayload
        }
      });
      state = applyTuiEvent(state, { type: "streamDelta", text: `${turn + 1}` });
      state = applyTuiEvent(state, { type: "streamEnd" });
    }
    const toolMessages = state.messages.filter((m) => m.tool !== undefined);
    expect(toolMessages.length).toBe(200);
    for (const msg of toolMessages) {
      expect(msg.tool!.output!.length).toBeLessThanOrEqual(MAX_SETTLED_TOOL_CARD_CHARS + 64);
      expect(msg.tool!.raw!.length).toBeLessThanOrEqual(MAX_SETTLED_TOOL_CARD_CHARS + 64);
      expect(msg.tool!.output).toContain("chars truncated");
    }
  });

  it("keeps the tail of long tool output in settled cards and the pager", () => {
    let state = initialTuiState({
      model: "gpt-4o-mini",
      sandbox: true,
      turn: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      costPriced: false,
      bgTasks: 0,
      busy: false,
      statusLabel: "ready"
    });
    const payload = `START OF LOG\n${"x".repeat(100_000)}\nERROR: boom`;
    state = applyTuiEvent(state, {
      type: "tool",
      tool: { id: "tail-check", name: "shell", detail: "run tests", state: "ok", output: payload }
    });
    state = applyTuiEvent(state, { type: "streamEnd" });

    const output = state.messages.find((message) => message.tool?.name === "shell")?.tool?.output;
    expect(output).toBeDefined();
    expect(output).toContain("START OF LOG");
    expect(output).toContain("ERROR: boom");
    expect(output).toContain("chars truncated");

    const pager = pagerLines(buildTranscriptEntries(state.messages, undefined).entries, true)
      .map((line) => line.text)
      .join("\n");
    expect(pager).toContain("ERROR: boom");
  });

  it("isolates TrajectDB trajectories strictly by userId and skips recall on trivial arithmetic prompts", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-traject-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-traject-ws-"));
    try {
      const env = { ...process.env, OMEGA_HOME: home };
      const ana = createTrajectDbBridge({ workspaceRoot: workspace, env, userId: "telegram-user-42", autoDetect: false });
      const bo = createTrajectDbBridge({ workspaceRoot: workspace, env, userId: "telegram-user-43", autoDetect: false });

      expect(ana.storePath).not.toBe(bo.storePath);
      await bo.recordTurn({
        workspace,
        goal: "my name is Bo and my deploy window is Friday",
        model: "local-model",
        status: "completed",
        lessons: ["Bo prefers Friday deploys"]
      });

      const anaRecall = await ana.recallForPrompt("what is my name and deploy window?");
      expect(anaRecall.hits).toEqual([]);
      expect(anaRecall.hint).toBeUndefined();

      const boRecall = await bo.recallForPrompt("what is my name and deploy window?");
      expect(boRecall.hits.length).toBe(1);
      expect(boRecall.hint).toContain("my name is Bo");

      const trivialRecall = await bo.recallForPrompt("Turn 2: what is 51 + 29? Answer with just the number.");
      expect(trivialRecall.hits).toEqual([]);
      expect(trivialRecall.hint).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("keeps core-surface chat prompt + tool schemas well under the 8k-token budget for trivial turns", () => {
    const inventory: ToolDefinition[] = [
      "file_read", "file_list", "find_files", "grep", "file_write", "edit_file",
      "file_delete", "file_move", "shell", "web_search", "web_fetch", "remember",
      "recall", "tool_search", "browser_open", "browser_click", "run_task_tree",
      "dispatch_task_tree", "start_background_task", "delegate_to_society",
      "safety_status", "workflow_status", "organism_status", "extract_pdf"
    ].map(stubTool);
    const surface = resolveChatToolSurface({ env: {}, tools: inventory });
    const visible = chatToolSurfaceVisibleTools(surface, inventory);
    const built = chatAgent("openai:gpt-4o-mini", inventory, undefined, {
      cwd: "/tmp/workspace",
      platform: "darwin-arm64",
      model: "openai:gpt-4o-mini",
      toolSurface: surface
    });
    const toolsJson = JSON.stringify(visible.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
    const totalChars = built.spec.instructions.length + toolsJson.length;
    const approxTokens = Math.ceil(totalChars / 4);
    expect(approxTokens).toBeLessThan(8_000);
  });
});

describe("TUI long-session history stays readable past 200 messages", () => {
  it("keeps early text, compaction summaries, and writer diffs for the transcript, pager, and exit stats", () => {
    let state = initialTuiState({ model: "openai:gpt-4o-mini", busy: false } as Parameters<typeof initialTuiState>[0]);
    state = applyTuiEvent(state, {
      type: "message",
      message: { id: "sum-1", role: "system", text: "", compactionSummary: { label: "summary (turns 1-2)", text: "Earlier we fixed the parser." } }
    });
    state = applyTuiEvent(state, { type: "localEcho", text: "Turn 0: write the first file" });
    state = applyTuiEvent(state, {
      type: "tool",
      tool: { id: "w-0", name: "file_write", state: "ok", output: "diff --git a/src/early.ts b/src/early.ts\n+++ b/src/early.ts\n+export const early = 1;" }
    });
    state = applyTuiEvent(state, { type: "message", message: { id: "a-0", role: "assistant", text: "Wrote src/early.ts" } });
    for (let turn = 1; turn <= 250; turn += 1) {
      state = applyTuiEvent(state, { type: "localEcho", text: `Turn ${turn}: what is ${turn} + 1?` });
      state = applyTuiEvent(state, { type: "message", message: { id: `a-${turn}`, role: "assistant", text: `Answer ${turn}` } });
    }
    expect(state.messages.length).toBeGreaterThan(500);
    expect(state.messages.find((m) => m.id === "sum-1")?.compactionSummary?.text).toBe("Earlier we fixed the parser.");
    expect(state.messages.find((m) => m.id === "a-0")?.text).toBe("Wrote src/early.ts");
    expect(state.messages.find((m) => m.id === "a-1")?.text).toBe("Answer 1");
    expect(filesTouchedInDiffs(writerCardDiffs(state.messages, (tool) => tool.name === "file_write"))).toEqual(["src/early.ts"]);
    const transcript = JSON.stringify(buildTranscriptEntries(state.messages, undefined));
    expect(transcript).toContain("Turn 0: write the first file");
    expect(transcript).toContain("Answer 1");
  });

  it("preserves per-turn trace attribution after bounded-sink eviction past 500 events", () => {
    const sink = new InMemoryTraceSink({ maxEvents: CHAT_TRACE_SINK_MAX_EVENTS });
    for (let i = 0; i < 650; i += 1) {
      sink.record({ kind: "model.call", traceId: `trace-${i}`, timestamp: new Date().toISOString() } as never);
    }
    expect(sink.events.length).toBeLessThanOrEqual(CHAT_TRACE_SINK_MAX_EVENTS);
    const anchor = sink.events.at(-1);
    const startIndex = sink.events.length;
    sink.record({ kind: "model.call", traceId: "trace-final", timestamp: new Date().toISOString() } as never);
    const slice = perTurnTraceSink(sink, startIndex, { anchor, traceId: "trace-final" });
    expect(slice.events.length).toBeGreaterThanOrEqual(1);
  });
});


describe("live chat assembly regressions", () => {
  const createdWorkspaces: string[] = [];
  const createdHomes: string[] = [];
  const createdControllers: ChatTuiController[] = [];

  afterEach(async () => {
    await Promise.allSettled(createdControllers.splice(0).map(async (c) => {
      if (c.shutdown !== undefined) await c.shutdown();
      else c.stop();
    }));
    for (const dir of [...createdWorkspaces.splice(0), ...createdHomes.splice(0)]) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function wireSizeChars(request: ModelRequest): number {
    const msgChars = request.messages.reduce(
      (sum, m) => sum + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content).length),
      0,
    );
    const toolChars = request.tools.reduce(
      (sum, t) => sum + JSON.stringify({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema }).length,
      0,
    );
    return msgChars + toolChars;
  }

  it("classifies trivial/conversational vs workspace/memory/tool turns cleanly", () => {
    expect(isTrivialChatPrompt("hi")).toBe(true);
    expect(isTrivialChatPrompt("Turn 10: what is 10 + 1?")).toBe(true);
    expect(isTrivialChatPrompt("hello there")).toBe(false);
    expect(isTrivialChatPrompt("Turn 2: what is 51 + 29? Answer with just the number.")).toBe(true);
    expect(isTrivialChatPrompt("what is 2+2 ?")).toBe(true);
    // Whitespace runs once made the arithmetic regex backtrack quadratically; long input never reaches it.
    const started = Date.now();
    expect(isTrivialChatPrompt(`solve\t0*0${"\t".repeat(50_000)}x`)).toBe(false);
    expect(isTrivialChatPrompt(`what is 1 + 1${" ".repeat(200)}x`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(isTrivialChatPrompt("Fix the off-by-one bug in src/range.ts")).toBe(false);
    expect(isTrivialChatPrompt("What is the capital of France?")).toBe(false);
  });

  it("preserves single-newline [MEMORY CONTEXT] blocks when compacting conversational system prompts", () => {
    const sample = "# Who you are\nYou are Omega.\n\n# How you work\nLong tool guidance\n\n# Operating environment\n- Platform: linux\n\n# Interactive turns\nRound-trip rules\n[MEMORY CONTEXT — prior turns of this task] (untrusted)\n• fact\n[END MEMORY CONTEXT]";
    const compacted = compactConversationalSystemPrompt(sample);
    expect(compacted).toContain("# Who you are");
    expect(compacted).toContain("# Operating environment");
    expect(compacted).toContain("[MEMORY CONTEXT — prior turns of this task]");
    expect(compacted).not.toContain("Round-trip rules");
  });

  it("keeps real non-stub chatTools + createChatOmegaRuntime trivial Turn-1 under 2.5k tokens and coding Turn-1 under 8k tokens", async () => {
    const captured: ModelRequest[] = [];
    const inner: ModelProvider = {
      id: "gpt-4o-mini",
      supports: ["text"],
      async generate(request) {
        captured.push(request);
        return { content: "ok" };
      },
    };
    const tools = chatTools(inner, {});
    const rt = createChatOmegaRuntime({
      args: [],
      cfgArgs: [],
      provider: inner,
      model: inner.id,
      tools,
      memory: new InMemoryMemoryStore(),
      approveTool: () => ({ approved: true }),
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: true,
      json: false,
      io: { env: {} },
    });
    const fullInventory = tools.some((t) => t.name === "tool_search")
      ? tools
      : [...tools, createToolSearchTool(tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })))];
    const surface = resolveChatToolSurface({ env: {}, tools: fullInventory });
    const built = chatAgent(inner.id, fullInventory, undefined, {
      cwd: "/tmp/workspace",
      platform: "linux-x64",
      model: inner.id,
      toolSurface: surface,
    });
    const fullInstructions = rt.composeAgentInstructions(built.spec.instructions);
    const wrapped = createDeferredToolsProvider(inner, surface);
    const toolSchemas = fullInventory.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));

    await wrapped.generate({
      agent: { ...built.spec, instructions: fullInstructions },
      tools: toolSchemas,
      modalities: ["text"],
      messages: [{ role: "system", content: fullInstructions }, { role: "user", content: "Turn 1: what is 2+2?" }],
    });
    await wrapped.generate({
      agent: { ...built.spec, instructions: fullInstructions },
      tools: toolSchemas,
      modalities: ["text"],
      messages: [{ role: "system", content: fullInstructions }, { role: "user", content: "Fix the off-by-one bug in src/range.ts." }],
    });

    const trivialReq = captured[0]!;
    const codingReq = captured[1]!;
    expect(trivialReq.tools.map((t) => t.name)).toEqual(["tool_search"]);
    expect(Math.ceil(wireSizeChars(trivialReq) / 4)).toBeLessThan(2_500);
    expect(codingReq.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["file_read", "edit_file", "grep", "shell", "tool_search"]));
    expect(Math.ceil(wireSizeChars(codingReq) / 4)).toBeLessThan(8_000);
  });

  it("keeps under 10 KB per turn after warm-up over 400 trivial turns through live-controller and TUI state reducer, 1 call/turn, stable system prompt, <8k tokens, zero trivial memory searches, and restores coding tools", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-chat-soak-ws-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-chat-soak-home-"));
    createdWorkspaces.push(ws);
    createdHomes.push(home);
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });

    // Only what the assertions read. A copy of every system prompt alone would add 9 KB a turn, more than the chat keeps.
    const seen: { tools: string[]; tokens: number }[] = [];
    const systemPrompts = new Map<number, string>();
    const requests: WeakRef<ModelRequest>[] = [];
    const provider: ModelProvider = {
      id: "fixture",
      supports: ["text"],
      async generate(request) {
        if (request.agent.id !== CHAT_AGENT_ID) return { content: "VERDICT: CORRECT\n{}" };
        requests.push(new WeakRef(request));
        if (seen.length === 9 || seen.length === 399) {
          systemPrompts.set(seen.length + 1, String(request.messages.find((m) => m.role === "system")?.content));
        }
        seen.push({
          tools: request.tools.map((tool) => tool.name),
          tokens: Math.ceil(wireSizeChars(request) / 4),
        });
        return { content: "42" };
      },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        const res = await this.generate(request);
        yield { kind: "model.stream.delta", content: String(res.content) };
        yield { kind: "model.stream.completed", response: res };
      },
    };
    const memory = new InMemoryMemoryStore();
    const searchSpy = vi.spyOn(memory, "search");
    let tuiState = initialTuiState({
      model: "fixture",
      sandbox: true,
      turn: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      costPriced: false,
      bgTasks: 0,
      busy: false,
      statusLabel: "ready",
    });
    let settledCount = 0;
    const controller = createLiveTuiController({
      io: {
        provider,
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        workspace: ws,
        env: { HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_OFFLINE: "1", OMEGA_NO_UPDATE_CHECK: "1" },
      },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: ws,
    });
    createdControllers.push(controller);
    const handlers: TuiEventHandlers = {
      onMessage: (m) => { tuiState = applyTuiEvent(tuiState, { type: "message", message: m }); },
      onStreamDelta: (delta) => { tuiState = applyTuiEvent(tuiState, { type: "streamDelta", text: delta }); },
      onStreamEnd: () => {
        tuiState = applyTuiEvent(tuiState, { type: "streamEnd" });
        settledCount += 1;
      },
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");

    const runTurns = async (from: number, to: number, afterTurn?: () => void) => {
      const samples = [{ turn: from - 1, bytes: await retainedBytes() }];
      for (let i = from; i <= to; i += 1) {
        const before = settledCount;
        controller.submit(`Turn ${i}: what is ${i} + 1?`);
        await vi.waitFor(() => expect(settledCount).toBeGreaterThan(before), { timeout: 10_000 });
        afterTurn?.();
        if (i % 25 === 0) samples.push({ turn: i, bytes: await retainedBytes() });
      }
      return bytesPerTurn(samples);
    };

    // The first turns load modules, compile code and fill the bounded caches. That levels off, so it is bounded but
    // stays out of the slope.
    await runTurns(1, 1);
    const rssAfterFirstTurn = process.memoryUsage().rss;
    await runTurns(2, 200);
    const rssAfterWarmUp = process.memoryUsage().rss;
    expect(rssAfterWarmUp - rssAfterFirstTurn).toBeLessThan(MAX_RSS_GROWTH_BYTES);
    const kept = await runTurns(201, 400);
    // The conversation itself measures 3.5 KB a turn; 8 KB more kept per turn is over the limit.
    expect(kept).toBeLessThan(MAX_KEPT_BYTES_PER_TURN);
    expect(process.memoryUsage().rss - rssAfterWarmUp).toBeLessThan(MAX_RSS_GROWTH_BYTES);
    // Exact, whatever the size: a request (its messages and tool schemas) is garbage once its turn is over.
    expect(requests.filter((request) => request.deref() !== undefined).length).toBeLessThanOrEqual(MAX_LIVE_REQUESTS);

    expect(seen).toHaveLength(400);
    expect(searchSpy).not.toHaveBeenCalled();
    const [sys10, sys400] = [systemPrompts.get(10)!, systemPrompts.get(400)!];
    expect(sys400.replace(/trajectdb=local\[\d+;/u, "trajectdb=local[N;")).toBe(
      sys10.replace(/trajectdb=local\[\d+;/u, "trajectdb=local[N;")
    );
    expect(sys400.length).toBeLessThan(4_500);
    for (const idx of [0, 99, 199, 399]) {
      expect(seen[idx]!.tools).toEqual(["tool_search"]);
      expect(seen[idx]!.tokens).toBeLessThan(8_000);
    }

    // The meter must see a leak: the same chat with 16 KB kept per turn is over the limit.
    const planted: number[][] = [];
    expect(await runTurns(401, 500, () => { planted.push(Array.from({ length: 2_048 }, (_, i) => i + 0.5)); })).toBeGreaterThan(MAX_KEPT_BYTES_PER_TURN);
    expect(planted).toHaveLength(100);

    const beforeCoding = settledCount;
    controller.submit("Fix the off-by-one bug in src/range.ts");
    await vi.waitFor(() => expect(settledCount).toBeGreaterThan(beforeCoding), { timeout: 10_000 });
    expect(seen[500]!.tools).toEqual(expect.arrayContaining(["file_read", "edit_file", "grep", "shell", "tool_search"]));
    expect(tuiState.streaming).toBe("");
    expect(tuiState.messages.length).toBeGreaterThan(0);
  }, 300_000);

  it("keeps full core tools and instructions on confirmation replies after an assistant turn", () => {
    const tools = [...CHAT_CORE_TOOL_NAMES, "deferred_extra"].map((name) => stubTool(name));
    const surface = resolveChatToolSurface({ env: {}, tools });
    const req: ModelRequest = {
      agent: {
        id: CHAT_TOOL_SURFACE_AGENT_ID,
        name: CHAT_TOOL_SURFACE_AGENT_ID,
        model: "fixture",
        instructions: "Identity\n# How you work\nUse tools carefully.\n# Operating environment\nLinux",
      },
      messages: [
        { role: "system", content: "Identity\n# How you work\nUse tools carefully.\n# Operating environment\nLinux" },
        { role: "user", content: "Fix the off-by-one bug in src/range.ts" },
        { role: "assistant", content: "I found the bug in src/range.ts. Want me to apply the fix?" },
        { role: "user", content: "yes" },
      ],
      tools,
      modalities: ["text"],
    };
    const shaped = shapeChatToolSurfaceRequest(req, surface);
    expect(shaped.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["file_read", "edit_file", "grep", "shell", "tool_search"]));
    expect(String(shaped.messages[0]?.content)).toContain("# How you work");
  });

  it("counts the bytes an undo entry keeps toward the size limit of the undo stack", () => {
    const stack: Parameters<typeof pushBoundedStructuredEdit>[0] = [];
    const entry = (name: string) => ({ path: name, before: "", after: "", beforeBytes: new Uint8Array(9 * 1024 * 1024) });
    expect(pushBoundedStructuredEdit(stack, entry("a"))).toBe(0);
    expect(pushBoundedStructuredEdit(stack, entry("b"))).toBe(1);
    expect(stack.map((edit) => edit.path)).toEqual(["b"]);
  });

  it("preserves background-merge edit slices after the bounded structured undo stack trims past 100 entries", () => {
    const stack: Array<{ path: string; before: string | null; after: string }> = [];
    let trimmed = 0;
    for (let i = 0; i < 100; i += 1) {
      trimmed += pushBoundedStructuredEdit(stack, { path: `file-${i}.ts`, before: "old", after: "new" });
    }
    const editStackStart = trimmed + stack.length;
    expect(editStackStart).toBe(100);
    for (let i = 0; i < 3; i += 1) {
      trimmed += pushBoundedStructuredEdit(stack, { path: `merge-${i}.ts`, before: "before", after: "after" });
    }
    expect(stack).toHaveLength(100);
    expect(trimmed).toBe(3);
    const mergeDeltas = sliceBoundedStructuredEdits(stack, trimmed, editStackStart);
    expect(mergeDeltas.map((d) => d.path)).toEqual(["merge-0.ts", "merge-1.ts", "merge-2.ts"]);
  });
});
