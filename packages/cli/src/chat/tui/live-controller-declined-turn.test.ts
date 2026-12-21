import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { tuiTurnQueueOf } from "./turn-queue.js";
import type { ChatTuiController, TuiApprovalDecision, TuiApprovalRequest, TuiEventHandlers, TuiStatus, TuiTool } from "./types.js";

/**
 * GATE-CT-018 · "ask again" through the REAL live controller. Release persona simulation
 * (multi-turn-refine): the user declined one write of pal.test.js, then in a NEW message asked for
 * exactly that file — and the shell route was refused ("you already declined a write to this path in
 * this conversation") although the decline card said "Ask again to bring the prompt back". A decline
 * now binds the rest of its turn; the operator's next message makes the next attempt PROMPT again.
 */

const SKEPTIC_AGENT_IDS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
};
const SHELL_WRITE = "echo hi > pal.test.js";

/** The messages of the CURRENT turn: everything after the last user message. */
function currentTurn(messages: readonly Message[]): { readonly user: string; readonly toolIds: ReadonlySet<string> } {
  let last = -1;
  messages.forEach((message, index) => { if (message.role === "user") last = index; });
  const user = last >= 0 ? String(messages[last]!.content) : "";
  const toolIds = new Set(messages.slice(last + 1).flatMap((message) => message.role === "tool" && message.toolCallId !== undefined ? [message.toolCallId] : []));
  return { user, toolIds };
}

/**
 * Turn "one": a file_write of pal.test.js, then the same bytes through the shell, then an answer.
 * Turn "two": the shell write again, then an answer.
 */
class TwoTurnProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;

  private respond(request: ModelRequest): ModelResponse {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
    const turn = currentTurn(request.messages);
    if (turn.user.includes("turn one")) {
      if (!turn.toolIds.has("w1")) return { content: "", toolCalls: [{ id: "w1", name: "file_write", arguments: { path: "pal.test.js", content: "hi\n" } }] };
      if (!turn.toolIds.has("s1")) return { content: "", toolCalls: [{ id: "s1", name: "shell", arguments: { command: SHELL_WRITE } }] };
      return { content: "turn one answered." };
    }
    if (!turn.toolIds.has("s2")) return { content: "", toolCalls: [{ id: "s2", name: "shell", arguments: { command: SHELL_WRITE } }] };
    return { content: "turn two answered." };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("live controller — a declined write binds its turn, and the next message asks again", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (ws !== undefined) {
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      ws = undefined;
    }
  });

  it("same turn: the shell route is refused with no card; next user turn: the same write prompts again", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-declined-turn-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const approvals: TuiApprovalRequest[] = [];
    const tools = new Map<string, TuiTool>();
    const settled: number[] = [];
    const answers = new Map<string, TuiApprovalDecision>([["write pal.test.js", "deny"], [SHELL_WRITE, "once"]]);
    const live = createLiveTuiController({
      io: { provider: new TwoTurnProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    const events: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: (tool) => { tools.set(tool.id, tool); },
      onThinking: () => {},
      onStatus: (next: Partial<TuiStatus>) => { if (next.busy === false && next.settledTurn === true) settled.push(Date.now()); },
      onApproval: (request) => {
        approvals.push(request);
        live.resolveApproval(request.id, answers.get(request.command) ?? "deny");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {}
    };
    await live.start(events);
    live.setWorkflowMode?.("direct");

    live.submit("turn one: write pal.test.js");
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
    // One card (the file write, declined). The shell retry in the same turn was refused ABOVE the gate.
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js"]);
    const refused = [...tools.values()].find((tool) => tool.id === "s1" || (tool.name === "shell" && tool.state !== "running"));
    expect(refused?.output ?? "").toContain("[TUI-TOOL-005]");
    expect(refused?.output ?? "").toContain("earlier in this turn");

    live.submit("turn two: please create pal.test.js after all");
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(2), { timeout: 20_000 });
    // The operator's new message re-opened the path: the shell write ASKED (and was approved).
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js", SHELL_WRITE]);
    expect(await readFile(path.join(ws, "pal.test.js"), "utf8")).toBe("hi\n");
  }, 45_000);

  // Review of 56198a2a2 (minor): a scheduled task's prompt runs as a turn through the same `submit`, and
  // it used to lift every decline — but the host started that turn (a model can schedule a prompt), so
  // it is not the operator asking again. The decline still binds; only the operator's message lifts it.
  it("a scheduled task's turn does not lift the decline: the shell write is still refused with no card", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-declined-turn-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const approvals: TuiApprovalRequest[] = [];
    const tools = new Map<string, TuiTool>();
    const settled: number[] = [];
    const answers = new Map<string, TuiApprovalDecision>([["write pal.test.js", "deny"], [SHELL_WRITE, "once"]]);
    const live = createLiveTuiController({
      io: { provider: new TwoTurnProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    const events: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: (tool) => { tools.set(tool.id, tool); },
      onThinking: () => {},
      onStatus: (next: Partial<TuiStatus>) => { if (next.busy === false && next.settledTurn === true) settled.push(Date.now()); },
      onApproval: (request) => {
        approvals.push(request);
        live.resolveApproval(request.id, answers.get(request.command) ?? "deny");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {}
    };
    await live.start(events);
    live.setWorkflowMode?.("direct");
    // What the App does with a fired schedule (App.tsx onScheduledFire): run its prompt as a turn.
    live.onScheduledFire?.((prompt) => { live.submit(prompt); });

    live.submit("turn one: write pal.test.js");
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js"]);

    await live.scheduleTask!({ prompt: "turn two (scheduled): create pal.test.js", trigger: { kind: "event", event: "later" } });
    live.fireSchedulerEvent!("later");
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(2), { timeout: 20_000 });
    // Still ONE card: the scheduled turn's shell write was refused above the gate, as in turn one.
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js"]);
    const refused = tools.get("s2");
    expect(refused?.output ?? "").toContain("[TUI-TOOL-005]");
    await expect(readFile(path.join(ws, "pal.test.js"), "utf8")).rejects.toThrow();
  }, 45_000);

  // A fire that waited in the queue behind a busy turn is part of its task: cancelling the task takes
  // it out, and the same words typed later by the operator are the operator's turn again.
  it("cancelling a schedule drops its queued fire, and the operator's same text still lifts the decline", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-declined-turn-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const approvals: TuiApprovalRequest[] = [];
    const settled: number[] = [];
    const answers = new Map<string, TuiApprovalDecision>([["write pal.test.js", "deny"], [SHELL_WRITE, "once"]]);
    const live = createLiveTuiController({
      io: { provider: new TwoTurnProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    const events: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next: Partial<TuiStatus>) => { if (next.busy === false && next.settledTurn === true) settled.push(Date.now()); },
      onApproval: (request) => {
        approvals.push(request);
        live.resolveApproval(request.id, answers.get(request.command) ?? "deny");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {}
    };
    await live.start(events);
    live.setWorkflowMode?.("direct");
    const turnQueue = tuiTurnQueueOf(live)!;
    // What the App does with a fire that lands while a turn is busy: queue it, tagged with its task.
    live.onScheduledFire?.((prompt, _origin, taskId) => { turnQueue.add(prompt, undefined, { scheduledTaskId: taskId }); });

    live.submit("turn one: write pal.test.js");
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js"]);

    const text = "turn two: please create pal.test.js after all";
    const task = await live.scheduleTask!({ prompt: text, trigger: { kind: "event", event: "later" } });
    live.fireSchedulerEvent!("later");
    expect(turnQueue.snapshot().items.map((item) => item.input)).toEqual([text]);

    expect(live.cancelScheduledTask!(task.id)).toBe(true);
    expect(turnQueue.size()).toBe(0);

    live.submit(text);
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(2), { timeout: 20_000 });
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js", SHELL_WRITE]);
    expect(await readFile(path.join(ws, "pal.test.js"), "utf8")).toBe("hi\n");
  }, 45_000);

  // A recurring fire that lands while its prompt is still queued is coalesced into that copy (App.tsx
  // onScheduledFire returns false). Only one scheduled turn then runs, so only one may be counted:
  // the operator typing the same words afterwards is the operator's turn and lifts the decline.
  it("a fire coalesced into its queued copy is not counted as a second scheduled turn", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-declined-turn-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    const approvals: TuiApprovalRequest[] = [];
    const settled: number[] = [];
    const answers = new Map<string, TuiApprovalDecision>([["write pal.test.js", "deny"], [SHELL_WRITE, "once"]]);
    const live = createLiveTuiController({
      io: { provider: new TwoTurnProvider(), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    const events: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next: Partial<TuiStatus>) => { if (next.busy === false && next.settledTurn === true) settled.push(Date.now()); },
      onApproval: (request) => {
        approvals.push(request);
        live.resolveApproval(request.id, answers.get(request.command) ?? "deny");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {}
    };
    await live.start(events);
    live.setWorkflowMode?.("direct");
    const turnQueue = tuiTurnQueueOf(live)!;
    // What the App does with a fire while busy: one queued copy per prompt; a repeat fire is coalesced.
    live.onScheduledFire?.((prompt, _origin, taskId) => {
      if (turnQueue.mergeScheduled(prompt, taskId)) return false;
      return turnQueue.add(prompt, undefined, { scheduledTaskId: taskId }).accepted;
    });

    live.submit("turn one: write pal.test.js");
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(1), { timeout: 20_000 });
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js"]);

    const text = "turn two: please create pal.test.js after all";
    // Two fires of one prompt while it waits (here two tasks on one event; a short recurring schedule alike).
    const first = await live.scheduleTask!({ prompt: text, trigger: { kind: "event", event: "later" } });
    await live.scheduleTask!({ prompt: text, trigger: { kind: "event", event: "later" } });
    expect(live.fireSchedulerEvent!("later")).toHaveLength(2);
    expect(turnQueue.snapshot().items.map((item) => item.input)).toEqual([text]);
    // Cancelling one of the two tasks leaves the copy queued for the other, still a scheduled turn.
    live.cancelScheduledTask!(first.id);
    expect(turnQueue.snapshot().items.map((item) => item.input)).toEqual([text]);

    // The queue drains its one copy: a scheduled turn, so its write is refused with no card.
    live.submit(turnQueue.shiftNext()!.payload);
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(2), { timeout: 20_000 });
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js"]);

    live.submit(text);
    await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(3), { timeout: 20_000 });
    expect(approvals.map((card) => card.command)).toEqual(["write pal.test.js", SHELL_WRITE]);
    expect(await readFile(path.join(ws, "pal.test.js"), "utf8")).toBe("hi\n");
  }, 60_000);
});
