/**
 * A turn superseded mid-pass keeps its own request tally: the lead requests `/usage` reports are the model responses
 * each turn actually received, with nothing from the old run booked to the new turn and nothing counted twice.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { CHAT_AGENT_ID } from "../agent-runtime.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC: ModelResponse = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
};
const USAGE = { inputTokens: 100, outputTokens: 10 };

/**
 * The first turn answers twice with a tool call, then its third request waits until the turn is aborted and fails.
 * Every later lead request answers at once.
 */
class SupersedeProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly leadRequests: string[] = [];
  private async answer(
    request: ModelRequest,
    signal: AbortSignal | undefined,
  ): Promise<ModelResponse> {
    if (request.agent.id !== CHAT_AGENT_ID) return SKEPTIC;
    const user = request.messages.filter((m) => m.role === "user").at(-1)?.content;
    const first = typeof user === "string" && user.includes("first task");
    this.leadRequests.push(first ? "first" : "second");
    if (!first) return { content: "Second done.", usage: USAGE };
    const answered = request.messages.filter((m) => m.role === "tool").length;
    if (answered < 2) {
      return {
        content: "",
        toolCalls: [
          {
            id: `t${answered + 1}`,
            name: "definitely_not_a_real_tool",
            arguments: { n: answered },
          },
        ],
        usage: USAGE,
      };
    }
    return await new Promise<ModelResponse>((_resolve, reject) => {
      const fail = () =>
        setTimeout(() => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), 20);
      if (signal?.aborted) fail();
      else signal?.addEventListener("abort", fail, { once: true });
    });
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return await this.answer(request, request.signal);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.answer(request, request.signal);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function collector() {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStatus: (s) => status.push(s),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const started: { controller: ChatTuiController; root: string }[] = [];
afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    await rm(entry.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("live TUI request tally across a superseded turn", () => {
  it("books each turn's own model responses as its lead requests", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-tui-superseded-usage-"));
    execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
    const provider = new SupersedeProvider();
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: root,
    });
    started.push({ controller, root });
    await controller.start(c.handlers);

    controller.submit("first task: look around");
    // The first turn has had two answered requests and is waiting on its third.
    await vi.waitFor(() => expect(provider.leadRequests).toEqual(["first", "first", "first"]), {
      timeout: 20_000,
    });
    controller.submit("second task: finish up");
    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), {
      timeout: 20_000,
    });
    expect(provider.leadRequests.filter((who) => who === "second")).toHaveLength(1);

    type Calls = { lead: { requests: number }; side: Record<string, { requests: number }> };
    const readCalls = async (): Promise<Calls> => {
      const floor = c.messages.length;
      controller.dispatchSlash!("/usage --json");
      let calls: Calls | undefined;
      await vi.waitFor(() => {
        const line = c.messages
          .slice(floor)
          .flatMap((m) => m.text.split("\n"))
          .find((l) => l.includes('"calls"'));
        expect(line).toBeDefined();
        calls = (JSON.parse(line!) as { usage: { calls: Calls } }).usage.calls;
      });
      return calls!;
    };
    // The superseded run settles its own usage when it unwinds: read `/usage` until both turns are in.
    // Two answered requests for the first turn, one for the second; the failed third request had no response.
    await vi.waitFor(async () => expect((await readCalls()).lead.requests).toBe(3), {
      timeout: 15_000,
      interval: 200,
    });
    // Nothing more arrives later: the old run is done and nothing is counted twice.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const calls = await readCalls();
    expect(calls.lead.requests).toBe(3);
    expect(calls.side.recovery?.requests ?? 0).toBe(0);
    expect(calls.side.failover?.requests ?? 0).toBe(0);
  }, 90_000);
});
